// The dependency graph (decision 102): which repos in scope depend on which Accord Project
// packages, read from each repo's package.json files and refreshed from push events and daily.
import { outOfSubrequests, type Ctx } from "./context";
import { dateVersioned, inScope } from "./actions";
import type { ManifestRow, Upgrade } from "./db";
import { parseTarget, type RepoRef } from "./github";
import { bumpSize, latestStable, parseVersion, satisfies } from "./semver";

export type DepKind = "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
const KINDS: DepKind[] = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const SCOPE = "@accordproject/";
/** A manifest under a directory of this name is a test fixture or an example, not a package. */
const FIXTURE_DIRS = new Set(["test", "tests", "e2e", "__fixtures__", "fixtures", "examples"]);
const isFixture = (path: string) => path.split("/").some((seg) => FIXTURE_DIRS.has(seg));

/** A repo's manifests are read again after this long with no push. */
export const REFRESH_HOURS = 24;

export interface ParsedManifest {
  name: string | null;
  version: string | null;
  private: boolean;
  deps: { dep: string; range: string; kind: DepKind }[];
}

/** A package.json's name, version and its `@accordproject/*` dependencies; null if it isn't valid JSON. */
export function parseManifest(text: string): ParsedManifest | null {
  let j: any;
  try {
    j = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const deps: ParsedManifest["deps"] = [];
  for (const kind of KINDS) {
    const block = j[kind];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    for (const [dep, range] of Object.entries(block)) {
      if (dep.startsWith(SCOPE) && typeof range === "string") deps.push({ dep, range, kind });
    }
  }
  return {
    name: typeof j.name === "string" ? j.name : null,
    version: typeof j.version === "string" ? j.version : null,
    private: j.private === true,
    deps,
  };
}

/**
 * Reads every package.json at the default branch's head and replaces the repo's rows with
 * them. All reads come first, so an error part-way leaves the old rows. A manifest that
 * won't parse is skipped and named.
 */
export async function refreshRepo(ctx: Ctx, repo: RepoRef): Promise<{ manifests: number; skipped: string[] }> {
  const gh = await ctx.github();
  const full = `${repo.owner}/${repo.repo}`;
  const { sha } = await gh.defaultHead(repo);
  const rows: ManifestRow[] = [];
  const skipped: string[] = [];
  for (const path of await gh.manifestPaths(repo, sha)) {
    if (isFixture(path)) continue;
    const text = await gh.fileText(repo, path, sha);
    const m = text === null ? null : parseManifest(text);
    if (!m) {
      skipped.push(path);
      continue;
    }
    rows.push({ path, ...m });
  }
  // One npm read per package, whichever manifests name it.
  const packages = new Set<string>();
  for (const m of rows) {
    if (m.name?.startsWith(SCOPE)) packages.add(m.name);
    for (const d of m.deps) packages.add(d.dep);
  }
  const latest = new Map<string, string | null>();
  for (const name of packages) latest.set(name, latestStable((await ctx.npm.versions(name)) ?? []));
  await ctx.db.replaceManifests(full, sha, rows);
  for (const [name, v] of latest) await ctx.db.setNpmLatest(name, v);
  await ctx.db.audit({ event_type: "gateway.deps_refreshed", detail: { repo: full, sha, manifests: rows.length, skipped } });
  return { manifests: rows.length, skipped };
}

/** Refreshes the one repo in scope whose manifests are oldest, if they are over a day old. */
export async function refreshDue(ctx: Ctx, now = new Date()): Promise<void> {
  const cutoff = now.getTime() - REFRESH_HOURS * 3_600_000;
  const due: { repo: RepoRef; full: string; at: number }[] = [];
  for (const name of ctx.network.repos) {
    const repo = parseTarget(name);
    if (!repo || repo.number || !inScope(ctx, repo)) continue;
    const full = `${repo.owner}/${repo.repo}`.toLowerCase();
    const at = await ctx.db.manifestsRefreshedAt(full);
    const t = at ? Date.parse(`${at.replace(" ", "T")}Z`) : 0;
    if (t < cutoff) due.push({ repo, full, at: t });
  }
  due.sort((a, b) => a.at - b.at);
  const day = now.toISOString().slice(0, 10);
  for (const d of due) {
    const claim = `deps-refresh:${day}:${d.full}`;
    if (!(await ctx.db.claimEvent(claim))) continue;
    try {
      await refreshRepo(ctx, d.repo);
    } catch (err) {
      if (outOfSubrequests(err)) {
        // Not this repo's fault: leave it unclaimed and first in line for the next run.
        await ctx.db.releaseEvent(claim);
        return;
      }
      await ctx.db.audit({ event_type: "gateway.deps_refresh_error", detail: { repo: d.full, error: err instanceof Error ? err.message.slice(0, 200) : String(err) } });
    }
    return;
  }
}

export interface Graph {
  packages: Record<string, { repo: string | null; latest: string | null }>;
  edges: { from: string; repo: string; path: string; range: string; kind: DepKind }[];
  /** Each in-scope repo's newest manifest read, null when it has none. */
  refreshed: Record<string, string | null>;
}

/**
 * The graph of the repos in scope. A package's repo is the one whose non-private manifest
 * names it; a manifest with no name, or private, publishes nothing. A package no such
 * manifest names is an outside node (repo null).
 */
export async function loadGraph(ctx: Ctx): Promise<Graph> {
  const scope = new Set(ctx.network.repos.map((r) => r.toLowerCase()));
  const [{ manifests, deps }, latest] = await Promise.all([ctx.db.allManifests(), ctx.db.npmLatest()]);
  const packages: Graph["packages"] = {};
  const refreshed: Graph["refreshed"] = Object.fromEntries([...scope].map((r) => [r, null as string | null]));
  for (const m of manifests) {
    if (!scope.has(m.repo)) continue;
    if (!refreshed[m.repo] || m.refreshed_at > refreshed[m.repo]!) refreshed[m.repo] = m.refreshed_at;
    if (m.name?.startsWith(SCOPE) && !m.private) packages[m.name] = { repo: m.repo, latest: latest[m.name] ?? null };
  }
  const edges: Graph["edges"] = [];
  for (const d of deps) {
    if (!scope.has(d.repo)) continue;
    packages[d.dep] ??= { repo: null, latest: latest[d.dep] ?? null };
    edges.push({ from: d.dep, repo: d.repo, path: d.path, range: d.range, kind: d.kind as DepKind });
  }
  return { packages, edges, refreshed };
}

/** Repos that depend on a repo's packages, or on one package, transitively and breadth first. */
export function dependants(g: Graph, repoOrPackage: string): { repo: string; depth: number }[] {
  const key = repoOrPackage.toLowerCase();
  const publishedBy = (repo: string) => Object.entries(g.packages).filter(([, p]) => p.repo === repo).map(([n]) => n);
  const pkg = Object.keys(g.packages).find((n) => n.toLowerCase() === key);
  const visited = new Set<string>();
  let frontier: string[];
  if (pkg) {
    frontier = [pkg];
    if (g.packages[pkg].repo) visited.add(g.packages[pkg].repo!);
  } else {
    visited.add(key);
    frontier = publishedBy(key);
  }
  const out: { repo: string; depth: number }[] = [];
  for (let depth = 1; frontier.length; depth++) {
    const names = new Set(frontier);
    const next: string[] = [];
    for (const e of g.edges) {
      if (!names.has(e.from) || visited.has(e.repo)) continue;
      visited.add(e.repo);
      out.push({ repo: e.repo, depth });
      next.push(...publishedBy(e.repo));
    }
    frontier = next;
  }
  return out;
}

/** The repos in scope and the outside packages a repo depends on directly. */
export function upstreams(g: Graph, repo: string): string[] {
  const key = repo.toLowerCase();
  const out = new Set<string>();
  for (const e of g.edges) {
    if (e.repo !== key) continue;
    const owner = g.packages[e.from]?.repo ?? null;
    if (owner === key) continue;
    out.add(owner ?? e.from);
  }
  return [...out];
}

/** The first plain version a range names, padded to three parts: "^7.1" is 7.1.0. */
function rangeFloor(range: string): string | null {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(range);
  return m ? `${m[1]}.${m[2] ?? 0}.${m[3] ?? 0}` : null;
}

/** Edges whose range doesn't admit the package's latest stable release on npm. */
export function behind(g: Graph): { repo: string; package: string; range: string; latest: string; size: "major" | "minor" | "patch" }[] {
  const out: ReturnType<typeof behind> = [];
  for (const e of g.edges) {
    // A repo's own packages pin each other; that is its release process, not a dependency to upgrade.
    if (g.packages[e.from]?.repo === e.repo) continue;
    const latest = g.packages[e.from]?.latest;
    const floor = rangeFloor(e.range);
    if (!latest || !floor || satisfies(latest, e.range)) continue;
    const size = bumpSize(floor, latest);
    out.push({ repo: e.repo, package: e.from, range: e.range, latest, size: size === "none" ? "major" : size });
  }
  return out;
}

export const NO_PR_HOURS = 36;
export const STALE_UPGRADE_DAYS = 14;

/** Plain lines for what needs a look: dependants with no PR, upgrades open too long, failed npm checks. */
export async function attention(ctx: Ctx, _g: Graph, now = new Date()): Promise<string[]> {
  const lines: string[] = [];
  const at = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);
  for (const u of await ctx.db.openUpgrades()) {
    const label = `${u.repo} ${u.tag}`;
    const age = now.getTime() - at(u.created_at);
    if (u.npm_state === "failed") lines.push(`The npm check failed for the upgrade from ${label}.`);
    // The npm check finishes within an hour of creation, so created_at stands in for the publication time.
    if (u.npm_state === "published" && age > NO_PR_HOURS * 3_600_000) {
      for (const d of u.dependants) {
        if (!u.prs.some((p) => p.target.toLowerCase().startsWith(`${d.toLowerCase()}#`))) {
          lines.push(`${d} has no Dependabot PR for the upgrade from ${label}, ${Math.floor(age / 3_600_000)} hours after it was published.`);
        }
      }
    }
    if (age > STALE_UPGRADE_DAYS * 86_400_000) lines.push(`The upgrade from ${label} has been open for ${Math.floor(age / 86_400_000)} days.`);
  }
  return lines;
}

