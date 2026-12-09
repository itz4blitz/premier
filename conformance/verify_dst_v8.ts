// SPDX-License-Identifier: MIT OR Apache-2.0
// Executable V8 Proof of ADR-0023 v5 Zero-Dependency DST & Dateline Next-Fire Algorithm
// Tests 8 nastiest IANA timezones in real Node.js V8 ICU!

const fmtCache = new Map();
function getFormatter(tz) {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    // ADR-0023 v5 INVARIANT: ALWAYS hourCycle: "h23" (NEVER hour12: false!)
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    fmtCache.set(tz, fmt);
  }
  return fmt;
}

function wallTupleAt(utcMs, tz) {
  const parts = getFormatter(tz).formatToParts(new Date(utcMs));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value);
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "second") second = Number(p.value);
  }
  // Defensive normalization for older ICU builds
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, second };
}

function offsetMsAt(utcMs, tz) {
  const w = wallTupleAt(utcMs, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function tupleEq(a, b) {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute
  );
}

/**
 * Resolve wall-clock tuple W = { year, month, day, hour, minute } in IANA tz.
 * Returns:
 *   { kind: "exact" | "ambiguous", utcMs, matches: number[] }
 *   OR { kind: "gap", shiftedUtcMs }
 */
function resolveWallClock(W, tz) {
  const approxUtc = Date.UTC(W.year, W.month - 1, W.day, W.hour, W.minute, 0);
  const u0 = approxUtc - offsetMsAt(approxUtc, tz);

  const probe = (deltaMs) => {
    const lo = u0 - deltaMs;
    const hi = u0 + deltaMs;
    const offEarly = offsetMsAt(lo, tz);
    const offLate = offsetMsAt(hi, tz);
    const cands = [approxUtc - offEarly];
    if (offLate !== offEarly) cands.push(approxUtc - offLate);
    cands.sort((a, b) => a - b);
    const matches = cands.filter((c) => tupleEq(wallTupleAt(c, tz), W));
    return { lo, hi, offEarly, offLate, matches };
  };

  let res = probe(3 * 3600_000);
  if (res.matches.length === 0 && res.offEarly === res.offLate) {
    // Dateline jump fallback (e.g. Pacific/Apia 2011-12-30 skips 24h)
    res = probe(26 * 3600_000);
  }

  if (res.matches.length === 1) {
    return { kind: "exact", utcMs: res.matches[0], matches: res.matches };
  }
  if (res.matches.length >= 2) {
    // Fall-back ambiguous time: ALWAYS pick earliest instant (single fire!)
    return { kind: "ambiguous", utcMs: res.matches[0], matches: res.matches };
  }

  // Spring-forward / dateline gap: integer-minute binary search (exact :00.000, zero drift!)
  let loMin = Math.floor(res.lo / 60_000);
  let hiMin = Math.ceil(res.hi / 60_000);
  let steps = 0;
  while (loMin + 1 < hiMin) {
    steps++;
    if (steps > 32) throw new Error("Infinite loop guard triggered!");
    const mid = Math.floor((loMin + hiMin) / 2);
    if (offsetMsAt(mid * 60_000, tz) === res.offEarly) {
      loMin = mid;
    } else {
      hiMin = mid;
    }
  }
  const shiftedUtcMs = hiMin * 60_000;
  if (shiftedUtcMs % 60_000 !== 0) {
    throw new Error(`Unaligned gap shift: ${shiftedUtcMs}`);
  }
  return { kind: "gap", shiftedUtcMs, steps };
}

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

const tests = [
  {
    name: "America/New_York spring-forward gap (2026-03-08 02:30 -> 07:00Z = 03:00 EDT)",
    tz: "America/New_York",
    W: { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      const iso = new Date(r.shiftedUtcMs).toISOString();
      assert(iso === "2026-03-08T07:00:00.000Z", `expected 07:00Z, got ${iso}`);
      const w = wallTupleAt(r.shiftedUtcMs, "America/New_York");
      assert(w.hour === 3 && w.minute === 0 && w.second === 0, `expected 03:00:00, got ${JSON.stringify(w)}`);
    },
  },
  {
    name: "America/New_York fall-back ambiguous (2026-11-01 01:30 -> 05:30Z once, NOT 06:30Z)",
    tz: "America/New_York",
    W: { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
    check: (r) => {
      assert(r.kind === "ambiguous", `expected ambiguous, got ${JSON.stringify(r)}`);
      assert(r.matches.length === 2, `expected 2 matches, got ${r.matches.length}`);
      assert(new Date(r.utcMs).toISOString() === "2026-11-01T05:30:00.000Z", `got ${new Date(r.utcMs).toISOString()}`);
      assert(new Date(r.matches[1]).toISOString() === "2026-11-01T06:30:00.000Z", `second match mismatch`);
    },
  },
  {
    name: "Europe/London spring-forward gap (2026-03-29 01:30 -> 01:00Z = 02:00 BST)",
    tz: "Europe/London",
    W: { year: 2026, month: 3, day: 29, hour: 1, minute: 30 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      assert(new Date(r.shiftedUtcMs).toISOString() === "2026-03-29T01:00:00.000Z", `got ${new Date(r.shiftedUtcMs).toISOString()}`);
    },
  },
  {
    name: "Australia/Lord_Howe 30-min spring-forward gap (2026-10-04 02:15 -> 02:30+11 = 15:30Z)",
    tz: "Australia/Lord_Howe",
    W: { year: 2026, month: 10, day: 4, hour: 2, minute: 15 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      const w = wallTupleAt(r.shiftedUtcMs, "Australia/Lord_Howe");
      assert(w.hour === 2 && w.minute === 30, `expected 02:30, got ${JSON.stringify(w)}`);
      assert(new Date(r.shiftedUtcMs).toISOString() === "2026-10-03T15:30:00.000Z", `got ${new Date(r.shiftedUtcMs).toISOString()}`);
    },
  },
  {
    name: "Australia/Lord_Howe 30-min fall-back ambiguous (2026-04-05 01:45 -> fires once at earlier UTC)",
    tz: "Australia/Lord_Howe",
    W: { year: 2026, month: 4, day: 5, hour: 1, minute: 45 },
    check: (r) => {
      assert(r.kind === "ambiguous", `expected ambiguous, got ${JSON.stringify(r)}`);
      assert(r.matches[1] - r.matches[0] === 30 * 60_000, `expected 30-min diff, got ${r.matches[1] - r.matches[0]}`);
    },
  },
  {
    name: "America/Havana 00:00 midnight spring-forward gap (2026-03-08 00:30 -> 01:00 CDT = 05:00Z)",
    tz: "America/Havana",
    W: { year: 2026, month: 3, day: 8, hour: 0, minute: 30 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      const w = wallTupleAt(r.shiftedUtcMs, "America/Havana");
      assert(w.day === 8 && w.hour === 1 && w.minute === 0, `expected 01:00, got ${JSON.stringify(w)}`);
      assert(new Date(r.shiftedUtcMs).toISOString() === "2026-03-08T05:00:00.000Z", `got ${new Date(r.shiftedUtcMs).toISOString()}`);
    },
  },
  {
    name: "America/Havana exact 00:00 midnight non-DST (2026-06-15 00:00 -> h23 bug check!)",
    tz: "America/Havana",
    W: { year: 2026, month: 6, day: 15, hour: 0, minute: 0 },
    check: (r) => {
      assert(r.kind === "exact", `expected exact, got ${JSON.stringify(r)}`);
      assert(new Date(r.utcMs).toISOString() === "2026-06-15T04:00:00.000Z", `got ${new Date(r.utcMs).toISOString()}`);
    },
  },
  {
    name: "Pacific/Apia 24h dateline jump (2011-12-30 12:00 skipped -> shifts to 2011-12-31 00:00+14 = 2011-12-30T10:00Z)",
    tz: "Pacific/Apia",
    W: { year: 2011, month: 12, day: 30, hour: 12, minute: 0 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      const w = wallTupleAt(r.shiftedUtcMs, "Pacific/Apia");
      assert(w.year === 2011 && w.month === 12 && w.day === 31 && w.hour === 0 && w.minute === 0, `expected 2011-12-31 00:00, got ${JSON.stringify(w)}`);
      assert(new Date(r.shiftedUtcMs).toISOString() === "2011-12-30T10:00:00.000Z", `got ${new Date(r.shiftedUtcMs).toISOString()}`);
    },
  },
  {
    name: "Pacific/Chatham +12:45/+13:45 spring-forward gap (2026-09-27 03:00 -> 03:45+13:45)",
    tz: "Pacific/Chatham",
    W: { year: 2026, month: 9, day: 27, hour: 3, minute: 0 },
    check: (r) => {
      assert(r.kind === "gap", `expected gap, got ${JSON.stringify(r)}`);
      const w = wallTupleAt(r.shiftedUtcMs, "Pacific/Chatham");
      assert(w.hour === 3 && w.minute === 45, `expected 03:45, got ${JSON.stringify(w)}`);
    },
  },
  {
    name: "Asia/Kathmandu +05:45 non-DST exact (2026-05-01 09:15 -> 03:30Z)",
    tz: "Asia/Kathmandu",
    W: { year: 2026, month: 5, day: 1, hour: 9, minute: 15 },
    check: (r) => {
      assert(r.kind === "exact", `expected exact, got ${JSON.stringify(r)}`);
      assert(new Date(r.utcMs).toISOString() === "2026-05-01T03:30:00.000Z", `got ${new Date(r.utcMs).toISOString()}`);
    },
  },
];

let passed = 0;
for (const t of tests) {
  const r = resolveWallClock(t.W, t.tz);
  t.check(r);
  passed++;
  console.log(`PASS [${passed}/${tests.length}]: ${t.name}`);
}
console.log(`\nALL ${passed}/${tests.length} REAL V8 ICU DST & DATELINE PROOFS PASSED 100%!`);
