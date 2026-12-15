// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { encode } from "../../../packages/cde/src/index.ts";
import { createInMemoryBlobStore, createR2BlobStore, IsolateMemoryLeaseTable, spillIfNeeded } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const encryption = {
  jurisdiction: "global" as const, cellId: "a".repeat(32), bucketName: "PREMIER_BLOBS",
  activeKid: 1, keys: { 1: new Uint8Array(32).fill(7) },
};

test("repeated evictions use a bounded number of async context keys", async t => {
  const { hold } = await load(`
    export const hold = premier.durable({ name: "hold" }, async ctx => {
      const value = await ctx.waitEvent("gate", "go");
      return await ctx.step("read", () => value);
    });
  `);
  // Inspect public run receivers instead of depending on Node internals or a timing limit.
  const runs = t.mock.method(AsyncLocalStorage.prototype, "run");
  const keys = new Set<unknown>();
  for (let i = 0; i < 6; i++) {
    const rt = await createTestRuntime();
    try {
      const h = await rt.start(hold, {}, { executionId: "same" });
      await rt.simulateEviction(h);
      await rt.deliverEvent(h, "go", i);
      assert.equal(await h.result(), i);
    } finally { rt.close(); }
    for (const call of runs.mock.calls) {
      const scope = call.arguments[0] as { executionId?: string } | undefined;
      if (scope?.executionId === "same") keys.add(call.this);
    }
    runs.mock.resetCalls();
    assert.equal(keys.size, 1);
  }
});

test("reading another cell with the same execution ID releases only that cell's leases", async t => {
  const outer = new IsolateMemoryLeaseTable();
  const inner = new IsolateMemoryLeaseTable();
  const a = await createTestRuntime({ memoryLeaseTable: outer });
  const b = await createTestRuntime({ memoryLeaseTable: inner, blobStore: createInMemoryBlobStore(), spilloverThresholdBytes: 256 });
  t.after(() => { a.close(); b.close(); });
  const { read, write } = await load(`
    export const write = premier.durable({ name: "write" }, async ctx => {
      return await ctx.step("big", () => "x".repeat(8192));
    });
    export const read = premier.durable({ name: "read" }, async ctx => {
      return await ctx.step("fetch", () => fetchOther());
    });
  `, {
    async fetchOther() {
      const held = outer.totalBytes();
      assert.ok(held > 0);
      const state = await b.runtime.getExecutionStateAsync("same");
      assert.equal(inner.totalBytes(), 0, "the unrelated read must be released before the step returns");
      assert.equal(outer.totalBytes(), held);
      return (state!.result as string).length;
    },
  });
  await b.start(write, {}, { executionId: "same" });
  const h = await a.start(read, {}, { executionId: "same" });
  assert.equal(await h.result(), 8192);
  assert.equal(outer.totalBytes(), 0);
  assert.equal(inner.totalBytes(), 0);
});

