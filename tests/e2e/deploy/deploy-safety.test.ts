// SPDX-License-Identifier: MIT OR Apache-2.0
// Deploy safety: an execution in flight only ever resumes on a build whose frame layout is the one that
// wrote its frame. Any other build blocks it, untouched, until a compatible build is loaded again; and
// `inspect --diff` says so at build time.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDeploy, inspectFile, runCompiler } from "../../../packages/cli/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import type { CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { crash, load } from "../runtime/helpers.ts";

const MISMATCH = "PREMIER_E_VERSION_MISMATCH";

// BUILD becomes a literal wherever it is used: a local would be stored in the frame of the build that started.
const order = (build: string, body: string): string =>
  `export const Order = premier.durable({ name: "deploy-order" }, async (ctx, req) => {
    ${body.replaceAll("BUILD", JSON.stringify(build))}
  });`;

const BUILD_A = order(
  "A",
  `const a = await ctx.step("reserve", () => { log.push(BUILD + ":reserve"); return req.n + 1; });
   await ctx.sleep("cool-off", "1h");
   const b = await ctx.step("charge", () => { log.push(BUILD + ":charge"); return a * 10; });
   return { a, b, build: BUILD };`,
);
const RENAMED_LOCAL = order(
  "renamed",
  `const reserved = await ctx.step("reserve", () => { log.push(BUILD + ":reserve"); return req.n + 1; });
   await ctx.sleep("cool-off", "1h");
   const b = await ctx.step("charge", () => { log.push(BUILD + ":charge"); return reserved * 10; });
   return { a: reserved, b, build: BUILD };`,
);
const INSERTED_STEP = order(
  "inserted",
  `const a = await ctx.step("reserve", () => { log.push(BUILD + ":reserve"); return req.n + 1; });
   await ctx.step("audit", () => { log.push(BUILD + ":audit"); });
   await ctx.sleep("cool-off", "1h");
   const b = await ctx.step("charge", () => { log.push(BUILD + ":charge"); return a * 10; });
   return { a, b, build: BUILD };`,
);
const BODY_ONLY = order(
  "body",
  `const a = await ctx.step("reserve", () => { log.push(BUILD + ":reserve"); return req.n + 100; });
   await ctx.sleep("cool-off", "1h");
   const b = await ctx.step("charge", () => { log.push(BUILD + ":charge"); return a * 1000; });
   return { a, b, build: BUILD };`,
);

type Rt = Awaited<ReturnType<typeof createTestRuntime>>;

/** Everything the runtime stored for the execution's position: a blocked turn must leave all of it alone. */
function stored(rt: Rt, id: string): unknown {
  return {
    fiber: rt.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [id]),
    steps: rt.storage.all(`SELECT * FROM _premier_steps WHERE execution_id = ? ORDER BY step_key`, [id]),
    comps: rt.storage.all(`SELECT * FROM _premier_compensations WHERE execution_id = ? ORDER BY comp_seq`, [id]),
  };
}

/** A deploy: a cold start, after which the cell has `wf` under its name. */
async function deploy(rt: Rt, h: { executionId: string; status(): unknown }, wf: CompiledWorkflow): Promise<void> {
  const fib = rt.storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [h.executionId]);
  assert.equal(fib?.status, "WAITING", "the harness's cold start would drive a ready fiber on the old build");
  await rt.simulateEviction(h as Parameters<Rt["simulateEviction"]>[0]);
  rt.runtime.register(wf);
}

for (const [what, source] of [
  ["a renamed local", RENAMED_LOCAL],
  ["an inserted step", INSERTED_STEP],
] as const) {
  test(`a build with ${what} blocks the parked execution without running anything; the old build then finishes it`, async () => {
    const log: string[] = [];
    const a = (await load(BUILD_A, { log })).Order;
    const b = (await load(source, { log })).Order;
    assert.notEqual(a.replayPlanHash, b.replayPlanHash);

    const rt = await createTestRuntime();
    const h = await rt.start(a, { n: 1 });
    assert.equal(h.status()?.waitKind, "Sleep");
    const before = stored(rt, h.executionId);

    await deploy(rt, h, b);
    await rt.clock.advance("2h"); // the sleep is over: the turn that would resume it runs on build B
    await rt.runtime.driveTurn(h.executionId);

    const st = h.status()!;
    assert.equal(st.status, "BLOCKED");
    assert.equal(st.error?.code, MISMATCH);
    assert.match(st.error?.message ?? "", /deploy-order/);
    assert.equal(st.result, undefined);
    assert.deepEqual(log, ["A:reserve"], "no code of the new build ran");
    assert.deepEqual(stored(rt, h.executionId), before, "frame, steps and compensations are untouched");

    rt.runtime.register(a);
    const done = await rt.runtime.driveTurn(h.executionId);
    assert.equal(done?.status, "COMPLETED");
    assert.equal(done?.error, undefined);
    assert.deepEqual(done?.result, { a: 2, b: 20, build: "A" });
    assert.deepEqual(log, ["A:reserve", "A:charge"]);
    rt.close();
  });
}

