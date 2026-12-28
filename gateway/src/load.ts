// The load report (decision 100): how much work the network takes off the owner and the
// maintainers. Every decision settled in a period counts once, by how it was settled:
//   automatic  the gateway ran an auto kind, with no person involved;
//   in network a person approved or rejected it on a card (the owner or a maintainer);
//   on GitHub  a person merged or closed the PR or issue on GitHub while the network's
//              decision was open: the network sent the work to the right place, and the
//              person finished it there. Counted per PR or issue, not per decision.
// Releases a maintainer published from Felix's drafts count as on GitHub too.
//
// Approvals are only part of the load, so the report also gives:
//   network_work      what the network did on GitHub that a maintainer would otherwise do
//                     (first responses, reviews, CI approvals, labels, reviewer requests...);
//   own_github_work   each person's own reviews, comments, merges and closes in the repos in
//                     scope, from GitHub's events: the load that remains with them;
//   added_by_network  the attention the network asks for: cards, reviewer requests, and
//                     proposals people had to reject.
// Time to first response and time to merge, from community_stats, are the outcome measures.

import type { Person } from "./config";
import type { Ctx } from "./context";
import type { DecidedVia } from "./db";

const DAY = 86_400_000;
/** Weeks in the trend, ending at `until`. */
export const LOAD_WEEKS = 4;

export interface SettledRow {
  kind: string;
  target: string;
  decided_by: string | null;
  decided_via: DecidedVia;
  status: string;
  created_at: string;
  decided_at: string;
}

export interface PersonLoad {
  name: string;
  role: "owner" | "maintainer";
  in_network: { approved: number; rejected: number; median_hours_to_decide: number | null };
  on_github: { prs_and_issues: number; releases_published: number };
  cards_offered: number;
  own_github_work: { reviews: number; comments: number; merged: number; closed: number };
}

/** The network's GitHub writes, by what a maintainer would call the work. Anything else is "other". */
const WORK: Record<string, string> = {
  "github.first_response": "first_responses",
  "github.review": "reviews",
  "github.approve_ci": "ci_approvals",
  "github.rerun_ci": "ci_reruns",
  "github.fix_pr": "ci_fixes",
  "github.approve_pr": "pr_approvals",
  label_pr: "labels",
  "github.comment": "comments",
  add_issue_comment: "comments",
  "github.merge": "merges",
  "github.close": "closes",
  "github.docs_pr": "docs_prs",
  "github.release_draft": "release_drafts",
};
/** Writes to the network's own repo, not maintainers' work. */
const NOT_WORK = new Set(["submit_change"]);

interface Week {
  week_start: string;
  automatic: number;
  in_network_owner: number;
  in_network_maintainers: number;
  on_github_owner: number;
  on_github_maintainers: number;
  maintainer_share: number | null;
  /** Maintainers' (not the owner's) own reviews and comments on GitHub that week. */
  maintainers_own_reviews_and_comments: number;
}

const toMs = (t: string) => Date.parse(`${t.replace(" ", "T")}Z`);
const d1 = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const isBot = (login: string) => login.endsWith("[bot]");
const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The owner or maintainer a name or GitHub login belongs to, or undefined for anyone else. */
function personFor(ctx: Ctx, who: string): Person | undefined {
  const w = who.toLowerCase();
  return (ctx.network.people ?? []).find(
    (p) => (p.roles.includes("owner") || p.roles.includes("maintainer")) && (p.name.toLowerCase() === w || (p.github ?? "").toLowerCase() === w),
  );
}

/** The person a settled decision is credited to, keyed by name, or null for nobody in the report. */
function credit(ctx: Ctx, r: Pick<SettledRow, "decided_by" | "decided_via">): { name: string; role: PersonLoad["role"] } | null {
  if (r.decided_via === "network") {
    if (r.decided_by === "owner") {
      const owner = (ctx.network.people ?? []).find((p) => p.roles.includes("owner"));
      return { name: owner?.name ?? "owner", role: "owner" };
    }
    const p = r.decided_by ? personFor(ctx, r.decided_by) : undefined;
    return { name: p?.name ?? r.decided_by ?? "unknown", role: "maintainer" };
  }
  if (r.decided_via === "github" && r.decided_by && !isBot(r.decided_by)) {
    const p = personFor(ctx, r.decided_by);
    if (p) return { name: p.name, role: p.roles.includes("owner") ? "owner" : "maintainer" };
  }
  return null;
}

