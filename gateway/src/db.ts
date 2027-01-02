// Data access for the gateway's D1 database.

import type { Tokens } from "./managed";
import type { SettledRow } from "./load";

/** lapsed: the gateway closed it because GitHub moved on, e.g. the PR merged or got new commits (decision 62), or the agent redrafted it (decision 78). */
export type DecisionStatus = "open" | "approved" | "rejected" | "executed" | "failed" | "lapsed";
export type AgentStatus = "active" | "paused" | "stopped" | "revoked";

/** Decision kinds that say nothing about an agent's judgement, left out of approval measures. */
export const NOT_JUDGEMENT = ["tool.confirm", "github.review", "github.approve_ci", "github.rerun_ci"];

/** One PR in the community-metrics history (decision 76). Times are ISO, as GitHub gives them. */
export interface PrHistoryRow {
  repo: string;
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at: string | null;
  author: string | null;
  bot: 0 | 1;
  first_response_at: string | null;
}

export interface PrSyncRow {
  repo: string;
  synced_from: string | null;
  run_started: string | null;
  cursor: string | null;
}

export interface Decision {
  id: string;
  seq: number;
  agent: string;
  kind: string;
  target: string;
  summary: string;
  rationale: string;
  risk: string;
  payload: string;
  status: DecisionStatus;
  note: string | null;
  result: string | null;
  session_id: string | null;
  tool_use_id: string | null;
  tg_message_id: number | null;
  discord_channel_id: string | null;
  discord_message_id: string | null;
  /** A merge card's checks as the gateway last re-ran them, and when (decision 62). */
  checks_now: string | null;
  checks_at: string | null;
  created_at: string;
  decided_at: string | null;
  executed_at: string | null;
  /** Who settled it (decision 100): "owner", a maintainer's name, "gateway", "ada", or a GitHub login. */
  decided_by?: string | null;
  /** How: network, auto, ada, github or lapsed (decision 100). */
  decided_via?: DecidedVia | null;
  /** 1 when only a maintainer is asked (decision 102). */
  maintainers_only?: number;
  /** When the owner was told it had waited too long (decision 102). */
  owner_notified_at?: string | null;
}

/** One package.json to store for a repo (decision 102). */
export interface ManifestRow {
  path: string;
  name: string | null;
  version: string | null;
  private: boolean;
  deps: { dep: string; range: string; kind: string }[];
}
export interface Manifest {
  repo: string;
  path: string;
  sha: string;
  name: string | null;
  version: string | null;
  private: number;
  refreshed_at: string;
}
export interface ManifestDep {
  repo: string;
  path: string;
  dep: string;
  range: string;
  kind: string;
}
export interface Upgrade {
  id: number;
  repo: string;
  tag: string;
  packages: { name: string; version: string }[];
  npm_state: string;
  created_at: string;
  done_at: string | null;
  dependants: string[];
  prs: { target: string; state: string; opened_at: string }[];
}

/** How a decision was settled (decision 100). */
export type DecidedVia = "network" | "auto" | "ada" | "github" | "lapsed";
/** Who settled a decision and how, recorded with it (decision 100). */
export interface DecidedBy {
  by: string | null;
  via: DecidedVia;
}

export interface Task {
  id: string;
  agent: string;
  title: string;
  brief: string;
  priority: string;
  due: string | null;
  status: string;
  session_id: string | null;
  /**
   * review_check and ci_fix only when the gateway started it for one PR at one commit
   * (decisions 2A and 63), named in review_target and review_sha.
   */
  kind: "task" | "review_check" | "change" | "ci_fix";
  review_target: string | null;
  review_sha: string | null;
  /** The task or decision (T-12, D-41) this task was assigned to follow up, if any. */
  follows_up: string | null;
  /** Why the gateway left it blocked, when its session stopped without finishing (decision 53). */
  blocked_reason: string | null;
  created_at: string;
}

export interface Change {
  id: string;
  seq: number;
  /** The agent changed, or 'network'. */
  agent: string;
  decision_id: string;
  change_type: string;
  measure: string;
  tool: string | null;
  /** Decision kinds named in the evidence (JSON array). */
  kinds: string;
  state: "building" | "pr_open" | "live" | "measured" | "closed";
  task_id: string | null;
  pr_url: string | null;
  pr_opened_at: string | null;
  live_at: string | null;
  measured_at: string | null;
  before: number | null;
  after: number | null;
  before_cases: number | null;
  after_cases: number | null;
  verdict: "better" | "same" | "worse" | "too_little_data" | null;
  overlaps: string | null;
  closed_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** One submit_change for a change (C-10): its PR opened, a commit added to it, or a fix-up PR. */
export interface ChangeSubmission {
  change_id: string;
  task_id: string;
  mode: "open" | "push" | "fix_up" | "dry_run";
  pr_url: string | null;
  created_at: string;
}

export interface Review {
  id: string;
  target: string;
  sha: string;
  risk: string;
  verdict: "approve" | "comment" | "request_changes";
  decision_id: string | null;
  url: string | null;
  merge_decision_id: string | null;
  outcome: string | null;
  created_at: string;
}

export interface Finding {
  id: string;
  review_id: string;
  target: string;
  path: string | null;
  line: number | null;
  severity: string;
  area: string;
  summary: string;
  outcome: string | null;
  outcome_note: string | null;
  created_at: string;
}

/** One GitHub delivery the gateway used (decision 62). Holds no text from GitHub. */
export interface GitHubEvent {
  delivery: string;
  target: string;
  event: string;
  action: string;
  actor: string | null;
  association: string | null;
  sha: string | null;
  detail: string | null;
}

/** ci_failed and ci_fix are decision 63's: Mira diagnoses a tracked PR's failed CI, Felix fixes it. */
/** The note on a ci_failed wake queued again because a re-run at that head failed too. */
export const AFTER_RERUN = "after re-run";

export type WakeTrigger = "review" | "merge" | "first_response" | "ci_failed" | "ci_fix" | "release_announce" | "release_after_bump";

/** Work the gateway will start for an agent when an event calls for it (decision 62). */
export interface Wake {
  id: number;
  trigger: WakeTrigger;
  target: string;
  sha: string;
  agent: string;
  due_at: string;
  status: "pending" | "starting" | "started" | "dropped";
  reason: string | null;
  session_id: string | null;
  /** A ci_fix wake's diagnosis from Mira, for Felix's brief (data, not instructions). */
  note: string | null;
  created_at: string;
}

/** A message an agent sent to someone, kept so a reply reaches the session that wrote it. */
export interface SentMessage {
  id: number;
  platform: "telegram" | "discord";
  recipient: string;
  message_id: string | null;
  agent: string;
  session_id: string | null;
  text: string;
  created_at: string;
}

/**
 * Who a session acts for. A member's conversation, and any task assigned from it,
 * is member:<platform>:<name>; "unknown" marks conversations from before this was kept.
 */
export type StartedBy = "owner" | "schedule" | "unknown" | `member:${string}`;

export interface SessionRow {
  id: string;
  agent: string;
  origin: "telegram" | "discord" | "task" | "deployment" | "follow_up" | "github" | "deck";
  chat_id: number | null;
  discord_user: string | null;
  task_id: string | null;
  status: string;
  cost_cents: number;
  started_by: StartedBy;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  created_at?: string;
}

/** Audit rows that record a failure of the gateway itself, for Vera's weekly scorecard. */
const GATEWAY_ERROR = "(event_type LIKE 'gateway.%error' OR event_type = 'gateway.misconfigured')";

export class Db {
  constructor(private db: D1Database) {}

  // ---- counters -----------------------------------------------------------

  async next(counter: "decision" | "task" | "review" | "finding" | "change"): Promise<number> {
    const row = await this.db
      .prepare("UPDATE counters SET value = value + 1 WHERE name = ? RETURNING value")
      .bind(counter)
      .first<{ value: number }>();
    if (!row) throw new Error(`counter ${counter} missing`);
    return row.value;
  }

  // ---- agents -------------------------------------------------------------

  async agentStatus(name: string): Promise<AgentStatus> {
    const row = await this.db.prepare("SELECT status FROM agents WHERE name = ?").bind(name).first<{ status: AgentStatus }>();
    return row?.status ?? "active";
  }

  async setAgentStatus(name: string, status: AgentStatus) {
    await this.db
      .prepare(
        "INSERT INTO agents (name, status, updated_at) VALUES (?, ?, datetime('now')) " +
          "ON CONFLICT(name) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at",
      )
      .bind(name, status)
      .run();
  }

  async allAgentStatuses(): Promise<Record<string, AgentStatus>> {
    const { results } = await this.db.prepare("SELECT name, status FROM agents").all<{ name: string; status: AgentStatus }>();
    return Object.fromEntries(results.map((r) => [r.name, r.status]));
  }

  // ---- sessions -----------------------------------------------------------

  async upsertSession(s: Partial<SessionRow> & { id: string; agent: string; origin: SessionRow["origin"] }) {
    await this.db
      .prepare(
        "INSERT INTO sessions (id, agent, origin, chat_id, discord_user, task_id, status, started_by, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO NOTHING",
      )
      .bind(s.id, s.agent, s.origin, s.chat_id ?? null, s.discord_user ?? null, s.task_id ?? null, s.status ?? "running", s.started_by ?? "schedule", s.model ?? null)
      .run();
  }

  /** Marks a conversation as a member's once one speaks in it; it stays marked. */
  async markMemberSession(id: string, startedBy: StartedBy) {
    if (!startedBy.startsWith("member:")) return;
    await this.db.prepare("UPDATE sessions SET started_by = ? WHERE id = ? AND started_by NOT LIKE 'member:%'").bind(startedBy, id).run();
  }

  /** Counts one more message from a member today (UTC) and returns today's total. */
  async countMemberMessage(person: string): Promise<number> {
    const row = await this.db
      .prepare(
        "INSERT INTO member_messages (person, day, count) VALUES (?, date('now'), 1) " +
          "ON CONFLICT(person, day) DO UPDATE SET count = count + 1 RETURNING count",
      )
      .bind(person)
      .first<{ count: number }>();
    return row?.count ?? 1;
  }

  getSession(id: string) {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").bind(id).first<SessionRow>();
  }

  /** Usage is cumulative, so a stale snapshot never lowers what is recorded. */
  async updateSession(id: string, status: string, costCents: number, tokens?: Tokens) {
    const t = tokens ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
    await this.db
      .prepare(
        "UPDATE sessions SET status = ?, cost_cents = MAX(cost_cents, ?), input_tokens = MAX(input_tokens, ?), output_tokens = MAX(output_tokens, ?), " +
          "cache_read_tokens = MAX(cache_read_tokens, ?), cache_write_tokens = MAX(cache_write_tokens, ?), " +
          // Only a change counts as activity, so a session nobody touches goes stale even though the sweep reads it (decision 84).
          "updated_at = CASE WHEN status IS NOT ? OR cost_cents < ? OR output_tokens < ? THEN datetime('now') ELSE updated_at END WHERE id = ?",
      )
      .bind(status, costCents, t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_tokens, status, costCents, t.output_tokens, id)
      .run();
  }

