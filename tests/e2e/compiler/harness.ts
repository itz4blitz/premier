// SPDX-License-Identifier: MIT OR Apache-2.0
// Differential compiler harness: compile a TypeScript source with the native compiler and run the
// output on the test runtime, or run the same source uncompiled against a stub ctx, so results and
// the ordered step log can be compared.

import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCompiler, type CompilerEnvelope } from "../../../packages/cli/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { parseDurationMs, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";

// Keep generated sources on the checkout drive. The compiler verifies relative Premier
// imports against this workspace and rejects file: URLs when Windows TEMP is elsewhere.
const fixtureRoot = path.resolve(import.meta.dirname, "../../../target");
fs.mkdirSync(fixtureRoot, { recursive: true });
const TMP = fs.mkdtempSync(path.join(fixtureRoot, "premier-compiler-e2e-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let seq = 0;

/** writeModule creates each source in a direct child of TMP. */
export function harnessImport(file: string): string {
  const target = path.resolve(import.meta.dirname, "../../..", file);
  return `../${path.relative(TMP, target).replace(/\\/g, "/")}`;
}

// Uncompiled, `premier.durable(cfg, handler)` is just the handler.
const plain = (_cfg: unknown, handler: unknown) => handler;
(globalThis as Record<string, unknown>).premier ??= { durable: Object.assign(plain, { fn: plain }) };

export interface RunOpts {
  /** Compiled run only: rebuild the runtime from storage after every checkpoint, or after those the function picks. */
  evict?: boolean | (() => boolean);
  /** Payloads for `ctx.waitEvent`, by event name. */
  events?: Record<string, unknown>;
  /** Sibling modules the source imports, by file name. */
  files?: Record<string, string>;
  /** Which export to run natively (default: the first durable export). */
  exportName?: string;
  /** Observe module-local instrumentation on the native side of a differential run. */
  onNativeLoad?: (module: Record<string, unknown>) => void;
  /** Import-free differential programs can run without creating two temp directories per seed. */
  standalone?: boolean;
  onWait?: (label: string, slots: Uint8Array) => void;
}

export type Outcome = { ok: true; value: unknown; steps: string[] } | { ok: false; error: string; steps: string[] };

export function writeModule(tsSource: string, files: Record<string, string> = {}): string {
  const dir = path.join(TMP, `m${++seq}`);
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
  }
  const srcPath = path.join(dir, "source.ts");
  fs.writeFileSync(srcPath, tsSource, "utf8");
  return srcPath;
}

/** Import-free fuzz modules only. Use the same Node type erasure as disk-backed tests. */
export async function loadBatchModule(code: string): Promise<Record<string, CompiledWorkflow>> {
  const js = stripTypeScriptTypes(code, { mode: "strip" });
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}

/**
 * Compile `tsSource`; `mod` is the emitted module loaded untouched, or null when the compiler
 * refused it. `outRel` is where the output goes, relative to the source's directory.
 */
export async function compileSource(tsSource: string, files: Record<string, string> = {}, outRel = "source.compiled.ts") {
  const srcPath = writeModule(tsSource, files);
  const outPath = path.join(path.dirname(srcPath), outRel);
  const res = runCompiler(["compile", srcPath, "--json", "-o", outPath]);
  // A crashed compiler prints no envelope; report that as a failure instead of a JSON parse error.
  const envelope: CompilerEnvelope = res.stdout.trimStart().startsWith("{")
    ? JSON.parse(res.stdout)
    : { schemaVersion: "", command: "compile", ok: false, exitCode: res.exitCode, durationMs: 0, data: {}, diagnostics: [] };
  const mod = envelope.ok ? ((await import(pathToFileURL(outPath).href)) as Record<string, CompiledWorkflow>) : null;
  return { envelope, mod, exitCode: res.exitCode, stderr: res.stderr ?? "", srcPath, outPath };
}

/** Run a compiled workflow to completion on `createTestRuntime`, logging each step callback that really runs. */
export async function runCompiled(workflow: CompiledWorkflow, input: unknown, opts: RunOpts = {}): Promise<Outcome> {
  const steps: string[] = [];
  const events = opts.events ?? {};
  const evictNow = () => (typeof opts.evict === "function" ? opts.evict() : !!opts.evict);
  // Evictions here come right after a step whose receipt is stored: the step log must match native, with no body run twice.
  const rt = await createTestRuntime({ gated: process.env.PREMIER_TEST_GATED ? "landed" : undefined });
  const crash = () => {
    throw Object.assign(new Error("harness eviction"), { code: "INJECTED_CRASH" });
  };
  type Ctx = { step(label: string, fnOrOpts: unknown): unknown };
  const instrument = (workflow: CompiledWorkflow): CompiledWorkflow => ({
    ...workflow,
    step: (frame, ctx, resumeVal, hasResume) =>
      workflow.step(
        frame,
        {
          ...(ctx as Ctx),
          step(label: string, fnOrOpts: unknown) {
            const o = typeof fnOrOpts === "function" ? { run: fnOrOpts } : { ...(fnOrOpts as { run: unknown }) };
            const run = o.run as (s: unknown) => unknown;
            // Every run of a body is logged: a step that ran twice, failed or not, shows up as a difference from native.
            o.run = (s: unknown) => {
              steps.push(label);
              return run(s);
            };
            if (evictNow()) rt.setCrashHook(`after-step:${label}`, crash);
            return (ctx as Ctx).step(label, o);
          },
        },
        resumeVal,
        hasResume,
      ),
  });
  const logged = instrument(workflow);
  if (workflow.functions) Object.assign(logged, {
    functions: workflow.functions.map(fn => ({ ...instrument(fn), argumentSlots: fn.argumentSlots })),
  });
  try {
    const h = await rt.start(logged, structuredClone(input));
    for (let turn = 0; turn < 10_000 && h.status()?.status === "RUNNING"; turn++) {
      const fib = rt.storage.get(
        `SELECT status, wait_kind, wait_event, wake_at_ms FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
        [h.executionId],
      );
      if (fib?.status !== "WAITING") {
        await rt.simulateEviction(h); // resumes a turn cut short by an injected eviction
        continue;
      }
      if (opts.onWait) {
        const parked = rt.storage.get(
          "SELECT wait_label, slots_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'",
          [h.executionId],
        )!;
        opts.onWait(String(parked.wait_label), parked.slots_cde as Uint8Array);
      }
      if (evictNow()) await rt.simulateEviction(h);
      const name = String(fib.wait_event);
      try {
        if (fib.wait_kind === "WaitEvent" && name in events) await rt.deliverEvent(h, name, events[name]);
        else if (fib.wake_at_ms != null) await rt.clock.advance(Number(fib.wake_at_ms) - rt.clock.now());
        else break; // parked on an event the test did not supply
      } catch (e) {
        // An eviction injected into the turn this woke up; the next pass resumes it.
        if ((e as { code?: string })?.code !== "INJECTED_CRASH") throw e;
      }
    }
    const st = h.status();
    return st?.status === "COMPLETED"
      ? { ok: true, value: st.result, steps }
      : { ok: false, error: st?.error?.message ?? String(st?.status), steps };
  } finally {
    rt.close();
  }
}

/** Run the same source as plain JavaScript: `ctx.step` calls the callback and records the label. */
export async function runNative(tsSource: string, input: unknown, opts: RunOpts = {}): Promise<Outcome> {
  const mod = (opts.standalone
    ? await loadBatchModule(tsSource)
    : await import(pathToFileURL(writeModule(tsSource, opts.files)).href)) as Record<string, unknown>;
  opts.onNativeLoad?.(mod);
  const handlerOf = (v: unknown) => (typeof v === "function" ? v : (v as { handler?: unknown } | null)?.handler);
  const handler = handlerOf(opts.exportName ? mod[opts.exportName] : Object.values(mod).find((v) => typeof handlerOf(v) === "function"));
  assert.equal(typeof handler, "function", "source has no durable export to run natively");
  const steps: string[] = [];
  const events = opts.events ?? {};
  let nowMs = Date.UTC(2026, 11, 9, 12, 0, 0); // createTestRuntime's default clock start
  let ids = 0;
  // What a saga does without a compiler: undo the steps that finished, newest first, when the workflow fails.
  const undo: Array<() => unknown> = [];
  const secret = (ref: unknown) => ref;
  type Undo = (arg: unknown, c: unknown) => unknown;
  const ctx = {
    async step(label: string, fnOrOpts: unknown) {
      steps.push(label);
      const o = (typeof fnOrOpts === "function" ? { run: fnOrOpts } : fnOrOpts) as { run: (c: unknown) => unknown; compensate?: unknown };
      const idempotencyKey = `idem:${label}`;
      const result = await o.run({ idempotencyKey, attempt: 1, signal: new AbortController().signal, secret });
      if (typeof o.compensate === "function") undo.push(() => (o.compensate as Undo)(result, { secret, idempotencyKey }));
      return result;
    },
    mutate: async (_label: string, fn: (storage: unknown, args: unknown) => unknown, args: unknown) => fn(undefined, args),
    sleep: async (_label: string, duration: string | number) => void (nowMs += parseDurationMs(duration)),
    async waitEvent(_label: string, name: string) {
      if (name in events) return events[name];
      throw new Error(`Timeout waiting for event "${name}"`);
    },
    now: async () => nowMs,
    uuid: () => `uuid-${++ids}`,
    random: () => 0.5,
    secret: (keyName: string) => keyName,
    onRollback(label: string, fn: unknown, arg: unknown) {
      if (typeof fn === "function") undo.push(() => (fn as Undo)(arg, { secret, idempotencyKey: `idem:${label}` }));
    },
    all: (ops: unknown[]) => Promise.all(ops),
    race: (ops: unknown[]) => Promise.race(ops),
    map: (items: unknown[], fn: (item: unknown, i: number) => unknown) => Promise.all(items.map(fn)),
  };
  try {
    return { ok: true, value: await (handler as (c: unknown, i: unknown) => unknown)(ctx, structuredClone(input)), steps };
  } catch (err) {
    for (const fn of undo.reverse()) await fn();
    return { ok: false, error: (err as { message?: string })?.message ?? String(err), steps };
  }
}

/** Compile, then assert the compiled run (with and without evictions) matches the native run. */
export async function assertSameAsNative(tsSource: string, input: unknown, opts: RunOpts = {}): Promise<Outcome> {
  const { envelope, mod } = await compileSource(tsSource, opts.files);
  assert.equal(envelope.ok, true, `compiler refused the source: ${JSON.stringify(envelope.diagnostics)}`);
  const exportName = opts.exportName ?? Object.keys(mod!).find((k) => mod![k]?.$kind === "premier.compiled");
  assert.ok(exportName, "compiled module has no durable export");
  const wf = mod![exportName];
  const native = await runNative(tsSource, input, { ...opts, exportName });
  for (const evict of [false, true]) {
    assert.deepEqual(await runCompiled(wf, input, { ...opts, evict }), native, `compiled (evict=${evict}) differs from native`);
  }
  return native;
}

export interface Diagnostic {
  code: string;
  message: string;
  start: { line: number; col_utf16: number };
  suggested_fix: string | null;
}

/** Assert the compiler refuses `tsSource` (exit 1, no output) with diagnostic `code`, and return that diagnostic. */
export async function assertRefused(tsSource: string, code: string): Promise<Diagnostic> {
  const { envelope, exitCode, outPath } = await compileSource(tsSource);
  const diagnostics = envelope.diagnostics as Diagnostic[];
  assert.equal(envelope.ok, false, "compiler accepted a source it must refuse");
  assert.equal(exitCode, 1);
  assert.equal(fs.existsSync(outPath), false, "a refused compile must not write output");
  const d = diagnostics.find((x) => x.code === code);
  assert.ok(d, `expected ${code}, got ${JSON.stringify(diagnostics.map((x) => `${x.code}: ${x.message}`))}`);
  assert.ok(d.suggested_fix, `${code} carries a suggested rewrite`);
  return d;
}