/** Minutes an upgrade waits for its packages to appear on npm before the check is marked failed. */
export const NPM_WAIT_MINUTES = 60;

/**
 * Records the upgrade a published release starts: the repo's published packages at the
 * tag's version, and the repos in scope that depend on them directly. Null when the repo
 * is date-versioned, the tag isn't a stable semver, the repo publishes nothing, or the
 * release is already recorded.
 */
export async function startUpgrade(ctx: Ctx, repo: RepoRef, tag: string): Promise<number | null> {
  const key = `${repo.owner}/${repo.repo}`.toLowerCase();
  if (dateVersioned(ctx, key)) return null;
  const v = parseVersion(tag);
  if (!v || v.pre !== null) return null;
  const version = tag.trim().replace(/^v/, "");
  let refreshFailed = false;
  try {
    await refreshRepo(ctx, repo);
  } catch (err) {
    refreshFailed = true;
    // The release still goes ahead on the graph as last read.
    await ctx.db.audit({ event_type: "gateway.upgrade_refresh_failed", detail: { repo: key, tag, error: err instanceof Error ? err.message.slice(0, 200) : String(err) } });
  }
  const g = await loadGraph(ctx);
  const packages = Object.entries(g.packages)
    .filter(([, p]) => p.repo === key)
    .map(([name]) => ({ name, version }));
  if (!packages.length) {
    // Nothing published is normal; nothing known because the read failed is not.
    if (refreshFailed) await ctx.db.audit({ event_type: "gateway.upgrade_start_failed", detail: { repo: key, tag } });
    return null;
  }
  const direct = dependants(g, key)
    .filter((d) => d.depth === 1)
    .map((d) => d.repo);
  const id = await ctx.db.createUpgrade({ repo: key, tag, packages, dependants: direct });
  if (id !== null) await ctx.db.audit({ event_type: "gateway.upgrade_started", detail: { repo: key, tag, packages: packages.map((p) => p.name), dependants: direct } });
  return id;
}

