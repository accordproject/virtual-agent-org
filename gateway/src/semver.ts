// Semver for the dependency graph (decision 102): a thin layer over npm's own `semver`
// package, so ranges read exactly as npm and Dependabot read them. What this layer adds:
// anything that isn't a version or an npm range ("workspace:*", "file:..", "npm:..") is
// "no match", never an error.

import semver from "semver";

export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

export function parseVersion(v: string): Version | null {
  const p = semver.parse(v.trim());
  if (!p) return null;
  return { major: p.major, minor: p.minor, patch: p.patch, pre: p.prerelease.length ? p.prerelease.join(".") : null };
}

export function satisfies(version: string, range: string): boolean {
  const v = semver.parse(version.trim());
  if (!v) return false;
  try {
    if (semver.validRange(range) === null) return false;
    return semver.satisfies(v, range);
  } catch {
    return false;
  }
}

export function latestStable(versions: string[]): string | null {
  let best: { raw: string; v: semver.SemVer } | null = null;
  for (const raw of versions) {
    const v = semver.parse(raw.trim());
    if (!v || v.prerelease.length) continue;
    if (!best || semver.gt(v, best.v)) best = { raw, v };
  }
  return best ? best.raw : null;
}

export function bumpSize(from: string, to: string): "major" | "minor" | "patch" | "none" {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b) return "none";
  if (a.major !== b.major) return "major";
  if (a.minor !== b.minor) return "minor";
  if (a.patch !== b.patch) return "patch";
  return "none";
}
