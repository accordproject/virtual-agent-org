// The clock changes in a timezone, for the schedule check in compile.ts. Only compile
// and npm test use this, so it lives here and not in the Worker bundle. Timezone data
// comes from Temporal (Node 26, pinned in mise.toml), which lists the transitions itself.

import { cronMatches, type Cron, type LocalTime } from "../gateway/src/cron";

/** A wall-clock window that a timezone skips (clocks go forward) or has twice (clocks go back). */
export interface ClockChange {
  date: string;
  kind: "skipped" | "repeated";
  /** The first local minute of the window, and how many minutes it lasts. */
  start: string;
  minutes: number;
}

// The slice of Temporal used here. TypeScript 5.9 has no types for it yet.
interface ZonedDateTime {
  epochMilliseconds: number;
  offsetNanoseconds: number;
  getTimeZoneTransition(direction: "next"): ZonedDateTime | null;
}
interface TemporalApi {
  Instant: { fromEpochMilliseconds(ms: number): { toZonedDateTimeISO(timezone: string): ZonedDateTime } };
}

const MINUTE = 60_000;
const NS_PER_MINUTE = 60_000_000_000;

/** The clock changes in `timezone` in the `days` after `from`. */
export function clockChanges(timezone: string, from: Date, days = 366): ClockChange[] {
  const Temporal = (globalThis as { Temporal?: TemporalApi }).Temporal;
  if (!Temporal) throw new Error(`Temporal is missing: Node ${process.versions.node} is too old, use the version in mise.toml`);
  const end = from.getTime() + days * 1440 * MINUTE;
  const out: ClockChange[] = [];
  let at = Temporal.Instant.fromEpochMilliseconds(from.getTime()).toZonedDateTimeISO(timezone);
  for (let next = at.getTimeZoneTransition("next"); next && next.epochMilliseconds <= end; next = at.getTimeZoneTransition("next")) {
    const before = at.offsetNanoseconds / NS_PER_MINUTE;
    const after = next.offsetNanoseconds / NS_PER_MINUTE;
    // Forward: the old clock's times from the change on never happen. Back: the new clock repeats them.
    const wall = new Date(next.epochMilliseconds + Math.min(before, after) * MINUTE).toISOString();
    out.push({ date: wall.slice(0, 10), kind: after > before ? "skipped" : "repeated", start: wall.slice(11, 16), minutes: Math.abs(after - before) });
    at = next;
  }
  return out;
}

/** The local times a cron would run inside a clock change: skipped ones never run, repeated ones are ambiguous. */
export function runsInClockChanges(c: Cron, changes: ClockChange[]): { change: ClockChange; time: string }[] {
  const out: { change: ClockChange; time: string }[] = [];
  for (const change of changes) {
    const [y, m, d] = change.date.split("-").map(Number);
    const [h, min] = change.start.split(":").map(Number);
    for (let i = 0; i < change.minutes; i++) {
      const at = new Date(Date.UTC(y, m - 1, d, h, min + i));
      const t: LocalTime = {
        date: at.toISOString().slice(0, 10),
        time: at.toISOString().slice(11, 16),
        minute: at.getUTCMinutes(),
        hour: at.getUTCHours(),
        dom: at.getUTCDate(),
        month: at.getUTCMonth() + 1,
        dow: at.getUTCDay(),
      };
      if (cronMatches(c, t)) out.push({ change, time: t.time });
    }
  }
  return out;
}