/**
 * Every cron tick: moves pending upgrades on once npm lists their packages (or fails them
 * after an hour), and finishes an upgrade when each dependant's range admits the version
 * or its Dependabot PR is in planning.
 */
export async function checkUpgrades(ctx: Ctx, now = new Date()): Promise<void> {
  const open = await ctx.db.openUpgrades();
  if (!open.length) return;
  let graph: Graph | null = null;
  for (const u of open) {
    try {
      graph = await checkUpgrade(ctx, u, now, graph);
    } catch (err) {
      await ctx.db.audit({ event_type: "gateway.upgrade_check_error", detail: { repo: u.repo, tag: u.tag, error: err instanceof Error ? err.message : String(err) } });
    }
  }
}

/** One upgrade's npm check and finish check; returns the graph, loaded on first need. */
async function checkUpgrade(ctx: Ctx, u: Upgrade, now: Date, graph: Graph | null): Promise<Graph | null> {
  let state = u.npm_state;
  if (state === "pending") {
    const lists = new Map<string, string[]>();
    let all = true;
    for (const p of u.packages) {
      const versions = (await ctx.npm.versions(p.name)) ?? [];
      lists.set(p.name, versions);
      if (!versions.includes(p.version)) all = false;
    }
    if (all) {
      for (const [name, versions] of lists) await ctx.db.setNpmLatest(name, latestStable(versions));
      await ctx.db.setUpgradeNpm(u.id, "published");
      state = "published";
    } else if (now.getTime() - Date.parse(`${u.created_at.replace(" ", "T")}Z`) >= NPM_WAIT_MINUTES * 60_000) {
      await ctx.db.setUpgradeNpm(u.id, "failed");
      await ctx.db.audit({ event_type: "gateway.upgrade_npm_failed", detail: { repo: u.repo, tag: u.tag, packages: u.packages.map((p) => p.name) } });
      state = "failed";
    }
  }
  if (state === "pending") return graph;
  const g = (graph ??= await loadGraph(ctx));
  const versions = new Map(u.packages.map((p) => [p.name, p.version]));
  const done = u.dependants.every((d) => {
    const edges = g.edges.filter((e) => e.repo === d.toLowerCase() && versions.has(e.from));
    if (!edges.length) return true;
    if (edges.every((e) => satisfies(versions.get(e.from)!, e.range))) return true;
    return u.prs.some((p) => p.state === "planning" && p.target.toLowerCase().startsWith(`${d.toLowerCase()}#`));
  });
  if (done) await ctx.db.finishUpgrade(u.id);

  return graph;
}

/** Days after an upgrade finishes that Dependabot's PR is still linked to it. */
export const LINK_GRACE_DAYS = 14;

/**
 * Links a Dependabot PR to every upgrade that lists its repo as a dependant, is not failed,
 * and is open or finished in the last 14 days (an upgrade inside the current range finishes
 * before Dependabot's lockfile-only PR exists). Returns how many.
 */
export async function linkBumpPr(ctx: Ctx, target: string): Promise<number> {
  const ref = parseTarget(target);
  if (!ref) return 0;
  const repo = `${ref.owner}/${ref.repo}`.toLowerCase();
  let n = 0;
  for (const u of await ctx.db.linkableUpgrades(LINK_GRACE_DAYS)) {
    if (u.npm_state === "failed" || !u.dependants.some((d) => d.toLowerCase() === repo)) continue;
    await ctx.db.linkUpgradePr(u.id, target);
    n++;
  }
  return n;
}
