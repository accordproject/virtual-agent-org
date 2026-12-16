// Who wrote to GitHub, and on whose authority (C-7). Every GitHub write gets one
// `github.write` audit row: the calling agent, session and task, the decision that
// authorised it or "gateway-internal" with the reason, and a short summary of the
// arguments. A write with neither a decision nor a gateway reason is flagged, so
// Vera's read_audit shows it for checking.

import type { Ctx } from "./context";
import type { Decision } from "./db";
import { parseTarget } from "./github";

/** What authorised a write that no decision covers: the gateway's own rule for it. */
export const INTERNAL = "gateway-internal";

/** Why the gateway runs each auto kind without Matt, as a write row's reason. */
const AUTO_REASONS: Record<string, string> = {
  "github.review": "review post",
  "github.approve_ci": "CI approval",
  "github.rerun_ci": "CI re-run",
  "github.first_response": "first response",
  "github.release_draft": "release draft",
  "github.approve_pr": "maintainer's low-risk PR approved",
};

export function autoReason(kind: string): string {
  return AUTO_REASONS[kind] ?? `auto ${kind}`;
}

export interface GithubWrite {
  agent?: string | null;
  sessionId?: string | null;
  /** Looked up from the session when not given. */
  taskId?: string | null;
  eventId?: string;
  /** The MCP tool, action kind or gateway tool that wrote. */
  tool: string;
  /** The decision that authorised the write. */
  decision?: string | null;
  /** Set instead of `decision` when the gateway wrote on its own rules. */
  internal?: string;
  /** The decision record an auto kind keeps, though nobody decided it. */
  record?: string;
  repo: string | null;
  number: number | null;
  fields: string[];
  ok?: boolean;
}

/** Records one write. Never throws: a write that happened must not be reported as failed. */
export async function recordGithubWrite(ctx: Ctx, w: GithubWrite): Promise<void> {
  try {
    const task = w.taskId ?? (w.sessionId ? ((await ctx.db.getSession(w.sessionId))?.task_id ?? null) : null);
    const decision = w.decision || (w.internal ? INTERNAL : null);
    await ctx.db.audit({
      agent: w.agent ?? undefined,
      session_id: w.sessionId ?? undefined,
      event_id: w.eventId,
      event_type: "github.write",
      tool: w.tool,
      detail: {
        task,
        decision,
        ...(w.internal && !w.decision ? { reason: w.internal } : {}),
        ...(w.record ? { record: w.record } : {}),
        args: { repo: w.repo, number: w.number, fields: w.fields },
        ...(w.ok === undefined ? {} : { ok: w.ok }),
        ...(decision ? {} : { flagged: "no decision and no gateway reason" }),
      },
    });
  } catch (e) {
    await ctx.db.audit({ agent: w.agent ?? undefined, session_id: w.sessionId ?? undefined, event_type: "gateway.github_write_audit_error", tool: w.tool, detail: String(e) }).catch(() => undefined);
  }
}

// ---- GitHub MCP tools -------------------------------------------------------

/** GitHub MCP tools that only read: get_*, list_*, search_*, ui_get and *_read (but not mark_*_read). */
const MCP_READ = /^(get|list|search)_|^ui_get$|^(?!mark_)\w+_read$/;
/** The arguments that say where a write went, rather than what it changed. */
const WHERE = new Set(["owner", "repo", "pullNumber", "pull_number", "issue_number", "issueNumber", "number"]);

/** The server and bare tool name of an MCP call, from the event or a `mcp__<server>__<tool>` name. */
function mcpName(e: { name?: string; [k: string]: unknown }): { server: string | null; tool: string } {
  const name = e.name ?? "";
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  const server = typeof e.mcp_server_name === "string" ? e.mcp_server_name : (m?.[1] ?? null);
  return { server, tool: m ? m[2] : name };
}

/**
 * An agent's GitHub MCP call, as a write, or null when it only reads or isn't GitHub.
 * A call that names no server is taken as GitHub, so a write is never missed.
 */
