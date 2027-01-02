# Dependency Upgrades Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a released `@accordproject` package reaches every in-scope dependant through Dependabot's PRs. Qualifying bumps are approved by maintainers, and breaking ones are planned by Felix. Releases carry the upgrade up the stack, steered by a dependency graph that the gateway keeps in D1.

**Architecture:**
- **One new module.** `gateway/src/dependencies.ts` owns the graph: reading the manifests, refreshing them, the npm check, and the upgrade records.
- **Existing seams, extended:**
  - `riskBand` and `factsFrom` in `review.ts` get the risk exception;
  - `githubEvents.ts` gets the push, release and Dependabot-PR hooks, plus the new `release_after_bump` wake;
  - `postDecision` gets the routing to maintainers only;
  - `actions.ts` gets `github.issue`.
- **Agents read the graph** through the read-only `dependency_graph` tool.

**Tech Stack:** a Cloudflare Worker in TypeScript, D1 (SQLite), vitest with the in-memory D1 and the fakes in `gateway/test/helpers.ts`, and the GitHub REST and GraphQL APIs through `gateway/src/github.ts`. The npm registry is read over plain HTTPS.

**Spec:** `docs/superpowers/specs/2027-01-02-dependency-upgrades-design.md` (decision 102). Read it before starting any task.

## Global Constraints

- **No new `auto` action kind.** `github.issue` is `{ risk: medium, executor: github }`, and never `auto`.
- **The risk exception applies only when all of these hold:**
  - the author is `dependabot` (GraphQL) or `dependabot[bot]` (REST) and is a Bot;
  - every changed file matches `(^|/)(package\.json|package-lock\.json|npm-shrinkwrap\.json)$`;
  - in each changed `package.json`, only the values of existing `@accordproject/*` keys in `dependencies`, `devDependencies` or `peerDependencies` differ;
  - nothing else in the file differs.

  A manifest that fails to parse means the PR stays high.
- **`github.fix_pr` refuses every `DEPENDENCY_FILE` path,** on every PR, Dependabot's included.
- **Qualifying bump cards go to maintainers only.** The owner gets the card at once if `maintainersFor` is empty, and after **3 days** undecided.
- **Timings and caps:**
  - the npm check gives up **60 minutes** after the release event;
  - a dependant with no linked PR is flagged after **36 hours**;
  - an open upgrade is flagged after **14 days**;
  - the batching hold lasts **3 days**;
  - `release_after_bump` runs at most once per repo per day (UTC).
- **Date-versioned repos** (`github.date_versioned`) never start an upgrade; their releases are websites.
- **Every fetch** is wrapped as `(input, init) => fetch(input, init)`.
- **Custom tools always answer:** expected failures throw `ToolError`, never an unhandled error.
- **Code conventions:** British English in user-facing text. Conventional Commits with `git commit -s`. Run `npm run compile` after any config change, and never hand-edit `network.json`.
- **Tests:** every behaviour change gets a test, using `makeTestCtx()`. No real API calls.

## Review Focus

1. **A `package.json` that won't parse, or has a BOM or trailing comma,** during a graph refresh. That manifest is skipped and recorded in the audit; the rest of the repo refreshes, and nothing throws. *(Task 4 test)*
2. **A Dependabot PR that adds an `@accordproject` dependency, changes `overrides`, or bumps a non-Accord dependency.** It stays high. *(Task 6 tests)*
3. **A Dependabot PR that opens before the npm check has finished** (the upgrade is still `pending`). It's still linked. *(Task 8 test)*
4. **An outside package that npm doesn't know (404), or one with only pre-releases.** `latest` is null and it is never "behind". *(Task 2 and Task 5 tests)*
5. **A refresh that runs out of Worker subrequests part-way.** The repo's old rows stay, its claim is released, and the next run retries. *(Task 4 test)*

---

### Task 1: Semver helpers

**Files:**
- Create: `gateway/src/semver.ts`
- Test: `gateway/test/dependencies.test.ts` (new test area, and add it to the list in `AGENTS.md` › Conventions › Tests)

**Interfaces:**
- Produces:
  - `parseVersion(v: string): { major: number; minor: number; patch: number; pre: string | null } | null`, which accepts a leading `v`;
  - `satisfies(version: string, range: string): boolean` for exact, `^`, `~`, `>=`, `>`, `<=`, `<`, `*`, `x` and `||`, and space-separated AND;
  - `latestStable(versions: string[]): string | null`;
  - `bumpSize(from: string, to: string): "major" | "minor" | "patch" | "none"`.
  - Pre-releases satisfy a range only when compared exactly.

- [ ] **Step 1: Write the failing tests**

