// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { ExecutionSnapshot } from "../../../packages/runtime/src/index.ts";
import { compileSource, harnessImport } from "../compiler/harness.ts";

test("workerd SQLite keeps a sleeping sibling's alarm after ordinary step completion", { timeout: 120_000 }, async t => {
  const { mod, outPath, envelope } = await compileSource(`
    import { premier } from "${harnessImport("packages/core/src/index.ts")}";
    export const Job = premier.durable({ name: "job" }, async ctx => {
      const event = await ctx.waitEvent<number>("gate", "go");
      return await ctx.step("finish", s => ({ value: event + 1, attempt: s.attempt }));
    });
    export const Nap = premier.durable({ name: "nap" }, async ctx => {
      await ctx.sleep("rest", "1m");
      return "awake";
    });
  `);
  assert.ok(mod?.Job && mod.Nap, JSON.stringify(envelope.diagnostics));
  assert.equal(mod.Job.terminalSteps, undefined);
  const bundle = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../../.."), contents: `
      import { createWorkerdStorageAdapter, PremierCellRuntime } from "./packages/runtime/src/index.ts";
      import { Job, Nap } from ${JSON.stringify(outPath.replaceAll("\\", "/"))};
      export class Cell {
        constructor(state) { this.state = state; }
        alarm() { throw Error("Unexpected wall-clock alarm"); }
        async fetch(request) {
          const { action, now } = await request.json();
          const before = await this.state.storage.getAlarm();
          const storage = createWorkerdStorageAdapter(this.state.storage);
          const runtime = new PremierCellRuntime({ storage, clock: { now: () => now } });
          runtime.register(Job);
          runtime.register(Nap);
          runtime.syncAlarm();
          if (action === "park") {
            runtime.startExecution("job", Job, {});
            await runtime.driveTurn("job");
            runtime.startExecution("peer", Nap, {});
            await runtime.driveTurn("peer");
          }
          if (action === "resume") await runtime.dispatchAndDrive("job", "go", 41);
          if (action === "wake") await runtime.alarm();
          await storage.flushAlarms();
          return Response.json({
            before, alarm: await this.state.storage.getAlarm(),
            job: runtime.getExecutionState("job"), peer: runtime.getExecutionState("peer"),
          });
        }
      }
      export default {
        fetch(request, env) { return env.CELLS.get(env.CELLS.idFromName("cell")).fetch(request); },
      };
    ` },
    write: false, bundle: true, format: "esm", target: "esnext", platform: "neutral", external: ["node:*"],
  });
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "idle.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_als"],
      durableObjects: { CELLS: { className: "Cell", useSQLite: true } },
    }),
    logRequests: false,
  });
  t.after(() => mf.dispose());
  async function boot(action: "park" | "resume" | "wake", now: number) {
    const response = await mf.dispatchFetch("https://test.invalid/cell", { method: "POST", body: JSON.stringify({ action, now }) });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 500));
    return JSON.parse(text) as { before: number | null; alarm: number | null; job: ExecutionSnapshot; peer: ExecutionSnapshot };
  }
  // Keep the real alarm in the future and drive the runtime at its deadline.
  const start = 4_100_000_000_000;
  const deadline = start + 60_000;
  const parked = await boot("park", start);
  assert.equal(parked.job.waitKind, "WaitEvent");
  assert.equal(parked.peer.waitKind, "Sleep");
  assert.equal(parked.alarm, deadline);
  const done = await boot("resume", start);
  assert.equal(done.job.status, "COMPLETED");
  assert.deepEqual(done.job.result, { value: 42, attempt: 1 });
  assert.equal(done.peer.wakeAtMs, deadline);
  assert.equal(done.alarm, deadline);
  const awake = await boot("wake", deadline);
  assert.equal(awake.before, deadline);
  assert.equal(awake.peer.result, "awake");
  assert.equal(awake.alarm, null);
});
