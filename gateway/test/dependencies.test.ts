import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { NETWORK, fakeGitHub, fakeNpm, makeTestCtx, memoryD1 } from "./helpers";
import { attention, behind, checkUpgrades, dependants, linkBumpPr, loadGraph, parseManifest, refreshDue, refreshRepo, startUpgrade, upstreams } from "../src/dependencies";
import { NpmRegistry } from "../src/npm";
import { bumpSize, latestStable, parseVersion, satisfies } from "../src/semver";

describe("semver", () => {
  it("reads ranges as npm does: || with x-ranges, hyphen ranges, bare tilde, pre-releases", () => {
    expect(satisfies("2.3.0", "1.x || ^2.0.0")).toBe(true);
    expect(satisfies("3.0.0", "1.x || ^2.0.0")).toBe(false);
    expect(satisfies("1.5.0", "1.2.3 - 1.9.0")).toBe(true);
    expect(satisfies("1.9.1", "1.2.3 - 1.9.0")).toBe(false);
    expect(satisfies("1.9.0", "~1")).toBe(true);
    expect(satisfies("2.0.0", "~1")).toBe(false);
    // npm lets a pre-release match only a range naming a pre-release of the same x.y.z.
    expect(satisfies("1.0.0-beta.2", ">=1.0.0-beta.1")).toBe(true);
    expect(satisfies("1.0.1-beta.2", ">=1.0.0-beta.1")).toBe(false);
    // Not npm ranges, so no match rather than an error.
    expect(satisfies("1.0.0", "> = 1.0.0")).toBe(false);
    expect(satisfies("5.2.1", "workspace:^5.0.0")).toBe(false);
  });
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
    expect(satisfies("9.9.9", "*")).toBe(true);
  });
  it("reads comparators strictly", () => {
    expect(satisfies("1.2.3", ">1.2.3")).toBe(false);
    expect(satisfies("1.2.3", "<=1.2.3")).toBe(true);
    expect(satisfies("1.2.3", "<1.2.3")).toBe(false);
    expect(satisfies("1.2.3", ">*")).toBe(false);
    expect(satisfies("1.0.0", "^2.0.0 || ^3.0.0")).toBe(false);
    expect(satisfies("1.5.0", ">= 1.0.0 < 2.0.0")).toBe(true);
    expect(satisfies("1.0.0", "^")).toBe(false);
    expect(satisfies("1.0.0", ">=")).toBe(false);
  });
  it("keeps pre-releases out of ranges", () => {
    expect(satisfies("6.0.0-beta.1", "^5.0.0")).toBe(false);
    expect(satisfies("6.0.0-beta.1", ">=5.0.0")).toBe(false);
    expect(satisfies("6.0.0-beta.1", "6.0.0-beta.1")).toBe(true);
  });
  it("finds the latest stable and the size of a bump", () => {
    expect(latestStable(["5.0.0", "5.2.1", "6.0.0-beta.1", "5.10.0"])).toBe("5.10.0");
    expect(latestStable(["6.0.0-beta.1"])).toBeNull();
    expect(bumpSize("5.0.0", "v6.0.0")).toBe("major");
    expect(bumpSize("5.0.0", "5.1.0")).toBe("minor");
    expect(bumpSize("5.0.0", "5.0.1")).toBe("patch");
    expect(bumpSize("5.0.0", "5.0.0")).toBe("none");
  });
  it("treats junk as no match", () => {
    expect(satisfies("5.0.0", "github:accordproject/concerto")).toBe(false);
    expect(parseVersion("latest")).toBeNull();
    expect(parseVersion("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, pre: null });
  });
});