test("a turn the deploy cut short is not picked up by an incompatible build", async () => {
  const log: string[] = [];
  const a = (await load(BUILD_A, { log })).Order;
  const b = (await load(RENAMED_LOCAL, { log })).Order;
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:reserve", crash);
  const h = await rt.start(a, { n: 1 }); // the old isolate dies with the step committed and the frame not yet moved on
  assert.deepEqual(log, ["A:reserve"]);
  const before = stored(rt, h.executionId);

  rt.runtime.register(b);
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.status, "BLOCKED");
  assert.deepEqual(log, ["A:reserve"]);
  assert.deepEqual(stored(rt, h.executionId), before);

  rt.runtime.register(a);
  assert.equal((await rt.runtime.driveTurn(h.executionId))?.waitKind, "Sleep");
  await rt.clock.advance("1h");
  assert.deepEqual(h.status()?.result, { a: 2, b: 20, build: "A" });
  assert.deepEqual(log, ["A:reserve", "A:charge"], "the committed step did not run again");
  rt.close();
});

test("a build that only changes what runs between checkpoints resumes the parked execution", async () => {
  const log: string[] = [];
  const a = (await load(BUILD_A, { log })).Order;
  const b = (await load(BODY_ONLY, { log })).Order;
  assert.notEqual(a.bundleHash, b.bundleHash);
  assert.equal(a.replayPlanHash, b.replayPlanHash);

  const rt = await createTestRuntime();
  const h = await rt.start(a, { n: 1 });
  await deploy(rt, h, b);
  await rt.clock.advance("2h");

  assert.equal(h.status()?.status, "COMPLETED");
  assert.deepEqual(h.status()?.result, { a: 2, b: 2000, build: "body" }); // `a` is what build A stored
  assert.deepEqual(log, ["A:reserve", "body:charge"]);
  rt.close();
});

test("a cancel requested while blocked is carried out once a compatible build is back", async () => {
  const src = (build: string, local: string): string =>
    `export const Held = premier.durable({ name: "deploy-held" }, async (ctx) => {
      const ${local} = await ctx.step("hold", { run: () => "h1", compensate: (h) => { log.push(${JSON.stringify(build)} + ":release:" + h); } });
      try {
        await ctx.sleep("wait", "1h");
      } finally {
        log.push(${JSON.stringify(build)} + ":finally:" + ${local});
      }
      return ${local};
    });`;
  const log: string[] = [];
  const a = (await load(src("A", "hold"), { log })).Held;
  const b = (await load(src("B", "held"), { log })).Held;
  const rt = await createTestRuntime();
  const h = await rt.start(a, {});
  await deploy(rt, h, b);

  await rt.cancel(h); // the unwind would run build B's finally block against build A's frame
  assert.equal(h.status()?.status, "BLOCKED");
  assert.equal(h.status()?.error?.code, MISMATCH);
  assert.deepEqual(log, []);

  rt.runtime.register(a);
  const done = await rt.runtime.driveTurn(h.executionId);
  assert.equal(done?.status, "CANCELLED");
  assert.deepEqual(log, ["A:finally:h1", "A:release:h1"]);
  rt.close();
});

