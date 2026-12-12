// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createMockCloudflareDoState, createTestRuntime } from "../../testing/src/index.ts";
import { premier } from "@premierdev/core";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { ensureRuntimeSchema } from "../src/schema.ts";
import { PremierCellRuntime } from "../src/index.ts";
import { VersionRegistry, readVersionInventory, decodeVersionPresence, VersionPool } from "../src/versions.ts";
import { generateSigningKeyPair, sha256Hex, signManifest } from "../src/crypto.ts";
import { OutboxInboxEngine } from "../src/flow-control.ts";

const v1 = "sha256:" + "a".repeat(64);
const v2 = "sha256:" + "b".repeat(64);
function setup(t: test.TestContext) {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  ensureRuntimeSchema(storage);
  let now = 1000;
  const clock = { now: () => now };
  const start = (id: string, hash = v1) => storage.run(`INSERT INTO _premier_executions
    (execution_id,durable_name,bundle_hash,created_at_ms,updated_at_ms) VALUES (?,'orders',?,1,1)`, [id, hash]);
  const finish = (id: string) => storage.run("UPDATE _premier_executions SET status='COMPLETED' WHERE execution_id=?", [id]);
  return { storage, clock, start, finish, at: (time: number) => { now = time; } };
}

test("drain survives eviction, blocks new starts, and requires both zero live references and twice the sync interval", t => {
  const { storage, start, finish, clock, at } = setup(t);
  start("sleep");
  assert.equal(readVersionInventory(storage)[0].references.executions, 1);
  const versions = new VersionRegistry({ storage, clock, syncIntervalMs: 45_000 });
  assert.throws(() => versions.prune(v1), /DRAIN/);
  assert.equal(versions.drain(v1).retireAfterMs, 91000);
  const cold = new VersionRegistry({ storage, clock });
  assert.throws(() => start("late"), /DRAIN/);
  assert.throws(() => cold.prune(v1), /GRACE/);
  at(91000);
  assert.throws(() => cold.prune(v1), /REFERENCES/);
  finish("sleep");
  assert.equal(cold.prune(v1).status, "retired");
  assert.throws(() => start("resurrect"), /DRAIN/);
  assert.throws(() => cold.register(v1), /RETIRED/);
  start("new", v2);
  assert.equal(versions.inspect(v2).status, "active");
});

test("each presence edge shares its source transaction and produces one monotone outbox record across restarts", async t => {
  const { storage, start, finish, clock } = setup(t);
  const versions = new VersionRegistry({ storage, clock, cellId: "eu/shop" });
  assert.throws(() => storage.transactionSync(() => { start("abort"); throw new Error("abort"); }), /abort/);
  assert.equal(storage.all("SELECT * FROM _premier_outbox").length, 0);
  start("one");
  start("two");
  finish("one");
  assert.equal(versions.inspect(v1).present, true);
  new VersionRegistry({ storage, clock, cellId: "eu/shop" });
  finish("two");
  const changes: unknown[] = [];
  const engine = new OutboxInboxEngine({ storage, clock, syncAlarm() {} });
  await engine.pumpOutbox(item => { changes.push(decodeVersionPresence(item)); });
  assert.deepEqual(changes, [
    { cellId: "eu/shop", bundleHash: v1, present: true, seq: 1 },
    { cellId: "eu/shop", bundleHash: v1, present: false, seq: 2 },
  ]);
  assert.equal(storage.all("SELECT * FROM _premier_outbox").length, 0);
});