describe("the npm registry", () => {
  it("reads versions from npm, null for an unknown package", async () => {
    const urls: string[] = [];
    const accepts: string[] = [];
    const fakeFetch = (async (url: string, init: any) => {
      urls.push(url);
      accepts.push(init.headers.accept);
      return url.endsWith("@accordproject%2fconcerto-core")
        ? new Response(JSON.stringify({ versions: { "5.0.0": {}, "5.1.0": {} } }), { status: 200 })
        : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    expect(await new NpmRegistry(fakeFetch).versions("@accordproject/concerto-core")).toEqual(["5.0.0", "5.1.0"]);
    expect(await new NpmRegistry(fakeFetch).versions("@accordproject/nope")).toBeNull();
    expect(urls[0]).toBe("https://registry.npmjs.org/@accordproject%2fconcerto-core");
    expect(accepts[0]).toBe("application/vnd.npm.install-v1+json");
  });
  it("throws on any other failure", async () => {
    const f = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(new NpmRegistry(f).versions("x")).rejects.toThrow(/500/);
  });
});

describe("dependency storage", () => {
  const row = (path: string, dep: string) => ({
    path,
    name: `n-${path}`,
    version: "1.0.0",
    private: false,
    deps: [{ dep, range: "^1.0.0", kind: "dependencies" }],
  });

  it("replaces a repo's manifests and reads them back", async () => {
    const { ctx } = makeTestCtx();
    await ctx.db.replaceManifests("AccordProject/A", "s1", [row("package.json", "x"), row("packages/b/package.json", "y")]);
    await ctx.db.replaceManifests("accordproject/c", "s1", [row("package.json", "z")]);
    await ctx.db.replaceManifests("accordproject/a", "s2", [row("package.json", "x2")]);
    const { manifests, deps } = await ctx.db.allManifests();
    expect(manifests.filter((m) => m.repo === "accordproject/a").map((m) => m.path)).toEqual(["package.json"]);
    expect(manifests.find((m) => m.repo === "accordproject/a")!.sha).toBe("s2");
    expect(manifests.some((m) => m.repo === "accordproject/c")).toBe(true);
    expect(deps.filter((d) => d.repo === "accordproject/a").map((d) => d.dep)).toEqual(["x2"]);
    expect(await ctx.db.manifestsRefreshedAt("accordproject/a")).toBeTruthy();
    expect(await ctx.db.manifestsRefreshedAt("accordproject/none")).toBeNull();
  });

  it("stores npm versions", async () => {
    const { ctx } = makeTestCtx();
    await ctx.db.setNpmLatest("a", "1.0.0");
    await ctx.db.setNpmLatest("a", "1.1.0");
    await ctx.db.setNpmLatest("b", null);
    expect(await ctx.db.npmLatest()).toEqual({ a: "1.1.0", b: null });
  });

  it("creates one upgrade per repo and tag", async () => {
    const { ctx } = makeTestCtx();
    const u = { repo: "accordproject/concerto", tag: "v5.0.0", packages: [{ name: "p", version: "5.0.0" }], dependants: ["accordproject/a"] };
    const id = await ctx.db.createUpgrade(u);
    expect(id).toBeGreaterThan(0);
    expect(await ctx.db.createUpgrade(u)).toBeNull();
    const [up] = await ctx.db.openUpgrades();
    expect(up.packages).toEqual(u.packages);
    expect(up.dependants).toEqual(["accordproject/a"]);
    expect(up.prs).toEqual([]);
    await ctx.db.finishUpgrade(id!);
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("treats the repo case-insensitively when checking for a duplicate upgrade", async () => {
    const { ctx } = makeTestCtx();
    const u = { tag: "v5.0.0", packages: [], dependants: ["accordproject/a"] };
    expect(await ctx.db.createUpgrade({ ...u, repo: "AccordProject/Concerto" })).toBeGreaterThan(0);
    expect(await ctx.db.createUpgrade({ ...u, repo: "accordproject/concerto" })).toBeNull();
    expect((await ctx.db.openUpgrades())[0].dependants).toEqual(["accordproject/a"]);
  });

  it("leaves an existing upgrade's dependants alone", async () => {
    const { ctx } = makeTestCtx();
    const u = { repo: "accordproject/concerto", tag: "v5.0.0", packages: [] };
    expect(await ctx.db.createUpgrade({ ...u, dependants: ["accordproject/a"] })).toBeGreaterThan(0);
    expect(await ctx.db.createUpgrade({ ...u, dependants: ["accordproject/b"] })).toBeNull();
    expect((await ctx.db.openUpgrades())[0].dependants).toEqual(["accordproject/a"]);
  });

  it("links a PR once", async () => {
    const { ctx } = makeTestCtx();
    const id = (await ctx.db.createUpgrade({ repo: "r/a", tag: "v1", packages: [], dependants: [] }))!;
    await ctx.db.linkUpgradePr(id, "accordproject/template-engine#9");
    await ctx.db.linkUpgradePr(id, "accordproject/template-engine#9");
    expect((await ctx.db.openUpgrades())[0].prs).toHaveLength(1);
  });

  it("sets a PR's state on every upgrade it is linked to", async () => {
    const { ctx } = makeTestCtx();
    const a = (await ctx.db.createUpgrade({ repo: "r/a", tag: "v1", packages: [], dependants: [] }))!;
    const b = (await ctx.db.createUpgrade({ repo: "r/b", tag: "v1", packages: [], dependants: [] }))!;
    await ctx.db.linkUpgradePr(a, "o/t#1");
    await ctx.db.linkUpgradePr(b, "o/t#1");
    await ctx.db.setUpgradePrState("o/t#1", "failing");
    const ups = await ctx.db.openUpgrades();
    expect(ups.map((u) => u.prs[0].state)).toEqual(["failing", "failing"]);
  });

  it("tracks a linked PR while it is open, not once merged", async () => {
    const { ctx } = makeTestCtx();
    const id = (await ctx.db.createUpgrade({ repo: "r/a", tag: "v1", packages: [], dependants: [] }))!;
    expect(await ctx.db.isTracked("accordproject/template-engine#9")).toBe(false);
    await ctx.db.linkUpgradePr(id, "accordproject/template-engine#9");
    expect(await ctx.db.isTracked("accordproject/template-engine#9")).toBe(true);
    await ctx.db.setUpgradePrState("accordproject/template-engine#9", "merged");
    expect(await ctx.db.isTracked("accordproject/template-engine#9")).toBe(false);
  });

  it("remembers an upgrade issue", async () => {
    const { ctx } = makeTestCtx();
    expect(await ctx.db.upgradeIssue("p@5")).toBeNull();
    await ctx.db.recordUpgradeIssue("p@5", "o/r", 3, "https://x/3");
    expect((await ctx.db.upgradeIssue("p@5"))!.number).toBe(3);
  });

  it("lists maintainer-only decisions that have waited", async () => {
    const d1 = memoryD1();
    const { ctx } = makeTestCtx({ db: new Db(d1) });
    const mk = (maintainersOnly?: boolean) =>
      ctx.db.createDecision({ agent: "mira", kind: "github.merge", target: "o/r#1", summary: "s", rationale: "r", risk: "low", maintainersOnly });
    const old = await mk(true);
    const young = await mk(true);
    const plain = await mk();
    const age = (id: string, days: number) =>
      d1.sqlite.prepare("UPDATE decisions SET created_at = datetime('now', ?) WHERE id = ?").run(`-${days} days`, id);
    age(old.id, 4);
    age(young.id, 2);
    age(plain.id, 4);
    expect((await ctx.db.openMaintainerOnly(3)).map((d) => d.id)).toEqual([old.id]);
    await ctx.db.setOwnerNotified(old.id);
    expect(await ctx.db.openMaintainerOnly(3)).toEqual([]);
  });
});

describe("refreshing the dependency graph (decision 102)", () => {
  const REPO = { owner: "accordproject", repo: "template-engine" };
  const ENGINE = JSON.stringify({ name: "@accordproject/template-engine", version: "5.4.0", dependencies: { "@accordproject/concerto-core": "^5.0.0", lodash: "4.17.21" } });
  const PKG_A = JSON.stringify({ name: "a", private: true, devDependencies: { "@accordproject/concerto-cto": "^5.0.0" } });
  function setup(over: { network?: object; gh?: ReturnType<typeof fakeGitHub> } = {}) {
    const gh = over.gh ?? fakeGitHub();
    gh.trees["accordproject/template-engine@h1"] = ["package.json", "packages/a/package.json", "packages/bad/package.json"];
    gh.fileContents["accordproject/template-engine@h1:package.json"] = ENGINE;
    gh.fileContents["accordproject/template-engine@h1:packages/a/package.json"] = PKG_A;
    gh.fileContents["accordproject/template-engine@h1:packages/bad/package.json"] = '{"name": "x",}';
    gh.defaultHead = async () => ({ branch: "main", sha: "h1" });
    const npm = fakeNpm({
      "@accordproject/template-engine": ["5.4.0", "5.5.0-beta.1"],
      "@accordproject/concerto-core": ["5.0.0", "5.2.1", "6.0.0-beta.1"],
      "@accordproject/concerto-cto": ["5.1.0"],
    });
    const t = makeTestCtx({ github: async () => gh as never, npm: npm as never, network: { ...NETWORK, repos: ["accordproject/template-engine", "accordproject/concerto"], ...over.network } });
    return { ...t, gh, npm };
  }

  it("parses a manifest, keeping only Accord Project dependencies", () => {
    expect(parseManifest('\uFEFF{"name":"@accordproject/template-engine","version":"5.4.0","dependencies":{"@accordproject/concerto-core":"^5.0.0","lodash":"4.17.21"},"peerDependencies":{"@accordproject/concerto-cto":"^5.0.0"}}')).toEqual({
      name: "@accordproject/template-engine",
      version: "5.4.0",
      private: false,
      deps: [
        { dep: "@accordproject/concerto-core", range: "^5.0.0", kind: "dependencies" },
        { dep: "@accordproject/concerto-cto", range: "^5.0.0", kind: "peerDependencies" },
      ],
    });
    expect(parseManifest('{"name": "x",}')).toBeNull();
  });

  it("refreshes a repo, skipping a manifest that won't parse", async () => {
    const { ctx, npm } = setup();
    expect(await refreshRepo(ctx, REPO)).toEqual({ manifests: 2, skipped: ["packages/bad/package.json"] });
    const { manifests, deps } = await ctx.db.allManifests();
    expect(manifests.map((m) => [m.repo, m.path, m.sha, m.name, m.private])).toEqual([
      ["accordproject/template-engine", "package.json", "h1", "@accordproject/template-engine", 0],
      ["accordproject/template-engine", "packages/a/package.json", "h1", "a", 1],
    ]);
    expect(deps.map((d) => [d.path, d.dep, d.kind])).toEqual([
      ["package.json", "@accordproject/concerto-core", "dependencies"],
      ["packages/a/package.json", "@accordproject/concerto-cto", "devDependencies"],
    ]);
    expect(Object.fromEntries((await (ctx.db as any).db.prepare("SELECT name, latest FROM npm_packages").all()).results.map((r: any) => [r.name, r.latest]))).toEqual({
      "@accordproject/template-engine": "5.4.0",
      "@accordproject/concerto-core": "5.2.1",
      "@accordproject/concerto-cto": "5.1.0",
    });
    expect([...npm.calls].sort()).toEqual(["@accordproject/concerto-core", "@accordproject/concerto-cto", "@accordproject/template-engine"]);
    const audit = await (ctx.db as any).db.prepare("SELECT detail FROM audit WHERE event_type = 'gateway.deps_refreshed'").all();
    expect(JSON.parse(audit.results[0].detail)).toEqual({ repo: "accordproject/template-engine", sha: "h1", manifests: 2, skipped: ["packages/bad/package.json"] });
  });

  it("keeps the old rows when a read fails part-way", async () => {
    const { ctx, gh } = setup();
    await refreshRepo(ctx, REPO);
    gh.defaultHead = async () => ({ branch: "main", sha: "h2" });
    gh.trees["accordproject/template-engine@h2"] = ["package.json"];
    gh.fileText = async () => {
      throw new Error("boom");
    };
    await expect(refreshRepo(ctx, REPO)).rejects.toThrow("boom");
    expect((await ctx.db.allManifests()).manifests.map((m) => m.sha)).toEqual(["h1", "h1"]);
  });

  it("refreshes one stale repo per run, and gives its claim back when out of subrequests", async () => {
    const { ctx, gh } = setup();
    const now = new Date();
    await refreshDue(ctx, now);
    const audits = async () => (await (ctx.db as any).db.prepare("SELECT detail FROM audit WHERE event_type = 'gateway.deps_refreshed'").all()).results.map((r: any) => JSON.parse(r.detail).repo);
    expect(await audits()).toEqual(["accordproject/template-engine"]);
    // The second run takes the other repo (nothing to read there), not the same one again.
    await refreshDue(ctx, now);
    expect(await audits()).toEqual(["accordproject/template-engine", "accordproject/concerto"]);
    await refreshDue(ctx, now);
    expect((await audits()).length).toBe(2);

    const t = setup();
    t.gh.manifestPaths = async () => {
      throw new Error("Too many subrequests");
    };
    await refreshDue(t.ctx, now);
    expect(await t.ctx.db.claimEvent(`deps-refresh:${now.toISOString().slice(0, 10)}:accordproject/template-engine`)).toBe(true);
    void gh;
  });

  it("leaves a repo alone until its manifests are a day old", async () => {
    const { ctx } = setup({ network: { repos: ["accordproject/template-engine"] } });
    await refreshDue(ctx, new Date());
    await (ctx.db as any).db.prepare("UPDATE manifests SET refreshed_at = datetime('now', '-1 hour')").run();
    await refreshDue(ctx, new Date(Date.now() + 60_000));
    const n = async () => (await (ctx.db as any).db.prepare("SELECT COUNT(*) AS n FROM audit WHERE event_type = 'gateway.deps_refreshed'").first()).n;
    expect(await n()).toBe(1);
    await refreshDue(ctx, new Date(Date.now() + 25 * 3_600_000));
    expect(await n()).toBe(2);
  });
});

describe("the dependency graph queries (decision 102)", () => {
  const A = "accordproject/";
  const man = (name: string, deps: string[][]) => ({ name, version: "1.0.0", private: false, deps: deps.map(([dep, range]) => ({ dep, range, kind: "dependencies" as const })) });
  async function fixture() {
    const made = makeTestCtx();
    const { ctx } = made;
    ctx.network.repos = ["concerto", "concerto-codegen", "template-engine", "template-archive", "cicero"].map((r) => A + r);
    const put = (repo: string, m: ReturnType<typeof man>) => ctx.db.replaceManifests(A + repo, "s", [{ path: "package.json", ...m }]);
    await put("concerto", man("@accordproject/concerto-core", []));
    await put("concerto-codegen", man("@accordproject/concerto-codegen", [["@accordproject/concerto-core", "^5.0.0"]]));
    await put("template-engine", man("@accordproject/template-engine", [["@accordproject/concerto-codegen", "^7.1.0"], ["@accordproject/concerto-core", "^5.0.0"], ["@accordproject/cicero-core", "^0.25.0"]]));
    await put("template-archive", man("@accordproject/cicero-cli", [["@accordproject/template-engine", "^2.0.0"]]));
    await put("cicero", man("@accordproject/cicero-core", [["@accordproject/template-engine", "^2.0.0"]]));
    await ctx.db.setNpmLatest("@accordproject/concerto-core", "5.2.1");
    await ctx.db.setNpmLatest("@accordproject/concerto-codegen", "8.0.0");
    await ctx.db.setNpmLatest("@accordproject/template-engine", "2.1.0");
    await ctx.db.setNpmLatest("@accordproject/cicero-cli", "1.0.0");
    await ctx.db.setNpmLatest("@accordproject/cicero-core", "0.25.1");
    return made;
  }

  it("lists dependants breadth first and visits a cycle once", async () => {
    const { ctx } = await fixture();
    const g = await loadGraph(ctx);
    expect(dependants(g, A + "concerto")).toEqual([
      { repo: A + "concerto-codegen", depth: 1 },
      { repo: A + "template-engine", depth: 1 },
      { repo: A + "cicero", depth: 2 },
      { repo: A + "template-archive", depth: 2 },
    ]);
    expect(dependants(g, "@accordproject/concerto-codegen").map((d) => d.repo)).toEqual([A + "template-engine", A + "cicero", A + "template-archive"]);
    expect(upstreams(g, A + "template-engine").sort()).toEqual([A + "cicero", A + "concerto", A + "concerto-codegen"]);
  });

  it("shows an unnamed package as an outside node, never behind without a latest", async () => {
    const { ctx } = await fixture();
    await ctx.db.replaceManifests(A + "cicero", "s", [{ path: "package.json", name: "@accordproject/cicero-core", version: "1", private: false, deps: [{ dep: "@accordproject/ergo", range: "^1.0.0", kind: "dependencies" }] }]);
    const g = await loadGraph(ctx);
    expect(g.packages["@accordproject/ergo"]).toEqual({ repo: null, latest: null });
    expect(behind(g).some((b) => b.package === "@accordproject/ergo")).toBe(false);
    expect(upstreams(g, A + "cicero")).toEqual(["@accordproject/ergo"]);
  });

  it("names the edges whose range excludes the latest release", async () => {
    const { ctx } = await fixture();
    expect(behind(await loadGraph(ctx))).toEqual([
      { repo: A + "template-engine", package: "@accordproject/concerto-codegen", range: "^7.1.0", latest: "8.0.0", size: "major" },
    ]);
  });

  it("doesn't list a repo's own pins between its packages as behind", async () => {
    const { ctx } = await fixture();
    await ctx.db.replaceManifests(A + "concerto", "s", [
      { path: "package.json", ...man("@accordproject/concerto-core", [["@accordproject/concerto-cto", "5.0.0"]]) },
      { path: "packages/cto/package.json", ...man("@accordproject/concerto-cto", []) },
    ]);
    await ctx.db.setNpmLatest("@accordproject/concerto-cto", "5.2.1");
    const g = await loadGraph(ctx);
    expect(g.edges.some((e) => e.from === "@accordproject/concerto-cto")).toBe(true);
    expect(behind(g).some((b) => b.package === "@accordproject/concerto-cto")).toBe(false);
  });

  it("flags a dependant with no PR after 36 hours, a long-open upgrade and a failed npm check", async () => {
    const { ctx } = await fixture();
    const g = await loadGraph(ctx);
    const id = (await ctx.db.createUpgrade({ repo: A + "concerto", tag: "v5.2.1", packages: [{ name: "@accordproject/concerto-core", version: "5.2.1" }], dependants: [A + "concerto-codegen", A + "template-engine"] }))!;
    await ctx.db.setUpgradeNpm(id, "published");
    await ctx.db.linkUpgradePr(id, A + "template-engine#4");
    const now = new Date();
    expect(await attention(ctx, g, new Date(now.getTime() + 35 * 3_600_000))).toEqual([]);
    const lines = await attention(ctx, g, new Date(now.getTime() + 37 * 3_600_000));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("accordproject/concerto-codegen");
    expect(lines[0]).not.toContain("template-engine has");
    expect((await attention(ctx, g, new Date(now.getTime() + 15 * 86_400_000))).some((l) => l.includes("open for 15 days"))).toBe(true);
    await ctx.db.setUpgradeNpm(id, "failed");
    expect((await attention(ctx, g, now))[0]).toContain("npm check failed");
  });
});

describe("following a release to its dependants (decision 102)", () => {
  const CONCERTO = { owner: "accordproject", repo: "concerto" };
  const manifest = (name: string, deps: Record<string, string> = {}, extra: object = {}) => JSON.stringify({ name, version: "5.2.0", dependencies: deps, ...extra });
  function setup(npmVersions: Record<string, string[] | null> = {}) {
    const gh = fakeGitHub();
    const put = (repo: string, text: string) => {
      gh.trees[`accordproject/${repo}@h1`] = ["package.json"];
      gh.fileContents[`accordproject/${repo}@h1:package.json`] = text;
    };
    put("concerto", manifest("@accordproject/concerto-core"));
    put("concerto-codegen", manifest("@accordproject/concerto-codegen", { "@accordproject/concerto-core": "^5.0.0" }));
    put("markdown-transform", manifest("@accordproject/markdown-transform", { "@accordproject/concerto-core": "^4.0.0" }));
    put("template-playground", manifest("@accordproject/template-playground"));
    gh.defaultHead = async () => ({ branch: "main", sha: "h1" });
    const npm = fakeNpm(npmVersions);
    const repos = ["concerto", "concerto-codegen", "markdown-transform", "template-playground"].map((r) => `accordproject/${r}`);
    const t = makeTestCtx({ github: async () => gh as never, npm: npm as never, network: { ...NETWORK, repos, date_versioned: ["accordproject/template-playground"] } as never });
    return { ...t, gh };
  }
  const auditCount = async (ctx: any, type: string) => (await ctx.db.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE event_type = ?").bind(type).first()).n;

  it("starts an upgrade with the published packages and the direct dependants", async () => {
    const { ctx } = setup();
    for (const r of ["concerto-codegen", "markdown-transform"]) await refreshRepo(ctx, { owner: "accordproject", repo: r });
    const id = await startUpgrade(ctx, CONCERTO, "v5.3.0");
    expect(id).toBeGreaterThan(0);
    const [u] = await ctx.db.openUpgrades();
    expect(u).toMatchObject({ repo: "accordproject/concerto", tag: "v5.3.0", npm_state: "pending", packages: [{ name: "@accordproject/concerto-core", version: "5.3.0" }] });
    expect(u.dependants).toEqual(["accordproject/concerto-codegen", "accordproject/markdown-transform"]);
    expect(await startUpgrade(ctx, CONCERTO, "v5.3.0")).toBeNull();
  });

  it("takes only @accordproject packages from a source repo, and ignores fixtures", async () => {
    const { ctx, gh } = setup({ "@accordproject/concerto-core": ["5.2.0"] });
    const npm = ctx.npm as any;
    gh.trees["accordproject/concerto@h1"] = ["package.json", "packages/concerto-core/test/data/zip/test-archive/package.json", "packages/x/package.json"];
    gh.fileContents["accordproject/concerto@h1:packages/concerto-core/test/data/zip/test-archive/package.json"] = manifest("test-archive", { "@accordproject/concerto-core": "^1.0.0" });
    gh.fileContents["accordproject/concerto@h1:packages/x/package.json"] = manifest("unscoped-tool");
    await refreshRepo(ctx, { owner: "accordproject", repo: "markdown-transform" });
    await startUpgrade(ctx, CONCERTO, "v5.3.0");
    const [u] = await ctx.db.openUpgrades();
    expect(u.packages.map((p) => p.name)).toEqual(["@accordproject/concerto-core"]);
    const { manifests, deps } = await ctx.db.allManifests();
    expect(manifests.some((m) => m.path.includes("/test/"))).toBe(false);
    expect(deps.some((d) => d.path.includes("/test/"))).toBe(false);
    await checkUpgrades(ctx);
    expect(npm.calls).not.toContain("test-archive");
    expect((await ctx.db.openUpgrades())[0].npm_state).toBe("pending");
  });

  it("goes ahead on the stored graph when the refresh fails, and audits", async () => {
    const { ctx, gh } = setup();
    await refreshRepo(ctx, CONCERTO);
    const real = gh.defaultHead;
    gh.defaultHead = async () => {
      throw new Error("github down");
    };
    expect(await startUpgrade(ctx, CONCERTO, "v5.3.0")).toBeGreaterThan(0);
    expect(await auditCount(ctx, "gateway.upgrade_refresh_failed")).toBe(1);
    expect(await auditCount(ctx, "gateway.upgrade_start_failed")).toBe(0);
    gh.defaultHead = real;
  });

  it("audits a start failure and starts nothing when the refresh fails and the graph has no packages for the repo", async () => {
    const { ctx, gh } = setup();
    gh.defaultHead = async () => {
      throw new Error("github down");
    };
    expect(await startUpgrade(ctx, CONCERTO, "v5.3.0")).toBeNull();
    expect(await auditCount(ctx, "gateway.upgrade_refresh_failed")).toBe(1);
    const row = await (ctx.db as any).db.prepare("SELECT detail FROM audit WHERE event_type = 'gateway.upgrade_start_failed'").first();
    expect(JSON.parse(row.detail)).toEqual({ repo: "accordproject/concerto", tag: "v5.3.0" });
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("skips date-versioned repos, pre-releases, odd tags and repos that publish nothing", async () => {
    const { ctx, gh } = setup();
    expect(await startUpgrade(ctx, { owner: "accordproject", repo: "template-playground" }, "v2027.01.02")).toBeNull();
    expect(await startUpgrade(ctx, CONCERTO, "v5.3.0-beta.1")).toBeNull();
    expect(await startUpgrade(ctx, CONCERTO, "nightly")).toBeNull();
    gh.fileContents["accordproject/concerto@h1:package.json"] = JSON.stringify({ name: "@accordproject/concerto-core", private: true });
    expect(await startUpgrade(ctx, CONCERTO, "v5.4.0")).toBeNull();
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("marks an upgrade published when npm lists every package, and records the latest", async () => {
    const { ctx } = setup({ "@accordproject/concerto-core": ["5.2.0", "5.3.0"] });
    await refreshRepo(ctx, { owner: "accordproject", repo: "markdown-transform" });
    await startUpgrade(ctx, CONCERTO, "v5.3.0");
    await checkUpgrades(ctx);
    expect((await ctx.db.openUpgrades())[0].npm_state).toBe("published");
    expect((await ctx.db.npmLatest())["@accordproject/concerto-core"]).toBe("5.3.0");
  });

  it("fails an upgrade npm still doesn't list after an hour, with an audit row", async () => {
    const { ctx } = setup({ "@accordproject/concerto-core": ["5.2.0"] });
    await refreshRepo(ctx, { owner: "accordproject", repo: "markdown-transform" });
    await startUpgrade(ctx, CONCERTO, "v5.3.0");
    await checkUpgrades(ctx, new Date(Date.now() + 30 * 60_000));
    expect((await ctx.db.openUpgrades())[0].npm_state).toBe("pending");
    await checkUpgrades(ctx, new Date(Date.now() + 61 * 60_000));
    expect((await ctx.db.openUpgrades())[0].npm_state).toBe("failed");
    expect(await auditCount(ctx, "gateway.upgrade_npm_failed")).toBe(1);
  });

  it("finishes an upgrade once every dependant's range admits the version or its PR is planning", async () => {
    const { ctx } = setup({ "@accordproject/concerto-core": ["5.3.0"] });
    for (const r of ["concerto-codegen", "markdown-transform"]) await refreshRepo(ctx, { owner: "accordproject", repo: r });
    const id = (await startUpgrade(ctx, CONCERTO, "v5.3.0"))!;
    await checkUpgrades(ctx);
    // codegen's ^5.0.0 admits 5.3.0; markdown-transform's ^4.0.0 doesn't.
    expect((await ctx.db.openUpgrades()).map((u) => u.id)).toEqual([id]);
    await ctx.db.linkUpgradePr(id, "accordproject/markdown-transform#4");
    await checkUpgrades(ctx);
    expect((await ctx.db.openUpgrades()).length).toBe(1);
    await ctx.db.setUpgradePrState("accordproject/markdown-transform#4", "planning");
    await checkUpgrades(ctx);
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("counts a dependant with no edge on the packages as done, and keeps waiting while npm is pending", async () => {
    const { ctx } = setup({ "@accordproject/concerto-core": ["5.2.0"] });
    const id = (await ctx.db.createUpgrade({ repo: "accordproject/concerto", tag: "v5.3.0", packages: [{ name: "@accordproject/concerto-core", version: "5.3.0" }], dependants: ["accordproject/gone"] }))!;
    await checkUpgrades(ctx, new Date(Date.now() + 60_000));
    expect((await ctx.db.openUpgrades()).map((u) => u.id)).toEqual([id]);
    await checkUpgrades(ctx, new Date(Date.now() + 61 * 60_000));
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("links a PR to each open upgrade that lists its repo", async () => {
    const { ctx } = setup();
    for (const r of ["concerto-codegen", "markdown-transform"]) await refreshRepo(ctx, { owner: "accordproject", repo: r });
    await startUpgrade(ctx, CONCERTO, "v5.3.0");
    expect(await linkBumpPr(ctx, "accordproject/concerto-codegen#7")).toBe(1);
    expect(await linkBumpPr(ctx, "accordproject/concerto#7")).toBe(0);
    expect((await ctx.db.openUpgrades())[0].prs.map((p) => [p.target, p.state])).toEqual([["accordproject/concerto-codegen#7", "open"]]);
  });

  it("doesn't finish while one of a dependant's manifests is stale", async () => {
    const { ctx, gh } = setup({ "@accordproject/concerto-core": ["5.3.0"] });
    gh.trees["accordproject/concerto-codegen@h1"] = ["package.json", "packages/b/package.json"];
    gh.fileContents["accordproject/concerto-codegen@h1:packages/b/package.json"] = manifest("b", { "@accordproject/concerto-core": "^4.0.0" });
    await refreshRepo(ctx, { owner: "accordproject", repo: "concerto-codegen" });
    await startUpgrade(ctx, CONCERTO, "v5.3.0");
    await checkUpgrades(ctx);
    expect((await ctx.db.openUpgrades()).length).toBe(1);
    gh.fileContents["accordproject/concerto-codegen@h1:packages/b/package.json"] = manifest("b", { "@accordproject/concerto-core": "^5.0.0" });
    await refreshRepo(ctx, { owner: "accordproject", repo: "concerto-codegen" });
    await checkUpgrades(ctx);
    expect(await ctx.db.openUpgrades()).toEqual([]);
  });

  it("audits one upgrade's failure and still checks the others", async () => {
    const { ctx } = setup({ "@accordproject/concerto-core": ["5.3.0"], "@accordproject/b": ["1.0.0"] });
    await ctx.db.createUpgrade({ repo: "accordproject/x", tag: "v1.0.0", packages: [{ name: "@accordproject/x", version: "1.0.0" }], dependants: [] });
    await ctx.db.createUpgrade({ repo: "accordproject/b", tag: "v1.0.0", packages: [{ name: "@accordproject/b", version: "1.0.0" }], dependants: [] });
    const real = ctx.npm.versions;
    (ctx.npm as any).versions = async (n: string) => {
      if (n === "@accordproject/x") throw new Error("registry down");
      return real(n);
    };
    await checkUpgrades(ctx);
    expect((await ctx.db.openUpgrades()).map((u) => u.repo)).toEqual(["accordproject/x"]);
    expect(await auditCount(ctx, "gateway.upgrade_check_error")).toBe(1);
  });
});