```ts
describe("semver", () => {
  it("matches caret ranges, including 0.x", () => {
    expect(satisfies("5.2.1", "^5.0.0")).toBe(true);
    expect(satisfies("6.0.0", "^5.0.0")).toBe(false);
    expect(satisfies("0.3.1", "^0.2.0")).toBe(false);
    expect(satisfies("0.2.9", "^0.2.0")).toBe(true);
  });
  it("matches tilde, exact, comparators, x-ranges and ||", () => {
    expect(satisfies("5.0.4", "~5.0.0")).toBe(true);
    expect(satisfies("5.1.0", "~5.0.0")).toBe(false);
    expect(satisfies("5.0.0", "5.0.0")).toBe(true);
    expect(satisfies("5.0.1", "5.0.0")).toBe(false);
    expect(satisfies("3.1.0", ">=3.0.0 <4.0.0")).toBe(true);
    expect(satisfies("7.1.1", "^6.3.0 || ^7.0.0")).toBe(true);
    expect(satisfies("5.9.0", "5.x")).toBe(true);
  });
  it("keeps pre-releases out of ranges", () => {
    expect(satisfies("6.0.0-beta.1", "^5.0.0")).toBe(false);
    expect(satisfies("6.0.0-beta.1", ">=5.0.0")).toBe(false);
  });
  it("finds the latest stable and the size of a bump", () => {
    expect(latestStable(["5.0.0", "5.2.1", "6.0.0-beta.1", "5.10.0"])).toBe("5.10.0");
    expect(latestStable(["6.0.0-beta.1"])).toBeNull();
    expect(bumpSize("5.0.0", "v6.0.0")).toBe("major");
    expect(bumpSize("5.0.0", "5.1.0")).toBe("minor");
    expect(bumpSize("5.0.0", "5.0.0")).toBe("none");
  });
  it("treats junk as no match", () => {
    expect(satisfies("5.0.0", "github:accordproject/concerto")).toBe(false);
    expect(parseVersion("latest")).toBeNull();
  });
});
```

- [ ] **Step 2: Run them and see them fail.** `cd gateway && npx vitest run test/dependencies.test.ts`. Expected: FAIL, "Cannot find module ../src/semver".
- [ ] **Step 3: Implement `gateway/src/semver.ts`** with the four exports above. No new npm dependency: a small hand-written parser, because the Worker bundle stays lean. `satisfies` returns false, rather than throwing, for any range it can't parse.
- [ ] **Step 4: Run them and see them pass.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): add semver range matching for the dependency graph (decision 102)"`

---

### Task 2: The npm client, manifest paths and PR base

