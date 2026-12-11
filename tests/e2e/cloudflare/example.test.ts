// SPDX-License-Identifier: MIT OR Apache-2.0
// The example's Cloudflare config against the schema of the installed `cf` CLI, and its cell on the real storage shape.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitCloudflareConfig } from "../../../packages/cli/src/index.ts";
import workerDefault, { RefundCell } from "../../../examples/ai-approval-agent/src/worker.ts";
import { createNamespace, createWorkerdShapedState, fireAlarms, signedRpc } from "./helpers.ts";

const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "examples", "ai-approval-agent");
// `cf` is the example's own devDependency; @cloudflare/config is what `cf/config` re-exports and validates with.
const CF = fs.realpathSync(path.join(EXAMPLE, "node_modules", "cf"));
const fileUrl = (...parts: string[]) => pathToFileURL(path.join(...parts)).href;

test("F6: examples/ai-approval-agent/cloudflare.config.ts validates against the installed @cloudflare/config schema", async () => {
  // The file itself, unmodified, through the loader the cf CLI uses: it resolves the `cf-worker` import and throws if the schema rejects the config.
  const { loadAndParseConfig } = (await import(fileUrl(CF, "..", "@cloudflare", "config", "dist", "index.mjs"))) as {
    loadAndParseConfig(file: string, ctx: { mode: string }): Promise<{ config: { worker: Record<string, any> } }>;
  };
  const { worker } = (await loadAndParseConfig(path.join(EXAMPLE, "cloudflare.config.ts"), { mode: "production" })).config;

  assert.equal(path.resolve(worker.entrypoint), path.join(EXAMPLE, "src", "worker.ts"));
  assert.deepEqual(Object.keys(worker.exports), ["RefundCell"], "the Durable Object class the worker module exports");
  assert.equal(worker.exports.RefundCell.storage, "sqlite");
  assert.equal(typeof RefundCell, "function");
  assert.equal(worker.env.REFUND_CELL.exportName, "RefundCell");
  assert.equal(worker.env.REFUND_CELL.worker, worker.name);
  assert.ok(worker.compatibilityFlags.includes("nodejs_compat"));
  assert.ok(worker.compatibilityFlags.includes("webcrypto_modern_algorithms"));

  // Also verify emitCloudflareConfig() output with top-level containers validates against @cloudflare/config@1.0.0!
  const tmpCfg = path.join(EXAMPLE, ".tmp-emitted-cloudflare.config.ts");
  fs.writeFileSync(
    tmpCfg,
    emitCloudflareConfig({
      name: "emitted-test-worker",
      entrypoint: "./src/worker.ts",
      cells: [{ binding: "REFUND_CELL", className: "RefundCell" }],
      containers: [{ name: "sandbox", schedulingPolicy: "durable-object" }],
    }),
  );
  try {
    const parsed = (await loadAndParseConfig(tmpCfg, { mode: "production" })).config as {
      worker: Record<string, any>;
      containers?: Array<Record<string, any>>;
    };
    assert.equal(parsed.worker.name, "emitted-test-worker");
    assert.ok(parsed.worker.compatibilityFlags.includes("nodejs_compat"));
    assert.ok(parsed.worker.compatibilityFlags.includes("webcrypto_modern_algorithms"));
    assert.equal(parsed.containers?.length, 1);
    assert.equal(parsed.containers?.[0].name, "sandbox");
    assert.equal(parsed.containers?.[0].schedulingPolicy, "durable-object");
  } finally {
    fs.rmSync(tmpCfg, { force: true });
  }
});

test("example worker: its cell serves signed RPC on the real storage shape and wakes its sleep from the one alarm", async () => {
  const state = createWorkerdShapedState("demo");
  const key = "example-test-hmac-key-0123456789";
  const cell = new RefundCell(state, { PREMIER_RPC_KEY: key, STRIPE_KEY: "sk_test_example_key_123" });
  const send = async (method: string, args: unknown) => {
    const res = await cell.fetch(await signedRpc([{ id: 1, method, args }], { cellId: "demo", kid: "k1", secret: key, tsMs: Date.now() }));
    assert.equal(res.status, 200, await res.clone().text());
    const [item] = (await res.json()) as Array<{ ok: boolean; result: any; error?: unknown }>;
    assert.equal(item.ok, true, JSON.stringify(item.error));
    return item.result;
  };

  // Without the key the same request is refused.
  const unsigned = await cell.fetch(
    new Request("https://app.example/_premier/rpc", { method: "POST", body: JSON.stringify([{ id: 1, method: "premier.status", args: { executionId: "x" } }]) }),
  );
  assert.equal(unsigned.status, 401);

  const started = await send("premier.start", {
    executionId: "refund:ord_1",
    workflow: "refund-agent",
    input: { orderId: "ord_1", amountCents: 4900, reason: "Damaged box", coolingOffMs: 60_000 },
  });
  assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);
  assert.equal(state.alarmAtMs, started.wakeAtMs, "the approval timeout is the cell's alarm");

  const approved = await send("premier.deliverEvent", { executionId: "refund:ord_1", eventName: "manager-approval", payload: { approved: true, managerId: "mgr_1" } });
  assert.deepEqual([approved.status, approved.waitKind], ["RUNNING", "Sleep"]);
  assert.equal(state.alarmAtMs, approved.wakeAtMs, "the alarm moved to the cooling-off sleep");

  // The cell runs on the real clock; hand it the alarm as the platform would once the time has come.
  const realNow = Date.now;
  Date.now = () => approved.wakeAtMs;
  try {
    await fireAlarms(state, cell, { nowMs: approved.wakeAtMs }, approved.wakeAtMs);
  } finally {
    Date.now = realNow;
  }
  const done = await send("premier.status", { executionId: "refund:ord_1" });
  assert.equal(done.status, "COMPLETED");
  assert.deepEqual([done.result.status, done.result.holdId], ["refunded", "hold_ord_1_4900"]);
  assert.equal(state.alarmAtMs, approved.wakeAtMs + 30 * 24 * 60 * 60 * 1000 + 1, "only the 30-day retention GC alarm remains");
});

test("RPC-4: example worker rejects unsigned non-POST /_premier/rpc without creating a Durable Object", async () => {
  const key = "example-test-hmac-key-0123456789";
  const ns = createNamespace((name) => new RefundCell(createWorkerdShapedState(name), { PREMIER_RPC_KEY: key }));
  for (const method of ["GET", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
    const res = await workerDefault.fetch(
      new Request("https://app.example/_premier/rpc", { method, headers: { "x-premier-cell": `attacker-${method}` } }),
      { REFUND_CELL: ns, PREMIER_RPC_KEY: key },
    );
    assert.equal(res.status, 404, `${method} /_premier/rpc must 404`);
  }
  assert.equal(ns.cells.size, 0, "no Durable Object was instantiated");
});