  async activeSessions(agent?: string): Promise<SessionRow[]> {
    const sql =
      "SELECT * FROM sessions WHERE status NOT IN ('terminated', 'done')" + (agent ? " AND agent = ?" : "");
    const stmt = agent ? this.db.prepare(sql).bind(agent) : this.db.prepare(sql);
    return (await stmt.all<SessionRow>()).results;
  }

  /** The latest Telegram conversation with an agent, if it is recent enough to continue. */
  recentChatSession(agent: string, chatId: number, maxAgeHours = 6) {
    return this.db
      .prepare(
        "SELECT * FROM sessions WHERE agent = ? AND origin = 'telegram' AND chat_id = ? " +
          "AND status NOT IN ('terminated', 'idle:budget_reached') AND updated_at > datetime('now', ?) ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .bind(agent, chatId, `-${maxAgeHours} hours`)
      .first<SessionRow>();
  }

  /** The latest Discord conversation with an agent, if it is recent enough to continue. */
  recentDiscordSession(agent: string, discordUser: string, maxAgeHours = 6) {
    return this.db
      .prepare(
        "SELECT * FROM sessions WHERE agent = ? AND origin = 'discord' AND discord_user = ? " +
          "AND status NOT IN ('terminated', 'idle:budget_reached') AND updated_at > datetime('now', ?) ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .bind(agent, discordUser, `-${maxAgeHours} hours`)
      .first<SessionRow>();
  }

  async spendByAgent(sinceIso: string): Promise<Record<string, number>> {
    const { results } = await this.db
      .prepare("SELECT agent, SUM(cost_cents) AS cents FROM sessions WHERE created_at >= ? GROUP BY agent")
      .bind(sinceIso)
      .all<{ agent: string; cents: number }>();
    return Object.fromEntries(results.map((r) => [r.agent, r.cents]));
  }

  // ---- agent audit (read_audit) --------------------------------------------
  // Times are D1's "YYYY-MM-DD HH:MM:SS" UTC; callers pass the same form.

  /** Sessions started in [since, until), summed by agent, model and origin. */
  sessionUsage(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT agent, COALESCE(model, 'unknown') AS model, origin, COUNT(*) AS sessions, SUM(cost_cents) AS cost_cents, " +
          "SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens, " +
          "SUM(cache_write_tokens) AS cache_write_tokens FROM sessions WHERE created_at >= ? AND created_at < ? GROUP BY agent, model, origin ORDER BY agent, model, origin",
      )
      .bind(since, until)
      .all<{ agent: string; model: string; origin: string; sessions: number; cost_cents: number } & Tokens>()
      .then((r) => r.results);
  }

  /** Spend per agent per UTC day the sessions started, for spotting spikes. */
  dailySpend(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT date(created_at) AS day, agent, SUM(cost_cents) AS cost_cents FROM sessions WHERE created_at >= ? AND created_at < ? " +
          "GROUP BY day, agent ORDER BY day, agent",
      )
      .bind(since, until)
      .all<{ day: string; agent: string; cost_cents: number }>()
      .then((r) => r.results);
  }