**Files:**
- Create: `gateway/src/npm.ts`
- Modify:
  - `gateway/src/context.ts` (add `npm: NpmRegistry` to `Ctx` and build it);
  - `gateway/src/github.ts` (`PR_DETAIL` and `PrDetail`; new `manifestPaths`; new `createIssue`);
  - `gateway/test/helpers.ts` (`fakeNpm()`, the fake GitHub's new methods and fields, and `makeTestCtx` wiring `npm`).
- Test: `gateway/test/github.test.ts`, `gateway/test/dependencies.test.ts`

**Interfaces:**
- Produces:
  - `class NpmRegistry { constructor(fetchImpl?: typeof fetch); versions(name: string): Promise<string[] | null> }`: GET `https://registry.npmjs.org/<name with / encoded as %2f>`, with `accept: application/vnd.npm.install-v1+json`. It returns the keys of `versions`, `null` on a 404, and throws on any other status;
  - `GitHub.manifestPaths(r: RepoRef, sha: string): Promise<string[]>`: GET `/repos/{o}/{r}/git/trees/{sha}?recursive=1`, keeping blobs whose path matches `(^|/)package\.json$` and contains no `node_modules/` segment. It throws if GitHub reports `truncated: true`;
  - `GitHub.createIssue(r: RepoRef, title: string, body: string): Promise<{ number: number; html_url: string }>`;
  - `PrDetail` gains `baseRefOid: string`, and `author: { login: string; __typename?: string } | null`.
- Fakes:
  - `fakeNpm(versions: Record<string, string[] | null>)` records calls in `.calls`;
  - the fake GitHub gains `trees: Record<string, string[]>` (keyed by `owner/repo@sha`), `files: Record<string, string>` (keyed by `owner/repo@ref:path`, served by `fileText`), `issues: {repo, title, body}[]` with `createIssue`, `baseRefOid` (default `"base000"`) and `authorType` (default `"User"`).

- [ ] **Step 1: Write the failing tests**

```ts
// github.test.ts
it("lists package.json paths outside node_modules and refuses a truncated tree", async () => {
  // a fake fetch returning tree entries for package.json, packages/a/package.json,
  // node_modules/x/package.json and docs/package.json.txt
  expect(await gh.manifestPaths({ owner: "accordproject", repo: "concerto" }, "abc")).toEqual(["package.json", "packages/a/package.json"]);
  // truncated: true makes it throw /truncated/
});
it("asks for baseRefOid and the author's __typename", () => {
  // assert that the PR_DETAIL query string sent contains "baseRefOid" and "author { login __typename }"
});
// dependencies.test.ts
it("reads versions from npm, null for an unknown package", async () => {
  // fake fetch: 200 {versions: {"5.0.0":{}, "5.1.0":{}}} for @accordproject/concerto-core; 404 otherwise
  expect(await new NpmRegistry(fakeFetch).versions("@accordproject/concerto-core")).toEqual(["5.0.0", "5.1.0"]);
  expect(await new NpmRegistry(fakeFetch).versions("@accordproject/nope")).toBeNull();
  // the URL requested was https://registry.npmjs.org/@accordproject%2fconcerto-core
});
```

- [ ] **Step 2: Run them and see them fail.** `npx vitest run test/github.test.ts test/dependencies.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the methods, fields, fakes and `Ctx.npm` as set out in Interfaces. `makeTestCtx` defaults `npm` to `fakeNpm({})`.
- [ ] **Step 4: Run the whole gateway suite and see it pass.** `cd gateway && npx vitest run`. Expected: PASS, including the existing fetch-binding regression test.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): read npm versions, manifest paths and a PR's base (decision 102)"`

---

### Task 3: The schema and Db methods

**Files:**
- Create: `gateway/migrations/0020_dependencies.sql`
- Modify: `gateway/src/db.ts`
- Test: `gateway/test/dependencies.test.ts`

**Interfaces:**
- **The tables.** All repo names and targets are lower case.

```sql
CREATE TABLE manifests (repo TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, name TEXT, version TEXT,
  private INTEGER NOT NULL DEFAULT 0, refreshed_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (repo, path));
CREATE TABLE manifest_deps (repo TEXT NOT NULL, path TEXT NOT NULL, dep TEXT NOT NULL, range TEXT NOT NULL,
  kind TEXT NOT NULL, PRIMARY KEY (repo, path, dep, kind));            -- kind: dependencies | devDependencies | peerDependencies
CREATE TABLE npm_packages (name TEXT PRIMARY KEY, latest TEXT, checked_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE upgrades (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, tag TEXT NOT NULL,
  packages TEXT NOT NULL,                                               -- JSON [{name, version}]
  npm_state TEXT NOT NULL DEFAULT 'pending',                            -- pending | published | failed
  created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT, UNIQUE (repo, tag));
CREATE TABLE upgrade_dependants (upgrade_id INTEGER NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (upgrade_id, repo));
CREATE TABLE upgrade_prs (upgrade_id INTEGER NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',                                   -- open | failing | planning | merged | closed
  opened_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (upgrade_id, target));
CREATE TABLE upgrade_issues (key TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));                  -- key: "<package>@<major>"
ALTER TABLE decisions ADD COLUMN maintainers_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE decisions ADD COLUMN owner_notified_at TEXT;
```

- **The `Db` methods:**
  - `replaceManifests(repo: string, sha: string, rows: ManifestRow[]): Promise<void>`: one `batch`, deleting the repo's old `manifests` and `manifest_deps` rows, then inserting the new ones;
  - `allManifests(): Promise<{ manifests: Manifest[]; deps: ManifestDep[] }>`;
  - `manifestsRefreshedAt(repo: string): Promise<string | null>`;
  - `setNpmLatest(name: string, latest: string | null)`, and `npmLatest(): Promise<Record<string, string | null>>`;
  - `createUpgrade(u: { repo; tag; packages: { name; version }[]; dependants: string[] }): Promise<number | null>`, which returns null when `(repo, tag)` already exists;
  - `openUpgrades(): Promise<Upgrade[]>`, meaning `done_at IS NULL`, with dependants and PRs joined;
  - `setUpgradeNpm(id, state)`, and `finishUpgrade(id)`;
  - `linkUpgradePr(upgradeId, target)`, which is idempotent;
  - `setUpgradePrState(target, state)`, which applies to every upgrade that target is linked to;
  - `upgradeIssue(key)`, and `recordUpgradeIssue(key, repo, number, url)`;
  - `isTracked` also counts `upgrade_prs` rows in state `open`, `failing` or `planning`;
  - `createDecision` takes an optional `maintainersOnly?: boolean`;
  - `openMaintainerOnly(olderThanDays: number): Promise<Decision[]>`, for open decisions with `maintainers_only = 1`, `owner_notified_at IS NULL` and `created_at` older than the given number of days;
  - `setOwnerNotified(id)`.
- **The types** `ManifestRow`, `Manifest`, `ManifestDep` and `Upgrade` are exported from `db.ts`.

- [ ] **Step 1: Write the failing tests.** One `it` per group:
  - the replace-and-read round trip, where the second replace removes old paths;
  - `createUpgrade` is unique per `(repo, tag)`;
  - `linkUpgradePr` twice leaves one row;
  - `setUpgradePrState` updates every upgrade the target is linked to;
  - `isTracked("accordproject/template-engine#9")` is true once linked and `open`, and false once `merged`;
  - `openMaintainerOnly(3)` returns a 4-day-old flagged decision, and not a 2-day-old one or an unflagged one.
- [ ] **Step 2: Run them and see them fail.** `npx vitest run test/dependencies.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration and the methods.
- [ ] **Step 4: Run the whole suite and see it pass.** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): store manifests, npm versions and upgrades (decision 102)"`

---

### Task 4: Refreshing the graph

**Files:**
- Create: `gateway/src/dependencies.ts`
- Modify:
  - `gateway/src/githubEvents.ts` (`normalise` handles `push`; `applyEvent` refreshes; `dailyCheck` refreshes);
  - `docs/setup.md` (the App subscribes to **Push** events; add it to the event list in step 4).
- Test: `gateway/test/dependencies.test.ts`, `gateway/test/github.test.ts`

**Interfaces:**
- Consumes:
  - `GitHub.defaultHead`, `GitHub.manifestPaths` and `GitHub.fileText`;
  - `Db.replaceManifests` and `Db.manifestsRefreshedAt`;
  - `NpmRegistry.versions`, `latestStable` and `Db.setNpmLatest`.
- Produces:
  - `parseManifest(text: string): { name: string | null; version: string | null; private: boolean; deps: { dep: string; range: string; kind: DepKind }[] } | null`. It keeps only `@accordproject/*` keys, strips a BOM, and returns null on invalid JSON;
  - `refreshRepo(ctx: Ctx, repo: RepoRef): Promise<{ manifests: number; skipped: string[] }>`. It audits `gateway.deps_refreshed` with `{repo, sha, manifests, skipped}`, and updates `npm_packages` for every `@accordproject` package named as a dependency or published by the repo;
  - `refreshDue(ctx: Ctx, now?: Date): Promise<void>`. It refreshes at most **one** repo per call: the in-scope repo whose `manifestsRefreshedAt` is oldest or null, if older than 24 hours. It claims `deps-refresh:<date>:<repo>` with `db.claimEvent`, and on `outOfSubrequests` releases the claim and returns;
  - a `Normalised` push event: `event: "push"`, `target: "owner/repo"`, `detail: <after sha>`. It's produced only when `p.ref === "refs/heads/" + p.repository.default_branch` and some commit's `added`, `modified` or `removed` path matches `(^|/)package\.json$`.

- [ ] **Step 1: Write the failing tests**

```ts
it("parses a manifest, keeping only Accord Project dependencies", () => {
  expect(parseManifest('﻿{"name":"@accordproject/template-engine","version":"5.4.0","dependencies":{"@accordproject/concerto-core":"^5.0.0","lodash":"4.17.21"},"peerDependencies":{"@accordproject/concerto-cto":"^5.0.0"}}'))
    .toEqual({ name: "@accordproject/template-engine", version: "5.4.0", private: false, deps: [
      { dep: "@accordproject/concerto-core", range: "^5.0.0", kind: "dependencies" },
      { dep: "@accordproject/concerto-cto", range: "^5.0.0", kind: "peerDependencies" }] });
  expect(parseManifest('{"name": "x",}')).toBeNull();
});
it("refreshes a repo, skipping a manifest that won't parse", async () => {
  // fake: defaultHead sha "h1"; tree h1 = ["package.json","packages/a/package.json","packages/bad/package.json"]; bad has a trailing comma
  const r = await refreshRepo(ctx, { owner: "accordproject", repo: "template-engine" });
  expect(r).toEqual({ manifests: 2, skipped: ["packages/bad/package.json"] });
  // allManifests() now holds the two manifests at sha h1; npm_packages holds the latest stable for each dependency
});
it("refreshes one stale repo per run, and gives its claim back when out of subrequests", async () => {
  // first call refreshes one repo (audit row); a fake GitHub that throws "Too many subrequests" leaves old rows and releases the claim
});
// github.test.ts
it("turns a push to the default branch that touches a package.json into a refresh", async () => {
  // a push to refs/heads/main with commits[0].modified ["packages/x/package.json"] refreshes that repo;
  // a push to another branch, or one touching only src/, is ignored
});
```

- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** `parseManifest`, `refreshRepo`, `refreshDue`, the `push` case in `normalise`, and the `push` case in `applyEvent`, which calls `refreshRepo`. Call `refreshDue(ctx)` in `index.ts`'s cron, next to `dailyCheck`, with the same `.catch` audit pattern (`gateway.deps_refresh_error`).
- [ ] **Step 4: Run the whole suite and see it pass.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): keep the dependency graph current from manifests (decision 102)"`

