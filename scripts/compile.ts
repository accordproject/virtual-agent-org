// Validates the network configuration and writes gateway/src/generated/network.json.
// Run in CI on every PR: a config change that breaks an invariant fails the build.
//
//   npx tsx scripts/compile.ts          # validate and write
//   npx tsx scripts/compile.ts --check  # validate only

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_TOOLS, EFFORTS, FILE_TOOLS, ROOT, loadAll, readText, type ReviewYaml } from "./lib";
import { parseCron, type Cron } from "../gateway/src/cron";
import { clockChanges, runsInClockChanges, type ClockChange } from "./clock";
import { REPOS_MARKER, REPO_RE } from "./repos";
import { KIND_LABELS } from "../gateway/src/review";

export const PERSON_ROLES = ["owner", "tsc_member", "maintainer"];
/** The roles people.yaml may give. `maintainer` comes only from config/maintainers.yaml, the TSC registry. */
export const PEOPLE_YAML_ROLES = ["owner", "tsc_member"];
const LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const NAME_RE = /^([\w.-]+\/)?[\w.-]+$/;

/** `role` may be one role or a list, e.g. `role: [owner, tsc_member]`. */
export function rolesOf(role: string | string[] | undefined): string[] {
  if (role === undefined || role === null) return [];
  return (Array.isArray(role) ? role : [role]).map((r) => String(r).trim()).filter(Boolean);
}

/** "concerto" → "accordproject/concerto"; full names pass through. */
export function fullRepo(repo: string, org: string): string {
  return repo.includes("/") ? repo : `${org}/${repo}`;
}

type Cfg = ReturnType<typeof loadAll>;
export interface CompiledPerson {
  name: string;
  roles: string[];
  /** Full names of the repos in their areas. */
  maintains?: string[];
  /** The registry areas they maintain, e.g. concerto, apap. */
  areas?: string[];
  github?: string;
}
/** One area of the TSC registry: its GitHub team, repos and maintainers' logins. */
export interface MaintainerGroup {
  area: string;
  team: string;
  repos: string[];
  maintainers: string[];
}

/** The registry's areas, with full team and repo names (team "accordproject/maintainers-concerto"). */
export function maintainerGroups(cfg: Cfg): MaintainerGroup[] {
  const org = cfg.network.github.org;
  return Object.entries(cfg.maintainers?.areas ?? {}).map(([area, a]) => ({
    area,
    team: fullRepo(String(a.team), org),
    repos: (a.repos ?? []).map((r) => fullRepo(String(r), org)),
    maintainers: (a.maintainers ?? []).map((m) => String(m.github)),
  }));
}

/**
 * people.yaml, plus every active maintainer in the TSC registry, matched by GitHub login.
 * Someone in both keeps their people.yaml name and roles and gains `maintainer`; someone
 * only in the registry is added under the registry's name. Emeritus maintainers are left out.
 */
export function peopleOf(cfg: Cfg): CompiledPerson[] {
  const org = cfg.network.github.org;
  const out = (cfg.people.people ?? []).map((p) => ({ name: p.name, roles: rolesOf(p.role), github: p.github, maintains: [] as string[], areas: [] as string[] }));
  for (const [area, a] of Object.entries(cfg.maintainers?.areas ?? {})) {
    for (const m of a.maintainers ?? []) {
      const key = String(m.github).toLowerCase();
      let p = out.find((x) => x.github?.toLowerCase() === key);
      if (!p) {
        p = { name: String(m.name), roles: [], github: String(m.github), maintains: [], areas: [] };
        out.push(p);
      }
      if (!p.roles.includes("maintainer")) p.roles.push("maintainer");
      if (!p.areas.includes(area)) p.areas.push(area);
      for (const r of a.repos ?? []) {
        const full = fullRepo(String(r), org);
        if (!p.maintains.includes(full)) p.maintains.push(full);
      }
    }
  }
  return out.map((p) => ({
    name: p.name,
    roles: p.roles,
    ...(p.maintains.length ? { maintains: p.maintains } : {}),
    ...(p.areas.length ? { areas: p.areas } : {}),
    ...(p.github ? { github: p.github } : {}),
  }));
}

