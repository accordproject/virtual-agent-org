import assert from "node:assert/strict";
import { test } from "node:test";
import { BEGIN, END, KEEP_OWNED, block, plan, registryOwners, spellings, unsupported } from "./codeowners";
import { loadAll } from "./lib";
import { DEFAULT_REVIEW, matching, riskBand } from "../gateway/src/review";

const LOW = loadAll().review.risk.low_paths;

test("codeowners adds the block after a lone default rule, and the last rule wins for kept files", () => {
  const p = plan(".github/CODEOWNERS", "* @accordproject/maintainers-concerto\n", LOW);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  assert.ok(p.after.startsWith("* @accordproject/maintainers-concerto\n\n# BEGIN low-risk paths"));
  const lines = p.after.trimEnd().split("\n");
  assert.equal(lines.at(-1), END);
  for (const l of LOW) assert.ok(lines.includes(l), l); // unowned: a pattern with no owners
  assert.ok(lines.includes("AGENT*.md @accordproject/maintainers-concerto"));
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
  for (const k of ["/.github/", "CODEOWNERS", "AGENT*.md", "CONTRIBUTING*.md", "LICENSE*", "package.json", "requirements*.txt"]) assert.ok(KEEP_OWNED.includes(k), k);
});

/**
 * The owners CODEOWNERS gives a path, as GitHub reads it: the last matching rule wins,
 * matching is case-sensitive, a leading or inner slash anchors a pattern to the root,
 * a leading `**\/` matches any folder including none, and a folder pattern covers
 * everything under it.
 */
function ownersOf(codeowners: string, path: string): string[] | null {
  let owners: string[] | null = null;
  for (const line of codeowners.split("\n")) {
    const [pattern, ...who] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith("#")) continue;
    const dir = pattern.endsWith("/");
    const body = pattern.replace(/^\//, "").replace(/\/$/, "");
    const anchored = pattern.startsWith("/") || body.includes("/");
    let re = "";
    for (let i = 0; i < body.length; i++) {
      if (body.startsWith("**/", i)) (re += "(?:.*/)?"), (i += 2);
      else if (body.startsWith("**", i)) (re += ".*"), (i += 1);
      else if (body[i] === "*") re += "[^/]*";
      else re += body[i].replace(/[.+^${}()|[\]\\?]/g, "\\$&");
    }
    if (new RegExp(`^${anchored ? "" : "(?:.*/)?"}${re}${dir ? "/.*" : "(?:/.*)?"}$`).test(path)) owners = who;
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

test("codeowners keeps an owner on everything the gateway rates high risk inside a low-risk path", () => {
  const p = plan("CODEOWNERS", "* @owners\n", LOW);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  const cfg = { ...DEFAULT_REVIEW, risk: loadAll().review.risk };
  const names = [
    // AI agents' instructions and reviewer guidance (isGuidance).
    "AGENTS.md", "agents.md", "Agents.md", "AGENT.md", "AGENTS.local.md", "CLAUDE.md", "claude.md", "Claude.md", "CLAUDE.local.md", "GEMINI.md",
    "CONVENTIONS.md", "SKILL.md", "skill.md", "llms.txt", "llms-full.txt", "copilot-instructions.md", "CONTRIBUTING.md", "contributing.md", "REVIEWING.md",
    "CODEOWNERS", ".claude/commands/x.md", ".agents/x.md", ".cursor/rules/x.mdc", ".codex/x.md", ".gemini/x.md", ".windsurf/x.md", ".continue/x.md",
    ".clinerules", ".cursorrules", ".windsurfrules", ".aider.conf.yml",
    // Licences and governance (isPolicyFile).
    "LICENSE", "LICENSE.md", "license.txt", "License.md", "LICENCE.md", "COPYING", "NOTICE", "NOTICE.txt", "notice.md", "SECURITY.md", "security.md",
    "GOVERNANCE.md", "MAINTAINERS.md", "maintainers.txt",
    // What CI runs or installs (CI_SENSITIVE), including Copilot's examples.
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc", ".yarnrc", ".yarnrc.yml", "lerna.json", "nx.json",
    "Cargo.toml", "Cargo.lock", "build.rs", "go.mod", "go.sum", "requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.py", "Gemfile", "Gemfile.lock",
    "a.csproj", "a.fsproj", "a.sln", "Directory.Build.props", "a.targets", "nuget.config", "global.json", "Dockerfile", "Dockerfile.test",
    "docker-compose.yml", "Makefile", "Taskfile.yml", "Justfile", "run.sh", "run.bash", "helpers.ps1", "run.bat", "run.cmd", ".husky/pre-commit",
    "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "gradlew", "gradlew.bat", "gradle-wrapper.properties", "conftest.py", "tox.ini",
    "noxfile.py", "setup.cfg", "tsconfig.json", "tsconfig.test.json", "jest.config.js", "vitest.config.mts", "eslint.config.cjs", "a.config.mjs",
    "a.config.ts", "a.config.cts", ".gitmodules", ".nvmrc", ".node-version", ".tool-versions", ".devcontainer/devcontainer.json",
    // review.yaml high_paths.
    "auth/x.md", "crypto/x.md", ".release-it.json", ".releaserc", "release.config.js", ".npmignore",
  ];
  const dirs = ["", "docs/", "docs/guide/", "test/", "packages/core/test/", "website/", "src/__tests__/"];
  let checked = 0;
  for (const d of dirs) {
    for (const n of names) {
      const path = d + n;
      if (riskBand(cfg, [path], 3).risk !== "high" || !matching([path], LOW).length) continue; // owned by `*` anyway
      checked++;
      assert.deepEqual(ownersOf(p.after, path), ["@owners"], path);
    }
  }
  assert.ok(checked > 300, `only ${checked} paths checked`);
  // And the folders' own docs and tests stay without an owner.
  for (const path of ["docs/guide.md", "test/a.test.js", "packages/core/test/fixtures/a.json", "website/index.md"]) assert.deepEqual(ownersOf(p.after, path), [], path);
});

test("codeowners sets the owners to the repo's registry teams, and keeps them for a repo in no area", () => {
  const cfg = { maintainers: { areas: { templates: { team: "maintainers-templates", repos: ["template-playground"] }, frontend: { team: "maintainers-frontend", repos: ["template-playground", "techdocs"] } } } };
  const teams = registryOwners(cfg, "accordproject/template-playground");
  assert.deepEqual(teams, ["@accordproject/maintainers-templates", "@accordproject/maintainers-frontend"]);
  assert.deepEqual(registryOwners(cfg, "accordproject/demo-template"), []);
  const p = plan(".github/CODEOWNERS", "# owners\n* @accordproject/maintainers @someone\n", LOW, teams);
  assert.equal(p.status, "change");
  if (p.status !== "change") return;
  assert.ok(p.after.startsWith("# owners\n* @accordproject/maintainers-templates @accordproject/maintainers-frontend\n"));
  assert.ok(!p.after.includes("@someone"));
  assert.ok(p.after.includes("CODEOWNERS @accordproject/maintainers-templates @accordproject/maintainers-frontend"));
  assert.deepEqual(plan(".github/CODEOWNERS", p.after, LOW, teams), { status: "current", path: ".github/CODEOWNERS" });
  // A repo in no area keeps the owners its `*` rule names.
  const kept = plan("CODEOWNERS", "* @someone\n", LOW, []);
  assert.ok(kept.status === "change" && kept.after.includes("CODEOWNERS @someone"));
});
