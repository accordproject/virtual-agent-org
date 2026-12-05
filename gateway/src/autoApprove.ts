// Approving maintainers' low-risk PRs (decision 85). After a review check posts its
// review, the gateway decides in plain code whether the PR qualifies, records the
// verdict, and, only where the repo's mode is on, posts an approving review. It never
// merges. New commits withdraw the approval; a revert or follow-up fix of an approved
// PR pauses approvals everywhere until the owner sends /autoapprove on.

import { AUTO_APPROVED_LABEL } from "./actions";
import type { AutoApproveConfig } from "./config";
import type { Ctx } from "./context";
import type { Review } from "./db";
import { runAuto } from "./executors";
import { parseTarget, type RepoRef } from "./github";
import { recordGithubWrite } from "./githubWrites";
import {
  APPROVAL_BODY, autoApproveEligibility, autoApproveMode, isBotLogin, reviewConfig, type Assessment, type PrFacts, type ReviewFinding,
} from "./review";

/** The gateway_state key that holds a pause: why, which PR, and when. */
export const PAUSE_KEY = "auto_approve_paused";
type Pause = { reason: string; target?: string };

export async function pausedReason(ctx: Ctx): Promise<string | null> {
  const p = await ctx.db.getState<Pause>(PAUSE_KEY);
  return p ? `${p.value.reason} (since ${p.updated_at} UTC)` : null;
}

const approveCfg = (ctx: Ctx): AutoApproveConfig | undefined => reviewConfig(ctx).auto_approve;
const repoOf = (target: string) => target.split("#")[0].toLowerCase();

/**
 * Runs right after submit_review posts a review. Writes one verdict unless the repo's
 * mode is off, and approves only when the mode is on, the PR is eligible and today's
 * cap allows. Never throws: a failure is audited and the review stands as posted.
 */
export async function afterReview(
  ctx: Ctx,
  a: { f: PrFacts; review: Review; findings: ReviewFinding[]; assessment: Assessment | null; sessionId: string },
): Promise<void> {
  const { f, review } = a;
  const cfg = approveCfg(ctx);
  const repo = repoOf(f.target);
  const mode = autoApproveMode(cfg, repo);
  if (!cfg || mode === "off") return;
  const ref = parseTarget(f.target) as Required<RepoRef>;
  try {
    const gh = await ctx.github();
    let labels: string[] = [];
    let labelError: string | null = null;
    try {
      labels = await gh.labels(ref);
    } catch (e) {
      labelError = `kind: couldn't read the labels (${e instanceof Error ? e.message.slice(0, 120) : String(e)})`;
    }
    const verdict = autoApproveEligibility(
      cfg,
      f,
      review,
      a.findings,
      { login: f.author, bot: !!f.author && isBotLogin(f.author) },
      labels,
      a.assessment,
      ctx.network.people ?? [],
      { reverted: await ctx.db.revertedOrFixed(f.target), paused: await pausedReason(ctx) },
    );
    // A label read that failed leaves the kind unknown: say so rather than "no ai/kind label".
    const reasons = labelError ? [labelError, ...verdict.reasons.filter((r) => !r.startsWith("kind:"))] : verdict.reasons;
    const eligible = verdict.eligible && !labelError;
    const id = await ctx.db.addAutoApproveVerdict({
      repo, number: ref.number, sha: f.sha, author: f.author, mode, eligible, reasons, confidence: a.assessment?.confidence ?? null,
    });
    let outcome = mode === "shadow" ? "shadow: recorded only" : eligible ? "" : "not eligible";
    if (mode === "on" && eligible) {
      if (!(await ctx.db.reserveApproval(id, cfg.daily_cap))) outcome = `daily cap of ${cfg.daily_cap} reached`;
      else outcome = await approve(ctx, id, f, a.sessionId);
    }
    await ctx.db.audit({
      agent: "mira", session_id: a.sessionId, event_type: "gateway.auto_approve_verdict",
      detail: { target: f.target, sha: f.sha, mode, eligible, reasons, outcome },
    });
  } catch (e) {
    await ctx.db
      .audit({ agent: "mira", session_id: a.sessionId, event_type: "gateway.auto_approve_error", detail: { target: f.target, error: e instanceof Error ? e.message : String(e) } })
      .catch(() => undefined);
  }
}

/**
 * Posts the approval as a github.approve_pr decision, run at once like the other auto
 * kinds, in the slot afterReview reserved; a failure gives the slot back. The action
 * refuses if the PR has moved on. A push landing while the approval is posted finds no
 * approval recorded to withdraw, so the head is read again once it is recorded.
 */
