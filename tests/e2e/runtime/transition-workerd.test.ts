// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { compileSource, harnessImport } from "../compiler/harness.ts";

test("DynamoDB key encoding on workerd still addresses Web Crypto records", async () => {
  const bundle = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../../.."), contents: `
      import { DynamoTransitionStore } from "./packages/runtime/src/transition-driver.ts";
      export default {
        async fetch(request) {
          const keys = [];
          const store = new DynamoTransitionStore({
            tableName: "local",
            client: { async get({ Key }) { keys.push(Key.sk); return {}; } },
          });
          const k = await request.text();
          await store.step("job", k);
          await store.event("job", k);
          await store.event("job", "short");
          return Response.json(keys);
        },
      };
    ` },
    write: false, bundle: true, format: "esm", target: "esnext", platform: "neutral", external: ["node:*"],
  });
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "keys.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat"],
    }),
    logRequests: false,
  });
  try {
    const body = "界".repeat(512);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const hex = Buffer.from(digest).toString("hex");
    const res = await mf.dispatchFetch("https://test.invalid/keys", { method: "POST", body });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), ["hash#s#" + hex, "hash#e#" + hex, "e#short"]);
  } finally {
    await mf.dispose();
  }
});

test("compact workerd SQLite resumes a committed intent and a missed sleep across restarts", { timeout: 120_000 }, async t => {
  const root = resolve(import.meta.dirname, "../../..");
  const { mod, outPath, envelope } = await compileSource(`
    import { premier } from "${harnessImport("packages/core/src/index.ts")}";
    export const Job = premier.durable({ name: "compact-job" }, async (ctx, n: number) => {
      const event = await ctx.waitEvent<{ add: number }>("gate", "go");
      const first = await ctx.step("first", s => ({ value: n + event.add, attempt: s.attempt, key: s.idempotencyKey }));
      await ctx.sleep("delay", "1s");
      return await ctx.step("second", () => ({ ...first, value: first.value + 1 }));
    });
  `);
  assert.ok(mod?.Job, JSON.stringify(envelope.diagnostics));
  const bundle = await build({
    stdin: { resolveDir: root, contents: `
      import { createWorkerdStorageAdapter } from "./packages/runtime/src/workerd-storage.ts";
      import { createTransitionWorker, createSqliteTransitionStore } from "./packages/runtime/src/transition-driver.ts";
      import { Job } from ${JSON.stringify(outPath.replaceAll("\\", "/"))};

      export class Cell {
        constructor(state) {
          this.storage = createWorkerdStorageAdapter(state.storage);
          this.store = createSqliteTransitionStore(this.storage);
        }

        async fetch(req) {
          const { action, now } = await req.json();
          const backing = this.store;
          const id = "job";
          const store = action === "interrupt" ? {
            ...backing,
            async commit(change) {
              // Drop the first receipt after the provider returns. Only
              // the committed intent and its durable deadline may survive.
              if (change.receipt) throw new Error("lost receipt");
              return backing.commit(change);
            },
          } : backing;
          const worker = createTransitionWorker({ store, workflows: [Job], now: () => now, recoveryMs: 10 });
          if (action === "start") await worker.start(id, Job.name, 40);
          if (action === "interrupt") {
            try { await worker.deliverEvent(id, "event-1", "go", { add: 1 }); }
            catch (error) { if (error.message !== "lost receipt") throw error; }
          }
          if (action === "poll") {
            const page = await store.duePage(now, 1);
            if (page.alarms.length && (!page.cursor ||
                (await store.duePage(now, 1, page.cursor)).alarms.length)) throw Error("invalid alarm cursor");
          }
          const outcomes = action === "poll" ? await worker.poll() : [];
          for (const item of outcomes) if (item.outcome.status === "rejected") throw item.outcome.reason;
          const snapshot = await worker.inspect(id);
          const receipts = this.storage.all("SELECT step_key AS key, result IS NOT NULL AS done FROM _premier_transition_steps WHERE id=? ORDER BY step_key", [id]);
          return Response.json({ snapshot, receipts, wakes: outcomes.length, hasEvent: !!await store.event(id, "event-1") });
        }
      }
      export default {
        fetch(request, env) {
          return env.CELLS.get(env.CELLS.idFromName("cell")).fetch(request);
        },
      };
    ` },
    write: false, bundle: true, format: "esm", target: "esnext", platform: "neutral", external: ["node:*"],
  });
  const dir = mkdtempSync(join(root, "target", "compact-workerd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  async function restart(action: "start" | "interrupt" | "poll" | "inspect", now: number) {
    const mf = new Miniflare({
      ...convertV4MiniflareOptions({
        modules: [{ type: "ESModule", path: "compact.mjs", contents: bundle.outputFiles[0].text }],
        compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat"],
        durableObjects: { CELLS: { className: "Cell", useSQLite: true } },
      }),
      resourcePersistencePath: dir, logRequests: false,
    });
    try {
      const response = await mf.dispatchFetch("https://test.invalid/job", { method: "POST", body: JSON.stringify({ action, now }) });
      const text = await response.text();
      assert.equal(response.status, 200, text.slice(0, 500));
      return JSON.parse(text) as {
        snapshot: { phase: string; count: number; alarmAtMs: number | null; result?: unknown };
        receipts: { key: string; done: number }[];
        wakes: number;
        hasEvent: boolean;
      };
    } finally {
      await mf.dispose();
    }
  }

  const started = await restart("start", 0);
  assert.equal(started.snapshot.phase, "waiting");
  assert.equal(started.hasEvent, false);
  const interrupted = await restart("interrupt", 100);
  assert.equal(interrupted.snapshot.phase, "running");
  assert.equal(interrupted.snapshot.alarmAtMs, 110);
  assert.equal(interrupted.hasEvent, true);
  assert.deepEqual(interrupted.receipts.map(row => row.done), [0]);
  const key = interrupted.receipts[0].key;
  assert.ok(key);
  assert.deepEqual(await restart("poll", 109), interrupted);
  const sleeping = await restart("poll", 110);
  assert.equal(sleeping.wakes, 1);
  assert.equal(sleeping.snapshot.phase, "sleeping");
  assert.equal(sleeping.snapshot.alarmAtMs, 1110);
  assert.deepEqual(sleeping.receipts, [{ key, done: 1 }]);
  const done = await restart("poll", 2000);
  assert.equal(done.wakes, 1);
  assert.equal(done.snapshot.phase, "completed");
  assert.equal(done.snapshot.alarmAtMs, null);
  assert.equal(done.snapshot.count, 4);
  assert.deepEqual(done.snapshot.result, { value: 42, attempt: 2, key });
  assert.deepEqual(done.receipts.map(row => row.done), [1, 1]);
  assert.equal(done.hasEvent, true);
  assert.deepEqual(await restart("poll", 3000), { ...done, wakes: 0 });
});
