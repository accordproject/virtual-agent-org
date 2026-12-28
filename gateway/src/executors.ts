// Executes approved decisions. Each kind's checks and execution live in actions.ts;
// critical credentials live there, never in agent sandboxes.

import { executeAction, type ExecResult } from "./actions";
import type { Ctx } from "./context";
import type { Decision } from "./db";
import { autoReason, confirmedGithubWrite, decisionArgs, recordGithubWrite } from "./githubWrites";

export { inScope, isGuidanceFile, type ExecResult } from "./actions";
export { ciSensitivePaths } from "./review";

/**
 * Runs a decision. A GitHub kind's run gets a `github.write` audit row (C-7): authorised
 * by the decision, or, when `internal` gives the reason, by the gateway's own rule for
 * an auto kind, with the decision kept as its record.
 */
export async function executeDecision(ctx: Ctx, d: Decision, internal?: string): Promise<ExecResult> {
  const writes = !ctx.dryRun && ctx.network.action_kinds[d.kind]?.executor === "github";
  // An approved confirmation of an agent's GitHub MCP call: the write is the agent's,
  // authorised by this decision, and only once the call is let through.
  const confirmed = ctx.dryRun ? null : confirmedGithubWrite(d);
  let ok = false;
  try {
    const r = await executeAction(ctx, d);
    ok = r.ok;
    return r;
  } finally {
    if (confirmed && ok) {
      await recordGithubWrite(ctx, { agent: d.agent, sessionId: d.session_id, eventId: d.tool_use_id ?? undefined, decision: d.id, ...confirmed });
    }
    if (writes) {
      await recordGithubWrite(ctx, {
        agent: d.agent,
        sessionId: d.session_id,
        tool: d.kind,
        ...(internal ? { internal, record: d.id } : { decision: d.id }),
        ...decisionArgs(d),
        ok,
      });
    }
  }
}

/** Runs an auto action kind at once, keeping a decision record and an audit entry like any other. */
export async function runAuto(ctx: Ctx, d: Decision, why: string) {
  await ctx.db.decide(d.id, "approved", why, { by: "gateway", via: "auto" });
  const r = await executeDecision(ctx, { ...d, status: "approved" }, autoReason(d.kind))
    .then((x) => (x.manual ? { ok: false, result: `${d.kind} has no executor` } : x))
    .catch((e) => ({ ok: false, result: e instanceof Error ? e.message : String(e) }));
  await ctx.db.markExecuted(d.id, r.ok, r.result);
  await ctx.db.audit({ agent: d.agent, session_id: d.session_id ?? undefined, event_type: "gateway.auto_executed", detail: { id: d.id, kind: d.kind, target: d.target, ok: r.ok, result: r.result } });
  return r;
}
