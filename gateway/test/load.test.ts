import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { approve, reject } from "../src/controls";
import type { Ctx } from "../src/context";
import { Db } from "../src/db";
import { runAuto } from "../src/executors";
import { lapseOldHeads, onClosed } from "../src/githubEvents";
import { loadStats } from "../src/load";
import { handleTool } from "../src/tools";
import { NETWORK, makeTestCtx, memoryD1 } from "./helpers";

const REPO = "accordproject/concerto";
const BOT = "mira-accord-project[bot]";

function setup() {
  const d1 = memoryD1();
  const { ctx } = makeTestCtx({ db: new Db(d1) });
  const at = (sql: string, ...args: unknown[]) => d1.sqlite.prepare(sql).run(...args);
  return { ctx, d1, at };
}

async function decision(ctx: Ctx, kind: string, target: string, payload: Record<string, unknown> = {}) {
  return ctx.db.createDecision({ agent: "mira", kind, target, summary: "s", rationale: "r", risk: "low", payload });
}

const settled = async (ctx: Ctx, id: string) => {
  const d = (await ctx.db.getDecision(id))!;
  return { status: d.status, by: d.decided_by, via: d.decided_via };
};

describe("who settled a decision (decision 100)", () => {
  it("records the owner, a maintainer, the gateway, and GitHub", async () => {
    const { ctx } = setup();
    const a = await decision(ctx, "github.comment", `${REPO}#1`, { text: "hi" });
    const b = await decision(ctx, "github.comment", `${REPO}#2`, { text: "hi" });
    const c = await decision(ctx, "github.comment", `${REPO}#3`, { text: "hi" });
    const auto = await decision(ctx, "github.rerun_ci", `${REPO}#4`, { sha: "abcdef1" });
    const merged = await decision(ctx, "github.merge", `${REPO}#5`, { sha: "abcdef1" });
    const old = await decision(ctx, "github.merge", `${REPO}#6`, { sha: "abcdef1" });
    await approve(ctx, a.id);
    await approve(ctx, b.id, "Ali Khan");
    await reject(ctx, c.id, "no", "Ali Khan");
    await runAuto(ctx, auto, "re-run automatically");
    await onClosed(ctx, `${REPO}#5`, "merged", "samlee");
    await lapseOldHeads(ctx, `${REPO}#6`, "9999999aaaa");
    expect(await settled(ctx, a.id)).toMatchObject({ by: "owner", via: "network" });
    expect(await settled(ctx, b.id)).toMatchObject({ by: "Ali Khan", via: "network" });
    expect(await settled(ctx, c.id)).toEqual({ status: "rejected", by: "Ali Khan", via: "network" });
    expect(await settled(ctx, auto.id)).toMatchObject({ by: "gateway", via: "auto" });
    expect(await settled(ctx, merged.id)).toEqual({ status: "lapsed", by: "samlee", via: "github" });
    expect(await settled(ctx, old.id)).toEqual({ status: "lapsed", by: null, via: "lapsed" });
  });

  it("fills in the past from the audit log and the lapse notes", async () => {
    const { ctx, d1, at } = setup();
    const ids = [];
    for (let i = 1; i <= 6; i++) ids.push((await decision(ctx, "github.merge", `${REPO}#${i}`)).id);
    const note = (id: string, status: string, n: string | null) => at("UPDATE decisions SET status = ?, note = ?, decided_at = datetime('now') WHERE id = ?", status, n, id);
    note(ids[0], "executed", null);
    note(ids[1], "executed", "Approved by Ali Khan, maintainer");
    note(ids[2], "executed", "approved automatically");
    note(ids[3], "lapsed", "merged on GitHub by samlee");
    note(ids[4], "lapsed", "new commits: the head is now 1234567");
    note(ids[5], "approved", "Decided by Ada: fine");
    await ctx.db.audit({ event_type: "owner.approved", detail: { id: ids[0] } });
    await ctx.db.audit({ event_type: "maintainer.approved", detail: { id: ids[1], by: "Ali Khan" } });
    await ctx.db.audit({ event_type: "gateway.auto_executed", detail: { id: ids[2] } });
    await ctx.db.audit({ agent: "ada", event_type: "ada.decided", detail: { id: ids[5], outcome: "approved", note: "fine" } });
    const sql = readFileSync(fileURLToPath(new URL("../migrations/0019_decided_by.sql", import.meta.url).href), "utf8");
    d1.sqlite.exec(sql.slice(sql.indexOf("-- Fill in the past")));
    expect(await Promise.all(ids.map((id) => settled(ctx, id)))).toEqual([
      { status: "executed", by: "owner", via: "network" },
      { status: "executed", by: "Ali Khan", via: "network" },
      { status: "executed", by: "gateway", via: "auto" },
      { status: "lapsed", by: "samlee", via: "github" },
      { status: "lapsed", by: null, via: "lapsed" },
      { status: "approved", by: "ada", via: "ada" },
    ]);
  });
});