export function validateMaintainers(cfg: Cfg): string[] {
  const errs: string[] = [];
  const areas = Object.entries(cfg.maintainers?.areas ?? {});
  if (!areas.length) return ["config/maintainers.yaml: no areas. Run npm run maintainers:pull"];
  const where = "config/maintainers.yaml";
  for (const [area, a] of areas) {
    if (typeof a?.team !== "string" || !NAME_RE.test(a.team)) errs.push(`${where}: area ${area} needs a team, such as maintainers-${area}`);
    if (!Array.isArray(a?.repos)) errs.push(`${where}: area ${area}: repos must be a list`);
    else for (const r of a.repos) if (!NAME_RE.test(String(r))) errs.push(`${where}: area ${area}: "${r}" is not a repo name`);
    if (!Array.isArray(a?.maintainers)) errs.push(`${where}: area ${area}: maintainers must be a list`);
    else {
      for (const m of a.maintainers) {
        if (!m || !LOGIN_RE.test(String(m.github ?? ""))) errs.push(`${where}: area ${area}: "${m?.github}" is not a GitHub login`);
        if (!m?.name || !String(m.name).trim()) errs.push(`${where}: area ${area}: ${m?.github} needs a name`);
      }
    }
  }
  // Someone in both files must be matched by login, or they'd appear twice under one name.
  for (const p of cfg.people.people ?? []) {
    for (const [area, a] of areas) {
      const m = (a.maintainers ?? []).find((m) => String(m.name).toLowerCase() === String(p.name).toLowerCase());
      if (m && String(m.github).toLowerCase() !== String(p.github ?? "").toLowerCase()) {
        errs.push(`${p.name}: is a maintainer of ${area} as @${m.github} in ${where}; give them that GitHub login in people.yaml`);
      }
    }
  }
  return [...new Set(errs)];
}

/** Kinds the gateway runs without the owner, after its own checks (decisions 20, 36, 63, 78, 87 and 88). */
export const AUTO_KINDS = ["github.approve_ci", "github.review", "github.rerun_ci", "github.first_response", "github.approve_pr", "github.release_draft"];
/** What GitHub events may wake Mira for (decision 62). */
export const GITHUB_WAKES = ["review", "merge", "first_response", "ci_failed", "ci_fix", "release_announce"] as const;
const TONES = ["welcoming", "neutral", "terse"];

export function validateReview(r: ReviewYaml | undefined): string[] {
  if (!r) return ["config/review.yaml is missing"];
  const errs: string[] = [];
  const areas = Object.keys(r.areas ?? {});
  if (!areas.length) errs.push("review.yaml: areas must list at least one area");
  for (const a of areas) if (!/^[a-z_]+$/.test(a)) errs.push(`review.yaml: area "${a}" should be lower_snake_case`);
  for (const k of ["max_findings", "max_nits"] as const) {
    if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] > 50) errs.push(`review.yaml: ${k} must be a whole number from 0 to 50`);
  }
  for (const k of ["first_time", "maintainer", "default"] as const) {
    if (!TONES.includes(r.tone?.[k])) errs.push(`review.yaml: tone.${k} must be one of ${TONES.join(", ")}`);
  }
  const risk = r.risk;
  if (!risk) errs.push("review.yaml: risk is required");
  else {
    for (const k of ["high_over_lines", "low_max_lines"] as const) {
      if (!Number.isInteger(risk[k]) || risk[k] < 0) errs.push(`review.yaml: risk.${k} must be a whole number`);
    }
    if (risk.low_max_lines > risk.high_over_lines) errs.push("review.yaml: risk.low_max_lines must not exceed risk.high_over_lines");
    for (const k of ["high_paths", "low_paths"] as const) {
      if (!Array.isArray(risk[k]) || risk[k].some((g) => typeof g !== "string" || !g.trim())) errs.push(`review.yaml: risk.${k} must be a list of globs`);
    }
  }
  for (const [i, p] of (r.path_rules ?? []).entries()) {
    if (typeof p.glob !== "string" || !p.glob.trim() || typeof p.note !== "string" || !p.note.trim()) errs.push(`review.yaml: path_rules[${i}] needs a glob and a note`);
    if (p.repo !== undefined && !REPO_RE.test(String(p.repo))) errs.push(`review.yaml: path_rules[${i}].repo "${p.repo}" should be owner/name`);
  }
  errs.push(...validateAutoApprove(r.auto_approve));
  return errs;
}

