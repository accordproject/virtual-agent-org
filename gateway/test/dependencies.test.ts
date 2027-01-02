import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { makeTestCtx, memoryD1 } from "./helpers";
import { NpmRegistry } from "../src/npm";
import { bumpSize, latestStable, parseVersion, satisfies } from "../src/semver";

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