---

### Task 5: The graph queries and the `dependency_graph` tool

**Files:**
- Modify:
  - `gateway/src/dependencies.ts`;
  - `gateway/src/toolDefs.ts` (the `dependency_graph` tool, with `owner: null`, because it's read-only and Felix, Ada and Vera all need it);
  - `gateway/src/tools.ts` (its handler).
- Test: `gateway/test/dependencies.test.ts`, `gateway/test/tools.test.ts`

**Interfaces:**
- Consumes: `Db.allManifests`, `Db.npmLatest`, `Db.openUpgrades`, `satisfies` and `bumpSize`.
- Produces:
  - `type Graph = { packages: Record<string, { repo: string | null; latest: string | null }>; edges: { from: string; repo: string; path: string; range: string; kind: DepKind }[]; refreshed: Record<string, string | null> }`. Here `from` is the package name, and `repo` is the dependant repo;
  - `loadGraph(ctx: Ctx): Promise<Graph>`. An `@accordproject` package that no in-scope, non-private manifest names is an outside node (`repo: null`);
  - `dependants(g: Graph, repoOrPackage: string): { repo: string; depth: number }[]`, transitive in breadth-first order, not counting the repo itself. Cycles are visited once;
  - `upstreams(g: Graph, repo: string): string[]`, the direct upstream repos in scope and outside packages;
  - `behind(g: Graph): { repo: string; package: string; range: string; latest: string; size: "major" | "minor" | "patch" }[]`, for edges whose range doesn't admit `latest`. A null `latest` never counts;
  - `attention(ctx: Ctx, g: Graph, now?: Date): Promise<string[]>`, one plain line per item: a dependant with no linked PR 36 hours after its upgrade was published; an upgrade open for more than 14 days; an upgrade whose npm check failed.
- **The tool's input:** `{ repo?: string; package?: string }`, where at most one may be given.
- **The tool's output:** JSON with `refreshed_oldest`; with `repo`, its `dependants` and `upstreams`; with `package`, its `dependants`; always `behind` and `attention`; and `upgrades` (each open upgrade with its dependants and PR states). An unknown repo or package raises `ToolError("… isn't in the graph")`. An empty graph answers with `refreshed_oldest: null` and empty lists, not an error.
- **Description** (exact text): "The dependency graph between the Accord Project repos in scope, kept by the gateway from each repo's package.json files (decision 102): who depends on a repo or package, a repo's upstreams, which repos are behind the latest stable release on npm and by how much, open upgrades with their Dependabot PRs and states, and what needs attention. Says how fresh the graph is. Read-only."

- [ ] **Step 1: Write the failing tests.** Use this fixture: concerto publishes `@accordproject/concerto-core` at 5.2.1 latest; codegen depends on it at `^5.0.0`; template-engine depends on codegen at `^7.1.0` (codegen latest 8.0.0) and on concerto-core; template-archive's cicero-cli depends on template-engine, and template-engine on cicero-core (the cycle).

```ts
expect(dependants(g, "accordproject/concerto")).toEqual([
  { repo: "accordproject/concerto-codegen", depth: 1 }, { repo: "accordproject/template-engine", depth: 1 },
  { repo: "accordproject/template-archive", depth: 2 }]);            // the cycle back to template-engine isn't repeated
expect(behind(g)).toEqual([{ repo: "accordproject/template-engine", package: "@accordproject/concerto-codegen", range: "^7.1.0", latest: "8.0.0", size: "major" }]);
// an outside package with latest null is in packages with repo null and never in behind
// tools.test.ts: dependency_graph with {repo: "accordproject/concerto"} returns the dependants above;
// {repo: "accordproject/nope"} returns a ToolError message; with no rows it answers refreshed_oldest null
// attention: an upgrade published 37 hours ago whose dependant has no PR gives one line naming the dependant
```

- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** the functions, the tool definition and the handler.
- [ ] **Step 4: Run the whole suite and see it pass.** Expected: PASS. The tools test that checks every agent's tool list still passes, since `owner: null` adds it everywhere.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): add the dependency_graph tool (decision 102)"`

---

### Task 6: The risk exception

**Files:**
- Modify: `gateway/src/review.ts`, and `ARCHITECTURE.md` (one bullet under the safety rules describing the exception exactly as in Global Constraints)
- Test: `gateway/test/review.test.ts`

**Interfaces:**
- Consumes: `parseManifest`'s JSON handling (use `JSON.parse` directly here on whole files), `GitHub.fileText`, and `PrDetail.baseRefOid` and `author.__typename`.
- Produces:
  - `isAccordBumpManifest(base: string, head: string): boolean`: true when both parse and every difference is a changed value under an existing `@accordproject/*` key in the three dependency maps;
  - `riskBand(cfg, files, lines, opts?: { accordBump?: boolean })`: with `accordBump`, dependency-file and line-count reasons don't count, and every other reason still gives high. The result is `{ risk: "medium", reasons: ["Dependabot bump of @accordproject packages only"] }` when nothing else applies;
  - `PrFacts.accord_bump: boolean`, and `factsFrom(cfg, ref, pr, files, runs, now?, accordBump = false)`;
  - `prFacts` works out `accordBump`:
    - the author is `dependabot` with `__typename === "Bot"`;
    - every file matches the bump-files pattern, and there are at most 3,000 of them;
    - then, for each changed `package.json`, `fileText` at `baseRefOid` and at `headRefOid` passes `isAccordBumpManifest`.

    A missing base file or a read error means false.

- [ ] **Step 1: Write the failing tests**

```ts
const base = '{"name":"x","dependencies":{"@accordproject/concerto-core":"^5.0.0","lodash":"4.17.21"}}';
expect(isAccordBumpManifest(base, base.replace("^5.0.0", "^5.2.1"))).toBe(true);
expect(isAccordBumpManifest(base, base.replace("4.17.21", "4.17.22"))).toBe(false);                 // non-Accord bump
expect(isAccordBumpManifest(base, base.replace('"lodash"', '"@accordproject/markdown-common":"^2.0.0","lodash"'))).toBe(false); // added key
expect(isAccordBumpManifest(base, base.replace('"name":"x"', '"name":"x","overrides":{"a":"1"}'))).toBe(false);
expect(isAccordBumpManifest(base, "{not json")).toBe(false);
expect(riskBand(cfg, ["package.json", "package-lock.json"], 9000, { accordBump: true })).toEqual({ risk: "medium", reasons: ["Dependabot bump of @accordproject packages only"] });
expect(riskBand(cfg, ["package.json", ".github/dependabot.yml"], 10, { accordBump: true }).risk).toBe("high");
expect(riskBand(cfg, ["package.json"], 10).risk).toBe("high");                                      // unchanged without the flag
// prFacts: the fake PR by author "dependabot", authorType "Bot", files package.json and package-lock.json, with base and head manifests
//   differing only in an @accordproject range, gives risk "medium" and accord_bump true;
//   the same PR by author "samlee" gives "high"; a read error on the base file gives "high"
```

- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** it as set out in Interfaces. Leave `ciSensitivePaths` unchanged.
- [ ] **Step 4: Run the whole suite and see it pass.** Expected: PASS, with existing risk tests unchanged.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): rate Dependabot's Accord Project bumps medium (decision 102)"`

