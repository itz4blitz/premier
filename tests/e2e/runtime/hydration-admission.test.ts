// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { encode } from "../../../packages/cde/src/index.ts";
import { createInMemoryBlobStore, createR2BlobStore, IsolateMemoryLeaseTable, spillIfNeeded } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const encryption = {
  jurisdiction: "global" as const, cellId: "a".repeat(32), bucketName: "PREMIER_BLOBS",
  activeKid: 1, keys: { 1: new Uint8Array(32).fill(7) },
};

test("R2 size metadata rejects a larger object before reading its body", async () => {
  let reads = 0;
  const r2 = createR2BlobStore({
    put: async () => {},
    delete: async () => {},
    get: async () => ({ size: 10_000, arrayBuffer: async () => { reads++; return new ArrayBuffer(10_000); } }),
  });
  const { noop } = await load('export const noop = premier.durable({ name: "noop" }, async (ctx) => 1);');
  const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 2048 });
  const rt = await createTestRuntime({ blobStore: r2, memoryLeaseTable: leases });
  rt.runtime.startExecution("run", noop, {});
  const ptr = await spillIfNeeded(encode("x".repeat(700), "STORAGE_LOCAL"), r2, { thresholdBytes: 100, executionId: "run" });
  rt.storage.run("UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?", [ptr]);
  await assert.rejects(rt.runtime.getExecutionStateAsync("run"), { code: "PREMIER_E_SPILLOVER_INTEGRITY" });
  assert.equal(reads, 0);
  assert.equal(leases.totalBytes(), 0);
  rt.close();
});

for (const encrypted of [false, true]) {
  test(`${encrypted ? "encrypted" : "legacy"} result admission precedes GET and releases failed and successful reads`, async () => {
    const { noop } = await load('export const noop = premier.durable({ name: "noop" }, async (ctx) => 1);');
    const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 2048, maxIsolateBytes: 2048 });
    const blobStore = createInMemoryBlobStore();
    const enc = encrypted ? encryption : undefined;
    const rt = await createTestRuntime({ doId: "cell", blobStore, spilloverEncryption: enc, memoryLeaseTable: leases });
    rt.runtime.startExecution("run", noop, {});
    const storeResult = async (n: number) => {
      const raw = encode("x".repeat(n), "STORAGE_LOCAL");
      const ptr = await spillIfNeeded(raw, blobStore, { thresholdBytes: 100, executionId: "run", encryption: enc });
      rt.storage.run("UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?", [ptr]);
      return raw.byteLength;
    };
    const get = blobStore.get;
    const admitted: number[] = [];
    let fail = true;
    blobStore.get = async (key) => {
      admitted.push(leases.doBytes("cell"));
      if (fail) throw new Error("GET failed");
      return get(key);
    };
    const read = () => rt.runtime.getExecutionStateAsync("run");
    await storeResult(1200);
    await assert.rejects(read(), { code: "PREMIER_E_MEMORY_LIMIT_EXCEEDED" });
    const size = await storeResult(700);
    const releaseOther = leases.acquireLease("other", Symbol(), 900, rt.clock.now());
    assert.ok(releaseOther);
    await assert.rejects(read(), { code: "PREMIER_E_MEMORY_BUDGET_EXCEEDED" });
    assert.deepEqual(admitted, []);
    releaseOther();
    await assert.rejects(read(), /GET failed/);
    assert.equal(leases.totalBytes(), 0);
    fail = false;
    assert.equal((await read())?.result, "x".repeat(700));
    assert.deepEqual(admitted, [size * 2, size * 2]);
    assert.equal(leases.totalBytes(), 0);
    rt.close();
  });
}

test("legacy compressed reads grow the lease while inflating and release it on contention", async () => {
  const { noop } = await load('export const noop = premier.durable({ name: "noop" }, async (ctx) => 1);');
  const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 256_000, maxIsolateBytes: 256_000 });
  const blobStore = createInMemoryBlobStore();
  const rt = await createTestRuntime({ memoryLeaseTable: leases, blobStore });
  rt.runtime.startExecution("run", noop, {});
  const value = "x".repeat(100_000);
  const ptr = await spillIfNeeded(encode(value, "STORAGE_LOCAL"), blobStore, { thresholdBytes: 10, executionId: "run", compress: true });
  rt.storage.run("UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?", [ptr]);
  const other = leases.acquireLease("other", Symbol(), 150_000, rt.clock.now());
  assert.ok(other);
  await assert.rejects(rt.runtime.getExecutionStateAsync("run"), { code: "PREMIER_E_MEMORY_BUDGET_EXCEEDED" });
  assert.equal(leases.totalBytes(), 150_000);
  other();
  assert.equal((await rt.runtime.getExecutionStateAsync("run"))?.result, value);
  assert.equal(leases.totalBytes(), 0);
  rt.close();
});

for (const budget of [2200, 5000]) {
  test(`replayed child results remain charged through the join checkpoint at budget ${budget}`, async () => {
    const { join } = await load(`
      export const join = premier.durable({ name: "join" }, async (ctx) => {
        const results = await ctx.all([
          ctx.step("one", () => "a".repeat(700)),
          ctx.step("two", () => "b".repeat(700)),
          ctx.waitEvent("gate", "go")
        ]);
        return results[0].length + results[1].length;
      });
    `);
    const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: budget });
    const blobStore = createInMemoryBlobStore();
    const rt = await createTestRuntime({ blobStore, spilloverThresholdBytes: 256, memoryLeaseTable: leases });
    const h = await rt.start(join, {});
    assert.equal(h.status()?.waitKind, "Join");
    const put = blobStore.put;
    const sizes: number[] = [];
    blobStore.put = async (...args) => { sizes.push(leases.totalBytes()); await put(...args); };
    await rt.deliverEvent(h, "go", true);
    if (budget === 2200) {
      assert.equal(h.status()?.error?.code, "PREMIER_E_MEMORY_LIMIT_EXCEEDED");
    } else {
      assert.equal(await h.result(), 1400);
      assert.ok(sizes.some((n) => n >= 2800), `active heap at checkpoint: ${sizes}`);
    }
    assert.equal(leases.totalBytes(), 0);
    rt.close();
  });
}