export const AUTO_APPROVE_MODES = ["off", "shadow", "on"];

/** review.yaml's auto_approve block (decision 87). It may be left out, which is off. */
export function validateAutoApprove(a: ReviewYaml["auto_approve"]): string[] {
  if (a === undefined) return [];
  const errs: string[] = [];
  const at = "review.yaml: auto_approve";
  if (!a || typeof a !== "object") return [`${at} must be a map`];
  if (!AUTO_APPROVE_MODES.includes(a.mode)) errs.push(`${at}.mode must be one of ${AUTO_APPROVE_MODES.join(", ")}`);
  const repos = a.repos ?? {};
  if (typeof repos !== "object" || Array.isArray(repos)) errs.push(`${at}.repos must be a map of owner/name to a mode`);
  else
    for (const [repo, mode] of Object.entries(repos)) {
      if (!REPO_RE.test(repo)) errs.push(`${at}.repos: "${repo}" should be owner/name`);
      if (!AUTO_APPROVE_MODES.includes(mode)) errs.push(`${at}.repos.${repo} must be one of ${AUTO_APPROVE_MODES.join(", ")}`);
    }
  const kinds = KIND_LABELS.map((k) => k.slice("ai/kind:".length));
  if (!Array.isArray(a.kinds) || !a.kinds.length) errs.push(`${at}.kinds must list at least one kind`);
  else for (const k of a.kinds) if (!kinds.includes(k)) errs.push(`${at}.kinds: "${k}" is not one of ${kinds.join(", ")}`);
  if (!(Number.isInteger(a.min_confidence) && a.min_confidence >= 1 && a.min_confidence <= 10)) errs.push(`${at}.min_confidence must be a whole number from 1 to 10`);
  if (!(Number.isInteger(a.daily_cap) && a.daily_cap >= 0 && a.daily_cap <= 50)) errs.push(`${at}.daily_cap must be a whole number from 0 to 50`);
  return errs;
}

