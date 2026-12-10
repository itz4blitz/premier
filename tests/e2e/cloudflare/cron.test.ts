// SPDX-License-Identifier: MIT OR Apache-2.0
// Cron: the next fire time for monthly and yearly schedules, the day-of-month / day-of-week rule, and daylight-saving folds and gaps.

import test from "node:test";
import assert from "node:assert/strict";
import { nextCronFireUtcMs, parseCron, type DstPolicy } from "../../../packages/runtime/src/index.ts";

const iso = (ms: number) => new Date(ms).toISOString().replace(":00.000Z", "Z");
const next = (expr: string, from: string, tz = "UTC", policy: DstPolicy = "advance") => iso(nextCronFireUtcMs(expr, Date.parse(from), tz, policy));

test("F13: next fire time, case by case", () => {
  const cases: Array<[expr: string, from: string, tz: string, expected: string, why: string]> = [
    // Month and year skips used to land mid-day on the 1st and miss that day's fire time.
    ["0 0 1 3 *", "2026-01-15T10:36Z", "UTC", "2026-03-01T00:00Z", "monthly: this year's March, not next year's"],
    ["0 0 1 1 *", "2026-06-10T15:20Z", "UTC", "2027-01-01T00:00Z", "yearly: the coming January, not the one after"],
    ["30 9 1 * *", "2026-01-31T23:59Z", "UTC", "2026-02-01T09:30Z", "first of the month from the last minute of the month before"],
    ["0 0 31 * *", "2026-02-01T00:00Z", "UTC", "2026-03-31T00:00Z", "the 31st skips months without one"],
    ["0 0 29 2 *", "2025-03-01T00:00Z", "UTC", "2028-02-29T00:00Z", "leap day"],
    ["0 0 1 3 *", "2026-01-15T10:36Z", "America/New_York", "2026-03-01T05:00Z", "monthly, in a zone west of UTC"],
    ["0 0 1 1 *", "2026-12-31T12:00Z", "Pacific/Kiritimati", "2027-12-31T10:00Z", "yearly, in a zone where it is already next year"],
    // Day-of-month and day-of-week: when both are restricted either one matches, as in standard cron.
    ["0 0 13 * 5", "2026-12-09T00:00Z", "UTC", "2026-12-11T00:00Z", "the 13th OR a Friday: Friday the 11th comes first"],
    ["0 0 13 * 5", "2026-12-11T00:00Z", "UTC", "2026-12-13T00:00Z", "then the 13th, a Sunday"],
    ["0 0 13 * *", "2026-12-09T00:00Z", "UTC", "2026-12-13T00:00Z", "only day-of-month restricted"],
    ["0 0 * * 5", "2026-12-09T00:00Z", "UTC", "2026-12-11T00:00Z", "only day-of-week restricted"],
    ["0 0 * * 7", "2026-12-09T00:00Z", "UTC", "2026-12-13T00:00Z", "7 is Sunday too"],
    // Plain cases that already worked.
    ["*/15 * * * *", "2026-12-09T10:07:30Z", "UTC", "2026-12-09T10:15Z", "every 15 minutes"],
    ["5/15 * * * *", "2026-12-09T10:07Z", "UTC", "2026-12-09T10:20Z", "5/15 means 5, 20, 35, 50"],
    ["0 0 * * *", "2026-06-10T03:59Z", "America/New_York", "2026-06-10T04:00Z", "local midnight"],
    ["0 0 * * *", "2026-06-10T04:00Z", "America/New_York", "2026-06-11T04:00Z", "strictly after the time given"],
    // Spring forward, 2026-03-08 in New York: 02:00-02:59 does not exist.
    ["30 2 * * *", "2026-03-08T06:30Z", "America/New_York", "2026-03-08T07:00Z", "advance: fires at the first minute after the gap"],
    ["0 3 * * *", "2026-03-08T06:30Z", "America/New_York", "2026-03-08T07:00Z", "03:00 itself is unaffected"],
    // Lord Howe Island shifts by 30 minutes: 02:00-02:29 does not exist on 2026-10-04.
    ["15 2 * * *", "2026-10-03T12:00Z", "Australia/Lord_Howe", "2026-10-03T15:30Z", "a half-hour gap"],
  ];
  for (const [expr, from, tz, expected, why] of cases) {
    assert.equal(next(expr, from, tz), expected, `${expr} in ${tz} after ${from}: ${why}`);
  }

  // skip: a time that does not exist that day does not fire that day.
  assert.equal(next("30 2 * * *", "2026-03-08T06:30Z", "America/New_York", "skip"), "2026-03-09T06:30Z");
});

