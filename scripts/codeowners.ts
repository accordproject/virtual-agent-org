// Standardises the low-risk paths block in each repo's CODEOWNERS (decision 87, and the
// TSC's low-risk changes policy). Docs and tests get no code owner, so one approving
// review from anyone with write access is enough for a PR that only touches them; the
// files that steer CI, builds, dependencies and reviewers keep the repo's default owners.
//
//   npm run codeowners                      # every repo in scope: what would change, with the new block
//   npm run codeowners -- accordproject/apap
//   npm run codeowners -- --open            # open a PR on each repo that needs one, from your fork
//
// The low-risk paths are risk.low_paths in config/review.yaml, the same list the gateway
// rates PRs by, so the two can't drift. A repo without a CODEOWNERS file needs nothing:
// code-owner review can't apply there. A repo whose CODEOWNERS has rules other than one
// default `*` rule is reported for a hand edit, since the block would override them.
// The owners are the GitHub teams of the repo's areas in the TSC's maintainer registry
// (config/maintainers.yaml): the `*` rule is set to them too, so reviews go to the area's
// maintainers. A repo in no area keeps the owners its `*` rule names.
// Running it again replaces the block between its markers, so it is safe to repeat.
// Credentials: GITHUB_TOKEN, or a signed-in `gh`. --open needs an account that can fork.

import { execFileSync } from "node:child_process";
import { GitHub } from "../gateway/src/github";
import { loadAll } from "./lib";
import { REPO_RE } from "./repos";

export const BEGIN = "# BEGIN low-risk paths";
export const END = "# END low-risk paths";
/** Where GitHub looks for CODEOWNERS, in its order: it uses the first it finds. */
export const LOCATIONS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/**
 * Instructions AI agents read: a malicious prompt in one reaches every agent that works on
 * the repo later, so they are never low risk (the gateway's isGuidance in review.ts).
 * CODEOWNERS matching is case-sensitive and has no character ranges, so each name is
 * listed in upper, lower and title case; the gateway itself matches any case.
 */
const AGENT_FILES = ["AGENT*.md", "CLAUDE*.md", "GEMINI*.md", "CONVENTIONS*.md", "SKILL.md", "llms.txt", "llms-full.txt", "copilot-instructions.md"];
const AGENT_DIRS = [".claude/", ".agents/", ".cursor/", ".codex/", ".gemini/", ".windsurf/", ".clinerules", ".continue/", ".cursorrules", ".windsurfrules", ".aider.conf.yml"];

/** "CLAUDE*.md" → CLAUDE*.md, claude*.md, Claude*.md: the name before any dot or wildcard in each case. */
export function spellings(file: string): string[] {
  const dot = file.search(/[.*]/);
  const [stem, ext] = dot < 0 ? [file, ""] : [file.slice(0, dot), file.slice(dot)];
  const title = stem.charAt(0).toUpperCase() + stem.slice(1).toLowerCase();
  return [...new Set([file, stem.toUpperCase() + ext, stem.toLowerCase() + ext, title + ext])];
}

/**
 * Files that keep the default owners even inside a low-risk path: instructions for AI
 * agents, guidance for reviewers, licences, CI, dependency manifests and lock files, build and release configuration,
 * and scripts. They mirror what the gateway rates high risk (review.ts and review.yaml).
 */
export const KEEP_OWNED = [
  "/.github/",
  "CODEOWNERS",
  ...AGENT_FILES.flatMap(spellings),
  ...AGENT_DIRS,
  ...["CONTRIBUTING*.md", "REVIEWING*.md"].flatMap(spellings),
  // Licences, notices and governance files (isPolicyFile in review.ts).
  ...["LICENSE*", "LICENCE*", "COPYING*", "NOTICE*", "SECURITY*", "GOVERNANCE*", "MAINTAINERS*"].flatMap(spellings),
  // What CI runs or installs (CI_SENSITIVE in review.ts).
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc", ".yarnrc*", "lerna.json", "nx.json",
  "Cargo.toml", "Cargo.lock", "build.rs", "go.mod", "go.sum", "requirements*.txt", "pyproject.toml", "setup.py", "setup.cfg", "Gemfile*",
  "*.csproj", "*.fsproj", "*.sln", "*.props", "*.targets", "nuget.config", "NuGet.config", "NuGet.Config", "global.json",
  "Dockerfile*", "docker-compose*", "Makefile", "Taskfile*", "Justfile", "justfile",
  "*.sh", "*.bash", "*.ps1", "*.bat", "*.cmd", ".husky/",
  "pom.xml", "build.gradle*", "settings.gradle*", "gradlew", "gradlew.bat", "gradle-wrapper.*", "conftest.py", "tox.ini", "noxfile.py",
  "tsconfig*.json", "*.config.js", "*.config.cjs", "*.config.mjs", "*.config.ts", "*.config.cts", "*.config.mts",
  ".gitmodules", ".nvmrc", ".node-version", ".tool-versions", ".devcontainer/",
  // risk.high_paths in review.yaml: release configuration, and auth and crypto code.
  "/.changeset/", ".release-it.*", ".releaserc*", "release.config.*", ".npmignore", "auth/", "crypto/",
];

