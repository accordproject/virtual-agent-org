// A small semver reader for the dependency graph (decision 102). Hand-written so the
// Worker bundle stays lean. Anything it can't parse is "no match", never an error.

export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

type Triple = [number, number, number];

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
const COMPARATOR = /^(\^|~|>=|<=|>|<|=)?(.*)$/;

export function parseVersion(v: string): Version | null {
  const m = VERSION.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

function cmp(a: Triple, b: Triple): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

// Read "5", "5.1", "5.x", "5.1.2" or "*" as its numeric parts, stopping at the first wildcard.
function parsePartial(s: string): number[] | null {
  if (s === "") return [];
  const m = PARTIAL.exec(s);
  if (!m) return null;
  const parts: number[] = [];
  for (const p of m.slice(1)) {
    if (p === undefined || /^[xX*]$/.test(p)) break;
    parts.push(Number(p));
  }
  return parts;
}

// One comparator as a half-open window [lo, hi); null for hi means no upper bound.
function comparatorWindow(op: string, s: string): { lo: Triple; hi: Triple | null } | null {
  const p = parsePartial(s);
  if (!p) return null;
  const [a = 0, b = 0, c = 0] = p;
  const lo: Triple = [a, b, c];
  const next = (i: number): Triple => {
    const t: Triple = [a, b, c];
    t[i] += 1;
    for (let j = i + 1; j < 3; j++) t[j] = 0;
    return t;
  };
  const n = p.length;
  switch (op) {
    case "^": {
      if (n === 0) return { lo, hi: null };
      // The first non-zero part is the one that may not change.
      let i = 0;
      while (i < n - 1 && p[i] === 0) i++;
      return { lo, hi: next(i) };
    }
    case "~":
      return n === 0 ? { lo, hi: null } : { lo, hi: next(n === 1 ? 0 : 1) };
    case ">=":
      return { lo, hi: null };
    case ">":
      return n === 0 ? { lo, hi: lo } : { lo: n === 3 ? next(2) : next(n - 1), hi: null };
    case "<=":
      return n === 0 ? { lo: [0, 0, 0], hi: null } : { lo: [0, 0, 0], hi: n === 3 ? next(2) : next(n - 1) };
    case "<":
      return { lo: [0, 0, 0], hi: lo };
    default:
      return n === 0 ? { lo, hi: null } : { lo, hi: next(n - 1) };
  }
}

function inWindow(v: Triple, w: { lo: Triple; hi: Triple | null }, op: string): boolean {
  if (op === "<" || op === "<=") return cmp(v, w.hi ?? [Infinity, 0, 0]) < 0;
  return cmp(v, w.lo) >= 0 && (w.hi === null || cmp(v, w.hi) < 0);
}

function matchesComparator(v: Triple, token: string): boolean {
  const m = COMPARATOR.exec(token);
  if (!m) return false;
  const op = m[1] ?? "";
  if (m[2] === "") return false; // an operator with no operand
  const w = comparatorWindow(op, m[2]);
  if (!w) return false;
  if (op === ">" && w.hi === w.lo) return false; // ">*" matches nothing
  return inWindow(v, w, op);
}

export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  const alternatives = range.split("||").map((a) => a.trim());
  if (v.pre !== null) {
    // A pre-release only ever matches when the range names it exactly.
    return alternatives.some((a) => {
      const exact = parseVersion(a.replace(/^=/, ""));
      return exact !== null && exact.pre === v.pre && cmp(tuple(exact), tuple(v)) === 0;
    });
  }
  const t = tuple(v);
  return alternatives.some((alt) => {
    const tokens: string[] = [];
    for (const tok of alt.split(/\s+/).filter(Boolean)) {
      // npm allows a space after the operator: ">= 1.0.0" reads as ">=1.0.0".
      if (tokens.length > 0 && /^(\^|~|>=|<=|>|<|=)$/.test(tokens[tokens.length - 1])) tokens[tokens.length - 1] += tok;
      else tokens.push(tok);
    }
    if (tokens.length === 0) return false;
    return tokens.every((tok) => matchesComparator(t, tok));
  });
}

function tuple(v: Version): Triple {
  return [v.major, v.minor, v.patch];
}

export function latestStable(versions: string[]): string | null {
  let best: { raw: string; t: Triple } | null = null;
  for (const raw of versions) {
    const v = parseVersion(raw);
    if (!v || v.pre !== null) continue;
    const t = tuple(v);
    if (!best || cmp(t, best.t) > 0) best = { raw, t };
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
