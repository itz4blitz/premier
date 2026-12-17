// SPDX-License-Identifier: MIT OR Apache-2.0
// Start real SQLite executions with previous npm releases, then resume them using the checkout.
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { compileFile } from "../packages/cli/src/index.ts";
import { createPremierClient } from "../packages/client/src/index.ts";
import { PremierCellRuntime, signRpcRequest } from "../packages/runtime/src/index.ts";
import type { createTestRuntime as createCurrentTestRuntime } from "../packages/testing/src/index.ts";

const provider = `
export const calls: string[] = [];
export const keys: string[] = [];
export function request(op: string, key: string) {
  calls.push(op);
  keys.push(key);
  return { id: "receipt" };
}
`;
const workflow = `
import { premier } from "@premierdev/core";
import { request } from "./provider.ts";
export const Order = premier.durable({ name: "upgrade-order" }, async (ctx, input: { order: string }) => {
  const receipt = await ctx.step("hold", {
    run: ({ idempotencyKey }) => request("hold", idempotencyKey),
    compensate: (_, { idempotencyKey }) => request("release", idempotencyKey),
  });
  const answer = await ctx.waitEvent<{ approved: boolean }>("approval", "approval", { timeout: "1d" });
  if (!answer.approved) throw new Error("declined");
  await ctx.step("capture", ({ idempotencyKey }) => request("capture", idempotencyKey));
  return { order: input.order, receipt: receipt.id };
});
`;

const terminalWorkflow = `
import { premier } from "@premierdev/core";
export const Add = premier.durable({ name: "upgrade-terminal" }, async (ctx, req: { amount: number }) => {
  const event = await ctx.waitEvent<{ amount: number }>("gate", "go");
  const result = await ctx.step("finish", () => ({ value: event.amount + req.amount }));
  return result;
});
`;

// A new runtime sharing the original adapter does not exercise a Worker replacement.
// Put the published runtime behind a real signed request, then replace the isolate
// while keeping only the Durable Object's SQLite data and the retained workflow.
async function verifyWorkerUpgrade(dir: string, version: string) {
  const key = crypto.randomUUID();
  async function options(upgrade: boolean) {
    const runtime = path.resolve(import.meta.dirname, "../packages/runtime/src/index.ts");
    const bundle = await build({
      stdin: {
        resolveDir: dir, loader: "ts",
        contents: `
          import { createPremierCellClass, createPremierWorkerHandler } from "@premierdev/runtime";
          import { Order } from "./previous.ts";
          ${upgrade ? 'import { Order as NextOrder } from "./candidate.ts";' : ""}
          const rpcKeyRing = (env) => ({ activeKid: "k1", keys: { k1: env.RPC_KEY } });
          export const OrderCell = createPremierCellClass({
            workflows: [Order${upgrade ? ", NextOrder" : ""}], rpcKeyRing,
          });
          export default createPremierWorkerHandler({ cellBindingName: "ORDERS", rpcKeyRing });
        `,
      },
      ...(upgrade && { alias: { "@premierdev/runtime": runtime } }),
      bundle: true, format: "esm", target: "esnext", platform: "neutral", external: ["node:*"], write: false,
    });
    return convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
      durableObjects: { ORDERS: { className: "OrderCell", useSQLite: true } },
      bindings: { RPC_KEY: key },
    });
  }
  const mf = new Miniflare(await options(false));
  try {
    const client = createPremierClient({
      baseUrl: "http://upgrade.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: req => signRpcRequest({ ...req, kid: "k1", secret: key, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId: "default" }),
    });
    type State = { status: string; waitKind: string | null; result?: unknown };
    const start = (executionId: string) => client.call<State>("premier.start", [
      { executionId, workflow: "upgrade-order", input: { order: executionId } },
    ], { idempotencyKey: "start:" + executionId });
    const parked = await start("old");
    assert.equal(parked.waitKind, "WaitEvent");
    await mf.setOptions(await options(true));
    assert.deepEqual(await start("old"), parked, "the prior start receipt must be reusable after replacement");
    const result = await client.call<State>("premier.deliverEvent", [
      { executionId: "old", eventName: "approval", payload: { approved: true } },
    ], { idempotencyKey: "approve:old" });
    assert.equal(result.status, "COMPLETED");
    assert.deepEqual(result.result, { order: "old", receipt: "receipt" });
    assert.equal((await start("new")).waitKind, "Sleep", "new orders must select the new plan");
    console.log(version, "workerd signed upgrade: cached start, resumed approval and new plan passed");
  } finally {
    await mf.dispose();
  }
}