---

### Task 7: Narrowing `github.fix_pr`, and routing bump cards to maintainers

**Files:**
- Modify:
  - `gateway/src/tools.ts` (around line 550: refuse `DEPENDENCY_FILE` paths on every PR; when creating a `github.merge` decision whose facts have `accord_bump`, pass `maintainersOnly: true`);
  - `gateway/src/agents.ts` (`postDecision`);
  - `gateway/src/githubEvents.ts` (`dailyCheck` calls the fallback).
- Test: `gateway/test/tools.test.ts`, `gateway/test/decisions.test.ts`

**Interfaces:**
- Consumes: `PrFacts.accord_bump`, `postMaintainerCards` (returns the names it sent to), `Db.openMaintainerOnly` and `Db.setOwnerNotified`.
- Produces:
  - in `postDecision(ctx, d)`, when `d.maintainers_only` is 1 and `postMaintainerCards` returned at least one name, it returns without posting the owner's cards. Otherwise it behaves as today, and then calls `setOwnerNotified(d.id)`;
  - `ownerFallback(ctx: Ctx): Promise<number>` in `agents.ts`. For each decision from `openMaintainerOnly(3)`, it sends the owner the card by the usual `approvals_app` path, with a first line reading `No maintainer has decided this in 3 days.`, then calls `setOwnerNotified`. It returns the count. It's called from `dailyCheck` once the daily check is due.
