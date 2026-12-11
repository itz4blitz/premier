// SPDX-License-Identifier: MIT OR Apache-2.0
// Cron next-fire-time in any IANA time zone (Intl only, no dependency) and an integer GCRA rate limiter.

export type DstPolicy = "advance" | "skip";

/** What `parseCron` returns and `nextCronFireUtcMs` also accepts: the allowed values of each of the five fields. */
export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  /** 0 = Sunday .. 6 = Saturday (a `7` in the expression is stored as 0). */
  weekdays: Set<number>;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function parseField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    // `*`, `n`, `a-b`, each with an optional `/step`. Names (MON, JAN) are not supported.
    const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Invalid cron field "${field}"`);
    const step = m[3] === undefined ? 1 : Number(m[3]);
    if (step <= 0) throw new Error(`Invalid cron step: ${part}`);
    const lo = m[1] === undefined ? min : Number(m[1]);
    // `5/15` runs from 5 to the end of the field, as in standard cron.
    const hi = m[2] !== undefined ? Number(m[2]) : m[1] === undefined || m[3] !== undefined ? max : lo;
    if (lo < min || hi > max || lo > hi) throw new Error(`Invalid cron field "${field}" (bounds ${min}..${max})`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse a 5-field cron expression (minute hour day-of-month month day-of-week). Throws on anything it cannot mean. */
export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron expression must have 5 fields: "${expr}"`);
  return {
    minutes: parseField(parts[0], 0, 59),
    hours: parseField(parts[1], 0, 23),
    days: parseField(parts[2], 1, 31),
    months: parseField(parts[3], 1, 12),
    weekdays: new Set([...parseField(parts[4], 0, 7)].map((d) => d % 7).sort((x, y) => x - y)),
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

const MAX_FORMATTER_CACHE = 256;
const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const key = timeZone.trim().toLowerCase();
  let fmt = FORMATTER_CACHE.get(key);
  if (fmt) {
    FORMATTER_CACHE.delete(key);
    FORMATTER_CACHE.set(key, fmt);
    return fmt;
  }
  // hourCycle "h23": midnight is 00, never 24.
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
  if (FORMATTER_CACHE.size >= MAX_FORMATTER_CACHE) {
    const oldest = FORMATTER_CACHE.keys().next().value;
    if (oldest !== undefined) FORMATTER_CACHE.delete(oldest);
  }
  FORMATTER_CACHE.set(key, fmt);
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

/** How far the zone's wall clock is ahead of UTC at this instant, in milliseconds. */
function offsetMs(utcMs: number, timeZone: string): number {
  const p = getZonedParts(utcMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(utcMs / 60_000) * 60_000;
}

/** The instant a wall-clock minute happens in a zone: the first one if it happens twice, per `dstPolicy` if it never does. */
function wallToUtcMs(wallMs: number, timeZone: string, dstPolicy: DstPolicy): number | null {
  // A day either side brackets any clock change near this wall time.
  const before = offsetMs(wallMs - 86_400_000, timeZone);
  const after = offsetMs(wallMs + 86_400_000, timeZone);
  for (const off of [Math.max(before, after), Math.min(before, after)]) {
    if (offsetMs(wallMs - off, timeZone) === off) return wallMs - off;
  }
  if (dstPolicy === "skip") return null;
  // The clocks jumped over this minute: find the instant of the jump.
  let lo = wallMs - after;
  let hi = wallMs - before;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (offsetMs(mid, timeZone) === after) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The next UTC time, strictly after `fromUtcMs`, at which a 5-field cron expression (or a `parseCron` result) fires in `timeZone`.
 *
 * - Day-of-month and day-of-week: when both are restricted, a day matching either one fires (standard cron); otherwise both must match.
 * - A wall-clock time that happens twice when clocks go back fires once, the first time.
 * - A wall-clock time that clocks jump over fires at the instant of the jump under `"advance"`, and not at all that day under `"skip"`.
 */
export function nextCronFireUtcMs(
  expr: string | ParsedCron,
  fromUtcMs: number,
  timeZone = "UTC",
  dstPolicy: DstPolicy = "advance",
): number {
  const cron = typeof expr === "string" ? parseCron(expr) : expr;
  const hours = [...cron.hours].sort((x, y) => x - y);
  const minutes = [...cron.minutes].sort((x, y) => x - y);
  const eitherDay = cron.days.size < 31 && cron.weekdays.size < 7;
  const from = getZonedParts(fromUtcMs, timeZone);
  const fromMinuteOfDay = from.hour * 60 + from.minute;

  // Walk the zone's calendar days (as UTC dates, which have no clock changes); 8 years reaches the next 29 February from anywhere.
  let dayMs = Date.UTC(from.year, from.month - 1, from.day);
  for (let i = 0; i < 8 * 366; i++, dayMs += 86_400_000) {
    const date = new Date(dayMs);
    if (!cron.months.has(date.getUTCMonth() + 1)) continue;
    const dom = cron.days.has(date.getUTCDate());
    const dow = cron.weekdays.has(date.getUTCDay());
    if (eitherDay ? !dom && !dow : !dom || !dow) continue;
    for (const h of hours) {
      for (const m of minutes) {
        if (i === 0 && h * 60 + m < fromMinuteOfDay) continue;
        const at = wallToUtcMs(dayMs + (h * 60 + m) * 60_000, timeZone, dstPolicy);
        if (at !== null && at > fromUtcMs) return at;
      }
    }
  }
  throw new Error(`No cron match within 8 years in ${timeZone}`);
}

export interface GcraDecision {
  allowed: boolean;
  newTatMs: number;
  retryAfterMs: number;
}

/**
 * Generic Cell Rate Algorithm in whole milliseconds. The only state is `tatMs` (the theoretical arrival time):
 * store `newTatMs` when the call is allowed, and pass it back in next time.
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