/** The load report for [since, until), with a weekly trend of LOAD_WEEKS weeks ending at until. Times are D1 form. */
export async function loadStats(ctx: Ctx, since: string, until: string) {
  const trendFrom = d1(Math.min(toMs(since), toMs(until) - LOAD_WEEKS * 7 * DAY));
  const [rows, cards, releases, writes, activity] = await Promise.all([
    ctx.db.settledBetween(trendFrom, until),
    ctx.db.maintainerCardsBetween(since, until),
    ctx.db.releasesPublishedBetween(since, until),
    ctx.db.networkWritesBetween(since, until),
    ctx.db.githubActivityBetween(trendFrom, until),
  ]);
  const inPeriod = rows.filter((r) => r.decided_at >= since);

  const people = new Map<string, PersonLoad & { hours: number[]; targets: Set<string> }>();
  const row = (name: string, role: PersonLoad["role"]) => {
    let p = people.get(name);
    if (!p) {
      p = {
        name, role, in_network: { approved: 0, rejected: 0, median_hours_to_decide: null }, on_github: { prs_and_issues: 0, releases_published: 0 },
        cards_offered: 0, own_github_work: { reviews: 0, comments: 0, merged: 0, closed: 0 }, hours: [], targets: new Set(),
      };
      people.set(name, p);
    }
    return p;
  };

  const automatic: Record<string, number> = {};
  const ada = { approved: 0, rejected: 0 };
  const othersOnGithub = new Set<string>();
  for (const r of inPeriod) {
    if (r.decided_via === "auto") automatic[r.kind] = (automatic[r.kind] ?? 0) + 1;
    else if (r.decided_via === "ada") ada[r.status === "rejected" ? "rejected" : "approved"]++;
    const who = credit(ctx, r);
    if (r.decided_via === "network" && who) {
      const p = row(who.name, who.role);
      p.in_network[r.status === "rejected" ? "rejected" : "approved"]++;
      p.hours.push((toMs(r.decided_at) - toMs(r.created_at)) / 3_600_000);
    } else if (r.decided_via === "github") {
      if (who) row(who.name, who.role).targets.add(r.target);
      else if (r.decided_by && !isBot(r.decided_by)) othersOnGithub.add(r.target);
    }
  }
  // A release counts for whoever published it, when it was Felix's draft.
  const releasesOut: { repo: string; tag: string; by: string | null }[] = [];
  for (const rel of releases) {
    const p = rel.actor ? personFor(ctx, rel.actor) : undefined;
    releasesOut.push({ repo: rel.repo, tag: rel.tag, by: p?.name ?? rel.actor });
    if (p) row(p.name, p.roles.includes("owner") ? "owner" : "maintainer").on_github.releases_published++;
  }
  for (const c of cards) {
    const p = personFor(ctx, c.name);
    row(p?.name ?? c.name, "maintainer").cards_offered += c.cards;
  }
  for (const a of activity) {
    if (a.received_at < since) continue;
    const p = personFor(ctx, a.actor);
    const work = ownWork(a);
    if (p && work) row(p.name, p.roles.includes("owner") ? "owner" : "maintainer").own_github_work[work]++;
  }
  const networkWork: Record<string, number> = {};
  let reviewerRequests = 0;
  const addWork = (label: string, n: number) => {
    if (n) networkWork[label] = (networkWork[label] ?? 0) + n;
  };
  for (const w of writes) {
    if (NOT_WORK.has(w.tool)) continue;
    if (w.tool === "update_pull_request") {
      // Only the writes that asked for reviewers are reviewer requests.
      reviewerRequests += w.reviewer_requests;
      addWork("reviewer_requests", w.reviewer_requests);
      addWork("other", w.n - w.reviewer_requests);
    } else addWork(WORK[w.tool] ?? "other", w.n);
  }

  const list: PersonLoad[] = [...people.values()]
    .map(({ hours, targets, ...p }) => ({
      ...p,
      in_network: { ...p.in_network, median_hours_to_decide: hours.length ? Math.round(median(hours)! * 10) / 10 : null },
      on_github: { ...p.on_github, prs_and_issues: targets.size },
    }))
    .sort((a, b) => total(b) - total(a) || own(b) - own(a) || a.name.localeCompare(b.name));

  const sum = (role: PersonLoad["role"], f: (p: PersonLoad) => number) => list.filter((p) => p.role === role).reduce((n, p) => n + f(p), 0);
  const net = (p: PersonLoad) => p.in_network.approved + p.in_network.rejected;
  const gh = (p: PersonLoad) => p.on_github.prs_and_issues + p.on_github.releases_published;
  const totals = {
    automatic: Object.values(automatic).reduce((a, b) => a + b, 0),
    in_network_owner: sum("owner", net),
    in_network_maintainers: sum("maintainer", net),
    on_github_owner: sum("owner", gh),
    on_github_maintainers: sum("maintainer", gh),
    on_github_others: othersOnGithub.size,
  };
  const added = {
    cards_offered: list.reduce((n, p) => n + p.cards_offered, 0),
    reviewer_requests: reviewerRequests,
    rejected_proposals: list.reduce((n, p) => n + p.in_network.rejected, 0),
  };
  const human = totals.in_network_owner + totals.in_network_maintainers + totals.on_github_owner + totals.on_github_maintainers;

  return {
    period: { since, until },
    automatic: { total: totals.automatic, by_kind: automatic },
    network_work: networkWork,
    added_by_network: added,
    ada,
    people: list,
    totals,
    shares: {
      // Of what people settled, the share settled without leaving the network.
      in_network: ratio(totals.in_network_owner + totals.in_network_maintainers, human),
      // Of what people settled, the share maintainers settled rather than the owner.
      maintainers: ratio(totals.in_network_maintainers + totals.on_github_maintainers, human),
    },
    releases_published: releasesOut,
    weekly: weeks(ctx, rows, activity, until),
    notes: [
      "on_github counts PRs and issues a person merged or closed while the network had a decision open on them, plus Felix's drafts they published.",
      "on_github_others counts PRs and issues closed by someone who is neither the owner nor a maintainer, usually their author.",
      "own_github_work counts all of a person's reviews, comments, merges and closes in the repos in scope, with or without the network.",
      "network_work counts the network's successful GitHub writes; merges and closes there also appear under people's in_network approvals.",
    ],
  };
}