/** `now` is where the year of clock changes checked against starts. */
export function validate(cfg = loadAll(), now = new Date()): string[] {
  const { network, models, permissions, schedules, mcp, specs, people, peopleIds, discord, review } = cfg;
  const errs: string[] = [];

  for (const [name, id] of Object.entries(discord.channels ?? {})) {
    if (id === undefined || id === null || id === "") continue;
    if (typeof id === "number") errs.push(`discord channel ${name}: quote the id, it is too long to be a number`);
    else if (!/^\d{5,20}$/.test(id)) errs.push(`discord channel ${name}: "${id}" should be digits only`);
  }

  const maxRisk = permissions.discord_approval_max_risk ?? "none";
  if (!["none", "low", "medium"].includes(maxRisk)) errs.push(`discord_approval_max_risk must be none, low or medium, not "${maxRisk}"`);

  const maintainerRisk = permissions.maintainer_approval_max_risk ?? "none";
  if (!["none", "low", "medium"].includes(maintainerRisk)) errs.push(`maintainer_approval_max_risk must be none, low or medium, not "${maintainerRisk}"`);

  const app = permissions.approvals_app ?? "both";
  if (!["discord", "telegram", "both"].includes(app)) errs.push(`approvals_app must be discord, telegram or both, not "${app}"`);

  for (const [k, v] of Object.entries(permissions.action_kinds)) {
    if (!["github", "discord", "discord_ops", "discord_dm", "vimeo", "manual", "task"].includes(v.executor)) errs.push(`action kind ${k}: unknown executor "${v.executor}"`);
    // Only kinds the gateway has its own safety checks for may skip the owner.
    if (v.auto && !AUTO_KINDS.includes(k)) errs.push(`action kind ${k}: auto is only allowed for ${AUTO_KINDS.slice(0, -1).join(", ")} and ${AUTO_KINDS.at(-1)}`);
  }
  errs.push(...validateReview(review));
  const cap = network.budgets.member_daily_messages;
  if (cap !== undefined && !(Number.isInteger(cap) && cap >= 0)) errs.push("network.yaml: budgets.member_daily_messages must be a whole number, 0 or more");
  const wakes = network.budgets.follow_up_daily_wakes;
  if (wakes !== undefined && !(Number.isInteger(wakes) && wakes >= 0 && wakes <= 50)) errs.push("network.yaml: budgets.follow_up_daily_wakes must be a whole number from 0 to 50");
  const wakeUsd = network.budgets.follow_up_budget_usd;
  if (wakeUsd !== undefined && !(typeof wakeUsd === "number" && wakeUsd > 0 && wakeUsd <= 3)) errs.push("network.yaml: budgets.follow_up_budget_usd must be more than 0 and at most 3");
  const deckUsd = network.budgets.deck_budget_usd;
  if (deckUsd !== undefined && !(typeof deckUsd === "number" && deckUsd >= 0 && deckUsd <= 5)) errs.push("network.yaml: budgets.deck_budget_usd must be from 0 to 5");
  for (const [trigger, w] of Object.entries(network.budgets.github_wakes ?? {})) {
    if (!(GITHUB_WAKES as readonly string[]).includes(trigger)) errs.push(`network.yaml: budgets.github_wakes.${trigger}: unknown trigger; use ${GITHUB_WAKES.join(", ")}`);
    else if (!(Number.isInteger(w?.daily) && w.daily >= 0 && w.daily <= 50)) errs.push(`network.yaml: budgets.github_wakes.${trigger}.daily must be a whole number from 0 to 50`);
    else if (!(typeof w.usd === "number" && w.usd > 0 && w.usd <= 3)) errs.push(`network.yaml: budgets.github_wakes.${trigger}.usd must be more than 0 and at most 3`);
  }

  const own = network.github.network_repo;
  if (!REPO_RE.test(String(own))) errs.push(`github.network_repo: "${own}" should be owner/name`);
  else {
    if (network.github.sandbox_repo === own) errs.push(`github.sandbox_repo: ${own} is the network's own repo (decision 51)`);
    if ((network.github.repos ?? []).includes(own)) errs.push(`github.repos: ${own} is the network's own repo (decision 51)`);
  }
  if ((network.github.repos ?? []).includes(network.github.sandbox_repo)) errs.push(`github.repos: ${network.github.sandbox_repo} is the sandbox repo, not a repo in scope (decision 51)`);
  for (const k of ["mechanic_small_usd", "mechanic_large_usd"] as const) {
    const v = network.budgets[k];
    if (!(typeof v === "number" && v > 0 && v <= 10)) errs.push(`network.yaml: budgets.${k} must be more than 0 and at most 10`);
  }
  const si = network.self_improvement;
  if (!si) errs.push("network.yaml: self_improvement is required");
  else {
    if (si.since !== null && !(typeof si.since === "string" && /^\d{4}-\d{2}-\d{2}(T[\d:.+Z-]+)?$/.test(si.since) && !Number.isNaN(Date.parse(si.since)))) errs.push("self_improvement.since must be an ISO date or null");
    if (!(Number.isInteger(si.stale_days) && si.stale_days >= 1 && si.stale_days <= 365)) errs.push("self_improvement.stale_days must be a whole number from 1 to 365");
    for (const [k, max] of [["proposal_gap_days", 30], ["min_decided", 100], ["min_days", 60]] as const) {
      const v = si[k];
      if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= max)) errs.push(`self_improvement.${k} must be a whole number from 0 to ${max}`);
    }
    const a = si.commit_author;
    if (!a || typeof a.name !== "string" || !a.name.trim() || typeof a.email !== "string" || !a.email.includes("@")) errs.push("self_improvement.commit_author needs a name and an email");
    else if (si.since !== null && /[<>]/.test(a.email)) errs.push("self_improvement.commit_author.email is still a placeholder: set the App's bot email before switching the loop on");
  }

  const repos = network.github.repos ?? [];
  if (!Array.isArray(repos)) errs.push("github.repos must be a list");
  else for (const r of repos) if (!REPO_RE.test(String(r))) errs.push(`github.repos: "${r}" should be owner/name`);
  const dated = network.github.date_versioned ?? [];
  if (!Array.isArray(dated)) errs.push("github.date_versioned must be a list");
  else for (const r of dated) if (!(Array.isArray(repos) ? repos : []).includes(r)) errs.push(`github.date_versioned: "${r}" is not in github.repos`);
  const appLogin = network.github.app_login;
  if (appLogin !== undefined && (typeof appLogin !== "string" || !/^[\w-]+\[bot\]$/.test(appLogin))) errs.push('github.app_login must be the App\'s bot login, such as "my-app[bot]"');
  if (!readText("context/accord.md").includes(REPOS_MARKER)) errs.push(`context/accord.md: keep the line ${REPOS_MARKER}; deploy fills in the repos there`);

  const seenIds = new Set<string>();
  for (const [i, p] of (people.people ?? []).entries()) {
    const who = p.name || `people[${i}]`;
    if (!p.name) errs.push(`people[${i}]: name is required`);
    const roles = rolesOf(p.role);
    if (!roles.length) errs.push(`${who}: role is required`);
    for (const r of roles) {
      if (r === "maintainer") errs.push(`${who}: the maintainer role comes from config/maintainers.yaml (the TSC registry); remove it from people.yaml`);
      else if (!PEOPLE_YAML_ROLES.includes(r)) errs.push(`${who}: role "${r}" must be one of ${PEOPLE_YAML_ROLES.join(", ")}`);
    }
    if (p.maintains !== undefined) errs.push(`${who}: maintains comes from config/maintainers.yaml (the TSC registry); remove it from people.yaml`);
    if (p.github && !LOGIN_RE.test(p.github)) errs.push(`${who}: "${p.github}" is not a GitHub login`);
    for (const platform of ["discord", "telegram"] as const) {
      if (p[platform] !== undefined) errs.push(`${who}: move the ${platform} id to config/people.ids.yaml; ids stay out of the repo`);
    }
  }

  errs.push(...validateMaintainers(cfg));

  // Platform ids live in the git-ignored config/people.ids.yaml, keyed by name.
  const listed = new Set(peopleOf(cfg).map((p) => p.name));
  for (const [who, ids] of Object.entries(peopleIds)) {
    if (!listed.has(who)) errs.push(`config/people.ids.yaml: "${who}" is not a name in config/people.yaml or config/maintainers.yaml`);
    for (const platform of ["discord", "telegram"] as const) {
      const id = ids?.[platform];
      if (id === undefined || id === "") continue;
      if (typeof id === "number" && platform === "discord") errs.push(`${who}: quote the Discord id, it is too long to be a number`);
      if (!/^\d{5,20}$/.test(String(id))) errs.push(`${who}: ${platform} id "${id}" should be digits only`);
      const key = `${platform}:${id}`;
      if (seenIds.has(key)) errs.push(`${who}: ${platform} id ${id} is listed twice`);
      seenIds.add(key);
    }
  }
  const names = Object.keys(network.agents);

  for (const n of names) {
    const spec = specs[n];
    if (!spec) errs.push(`agents/${n}.md is missing`);
    else if (spec.phase !== network.agents[n]) errs.push(`${n}: spec phase ${spec.phase} ≠ network.yaml phase ${network.agents[n]}`);
    const m = models.agents[n];
    if (!m) errs.push(`${n}: no entry in models.yaml`);
    else {
      if (!models.tiers[m.default]) errs.push(`${n}: unknown default tier "${m.default}"`);
      if (m.effort !== undefined && !EFFORTS.includes(m.effort)) errs.push(`${n}: effort must be one of ${EFFORTS.join(", ")}`);
      for (const [task, t] of Object.entries(m.tasks ?? {})) {
        if (typeof t !== "object" || !t) errs.push(`${n}.${task}: write a task as { tier, effort }`);
        else {
          if (!models.tiers[t.tier]) errs.push(`${n}.${task}: unknown tier "${t.tier}"`);
          if (t.effort !== undefined && !EFFORTS.includes(t.effort)) errs.push(`${n}.${task}: effort must be one of ${EFFORTS.join(", ")}`);
        }
      }
    }
    const p = permissions.agents[n];
    if (!p) {
      errs.push(`${n}: no entry in permissions.yaml`);
      continue;
    }
    for (const k of p.requestable) if (!permissions.action_kinds[k]) errs.push(`${n}: unknown action kind "${k}"`);
    if (p.networking !== undefined && !["limited", "open"].includes(p.networking)) errs.push(`${n}: networking must be limited or open`);
    // Unrestricted outbound access only where there are no credentials or shell to misuse it.
    const hasMcp = Array.isArray(p.mcp_servers) ? p.mcp_servers.length > 0 : Object.keys(p.mcp_servers).length > 0;
    if (p.networking === "open" && (hasMcp || p.builtin_tools.includes("bash"))) errs.push(`${n}: open networking is only for agents with no MCP servers and no bash`);
    for (const peer of p.reads_memory_of ?? []) {
      if (peer === n) errs.push(`${n}: reads_memory_of cannot name itself`);
      else if (network.agents[peer] === undefined) errs.push(`${n}: reads_memory_of names unknown agent "${peer}"`);
      else if (network.agents[peer] > network.agents[n]) errs.push(`${n}: reads_memory_of "${peer}" starts in phase ${network.agents[peer]}, after ${n}`);
    }
    for (const t of p.builtin_tools) if (!BUILTIN_TOOLS.includes(t)) errs.push(`${n}: unknown built-in tool "${t}"`);
    for (const [server, { mode }] of Object.entries(Array.isArray(p.mcp_servers) ? {} : p.mcp_servers)) {
      if (!mcp.servers[server]) errs.push(`${n}: unknown MCP server "${server}"`);
      if (!mcp.modes[mode]) errs.push(`${n}.${server}: unknown mode "${mode}"`);
    }
  }
  for (const s of Object.keys(specs)) if (!names.includes(s)) errs.push(`agents/${s}.md is not listed in network.yaml`);

  // The Chief of Staff must have no side effects: file tools for her own memory, nothing else (decision 40).
  const ada = permissions.agents.ada;
  if (ada && ((Array.isArray(ada.mcp_servers) ? ada.mcp_servers.length : Object.keys(ada.mcp_servers).length) || ada.builtin_tools.some((t) => !FILE_TOOLS.includes(t)))) {
    errs.push(`ada must have no MCP servers and no built-in tools other than ${FILE_TOOLS.join(", ")}`);
  }
  if (ada && (ada.networking ?? "limited") !== "limited") errs.push("ada must stay on limited networking");

  // Only Ada asks for spec changes; the gateway turns them into Mandla's tasks (decision 51).
  for (const [n, p] of Object.entries(permissions.agents)) {
    if (n !== "ada" && p.requestable.includes("spec.change")) errs.push(`${n}: only ada may request spec.change`);
  }
  // Mandla works in a sandbox on the network's code and holds no credentials (decision 51).
  const mech = permissions.agents.mandla;
  const mechTools = ["read", "write", "edit", "glob", "bash"];
  if (mech && ((Array.isArray(mech.mcp_servers) ? mech.mcp_servers.length : Object.keys(mech.mcp_servers).length) || mech.requestable.length || mech.builtin_tools.some((t) => !mechTools.includes(t)))) {
    errs.push("mandla must have no MCP servers, no requestable kinds, and only read, write, edit, glob and bash");
  }

  const seen = new Set<string>();
  const changes = clockChanges(network.network.timezone, now);
  for (const s of schedules.schedules) {
    if (seen.has(s.name)) errs.push(`schedule ${s.name}: duplicate name`);
    seen.add(s.name);
    if (!names.includes(s.agent)) errs.push(`schedule ${s.name}: unknown agent "${s.agent}"`);
    if (s.cron.trim().split(/\s+/).length !== 5) errs.push(`schedule ${s.name}: cron must have 5 fields`);
    const clash = clockChangeProblem(s.cron, changes);
    if (clash) errs.push(`schedule ${s.name}: ${clash}`);
    if (!(s.budget_usd > 0 && s.budget_usd <= 10)) errs.push(`schedule ${s.name}: budget_usd must be between 0 and 10`);
    if ("tier" in s) errs.push(`schedule ${s.name}: name a task from models.yaml with task:, not a tier`);
    if (s.task !== undefined && !models.agents[s.agent]?.tasks?.[s.task]) errs.push(`schedule ${s.name}: ${s.agent} has no task "${s.task}" in models.yaml`);
    // The gateway runs a task's schedule itself (decision 67), with its own cron parser.
    if (s.task !== undefined) {
      try {
        parseCron(s.cron);
      } catch (e) {
        errs.push(`schedule ${s.name}: ${(e as Error).message}`);
      }
    }
  }
  // Mira's extra triage passes run only when something new was opened (decision 65).
  const checks = network.budgets.triage_checks;
  if (checks) {
    const daily = schedules.schedules.find((s) => s.name === TRIAGE_SCHEDULE);
    const after = daily ? cronTime(daily.cron) : null;
    if (!after) errs.push(`budgets.triage_checks needs a ${TRIAGE_SCHEDULE} schedule that runs once a day at a fixed time`);
    if (!(checks.usd > 0 && checks.usd <= 10)) errs.push("budgets.triage_checks: usd must be between 0 and 10");
    let last = after ?? "00:00";
    for (const t of checks.times ?? []) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) errs.push(`budgets.triage_checks: "${t}" should be HH:MM`);
      else if (t <= last) errs.push(`budgets.triage_checks: times must be in order and after the ${TRIAGE_SCHEDULE} run (${after})`);
      else last = t;
    }
  }
  return errs;
}