test("a rollback in progress is blocked on an incompatible build and finishes on the old one", async () => {
  const saga = (build: string, undoShip: string): string =>
    `export const Saga = premier.durable({ name: "deploy-saga" }, async (ctx, req) => {
      const tag = ${JSON.stringify(build)} + ":" + req.id;
      await ctx.step("pay", { run: () => "p1", compensate: (p) => { log.push(tag + ":refund:" + p); } });
      await ctx.step("ship", { run: () => "s1", compensate: ${undoShip} });
      await ctx.step("notify", () => { throw new Error("smtp down"); });
    });`;
  const log: string[] = [];
  const a = (await load(saga("A", `(s) => { log.push(tag + ":unship:" + s); }`), { log })).Saga;
  // The handler now reads `req`, which no stored compensation row captured.
  const b = (await load(saga("B", `(s) => { log.push(tag + ":unship:" + s + req.id); }`), { log })).Saga;
  assert.notEqual(a.replayPlanHash, b.replayPlanHash);

  const rt = await createTestRuntime();
  rt.setCrashHook("after-comp:compensate:ship", crash);
  const h = await rt.start(a, { id: "o1" }); // dies after the first compensation of the rollback
  assert.deepEqual(log, ["A:o1:unship:s1"]);
  const before = stored(rt, h.executionId);
  assert.equal((before as { fiber: { status: string } }).fiber.status, "COMPENSATING");

  rt.runtime.register(b);
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.status, "BLOCKED");
  assert.equal(h.status()?.error?.code, MISMATCH);
  assert.deepEqual(log, ["A:o1:unship:s1"], "no compensation ran on the new build");
  assert.deepEqual(stored(rt, h.executionId), before);

  rt.runtime.register(a);
  const done = await rt.runtime.driveTurn(h.executionId);
  assert.equal(done?.status, "FAILED");
  assert.equal(done?.error?.message, "smtp down");
  assert.deepEqual(log, ["A:o1:unship:s1", "A:o1:refund:p1"]);
  rt.close();
});

test("an execution stored before the hash existed is allowed once and pinned to the build that ran that turn", async () => {
  const naps = (local: string): string =>
    `export const Naps = premier.durable({ name: "deploy-naps" }, async (ctx) => {
      const ${local} = await ctx.step("one", () => 1);
      await ctx.sleep("first", "1h");
      await ctx.sleep("second", "1h");
      return ${local};
    });`;
  const a = (await load(naps("x"))).Naps;
  const b = (await load(naps("y"))).Naps;
  const rt = await createTestRuntime();
  const h = await rt.start(a, {});
  const hashOf = () => rt.storage.get(`SELECT replay_plan_hash FROM _premier_executions WHERE execution_id = ?`, [h.executionId])?.replay_plan_hash;
  assert.equal(hashOf(), a.replayPlanHash, "recorded when the execution starts");

  rt.storage.run(`UPDATE _premier_executions SET replay_plan_hash = NULL WHERE execution_id = ?`, [h.executionId]); // as an older runtime left it
  await rt.clock.advance("1h");
  assert.equal(h.status()?.waitKind, "Sleep", "it ran to the second sleep");
  assert.equal(hashOf(), a.replayPlanHash, "recorded on its next turn");

  await deploy(rt, h, b);
  await rt.clock.advance("1h");
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.status, "BLOCKED");

  rt.runtime.register(a);
  assert.equal((await rt.runtime.driveTurn(h.executionId))?.result, 1);
  rt.close();
});

test("a workflow object without a replay hash is compared by its bundle hash", async () => {
  const hand = (bundleHash: string, value: number): CompiledWorkflow => ({
    $kind: "premier.compiled", name: "deploy-hand", bundleHash, inputSlot: null, exTable: [], meta: {},
    step(frame, ctx) {
      if (frame.$pc === 0) {
        frame.$pc = 1;
        return { kind: "SUSPEND", op: (ctx as { sleep(l: string, d: string): never }).sleep("nap", "1h"), nextPc: 1 };
      }
      return { kind: "RETURN", value };
    },
  });
  const rt = await createTestRuntime();
  const h = await rt.start(hand("sha256:one", 1), {});
  await deploy(rt, h, hand("sha256:two", 2));
  await rt.clock.advance("1h");
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.error?.code, MISMATCH);
  rt.runtime.register(hand("sha256:one", 1));
  assert.equal((await rt.runtime.driveTurn(h.executionId))?.result, 1);
  rt.close();
});