const previousReleases = ["0.1.0", "0.1.1", "0.1.2", "0.1.3", "0.1.4", "0.1.5", "0.1.6", "0.1.7", "0.1.8"];
const versions = process.argv.length > 2 ? process.argv.slice(2) : previousReleases;
const packages = ["cli", "core", "runtime", "testing"];
for (const version of versions) {
  assert.ok(previousReleases.includes(version), `Unknown previous release ${version}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), "premier-previous-"));
  const file = (name: string) => path.join(dir, name);
  const load = (name: string) => import(pathToFileURL(file(name)).href);
  try {
    const env = { ...process.env };
    for (const name of ["PREMIER_COMPILE_BIN", "CARGO_TARGET_DIR", "NODE_AUTH_TOKEN", "NPM_TOKEN"]) delete env[name];
    const dependencies = Object.fromEntries(packages.map(name => ["@premierdev/" + name, version]));
    writeFileSync(file("package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
    execSync("npm install --ignore-scripts --no-fund --no-audit --registry=https://registry.npmjs.org", { cwd: dir, env, stdio: "inherit" });
    for (const name of packages) {
      const pkg = JSON.parse(readFileSync(file(`node_modules/@premierdev/${name}/package.json`), "utf8"));
      assert.equal(pkg.version, version, name);
    }
    writeFileSync(file("provider.ts"), provider);
    writeFileSync(file("order.ts"), workflow);
    execFileSync(process.execPath, ["node_modules/@premierdev/cli/dist/cli.js", "compile", "order.ts", "-o", "previous.ts"], { cwd: dir, env, stdio: "inherit" });
    // Force an incompatible plan even when the two compiler versions agree on unchanged source.
    writeFileSync(file("order.ts"), workflow.replace('const receipt =', 'await ctx.sleep("new-delay", "1h"); const receipt ='));
    const built = compileFile(file("order.ts"), file("candidate.ts"));
    assert.ok(built.ok, JSON.stringify(built.diagnostics));
    const { Order: previous } = await load("previous.ts");
    const { Order: candidate } = await load("candidate.ts");
    assert.notEqual(previous.replayPlanHash, candidate.replayPlanHash);
    await verifyWorkerUpgrade(dir, version);
    const { calls, keys } = await load("provider.ts") as { calls: string[]; keys: string[] };
    const testing = createRequire(file("package.json")).resolve("@premierdev/testing");
    const { createTestRuntime } = await import(pathToFileURL(testing).href) as { createTestRuntime: typeof createCurrentTestRuntime };

    if (version === "0.1.7") {
      // The old compiler omitted the hidden array's element type from the plan.
      // Park a real numeric array before replacing the executable and runtime.
      const loop = `
        import { premier } from "@premierdev/core";
        export const Each = premier.durable({ name: "each" }, async ctx => {
          let i = 0;
          for (const item of [12, 34]) {
            const result: string = item.toFixed(2);
            await ctx.waitEvent("go", "go");
            if (++i === 2) return result;
          }
        });`;
      writeFileSync(file("loop.ts"), loop);
      execFileSync(process.execPath, ["node_modules/@premierdev/cli/dist/cli.js", "compile", "loop.ts", "--strict", "-o", "old-loop.ts"], { cwd: dir, env, stdio: "inherit" });
      const { Each: oldLoop } = await load("old-loop.ts");
      const same = compileFile(file("loop.ts"), file("same-loop.ts"));
      assert.ok(same.ok, JSON.stringify(same.diagnostics));
      const { Each: sameLoop } = await load("same-loop.ts");
      assert.notEqual(oldLoop.replayPlanHash, sameLoop.replayPlanHash);
      writeFileSync(file("loop.ts"), loop.replace("[12, 34]", '["12", "34"]').replace("toFixed(2)", "toUpperCase()"));
      const changed = compileFile(file("loop.ts"), file("new-loop.ts"));
      assert.ok(changed.ok, JSON.stringify(changed.diagnostics));
      const { Each: newLoop } = await load("new-loop.ts");
      assert.notEqual(sameLoop.replayPlanHash, newLoop.replayPlanHash);
      const legacy = await createTestRuntime();
      try {
        const h = await legacy.start(oldLoop, {});
        assert.equal(h.status()?.waitKind, "WaitEvent");
        const current = new PremierCellRuntime({ storage: legacy.storage, clock: legacy.clock });
        current.registerVersion(newLoop);
        current.deliverEvent(h.executionId, "go", {});
        const blocked = await current.driveTurn(h.executionId);
        assert.equal(blocked?.error?.code, "PREMIER_E_VERSION_MISMATCH");
        current.registerVersion(oldLoop);
        assert.equal((await current.driveTurn(h.executionId))?.waitKind, "WaitEvent");
        current.deliverEvent(h.executionId, "go", {});
        assert.equal((await current.driveTurn(h.executionId))?.result, "34.00");
        console.log(version, "suspended loop blocked incompatible plan and finished on retained plan");
      } finally {
        legacy.close();
      }
    }

    if (["0.1.3", "0.1.4", "0.1.5", "0.1.6", "0.1.7", "0.1.8"].includes(version)) {
      // Both compilers see the same source. The new continuation must be able to
      // finish an old checkpoint without registering the original workflow.
      writeFileSync(file("terminal.ts"), terminalWorkflow);
      execFileSync(process.execPath, ["node_modules/@premierdev/cli/dist/cli.js", "compile", "terminal.ts", "-o", "terminal-old.ts"], { cwd: dir, env, stdio: "inherit" });
      const compiled = compileFile(file("terminal.ts"), file("terminal-new.ts"));
      assert.ok(compiled.ok, JSON.stringify(compiled.diagnostics));
      const { Add: oldAdd } = await load("terminal-old.ts");
      const { Add: newAdd } = await load("terminal-new.ts");
      if (version === "0.1.3") assert.equal(oldAdd.terminalSteps, undefined);
      else assert.ok(oldAdd.terminalSteps);
      assert.ok(newAdd.terminalSteps);
      assert.equal(newAdd.replayPlanHash, oldAdd.replayPlanHash);
      const legacy = await createTestRuntime();
      try {
        const h = await legacy.start(oldAdd, { amount: 40 });
        assert.equal(h.status()?.waitKind, "WaitEvent");
        const current = new PremierCellRuntime({ storage: legacy.storage, clock: legacy.clock });
        current.registerVersion(newAdd);
        const { completed } = current.dispatchEvent(h.executionId, "go", { amount: 2 });
        assert.equal(completed?.status, "COMPLETED");
        assert.deepEqual(completed?.result, { value: 42 });
        assert.deepEqual(current.getExecutionState(h.executionId), completed);
        console.log(version, "terminal upgrade resumed the old checkpoint with the new continuation");
      } finally {
        legacy.close();
      }
    }

    for (const scenario of ["approve", "decline", "missing", "interrupted"]) {
      calls.length = keys.length = 0;
      const legacy = await createTestRuntime();
      try {
        const id = "order" + (version === "0.1.0" ? "/" : ":") + scenario;
        if (scenario === "interrupted") {
          legacy.setCrashHook("after-run:hold", () => { throw Object.assign(new Error("crash"), { code: "INJECTED_CRASH" }); });
        }
        const h = await legacy.start(previous, { order: id }, { executionId: id });
        assert.equal(h.status()?.status, "RUNNING");
        assert.deepEqual(calls, ["hold"]);
        const current = new PremierCellRuntime({ storage: legacy.storage, clock: legacy.clock });
        if (scenario !== "missing") current.registerVersion(previous);
        current.registerVersion(candidate);
        if (scenario === "interrupted") {
          await current.driveTurn(id);
          assert.deepEqual(calls, ["hold", "hold"]);
          assert.equal(keys[0], keys[1]);
        }
        current.deliverEvent(id, "approval", { approved: scenario !== "decline" });
        const done = await current.driveTurn(id);
        if (scenario === "missing") {
          assert.equal(done?.status, "BLOCKED");
          assert.equal(done.error?.code, "PREMIER_E_VERSION_MISMATCH");
          assert.deepEqual(calls, ["hold"]);
        } else if (scenario === "decline") {
          assert.equal(done?.status, "FAILED");
          assert.match(done.error?.message ?? "", /declined/);
          assert.deepEqual(calls, ["hold", "release"]);
        } else {
          assert.equal(done?.status, "COMPLETED");
          assert.deepEqual(done.result, { order: id, receipt: "receipt" });
          assert.deepEqual(calls, scenario === "interrupted" ? ["hold", "hold", "capture"] : ["hold", "capture"]);
        }
        if (version !== "0.1.0" && version !== "0.1.1") {
          for (const [i, key] of keys.entries()) {
            assert.match(key, calls[i] === "release" ? /^comp:v2:[a-f0-9]{64}$/ : /^idem:v2:[a-f0-9]{64}$/);
          }
        } else {
          assert.ok(keys.every(key => key.includes(id)), "legacy provider key format must survive the upgrade");
        }
        assert.equal(new Set(keys).size, scenario === "missing" ? 1 : 2);
        console.log(version, scenario, done.status, calls.join(", "));
      } finally {
        legacy.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