type Activity = { actor: string; event: string; action: string; detail: string | null; received_at: string };

/** Which kind of a person's own GitHub work an event is, or null. */
function ownWork(a: Activity): keyof PersonLoad["own_github_work"] | null {
  if (a.event === "pull_request_review") return "reviews";
  if (a.event === "issue_comment") return "comments";
  if (a.event === "pull_request" && a.action === "closed") return a.detail === "merged" ? "merged" : "closed";
  if (a.event === "issues" && a.action === "closed") return "closed";
  return null;
}

const own = (p: PersonLoad) => p.own_github_work.reviews + p.own_github_work.comments + p.own_github_work.merged + p.own_github_work.closed;
const total = (p: PersonLoad) => p.in_network.approved + p.in_network.rejected + p.on_github.prs_and_issues + p.on_github.releases_published;

function weeks(ctx: Ctx, rows: SettledRow[], activity: Activity[], until: string): Week[] {
  const end = toMs(until);
  const out: Week[] = [];
  for (let i = LOAD_WEEKS - 1; i >= 0; i--) {
    const from = d1(end - (i + 1) * 7 * DAY);
    const to = d1(end - i * 7 * DAY);
    const w: Week = {
      week_start: from.slice(0, 10), automatic: 0, in_network_owner: 0, in_network_maintainers: 0, on_github_owner: 0, on_github_maintainers: 0,
      maintainer_share: null, maintainers_own_reviews_and_comments: 0,
    };
    for (const a of activity) {
      if (a.received_at < from || a.received_at >= to) continue;
      const p = personFor(ctx, a.actor);
      const work = ownWork(a);
      if (p && !p.roles.includes("owner") && (work === "reviews" || work === "comments")) w.maintainers_own_reviews_and_comments++;
    }
    const github = { owner: new Set<string>(), maintainer: new Set<string>() };
    for (const r of rows) {
      if (r.decided_at < from || r.decided_at >= to) continue;
      if (r.decided_via === "auto") w.automatic++;
      const who = credit(ctx, r);
      if (!who) continue;
      if (r.decided_via === "network") w[who.role === "owner" ? "in_network_owner" : "in_network_maintainers"]++;
      else github[who.role].add(r.target);
    }
    w.on_github_owner = github.owner.size;
    w.on_github_maintainers = github.maintainer.size;
    w.maintainer_share = ratio(w.in_network_maintainers + w.on_github_maintainers, w.in_network_owner + w.in_network_maintainers + w.on_github_owner + w.on_github_maintainers);
    out.push(w);
  }
  return out;
}