test("F13: the hour that repeats when clocks go back fires each schedule time once", () => {
  // 2026-11-01 in New York: 01:00-01:59 happens twice (EDT at 05:xx UTC, then EST at 06:xx UTC).
  const fires: string[] = [];
  let t = Date.parse("2026-11-01T04:30Z");
  for (let i = 0; i < 4; i++) {
    t = nextCronFireUtcMs("*/30 1 * * *", t, "America/New_York");
    fires.push(iso(t));
  }
  assert.deepEqual(fires, ["2026-11-01T05:00Z", "2026-11-01T05:30Z", "2026-11-02T06:00Z", "2026-11-02T06:30Z"]);

  // Asked from inside the second pass through the hour, the first pass is not offered again.
  assert.equal(next("30 1 * * *", "2026-11-01T06:10Z", "America/New_York"), "2026-11-02T06:30Z");
  // An hourly job still runs at 02:00 that night.
  assert.equal(next("0 * * * *", "2026-11-01T05:00Z", "America/New_York"), "2026-11-01T07:00Z");

  // Full wildcard-hour */30 * * * * across the fall-back repeated hour does not double-fire 01:00 or 01:30.
  const halfHourly: string[] = [];
  let t2 = Date.parse("2026-11-01T04:30Z");
  for (let i = 0; i < 4; i++) {
    t2 = nextCronFireUtcMs("*/30 * * * *", t2, "America/New_York");
    halfHourly.push(iso(t2));
  }
  assert.deepEqual(halfHourly, ["2026-11-01T05:00Z", "2026-11-01T05:30Z", "2026-11-01T07:00Z", "2026-11-01T07:30Z"]);
});

test("F13: midnight spring-forward DST gaps (America/Havana & America/Sao_Paulo) handle both advance and skip", () => {
  // America/Havana 2026-03-08: clocks spring forward at 00:00 CST (05:00Z) -> 01:00 CDT (05:00Z).
  assert.equal(next("0 0 * * *", "2026-03-08T04:30Z", "America/Havana", "advance"), "2026-03-08T05:00Z");
  assert.equal(next("30 0 * * *", "2026-03-08T04:30Z", "America/Havana", "advance"), "2026-03-08T05:00Z");
  assert.equal(next("0 0 * * *", "2026-03-08T04:30Z", "America/Havana", "skip"), "2026-03-09T04:00Z");
  assert.equal(next("30 0 * * *", "2026-03-08T04:30Z", "America/Havana", "skip"), "2026-03-09T04:30Z");

  // America/Sao_Paulo 2018-11-04 (historical midnight spring-forward): 00:00 BRT (03:00Z) -> 01:00 BRST (03:00Z).
  assert.equal(next("0 0 * * *", "2018-11-04T02:30Z", "America/Sao_Paulo", "advance"), "2018-11-04T03:00Z");
  assert.equal(next("30 0 * * *", "2018-11-04T02:30Z", "America/Sao_Paulo", "advance"), "2018-11-04T03:00Z");
  assert.equal(next("0 0 * * *", "2018-11-04T02:30Z", "America/Sao_Paulo", "skip"), "2018-11-05T02:00Z");
  assert.equal(next("30 0 * * *", "2018-11-04T02:30Z", "America/Sao_Paulo", "skip"), "2018-11-05T02:30Z");
});

test("F13: nextCronFireUtcMs takes what parseCron returns, and parseCron refuses what it cannot mean", () => {
  const schedule = parseCron("30 2 * * *");
  assert.equal(iso(nextCronFireUtcMs(schedule, Date.parse("2026-12-09T00:00Z"), "UTC")), "2026-12-09T02:30Z");
  assert.equal(iso(nextCronFireUtcMs(schedule, Date.parse("2026-03-08T06:30Z"), "America/New_York", "advance")), "2026-03-08T07:00Z");

  assert.deepEqual([...parseCron("5/15 * * * *").minutes], [5, 20, 35, 50]);
  assert.deepEqual([...parseCron("0 0 * * 0,7").weekdays], [0]);
  for (const bad of ["1,,2 * * * *", ", * * * *", "60 * * * *", "* * * * 8", "*/0 * * * *", "5-1 * * * *", "1.5 * * * *", "* * * *", "0 0 * * MON"]) {
    assert.throws(() => parseCron(bad), /cron/i, bad);
  }
});