export function mcpGithubWrite(e: { name?: string; input?: Record<string, unknown>; [k: string]: unknown }): Pick<GithubWrite, "tool" | "repo" | "number" | "fields"> | null {
  const { server, tool } = mcpName(e);
  if ((server !== null && server !== "github") || !tool || MCP_READ.test(tool)) return null;
  const input = e.input ?? {};
  const repo = typeof input.owner === "string" && typeof input.repo === "string" ? `${input.owner}/${input.repo}` : null;
  const n = Number(input.pullNumber ?? input.pull_number ?? input.issue_number ?? input.issueNumber ?? input.number);
  return { tool, repo, number: Number.isInteger(n) && n > 0 ? n : null, fields: Object.keys(input).filter((k) => !WHERE.has(k)) };
}

/**
 * The gateway rule that lets an agent make a GitHub write without a decision, or
 * undefined when none does. A reviewer request (`update_pull_request` changing only
 * `reviewers`) is triage the network allows outright (C-7, D-240); any other change in
 * the same call, or any other allowed write such as a comment, has no rule and stays
 * flagged.
 */
export function standingReason(w: Pick<GithubWrite, "tool" | "fields">): string | undefined {
  if (w.tool === "update_pull_request" && w.fields.length === 1 && w.fields[0] === "reviewers") return "reviewer request";
  return undefined;
}

/**
 * The GitHub write a `tool.confirm` decision lets through, or null when it confirms a
 * built-in tool or a read. Only an MCP call's decision carries `mcp_server` (null when
 * the event named none), so a built-in tool held for confirmation is never counted.
 */
export function confirmedGithubWrite(d: Pick<Decision, "kind" | "target" | "payload">): Pick<GithubWrite, "tool" | "repo" | "number" | "fields"> | null {
  if (d.kind !== "tool.confirm") return null;
  let p: Record<string, unknown> | null = null;
  try {
    p = typeof d.payload === "string" ? JSON.parse(d.payload) : (d.payload as Record<string, unknown> | null);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || !("mcp_server" in p)) return null;
  const input = p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : {};
  return mcpGithubWrite({ name: d.target, input, ...(typeof p.mcp_server === "string" ? { mcp_server_name: p.mcp_server } : {}) });
}

/** The repo, number and payload fields of a decision, for its write row. */
export function decisionArgs(d: Pick<Decision, "target" | "payload">): Pick<GithubWrite, "repo" | "number" | "fields"> {
  const ref = parseTarget(d.target);
  let fields: string[] = [];
  try {
    const p = typeof d.payload === "string" ? JSON.parse(d.payload) : d.payload;
    if (p && typeof p === "object" && !Array.isArray(p)) fields = Object.keys(p);
  } catch {
    // An unreadable payload still gets its row, without fields.
  }
  return { repo: ref ? `${ref.owner}/${ref.repo}` : null, number: ref?.number ?? null, fields };
}

/** The reason a failed-CI comment is recorded with (decision 86). */
export const CI_COMMENT = "CI comment";

/**
 * Why an agent's own GitHub write needs no decision, or undefined when nothing allows
 * it. Besides a reviewer request, decision 63 lets Mira comment once on a PR whose CI
 * a person's change broke, when the gateway woke her for that failure (decision 86).
 * Only the first comment, on the PR she was woken for, in that wake's session counts;
 * any other comment stays flagged.
 */
export async function writeReason(ctx: Ctx, sessionId: string, w: Pick<GithubWrite, "tool" | "fields" | "repo" | "number">): Promise<string | undefined> {
  const standing = standingReason(w);
  if (standing || w.tool !== "add_issue_comment" || !w.repo || !w.number) return standing;
  const wake = await ctx.db.wakeOfSession(sessionId);
  if (wake?.trigger !== "ci_failed" || wake.target.toLowerCase() !== `${w.repo}#${w.number}`.toLowerCase()) return undefined;
  return (await ctx.db.writesWithReason(sessionId, CI_COMMENT)) === 0 ? CI_COMMENT : undefined;
}