/**
 * Why a schedule's cron clashes with the network timezone's clock changes, or null.
 * A time the clocks skip never runs; one they repeat may run twice. Checked against
 * the real changes in the next year, so any cron form counts ("2", "02", "0,1", "1-3",
 * a step), and only the hour that actually changes is refused. A cron the gateway's
 * parser can't read is left to the checks above.
 */
export function clockChangeProblem(cron: string, changes: ClockChange[]): string | null {
  let c: Cron;
  try {
    c = parseCron(cron);
  } catch {
    return null;
  }
  const runs = runsInClockChanges(c, changes);
  if (!runs.length) return null;
  const say = ({ change, time }: (typeof runs)[number]) =>
    `${time} on ${change.date}, ${change.kind === "skipped" ? "which the clocks skip" : "which happens twice"}`;
  const first = runs[0].change;
  return `runs at ${say(runs[0])}${runs.length > 1 ? ` (and ${runs.length - 1} more clock-change time${runs.length > 2 ? "s" : ""})` : ""}: move it out of the hour from ${first.start} local`;
}

/** The daily triage pass in schedules.yaml; the gateway's extra passes follow it (decision 65). */
export const TRIAGE_SCHEDULE = "mira-triage";

/** "HH:MM" for a cron that runs once a day at a fixed time ("0 8 * * *"), else null. */
export function cronTime(cron: string): string | null {
  const [min, hour, ...rest] = cron.trim().split(/\s+/);
  if (!/^\d{1,2}$/.test(min ?? "") || !/^\d{1,2}$/.test(hour ?? "") || rest.join(" ") !== "* * *") return null;
  return `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
}

/** An agent's default model and effort, and its tasks', for the gateway's own sessions. */
function modelsOf(cfg: ReturnType<typeof loadAll>, n: string) {
  const m = cfg.models.agents[n];
  if (!m) return {};
  const tasks = Object.entries(m.tasks ?? {}).map(([task, t]) => [task, { model: cfg.models.tiers[t.tier], ...(t.effort ? { effort: t.effort } : {}) }]);
  return {
    model: cfg.models.tiers[m.default],
    ...(m.effort ? { effort: m.effort } : {}),
    ...(tasks.length ? { tasks: Object.fromEntries(tasks) } : {}),
  };
}

/**
 * Schedules that name a task, for the gateway to run (decision 67): Managed Agents
 * deployments accept only a plain agent reference, so they can't use a task's model.
 * Only agents in the current phase.
 */
function gatewaySchedules(cfg: ReturnType<typeof loadAll>) {
  const phase = cfg.network.network.current_phase;
  return cfg.schedules.schedules
    .filter((s) => s.task && (cfg.network.agents[s.agent] ?? Infinity) <= phase)
    .map((s) => ({ name: s.name, agent: s.agent, cron: s.cron, task: s.task!, prompt: s.prompt.trim(), budget_cents: Math.round(s.budget_usd * 100) }));
}

function triageChecks(cfg: ReturnType<typeof loadAll>) {
  const checks = cfg.network.budgets.triage_checks;
  const daily = cfg.schedules.schedules.find((s) => s.name === TRIAGE_SCHEDULE);
  const after = daily && cronTime(daily.cron);
  if (!checks?.times?.length || !daily || !after) return {};
  return { triage_checks: { after, times: checks.times, budget_cents: Math.round(checks.usd * 100) } };
}

export function compile(cfg = loadAll()) {
  const { network, permissions, specs, discord } = cfg;
  return {
    current_phase: network.network.current_phase,
    timezone: network.network.timezone,
    monthly_credit_usd: network.budgets.monthly_credit_usd,
    member_daily_messages: network.budgets.member_daily_messages ?? 20,
    schedules_enabled: network.network.schedules_enabled ?? false,
    follow_up: {
      daily_wakes: network.budgets.follow_up_daily_wakes ?? 5,
      budget_cents: Math.round((network.budgets.follow_up_budget_usd ?? 0.5) * 100),
    },
    // The weekly deck as slides (decision 101): absent or 0 = off.
    ...(network.budgets.deck_budget_usd ? { deck: { budget_cents: Math.round(network.budgets.deck_budget_usd * 100) } } : {}),
    ...triageChecks(cfg),
    gateway_schedules: gatewaySchedules(cfg),
    github_wakes: Object.fromEntries(
      Object.entries(network.budgets.github_wakes ?? {}).map(([trigger, w]) => [trigger, { daily: w.daily, budget_cents: Math.round(w.usd * 100) }]),
    ),
    sandbox_repo: network.github.sandbox_repo,
    network_repo: network.github.network_repo,
    self_improvement: {
      since: network.self_improvement?.since ?? null,
      stale_days: network.self_improvement?.stale_days ?? 30,
      proposal_gap_days: network.self_improvement?.proposal_gap_days ?? 7,
      min_decided: network.self_improvement?.min_decided ?? 10,
      min_days: network.self_improvement?.min_days ?? 14,
      commit_author: network.self_improvement?.commit_author,
      task_cents: {
        small: Math.round((network.budgets.mechanic_small_usd ?? 1) * 100),
        large: Math.round((network.budgets.mechanic_large_usd ?? 5) * 100),
      },
    },
    repos: network.github.repos ?? [],
    date_versioned: (network.github.date_versioned ?? []).map((r) => r.toLowerCase()),
    ...(network.github.app_login ? { app_login: network.github.app_login } : {}),
    action_kinds: permissions.action_kinds,
    discord_approval_max_risk: permissions.discord_approval_max_risk ?? "none",
    maintainer_approval_max_risk: permissions.maintainer_approval_max_risk ?? "none",
    approvals_app: permissions.approvals_app ?? "both",
    review_check_required: permissions.review_check_required ?? false,
    review: {
      ...cfg.review,
      path_rules: cfg.review.path_rules ?? [],
      ...(cfg.review.auto_approve
        ? { auto_approve: { ...cfg.review.auto_approve, repos: Object.fromEntries(Object.entries(cfg.review.auto_approve.repos ?? {}).map(([r, m]) => [r.toLowerCase(), m])) } }
        : {}),
    },
    model_tiers: cfg.models.tiers,
    discord_channels: Object.fromEntries(
      Object.entries(discord.channels ?? {}).filter(([, id]) => id !== undefined && id !== null && id !== "").map(([k, id]) => [k, String(id)]),
    ),
    people: peopleOf(cfg),
    maintainer_groups: maintainerGroups(cfg),
    agents: Object.fromEntries(
      Object.keys(network.agents).map((n) => [
        n,
        {
          name: n,
          title: specs[n].title,
          phase: network.agents[n],
          requestable: permissions.agents[n].requestable,
          ...modelsOf(cfg, n),
        },
      ]),
    ),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadAll();
  const errs = validate(cfg);
  if (errs.length) {
    console.error(`Config invalid:\n- ${errs.join("\n- ")}`);
    process.exit(1);
  }
  if (!process.argv.includes("--check")) {
    const out = join(ROOT, "gateway/src/generated/network.json");
    writeFileSync(out, JSON.stringify(compile(cfg), null, 2) + "\n");
    console.log(`Wrote ${out}`);
  } else {
    console.log("Config valid.");
  }
}