test("pinned deferred rows, failed compensations, child fibers and quarantined outbox rows survive the parent", t => {
  const { storage, start, finish, clock, at } = setup(t);
  const versions = new VersionRegistry({ storage, clock });
  start("one");
  storage.run(`INSERT INTO _premier_fibers (execution_id,fiber_id,status,slots_cde) VALUES ('one','child','WAITING',X'00')`);
  storage.run(`INSERT INTO _premier_compensations (execution_id,fiber_id,label,handler_name,args_cde,status)
    VALUES ('one','child','undo','undo',X'00','FAILED')`);
  storage.run(`INSERT INTO _premier_outbox (idempotency_key,execution_id,target_kind,target_ref,payload_cde,status,available_at_ms)
    VALUES ('msg','one','event','orders',X'00','QUARANTINED_POST_RESTORE',0)`);
  storage.run(`INSERT INTO _premier_schedules (schedule_id,tenant_id,name,kind,spec,target_name,updated_ms)
    VALUES ('deb:1','shop','later',2,'1','orders',1)`);
  versions.pinSchedule("deb:1", v1);
  versions.drain(v1);
  finish("one");
  assert.deepEqual(versions.inspect(v1).references, { executions: 0, fibers: 1, compensations: 1, outbox: 1, schedules: 1 });
  storage.run("DELETE FROM _premier_fibers");
  storage.run("DELETE FROM _premier_compensations");
  storage.run("DELETE FROM _premier_executions");
  storage.run("DELETE FROM _premier_schedules");
  at(70000);
  assert.throws(() => versions.prune(v1), /REFERENCES/);
  storage.run("DELETE FROM _premier_outbox");
  assert.equal(versions.prune(v1).status, "retired");
});

test("migration requests are durable and target a specific registered lens, with no raw frame rewrite", t => {
  const { storage, start, clock } = setup(t);
  const versions = new VersionRegistry({ storage, clock });
  start("old");
  versions.register(v2);
  assert.throws(() => versions.migrate(v1, v2, "v1ToV2"), /DRAIN/);
  versions.drain(v1);
  versions.migrate(v1, v2, "v1ToV2");
  assert.deepEqual(new VersionRegistry({ storage, clock }).inspect(v1).migration, { target: v2, lens: "v1ToV2" });
  assert.equal(storage.get("SELECT bundle_hash FROM _premier_executions")!.bundle_hash, v1);
  assert.throws(() => versions.drain(v2), /MIGRATION/);
  storage.run("INSERT INTO _premier_meta (key,value) VALUES ('op_mode','RESTORED_PAUSED')");
  assert.throws(() => versions.register(v1), /FENCED/);
});

test("regional archive verifies ML-DSA-65 and the exact module before loading, and coalesces same-hash work", async () => {
  const keys = await generateSigningKeyPair();
  const code = new TextEncoder().encode("export default {}");
  const hash = "sha256:" + await sha256Hex(code);
  const manifest = await signManifest({ abiVersion: 1, codeSha256: hash, compatibilityDate: "2026-01-01" },
    { kid: "k", privateKey: keys.privateKey, domain: "premier:bundle:v1" });
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  let tamper = false;
  let loads = 0;
  const eu = { async get(name: string) {
    assert.ok(name.startsWith("bundles/" + hash));
    return name.endsWith(".json") ? bytes : tamper ? code.slice(1) : code;
  } };
  const options = { publicKeys: { k: keys.publicJwk }, stores: { eu }, jurisdiction: "eu" as const,
    loader: { async load(spec: { globalOutbound: null; env: object; modules: Readonly<Record<string,string>> }) {
      assert.equal(spec.globalOutbound, null);
      assert.deepEqual(spec.env, {});
      assert.equal(spec.modules["main.mjs"], "export default {}");
      loads++;
      return { getEntrypoint: () => ({ async fetch() { return new Response("ok"); } }) };
    } } };
  const pool = new VersionPool(options);
  const call = () => pool.fetch(hash, new Request("https://slice.example/"));
  assert.deepEqual(await Promise.all([call(), call()].map(async task => (await task).text())), ["ok", "ok"]);
  assert.equal(loads, 1);
  tamper = true;
  await assert.rejects(new VersionPool(options).fetch(hash, new Request("https://slice.example/")), /HASH/);
  assert.equal(loads, 1);
  assert.throws(() => new VersionPool({ ...options, stores: { global: eu } }), /RESIDENCY/);
});

test("a local catalog can start reporting later and CLI reopen preserves the host's longer grace", async t => {
  const { storage, clock, start } = setup(t);
  const local = new VersionRegistry({ storage, clock, syncIntervalMs: 90_000 });
  start("prior");
  assert.equal(local.inspect(v1).present, true);
  assert.equal(storage.all("SELECT * FROM _premier_outbox").length, 0);
  const reporting = new VersionRegistry({ storage, clock, cellId: "shop" });
  const messages: unknown[] = [];
  const engine = new OutboxInboxEngine({ storage, clock, syncAlarm() {} });
  await engine.pumpOutbox(item => { messages.push(decodeVersionPresence(item)); });
  assert.deepEqual(messages, [{ cellId: "shop", bundleHash: v1, present: true, seq: 2 }]);
  assert.equal(reporting.drain(v1).retireAfterMs, 181000);
});