test("polling reads one snapshot without fetching the input or live slots", async t => {
  const { receive } = await load(`
    export const receive = premier.durable({ name: "receive" }, async (ctx, input: string) => {
      await ctx.waitEvent("gate", "go");
      return input.length;
    });
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(receive, "x".repeat(8192));
  for (const parked of [true, false]) {
    if (!parked) await rt.deliverEvent(h, "go", {});
    const before = rt.storage.sqlLog.length;
    const state = await rt.runtime.getExecutionStateAsync(h.executionId);
    const queries = rt.storage.sqlLog.slice(before);
    assert.deepEqual(state, h.status());
    assert.equal(state?.waitKind, parked ? "WaitEvent" : null);
    assert.equal(state?.result, parked ? undefined : 8192);
    assert.equal(queries.length, 1);
    assert.doesNotMatch(queries[0]!, /\*|input_cde|slots_cde/i);
  }
});

for (const mode of ["parked", "buffered", "child", "buffered child"]) {
  const buffered = mode.startsWith("buffered");
  for (const contention of [false, true]) {
    test(`event admission: ${mode} wait under ${contention ? "contention" : "a hard cap"}`, async t => {
      const { receive } = await load(`
        export const receive = premier.durable({ name: "receive" }, async (ctx) => {
          ${buffered ? 'await ctx.sleep("delay", "1s");' : ""}
          ${mode.endsWith("child")
            ? 'const values = await ctx.all([ctx.waitEvent<string>("gate", "go")]); return values[0].length;'
            : 'const value = await ctx.waitEvent<string>("gate", "go"); return value.length;'}
        });
      `);
      const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 1024, maxIsolateBytes: 1024 });
      const rt = await createTestRuntime({ memoryLeaseTable: leases, maxExecutionSteps: 2 });
      t.after(() => rt.close());
      const h = await rt.start(receive, {});
      await rt.simulateEviction(h);
      const payload = "x".repeat(contention ? 300 : 9000);
      rt.runtime.deliverEvent(h.executionId, "go", payload);
      const consumed = () => rt.storage.get("SELECT consumed FROM _premier_events")?.consumed;
      const drive = () => buffered ? rt.clock.advance(1000) : rt.runtime.driveTurn(h.executionId);
      if (contention) {
        const release = leases.acquireLease("other", Symbol(), 600, rt.clock.now());
        assert.ok(release);
        if (buffered) await drive(); // alarms defer contended turns
        else await assert.rejects(drive(), { code: "PREMIER_E_MEMORY_BUDGET_EXCEEDED" });
        assert.equal(consumed(), 0);
        assert.equal(leases.totalBytes(), 600);
        release();
        await rt.clock.advance(1001);
        assert.equal(await h.result(), payload.length);
        assert.equal(consumed(), 1);
        assert.equal(rt.storage.get("SELECT total_steps FROM _premier_executions")?.total_steps, buffered ? 2 : 1);
      } else {
        await drive();
        assert.equal(h.status()?.error?.code, "PREMIER_E_MEMORY_LIMIT_EXCEEDED");
        assert.equal(consumed(), 0);
      }
      assert.equal(leases.totalBytes(), 0);
    });
  }
}

test("an event delivered while the root checkpoint is uploading cannot strand an untimed wait", async t => {
  const { receive } = await load(`
    export const receive = premier.durable({ name: "receive" }, async ctx => {
      const data = "x".repeat(1024);
      const value = await ctx.waitEvent("gate", "go");
      return [data.length, value];
    });
  `);
  const blobStore = createInMemoryBlobStore();
  const rt = await createTestRuntime({ blobStore, spilloverThresholdBytes: 256, maxExecutionSteps: 1 });
  t.after(() => rt.close());
  const put = blobStore.put;
  let delivered = false;
  blobStore.put = async (...args) => {
    if (!delivered) {
      delivered = true;
      rt.runtime.deliverEvent("upload", "go", 42);
    }
    await put(...args);
  };
  const h = await rt.start(receive, {}, { executionId: "upload" });
  assert.ok(delivered);
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), [1024, 42]);
  assert.equal(rt.storage.get("SELECT consumed FROM _premier_events")?.consumed, 1);
});

for (const buffered of [false, true]) {
  test(`cancellation during a ${buffered ? "buffered" : "parked"} event checkpoint leaves the event unconsumed`, async t => {
    const { receive } = await load(`
      export const receive = premier.durable({ name: "receive" }, async ctx => {
        ${buffered ? 'await ctx.sleep("delay", "1s");' : ""}
        const message = await ctx.waitEvent<string>("gate", "go");
        return message.length;
      });
    `);
    const blobStore = createInMemoryBlobStore();
    const rt = await createTestRuntime({ blobStore, spilloverThresholdBytes: 256 });
    t.after(() => rt.close());
    const h = await rt.start(receive, {});
    const put = blobStore.put;
    blobStore.put = async (...args) => {
      rt.runtime.requestCancel(h.executionId);
      await put(...args);
    };
    await rt.deliverEvent(h, "go", "x".repeat(900));
    if (buffered) await rt.clock.advance(1000);
    assert.equal(h.status()?.status, "CANCELLED");
    assert.equal(rt.storage.get("SELECT consumed FROM _premier_events")?.consumed, 0);
  });
}

test("a failed parallel wait releases sibling events when the combined values exceed the cap", async t => {
  const { join } = await load(`
    export const join = premier.durable({ name: "join" }, async ctx => {
      await ctx.all([ctx.waitEvent("first", "a"), ctx.waitEvent("second", "b")]);
    });
  `);
  const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 1024 });
  const rt = await createTestRuntime({ memoryLeaseTable: leases });
  t.after(() => rt.close());
  const h = await rt.start(join, {});
  rt.runtime.deliverEvent(h.executionId, "a", "x".repeat(300));
  rt.runtime.deliverEvent(h.executionId, "b", "y".repeat(300));
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.error?.code, "PREMIER_E_MEMORY_LIMIT_EXCEEDED");
  assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [0, 0]);
  assert.equal(leases.totalBytes(), 0);
});

test("contention loading a compensation receipt preserves the last undo attempt across eviction", async t => {
  const refunds: string[] = [];
  const { pay } = await load(`
    export const pay = premier.durable({ name: "pay" }, async ctx => {
      await ctx.step("charge", {
        run: () => "x".repeat(700),
        compensate: receipt => { refunds.push(receipt); },
      });
      await ctx.waitEvent("gate", "go");
    });
  `, { refunds });
  const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 2048, maxIsolateBytes: 2048 });
  const rt = await createTestRuntime({ memoryLeaseTable: leases, maxCompensationAttempts: 1 });
  t.after(() => rt.close());
  const h = await rt.start(pay, {});
  assert.equal(h.status()?.waitKind, "WaitEvent");
  const release = leases.acquireLease("other", Symbol(), 900, rt.clock.now());
  assert.ok(release);
  await assert.rejects(rt.cancel(h), { code: "PREMIER_E_MEMORY_BUDGET_EXCEEDED" });
  assert.deepEqual(refunds, []);
  assert.equal(rt.storage.get("SELECT attempts FROM _premier_compensations")?.attempts, 0);
  assert.equal(leases.totalBytes(), 900);
  release();
  await rt.simulateEviction(h);
  await rt.clock.advance(1001);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(refunds, ["x".repeat(700)]);
  assert.equal(leases.totalBytes(), 0);
});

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
