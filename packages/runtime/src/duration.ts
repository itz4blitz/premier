// SPDX-License-Identifier: MIT OR Apache-2.0
export function parseDurationMs(d: string | number): number {
  let ms = Number.NaN;
  if (typeof d === "number") ms = d;
  else if (typeof d === "string") {
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(d).trim());
    if (m) ms = Math.round(Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2]]);
  }
  if (!Number.isFinite(ms) || ms < 0) throw Object.assign(new Error(`Invalid Premier duration: ${String(d)}`), { code: "PREMIER_E_INVALID_DURATION" });
  return ms;
}