describe("load_stats (decision 100)", () => {
  const SINCE = "2026-12-21 00:00:00";
  const UNTIL = "2026-12-28 00:00:00";
  const IN = "2026-12-22 10:00:00";
  const BEFORE = "2026-12-15 10:00:00";

  async function seeded() {
    const { ctx, at } = setup();
    const add = async (kind: string, target: string, by: string | null, via: string, status: string, decided = IN, created = "2026-12-22 08:00:00", payload: Record<string, unknown> = {}) => {
      const d = await decision(ctx, kind, target, payload);
      at("UPDATE decisions SET status = ?, decided_by = ?, decided_via = ?, created_at = ?, decided_at = ? WHERE id = ?", status, by, via, created, decided, d.id);
      return d;
    };
    await add("github.first_response", `${REPO}#1`, "gateway", "auto", "executed");
    await add("github.approve_ci", `${REPO}#2`, "gateway", "auto", "executed");
    await add("github.merge", `${REPO}#3`, "owner", "network", "executed");
    await add("github.comment", `${REPO}#4`, "owner", "network", "rejected", "2026-12-22 12:00:00");
    await add("github.merge", `${REPO}#5`, "Ali Khan", "network", "executed", "2026-12-22 09:00:00");
    // Sam merged #6 on GitHub: two open decisions on it count as one PR.
    await add("github.merge", `${REPO}#6`, "samlee", "github", "lapsed");
    await add("github.approve_ci", `${REPO}#6`, "samlee", "github", "lapsed");
    // The gateway's own close, and an author closing their own PR, aren't maintainers' work.
    await add("github.close", `${REPO}#7`, BOT, "github", "lapsed");
    await add("github.close", `${REPO}#8`, "someauthor", "github", "lapsed");
    await add("github.approve_ci", `${REPO}#9`, "ada", "ada", "executed");
    await add("github.merge", `${REPO}#10`, null, "lapsed", "lapsed");
    // Last week: only in the trend.
    await add("github.merge", `${REPO}#11`, "Ali Khan", "network", "executed", BEFORE, "2026-12-15 09:00:00");
    // Felix's draft, published by Sam; and someone else's release, not counted.
    await add("github.release_draft", REPO, "gateway", "auto", "executed", IN, IN, { tag: "v3.1.0" });
    const event = (delivery: string, target: string, event: string, action: string, actor: string, detail: string | null = null, when = IN) =>
      at("INSERT INTO github_events (delivery, target, event, action, actor, detail, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)", delivery, target, event, action, actor, detail, when);
    event("r1", REPO, "release", "published", "samlee", "v3.1.0");
    event("r2", REPO, "release", "published", "samlee", "v9.9.9");
    event("e1", `${REPO}#20`, "pull_request_review", "submitted", "alikhan", "approved");
    event("e2", `${REPO}#20`, "issue_comment", "created", "alikhan");
    event("e3", `${REPO}#21`, "pull_request", "closed", "samlee", "merged");
    event("e4", `${REPO}#22`, "issues", "closed", "samlee", "completed");
    event("e5", `${REPO}#23`, "issue_comment", "created", "someauthor");
    event("e6", `${REPO}#24`, "pull_request_review", "submitted", "alikhan", "commented", BEFORE);
    const audit = (event_type: string, tool: string | undefined, detail: unknown) =>
      at("INSERT INTO audit (ts, event_type, tool, detail) VALUES (?, ?, ?, ?)", IN, event_type, tool ?? null, JSON.stringify(detail));
    audit("gateway.maintainer_cards", undefined, { id: "D-5", to: ["Ali Khan", "Sam Lee"] });
    audit("gateway.maintainer_cards", undefined, { id: "D-6", to: ["Ali Khan"] });
    audit("github.write", "github.first_response", { ok: true });
    audit("github.write", "github.first_response", { ok: false });
    audit("github.write", "label_pr", { ok: true });
    audit("github.write", "update_pull_request", { ok: true, args: { fields: ["reviewers"] } });
    audit("github.write", "update_pull_request", { ok: true, args: { fields: ["title"] } });
    audit("github.write", "submit_change", { ok: true });
    return ctx;
  }

  it("credits each settled decision once, by who settled it and how", async () => {
    const ctx = await seeded();
    const r = await loadStats(ctx, SINCE, UNTIL);
    expect(r.automatic).toEqual({ total: 3, by_kind: { "github.first_response": 1, "github.approve_ci": 1, "github.release_draft": 1 } });
    expect(r.ada).toEqual({ approved: 1, rejected: 0 });
    expect(r.people).toEqual([
      {
        name: "Sam Lee", role: "maintainer", cards_offered: 1,
        in_network: { approved: 0, rejected: 0, median_hours_to_decide: null },
        on_github: { prs_and_issues: 1, releases_published: 1 },
        own_github_work: { reviews: 0, comments: 0, merged: 1, closed: 1 },
      },
      {
        name: "Matt Roberts", role: "owner", cards_offered: 0,
        in_network: { approved: 1, rejected: 1, median_hours_to_decide: 3 },
        on_github: { prs_and_issues: 0, releases_published: 0 },
        own_github_work: { reviews: 0, comments: 0, merged: 0, closed: 0 },
      },
      {
        name: "Ali Khan", role: "maintainer", cards_offered: 2,
        in_network: { approved: 1, rejected: 0, median_hours_to_decide: 1 },
        on_github: { prs_and_issues: 0, releases_published: 0 },
        own_github_work: { reviews: 1, comments: 1, merged: 0, closed: 0 },
      },
    ]);
    expect(r.totals).toEqual({ automatic: 3, in_network_owner: 2, in_network_maintainers: 1, on_github_owner: 0, on_github_maintainers: 2, on_github_others: 1 });
    expect(r.shares).toEqual({ in_network: 0.6, maintainers: 0.6 });
    expect(r.releases_published).toEqual([{ repo: REPO, tag: "v3.1.0", by: "Sam Lee" }]);
  });

  it("counts the network's own GitHub work and the attention it asks for", async () => {
    const ctx = await seeded();
    const r = await loadStats(ctx, SINCE, UNTIL);
    // A failed write isn't work done; a write to the network's own repo isn't maintainers' work.
    expect(r.network_work).toEqual({ first_responses: 1, labels: 1, reviewer_requests: 1, other: 1 });
    expect(r.added_by_network).toEqual({ cards_offered: 3, reviewer_requests: 1, rejected_proposals: 1 });
  });

  it("gives a four-week trend ending at until", async () => {
    const ctx = await seeded();
    const r = await loadStats(ctx, SINCE, UNTIL);
    expect(r.weekly.map((w) => w.week_start)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"]);
    expect(r.weekly[2]).toMatchObject({ in_network_maintainers: 1, maintainer_share: 1, maintainers_own_reviews_and_comments: 1 });
    expect(r.weekly[3]).toMatchObject({ automatic: 3, in_network_owner: 2, in_network_maintainers: 1, on_github_maintainers: 1, maintainer_share: 0.5, maintainers_own_reviews_and_comments: 2 });
    expect(r.weekly[0]).toMatchObject({ automatic: 0, maintainer_share: null });
  });

  it("is Vera's, and takes a period of up to 92 days", async () => {
    const { ctx } = makeTestCtx({ network: { ...NETWORK } });
    const r = JSON.parse(await handleTool(ctx, "vera", "sv", "load_stats", { since: "2026-12-21", until: "2026-12-28" }));
    expect(r.period).toEqual({ since: SINCE, until: UNTIL });
    await expect(handleTool(ctx, "vera", "sv", "load_stats", { since: "2026-01-01", until: "2026-12-28" })).rejects.toThrow("92 days or fewer");
    await expect(handleTool(ctx, "vera", "sv", "load_stats", { since: "2026-12-28", until: "2026-12-21" })).rejects.toThrow("since must be before until");
    await expect(handleTool(ctx, "mira", "sm", "load_stats", { since: "2026-12-21" })).rejects.toThrow(/not available to mira/);
  });
});