- **The `fix_pr` refusal text:** `payload.files: a fix may not change dependency files (<paths>); say in your report what dependency change is needed (decision 102)`.

- [ ] **Step 1: Write the failing tests**

```ts
// tools.test.ts: github.fix_pr on a dependabot[bot] PR with files ["package.json", "src/a.ts"] is refused with /may not change dependency files/;
//   with ["src/a.ts"] it's queued (update the existing test that allowed dependency files on a bot's PR)
// decisions.test.ts:
//   a github.merge on an accord-bump PR with a maintainer who can decide: the maintainer gets a DM card, and the owner gets none (no Telegram send, no Discord owner card)
//   the same with no eligible maintainer: the owner gets the card at once
//   ownerFallback after 4 days: the owner gets the card with the 3-day line, once only (a second call sends nothing)
//   a github.merge on an ordinary PR still reaches the owner as today
```

- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** it as set out in Interfaces.
- [ ] **Step 4: Run the whole suite and see it pass.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): send Accord Project bump cards to maintainers first; no dependency files in CI fixes (decision 102)"`

---

### Task 8: Upgrades: from a release to the linked PRs

**Files:**
- Modify: `gateway/src/dependencies.ts`, `gateway/src/githubEvents.ts`, `gateway/src/index.ts`
- Test: `gateway/test/dependencies.test.ts`, `gateway/test/github.test.ts`

**Interfaces:**
- Consumes:
  - `refreshRepo`, `loadGraph` and `dependants` (direct only, `depth === 1`);
  - `Db.createUpgrade`, `Db.openUpgrades`, `Db.setUpgradeNpm`, `Db.linkUpgradePr`, `Db.setUpgradePrState` and `Db.finishUpgrade`;
  - `NpmRegistry.versions`.
- Produces:
  - `startUpgrade(ctx: Ctx, repo: RepoRef, tag: string): Promise<number | null>`. It's skipped (null) when the repo is in `github.date_versioned`, the tag isn't a stable semver, or the repo publishes nothing. It refreshes the repo, then records the published packages at the tag's version (without the `v`) and the direct dependants in scope;
  - `checkUpgrades(ctx: Ctx, now?: Date): Promise<void>`, called every cron tick after `refreshDue`. For each `pending` upgrade, if every package lists the version, the upgrade becomes `published` and updates `npm_packages`. If 60 minutes have passed since `created_at`, it becomes `failed`, with a `gateway.upgrade_npm_failed` audit. It also finishes an upgrade once every dependant's current range admits the version, or has a PR in state `planning`;
  - `linkBumpPr(ctx: Ctx, target: string): Promise<number>`. It links a Dependabot PR to every open upgrade (pending or published) whose dependants include the PR's repo, and returns the count;
  - `applyEvent` hooks:
    - `release.published` calls `startUpgrade`, as well as today's announce wake;
    - `pull_request.opened` with `authorBot` and actor `dependabot[bot]` calls `linkBumpPr`;
    - `workflow_run.completed` failing on a linked PR calls `setUpgradePrState(target, "failing")`;
    - `onClosed` calls `setUpgradePrState(target, merged ? "merged" : "closed")`.

- [ ] **Step 1: Write the failing tests**

