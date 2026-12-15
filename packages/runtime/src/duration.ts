// SPDX-License-Identifier: MIT OR Apache-2.0
export function parseDurationMs(d: string | number): number {
  const m = typeof d === "string" && /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(d.trim());
  const ms = typeof d === "number" ? d : m ? Math.round(+m[1] * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as "ms"]) : NaN;
  if (!(ms >= 0 && ms < Infinity)) throw Object.assign(new Error(`Invalid Premier duration: ${String(d)}`), { code: "PREMIER_E_INVALID_DURATION" });
  return ms;
}