test("the two-call limit covers open response bodies and overflow even when a local slot frees up", async () => {
  const keys = await generateSigningKeyPair();
  const archive = new Map<string, Uint8Array>();
  const hashes: string[] = [];
  for (let i = 0; i < 5; i++) {
    const code = new TextEncoder().encode("export default " + i);
    const hash = "sha256:" + await sha256Hex(code);
    const signed = await signManifest({ abiVersion: 1, codeSha256: hash, compatibilityDate: "2026-01-01" },
      { kid: "k", privateKey: keys.privateKey, domain: "premier:bundle:v1" });
    hashes.push(hash);
    archive.set("bundles/" + hash + ".mjs", code);
    archive.set("bundles/" + hash + ".manifest.json", new TextEncoder().encode(JSON.stringify(signed)));
  }
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const cancelled: unknown[] = [];
  const open = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controllers.push(controller); },
    cancel(reason) { cancelled.push(reason); },
  }), { status: 201, headers: { "x-slice": "yes" } });
  let overflow = 0;
  const pool = new VersionPool({
    publicKeys: { k: keys.publicJwk },
    stores: { global: { async get(key) { return archive.get(key) ?? null; } } },
    loader: { async load() { return { getEntrypoint: () => ({ fetch: open }) }; } },
    executors: { global: { async fetch() { overflow++; return open(); } } },
  });
  const call = (i: number) => pool.fetch(hashes[i], new Request("https://slice.example/"));
  const local = [];
  for (let i = 0; i < 4; i++) local.push(await call(i));
  const second = await call(0);
  await assert.rejects(call(0), /VERSION_BUSY/);
  assert.equal(second.status, 201);
  assert.equal(second.headers.get("x-slice"), "yes");
  controllers[4].error(new Error("slice failed"));
  await assert.rejects(second.text(), /slice failed/);
  const retry = await call(0);
  controllers[5].enqueue(new TextEncoder().encode("ok"));
  controllers[5].close();
  assert.equal(await retry.text(), "ok");
  const [one, two] = await Promise.all([call(4), call(4)]);
  await assert.rejects(call(4), /VERSION_BUSY/);
  assert.equal(overflow, 2);
  await local[0].body!.cancel("local");
  await assert.rejects(call(4), /VERSION_BUSY/);
  await one.body!.cancel("remote");
  assert.deepEqual(cancelled, ["local", "remote"]);
  const migrated = await call(4);
  assert.equal(overflow, 2);
  await assert.rejects(call(4), /VERSION_BUSY/);
  await Promise.all([two, migrated, ...local.slice(1)].map(r => r.body!.cancel()));
});

test("older registries observe longer sync intervals for existing and future drains", t => {
  const { storage, clock, at } = setup(t);
  const existing = new VersionRegistry({ storage, clock });
  existing.register(v1);
  existing.register(v2);
  assert.equal(existing.drain(v1).retireAfterMs, 61000);
  new VersionRegistry({ storage, clock, syncIntervalMs: 120_000 });
  at(61_000);
  assert.throws(() => existing.prune(v1), /GRACE/);
  assert.equal(existing.inspect(v1).retireAfterMs, 241_000);
  assert.equal(existing.drain(v2).retireAfterMs, 301_000);
  at(241_000);
  assert.equal(existing.prune(v1).status, "retired");
  assert.throws(() => existing.prune(v2), /GRACE/);
});