```ts
// release.published for concerto v5.3.0 creates an upgrade with dependants [concerto-codegen, markdown-transform, …] and npm_state pending
// release.published for a date-versioned repo (template-playground v2027.01.02) creates none
// checkUpgrades: npm lists 5.3.0 for every package → published; none after 61 minutes → failed, with an audit row
// a dependabot[bot] PR opened in concerto-codegen while the upgrade is still pending is linked (Review Focus 3); a contributor's PR isn't
// the linked PR counts as tracked, so a failed workflow_run on it queues ci_failed (the existing queueCiFailed path), and its state becomes failing
// merging it sets state merged
```

- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** it as set out in Interfaces.
- [ ] **Step 4: Run the whole suite and see it pass.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): follow each release's upgrade through Dependabot's PRs (decision 102)"`

---

### Task 9: The `release_after_bump` wake

**Files:**
- Modify:
  - `gateway/src/db.ts` (`WakeTrigger`);
  - `gateway/src/config.ts` (the `github_wakes` key);
  - `scripts/compile.ts` (`GITHUB_WAKES`);
  - `config/network.yaml` (`budgets.github_wakes.release_after_bump: { daily: 5, usd: 1.00 }`, with a comment citing decision 102);
  - `config/models.yaml` (Felix: `release: { tier: standard, effort: medium }`);
  - `gateway/src/githubEvents.ts` (queue it, `recheck`, `start`, `wakePrompt`);
  - `gateway/src/generated/network.json` (via `npm run compile`).
- Test: `gateway/test/github.test.ts`

**Interfaces:**
- Consumes: `loadGraph`, `dependants` and `Db.queueWake`.
- Produces:
  - when a linked PR merges (`onClosed`, merged) and its repo has in-scope dependants, it calls `queueWake({ trigger: "release_after_bump", target: "<owner/repo>", sha: <UTC date YYYY-MM-DD>, agent: "felix" })`. The unique `(trigger, target, sha)` is what gives once per repo per day;
  - `recheck` always says go for this trigger;
  - `start` runs it as Felix's `release` task model (`taskModel(ctx, "felix", "release")`);
  - the `wakePrompt` text, exactly:

```
GitHub wake: an @accordproject dependency bump merged in <owner/repo>, which other repos in scope depend on.
Follow "Releasing after a dependency bump" in your instructions, for this repo only. Then end the session.
```

- [ ] **Step 1: Write the failing tests.**
  - Merging a linked bump in concerto-codegen, which has dependants, queues one wake for today. A second merge the same day queues nothing new.
  - Merging a linked bump in template-playground, which has no dependants, queues none.
  - `wakePrompt` returns the text above.
  - `compile` rejects nothing, because the trigger is known.
- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** it as set out in Interfaces, then run `npm run compile`.
- [ ] **Step 4: Run `npm test` from the repo root and see it pass.** Expected: config check, type-check and gateway tests all PASS.
- [ ] **Step 5: Commit**, including `network.json`. `git commit -s -m "feat(gateway): wake Felix to release after a dependency bump merges (decision 102)"`

---

### Task 10: The `github.issue` action kind

