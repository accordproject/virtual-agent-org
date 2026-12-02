// Schedules the gateway runs itself (decision 67). Managed Agents deployments accept
// only a plain agent reference, so a schedule that names a task in models.yaml can't
// run there on the task's model and effort. The five-minute cron starts these instead,
// as sessions with the documented per-session model override.

import { AgentUnavailable, startSession, taskModel } from "./agents";
import type { Ctx } from "./context";
import { cronMatches, localTime, parseCron } from "./cron";
import { noteAuthFailure } from "./health";

/** How far back a cron run looks for a time it hasn't started yet, so a late or missed tick still runs it once. */
export const CATCH_UP_MINUTES = 15;

/** How old a missed run may be and still start late (decision 83); an older one is dropped. */
export const MISSED_MAX_HOURS = 24;

type Schedule = NonNullable<Ctx["network"]["gateway_schedules"]>[number];
interface Missed {
  at: string;
  why: string;
}

const missedKey = (name: string) => `missed:${name}`;

/** What a late run is told, ahead of its usual prompt. */
export function latePrompt(at: string, prompt: string): string {
  return `This scheduled run was due at ${at.replace("T", " ")} (local time) and starts late: the gateway couldn't start it then. Do it now as usual.\n\n${prompt}`;
}

async function start(ctx: Ctx, s: Schedule, prompt: string) {
  const model = taskModel(ctx, s.agent, s.task);
  return startSession(ctx, s.agent, prompt, "deployment", "schedule", { budgetCents: s.budget_cents, ...(model ? { model } : {}) });
}

/**
 * Starts, once each, the newest run of each schedule that couldn't start (decision 83).
 * One older than MISSED_MAX_HOURS, of a schedule that's gone, or of an agent that is
 * paused or stopped is dropped. Stops at the first refused key; the rest wait.
 */
async function runMissed(ctx: Ctx, schedules: Schedule[], now: Date) {
  for (const m of await ctx.db.statesWithPrefix<Missed>("missed:")) {
    const name = m.key.slice("missed:".length);
    const s = schedules.find((x) => x.name === name);
    const age = now.getTime() - Date.parse(`${m.updated_at.replace(" ", "T")}Z`);
    if (!s || age > MISSED_MAX_HOURS * 3_600_000) {
      await ctx.db.deleteState(m.key);
      await ctx.db.audit({ agent: s?.agent, event_type: "gateway.schedule_missed", detail: { schedule: name, at: m.value.at, why: m.value.why, dropped: s ? "too old" : "no such schedule" } });
      continue;
    }
    try {
      const sessionId = await start(ctx, s, latePrompt(m.value.at, s.prompt));
      await ctx.db.deleteState(m.key);
      await ctx.db.audit({ agent: s.agent, session_id: sessionId, event_type: "gateway.schedule_caught_up", detail: { schedule: name, at: m.value.at, task: s.task } });
    } catch (err) {
      if (err instanceof AgentUnavailable) {
        await ctx.db.deleteState(m.key);
        await ctx.db.audit({ agent: s.agent, event_type: "gateway.schedule_missed", detail: { schedule: name, at: m.value.at, why: m.value.why, dropped: err.message } });
        continue;
      }
      if (await noteAuthFailure(ctx, err, `schedule ${name}`, now)) return;
      // Kept for the next run; its time stays the one it was first missed at.
    }
  }
}

/**
 * Starts each gateway schedule whose cron time fell in the last CATCH_UP_MINUTES and
 * hasn't been started. Each time is claimed once, so overlapping cron runs start it
 * once. Needs schedules_enabled; a paused or stopped agent's runs are skipped and
 * audited. A run that fails for any other reason, or comes due while the API refuses
 * the gateway's key (`held`), is kept as missed and started once later (decision 83).
 * Never throws.
 */
export async function runSchedules(ctx: Ctx, now = new Date(), held = false) {
  const schedules = ctx.network.gateway_schedules ?? [];
  if (!schedules.length || !ctx.network.schedules_enabled) return;
  if (!held) await runMissed(ctx, schedules, now).catch((err) => ctx.db.audit({ event_type: "gateway.schedule_error", detail: { error: String(err) } }));
  const minute = Math.floor(now.getTime() / 60_000) * 60_000;
  for (const s of schedules) {
    try {
      const cron = parseCron(s.cron);
      for (let back = CATCH_UP_MINUTES - 1; back >= 0; back--) {
        const t = localTime(ctx.network.timezone, new Date(minute - back * 60_000));
        if (!cronMatches(cron, t)) continue;
        const at = `${t.date}T${t.time}`;
        if (!(await ctx.db.claimEvent(`schedule:${s.name}:${at}`))) continue;
        if (held) {
          const why = "held: the Anthropic API refuses the gateway's key";
          await ctx.db.setState(missedKey(s.name), { at, why } satisfies Missed);
          await ctx.db.audit({ agent: s.agent, event_type: "gateway.schedule_skipped", detail: { schedule: s.name, at, why } });
          continue;
        }
        try {
          const sessionId = await start(ctx, s, s.prompt);
          // This run supersedes one missed earlier.
          await ctx.db.deleteState(missedKey(s.name));
          await ctx.db.audit({ agent: s.agent, session_id: sessionId, event_type: "gateway.schedule_started", detail: { schedule: s.name, at, task: s.task } });
        } catch (err) {
          const unavailable = err instanceof AgentUnavailable;
          const why = unavailable ? err.message : `error: ${err instanceof Error ? err.message : String(err)}`;
          if (!unavailable) {
            await ctx.db.setState(missedKey(s.name), { at, why } satisfies Missed);
            await noteAuthFailure(ctx, err, `schedule ${s.name}`, now);
          }
          await ctx.db.audit({ agent: s.agent, event_type: "gateway.schedule_skipped", detail: { schedule: s.name, at, why, ...(unavailable ? {} : { will_retry: true }) } });
        }
      }
    } catch (err) {
      await ctx.db.audit({ agent: s.agent, event_type: "gateway.schedule_error", detail: { schedule: s.name, error: String(err) } }).catch(() => undefined);
    }
  }
}