test("retention skips redrivable failures and outstanding race losers without spinning the alarm", async t => {
  const { storage, clock, at } = setup(t);
  const runtime = new PremierCellRuntime({ storage, clock, retentionMs: 100 });
  const registry = new VersionRegistry({ storage, clock });
  const seed = (id: string, status: string, generation: number, updated: number) => {
    const terminal = status === "FAILED" ? "FAILED" : "COMPLETED";
    storage.run(`INSERT INTO _premier_executions
      (execution_id,durable_name,bundle_hash,status,active_generation,created_at_ms,updated_at_ms)
      VALUES (?,'orders',?,?,2,1,?)`, [id, v1, terminal, updated]);
    storage.run(`INSERT INTO _premier_fibers (execution_id,fiber_id,status,slots_cde)
      VALUES (?,'root',?,X'00')`, [id, terminal]);
    storage.run(`INSERT INTO _premier_compensations (execution_id,fiber_id,label,handler_name,args_cde,status,generation)
      VALUES (?,'root','refund','refund',X'00',?,?)`, [id, status, generation]);
  };
  seed("failed", "FAILED", 2, 1);
  seed("obsolete", "FAILED", 1, 970);
  seed("settled", "EXECUTED", 2, 980);
  runtime.syncAlarm();
  assert.equal(storage.alarmAtMs, 1071);
  at(1100);
  await runtime.alarm();
  assert.equal(storage.alarmAtMs, null);
  assert.deepEqual(storage.all("SELECT execution_id FROM _premier_executions").map(row => row.execution_id), ["failed"]);
  seed("loser", "LOSER", 1, 1);
  registry.drain(v1);
  assert.equal(runtime.pruneTerminalExecutions(clock.now()), 0);
  assert.equal(registry.inspect(v1).references.compensations, 2);
  assert.equal(runtime.retryFailedCompensations("failed"), 1);
});

test("a migration cannot change target or lens while a parked upgrade is in flight", t => {
  const { storage, clock, start } = setup(t);
  const versions = new VersionRegistry({ storage, clock });
  start("prior");
  versions.register(v2);
  versions.drain(v1);
  versions.migrate(v1, v2, "approved");
  assert.throws(() => versions.migrate(v1, v2, "swapped"), /MIGRATION/);
});

test("an authorized parked migration moves presence to the registered build and resumes with transformed state", async t => {
  const prior = (await load(`export const Pay = premier.durable({name: "pay"}, async (ctx, req) => {
    const amount = await ctx.step("reserve", () => req.amount);
    await ctx.sleep("hold", "1h"); return amount;
  });`)).Pay;
  const target = (await load(`export const Pay = premier.durable({name: "pay"}, async (ctx, req) => {
    const cents = await ctx.step("reserve", () => req.amount * 100);
    await ctx.sleep("hold", "1h"); return await ctx.step("settle", () => cents);
  });`)).Pay;
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const inventory = new VersionRegistry({ storage: rt.runtime.storage, clock: rt.clock });
  const run = await rt.start(prior, { amount: 42 });
  rt.runtime.registerVersion(target);
  rt.runtime.registerUpgradeLens(premier.upgrade({ workflow: "pay", from: prior.replayPlanHash!, to: target.replayPlanHash! },
    state => ({ cents: Number(state.amount) * 100 })));
  inventory.register(target.bundleHash);
  inventory.drain(prior.bundleHash);
  inventory.migrate(prior.bundleHash, target.bundleHash, "money");
  await assert.rejects(inventory.applyMigration(rt.runtime, run.executionId, "wrong", target), /MIGRATION/);
  const old = await inventory.applyMigration(rt.runtime, run.executionId, "money", target);
  assert.equal(old.present, false);
  assert.equal(inventory.inspect(target.bundleHash).present, true);
  assert.equal(run.status()?.waitKind, "Sleep");
  await rt.clock.advance("1h");
  assert.equal(await run.result(), 4200);
  assert.equal(inventory.prune(prior.bundleHash).status, "retired");
});

test("cold execution cleanup cannot silently drop an unowned outbox dependency", t => {
  const { storage, start, clock, at } = setup(t);
  start("known");
  storage.run(`INSERT INTO _premier_outbox(idempotency_key,execution_id,target_kind,target_ref,payload_cde,available_at_ms)
    VALUES('missing','forgotten','child_start','orders',X'00',0)`);
  const versions = new VersionRegistry({ storage, clock });
  versions.register(v2);
  versions.drain(v2);
  at(72000);
  assert.throws(() => versions.prune(v2), /UNRESOLVED/);
  versions.pinOutbox("missing", v1);
  assert.equal(versions.prune(v2).status, "retired");
  assert.equal(versions.inspect(v1).references.outbox, 1);
});