**Files:**
- Modify:
  - `gateway/src/actions.ts` (the `githubIssue` spec, registered as `"github.issue"`);
  - `gateway/src/maintainerApprovals.ts` (`MAINTAINER_KINDS` gains `"github.issue"`);
  - `gateway/src/toolDefs.ts` (the payload example line in `request_action` gains `github.issue {title, body, prs}`);
  - `config/permissions.yaml` (`github.issue: { risk: medium, executor: github }`; Felix's `requestable` gains `github.issue` and `github.comment`; update the decision 89 comment to list issues);
  - `gateway/src/generated/network.json`.
- Test: `gateway/test/actions.test.ts`, `gateway/test/decisions.test.ts`

**Interfaces:**
- Consumes: `GitHub.createIssue`, `Db.upgradeIssue`, `Db.recordUpgradeIssue` and `Db.setUpgradePrState`.
- Produces:
  - **validate.** The target is `owner/repo` in scope, with no number. The payload is:
    - `title`, required, at most 200 characters, matching `^Upgrade to (@accordproject/[\w.-]+) v?(\d+)\.\d+\.\d+ across the stack$`;
    - `body`, required, at most 20,000 characters;
    - `prs`, optional, a list of up to 20 `owner/repo#n` targets in scope.

    Unknown fields are refused;
  - **describe.** `Open an issue in <target>: <title>`, with the body as a block and the PRs listed;
  - **execute.** The key is `<package>@<major>` from the title.
    - If `upgradeIssue(key)` exists and GitHub's `issueState` says it's open, it returns `{ ok: false, result: "An upgrade issue for <key> is already open: <url>. Comment on it instead." }`.
    - Otherwise it runs `createIssue`, then `recordUpgradeIssue`, then `setUpgradePrState(pr, "planning")` for each of `prs`, and returns `Opened <url>`. In a dry run it returns the usual `DRY RUN` text.

- [ ] **Step 1: Write the failing tests.**
  - validate accepts the example title, and refuses `Upgrade concerto` with a message naming the title format;
  - it refuses `prs` outside the scope;
  - execute opens the issue and marks the PRs `planning`;
  - a second execute for the same key, while the first is open, is refused with "already open";
  - after the first is closed, a second opens;
  - `decisions.test.ts`: a maintainer of the target repo may decide a medium `github.issue`.
- [ ] **Step 2: Run them and see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement** it as set out in Interfaces, then run `npm run compile`.
- [ ] **Step 4: Run `npm test` and see it pass.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -s -m "feat(gateway): add github.issue for Felix's upgrade plans (decision 102)"`

---

### Task 11: The agents' instructions and the docs

**Files:**
- Modify:
  - `agents/felix.md`: the release run, a new "Dependency upgrades" section, and "Releasing after a dependency bump";
  - `agents/ada.md`: check-ins read `dependency_graph` `attention`;
  - `agents/vera.md`: the weekly "who's behind" table;
  - `agents/mira.md`: only if her `request_ci_fix` step excludes bots' bump PRs; otherwise leave it;
  - `AGENTS.md`: layout row for `dependencies.ts` and `npm.ts`, and `dependencies` in the test areas (if Task 1 didn't already add it);
  - `README.md`, if it lists modules.

**Interfaces:** `agents/*.md` are instructions to a model: plain, numbered steps, naming the tool and payload shape. Each item below becomes steps in the named section.

- [ ] **Step 1: Felix's release run, step 2 ("Skip the repo when").** Replace the `chore`/`build` bullet's effect so that a merged PR from `dependabot[bot]` whose only changes are `@accordproject/*` versions counts as releasable.
- [ ] **Step 2: Felix's release run, step 4 (versions).** Add these rules:
  - a release whose only user-facing changes are Accord Project bumps is a **patch**;
  - a bump across an upstream **major** is a **minor**, unless the repo re-exports the upstream's types or its own public API changes, in which case it's a major (the next minor while at 0.x), with the reason in the notes.

  Also in step 5 (notes): add a `## Dependencies` section, before `## New contributors`, listing each upgraded package from and to.
- [ ] **Step 3: Felix's new section, "Releasing after a dependency bump" (the `release_after_bump` wake).** Numbered steps:
  1. Call `dependency_graph` with `{repo}`.
  2. If another upgrade to this repo is in flight, hold and report. In flight means a linked PR in state `open`, opened less than 3 days ago.
  3. Otherwise, follow the release run's steps 1 to 7 for this repo only.
- [ ] **Step 4: Felix's new section, "Dependency upgrades" (in a `ci_fix` task on a Dependabot PR).** Numbered steps:
  1. Read the upstream release's notes, and call `dependency_graph` with `{package}`.
  2. If the fix is code-only and small, propose `github.fix_pr` as today. Dependency files are refused.
  3. If it needs planning (a large fix, a public API change, a cycle, an outside repo, or any dependency change), don't guess. Write the plan: affected repos in order, what breaks in each with the failing tests, where it blocks, and options with costs and a recommendation.
  4. Call `request_action` with kind `github.issue`, target the upstream `owner/repo`, risk `medium`, and payload `{title: "Upgrade to <package> <version> across the stack", body, prs: [the failing Dependabot PRs]}`. The body @mentions each affected repo's maintainer team, such as `@accordproject/maintainers-concerto`.
  5. For each failing PR, call `request_action` with kind `github.comment` linking the issue.
  6. If the gateway says an issue is already open, comment on that issue instead.
  7. Call `report_status`.
- [ ] **Step 5: Ada's check-in.** Add a step: call `dependency_graph` with no input, and put any `attention` lines in the check-in under "Upgrades".
- [ ] **Step 6: Vera's weekly scorecard.** Add a "Who's behind" table from `dependency_graph` `behind`, with columns Repo, Package, Range, Latest and Size, majors first. Leave the table out when it's empty.
- [ ] **Step 7: Check the deploy dry run.** Run `npm test`, then `npm run deploy:agents:dry`. Expected: PASS, and the dry run lists only felix, ada and vera (and mira, if changed).
- [ ] **Step 8: Commit.** `git commit -s -m "docs(agents): dependency upgrades for Felix, Ada and Vera (decision 102)"`

---

### Task 12: The `dependabot.yml` PRs (after the gateway deploys, with the owner's go-ahead)

**Files:** in each of these repos, create `.github/dependabot.yml`:
- `accordproject/concerto`, `concerto-codegen`, `markdown-transform` and `template-engine`;
- `accordproject/template-playground`, `template-archive`, `concerto-cli`, `apap` and `concerto-docs`.

Each is its own PR, from the agent's fork.

**Interfaces:** the file content, identical in every repo:

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: daily
    allow:
      - dependency-name: "@accordproject/*"
    groups:
      accordproject:
        patterns:
          - "@accordproject/*"
    versioning-strategy: increase-if-necessary
    commit-message:
      prefix: "chore(deps)"
```

- [ ] **Step 1: Confirm the prerequisites.** The gateway from Tasks 1 to 11 is deployed, with the migration applied and the App subscribed to Push events, and the owner has said to go ahead. Stop and ask if not.
- [ ] **Step 2: Check for an existing config.** For each repo, check whether `.github/dependabot.yml` already exists. If it does, merge the `updates` entry into it rather than replacing it.
- [ ] **Step 3: Open the PRs.** For each repo, open a PR titled `ci: let Dependabot keep @accordproject packages current`. The body says what it does, that only `@accordproject/*` is covered, and that bumps are grouped into one PR. It ends with the Claude Code line.
- [ ] **Step 4: Report** the nine PR links.