/** Patterns CODEOWNERS can't express: negation, character ranges and escaped #. */
export const unsupported = (p: string) => /^!|[[\]]|\\#/.test(p);

export type Plan =
  | { status: "none"; why: string }
  | { status: "manual"; path: string; why: string }
  | { status: "current"; path: string }
  | { status: "change"; path: string; before: string; after: string };

/** The block for a repo whose default owners are `owners`. */
export function block(lowPaths: string[], owners: string): string {
  const bad = lowPaths.filter(unsupported);
  if (bad.length) throw new Error(`review.yaml low_paths CODEOWNERS can't express: ${bad.join(", ")}`);
  return [
    `${BEGIN} (Accord Project TSC low-risk changes policy; written by virtual-agent-org's scripts/codeowners.ts, don't edit by hand)`,
    "# Docs and tests have no code owner, so one approving review from anyone with write access is enough.",
    ...lowPaths,
    "# These keep the default owners wherever they are: AI agent instructions, guidance, licence, CI, dependency, build and release files.",
    ...KEEP_OWNED.map((p) => `${p} ${owners}`),
    END,
  ].join("\n");
}

/** The registry teams whose areas list `repo`, as CODEOWNERS owners: "@accordproject/maintainers-concerto". */
export function registryOwners(cfg: { maintainers?: { areas?: Record<string, { team?: unknown; repos?: unknown[] }> } }, repo: string): string[] {
  const [org, name] = repo.split("/");
  return Object.values(cfg.maintainers?.areas ?? {})
    .filter((a) => (a.repos ?? []).some((r) => String(r).toLowerCase() === name.toLowerCase()))
    .map((a) => `@${org}/${String(a.team)}`);
}

/**
 * What to do with a repo's CODEOWNERS text (null: there is none). Only a file whose one
 * rule is `*` is changed; the block goes last, because the last matching rule wins.
 * `teams`, when given, replace the `*` rule's owners (the repo's registry teams).
 */
export function plan(path: string | null, text: string | null, lowPaths: string[], teams: string[] = []): Plan {
  if (path === null || text === null) return { status: "none", why: "no CODEOWNERS, so code-owner review can't apply" };
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if ((start < 0) !== (end < 0) || end < start) return { status: "manual", path, why: "the block's markers are broken" };
  const own = start < 0 ? text : text.slice(0, start) + text.slice(end + END.length);
  const rules = own.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const defaults = rules.filter((r) => r.split(/\s+/)[0] === "*");
  if (rules.length !== 1 || defaults.length !== 1) {
    return { status: "manual", path, why: `has ${rules.length} rules; the block needs exactly one, the default \`*\` rule, or it would override the others` };
  }
  const current = defaults[0].split(/\s+/).slice(1).join(" ");
  const owners = teams.length ? teams.join(" ") : current;
  if (!owners) return { status: "manual", path, why: "the `*` rule names no owners" };
  // Swap the `*` rule's owners for the registry's teams, keeping the rest of the file.
  const kept = teams.length ? own.replace(/^([ \t]*\*)[ \t].*$/m, `$1 ${owners}`) : own;
  const after = `${kept.replace(/\s+$/, "")}\n\n${block(lowPaths, owners)}\n`;
  return after === text ? { status: "current", path } : { status: "change", path, before: text, after };
}

// ---- GitHub -------------------------------------------------------------------------

type Content = { path: string; sha: string; content: string };

