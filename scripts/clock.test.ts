import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseCron } from "../gateway/src/cron";
import { clockChanges, runsInClockChanges } from "./clock";
import { ROOT } from "./lib";

const FROM = new Date("2027-01-01T00:00:00Z");

test("clockChanges finds the hour each timezone skips or repeats", () => {
  assert.deepEqual(clockChanges("Europe/London", FROM), [
    { date: "2027-03-28", kind: "skipped", start: "01:00", minutes: 60 },
    { date: "2027-10-31", kind: "repeated", start: "01:00", minutes: 60 },
  ]);
  // New York skips 02:00 but repeats 01:00; Sydney, in the south, goes back first.
  assert.deepEqual(clockChanges("America/New_York", FROM).map((c) => `${c.date} ${c.kind} ${c.start}`), [
    "2027-03-14 skipped 02:00",
    "2027-11-07 repeated 01:00",
  ]);
  assert.deepEqual(clockChanges("Australia/Sydney", FROM).map((c) => `${c.date} ${c.kind} ${c.start}`), [
    "2027-04-04 repeated 02:00",
    "2027-10-03 skipped 02:00",
  ]);
  // Half an hour: Lord Howe Island changes by 30 minutes. None at all in Kolkata.
  assert.deepEqual(clockChanges("Australia/Lord_Howe", FROM).map((c) => c.minutes), [30, 30]);
  assert.deepEqual(clockChanges("Asia/Kolkata", FROM), []);
  // Only the changes within `days` of `from`.
  assert.deepEqual(clockChanges("Europe/London", FROM, 100).map((c) => c.date), ["2027-03-28"]);
});

test("runsInClockChanges finds a cron's runs in those hours, whatever form the cron takes", () => {
  const london = clockChanges("Europe/London", FROM);
  const hits = (cron: string) => runsInClockChanges(parseCron(cron), london).map((r) => `${r.change.kind} ${r.time}`);
  assert.deepEqual(hits("30 1 * * *"), ["skipped 01:30", "repeated 01:30"]);
  assert.deepEqual(hits("0 0,1 * * *"), ["skipped 01:00", "repeated 01:00"]);
  assert.deepEqual(hits("0 1-3 * * 0"), ["skipped 01:00", "repeated 01:00"]); // both changes are on a Sunday
  assert.deepEqual(hits("*/30 * * * *"), ["skipped 01:00", "skipped 01:30", "repeated 01:00", "repeated 01:30"]);
  // London only changes 01:00-01:59: 02:00 and 03:00 are ordinary hours there.
  assert.deepEqual(hits("0 2 * * *"), []);
  assert.deepEqual(hits("0 3 * * *"), []);
  assert.deepEqual(hits("30 1 * * 1-5"), []); // weekdays, and both changes are on Sundays
});

test("CI runs the Node version mise.toml pins", () => {
  const pinned = /^node\s*=\s*"(\d+)"/m.exec(readFileSync(join(ROOT, "mise.toml"), "utf8"))?.[1];
  assert.ok(pinned, "mise.toml pins no Node version");
  const dir = join(ROOT, ".github", "workflows");
  const versions = readdirSync(dir)
    .filter((f) => f.endsWith(".yml"))
    .flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/node-version:\s*["']?(\d+)/g)].map((m) => `${f}: ${m[1]}`));
  assert.ok(versions.length >= 3, versions.join("\n"));
  assert.deepEqual(versions.filter((v) => !v.endsWith(`: ${pinned}`)), []);
});
