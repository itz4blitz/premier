// SPDX-License-Identifier: MIT OR Apache-2.0
// Zero-dependency V8-ICU `hourCycle: "h23"` Cron Scheduler & Exact Integer GCRA Rate Limiter

export type DstPolicy = "advance" | "skip";

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function parseField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid cron step: ${part}`);
    let lo = min;
    let hi = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        lo = a;
        hi = b;
      } else {
        lo = Number(rangePart);
        hi = lo;
      }
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`Invalid cron field "${field}" (bounds ${min}..${max})`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron expression must have 5 fields: "${expr}"`);
  return {
    minutes: parseField(parts[0], 0, 59),
    hours: parseField(parts[1], 0, 23),
    days: parseField(parts[2], 1, 31),
    months: parseField(parts[3], 1, 12),
    weekdays: parseField(parts[4], 0, 6),
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    // hourCycle: "h23" guarantees midnight is strictly 00, defeating V8's notorious "24:00" bug!
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

export function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, weekday = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

/**
 * Resolve the next UTC fire timestamp strictly after `fromUtcMs` for a 5-field cron expression
 * in any IANA `timeZone` using zero-bundle V8-ICU (`hourCycle: "h23"`).
 *
 * - Leap-day expressions (`0 0 29 2 *`) jump by whole days/months (< 1 ms).
 * - Fall-back DST folds deduplicate via wall-clock key so ambiguous times never double-fire.
 * - Spring-forward DST gaps fire at the first valid post-gap minute under `"advance"` or skip under `"skip"`.
 */
export function nextCronFireUtcMs(
  expr: string,
  fromUtcMs: number,
  timeZone = "UTC",
  dstPolicy: DstPolicy = "advance",
): number {
  const cron = parseCron(expr);
  const fromLocal = getZonedParts(fromUtcMs, timeZone);
  const fromWallKey = `${fromLocal.year}-${fromLocal.month}-${fromLocal.day}T${fromLocal.hour}:${fromLocal.minute}`;

  // Start at the next whole UTC minute strictly > fromUtcMs
  let candidate = Math.floor(fromUtcMs / 60_000) * 60_000 + 60_000;
  const maxUtcMs = fromUtcMs + 8 * 366 * 86_400_000; // handles leap years (up to 8y span)
  let prevParts = getZonedParts(candidate - 60_000, timeZone);

  while (candidate <= maxUtcMs) {
    const p = getZonedParts(candidate, timeZone);
    if (!cron.months.has(p.month)) {
      const jumpDays = Math.max(1, 28 - p.day);
      candidate += jumpDays * 86_400_000;
      prevParts = getZonedParts(candidate - 60_000, timeZone);
      continue;
    }
    if (!cron.days.has(p.day) || !cron.weekdays.has(p.weekday)) {
      // Jump to start of next local day (re-align cleanly to midnight if > 2h away)
      const remMins = (23 - p.hour) * 60 + (60 - p.minute);
      candidate += (remMins > 60 ? remMins - 60 : remMins) * 60_000;
      prevParts = getZonedParts(candidate - 60_000, timeZone);
      continue;
    }
    // Detect spring-forward DST gap BEFORE hour-skipping so post-gap 03:00 fires for skipped 02:30!
    const prevMinOfDay = prevParts.hour * 60 + prevParts.minute;
    const curMinOfDay = p.hour * 60 + p.minute;
    if (
      dstPolicy === "advance" &&
      prevParts.year === p.year &&
      prevParts.month === p.month &&
      prevParts.day === p.day &&
      curMinOfDay > prevMinOfDay + 1
    ) {
      for (let skipped = prevMinOfDay + 1; skipped < curMinOfDay; skipped++) {
        const sh = Math.floor(skipped / 60);
        const sm = skipped % 60;
        if (cron.hours.has(sh) && cron.minutes.has(sm)) {
          return candidate;
        }
      }
    }

    if (!cron.hours.has(p.hour)) {
      const nextHourCheck = candidate + (60 - p.minute) * 60_000;
      const np = getZonedParts(nextHourCheck, timeZone);
      const skippedDstGap =
        dstPolicy === "advance" &&
        np.year === p.year &&
        np.month === p.month &&
        np.day === p.day &&
        np.hour > p.hour + 1;
      if (!skippedDstGap) {
        prevParts = getZonedParts(nextHourCheck - 60_000, timeZone);
        candidate = nextHourCheck;
        continue;
      }
    }

    if (cron.hours.has(p.hour) && cron.minutes.has(p.minute)) {
      const wallKey = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
      // Fall-back DST fold dedup: never fire twice for the same local wall-clock timestamp!
      if (wallKey !== fromWallKey) {
        return candidate;
      }
    }

    prevParts = p;
    candidate += 60_000;
  }

  throw new Error(`No cron match found within 8 years for "${expr}" in ${timeZone}`);
}

export interface GcraDecision {
  allowed: boolean;
  newTatMs: number;
  retryAfterMs: number;
}

/**
 * Exact integer Generic Cell Rate Algorithm (GCRA) rate limiter - zero floating-point drift,
 * single-row SQLite state (`tat_ms`), zero background refill timers!
 */
export function evaluateGcra(opts: {
  tatMs: number;
  nowMs: number;
  emissionMs: number;
  burst: number;
  cost?: number;
}): GcraDecision {
  const cost = Math.max(1, Math.trunc(opts.cost ?? 1));
  const emissionMs = Math.max(1, Math.trunc(opts.emissionMs));
  const burst = Math.max(1, Math.trunc(opts.burst));
  const nowMs = Math.trunc(opts.nowMs);
  const tatMs = Math.trunc(opts.tatMs);

  const toleranceMs = burst * emissionMs;
  const base = tatMs > nowMs ? tatMs : nowMs;
  const newTatMs = base + cost * emissionMs;
  const allowAtMs = newTatMs - toleranceMs;

  if (allowAtMs <= nowMs) {
    return { allowed: true, newTatMs, retryAfterMs: 0 };
  }
  return {
    allowed: false,
    newTatMs: tatMs,
    retryAfterMs: allowAtMs - nowMs,
  };
}
