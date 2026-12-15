// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { signRpcRequest } from "@premierdev/runtime";
import { startNodeHost, type NodeHost, type NodeHostOptions } from "@premierdev/runtime/node-host";
import { createPremierClient, PremierRpcError } from "../../client/src/index.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";

const { Order } = await load(`
  export const Order = premier.durable({ name: "order" }, async (ctx, input: { amount: number }) => {
    const event = await ctx.waitEvent<{ bonus: number }>("approval", "approved");
    await ctx.sleep("pause", "1s");
    return await ctx.step("total", () => input.amount + event.bonus);
  });
`);

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-node-host-"));
  const secret = crypto.randomUUID();
  const options: NodeHostOptions = {
    filename: join(dir, "cell.sqlite"), port: 0, cellId: "orders",
    workflows: [Order], rpcKeyRing: { activeKid: "k1", keys: { k1: secret } },
  };
  const hosts = new Set<NodeHost>();
  t.after(async () => {
    for (const host of hosts) await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    secret,
    filename: options.filename,
    async start(extra: Partial<NodeHostOptions> = {}) {
      const host = await startNodeHost({ ...options, ...extra });
      hosts.add(host);
      return host;
    },
    client(host: NodeHost, cellId = options.cellId) {
      return createPremierClient({
        baseUrl: host.url,
        headers: req => signRpcRequest({ ...req, kid: "k1", secret, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
      });
    },
  };
}

test("Node host applies newFilePageSize only when creating its cell", async t => {
  const { start, filename } = fixture(t);
  const first = await start({ newFilePageSize: 2048 });
  await first.close();
  assert.equal(readFileSync(filename).readUInt16BE(16), 2048);
  const second = await start({ newFilePageSize: 8192 });
  await second.close();
  assert.equal(readFileSync(filename).readUInt16BE(16), 2048);
});

test("Node HTTP restart resumes a signed event and a persisted alarm without inbound traffic", { timeout: 15_000 }, async t => {
  const { start, client } = fixture(t);
  const first = await start();
  assert.equal((await fetch(first.url + "/healthz")).status, 200);
  await assert.rejects(start(), /locked|busy/i);
  const executionId = "order-1";
  const parked = await client(first).call<{ waitKind: string }>("premier.start", [
    { executionId, workflow: "order", input: { amount: 40 } },
  ]);
  assert.equal(parked.waitKind, "WaitEvent");
  await first.close();
  await assert.rejects(start({ cellId: "elsewhere" }), /another Premier cell/);
  const second = await start();
  const delayed = await client(second).call<{ waitKind: string; wakeAtMs: number }>("premier.deliverEvent", [
    { executionId, eventName: "approved", payload: { bonus: 2 } },
  ]);
  assert.equal(delayed.waitKind, "Sleep");
  await second.close();
  const done = Promise.withResolvers<void>();
  const last = await start({
    lifecycleEvents: "all",
    onLifecycleEvent(event) { if (event.type === "execution_completed") done.resolve(); },
  });
  await done.promise;
  assert.ok(Date.now() >= delayed.wakeAtMs);
  const final = await client(last).call<{ status: string; result: number; wakeCount: number }>("premier.status", [{ executionId }]);
  assert.deepEqual([final.status, final.result, final.wakeCount], ["COMPLETED", 42, 3]);
});

test("Node HTTP requires signed RPC for this cell and honors body limits", async t => {
  const { start, client, secret } = fixture(t);
  await assert.rejects(start({ rpcKeyRing: { activeKid: "missing", keys: {} } }), /active RPC/);
  const host = await start({ maxRpcBodyBytes: 1024 });
  const refused = await fetch(host.url + "/_premier/rpc", { method: "POST", body: "[]", headers: { "content-type": "application/json" } });
  assert.equal(refused.status, 401);
  await refused.arrayBuffer();
  await assert.rejects(client(host, "other").call("premier.status", [{ executionId: "x" }]),
    (e: unknown) => e instanceof PremierRpcError && e.status === 401);
  await assert.rejects(client(host).call("premier.start", [{ executionId: "x", workflow: "order", input: "x".repeat(2000) }]),
    (e: unknown) => e instanceof PremierRpcError && e.status === 413);
  const pathname = "/_premier/rpc";
  const body = "x".repeat(2000);
  const headers = await signRpcRequest({ method: "POST", pathname, body, kid: "k1", secret, cellId: "orders", tsMs: Date.now(), nonce: crypto.randomUUID() });
  const chunked = await fetch(host.url + pathname, {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: new Blob([body]).stream(), duplex: "half",
  } as RequestInit);
  assert.equal(chunked.status, 413);
  await chunked.arrayBuffer();
  assert.equal((await fetch(host.url + "/other")).status, 404);
});

test("a pending HTTP request cannot delay an alarm it schedules", { timeout: 10_000 }, async t => {
  const { start, client } = fixture(t);
  const { Nap } = await load(`
    export const Nap = premier.durable({ name: "nap" }, async ctx => {
      await ctx.sleep("pause", "30ms");
      return 42;
    });
  `);
  const done = Promise.withResolvers<void>();
  const host = await start({
    workflows: [Nap],
    lifecycleEvents: "all",
    onLifecycleEvent(event) { if (event.type === "execution_completed") done.resolve(); },
    methods: { async nap(_, runtime) {
      runtime.startExecution("nap", Nap, {});
      await runtime.driveTurn("nap");
      await done.promise;
      return runtime.getExecutionState("nap")?.result;
    } },
  });
  assert.equal(await client(host).call("nap"), 42);
});

test("shutdown drains an in-flight RPC before releasing exclusive ownership", { timeout: 10_000 }, async t => {
  const { start, client } = fixture(t);
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const host = await start({
    methods: { async slow() { began.resolve(); await finish.promise; return 42; } },
  });
  const response = client(host).call("slow");
  await Promise.race([began.promise, response.then(() => assert.fail("expected slow RPC to block"))]);
  const stopped = host.close();
  assert.equal(host.close(), stopped);
  try { await assert.rejects(start(), /locked|busy/i); }
  finally { finish.resolve(); }
  assert.equal(await response, 42);
  await stopped;
  await start();
});