  /** Decisions created in [since, until), excluding tool confirmations. */
  /** Decisions someone or something settled in [since, until), for the load report (decision 100). */
  settledBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT kind, target, decided_by, decided_via, status, created_at, decided_at FROM decisions " +
          "WHERE decided_at >= ? AND decided_at < ? AND decided_via IN ('network', 'auto', 'ada', 'github') ORDER BY decided_at",
      )
      .bind(since, until)
      .all<SettledRow>()
      .then((r) => r.results);
  }

  /** How many decisions' cards each maintainer was sent in [since, until) (decision 89), by name. */
  maintainerCardsBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT j.value AS name, count(*) AS cards FROM audit a, json_each(json_extract(a.detail, '$.to')) j " +
          "WHERE a.event_type = 'gateway.maintainer_cards' AND a.ts >= ? AND a.ts < ? GROUP BY j.value",
      )
      .bind(since, until)
      .all<{ name: string; cards: number }>()
      .then((r) => r.results);
  }

  /** The network's successful GitHub writes in [since, until), by tool, with how many asked for reviewers (decision 100). */
  networkWritesBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT tool, count(*) AS n, sum(CASE WHEN json_extract(detail, '$.args.fields') LIKE '%reviewers%' THEN 1 ELSE 0 END) AS reviewer_requests " +
          "FROM audit WHERE event_type = 'github.write' AND ts >= ? AND ts < ? AND coalesce(json_extract(detail, '$.ok'), 1) = 1 GROUP BY tool",
      )
      .bind(since, until)
      .all<{ tool: string; n: number; reviewer_requests: number }>()
      .then((r) => r.results);
  }

  /** People's own reviews, comments, merges and closes in the repos in scope, from GitHub's events, in [since, until) (decision 100). */
  githubActivityBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT actor, event, action, detail, received_at FROM github_events WHERE received_at >= ? AND received_at < ? AND actor IS NOT NULL " +
          "AND ((event = 'pull_request_review' AND action = 'submitted') OR (event = 'issue_comment' AND action = 'created') " +
          "OR (event IN ('pull_request', 'issues') AND action = 'closed'))",
      )
      .bind(since, until)
      .all<{ actor: string; event: string; action: string; detail: string | null; received_at: string }>()
      .then((r) => r.results);
  }

  /** Releases published in [since, until) from one of Felix's drafts (same repo and tag), and who published each. */
  releasesPublishedBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT e.target AS repo, e.detail AS tag, e.actor AS actor FROM github_events e " +
          "WHERE e.event = 'release' AND e.action = 'published' AND e.received_at >= ? AND e.received_at < ? " +
          "AND EXISTS (SELECT 1 FROM decisions d WHERE d.kind = 'github.release_draft' AND d.status = 'executed' " +
          "AND lower(d.target) = e.target AND json_extract(d.payload, '$.tag') = e.detail) ORDER BY e.received_at",
      )
      .bind(since, until)
      .all<{ repo: string; tag: string; actor: string | null }>()
      .then((r) => r.results);
  }

  decisionsBetween(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT id, agent, kind, target, status, note, created_at, decided_at, executed_at FROM decisions " +
          "WHERE created_at >= ? AND created_at < ? ORDER BY seq",
      )
      .bind(since, until)
      .all<Pick<Decision, "id" | "agent" | "kind" | "target" | "status" | "note" | "created_at" | "decided_at" | "executed_at">>()
      .then((r) => r.results);
  }

  /** Tool calls refused by a permission policy or by the gateway. */
  denials(since: string, until: string, limit = 200) {
    return this.db
      .prepare(
        "SELECT id, ts, agent, session_id, event_type, tool, permission, substr(detail, 1, 300) AS detail FROM audit " +
          "WHERE ts >= ? AND ts < ? AND (permission = 'deny' OR event_type = 'gateway.tool_denied') ORDER BY id LIMIT ?",
      )
      .bind(since, until, limit)
      .all<{ id: number; ts: string; agent: string | null; session_id: string | null; event_type: string; tool: string | null; permission: string | null; detail: string | null }>()
      .then((r) => r.results);
  }

  /**
   * The gateway's own failures: every `gateway.*error` row (webhooks, schedules, sweeps,
   * GitHub events, follow-ups, Telegram and Discord, tool handlers) and misconfiguration.
   * New `*_error` event types are picked up without a change here.
   */
  gatewayErrors(since: string, until: string, limit = 200) {
    return this.db
      .prepare(
        "SELECT id, ts, agent, session_id, event_type, tool, substr(detail, 1, 300) AS detail FROM audit " +
          `WHERE ts >= ? AND ts < ? AND ${GATEWAY_ERROR} ORDER BY id LIMIT ?`,
      )
      .bind(since, until, limit)
      .all<{ id: number; ts: string; agent: string | null; session_id: string | null; event_type: string; tool: string | null; detail: string | null }>()
      .then((r) => r.results);
  }

  /** How many gateway errors of each type in [since, until): exact, unlike the capped rows. */
  gatewayErrorCounts(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT event_type, COUNT(*) AS count, MIN(ts) AS first, MAX(ts) AS last FROM audit " +
          `WHERE ts >= ? AND ts < ? AND ${GATEWAY_ERROR} GROUP BY event_type ORDER BY count DESC, event_type`,
      )
      .bind(since, until)
      .all<{ event_type: string; count: number; first: string; last: string }>()
      .then((r) => r.results);
  }

  /** Custom tool calls the gateway refused for bad input. */
  refusals(since: string, until: string, limit = 200) {
    return this.db
      .prepare(
        "SELECT id, ts, agent, session_id, event_type, tool, permission, substr(detail, 1, 300) AS detail FROM audit " +
          "WHERE ts >= ? AND ts < ? AND event_type = 'gateway.tool_refused' ORDER BY id LIMIT ?",
      )
      .bind(since, until, limit)
      .all<{ id: number; ts: string; agent: string | null; session_id: string | null; event_type: string; tool: string | null; permission: string | null; detail: string | null }>()
      .then((r) => r.results);
  }

  /** Status reports in [since, until) that listed blockers, cited as status:<id>. */
  blockedReports(since: string, until: string, limit = 200) {
    return this.db
      .prepare("SELECT id, agent, blocked, created_at FROM statuses WHERE created_at >= ? AND created_at < ? AND blocked != '[]' ORDER BY id LIMIT ?")
      .bind(since, until, limit)
      .all<{ id: number; agent: string; blocked: string; created_at: string }>()
      .then((r) =>
        r.results.map((s) => ({ id: `status:${s.id}`, agent: s.agent, blockers: JSON.parse(s.blocked) as string[], created_at: s.created_at })).filter((s) => s.blockers.length),
      );
  }

  /** Review findings dismissed in [since, until). */
  dismissedFindings(since: string, until: string, limit = 200) {
    return this.db
      .prepare(
        "SELECT id, target, area, summary, outcome_note FROM review_findings " +
          "WHERE outcome = 'dismissed' AND outcome_at >= ? AND outcome_at < ? ORDER BY seq LIMIT ?",
      )
      .bind(since, until, limit)
      .all<Pick<Finding, "id" | "target" | "area" | "summary" | "outcome_note">>()
      .then((r) => r.results);
  }

  /**
   * Writes to GitHub (C-7), one `github.write` row each: who, in which session and task,
   * on whose authority, and what they touched. `flagged` marks a write with neither a
   * decision nor a gateway reason.
   */
  githubWrites(since: string, until: string, limit = 200) {
    return this.db
      .prepare("SELECT id, ts, agent, session_id, tool, detail FROM audit WHERE ts >= ? AND ts < ? AND event_type = 'github.write' ORDER BY id LIMIT ?")
      .bind(since, until, limit)
      .all<{ id: number; ts: string; agent: string | null; session_id: string | null; tool: string | null; detail: string | null }>()
      .then((r) =>
        r.results.map(({ detail, ...row }) => {
          let d: Record<string, unknown> = {};
          try {
            d = detail ? JSON.parse(detail) : {};
          } catch {
            // Shown without its detail rather than dropped.
          }
          return {
            ...row,
            task_id: (d.task as string | null) ?? null,
            decision: (d.decision as string | null) ?? null,
            ...(d.reason ? { reason: d.reason as string } : {}),
            ...(d.record ? { record: d.record as string } : {}),
            args: d.args ?? null,
            ...(d.ok === undefined ? {} : { ok: d.ok as boolean }),
            ...(d.decision ? {} : { flagged: (d.flagged as string | undefined) ?? "no decision and no gateway reason" }),
          };
        }),
      );
  }

  /** How many GitHub writes per agent by authority (decision, gateway-internal or none): exact, unlike the capped rows. */
  githubWriteCounts(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT COALESCE(agent, 'gateway') AS agent, CASE WHEN json_extract(detail, '$.decision') IS NULL THEN 'none' " +
          "WHEN json_extract(detail, '$.decision') = 'gateway-internal' THEN 'gateway-internal' ELSE 'decision' END AS authority, COUNT(*) AS count FROM audit " +
          "WHERE ts >= ? AND ts < ? AND event_type = 'github.write' GROUP BY 1, 2 ORDER BY 1, 2",
      )
      .bind(since, until)
      .all<{ agent: string; authority: "decision" | "gateway-internal" | "none"; count: number }>()
      .then((r) => r.results);
  }

  /** External (built-in and MCP) tool calls, counted by agent, tool and permission. */
  toolCalls(since: string, until: string) {
    return this.db
      .prepare(
        "SELECT agent, event_type, tool, COALESCE(permission, 'none') AS permission, COUNT(*) AS calls FROM audit " +
          "WHERE ts >= ? AND ts < ? AND event_type IN ('agent.tool_use', 'agent.mcp_tool_use') GROUP BY agent, event_type, tool, permission ORDER BY agent, calls DESC",
      )
      .bind(since, until)
      .all<{ agent: string | null; event_type: string; tool: string | null; permission: string; calls: number }>()
      .then((r) => r.results);
  }

  // ---- GitHub events and wakes (decision 62) --------------------------------

  async recordGitHubEvent(e: GitHubEvent) {
    await this.db
      .prepare("INSERT OR IGNORE INTO github_events (delivery, target, event, action, actor, association, sha, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(e.delivery, e.target.toLowerCase(), e.event, e.action, e.actor, e.association, e.sha, e.detail)
      .run();
  }

  /** What happened on the PRs and issues of a repo since `since`, oldest first. */
  async githubActivity(repo: string, since: string): Promise<GitHubEvent[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM github_events WHERE target LIKE ? AND received_at >= ? ORDER BY received_at ASC LIMIT 500")
      .bind(`${repo.toLowerCase()}#%`, since)
      .all<GitHubEvent>();
    return results;
  }

  /**
   * Queues a wake, once per trigger, target and head. Queuing one that is already
   * pending brings it forward if this one is due sooner. One that was dropped (say,
   * while the PR was a draft) is queued again as new, so its wait for CI starts over;
   * one that started never is. True if queued.
   */
  async queueWake(w: { trigger: WakeTrigger; target: string; sha?: string; agent: string; delayMinutes?: number; note?: string }): Promise<boolean> {
    const r = await this.db
      .prepare(
        "INSERT INTO github_wakes (trigger, target, sha, agent, due_at, note) VALUES (?, ?, ?, ?, datetime('now', ?), ?) " +
          "ON CONFLICT (trigger, target, sha) DO UPDATE SET due_at = excluded.due_at, status = 'pending', reason = NULL, note = COALESCE(excluded.note, github_wakes.note), " +
          "created_at = CASE WHEN github_wakes.status = 'dropped' THEN datetime('now') ELSE github_wakes.created_at END " +
          "WHERE github_wakes.status = 'dropped' OR (github_wakes.status = 'pending' AND excluded.due_at < github_wakes.due_at)",
      )
      .bind(w.trigger, w.target.toLowerCase(), w.sha ?? "", w.agent, `+${w.delayMinutes ?? 0} minutes`, w.note ?? null)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /**
   * Wakes Mira once more about a head whose CI failed again after her re-run: only a
   * ci_failed wake that started, and only once, since its note marks the second time.
   */
  async wakeAgainAfterRerun(target: string, sha: string, delayMinutes: number): Promise<boolean> {
    const r = await this.db
      .prepare(
        "UPDATE github_wakes SET status = 'pending', due_at = datetime('now', ?), created_at = datetime('now'), reason = NULL, session_id = NULL, note = ? " +
          "WHERE trigger = 'ci_failed' AND target = ? AND sha = ? AND status = 'started' AND note IS NULL",
      )
      .bind(`+${delayMinutes} minutes`, AFTER_RERUN, target.toLowerCase(), sha)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** A wake of this trigger for this PR and head, whatever its status. */
  wakeFor(trigger: WakeTrigger, target: string, sha: string) {
    return this.db.prepare("SELECT * FROM github_wakes WHERE trigger = ? AND target = ? AND sha = ?").bind(trigger, target.toLowerCase(), sha).first<Wake>();
  }

  /**
   * Whether the network tracks a PR (decision 63): Mira has reviewed it, or it has an
   * open decision or a pending or started wake. Only tracked PRs get CI fixes. A CI wake
   * counts too: it was queued only for a tracked PR, and the review wake that made it
   * tracked may since have been dropped (because CI failed, say).
   */
  async isTracked(target: string): Promise<boolean> {
    const t = target.toLowerCase();
    const row = await this.db
      .prepare(
        "SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM reviews WHERE target = ?) " +
          "OR EXISTS (SELECT 1 FROM decisions WHERE lower(target) = ? AND status = 'open') " +
          "OR EXISTS (SELECT 1 FROM github_wakes WHERE target = ? AND status IN ('pending', 'starting', 'started')) " +
          "OR EXISTS (SELECT 1 FROM upgrade_prs WHERE target = ? AND state IN ('open', 'failing', 'planning'))",
      )
      .bind(t, t, t, t)
      .first();
    return !!row;
  }

  // ---- dependencies (decision 102) ------------------------------------------

  /** Replaces a repo's stored manifests in one batch. */
  async replaceManifests(repo: string, sha: string, rows: ManifestRow[]): Promise<void> {
    const r = repo.toLowerCase();
    const stmts = [
      this.db.prepare("DELETE FROM manifests WHERE repo = ?").bind(r),
      this.db.prepare("DELETE FROM manifest_deps WHERE repo = ?").bind(r),
    ];
    for (const m of rows) {
      stmts.push(
        this.db
          .prepare("INSERT INTO manifests (repo, path, sha, name, version, private) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(r, m.path, sha, m.name, m.version, m.private ? 1 : 0),
      );
      for (const d of m.deps) {
        stmts.push(
          this.db
            .prepare("INSERT OR REPLACE INTO manifest_deps (repo, path, dep, range, kind) VALUES (?, ?, ?, ?, ?)")
            .bind(r, m.path, d.dep, d.range, d.kind),
        );
      }
    }
    await this.db.batch(stmts);
  }

  async allManifests(): Promise<{ manifests: Manifest[]; deps: ManifestDep[] }> {
    const m = await this.db.prepare("SELECT * FROM manifests ORDER BY repo, path").all<Manifest>();
    const d = await this.db.prepare("SELECT * FROM manifest_deps ORDER BY repo, path, dep, kind").all<ManifestDep>();
    return { manifests: m.results, deps: d.results };
  }

  async manifestsRefreshedAt(repo: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT max(refreshed_at) AS at FROM manifests WHERE repo = ?")
      .bind(repo.toLowerCase())
      .first<{ at: string | null }>();
    return row?.at ?? null;
  }

  async setNpmLatest(name: string, latest: string | null) {
    await this.db
      .prepare(
        "INSERT INTO npm_packages (name, latest, checked_at) VALUES (?, ?, datetime('now')) " +
          "ON CONFLICT(name) DO UPDATE SET latest = excluded.latest, checked_at = excluded.checked_at",
      )
      .bind(name, latest)
      .run();
  }

  async npmLatest(): Promise<Record<string, string | null>> {
    const r = await this.db.prepare("SELECT name, latest FROM npm_packages").all<{ name: string; latest: string | null }>();
    return Object.fromEntries(r.results.map((x) => [x.name, x.latest]));
  }

  /** Records an upgrade; null when (repo, tag) is already recorded. */
  async createUpgrade(u: {
    repo: string;
    tag: string;
    packages: { name: string; version: string }[];
    dependants: string[];
  }): Promise<number | null> {
    const repo = u.repo.toLowerCase();
    const tag = u.tag;
    if (await this.db.prepare("SELECT id FROM upgrades WHERE repo = ? AND tag = ?").bind(repo, tag).first()) return null;
    const results = await this.db.batch([
      this.db.prepare("INSERT OR IGNORE INTO upgrades (repo, tag, packages) VALUES (?, ?, ?)").bind(repo, tag, JSON.stringify(u.packages)),
      ...u.dependants.map((d) =>
        this.db
          .prepare("INSERT OR IGNORE INTO upgrade_dependants (upgrade_id, repo) SELECT id, ? FROM upgrades WHERE repo = ? AND tag = ?")
          .bind(d.toLowerCase(), repo, tag),
      ),
    ]);
    if (!(results[0].meta?.changes ?? 0)) return null;
    const row = await this.db.prepare("SELECT id FROM upgrades WHERE repo = ? AND tag = ?").bind(repo, tag).first<{ id: number }>();
    return row!.id;
  }

  async openUpgrades(): Promise<Upgrade[]> {
    return this.upgradesWhere("done_at IS NULL", []);
  }

  /** Upgrades that are open, or finished within the last `days` days. */
  async linkableUpgrades(days: number): Promise<Upgrade[]> {
    return this.upgradesWhere("(done_at IS NULL OR done_at >= datetime('now', ?))", [`-${days} days`]);
  }

  private async upgradesWhere(where: string, args: unknown[]): Promise<Upgrade[]> {
    const ups = await this.db.prepare(`SELECT * FROM upgrades WHERE ${where} ORDER BY id`).bind(...args).all<any>();
    const ids = `SELECT id FROM upgrades WHERE ${where}`;
    const deps = await this.db
      .prepare(`SELECT upgrade_id, repo FROM upgrade_dependants WHERE upgrade_id IN (${ids}) ORDER BY repo`)
      .bind(...args)
      .all<{ upgrade_id: number; repo: string }>();
    const prs = await this.db
      .prepare(`SELECT upgrade_id, target, state, opened_at FROM upgrade_prs WHERE upgrade_id IN (${ids}) ORDER BY opened_at, target`)
      .bind(...args)
      .all<{ upgrade_id: number; target: string; state: string; opened_at: string }>();
    return ups.results.map((u) => ({
      ...u,
      packages: JSON.parse(u.packages),
      dependants: deps.results.filter((d) => d.upgrade_id === u.id).map((d) => d.repo),
      prs: prs.results
        .filter((p) => p.upgrade_id === u.id)
        .map((p) => ({ target: p.target, state: p.state, opened_at: p.opened_at })),
    }));
  }

  async setUpgradeNpm(id: number, state: "pending" | "published" | "failed") {
    await this.db.prepare("UPDATE upgrades SET npm_state = ? WHERE id = ?").bind(state, id).run();
  }

  async finishUpgrade(id: number) {
    await this.db.prepare("UPDATE upgrades SET done_at = datetime('now') WHERE id = ?").bind(id).run();
  }

  async linkUpgradePr(upgradeId: number, target: string) {
    await this.db
      .prepare("INSERT OR IGNORE INTO upgrade_prs (upgrade_id, target) VALUES (?, ?)")
      .bind(upgradeId, target.toLowerCase())
      .run();
  }

  /** Whether a PR is linked to any upgrade. */
  async isUpgradePr(target: string): Promise<boolean> {
    return !!(await this.db.prepare("SELECT 1 FROM upgrade_prs WHERE target = ? LIMIT 1").bind(target.toLowerCase()).first());
  }

  /** Sets the state of a PR in every upgrade it is linked to. */
  async setUpgradePrState(target: string, state: string) {
    await this.db.prepare("UPDATE upgrade_prs SET state = ? WHERE target = ?").bind(state, target.toLowerCase()).run();
  }

  /** Marks a linked PR failing, only while its state is open or failing. */
  async setUpgradePrFailing(target: string) {
    await this.db.prepare("UPDATE upgrade_prs SET state = 'failing' WHERE target = ? AND state IN ('open', 'failing')").bind(target.toLowerCase()).run();
  }

  /** A failing PR whose checks now pass goes back to open. */
  async setUpgradePrOpen(target: string) {
    await this.db.prepare("UPDATE upgrade_prs SET state = 'open' WHERE target = ? AND state = 'failing'").bind(target.toLowerCase()).run();
  }

  upgradeIssue(key: string) {
    return this.db.prepare("SELECT * FROM upgrade_issues WHERE key = ?").bind(key).first<{ key: string; repo: string; number: number; url: string; created_at: string }>();
  }

  async recordUpgradeIssue(key: string, repo: string, number: number, url: string) {
    await this.db
      .prepare("INSERT OR REPLACE INTO upgrade_issues (key, repo, number, url) VALUES (?, ?, ?, ?)")
      .bind(key, repo.toLowerCase(), number, url)
      .run();
  }

  /** Whether a ci_fix task for this PR is open or running. */
  async ciFixActive(target: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS x FROM tasks WHERE kind = 'ci_fix' AND lower(review_target) = ? AND status IN ('open', 'running') LIMIT 1")
      .bind(target.toLowerCase())
      .first();
    return !!row;
  }

  /** Whether a review check for this PR is open or running. */
  async reviewCheckActive(target: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS x FROM tasks WHERE kind = 'review_check' AND lower(review_target) = ? AND status IN ('open', 'running') LIMIT 1")
      .bind(target.toLowerCase())
      .first();
    return !!row;
  }

  async dueWakes(limit: number): Promise<Wake[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM github_wakes WHERE status = 'pending' AND due_at <= datetime('now') ORDER BY due_at ASC, id ASC LIMIT ?")
      .bind(limit)
      .all<Wake>();
    return results;
  }

  /**
   * Claims a pending wake and one of its trigger's daily slots (UTC) in one statement,
   * so overlapping cron runs can't both start it or both pass the cap. A claimed wake
   * is 'starting' until it starts, is dropped, or is handed back to wait.
   */
  async claimWake(id: number, trigger: WakeTrigger, dailyCap: number): Promise<"claimed" | "cap" | "gone"> {
    const r = await this.db
      .prepare(
        "UPDATE github_wakes SET status = 'starting', started_at = datetime('now') WHERE id = ? AND status = 'pending' " +
          "AND (SELECT COUNT(*) FROM github_wakes WHERE trigger = ? AND status IN ('starting', 'started') AND started_at >= date('now')) < ?",
      )
      .bind(id, trigger, dailyCap)
      .run();
    if ((r.meta?.changes ?? 0) > 0) return "claimed";
    const row = await this.db.prepare("SELECT status FROM github_wakes WHERE id = ?").bind(id).first<{ status: string }>();
    return row?.status === "pending" ? "cap" : "gone";
  }

  /** Hands a claimed wake back to wait `minutes`, e.g. while CI is still running; it no longer holds a daily slot. */
  async delayWake(id: number, minutes: number, reason: string) {
    await this.db
      .prepare("UPDATE github_wakes SET status = 'pending', started_at = NULL, due_at = datetime('now', ?), reason = ? WHERE id = ? AND status IN ('pending', 'starting')")
      .bind(`+${minutes} minutes`, reason, id)
      .run();
  }

  /** The wake a session was started for, or null when a wake didn't start it. */
  async wakeOfSession(sessionId: string): Promise<Pick<Wake, "trigger" | "target" | "sha"> | null> {
    return this.db
      .prepare("SELECT trigger, target, sha FROM github_wakes WHERE session_id = ? AND status = 'started' LIMIT 1")
      .bind(sessionId)
      .first<Pick<Wake, "trigger" | "target" | "sha">>();
  }

  /** How many GitHub writes a session has made that the gateway recorded with this reason. */
  async writesWithReason(sessionId: string, reason: string): Promise<number> {
    const r = await this.db
      .prepare("SELECT COUNT(*) AS n FROM audit WHERE session_id = ? AND event_type = 'github.write' AND json_extract(detail, '$.reason') = ?")
      .bind(sessionId, reason)
      .first<{ n: number }>();
    return r?.n ?? 0;
  }

  async startWake(id: number, sessionId: string) {
    await this.db.prepare("UPDATE github_wakes SET status = 'started', session_id = ? WHERE id = ?").bind(sessionId, id).run();
  }

  /** Drops a wake that hasn't started; a claimed one gives its daily slot back. */
  async dropWake(id: number, reason: string) {
    await this.db
      .prepare("UPDATE github_wakes SET status = 'dropped', started_at = NULL, reason = ? WHERE id = ? AND status IN ('pending', 'starting')")
      .bind(reason, id)
      .run();
  }

  /** Drops claims a cron run never finished (the Worker stopped mid-start). Returns how many. */
  async dropStuckWakes(minutes: number): Promise<number> {
    const r = await this.db
      .prepare("UPDATE github_wakes SET status = 'dropped', started_at = NULL, reason = 'claimed but never started' WHERE status = 'starting' AND started_at < datetime('now', ?)")
      .bind(`-${minutes} minutes`)
      .run();
    return r.meta?.changes ?? 0;
  }

  /** Drops every pending wake for a PR or issue, e.g. once it closes. */
  async dropWakesFor(target: string, reason: string): Promise<number> {
    const r = await this.db.prepare("UPDATE github_wakes SET status = 'dropped', reason = ? WHERE target = ? AND status = 'pending'").bind(reason, target.toLowerCase()).run();
    return r.meta?.changes ?? 0;
  }

  /** Puts a pending wake off until midnight UTC, when the daily cap resets. */
  async deferWake(id: number, reason: string) {
    await this.db.prepare("UPDATE github_wakes SET due_at = datetime(date('now', '+1 day')), reason = ? WHERE id = ? AND status = 'pending'").bind(reason, id).run();
  }

  /** "owner/repo#12@sha" for each review wake started at that head since `since`. */
  async reviewWokenHeads(repo: string, since: string): Promise<Set<string>> {
    const { results } = await this.db
      .prepare("SELECT target, sha FROM github_wakes WHERE trigger = 'review' AND target LIKE ? AND status = 'started' AND started_at >= ?")
      .bind(`${repo.toLowerCase()}#%`, since)
      .all<{ target: string; sha: string }>();
    return new Set(results.map((r) => `${r.target}@${r.sha}`));
  }

  /**
   * Open PRs and issues the network tracks, for the daily check: targets of open GitHub
   * decisions, PRs whose latest review has no outcome, and pending wakes. Those checked
   * least recently come first, never-checked ones first of all, so a long list rotates.
   */
  async trackedTargets(limit: number): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        "SELECT t.target, MIN(t.at) AS at, c.checked_at FROM (" +
          "SELECT lower(target) AS target, created_at AS at FROM decisions WHERE status = 'open' AND kind LIKE 'github.%' AND target LIKE '%#%' " +
          "UNION ALL SELECT r.target, r.created_at AS at FROM reviews r WHERE r.outcome IS NULL AND r.seq = (SELECT MAX(seq) FROM reviews x WHERE x.target = r.target) " +
          "UNION ALL SELECT target, created_at AS at FROM github_wakes WHERE status = 'pending'" +
          ") t LEFT JOIN github_checks c ON c.target = t.target GROUP BY t.target ORDER BY c.checked_at IS NOT NULL, c.checked_at ASC, at ASC LIMIT ?",
      )
      .bind(limit)
      .all<{ target: string }>();
    return results.map((r) => r.target);
  }

  async markChecked(target: string) {
    await this.db
      .prepare("INSERT INTO github_checks (target, checked_at) VALUES (?, datetime('now')) ON CONFLICT (target) DO UPDATE SET checked_at = excluded.checked_at")
      .bind(target.toLowerCase())
      .run();
  }

  /**
   * How many event ids starting with `prefix` were claimed, e.g. one day's daily-check targets.
   * A key range, not LIKE, so it reads only those claims from the primary key's index.
   */
  async countClaims(prefix: string): Promise<number> {
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM processed_events WHERE event_id >= ? AND event_id < ?")
      .bind(prefix, upper)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  // ---- gateway state (decision 83) ----------------------------------------

  async getState<T>(key: string): Promise<{ value: T; updated_at: string } | null> {
    const row = await this.db.prepare("SELECT value, updated_at FROM gateway_state WHERE key = ?").bind(key).first<{ value: string; updated_at: string }>();
    return row ? { value: JSON.parse(row.value) as T, updated_at: row.updated_at } : null;
  }

  /** Sets a key only if it isn't set. Returns true if this call set it. */
  async setStateOnce(key: string, value: unknown): Promise<boolean> {
    const r = await this.db.prepare("INSERT OR IGNORE INTO gateway_state (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value)).run();
    return (r.meta?.changes ?? 0) > 0;
  }

  async setState(key: string, value: unknown) {
    await this.db
      .prepare("INSERT OR REPLACE INTO gateway_state (key, value, updated_at) VALUES (?, ?, datetime('now'))")
      .bind(key, JSON.stringify(value))
      .run();
  }

  async deleteState(key: string) {
    await this.db.prepare("DELETE FROM gateway_state WHERE key = ?").bind(key).run();
  }

  /** Keys starting with `prefix` (a range on the primary key, not LIKE), oldest first. */
  async statesWithPrefix<T>(prefix: string, limit = 50): Promise<{ key: string; value: T; updated_at: string }[]> {
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const { results } = await this.db
      .prepare("SELECT key, value, updated_at FROM gateway_state WHERE key >= ? AND key < ? ORDER BY key LIMIT ?")
      .bind(prefix, end, limit)
      .all<{ key: string; value: string; updated_at: string }>();
    return results.map((r) => ({ ...r, value: JSON.parse(r.value) as T }));
  }

  // ---- events: idempotency ------------------------------------------------

  /** Returns true the first time an event id is claimed. */
  async claimEvent(eventId: string): Promise<boolean> {
    const r = await this.db.prepare("INSERT OR IGNORE INTO processed_events (event_id) VALUES (?)").bind(eventId).run();
    return (r.meta?.changes ?? 0) > 0;
  }

  async releaseEvent(eventId: string) {
    await this.db.prepare("DELETE FROM processed_events WHERE event_id = ?").bind(eventId).run();
  }

  // ---- decisions ----------------------------------------------------------

  async createDecision(d: {
    agent: string;
    kind: string;
    target: string;
    summary: string;
    rationale: string;
    risk: string;
    payload?: unknown;
    session_id?: string;
    tool_use_id?: string;
    maintainersOnly?: boolean;
  }): Promise<Decision> {
    const seq = await this.next("decision");
    const id = `D-${seq}`;
    await this.db
      .prepare(
        "INSERT INTO decisions (id, seq, agent, kind, target, summary, rationale, risk, payload, session_id, tool_use_id, maintainers_only) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        seq,
        d.agent,
        d.kind,
        d.target,
        d.summary,
        d.rationale,
        d.risk,
        JSON.stringify(d.payload ?? {}),
        d.session_id ?? null,
        d.tool_use_id ?? null,
        d.maintainersOnly ? 1 : 0,
      )
      .run();
    return (await this.getDecision(id))!;
  }

  /** Open maintainer-only decisions older than this many days that the owner hasn't been told about (decision 102). */
  async openMaintainerOnly(olderThanDays: number): Promise<Decision[]> {
    const r = await this.db
      .prepare(
        "SELECT * FROM decisions WHERE status = 'open' AND maintainers_only = 1 AND owner_notified_at IS NULL " +
          "AND created_at < datetime('now', ?) ORDER BY seq",
      )
      .bind(`-${olderThanDays} days`)
      .all<Decision>();
    return r.results;
  }

  async setOwnerNotified(id: string) {
    await this.db.prepare("UPDATE decisions SET owner_notified_at = datetime('now') WHERE id = ?").bind(id.toUpperCase()).run();
  }

  getDecision(id: string) {
    return this.db.prepare("SELECT * FROM decisions WHERE id = ?").bind(id.toUpperCase()).first<Decision>();
  }

  async listDecisions(filter: { status?: "open" | "decided" | "all"; agent?: string } = {}): Promise<Decision[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.status === "open") where.push("status = 'open'");
    if (filter.status === "decided") where.push("status != 'open'");
    if (filter.agent) {
      where.push("agent = ?");
      args.push(filter.agent);
    }
    // The newest 200, oldest first: past 200 rows, a plain ASC LIMIT would show only the oldest.
    const sql =
      "SELECT * FROM (SELECT * FROM decisions" + (where.length ? ` WHERE ${where.join(" AND ")}` : "") + " ORDER BY seq DESC LIMIT 200) ORDER BY seq ASC";
    return (await this.db.prepare(sql).bind(...args).all<Decision>()).results;
  }

  /** Decided decisions (approved, executed, failed or rejected) for one agent, or all when null, leaving out some kinds. */
  async countDecided(agent: string | null, excludeKinds: string[] = []): Promise<number> {
    const where = ["status IN ('approved', 'executed', 'failed', 'rejected')"];
    const args: unknown[] = [];
    if (agent) {
      where.push("agent = ?");
      args.push(agent);
    }
    if (excludeKinds.length) {
      where.push(`kind NOT IN (${excludeKinds.map(() => "?").join(",")})`);
      args.push(...excludeKinds);
    }
    const row = await this.db.prepare(`SELECT COUNT(*) AS n FROM decisions WHERE ${where.join(" AND ")}`).bind(...args).first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** The newest decision of `kind` for `target` requested since `since`, whatever its status. */
  latestDecisionFor(kind: string, target: string, since: string) {
    return this.db
      .prepare("SELECT * FROM decisions WHERE kind = ? AND target = ? AND created_at >= ? ORDER BY seq DESC LIMIT 1")
      .bind(kind, target, since)
      .first<Decision>();
  }

  /** Moves an open decision to approved/rejected. Returns false if it was not open. */
  async decide(id: string, status: "approved" | "rejected", note: string | undefined, who: DecidedBy): Promise<boolean> {
    const r = await this.db
      .prepare("UPDATE decisions SET status = ?, note = ?, decided_at = datetime('now'), decided_by = ?, decided_via = ? WHERE id = ? AND status = 'open'")
      .bind(status, note ?? null, who.by, who.via, id.toUpperCase())
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** The latest decision from the same agent, for the same target, queued after this one. */
  async laterDecision(d: Pick<Decision, "agent" | "target" | "seq">): Promise<Decision | null> {
    return this.db
      .prepare("SELECT * FROM decisions WHERE agent = ? AND target = ? AND seq > ? ORDER BY seq DESC LIMIT 1")
      .bind(d.agent, d.target, d.seq)
      .first<Decision>();
  }

  /** Open decisions on a PR or issue. Approved GitHub decisions run at once, so only open ones can lapse. */
  async openDecisionsOn(target: string): Promise<Decision[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM decisions WHERE lower(target) = ? AND status = 'open' ORDER BY seq ASC")
      .bind(target.toLowerCase())
      .all<Decision>();
    return results;
  }

  /** Every decision of one kind on a PR or issue, newest first. */
  async decisionsOn(target: string, kind: string): Promise<Decision[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM decisions WHERE lower(target) = ? AND kind = ? ORDER BY seq DESC LIMIT 50")
      .bind(target.toLowerCase(), kind)
      .all<Decision>();
    return results;
  }

  /** An agent's decisions of one kind that ran in the last day, newest first (decision 103's daily limit). */
  async executedToday(agent: string, kind: string): Promise<Decision[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM decisions WHERE agent = ? AND kind = ? AND status = 'executed' AND created_at >= datetime('now', '-1 day') ORDER BY seq DESC LIMIT 50")
      .bind(agent, kind)
      .all<Decision>();
    return results;
  }

  /** Closes a decision GitHub has moved past (decision 62). Returns false if it was no longer open. */
  /** Closes an open decision nobody decided; `who` names the GitHub user whose merge or close ended it (decision 100). */
  async lapse(id: string, note: string, who: DecidedBy = { by: null, via: "lapsed" }): Promise<boolean> {
    const r = await this.db
      .prepare("UPDATE decisions SET status = 'lapsed', note = ?, decided_at = datetime('now'), decided_by = ?, decided_via = ? WHERE id = ? AND status = 'open'")
      .bind(note, who.by, who.via, id.toUpperCase())
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  async setChecksNow(id: string, checks: string) {
    await this.db.prepare("UPDATE decisions SET checks_now = ?, checks_at = datetime('now') WHERE id = ?").bind(checks, id.toUpperCase()).run();
  }

  async setNote(id: string, note: string) {
    await this.db.prepare("UPDATE decisions SET note = ? WHERE id = ?").bind(note, id.toUpperCase()).run();
  }

  async markExecuted(id: string, ok: boolean, result: string) {
    await this.db
      .prepare("UPDATE decisions SET status = ?, result = ?, executed_at = datetime('now') WHERE id = ?")
      .bind(ok ? "executed" : "failed", result, id.toUpperCase())
      .run();
  }

  async setDiscordMessage(id: string, channelId: string, messageId: string) {
    await this.db
      .prepare("UPDATE decisions SET discord_channel_id = ?, discord_message_id = ? WHERE id = ?")
      .bind(channelId, messageId, id)
      .run();
  }

  async setDecisionMessage(id: string, messageId: number) {
    await this.db.prepare("UPDATE decisions SET tg_message_id = ? WHERE id = ?").bind(messageId, id).run();
  }

  // ---- tasks --------------------------------------------------------------

  async createTask(t: {
    agent: string;
    title: string;
    brief: string;
    priority?: string;
    due?: string;
    review?: { target: string; sha: string };
    follows_up?: string;
    /** A ci_fix task names its PR and head in `subject` (decision 63). */
    kind?: "change" | "ci_fix";
    subject?: { target: string; sha: string };
  }): Promise<Task> {
    const seq = await this.next("task");
    const id = `T-${seq}`;
    const about = t.review ?? t.subject;
    await this.db
      .prepare("INSERT INTO tasks (id, seq, agent, title, brief, priority, due, kind, review_target, review_sha, follows_up) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, seq, t.agent, t.title, t.brief, t.priority ?? "normal", t.due ?? null, t.review ? "review_check" : (t.kind ?? "task"), about?.target ?? null, about?.sha ?? null, t.follows_up ?? null)
      .run();
    return (await this.db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<Task>())!;
  }

  // ---- changes ------------------------------------------------------------

  async createChange(c: { agent: string; decision_id: string; change_type: string; measure: string; tool?: string; kinds: string[] }): Promise<Change> {
    const seq = await this.next("change");
    const id = `C-${seq}`;
    await this.db
      .prepare("INSERT INTO changes (id, seq, agent, decision_id, change_type, measure, tool, kinds) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, seq, c.agent, c.decision_id, c.change_type, c.measure, c.tool ?? null, JSON.stringify(c.kinds))
      .run();
    return (await this.getChange(id))!;
  }

  async getChange(id: string): Promise<Change | null> {
    return this.db.prepare("SELECT * FROM changes WHERE id = ?").bind(id).first<Change>();
  }

  async changeForTask(taskId: string): Promise<Change | null> {
    return this.db.prepare("SELECT * FROM changes WHERE task_id = ?").bind(taskId).first<Change>();
  }

  /** The change approved by a spec.change decision, if it was recorded. */
  async changeForDecision(decisionId: string): Promise<Change | null> {
    return this.db.prepare("SELECT * FROM changes WHERE decision_id = ? ORDER BY seq DESC LIMIT 1").bind(decisionId).first<Change>();
  }

  /** Records one submit_change against its change (C-10); a task submits at most once. */
  async recordSubmission(s: { change_id: string; task_id: string; mode: ChangeSubmission["mode"]; pr_url: string | null; at: string }): Promise<void> {
    await this.db
      .prepare("INSERT INTO change_submissions (change_id, task_id, mode, pr_url, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(s.change_id, s.task_id, s.mode, s.pr_url, s.at)
      .run();
  }

  /** The task's submission, if it made one. */
  async taskSubmission(taskId: string): Promise<ChangeSubmission | null> {
    return this.db.prepare("SELECT * FROM change_submissions WHERE task_id = ?").bind(taskId).first<ChangeSubmission>();
  }

  /** Every submission for a change, oldest first. */
  async changeSubmissions(changeId: string): Promise<ChangeSubmission[]> {
    return (await this.db.prepare("SELECT * FROM change_submissions WHERE change_id = ? ORDER BY created_at, rowid").bind(changeId).all<ChangeSubmission>()).results;
  }

  async updateChange(id: string, fields: Partial<Omit<Change, "id" | "seq">>): Promise<void> {
    const entries = Object.entries(fields).filter(([k, v]) => v !== undefined && k !== "updated_at");
    const sets = [...entries.map(([k]) => `${k} = ?`), "updated_at = datetime('now')"];
    await this.db
      .prepare(`UPDATE changes SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...entries.map(([, v]) => v), id)
      .run();
  }

  /** When the network was last deployed (the deploy workflow records each one), or null. */
  async lastDeployAt(): Promise<string | null> {
    const r = await this.db.prepare("SELECT ts FROM deploys ORDER BY ts DESC, rowid DESC LIMIT 1").first<{ ts: string }>();
    return r?.ts ?? null;
  }

  async changesIn(states: Change["state"][]): Promise<Change[]> {
    if (!states.length) return [];
    const res = await this.db
      .prepare(`SELECT * FROM changes WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY seq`)
      .bind(...states)
      .all<Change>();
    return res.results;
  }

  /**
   * Ids of other changes that went live in [from, to] and share `agent`'s figures: its own
   * and the network's, or every agent's when `agent` is the network.
   */
  async changesLiveBetween(agent: string, exceptId: string, from: string, to: string): Promise<string[]> {
    const res = await this.db
      .prepare("SELECT id FROM changes WHERE (? = 'network' OR agent IN (?, 'network')) AND id != ? AND live_at >= ? AND live_at <= ? ORDER BY seq")
      .bind(agent, agent, exceptId, from, to)
      .all<{ id: string }>();
    return res.results.map((r) => r.id);
  }

  /** Changes still open, plus those measured or closed since `since`; one agent's, or all. */
  async recentChanges(since: string, agent?: string): Promise<Change[]> {
    const res = await this.db
      .prepare(
        "SELECT * FROM changes WHERE (state NOT IN ('measured', 'closed') OR COALESCE(measured_at, updated_at) >= ?)" +
          (agent ? " AND agent = ?" : "") + " ORDER BY seq",
      )
      .bind(...(agent ? [since, agent] : [since]))
      .all<Change>();
    return res.results;
  }

  /** Changes measured in [since, until). */
  async changesMeasured(since: string, until: string): Promise<Change[]> {
    const res = await this.db
      .prepare("SELECT * FROM changes WHERE measured_at >= ? AND measured_at < ? ORDER BY seq")
      .bind(since, until)
      .all<Change>();
    return res.results;
  }

  /**
   * One side of a change's measure over [since, until): the figure, and how many cases it
   * rests on. `agent: "network"` counts every agent. Decisions count by when they were decided.
   */
  async measureWindow(
    m: { agent: string; measure: string; tool?: string; kinds: string[] },
    since: string,
    until: string,
  ): Promise<{ value: number | null; cases: number }> {
    const agent = m.agent === "network" ? null : m.agent;
    const ratio = (n: number, cases: number) => ({ value: cases ? n / cases : null, cases });

    if (m.measure === "tool_refusals") {
      const row = await this.db
        .prepare(
          "SELECT SUM(event_type = 'agent.custom_tool_use') AS calls, SUM(event_type IN ('gateway.tool_refused', 'gateway.tool_denied')) AS refused " +
            "FROM audit WHERE tool = ? AND ts >= ? AND ts < ?" + (agent ? " AND agent = ?" : ""),
        )
        .bind(m.tool ?? "", since, until, ...(agent ? [agent] : []))
        .first<{ calls: number | null; refused: number | null }>();
      return ratio(row?.refused ?? 0, row?.calls ?? 0);
    }

    const where = ["status IN ('approved', 'executed', 'failed', 'rejected')", "decided_at >= ?", "decided_at < ?"];
    const args: unknown[] = [since, until];
    if (agent) {
      where.push("agent = ?");
      args.push(agent);
    }
    if (m.measure === "repeat_rejections") {
      if (!m.kinds.length) return { value: null, cases: 0 };
      where.push(`kind IN (${m.kinds.map(() => "?").join(",")})`);
      args.push(...m.kinds);
    } else {
      where.push(`kind NOT IN (${NOT_JUDGEMENT.map(() => "?").join(",")})`);
      args.push(...NOT_JUDGEMENT);
    }
    const d = await this.db
      .prepare(
        "SELECT COUNT(*) AS decided, SUM(status IN ('approved', 'executed', 'failed')) AS approved, SUM(status = 'rejected') AS rejected " +
          `FROM decisions WHERE ${where.join(" AND ")}`,
      )
      .bind(...args)
      .first<{ decided: number; approved: number | null; rejected: number | null }>();
    const decided = d?.decided ?? 0;
    const approved = d?.approved ?? 0;
    if (m.measure === "approval_rate") return ratio(approved, decided);
    if (m.measure === "repeat_rejections") return ratio(d?.rejected ?? 0, decided);

    // cost_per_approval: list cost of the sessions started in the window per approved decision.
    const cost = await this.db
      .prepare("SELECT SUM(cost_cents) AS cents FROM sessions WHERE created_at >= ? AND created_at < ?" + (agent ? " AND agent = ?" : ""))
      .bind(since, until, ...(agent ? [agent] : []))
      .first<{ cents: number | null }>();
    return ratio(cost?.cents ?? 0, approved);
  }

  /** The task a session was started for, if any. */
  async sessionTask(sessionId: string): Promise<Task | null> {
    return this.db
      .prepare("SELECT t.* FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?")
      .bind(sessionId)
      .first<Task>();
  }

  async setTask(id: string, status: string, sessionId?: string) {
    await this.db
      .prepare("UPDATE tasks SET status = ?, session_id = COALESCE(?, session_id), updated_at = datetime('now') WHERE id = ?")
      .bind(status, sessionId ?? null, id)
      .run();
  }

  /**
   * Blocks open and running tasks whose session is over (terminated, out of retries or
   * stale), or that never got a session in `days` days, with the reason. Returns their ids.
   */
  async blockAbandonedTasks(days: number, why: { ended: string; idle: string; unstarted: string }): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        "SELECT t.id, s.status AS session_status FROM tasks t LEFT JOIN sessions s ON s.id = t.session_id " +
          "WHERE t.status IN ('open', 'running') AND (s.status IN ('terminated', 'done', 'stale', 'idle:retries_exhausted') " +
          "OR (t.session_id IS NULL AND t.created_at < datetime('now', ?))) ORDER BY t.seq",
      )
      .bind(`-${days} days`)
      .all<{ id: string; session_status: string | null }>();
    for (const r of results) {
      const reason = r.session_status === "stale" ? why.idle : r.session_status ? why.ended : why.unstarted;
      await this.db
        .prepare("UPDATE tasks SET status = 'blocked', blocked_reason = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(reason, r.id)
        .run();
    }
    return results.map((r) => r.id);
  }

  async setBlockedReason(id: string, reason: string) {
    await this.db.prepare("UPDATE tasks SET blocked_reason = ? WHERE id = ?").bind(reason, id).run();
  }

  getTask(id: string) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id.toUpperCase()).first<Task>();
  }

  /** Tasks not finished: open, running, or blocked until someone follows them up. */
  async openTasks(agent?: string): Promise<Task[]> {
    const sql = "SELECT * FROM tasks WHERE status IN ('open', 'running', 'blocked')" + (agent ? " AND agent = ?" : "") + " ORDER BY seq";
    const stmt = agent ? this.db.prepare(sql).bind(agent) : this.db.prepare(sql);
    return (await stmt.all<Task>()).results;
  }

  /** An unfinished task already assigned to follow up this task or decision id. */
  openFollowUpOf(subject: string) {
    return this.db
      .prepare("SELECT * FROM tasks WHERE follows_up = ? AND status IN ('open', 'running', 'blocked') ORDER BY seq LIMIT 1")
      .bind(subject.toUpperCase())
      .first<Task>();
  }

  // ---- follow-up wakes (decision 50) --------------------------------------

  /**
   * Claims the one wake allowed for a task or decision id, if today's wakes (UTC) are
   * under the cap. One statement, so two passes can't both claim it or pass the cap.
   */
  async claimFollowUp(subject: string, agent: string, dailyCap: number): Promise<"claimed" | "duplicate" | "cap"> {
    const r = await this.db
      .prepare(
        "INSERT INTO follow_ups (subject, agent) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM follow_ups WHERE subject = ?) " +
          "AND (SELECT COUNT(*) FROM follow_ups WHERE status != 'failed' AND created_at >= date('now')) < ?",
      )
      .bind(subject, agent, subject, dailyCap)
      .run();
    if ((r.meta?.changes ?? 0) > 0) return "claimed";
    const seen = await this.db.prepare("SELECT 1 AS x FROM follow_ups WHERE subject = ?").bind(subject).first();
    return seen ? "duplicate" : "cap";
  }

  async setFollowUp(subject: string, status: "started" | "failed", sessionId?: string) {
    await this.db
      .prepare("UPDATE follow_ups SET status = ?, session_id = COALESCE(?, session_id) WHERE subject = ?")
      .bind(status, sessionId ?? null, subject)
      .run();
  }

  // ---- reviews and findings (decisions 35 and 36) -------------------------

  async createReview(r: {
    target: string;
    sha: string;
    risk: string;
    verdict: string;
    decision_id: string;
    url: string | null;
    findings: { path: string | null; line: number | null; severity: string; area: string; summary: string }[];
  }): Promise<Review> {
    const seq = await this.next("review");
    const id = `R-${seq}`;
    const target = r.target.toLowerCase();
    await this.db
      .prepare("INSERT INTO reviews (id, seq, target, sha, risk, verdict, decision_id, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, seq, target, r.sha, r.risk, r.verdict, r.decision_id, r.url)
      .run();
    for (const f of r.findings) {
      const fseq = await this.next("finding");
      await this.db
        .prepare("INSERT INTO review_findings (id, seq, review_id, target, path, line, severity, area, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`F-${fseq}`, fseq, id, target, f.path, f.line, f.severity, f.area, f.summary)
        .run();
    }
    return (await this.db.prepare("SELECT * FROM reviews WHERE id = ?").bind(id).first<Review>())!;
  }

  /** The newest review of a PR, at one head commit if sha is given. */
  latestReview(target: string, sha?: string) {
    const sql = "SELECT * FROM reviews WHERE target = ?" + (sha ? " AND sha = ?" : "") + " ORDER BY seq DESC LIMIT 1";
    const args = sha ? [target.toLowerCase(), sha] : [target.toLowerCase()];
    return this.db.prepare(sql).bind(...args).first<Review>();
  }

  /** Whether a review was posted on the PR at a head, given in full or as a prefix (a review check's sha7). */
  async reviewedAt(target: string, shaPrefix: string): Promise<boolean> {
    const r = await this.db
      .prepare("SELECT 1 AS x FROM reviews WHERE target = ? AND substr(sha, 1, ?) = ? LIMIT 1")
      .bind(target.toLowerCase(), shaPrefix.length, shaPrefix)
      .first();
    return !!r;
  }

  /** "owner/repo#12@sha" for every review in a repo. */
  async reviewedHeads(repo: string): Promise<Set<string>> {
    const { results } = await this.db
      .prepare("SELECT target, sha FROM reviews WHERE target LIKE ?")
      .bind(`${repo.toLowerCase()}#%`)
      .all<{ target: string; sha: string }>();
    return new Set(results.map((r) => `${r.target}@${r.sha}`));
  }

  async linkMerge(reviewId: string, decisionId: string) {
    await this.db.prepare("UPDATE reviews SET merge_decision_id = ? WHERE id = ?").bind(decisionId, reviewId).run();
  }

  /** Records what happened to the newest review of a PR. Returns false if it was never reviewed. */
  async setReviewOutcome(target: string, outcome: string, note?: string): Promise<boolean> {
    const r = await this.latestReview(target);
    if (!r) return false;
    await this.db
      .prepare("UPDATE reviews SET outcome = ?, outcome_note = ?, outcome_at = datetime('now') WHERE id = ?")
      .bind(outcome, note ?? null, r.id)
      .run();
    return true;
  }

  /** One review's findings, in the order they were posted. */
  async reviewFindings(reviewId: string): Promise<Finding[]> {
    const { results } = await this.db.prepare("SELECT * FROM review_findings WHERE review_id = ? ORDER BY seq ASC").bind(reviewId).all<Finding>();
    return results;
  }

  async listFindings(f: { open?: boolean; repo?: string; days?: number } = {}): Promise<Finding[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.open) where.push("outcome IS NULL");
    if (f.repo) {
      where.push("target LIKE ?");
      args.push(`${f.repo.toLowerCase()}#%`);
    }
    if (f.days) {
      where.push("created_at >= datetime('now', ?)");
      args.push(`-${f.days} days`);
    }
    // The newest 200, oldest first (see listDecisions).
    const sql = "SELECT * FROM (SELECT * FROM review_findings" + (where.length ? ` WHERE ${where.join(" AND ")}` : "") + " ORDER BY seq DESC LIMIT 200) ORDER BY seq ASC";
    return (await this.db.prepare(sql).bind(...args).all<Finding>()).results;
  }

  async setFindingOutcome(id: string, outcome: string, note?: string): Promise<boolean> {
    const r = await this.db
      .prepare("UPDATE review_findings SET outcome = ?, outcome_note = ?, outcome_at = datetime('now') WHERE id = ?")
      .bind(outcome, note ?? null, id.toUpperCase())
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** How posted findings fared, and what became of reviewed PRs, over the last `days`. */
  async reviewStats(days = 90) {
    const since = `-${days} days`;
    const findings = (
      await this.db
        .prepare(
          "SELECT area, severity, COUNT(*) AS posted, SUM(outcome = 'acted') AS acted, SUM(outcome = 'dismissed') AS dismissed " +
            "FROM review_findings WHERE created_at >= datetime('now', ?) GROUP BY area, severity ORDER BY area, severity",
        )
        .bind(since)
        .all<{ area: string; severity: string; posted: number; acted: number; dismissed: number }>()
    ).results;
    const reviews = (
      await this.db
        .prepare(
          "SELECT r.risk, r.verdict, COUNT(*) AS reviews, SUM(d.status IN ('approved', 'executed')) AS merges_approved, " +
            "SUM(d.status = 'rejected') AS merges_rejected, SUM(r.outcome = 'merged') AS merged, SUM(r.outcome = 'closed') AS closed, " +
            "SUM(r.outcome IN ('reverted', 'follow_up')) AS reverted_or_fixed " +
            "FROM reviews r LEFT JOIN decisions d ON d.id = r.merge_decision_id WHERE r.created_at >= datetime('now', ?) " +
            "GROUP BY r.risk, r.verdict ORDER BY r.risk, r.verdict",
        )
        .bind(since)
        .all<Record<string, string | number>>()
    ).results;
    return { days, findings, reviews };
  }

  // ---- approving maintainers' low-risk PRs (decision 87) --------------------

  async addAutoApproveVerdict(v: { repo: string; number: number; sha: string; author: string | null; mode: string; eligible: boolean; reasons: string[]; confidence: number | null }): Promise<number> {
    const r = await this.db
      .prepare("INSERT INTO auto_approve_verdicts (repo, number, sha, author, mode, eligible, reasons, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(v.repo.toLowerCase(), v.number, v.sha, v.author, v.mode, v.eligible ? 1 : 0, JSON.stringify(v.reasons), v.confidence)
      .first<{ id: number }>();
    return r!.id;
  }

  async setVerdictApproved(id: number, decisionId: string, githubReviewId: number | null) {
    await this.db.prepare("UPDATE auto_approve_verdicts SET approved = 1, decision_id = ?, github_review_id = ? WHERE id = ?").bind(decisionId, githubReviewId, id).run();
  }

  /**
   * Takes one of today's approval slots for a verdict, in one statement, so two review
   * checks finishing together can't both pass the cap. False when the cap is reached.
   */
  async reserveApproval(id: number, cap: number): Promise<boolean> {
    const r = await this.db
      .prepare(
        "UPDATE auto_approve_verdicts SET approved = 1 WHERE id = ? AND approved = 0 " +
          "AND (SELECT COUNT(*) FROM auto_approve_verdicts WHERE approved = 1 AND created_at >= date('now')) < ?",
      )
      .bind(id, cap)
      .run();
    return (r.meta?.changes ?? 0) === 1;
  }

  /** Gives back a slot reserveApproval took, when the approval wasn't posted. */
  async releaseApproval(id: number) {
    await this.db.prepare("UPDATE auto_approve_verdicts SET approved = 0 WHERE id = ? AND decision_id IS NULL").bind(id).run();
  }

  /** Approvals the gateway posted today (UTC), across the network, for the daily cap. */
  async approvalsToday(): Promise<number> {
    const r = await this.db.prepare("SELECT COUNT(*) AS n FROM auto_approve_verdicts WHERE approved = 1 AND created_at >= date('now')").first<{ n: number }>();
    return r?.n ?? 0;
  }

  /** The gateway's approvals on a PR still standing at an older head than `head`. */
  async approvalsToWithdraw(repo: string, number: number, head: string): Promise<{ id: number; sha: string; decision_id: string | null; github_review_id: number | null }[]> {
    const { results } = await this.db
      .prepare("SELECT id, sha, decision_id, github_review_id FROM auto_approve_verdicts WHERE repo = ? AND number = ? AND approved = 1 AND dismissed_at IS NULL AND sha != ?")
      .bind(repo.toLowerCase(), number, head)
      .all<{ id: number; sha: string; decision_id: string | null; github_review_id: number | null }>();
    return results;
  }

  async markApprovalDismissed(id: number) {
    await this.db.prepare("UPDATE auto_approve_verdicts SET dismissed_at = datetime('now') WHERE id = ?").bind(id).run();
  }

  /** Whether the gateway ever approved this PR. */
  async wasAutoApproved(repo: string, number: number): Promise<boolean> {
    return !!(await this.db.prepare("SELECT 1 AS x FROM auto_approve_verdicts WHERE repo = ? AND number = ? AND approved = 1 LIMIT 1").bind(repo.toLowerCase(), number).first());
  }

  /** Whether any review of the PR was recorded as reverted or needing a follow-up fix. */
  async revertedOrFixed(target: string): Promise<boolean> {
    return !!(await this.db.prepare("SELECT 1 AS x FROM reviews WHERE target = ? AND outcome IN ('reverted', 'follow_up') LIMIT 1").bind(target.toLowerCase()).first());
  }

  /**
   * Verdicts written in a period, oldest first, each with what happened to the PR after
   * it: who requested changes on GitHub, and any reverted or follow_up outcome.
   */
  async autoApproveVerdicts(since: string, until: string) {
    const { results } = await this.db
      .prepare(
        "SELECT v.id, v.repo, v.number, v.sha, v.author, v.mode, v.eligible, v.reasons, v.confidence, v.approved, v.dismissed_at, v.created_at, " +
          "(SELECT group_concat(DISTINCT e.actor) FROM github_events e WHERE e.target = v.repo || '#' || v.number AND e.event = 'pull_request_review' " +
          "AND e.action = 'submitted' AND e.detail = 'changes_requested' AND e.received_at >= v.created_at) AS changes_requested_by, " +
          "(SELECT group_concat(DISTINCT r.outcome) FROM reviews r WHERE r.target = v.repo || '#' || v.number AND r.outcome IN ('reverted', 'follow_up') " +
          "AND r.outcome_at >= v.created_at) AS later_outcomes " +
          "FROM auto_approve_verdicts v WHERE v.created_at >= ? AND v.created_at < ? ORDER BY v.id",
      )
      .bind(since, until)
      .all<{
        id: number; repo: string; number: number; sha: string; author: string | null; mode: string; eligible: number; reasons: string; confidence: number | null;
        approved: number; dismissed_at: string | null; created_at: string; changes_requested_by: string | null; later_outcomes: string | null;
      }>();
    return results;
  }

  /**
   * Eligible verdicts written before `since` whose PR went wrong within the period: a
   * changes-requested review, or a reverted or follow_up outcome. The week's report ran
   * before these happened, so they are reported in the week they happen.
   */
  async laterFailures(since: string, until: string) {
    const { results } = await this.db
      .prepare(
        "SELECT v.repo, v.number, v.sha, v.author, v.approved, v.created_at, " +
          "(SELECT group_concat(DISTINCT e.actor) FROM github_events e WHERE e.target = v.repo || '#' || v.number AND e.event = 'pull_request_review' " +
          "AND e.action = 'submitted' AND e.detail = 'changes_requested' AND e.received_at >= v.created_at AND e.received_at >= ? AND e.received_at < ?) AS changes_requested_by, " +
          "(SELECT group_concat(DISTINCT r.outcome) FROM reviews r WHERE r.target = v.repo || '#' || v.number AND r.outcome IN ('reverted', 'follow_up') " +
          "AND r.outcome_at >= v.created_at AND r.outcome_at >= ? AND r.outcome_at < ?) AS later_outcomes " +
          "FROM auto_approve_verdicts v WHERE v.eligible = 1 AND v.created_at < ? ORDER BY v.id",
      )
      .bind(since, until, since, until, since)
      .all<{ repo: string; number: number; sha: string; author: string | null; approved: number; created_at: string; changes_requested_by: string | null; later_outcomes: string | null }>();
    return results.filter((r) => r.changes_requested_by || r.later_outcomes);
  }

  // ---- statuses, scorecards, evaluations ----------------------------------

  async addStatus(s: { agent: string; session_id: string; done: string[]; doing: string[]; blocked: string[]; notes?: string }) {
    await this.db
      .prepare("INSERT INTO statuses (agent, session_id, done, doing, blocked, notes) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(s.agent, s.session_id, JSON.stringify(s.done), JSON.stringify(s.doing), JSON.stringify(s.blocked), s.notes ?? null)
      .run();
  }

  /** What a session's last report_status listed as blocked, or null if it never reported. */
  /** The blockers in a session's latest status report, if any; with `since`, only a report made then or later counts. */
  async sessionBlockers(sessionId: string, since?: string): Promise<string[] | null> {
    const r = await (since
      ? this.db.prepare("SELECT blocked FROM statuses WHERE session_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 1").bind(sessionId, since)
      : this.db.prepare("SELECT blocked FROM statuses WHERE session_id = ? ORDER BY id DESC LIMIT 1").bind(sessionId)
    ).first<{ blocked: string }>();
    return r ? (JSON.parse(r.blocked) as string[]) : null;
  }

  async latestStatuses(agent?: string) {
    const sql =
      "SELECT s.* FROM statuses s JOIN (SELECT agent, MAX(id) AS id FROM statuses GROUP BY agent) m ON s.id = m.id" +
      (agent ? " WHERE s.agent = ?" : "");
    const stmt = agent ? this.db.prepare(sql).bind(agent) : this.db.prepare(sql);
    return (
      await stmt.all<{ agent: string; done: string; doing: string; blocked: string; notes: string | null; created_at: string }>()
    ).results.map((r) => ({
      agent: r.agent,
      at: r.created_at,
      done: JSON.parse(r.done) as string[],
      doing: JSON.parse(r.doing) as string[],
      blocked: JSON.parse(r.blocked) as string[],
      notes: r.notes,
    }));
  }

  async putScorecard(period: string, body: unknown) {
    await this.db
      .prepare("INSERT INTO scorecards (period, body) VALUES (?, ?) ON CONFLICT(period) DO UPDATE SET body = excluded.body, created_at = datetime('now')")
      .bind(period, JSON.stringify(body))
      .run();
  }

  async getScorecard(period?: string) {
    const row = period
      ? await this.db.prepare("SELECT * FROM scorecards WHERE period = ?").bind(period).first<{ period: string; body: string }>()
      : await this.db.prepare("SELECT * FROM scorecards ORDER BY created_at DESC LIMIT 1").first<{ period: string; body: string }>();
    return row ? { period: row.period, scorecard: JSON.parse(row.body) } : null;
  }

  // ---- PR history for community metrics (decision 76) --------------------

  async prSync(repo: string): Promise<PrSyncRow | null> {
    return this.db.prepare("SELECT * FROM pr_sync WHERE repo = ?").bind(repo).first<PrSyncRow>();
  }

  async allPrSyncs(): Promise<PrSyncRow[]> {
    return (await this.db.prepare("SELECT * FROM pr_sync ORDER BY repo").all<PrSyncRow>()).results;
  }

  async setPrSync(row: PrSyncRow) {
    await this.db
      .prepare("INSERT OR REPLACE INTO pr_sync (repo, synced_from, run_started, cursor) VALUES (?, ?, ?, ?)")
      .bind(row.repo, row.synced_from, row.run_started, row.cursor)
      .run();
  }

  /** Inserts or replaces PRs, one statement each in a single batch (D1 allows 100 bound values a statement). */
  async putPrHistory(rows: PrHistoryRow[]) {
    if (!rows.length) return;
    const sql =
      "INSERT OR REPLACE INTO pr_history (repo, number, state, created_at, updated_at, closed_at, merged_at, author, bot, first_response_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    await this.db.batch(
      rows.map((r) =>
        this.db.prepare(sql).bind(r.repo, r.number, r.state, r.created_at, r.updated_at, r.closed_at, r.merged_at, r.author, r.bot, r.first_response_at),
      ),
    );
  }

  /** Drops PRs created and closed (or still open) before `before`. */
  async prunePrHistory(before: string): Promise<number> {
    const r = await this.db
      .prepare("DELETE FROM pr_history WHERE created_at < ? AND (closed_at IS NULL OR closed_at < ?)")
      .bind(before, before)
      .run();
    return r.meta?.changes ?? 0;
  }

  /** PRs created or closed at or after `from`. */
  async prHistorySince(from: string): Promise<PrHistoryRow[]> {
    return (
      await this.db.prepare("SELECT * FROM pr_history WHERE created_at >= ? OR closed_at >= ?").bind(from, from).all<PrHistoryRow>()
    ).results;
  }

  async putEvaluation(e: { agent: string; week: string; scores: unknown; evidence: string; proposal?: string }) {
    await this.db
      .prepare(
        "INSERT INTO evaluations (agent, week, scores, evidence, proposal) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(agent, week) DO UPDATE SET scores = excluded.scores, evidence = excluded.evidence, proposal = excluded.proposal",
      )
      .bind(e.agent, e.week, JSON.stringify(e.scores), e.evidence, e.proposal ?? null)
      .run();
  }

  // ---- audit and telegram state -------------------------------------------

  async audit(a: {
    agent?: string;
    session_id?: string;
    event_id?: string;
    event_type: string;
    tool?: string;
    permission?: string;
    detail?: unknown;
  }) {
    await this.db
      .prepare("INSERT INTO audit (agent, session_id, event_id, event_type, tool, permission, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(
        a.agent ?? null,
        a.session_id ?? null,
        a.event_id ?? null,
        a.event_type,
        a.tool ?? null,
        a.permission ?? null,
        a.detail === undefined ? null : JSON.stringify(a.detail).slice(0, 4000),
      )
      .run();
  }

  // ---- messages agents send to people, so replies reach the right session ----

  /** Records a message before it's sent; returns the id a Discord Reply button carries. */
  async recordSent(m: { platform: "telegram" | "discord"; recipient: string; agent: string; session_id?: string | null; text: string }): Promise<number> {
    const row = await this.db
      .prepare("INSERT INTO sent_messages (platform, recipient, agent, session_id, text) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .bind(m.platform, m.recipient, m.agent, m.session_id ?? null, m.text.slice(0, 4000))
      .first<{ id: number }>();
    return row!.id;
  }

  async setSentMessageId(id: number, messageId: string | number) {
    await this.db.prepare("UPDATE sent_messages SET message_id = ? WHERE id = ?").bind(String(messageId), id).run();
  }

  getSent(id: number) {
    return this.db.prepare("SELECT * FROM sent_messages WHERE id = ?").bind(id).first<SentMessage>();
  }

  findSent(platform: "telegram" | "discord", recipient: string | number, messageId: string | number) {
    return this.db
      .prepare("SELECT * FROM sent_messages WHERE platform = ? AND recipient = ? AND message_id = ? ORDER BY id DESC LIMIT 1")
      .bind(platform, String(recipient), String(messageId))
      .first<SentMessage>();
  }

  /** Sends a session's later replies to whoever answered one of its messages. */
  async setReplyTarget(sessionId: string, to: { telegram: number } | { discord: string }) {
    if ("telegram" in to) await this.db.prepare("UPDATE sessions SET chat_id = ? WHERE id = ?").bind(to.telegram, sessionId).run();
    else await this.db.prepare("UPDATE sessions SET discord_user = ? WHERE id = ?").bind(to.discord, sessionId).run();
  }

  async addPendingReply(messageId: number, chatId: number, kind: string, ref: string) {
    await this.db
      .prepare("INSERT OR REPLACE INTO pending_replies (message_id, chat_id, kind, ref) VALUES (?, ?, ?, ?)")
      .bind(messageId, chatId, kind, ref)
      .run();
  }

  async takePendingReply(messageId: number) {
    const row = await this.db
      .prepare("SELECT * FROM pending_replies WHERE message_id = ?")
      .bind(messageId)
      .first<{ kind: string; ref: string; chat_id: number }>();
    if (row) await this.db.prepare("DELETE FROM pending_replies WHERE message_id = ?").bind(messageId).run();
    return row;
  }

  // ---- runtime: tool results, sweeping and retention ------------------------

  /** The answer already given to a custom tool call, if any. */
  async toolResult(eventId: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT result FROM tool_results WHERE event_id = ?").bind(eventId).first<{ result: string }>();
    return row?.result ?? null;
  }

  async saveToolResult(eventId: string, result: string) {
    await this.db.prepare("INSERT OR REPLACE INTO tool_results (event_id, result) VALUES (?, ?)").bind(eventId, result).run();
  }

  async markEventDone(eventId: string) {
    await this.db.prepare("UPDATE processed_events SET done = 1 WHERE event_id = ?").bind(eventId).run();
  }

  /** An event's claim: whether it was handled, and whether it is old enough that whoever claimed it has finished. Null if unclaimed. */
  async claimState(eventId: string, minutes = 5): Promise<{ done: boolean; settled: boolean } | null> {
    const row = await this.db
      .prepare("SELECT done, ts < datetime('now', ?) AS settled FROM processed_events WHERE event_id = ?")
      .bind(`-${minutes} minutes`, eventId)
      .first<{ done: number; settled: number }>();
    return row ? { done: !!row.done, settled: !!row.settled } : null;
  }

  /** True when a claimed event is handled, or was claimed long enough ago that whoever claimed it has finished or released it. */
  async claimSettled(eventId: string, minutes = 5): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS ok FROM processed_events WHERE event_id = ? AND (done = 1 OR ts < datetime('now', ?))")
      .bind(eventId, `-${minutes} minutes`)
      .first<{ ok: number }>();
    return !!row;
  }

  /** The last event of a session handled along with every event before it. */
  async eventsDoneThrough(sessionId: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT events_done_through FROM sessions WHERE id = ?")
      .bind(sessionId)
      .first<{ events_done_through: string | null }>();
    return row?.events_done_through ?? null;
  }

  async setEventsDoneThrough(sessionId: string, eventId: string) {
    await this.db.prepare("UPDATE sessions SET events_done_through = ? WHERE id = ?").bind(eventId, sessionId).run();
  }

  /**
   * Sessions the sweeper should look at, least recently updated first. Finished,
   * spent and stale sessions are left out; a webhook still wakes any of them. The WHERE
   * clause matches the partial index sessions_unfinished (migration 0013): keep them alike.
   */
  async sweepableSessions(limit: number): Promise<SessionRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT * FROM sessions WHERE status NOT IN ('terminated', 'done', 'stale', 'idle:end_turn', 'idle:budget_reached') " +
          "ORDER BY updated_at ASC, rowid ASC LIMIT ?",
      )
      .bind(limit)
      .all<SessionRow>();
    return results;
  }

  /**
   * Sessions still at work: running, or waiting on a tool result or a confirmation.
   * Least recently updated first, so a refresh reaches the stalest ones.
   */
  async liveSessions(limit = 100): Promise<(SessionRow & { created_at: string })[]> {
    const { results } = await this.db
      .prepare(
        "SELECT * FROM sessions WHERE status IN ('running', 'rescheduling', 'idle:requires_action') " +
          "ORDER BY updated_at ASC, rowid ASC LIMIT ?",
      )
      .bind(limit)
      .all<SessionRow & { created_at: string }>();
    return results;
  }

  /** Marks idle sessions nobody has touched for `days` as stale. Returns how many. */
  async markStaleSessions(days: number): Promise<number> {
    // A range on status ("idle:" up to "idle;"), not LIKE, so it uses the status index.
    const r = await this.db
      .prepare("UPDATE sessions SET status = 'stale' WHERE status >= 'idle:' AND status < 'idle;' AND updated_at < datetime('now', ?)")
      .bind(`-${days} days`)
      .run();
    return r.meta?.changes ?? 0;
  }

  /** Deletes event claims and tool results older than `eventDays`, and audit rows older than `auditDays`. */
  async prune(eventDays: number, auditDays: number): Promise<{ events: number; tool_results: number; audit: number; sent_messages: number; github_events: number; github_wakes: number }> {
    const del = async (sql: string, days: number) =>
      (await this.db.prepare(sql).bind(`-${days} days`).run()).meta?.changes ?? 0;
    return {
      events: await del("DELETE FROM processed_events WHERE ts < datetime('now', ?)", eventDays),
      tool_results: await del("DELETE FROM tool_results WHERE created_at < datetime('now', ?)", eventDays),
      audit: await del("DELETE FROM audit WHERE ts < datetime('now', ?)", auditDays),
      sent_messages: await del("DELETE FROM sent_messages WHERE created_at < datetime('now', ?)", auditDays),
      github_events: await del("DELETE FROM github_events WHERE received_at < datetime('now', ?)", eventDays),
      github_wakes: await del("DELETE FROM github_wakes WHERE status != 'pending' AND created_at < datetime('now', ?)", auditDays),
    };
  }
}
