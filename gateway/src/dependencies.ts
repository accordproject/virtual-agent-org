// The dependency graph (decision 102): which repos in scope depend on which Accord Project
// packages, read from each repo's package.json files and refreshed from push events and daily.
import { outOfSubrequests, type Ctx } from "./context";
import { inScope } from "./actions";
import type { ManifestRow } from "./db";
import { parseTarget, type RepoRef } from "./github";
import { latestStable } from "./semver";

export type DepKind = "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
const KINDS: DepKind[] = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const SCOPE = "@accordproject/";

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
