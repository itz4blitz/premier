// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: nextCronFireUtcMs (packages/runtime/src/schedulers.ts) on the clock changes the scheduler design lists.
import assert from "node:assert/strict";
import { nextCronFireUtcMs } from "../packages/runtime/src/index.ts";

interface Case {
  name: string;
  zone: string;
  /** Wall-clock time the cron names: [year, month, day, hour, minute]. */
  wall: [number, number, number, number, number];
  fires: string;
  /** Set for a wall time that happens twice: the second instant, which must not fire. */
  notAgainAt?: string;
}

const cases: Case[] = [
  { name: "New York, 02:30 skipped by spring forward: fires at the jump", zone: "America/New_York", wall: [2026, 3, 8, 2, 30], fires: "2026-03-08T07:00:00.000Z" },
  { name: "New York, 01:30 happens twice on fall back: fires the first time only", zone: "America/New_York", wall: [2026, 11, 1, 1, 30], fires: "2026-11-01T05:30:00.000Z", notAgainAt: "2026-11-01T06:30:00.000Z" },
  { name: "London, 01:30 skipped", zone: "Europe/London", wall: [2026, 3, 29, 1, 30], fires: "2026-03-29T01:00:00.000Z" },
  { name: "Lord Howe, 30-minute jump skips 02:15", zone: "Australia/Lord_Howe", wall: [2026, 10, 4, 2, 15], fires: "2026-10-03T15:30:00.000Z" },
  { name: "Lord Howe, 01:45 happens twice 30 minutes apart", zone: "Australia/Lord_Howe", wall: [2026, 4, 5, 1, 45], fires: "2026-04-04T14:45:00.000Z", notAgainAt: "2026-04-04T15:15:00.000Z" },
  { name: "Havana, clocks jump at midnight and skip 00:30", zone: "America/Havana", wall: [2026, 3, 8, 0, 30], fires: "2026-03-08T05:00:00.000Z" },
  { name: "Havana, plain midnight", zone: "America/Havana", wall: [2026, 6, 15, 0, 0], fires: "2026-06-15T04:00:00.000Z" },
  { name: "Apia, the whole of 2011-12-30 was skipped", zone: "Pacific/Apia", wall: [2011, 12, 30, 12, 0], fires: "2011-12-30T10:00:00.000Z" },
  { name: "Chatham, 45-minute offset, 03:00 skipped", zone: "Pacific/Chatham", wall: [2026, 9, 27, 3, 0], fires: "2026-09-26T14:00:00.000Z" },
  { name: "Kathmandu, +05:45 with no clock changes", zone: "Asia/Kathmandu", wall: [2026, 5, 1, 9, 15], fires: "2026-05-01T03:30:00.000Z" },
];

for (const [i, c] of cases.entries()) {
  const [year, month, day, hour, minute] = c.wall;
  const cron = `${minute} ${hour} ${day} ${month} *`;
  const at = nextCronFireUtcMs(cron, Date.UTC(year, month - 1, day - 2), c.zone);
  assert.equal(new Date(at).toISOString(), c.fires, c.name);
  if (c.notAgainAt) assert.notEqual(new Date(nextCronFireUtcMs(cron, at, c.zone)).toISOString(), c.notAgainAt, `${c.name}: fired twice`);
  console.log(`PASS [${i + 1}/${cases.length}]: ${c.name}`);
}

// The other policy: a skipped wall time does not fire that day at all.
const skipped = nextCronFireUtcMs("30 2 8 3 *", Date.UTC(2026, 2, 6), "America/New_York", "skip");
assert.equal(new Date(skipped).toISOString(), "2027-03-08T07:30:00.000Z");
console.log('PASS ["skip" policy]: the skipped 02:30 waits for the next year');

console.log("ALL shipped cron and clock-change checks passed");
