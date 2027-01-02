import { describe, expect, it } from "vitest";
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