async function read(gh: GitHub, repo: string, path: string, ref?: string): Promise<Content | null> {
  try {
    const c = await gh.call<{ sha: string; content: string }>("GET", `/repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
    return { path, sha: c.sha, content: Buffer.from(c.content, "base64").toString("utf8") };
  } catch (e) {
    if (String(e).includes(": 404")) return null;
    throw e;
  }
}

async function codeowners(gh: GitHub, repo: string): Promise<Content | null> {
  for (const path of LOCATIONS) {
    const c = await read(gh, repo, path);
    if (c) return c;
  }
  return null;
}

/** Opens the PR from the signed-in account's fork, with a DCO sign-off that matches the commit's author. */
async function openPr(gh: GitHub, repo: string, p: Extract<Plan, { status: "change" }>): Promise<string> {
  const me = await gh.call<{ login: string; id: number; name: string | null }>("GET", "/user");
  const author = { name: me.name ?? me.login, email: `${me.id}+${me.login}@users.noreply.github.com` };
  const upstream = await gh.call<{ default_branch: string; name: string }>("GET", `/repos/${repo}`);
  const base = upstream.default_branch;
  const fork = await gh.call<{ full_name: string }>("POST", `/repos/${repo}/forks`, { default_branch_only: true });
  // A fork made just now can take a moment to exist; a fork made earlier may be behind.
  for (let i = 0; ; i++) {
    try {
      await gh.call("POST", `/repos/${fork.full_name}/merge-upstream`, { branch: base });
      break;
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((ok) => setTimeout(ok, 3000));
    }
  }
  const head = await gh.call<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${base}`);
  const branch = `codeowners-low-risk-${Date.now().toString(36)}`;
  await gh.call("POST", `/repos/${fork.full_name}/git/refs`, { ref: `refs/heads/${branch}`, sha: head.object.sha });
  const current = await read(gh, fork.full_name, p.path, branch);
  await gh.call("PUT", `/repos/${fork.full_name}/contents/${p.path}`, {
    message: `chore: leave docs and tests without a code owner (TSC low-risk changes policy)\n\nSigned-off-by: ${author.name} <${author.email}>`,
    content: Buffer.from(p.after).toString("base64"),
    branch,
    sha: current?.sha,
    author,
    committer: author,
  });
  const pr = await gh.call<{ html_url: string }>("POST", `/repos/${repo}/pulls`, {
    title: "chore: leave docs and tests without a code owner (TSC low-risk changes policy)",
    head: `${fork.full_name.split("/")[0]}:${branch}`,
    base,
    body: [
      "This adds the standard low-risk paths block to CODEOWNERS, as the TSC's low-risk changes policy describes",
      "(https://github.com/accordproject/technical-steering-committee).",
      "",
      "- Docs and tests have no code owner, so a PR that only changes them needs one approving review from anyone with",
      "  write access, instead of a code owner's.",
      "- Guidance, CI, dependency, build and release files keep the default owners, even inside docs or test folders.",
      "- Everything else still needs a code owner's review. The code owners are the GitHub teams of this repo's",
      "  areas in the TSC's maintainer registry (accordproject/technical-steering-committee, maintainers.yaml).",
      "",
      "The block is written by `scripts/codeowners.ts` in accordproject/virtual-agent-org, from the same list of",
      "low-risk paths the project's review automation uses. Please don't edit it by hand; change that list instead.",
    ].join("\n"),
    maintainer_can_modify: true,
  });
  return pr.html_url;
}

function token(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error("Set GITHUB_TOKEN or sign in with `gh auth login`.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const open = args.includes("--open");
  const cfg = loadAll();
  const named = args.filter((a) => !a.startsWith("--"));
  for (const r of named) if (!REPO_RE.test(r)) throw new Error(`"${r}" should be owner/name`);
  const repos = named.length ? named : cfg.network.github.repos ?? [];
  const lowPaths = cfg.review.risk.low_paths;
  const gh = new GitHub(token());
  let changes = 0;
  for (const repo of repos) {
    const c = await codeowners(gh, repo);
    const p = plan(c?.path ?? null, c?.content ?? null, lowPaths, registryOwners(cfg, repo));
    if (p.status === "none") console.log(`- ${repo}: nothing to do (${p.why})`);
    else if (p.status === "manual") console.log(`- ${repo}: edit ${p.path} by hand: it ${p.why}`);
    else if (p.status === "current") console.log(`- ${repo}: ${p.path} is up to date`);
    else {
      changes++;
      if (open) console.log(`- ${repo}: opened ${await openPr(gh, repo, p)}`);
      else console.log(`- ${repo}: ${p.path} would become:\n\n${p.after.replace(/^/gm, "    ")}`);
    }
  }
  if (!open && changes) console.log(`\n${changes} repo${changes === 1 ? "" : "s"} would change. Run with --open to open the PRs.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