async function approve(ctx: Ctx, verdictId: number, f: PrFacts, sessionId: string): Promise<string> {
  let posted: { decisionId: string; result: string };
  try {
    const d = await ctx.db.createDecision({
      agent: "mira",
      kind: "github.approve_pr",
      target: f.target,
      summary: `Approve ${f.target}: a maintainer's low-risk change`,
      rationale: `Every auto-approval gate passed at ${f.sha.slice(0, 7)} (decision 85).`,
      risk: "low",
      payload: { sha: f.sha, body: APPROVAL_BODY },
      session_id: sessionId,
    });
    const r = await runAuto(ctx, d, "approved automatically after the gateway's checks (decision 85)");
    if (!r.ok) {
      await ctx.db.releaseApproval(verdictId);
      return `approval failed: ${r.result}`;
    }
    posted = { decisionId: d.id, result: r.result };
  } catch (e) {
    await ctx.db.releaseApproval(verdictId);
    throw e;
  }
  const reviewId = Number(posted.result.match(/pullrequestreview-(\d+)/)?.[1]) || null;
  await ctx.db.setVerdictApproved(verdictId, posted.decisionId, reviewId);
  const head = (await (await ctx.github()).pull(parseTarget(f.target) as Required<RepoRef>)).head.sha;
  if (head !== f.sha) {
    await withdrawStaleApprovals(ctx, f.target, head);
    return `approved (${posted.decisionId}), then withdrawn: the PR moved to ${head.slice(0, 7)} meanwhile`;
  }
  return `approved (${posted.decisionId})`;
}

/**
 * New commits on a PR the gateway approved: it dismisses its own approval, since the
 * review was of another head. The review wake then reviews the new head, which may
 * approve again. Reads GitHub only when there is an approval to withdraw. Never throws.
 */
export async function withdrawStaleApprovals(ctx: Ctx, target: string, head: string): Promise<void> {
  const ref = parseTarget(target) as Required<RepoRef>;
  // An approval still being posted has no decision yet: approve() checks the head itself once it's recorded.
  const stale = (await ctx.db.approvalsToWithdraw(repoOf(target), ref.number, head)).filter((s) => s.decision_id);
  if (!stale.length) return;
  const gh = await ctx.github();
  for (const s of stale) {
    let ok = false;
    let error: string | undefined;
    try {
      // An id that wasn't recorded is looked up: the gateway's approving review at that commit.
      const id = s.github_review_id ?? (await gh.reviews(ref)).find((r) => r.state === "APPROVED" && r.commit_id === s.sha && r.body === APPROVAL_BODY)?.id;
      if (id) await gh.dismissReview(ref, id, `New commits since this automatic approval at ${s.sha.slice(0, 7)}, so it no longer applies.`);
      ok = true; // no standing approval found: nothing left to withdraw
    } catch (e) {
      // A repo that dismisses stale approvals on push already did it: GitHub refuses a second dismissal.
      if (String(e).includes(": 422")) ok = true;
      else error = e instanceof Error ? e.message : String(e);
    }
    // Only a withdrawal that worked is recorded: a failure is tried again on the next push and by the daily check.
    if (ok) {
      await ctx.db.markApprovalDismissed(s.id);
      await gh.removeLabel(ref, AUTO_APPROVED_LABEL).catch(() => undefined);
      await recordGithubWrite(ctx, { agent: null, tool: "github.approve_pr", internal: "approval withdrawn after new commits", repo: `${ref.owner}/${ref.repo}`, number: ref.number, fields: ["dismissal"], ok });
    }
    await ctx.db.audit({
      event_type: ok ? "gateway.auto_approve_withdrawn" : "gateway.auto_approve_withdraw_error",
      detail: { target, sha: s.sha, head, ...(error ? { error } : {}) },
    });
  }
}

/**
 * record_review_outcome said a PR was reverted or needed a follow-up fix. If the gateway
 * approved it, approvals pause everywhere and the owner is told. A shadow verdict is only
 * recorded: the outcome itself is the record, and the weekly scorecard counts it.
 */
export async function onRevertOutcome(ctx: Ctx, target: string, outcome: string, note: string | undefined): Promise<string> {
  if (!["reverted", "follow_up"].includes(outcome)) return "";
  const ref = parseTarget(target) as Required<RepoRef>;
  if (!(await ctx.db.wasAutoApproved(repoOf(target), ref.number))) return "";
  const reason = `${target} was approved automatically and then ${outcome === "reverted" ? "reverted" : "needed a follow-up fix"}${note ? `: ${note.slice(0, 300)}` : ""}`;
  await ctx.db.setState(PAUSE_KEY, { reason, target } satisfies Pause);
  await ctx.db.audit({ event_type: "gateway.auto_approve_paused", detail: { target, outcome, note } });
  const [repo, number] = target.split("#");
  const text = [
    "Automatic approvals are paused on every repo.",
    reason,
    `https://github.com/${repo}/pull/${number}`,
    "Send /autoapprove on to resume once you've looked at it.",
  ].join("\n");
  await tellOwner(ctx, text);
  return " Automatic approvals are now paused; Matt has been told.";
}