test("inspect --diff fails the build on a breaking change and names the checkpoints; a compatible change passes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-deploy-e2e-"));
  try {
    const write = (name: string, src: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, src, "utf8");
      return p;
    };
    const a = write("a.ts", BUILD_A);
    type Diff = Array<{ durableName: string; evolutionClass: string; breaking: boolean; changes: string[] }>;

    for (const [name, src, mention] of [
      ["renamed.ts", RENAMED_LOCAL, /`reserve`.*reserved/],
      ["inserted.ts", INSERTED_STEP, /`audit`/],
    ] as const) {
      const b = write(name, src);
      const env = inspectFile(b, a);
      assert.equal(env.ok, false, name);
      assert.equal(env.exitCode, 1, name);
      const diff = env.data.diff as Diff;
      assert.equal(diff[0].breaking, true, name);
      assert.equal(diff[0].evolutionClass, "ClassC_BreakingCheckpointChange", name);
      assert.ok(diff[0].changes.some((c) => mention.test(c)), `${name}: ${JSON.stringify(diff[0].changes)}`);
      assert.ok(env.diagnostics.some((d) => d.code === MISMATCH && d.message.includes("deploy-order") && mention.test(d.message)), name);

      // The plain command a build script runs: non-zero, and the reason on stderr.
      const plain = runCompiler(["inspect", b, "--diff", a]);
      assert.equal(plain.exitCode, 1, name);
      assert.match(plain.stderr ?? "", mention, name);

      const verdict = checkDeploy(b, a);
      assert.equal(verdict.compatible, false, name);
      assert.ok(verdict.changes.some((c) => mention.test(c)), name);
    }

    const body = write("body.ts", BODY_ONLY);
    const env = inspectFile(body, a);
    assert.equal(env.ok, true);
    assert.equal(env.exitCode, 0);
    const diff = env.data.diff as Diff;
    assert.equal(diff[0].breaking, false);
    assert.equal(diff[0].evolutionClass, "ClassA_Or_B_CompatibleCheckpoints");
    assert.deepEqual(diff[0].changes, []);
    assert.equal(runCompiler(["inspect", body, "--diff", a]).exitCode, 0);
    assert.deepEqual(checkDeploy(body, a), { compatible: true, changes: [] });
    assert.deepEqual(checkDeploy(a, a), { compatible: true, changes: [] });

    // A workflow that is gone leaves its executions in flight with no code at all.
    const renamedWorkflow = checkDeploy(write("renamed-workflow.ts", BUILD_A.replace("deploy-order", "deploy-order-v2")), a);
    assert.equal(renamedWorkflow.compatible, false);
    assert.match(renamedWorkflow.changes.join("\n"), /`deploy-order` was removed/);

    // A previous build the compiler cannot read proves nothing, so the check fails instead of passing.
    const unreadable = checkDeploy(a, write("broken.ts", BUILD_A.replace("async (ctx, req) =>", "async (ctx, req) = >")));
    assert.equal(unreadable.compatible, false);
    assert.match(unreadable.changes.join("\n"), /broken\.ts does not compile \(PREMIER_E103/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the hash a compiled workflow carries is the one inspect reports", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-deploy-e2e-"));
  try {
    const p = path.join(dir, "a.ts");
    fs.writeFileSync(p, BUILD_A, "utf8");
    const fns = inspectFile(p).data.functions as Array<{ replayPlanHash: string }>;
    const wf = (await load(BUILD_A, { log: [] })).Order;
    assert.match(fns[0].replayPlanHash, /^rplan:[0-9a-f]{32}$/);
    assert.equal(fns[0].replayPlanHash, wf.replayPlanHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a template label is a checkpoint label: renaming its fixed text is breaking, changing the step body is not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-deploy-e2e-"));
  try {
    const write = (name: string, prefix: string, factor: number, inputType = "{ xs: number[] }"): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(
        p,
        `export const Batch = premier.durable({ name: "deploy-batch" }, async (ctx, req: ${inputType}) => {
          let total = 0;
          for (const i of req.xs) { total += await ctx.step(\`${prefix}-\${i}\`, () => i * ${factor}); }
          return total;
        });`,
        "utf8",
      );
      return p;
    };
    const v1 = write("v1.ts", "item", 2);
    const hashOf = (p: string) => (inspectFile(p).data.functions as Array<{ replayPlanHash: string }>)[0].replayPlanHash;

    const renamed = write("renamed.ts", "line", 2);
    assert.notEqual(hashOf(renamed), hashOf(v1));
    assert.equal(checkDeploy(renamed, v1).compatible, false);
    assert.equal(runCompiler(["inspect", renamed, "--diff", v1]).exitCode, 1);

    const body = write("body.ts", "item", 3);
    assert.equal(hashOf(body), hashOf(v1));
    assert.deepEqual(checkDeploy(body, v1), { compatible: true, changes: [] });

    // With no element type we cannot establish the layout of the parked iterator.
    // Even a new step body may assume a different type for the next stored item.
    const opaque = write("opaque.ts", "item", 2, "any");
    const changed = write("opaque-body.ts", "item", 3, "any");
    assert.notEqual(hashOf(opaque), hashOf(changed));
    assert.equal(checkDeploy(changed, opaque).compatible, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
