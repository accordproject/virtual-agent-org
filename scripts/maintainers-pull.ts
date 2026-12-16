// Copies the TSC's maintainer registry into config/maintainers.yaml. The registry
// (technical-steering-committee/maintainers.yaml) is the source of truth for who
// maintains what; this repo keeps a copy so compile and the tests run offline.
//
//   npm run maintainers:pull              # copy the registry's latest version
//   npm run maintainers:pull -- --check   # fail if the copy is behind the registry
//
// Set GITHUB_TOKEN to avoid GitHub's limit on requests without one.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { MAINTAINERS_PATH, MAINTAINERS_SOURCE, ROOT, readYaml, type MaintainersYaml, type NetworkYaml } from "./lib";

const CHECK = process.argv.includes("--check");

/** The copy: a header naming the registry commit, then the registry's text unchanged. */
export function withHeader(text: string, source: string, sha: string, date: string): string {
  return [
    `# Copied from ${source} at ${sha.slice(0, 12)} (${date.slice(0, 10)})`,
    "# by `npm run maintainers:pull`. Don't edit it here: change the TSC registry, then pull again.",
    "",
    text.replace(/\r\n/g, "\n").replace(/\n*$/, "\n"),
  ].join("\n");
}

async function get(url: string, accept: string): Promise<Response> {
  const headers: Record<string, string> = { Accept: accept, "User-Agent": "virtual-agent-org maintainers:pull" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res;
}

async function main() {
  const org = readYaml<NetworkYaml>("config/network.yaml").github.org;
  const { repo, path, branch } = MAINTAINERS_SOURCE;
  const api = `https://api.github.com/repos/${org}/${repo}`;
  // The last commit that changed the registry, so the header only moves when the registry does.
  const commits = (await (await get(`${api}/commits?path=${path}&sha=${branch}&per_page=1`, "application/vnd.github+json")).json()) as {
    sha: string;
    commit: { committer: { date: string } };
  }[];
  if (!commits.length) throw new Error(`${org}/${repo} has no ${path} on ${branch}`);
  const { sha, commit } = commits[0];
  const text = await (await get(`${api}/contents/${path}?ref=${sha}`, "application/vnd.github.raw")).text();
  const areas = (parse(text) as MaintainersYaml | null)?.areas;
  if (!areas || !Object.keys(areas).length) throw new Error(`${org}/${repo}/${path} at ${sha} has no areas`);

  const next = withHeader(text, `${org}/${repo}/${path}`, sha, commit.committer.date);
  const file = join(ROOT, MAINTAINERS_PATH);
  let current = "";
  try {
    current = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  } catch {
    // no copy yet
  }
  if (current === next) {
    console.log(`${MAINTAINERS_PATH} is up to date with ${org}/${repo} at ${sha.slice(0, 12)}.`);
    return;
  }
  if (CHECK) {
    console.error(`${MAINTAINERS_PATH} is behind ${org}/${repo}/${path} (${sha.slice(0, 12)}). Run npm run maintainers:pull, then npm run compile.`);
    process.exit(1);
  }
  writeFileSync(file, next);
  console.log(`Wrote ${MAINTAINERS_PATH} from ${org}/${repo} at ${sha.slice(0, 12)}. Now run npm run compile.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
