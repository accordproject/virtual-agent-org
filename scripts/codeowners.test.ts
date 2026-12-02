import assert from "node:assert/strict";
import { test } from "node:test";
import { BEGIN, END, KEEP_OWNED, block, plan, spellings, unsupported } from "./codeowners";
import { loadAll } from "./lib";

const LOW = loadAll().review.risk.low_paths;

test("codeowners adds the block after a lone default rule, and the last rule wins for kept files", () => {
  const p = plan(".github/CODEOWNERS", "* @accordproject/maintainers-concerto\n", LOW);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  assert.ok(p.after.startsWith("* @accordproject/maintainers-concerto\n\n# BEGIN low-risk paths"));
  const lines = p.after.trimEnd().split("\n");
  assert.equal(lines.at(-1), END);
  for (const l of LOW) assert.ok(lines.includes(l), l); // unowned: a pattern with no owners
  assert.ok(lines.includes("AGENTS.md @accordproject/maintainers-concerto"));
  assert.ok(lines.indexOf("package.json @accordproject/maintainers-concerto") > lines.indexOf("docs/**"));
});

test("codeowners keeps every default owner, and running it again changes nothing", () => {
  const p = plan("CODEOWNERS", "# owners\n* @accordproject/maintainers @someone\n", LOW);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  assert.ok(p.after.includes("/.github/ @accordproject/maintainers @someone"));
  assert.deepEqual(plan("CODEOWNERS", p.after, LOW), { status: "current", path: "CODEOWNERS" });
  // A new list of low paths replaces the old block rather than adding a second one.
  const again = plan("CODEOWNERS", p.after, [...LOW, "examples/**"]);
  assert.equal(again.status, "change");
  if (again.status === "change") assert.equal(again.after.split(BEGIN).length, 2);
});

test("codeowners leaves repos without the file alone, and sends others for a hand edit", () => {
  assert.equal(plan(null, null, LOW).status, "none");
  assert.equal(plan("CODEOWNERS", "* @a\n/src/ @b\n", LOW).status, "manual");
  assert.equal(plan("CODEOWNERS", "/src/ @b\n", LOW).status, "manual");
  assert.equal(plan("CODEOWNERS", "*\n", LOW).status, "manual");
  assert.equal(plan("CODEOWNERS", `* @a\n${BEGIN}\n*.md\n`, LOW).status, "manual");
});

test("codeowners refuses paths CODEOWNERS can't express, and keeps guidance and CI files owned", () => {
  assert.ok(unsupported("!docs/**") && unsupported("[Dd]ocs/**") && !unsupported("**/test/**"));
  assert.throws(() => block(["!docs/**"], "@a"), /can't express/);
  for (const k of ["/.github/", "CODEOWNERS", "AGENTS.md", "CONTRIBUTING.md", "package.json", "requirements*.txt"]) assert.ok(KEEP_OWNED.includes(k), k);
});

/** The owners CODEOWNERS gives a path: the last matching rule wins, and matching is case-sensitive. */
function ownersOf(codeowners: string, path: string): string[] | null {
  let owners: string[] | null = null;
  for (const line of codeowners.split("\n")) {
    const [pattern, ...who] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith("#")) continue;
    const dir = pattern.endsWith("/");
    const anchored = pattern.replace(/\/$/, "").includes("/");
    const body = pattern.replace(/^\//, "").replace(/\/$/, "");
    const re = body.split("**").map((part) => part.split("*").map((x) => x.replace(/[.+^${}()|[\]\\?]/g, "\\$&")).join("[^/]*")).join(".*");
    const full = new RegExp(`^${anchored ? "" : "(?:.*/)?"}${re}${dir ? "/.*" : "(?:/.*)?"}$`);
    if (full.test(path)) owners = who;
  }
  return owners;
}

test("codeowners never leaves AI agents' instructions without an owner, in the usual spellings", () => {
  const p = plan("CODEOWNERS", "* @accordproject/maintainers\n", LOW);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  for (const f of [
    "CLAUDE.md", "claude.md", "Claude.md", "docs/CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "agents.md", "Agents.md", "docs/AGENTS.md",
    "AGENT.md", "GEMINI.md", "CONVENTIONS.md", "skills/review/SKILL.md", "llms.txt", "docs/llms-full.txt", ".claude/commands/review.md",
    "docs/.agents/rules.md", ".cursor/rules/a.mdc", ".cursorrules", ".clinerules", ".github/copilot-instructions.md", "CONTRIBUTING.md",
  ]) {
    assert.deepEqual(ownersOf(p.after, f), ["@accordproject/maintainers"], f);
  }
  // Docs and tests themselves are left without an owner.
  for (const f of ["README.md", "docs/guide.md", "packages/core/test/a.js"]) assert.deepEqual(ownersOf(p.after, f), [], f);
  assert.deepEqual(spellings("CLAUDE.local.md"), ["CLAUDE.local.md", "claude.local.md", "Claude.local.md"]);
});
