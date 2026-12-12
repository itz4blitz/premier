// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const [seconds = 5, rate = 4, concurrency = 16] = process.argv.slice(2).map(Number);
for (const v of [seconds, rate, concurrency]) assert.ok(Number.isSafeInteger(v) && v > 0);
assert.ok(seconds <= 1800 && rate <= 100 && concurrency <= 64 && seconds * rate <= 30000);
const remote = process.env.DRILL_URL;
const token = remote ? process.env.DRILL_TOKEN : randomBytes(32).toString("hex");
assert.ok(token && token.length >= 32);
if (remote) assert.match(remote, /^https:\/\/premier-drill-[a-f0-9]+\.[a-z0-9-]+\.workers\.dev$/);
const run = randomBytes(6).toString("hex");
let local: Miniflare | undefined;
async function fixture() {
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "drill-worker.ts")], bundle: true, format: "esm", target: "esnext",
    platform: "neutral", external: ["node:*", "cloudflare:*"], write: false,
  });
  return new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "drill.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    bindings: { DRILL_DIGEST: createHash("sha256").update(token!).digest("hex") },
    durableObjects: { DEMO_CELL: { className: "DrillCell", useSQLite: true }, RECEIPTS: { className: "Receipts", useSQLite: true } },
  }));
}

async function post(cell: string, action: string, input: object | string, expected = 200) {
  const url = (remote ?? "https://fixture") + "/" + action;
  const init = {
    method: "POST", redirect: "error" as const, signal: AbortSignal.timeout(20000),
    headers: { authorization: token!, "x-drill-cell": run + "-" + cell },
    body: typeof input === "string" ? input : JSON.stringify(input),
  };
  const response = local ? await local.dispatchFetch(url, init) : await fetch(url, init);
  const text = await response.text();
  assert.equal(response.status, expected, action + " HTTP " + response.status + " " + text.slice(0, 120));
  return expected !== 200 || action === "backup" ? text : JSON.parse(text);
}
async function park(cell: string, orderId: string) {
  const p = await post(cell, "start", { sessionId: cell, kind: "approval", orderId, amountCents: 12000 });
  assert.equal(p.session, cell);
  assert.equal(p.wait, "WaitEvent");
  assert.ok(p.plan && p.once && p.keys.length === 2 && p.hold.receipt && !p.hold.duplicate);
  return p;
}
async function finish(cell: string, p: any, orderId: string, approved: boolean, large: boolean) {
  const r = await post(cell, "event", { sessionId: cell, executionId: p.id, approved,
    approver: large ? "x".repeat(32768) : "agent" });
  assert.equal(r.session, cell);
  assert.equal(r.id, p.id);
  assert.equal(r.plan, p.plan);
  assert.deepEqual(r.keys.slice(0, 2), p.keys);
  assert.ok(r.once && r.hold.duplicate && r.hold.receipt === p.hold.receipt);
  assert.equal(r.status, approved ? "COMPLETED" : "FAILED");
  if (approved) {
    assert.equal(r.keys.length, 3);
    assert.equal(r.result.orderId, orderId);
    assert.equal(r.result.approvedBy.length, large ? 32768 : 5);
  } else {
    assert.equal(r.keys.length, 2);
    assert.deepEqual(r.rollback, ["compensate:risk-check", "compensate:hold-funds"]);
  }
  return r.providerMs as number;
}

async function failover() {
  const p = await park("source", "restore");
  const dir = mkdtempSync(join(tmpdir(), "premier-drill-"));
  try {
    const file = join(dir, "parked.json");
    const started = performance.now();
    writeFileSync(file, await post("source", "backup", {}), { flag: "wx" });
    const image = readFileSync(file, "utf8");
    await post("source", "event", { executionId: p.id, approved: true }, 409);
    await post("target", "restore", image + " ", 409);
    assert.equal((await post("target", "restore", image)).restored, 1);
    await post("target", "restore", image, 409);
    await finish("target", p, "restore", true, false);
    return { bytes: Buffer.byteLength(image), drillMs: Math.round(performance.now() - started), plan: p.plan };
  } finally {
    rmSync(join(dir, "parked.json"), { force: true });
    rmdirSync(dir);
  }
}

type Sample = { cell: string; queue: number; park: number; resume: number; provider: number; total: number; large: boolean };
function summary(rows: Sample[]) {
  const metric = (key: "queue" | "park" | "resume" | "provider" | "total") => {
    const xs = rows.map(r => r[key]).sort((a, b) => a - b);
    const pct = (p: number) => Number(xs[Math.ceil(p * xs.length) - 1].toFixed(2));
    return { p50: pct(.5), p95: pct(.95), p99: pct(.99), max: pct(1) };
  };
  return { n: rows.length, queue: metric("queue"), park: metric("park"), resume: metric("resume"),
    receiptRoundTrip: metric("provider"), total: metric("total") };
}

async function load() {
  const rows: Sample[] = [];
  let next = 0;
  const start = performance.now();
  const count = seconds * rate;
  // Compute arrivals independently of completion. Retain schedule debt when all slots are occupied.
  async function lane() {
    while (next < count) {
      const i = next++;
      const due = start + 1000 * i / rate;
      const wait = due - performance.now();
      if (wait > 0) await delay(wait);
      const cell = i % 2 === 0 ? "busy" : "quiet" + (Math.floor(i / 2) % 7);
      const order = run + "-" + i;
      const large = i % 11 === 0;
      const sent = performance.now();
      const p = await park(cell, order);
      const mid = performance.now();
      const provider = await finish(cell, p, order, i % 3 !== 0, large);
      const end = performance.now();
      rows.push({ cell, queue: Math.max(0, sent - due), park: mid - sent, resume: end - mid,
        provider, total: end - due, large });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, lane));
  assert.equal(rows.length, count);
  const byCell = Object.groupBy(rows, row => row.cell);
  return { seconds, rate, concurrency, elapsedMs: Math.round(performance.now() - start), all: summary(rows),
    large: summary(rows.filter(r => r.large)),
    cells: Object.fromEntries(Object.entries(byCell).map(([cell, samples]) => [cell, summary(samples!)])) };
}

async function fairness() {
  let regular = 0;
  let turns = 0;
  for (let batch = 0; batch < 20; batch++) {
    for (const tenant of await post("pool", "grants", {})) {
      assert.ok(tenant === "fast" || tenant === "regular");
      if (tenant === "regular") regular++;
      assert.ok(Math.abs(regular - ++turns / 4) <= 1, "Weighted queue exceeded one grant of drift");
    }
  }
  assert.equal(turns, 400);
  assert.equal(regular, 100);
  return { regular, fast: turns - regular };
}

try {
  if (!remote) local = await fixture();
  const recovery = await failover();
  console.error("Verified independent restore", recovery);
  const grants = await fairness();
  console.error("Verified shared queue", grants);
  console.log(JSON.stringify({ hosted: !!remote, recovery, grants, load: await load() }, null, 2));
} finally {
  await local?.dispose();
}