/** To #agent-ops, mentioning the owner; to Telegram if that isn't set up or fails. */
async function tellOwner(ctx: Ctx, text: string) {
  if (ctx.discordOps.configured && ctx.ownerDiscordId) {
    try {
      await ctx.discordOps.post(`<@${ctx.ownerDiscordId}> ${text}`, [ctx.ownerDiscordId]);
      return;
    } catch (e) {
      await ctx.db.audit({ event_type: "gateway.discord_error", detail: { what: "auto-approve pause notice", error: String(e) } });
    }
  }
  await ctx.tg.send(ctx.ownerChatId, text);
}

// ---- the owner's /autoapprove ---------------------------------------------------------

/** `/autoapprove on|off|status`, owner only (the callers check). Modes change only by a config PR. */
export async function autoApproveCommand(ctx: Ctx, arg: string): Promise<string> {
  const cfg = approveCfg(ctx);
  switch (arg.toLowerCase()) {
    case "on": {
      const was = await pausedReason(ctx);
      await ctx.db.deleteState(PAUSE_KEY);
      await ctx.db.audit({ event_type: "owner.auto_approve_on", detail: { was_paused: was } });
      return was ? `Automatic approvals resumed. They were paused: ${was}.\nModes are unchanged; they change only by a PR to config/review.yaml.` : "Automatic approvals weren't paused. Modes change only by a PR to config/review.yaml.";
    }
    case "off":
      await ctx.db.setState(PAUSE_KEY, { reason: "paused by the owner" } satisfies Pause);
      await ctx.db.audit({ event_type: "owner.auto_approve_off" });
      return "Automatic approvals paused on every repo. Verdicts are still recorded. /autoapprove on resumes them.";
    case "status":
    case "": {
      const paused = await pausedReason(ctx);
      const today = await ctx.db.approvalsToday();
      const repos = ctx.network.repos.map((r) => `- ${r}: ${autoApproveMode(cfg, r)}`);
      return [
        `Automatic approvals (decision 85)${cfg ? "" : ": not configured, so off everywhere"}`,
        ...repos,
        paused ? `Paused: ${paused}` : "Not paused.",
        `Today (UTC): ${today} of ${cfg?.daily_cap ?? 0} approvals.`,
        ...(cfg ? [`Kinds: ${cfg.kinds.join(", ")} · confidence at least ${cfg.min_confidence}`] : []),
      ].join("\n");
    }
    default:
      return "Usage: /autoapprove on|off|status";
  }
}

// ---- Vera's weekly numbers -----------------------------------------------------------

/** The auto_approve section of read_audit: verdicts, eligibility, approvals, and what later went wrong with eligible ones. */
export async function autoApproveSummary(ctx: Ctx, since: string, until: string) {
  const rows = await ctx.db.autoApproveVerdicts(since, until);
  const gates: Record<string, number> = {};
  for (const r of rows) {
    for (const reason of JSON.parse(r.reasons) as string[]) {
      const gate = reason.split(":")[0];
      gates[gate] = (gates[gate] ?? 0) + 1;
    }
  }
  const eligible = rows.filter((r) => r.eligible);
  /** Who requested changes, apart from the author and bots. */
  const reviewers = (r: { changes_requested_by: string | null; author: string | null }) =>
    (r.changes_requested_by ?? "").split(",").filter((x) => x && x.toLowerCase() !== (r.author ?? "").toLowerCase() && !isBotLogin(x));
  const later = eligible.map((r) => ({
    target: `${r.repo}#${r.number}`, sha: r.sha.slice(0, 7), approved: !!r.approved,
    changes_requested_by: reviewers(r), outcomes: (r.later_outcomes ?? "").split(",").filter(Boolean),
  }));
  const wentWrong = later.filter((x) => x.changes_requested_by.length || x.outcomes.length);
  // Older eligible verdicts whose PR went wrong this period: last period's report ran before it happened.
  const earlier = (await ctx.db.laterFailures(since, until)).map((r) => ({
    target: `${r.repo}#${r.number}`, sha: r.sha.slice(0, 7), approved: !!r.approved, verdict_at: r.created_at,
    changes_requested_by: reviewers(r), outcomes: (r.later_outcomes ?? "").split(",").filter(Boolean),
  })).filter((x) => x.changes_requested_by.length || x.outcomes.length);
  return {
    verdicts: rows.length,
    by_mode: rows.reduce<Record<string, number>>((m, r) => ((m[r.mode] = (m[r.mode] ?? 0) + 1), m), {}),
    eligible: eligible.length,
    ineligible_by_gate: Object.entries(gates).sort((x, y) => y[1] - x[1]).map(([gate, count]) => ({ gate, count })),
    approvals: rows.filter((r) => r.approved).length,
    withdrawn: rows.filter((r) => r.dismissed_at).length,
    eligible_later_changes_requested: later.filter((x) => x.changes_requested_by.length).length,
    eligible_later_reverted_or_fixed: later.filter((x) => x.outcomes.length).length,
    eligible_went_wrong: wentWrong,
    earlier_eligible_went_wrong: earlier,
    paused: await pausedReason(ctx),
  };
}
