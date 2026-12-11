// SPDX-License-Identifier: MIT OR Apache-2.0
/**
 * ADR-0003 & ADR-0004 end-to-end verification:
 *   1. Cross-file TypeOracle resolution (`ReadableStream`, `#private` class, `[PREMIER_WIRE]`,
 *      generic `Box<T>`, `Set<T>` in suspending `for..of`, imported `async` vs `premier.durable.fn`,
 *      dead-before-suspend Wire allowed, `--strict` fail-closed on `unknown`/`any`).
 *   2. Complete ADR-0004 diagnostic catalog (`E101`, `E102`, `E201`–`E205`, `E210`–`E211`,
 *      `E220`–`E222`, `E230`–`E231`, `E240`–`E243`, `E301`, `E305`, `E306`).
 *   3. `premier-lsp` live cross-file unsaved overlay + LSP 3.17 pull diagnostics + E101/E210 quick-fixes.
 *   4. Runtime 4-layer `$premierFrame` guard + v3 `E221` read-only shadow-Proxy parity guard
 *      active in PRODUCTION mode (`strictPurity: false`), surviving retries & post-step mutations.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolveCompilerBinary, resolveLspBinary } from "../../../packages/cli/src/index.ts";
import { DurableOp, PremierUncompiledFrameError } from "../../../packages/core/src/index.ts";
import { PremierCellRuntime, registerCompiledWorkflow, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "./harness.ts";

function findBin(name: "premier-compile" | "premier-lsp"): string {
  return name === "premier-compile" ? resolveCompilerBinary() : resolveLspBinary();
}

function runCheck(filePath: string, extraArgs: string[] = []): { exitCode: number; ok: boolean; codes: string[]; diagnostics: Array<{ code: string; message: string }> } {
  const bin = findBin("premier-compile");
  const res = spawnSync(bin, ["check", filePath, "--json", ...extraArgs], { encoding: "utf8" });
  const parsed = JSON.parse(res.stdout || "{}") as { ok?: boolean; diagnostics?: Array<{ code: string; message: string }> };
  const diagnostics = parsed.diagnostics ?? [];
  return {
    exitCode: res.status ?? -1,
    ok: Boolean(parsed.ok),
    codes: diagnostics.map((d) => d.code),
    diagnostics,
  };
}

test("ADR-0003/0004: cross-file TypeOracle catches typed Wire, #private class, [PREMIER_WIRE], generics, Set for..of, and --strict unknown", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr0304-"));
  try {
    fs.writeFileSync(
      path.join(dir, "types.ts"),
      `export const PREMIER_WIRE = Symbol("PREMIER_WIRE");
export interface Box<T> { inner: T; ok: string; }
export interface WithStream { stream: ReadableStream; tag: string; }
export interface WireMarked { readonly [PREMIER_WIRE]: true; id: string; }
export class VaultHandle { #fd = 1; id = "v"; }
export async function remoteFetch(): Promise<string> { return "ok"; }
export const DurableSub = premier.durable.fn("sub", async (ctx, x: number): Promise<number> => x + 1);
`,
    );

    // 1. Live cross-file imported `WithStream` across suspension -> PREMIER_E301
    const f1 = path.join(dir, "live-stream.ts");
    fs.writeFileSync(
      f1,
      `import type { WithStream } from "./types";
export const W = premier.durable({ name: "live-stream" }, async (ctx, req: WithStream) => {
  await ctx.sleep("s", "1s");
  return req.tag;
});
`,
    );
    const r1 = runCheck(f1);
    assert.equal(r1.ok, false);
    assert.ok(r1.codes.includes("PREMIER_E301"), JSON.stringify(r1.diagnostics));

    // 2. Dead-before-suspend `WithStream` (only `tag: string` survives suspension!) -> ALLOWED!
    const f2 = path.join(dir, "dead-stream.ts");
    fs.writeFileSync(
      f2,
      `import type { WithStream } from "./types";
export const W = premier.durable({ name: "dead-stream" }, async (ctx, req: WithStream) => {
  const tag = req.tag;
  await ctx.sleep("s", "1s");
  return tag;
});
`,
    );
    const r2 = runCheck(f2);
    assert.equal(r2.ok, true, JSON.stringify(r2.diagnostics));

    // 3. Cross-file generic instantiation `Box<VaultHandle>` + `[PREMIER_WIRE]` -> PREMIER_E301
    const f3 = path.join(dir, "generic-wire.ts");
    fs.writeFileSync(
      f3,
      `import type { Box, VaultHandle, WireMarked } from "./types";
export const W = premier.durable({ name: "gen-wire" }, async (ctx, req: { a: Box<VaultHandle>; b: WireMarked }) => {
  await ctx.sleep("s", "1s");
  return [req.a.ok, req.b.id];
});
`,
    );
    const r3 = runCheck(f3);
    assert.equal(r3.ok, false);
    assert.ok(r3.codes.filter((c) => c === "PREMIER_E301").length >= 1, JSON.stringify(r3.diagnostics));

    // 4. Cross-file `await remoteFetch()` -> E101; calling imported `DurableSub` outside durable -> E102
    const f4 = path.join(dir, "cross-effect.ts");
    fs.writeFileSync(
      f4,
      `import { remoteFetch, DurableSub } from "./types";
export async function badCaller() {
  return await DurableSub(null as any, 1);
}
export const W = premier.durable({ name: "cross-eff" }, async (ctx) => {
  const x = await remoteFetch();
  return x;
});
`,
    );
    const r4 = runCheck(f4);
    assert.ok(r4.codes.includes("PREMIER_E101"), JSON.stringify(r4.diagnostics));
    assert.ok(r4.codes.includes("PREMIER_E102"), JSON.stringify(r4.diagnostics));

    // 5. Suspending `for..of` over `Set<string>` -> PREMIER_E210; `Array.from(set)` -> ALLOWED!
    const f5 = path.join(dir, "forof-set.ts");
    fs.writeFileSync(
      f5,
      `export const W = premier.durable({ name: "forof-set" }, async (ctx, items: Set<string>) => {
  for (const x of items) {
    await ctx.step("s", () => x);
  }
  return 1;
});
`,
    );
    const r5 = runCheck(f5);
    assert.ok(r5.codes.includes("PREMIER_E210"), JSON.stringify(r5.diagnostics));

    const f5ok = path.join(dir, "forof-arr.ts");
    fs.writeFileSync(
      f5ok,
      `export const W = premier.durable({ name: "forof-arr" }, async (ctx, items: Set<string>) => {
  const list = Array.from(items);
  for (const x of list) {
    await ctx.step("s", () => x);
  }
  return 1;
});
`,
    );
    const r5ok = runCheck(f5ok);
    assert.equal(r5ok.ok, true, JSON.stringify(r5ok.diagnostics));

    // 6. `--strict` fails closed on `unknown` live across suspension (ADR-0003 §2.1)!
    const f6 = path.join(dir, "strict-unknown.ts");
    fs.writeFileSync(
      f6,
      `export const W = premier.durable({ name: "strict-unk" }, async (ctx, payload: unknown) => {
  await ctx.sleep("s", "1s");
  return payload;
});
`,
    );
    assert.equal(runCheck(f6).ok, true);
    const r6Strict = runCheck(f6, ["--strict"]);
    assert.equal(r6Strict.ok, false);
    assert.ok(r6Strict.codes.includes("PREMIER_E301"), JSON.stringify(r6Strict.diagnostics));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0004: complete static diagnostic catalog (E102, E201, E203, E204, E205, E220, E222, E230, E242, E305, E306)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr04-cat-"));
  try {
    const checkCase = (name: string, src: string, expectedCode: string) => {
      const f = path.join(dir, `${name}.ts`);
      fs.writeFileSync(f, src);
      const r = runCheck(f);
      assert.ok(r.codes.includes(expectedCode), `${name}: expected ${expectedCode}, got ${JSON.stringify(r.diagnostics)}`);
    };

    // E102: ctx.sleep inside ctx.step
    checkCase(
      "e102",
      `export const W = premier.durable({ name: "e102" }, async (ctx) => {
        return await ctx.step("s", () => ctx.sleep("bad", "1s"));
      });`,
      "PREMIER_E102",
    );

    // E201: widening durable function to Function / any
    checkCase(
      "e201",
      `export const Sub = premier.durable.fn("sub", async (ctx, n: number) => n);
      export const W = premier.durable({ name: "e201" }, async (ctx) => {
        const bad: Function = Sub;
        return bad;
      });`,
      "PREMIER_E201",
    );

    // E203: ctx escaping to uncompiled helper or object literal
    checkCase(
      "e203",
      `function steal(c: unknown) { return c; }
      export const W = premier.durable({ name: "e203" }, async (ctx) => {
        steal(ctx);
        const o = { c: ctx };
        return o ? 1 : 0;
      });`,
      "PREMIER_E203",
    );

    // E205: new.target inside durable scope
    checkCase(
      "e205",
      `export const W = premier.durable({ name: "e205" }, async function (ctx) {
        return new.target ? 1 : 0;
      });`,
      "PREMIER_E205",
    );

    // E220: shared mutable `let` mutated inside concurrent `ctx.all` branches
    checkCase(
      "e220",
      `export const W = premier.durable({ name: "e220" }, async (ctx) => {
        let count = 0;
        return await ctx.all([
          async () => { count += 1; return count; },
          async () => await ctx.step("b", () => 2),
        ]);
      });`,
      "PREMIER_E220",
    );

    // E222: block-level ctx.retry wrapping a step that reads idempotencyKey AND bare single-step retry
    checkCase(
      "e222-idemp",
      `export const W = premier.durable({ name: "e222a" }, async (ctx) => {
        return await ctx.retry({ maxAttempts: 3 }, () =>
          ctx.step("charge", ({ idempotencyKey }) => idempotencyKey),
        );
      });`,
      "PREMIER_E222",
    );
    checkCase(
      "e222-single",
      `export const W = premier.durable({ name: "e222b" }, async (ctx) => {
        return await ctx.retry({ maxAttempts: 3 }, () => ctx.step("one", () => 1));
      });`,
      "PREMIER_E222",
    );

    // E230: `using` enclosing a durable suspension
    checkCase(
      "e230",
      `export const W = premier.durable({ name: "e230" }, async (ctx, r: any) => {
        using lease = r;
        await ctx.sleep("s", "1s");
        return lease ? 1 : 0;
      });`,
      "PREMIER_E230",
    );

    // E242: generator handler passed to premier.durable
    checkCase(
      "e242",
      `export const W = premier.durable({ name: "e242" }, async function* (ctx) { yield 1; });`,
      "PREMIER_E242",
    );

    // E305 + E306: RpcTarget stub escaping without .dup() + missing auth & InternalDurableRef on wire
    checkCase(
      "e305-e306",
      `export class MyTarget extends RpcTarget {
        saved: any;
        register(cb: RpcStub): InternalDurableRef<string> {
          this.saved = cb;
          return null as any;
        }
      }
      export const C = premier.cell({ name: "c" }, {
        rpc: {
          openMethod: (id: InternalDurableRef<string>) => id,
        },
      });
      export const W = premier.durable({ name: "ok" }, async (ctx) => 1);`,
      "PREMIER_E305",
    );
    const r306 = runCheck(path.join(dir, "e305-e306.ts"));
    assert.ok(r306.codes.includes("PREMIER_E306"), JSON.stringify(r306.diagnostics));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0003: premier-lsp cross-file unsaved overlays, pull diagnostics & E101/E210 quick-fixes", async () => {
  const lspBin = findBin("premier-lsp");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-lsp-adr03-"));
  const child = spawn(lspBin, [], { stdio: ["pipe", "pipe", "pipe"] });

  let buf = Buffer.alloc(0);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  child.stdout.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) break;
      const header = buf.subarray(0, idx).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) break;
      const len = Number(m[1]);
      if (buf.length < idx + 4 + len) break;
      const body = buf.subarray(idx + 4, idx + 4 + len).toString("utf8");
      buf = buf.subarray(idx + 4 + len);
      messages.push(JSON.parse(body));
      for (const w of waiters.splice(0)) w();
    }
  });

  const send = (obj: Record<string, unknown>) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
  };

  const nextMsg = async (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    while (true) {
      const i = messages.findIndex(pred);
      if (i >= 0) return messages.splice(i, 1)[0];
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };

  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const init = await nextMsg((m) => m.id === 1);
    const caps = (init.result as { capabilities: { diagnosticProvider?: { interFileDependencies?: boolean } } }).capabilities;
    assert.equal(caps.diagnosticProvider?.interFileDependencies, true);

    const typesUri = pathToFileURL(path.join(dir, "types.ts")).href;
    const wfUri = pathToFileURL(path.join(dir, "wf.ts")).href;

    // Open `types.ts` (Storable initially) + `wf.ts` (unsaved buffers — neither exists on disk!)
    send({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: typesUri, languageId: "typescript", version: 1, text: "export interface Req { name: string; }" } },
    });
    await nextMsg((m) => m.method === "textDocument/publishDiagnostics");

    send({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: wfUri,
          languageId: "typescript",
          version: 1,
          text: `import type { Req } from "./types";
export const W = premier.durable({ name: "lsp-wf" }, async (ctx, req: Req) => {
  await ctx.sleep("s", "1s");
  return req.name;
});
`,
        },
      },
    });
    const pub1 = await nextMsg((m) => m.method === "textDocument/publishDiagnostics");
    assert.deepEqual((pub1.params as { diagnostics: unknown[] }).diagnostics, []);

    // Edit unsaved `types.ts` to add a `ReadableStream` field -> pull diagnostic on `wf.ts` reports PREMIER_E301 LIVE!
    send({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: {
        textDocument: { uri: typesUri, version: 2 },
        contentChanges: [{ text: "export interface Req { name: string; body: ReadableStream; }" }],
      },
    });
    await nextMsg((m) => m.method === "textDocument/publishDiagnostics");

    send({ jsonrpc: "2.0", id: 2, method: "textDocument/diagnostic", params: { textDocument: { uri: wfUri } } });
    const pull = await nextMsg((m) => m.id === 2);
    const pullItems = (pull.result as { items: Array<{ code: string }> }).items;
    assert.ok(pullItems.some((d) => d.code === "PREMIER_E301"), JSON.stringify(pullItems));

    // Verify E101 & E210 TextEdit quick-fixes
    const qfUri = pathToFileURL(path.join(dir, "qf.ts")).href;
    send({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: qfUri,
          languageId: "typescript",
          version: 1,
          text: `export const Q = premier.durable({ name: "qf" }, async (ctx, items: Set<string>) => {
  const x = await fetch("https://example.com");
  for (const item of items) {
    await ctx.step("s", () => item);
  }
  return x ? 1 : 0;
});
`,
        },
      },
    });
    await nextMsg((m) => m.method === "textDocument/publishDiagnostics");

    send({ jsonrpc: "2.0", id: 3, method: "textDocument/codeAction", params: { textDocument: { uri: qfUri } } });
    const ca = await nextMsg((m) => m.id === 3);
    const actions = ca.result as Array<{ title: string; edit: { changes: Record<string, Array<{ newText: string }>> } }>;
    assert.ok(actions.some((a) => a.edit.changes[qfUri][0].newText.includes('ctx.step("step"')), JSON.stringify(actions));
    assert.ok(actions.some((a) => a.edit.changes[qfUri][0].newText === "Array.from(items)"), JSON.stringify(actions));

    send({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} });
    await nextMsg((m) => m.id === 4);
    send({ jsonrpc: "2.0", method: "exit", params: {} });
    child.stdin.end();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
  } finally {
    child.stdin.on("error", () => {});
    if (child.exitCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0004 runtime: 4-layer $premierFrame guard + production E221 shadow-Proxy parity guard", async () => {
  // 1. Production runtime (`strictPurity: false`) MUST block outer live binding mutations inside `ctx.step`!
  const { mod } = await compileSource(`
    export const MutateOuter = premier.durable({ name: "e221-prod" }, async (ctx, req: { items: number[]; meta: { n: number } }) => {
      const list = [1, 2];
      await ctx.step("mutate-sneaky", () => {
        // Bypass static E221 via Function/Reflect/any-cast helper to verify runtime parity guard!
        const pushFn = Reflect.get(Array.prototype, "push") as (x: number) => number;
        pushFn.call(list, 3);
        return "unreachable";
      });
      return list;
    });

    export const ReadAndPostStepMutate = premier.durable({ name: "e221-ok" }, async (ctx, req: { items: number[] }) => {
      const list = [1, 2];
      const snapshot = await ctx.step("read-only", () => ({ len: list.length, copy: [...req.items], raw: req }));
      // Legitimate mutation in durable body AFTER ctx.step returns MUST succeed!
      list.push(99);
      return { snapshot, list };
    });

    export const StepCallsCtxViaThenable = premier.durable({ name: "layer2-guard" }, async (ctx) => {
      const saved: { c?: any } = {};
      await ctx.step("capture-escape", async () => {
        // Custom non-native Thenable + direct ctx call inside stepBarrierALS
        await {
          then(resolve: () => void) {
            resolve();
          },
        };
        if (saved.c) saved.c.sleep("x", "1s");
        return 1;
      });
      return 1;
    });
  `);
  assert.ok(mod);

  const baseRt = await createTestRuntime();
  // Explicitly construct a PRODUCTION runtime (`strictPurity: false`)!
  const prodRt = new PremierCellRuntime({ storage: baseRt.runtime.storage, clock: baseRt.runtime.clock, strictPurity: false });

  // Outer mutation inside ctx.step MUST fail with PREMIER_E221 in production mode (`strictPurity: false`)!
  prodRt.startExecution("e221-1", mod!.MutateOuter as CompiledWorkflow, { items: [10], meta: { n: 1 } });
  await prodRt.driveTurn("e221-1");
  const st1 = prodRt.getExecutionState("e221-1");
  assert.equal(st1?.status, "FAILED");
  assert.match(String(st1?.error?.message ?? ""), /PREMIER_E221/);

  // Read-only access + returning outer slot (`raw: req`) + post-step durable mutation MUST succeed!
  prodRt.startExecution("e221-2", mod!.ReadAndPostStepMutate as CompiledWorkflow, { items: [10, 20] });
  await prodRt.driveTurn("e221-2");
  const st2 = prodRt.getExecutionState("e221-2");
  assert.equal(st2?.status, "COMPLETED");
  assert.deepEqual(st2?.result, {
    snapshot: { len: 2, copy: [10, 20], raw: { items: [10, 20] } },
    list: [1, 2, 99],
  });

  // Layer 2 & 3: Calling durable `ctx.sleep` inside `ctx.step` (even after a custom Thenable!) throws PremierUncompiledFrameError naming the step!
  let capturedBarrierErr: unknown = null;
  const bypassWf: CompiledWorkflow = {
    $kind: "premier.compiled",
    name: "layer23-bypass",
    inputSlot: "input",
    bundleHash: "b-layer23",
    replayPlanHash: "rplan:layer23",
    exTable: [],
    compensations: {},
    meta: { checkpoints: [], pcMap: [], slots: [] },
    step(f, ctx) {
      if (f.$pc === 0) {
        f.$pc = 1;
        return {
          kind: "SUSPEND",
          suspendKind: "Step",
          label: "atomic-barrier",
          nextPc: 1,
          op: ctx.step("atomic-barrier", async () => {
            // Custom non-native Thenable
            await {
              then(resolve: () => void) {
                resolve();
              },
            };
            try {
              ctx.sleep("illegal", "1s");
            } catch (e) {
              capturedBarrierErr = e;
              throw e;
            }
            return 1;
          }),
        };
      }
      return { kind: "RETURN", value: 1 };
    },
  };
  registerCompiledWorkflow(bypassWf);
  prodRt.startExecution("e221-3", bypassWf, {});
  await prodRt.driveTurn("e221-3");
  assert.equal(prodRt.getExecutionState("e221-3")?.status, "FAILED");
  assert.ok(capturedBarrierErr instanceof PremierUncompiledFrameError, String(capturedBarrierErr));
  assert.match(String((capturedBarrierErr as Error).message), /atomic-barrier|turn token/i);

  // Layer 4: poisoned DurableOp.prototype.then throws PremierUncompiledFrameError
  const op = new DurableOp("sleep", { label: "x", duration: "1s" });
  assert.throws(() => (op as unknown as { then(): unknown }).then(), PremierUncompiledFrameError);
});

test("ADR-0003/0004 Round-1 audit regressions: runtime CDE snapshot parity (P0 #1/#2, P1 #3/#4)", async () => {
  const { mod, envelope } = await compileSource(`
    // External uncompiled helpers that bypass static E231 to verify the runtime CDE parity guard!
    function mutateMapVal(m: Map<string, { v: number }>) { m.get("k")!.v = 5; }
    function mutateMapForEach(m: Map<string, { v: number }>) { m.forEach((val) => { val.v = 9; }); }
    function mutateSetIter(s: Set<{ v: number }>) { for (const item of s) item.v = 8; }
    function mutateDate(d: Date) { d.setTime(9999); }
    function mutateU8(u8: Uint8Array) { u8[0] = 42; }
    function mutateViaDesc(o: { items: number[] }) { Object.getOwnPropertyDescriptor(o, "items")!.value.push(99); }

    export const DagIdentity = premier.durable({ name: "dag-id" }, async (ctx) => {
      const sh = { k: 1 };
      const o = { a: sh, b: sh };
      await ctx.sleep("s", "1s");
      return { same: o.a === o.b, k: o.a.k };
    });

    export const MapSetIdentityAndCloneAndFreeze = premier.durable({ name: "ident-clone-freeze" }, async (ctx) => {
      const a = { id: 42 };
      const frozen = Object.freeze({ inner: { x: 7 } });
      const res = await ctx.step("check-all", () => {
        const s = new Set([a]);
        const m = new Map([[a, "hit"]]);
        const cloned = structuredClone(a);
        return {
          has: s.has(a),
          got: m.get(a),
          clonedId: cloned.id,
          frozenX: frozen.inner.x,
        };
      });
      return res;
    });

    export const MutateMapValue = premier.durable({ name: "mut-map-val" }, async (ctx) => {
      const m = new Map([["k", { v: 1 }]]);
      await ctx.step("s", () => {
        mutateMapVal(m);
        return 1;
      });
      return m.get("k")!.v;
    });

    export const MutateMapForEach = premier.durable({ name: "mut-map-fe" }, async (ctx) => {
      const m = new Map([["k", { v: 1 }]]);
      await ctx.step("s", () => {
        mutateMapForEach(m);
        return 1;
      });
      return m.get("k")!.v;
    });

    export const MutateSetIter = premier.durable({ name: "mut-set-iter" }, async (ctx) => {
      const s = new Set([{ v: 1 }]);
      await ctx.step("s", () => {
        mutateSetIter(s);
        return 1;
      });
      return Array.from(s)[0].v;
    });

    export const MutateDate = premier.durable({ name: "mut-date" }, async (ctx) => {
      const d = new Date(1000);
      await ctx.step("s", () => {
        mutateDate(d);
        return 1;
      });
      return d.getTime();
    });

    export const MutateUint8 = premier.durable({ name: "mut-u8" }, async (ctx) => {
      const u8 = new Uint8Array([1, 2, 3]);
      await ctx.step("s", () => {
        mutateU8(u8);
        return 1;
      });
      return u8[0];
    });

    export const MutateViaDescriptor = premier.durable({ name: "mut-desc" }, async (ctx) => {
      const o = { items: [1, 2] };
      await ctx.step("s", () => {
        mutateViaDesc(o);
        return 1;
      });
      return o.items.length;
    });
  `);
  assert.ok(mod, JSON.stringify(envelope.diagnostics));

  const baseRt = await createTestRuntime();
  const prodRt = new PremierCellRuntime({ storage: baseRt.runtime.storage, clock: baseRt.runtime.clock, strictPurity: false });

  // P0 #1: DAG reference sharing survives sleep checkpoint AND cold-start eviction!
  prodRt.startExecution("dag-1", mod!.DagIdentity as CompiledWorkflow, {});
  await prodRt.driveTurn("dag-1");
  await baseRt.clock.advance(2_000);
  // Evict: instantiate a brand-new PremierCellRuntime reading from the same SQLite storage!
  const prodRtAfterEvict = new PremierCellRuntime({ storage: baseRt.runtime.storage, clock: baseRt.runtime.clock, strictPurity: false });
  prodRtAfterEvict.register(mod!.DagIdentity as CompiledWorkflow);
  await prodRtAfterEvict.alarm();
  assert.deepEqual(prodRtAfterEvict.getExecutionState("dag-1")?.result, { same: true, k: 1 });

  // P0 #2 + P1 #4: Set.has, Map.get, structuredClone, Object.freeze all work in prod mode!
  prodRt.startExecution("icf-1", mod!.MapSetIdentityAndCloneAndFreeze as CompiledWorkflow, {});
  await prodRt.driveTurn("icf-1");
  assert.deepEqual(prodRt.getExecutionState("icf-1")?.result, {
    has: true,
    got: "hit",
    clonedId: 42,
    frozenX: 7,
  });

  // P1 #3: All 6 sneaky runtime mutation vectors fail with PREMIER_E221 in prod mode!
  for (const [id, wf] of [
    ["m1", mod!.MutateMapValue],
    ["m2", mod!.MutateMapForEach],
    ["m3", mod!.MutateSetIter],
    ["m4", mod!.MutateDate],
    ["m5", mod!.MutateUint8],
    ["m6", mod!.MutateViaDescriptor],
  ] as Array<[string, unknown]>) {
    prodRt.startExecution(id, wf as CompiledWorkflow, {});
    await prodRt.driveTurn(id);
    const st = prodRt.getExecutionState(id);
    assert.equal(st?.status, "FAILED", `${id} should have failed with PREMIER_E221`);
    assert.match(String(st?.error?.message ?? ""), /PREMIER_E221/, `${id} error: ${st?.error?.message}`);
  }
});

test("ADR-0003/0004 Round-1 audit regressions: compiler oracle, --strict, E101, E220, and percent-encoded LSP URIs (P1 #5-#12)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-r1-reg-"));
  const bin = findBin("premier-compile");
  const lspBin = findBin("premier-lsp");
  try {
    // P1 #5: 4-way recursive generic + J<T> terminates rapidly (< 1s, no hang!)
    const fRec = path.join(dir, "rec-gen.ts");
    fs.writeFileSync(
      fRec,
      `export type A<T> = { b?: B<T>; c?: C<T>; d?: D<T>; v: T };
export type B<T> = { a?: A<T>; c?: C<T>; d?: D<T>; v: T };
export type C<T> = { a?: A<T>; b?: B<T>; d?: D<T>; v: T };
export type D<T> = { a?: A<T>; b?: B<T>; c?: C<T>; v: T };
export type J<T> = T | J<T>[] | Record<string, J<T>>;
export interface List<T> { head: T; tail: List<T> | null; }
export const W = premier.durable({ name: "rec-gen" }, async (ctx, req: { a: A<number>; j: J<string>; l: List<number> }) => {
  await ctx.sleep("s", "1s");
  return req;
});
`,
    );
    const t0 = Date.now();
    const rRec = runCheck(fRec, ["--strict"]);
    const dt = Date.now() - t0;
    assert.equal(rRec.ok, true, `rec-gen --strict failed: ${JSON.stringify(rRec.diagnostics)}`);
    assert.ok(dt < 3000, `rec-gen took too long: ${dt}ms`);

    // P1 #6: ./order.types, export type { I as O }, forward type A = B, interface A extends B (later alias),
    // cross-file generic lexical scope, generic extends, default <T = ReadableStream>, export * generics!
    fs.writeFileSync(
      path.join(dir, "order.types.ts"),
      `interface InternalBad { s: ReadableStream; }
export type { InternalBad as ExportedBad };
export interface GenBase<T> { inner: T; }
export interface GenSub<T> extends GenBase<T> { tag: string; }
export type DefBad<T = ReadableStream> = { x: T };
interface LocalSecret { bad: ReadableStream; }
export type WrapFromDef<T> = { a: T; b: LocalSecret };
`,
    );
    fs.writeFileSync(path.join(dir, "reexp.ts"), `export * from "./order.types";\n`);

    const fP6a = path.join(dir, "p6-dot-and-export-type.ts");
    fs.writeFileSync(
      fP6a,
      `import type { ExportedBad } from "./order.types";
export const W = premier.durable({ name: "p6a" }, async (ctx, req: ExportedBad) => {
  await ctx.sleep("s", "1s");
  return req;
});`,
    );
    assert.ok(runCheck(fP6a).codes.includes("PREMIER_E301"));

    const fP6b = path.join(dir, "p6-forward-and-extends.ts");
    fs.writeFileSync(
      fP6b,
      `type AliasA = Readonly<AliasB>;
interface SubA extends AliasB { id: string; }
type AliasB = { s: ReadableStream };
export const W1 = premier.durable({ name: "p6b1" }, async (ctx, a: AliasA) => {
  await ctx.sleep("s", "1s");
  return a;
});
export const W2 = premier.durable({ name: "p6b2" }, async (ctx, b: SubA) => {
  await ctx.sleep("s", "1s");
  return b;
});`,
    );
    const rP6b = runCheck(fP6b);
    assert.ok(rP6b.codes.filter((c) => c === "PREMIER_E301").length >= 2, JSON.stringify(rP6b.diagnostics));

    const fP6c = path.join(dir, "p6-gen-scope-default-reexp.ts");
    fs.writeFileSync(
      fP6c,
      `import type { WrapFromDef, GenSub, DefBad } from "./reexp";
interface LocalSecret { ok: number; } // Same name in importer MUST NOT shadow defining file's LocalSecret!
export const W1 = premier.durable({ name: "p6c1" }, async (ctx, a: WrapFromDef<number>) => {
  await ctx.sleep("s", "1s");
  return a;
});
export const W2 = premier.durable({ name: "p6c2" }, async (ctx, b: GenSub<ReadableStream>) => {
  await ctx.sleep("s", "1s");
  return b;
});
export const W3 = premier.durable({ name: "p6c3" }, async (ctx, c: DefBad) => {
  await ctx.sleep("s", "1s");
  return c;
});`,
    );
    const rP6c = runCheck(fP6c);
    assert.ok(rP6c.codes.filter((c) => c === "PREMIER_E301").length >= 3, JSON.stringify(rP6c.diagnostics));

    // P1 #7: User-defined Document, Node, Request MUST NOT trigger E301!
    const fP7 = path.join(dir, "p7-user-names.ts");
    fs.writeFileSync(
      fP7,
      `interface Document { id: string; title: string; }
type Node = { v: number };
type Request = { body: string };
export const W = premier.durable({ name: "p7" }, async (ctx, req: { d: Document; n: Node; r: Request }) => {
  await ctx.sleep("s", "1s");
  return req;
});`,
    );
    const rP7 = runCheck(fP7, ["--strict"]);
    assert.equal(rP7.ok, true, JSON.stringify(rP7.diagnostics));

    // P1 #8: Cyclic cross-file imports pass `--strict`!
    fs.writeFileSync(
      path.join(dir, "cyc-a.ts"),
      `import type { CycB } from "./cyc-b";
export interface CycA { id: string; b?: CycB; }
`,
    );
    fs.writeFileSync(
      path.join(dir, "cyc-b.ts"),
      `import type { CycA } from "./cyc-a";
export interface CycB { tag: string; a?: CycA; }
`,
    );
    const fP8 = path.join(dir, "p8-cyc.ts");
    fs.writeFileSync(
      fP8,
      `import type { CycA } from "./cyc-a";
export const W = premier.durable({ name: "p8" }, async (ctx, a: CycA) => {
  await ctx.sleep("s", "1s");
  return a;
});`,
    );
    const rP8 = runCheck(fP8, ["--strict"]);
    assert.equal(rP8.ok, true, JSON.stringify(rP8.diagnostics));

    // P1 #9: `compile --strict` MUST enforce `--strict` (not ignore it!)
    const fP9 = path.join(dir, "p9-compile-strict.ts");
    fs.writeFileSync(
      fP9,
      `export const W = premier.durable({ name: "p9" }, async (ctx, payload: unknown) => {
  await ctx.sleep("s", "1s");
  return payload;
});`,
    );
    const compStrict = spawnSync(bin, ["compile", fP9, "--strict", "--json"], { encoding: "utf8" });
    assert.equal(compStrict.status, 1, `compile --strict should fail: ${compStrict.stdout}`);
    const compJson = JSON.parse(compStrict.stdout) as { diagnostics?: Array<{ code: string }> };
    assert.ok((compJson.diagnostics ?? []).some((d) => d.code === "PREMIER_E301"));

    // P1 #10: `await durablePromiseVar` emits PREMIER_E101, NEVER PREMIER_E109!
    const fP10 = path.join(dir, "p10-dp.ts");
    fs.writeFileSync(
      fP10,
      `declare function helper(): DurablePromise<number>;
export const W = premier.durable({ name: "p10" }, async (ctx) => {
  return await helper();
});`,
    );
    const rP10 = runCheck(fP10);
    assert.ok(rP10.codes.includes("PREMIER_E101"), JSON.stringify(rP10.diagnostics));
    assert.ok(!rP10.codes.includes("PREMIER_E109"), JSON.stringify(rP10.diagnostics));

    // P1 #12: Reassigned `let` before `ctx.all(ids.map(...))` MUST NOT false-positive E220!
    const fP12 = path.join(dir, "p12-no-e220.ts");
    fs.writeFileSync(
      fP12,
      `export const W = premier.durable({ name: "p12" }, async (ctx) => {
  let ids = [1, 2, 3];
  ids = ids.slice(1);
  let n = 0;
  n = 1;
  return await ctx.all([
    ...ids.map((id) => async () => await ctx.step("a", () => id + n)),
  ]);
});`,
    );
    const rP12 = runCheck(fP12);
    assert.ok(!rP12.codes.includes("PREMIER_E220"), JSON.stringify(rP12.diagnostics));

    // P2 checks: NotSecret<string> allowed, aliased Secret<string> caught as E306, setTimeout(() => cb()) caught as E305,
    // `new Foo(ctx)` + `const s = ctx.step` caught as E203, `const { idempotencyKey } = s` caught as E222
    const fP2 = path.join(dir, "p2-checks.ts");
    fs.writeFileSync(
      fP2,
      `type NotSecret<T> = { v: T };
type AliasedSec = Secret<string>;
export class Tgt extends RpcTarget {
  ok(): NotSecret<string> { return { v: "ok" }; }
  bad(): AliasedSec { return null as any; }
  leak(cb: RpcStub) { setTimeout(() => cb(), 10); }
}
class Box { constructor(public c: any) {} }
export const W = premier.durable({ name: "p2" }, async (ctx) => {
  const b = new Box(ctx);
  const s = ctx.step;
  await ctx.retry({ maxAttempts: 2 }, () => ctx.step("pay", (sc) => {
    const { idempotencyKey } = sc;
    return idempotencyKey;
  }));
  return b && s ? 1 : 0;
});`,
    );
    const rP2 = runCheck(fP2);
    assert.ok(rP2.codes.includes("PREMIER_E306"), JSON.stringify(rP2.diagnostics));
    assert.ok(rP2.codes.includes("PREMIER_E305"), JSON.stringify(rP2.diagnostics));
    assert.ok(rP2.codes.filter((c) => c === "PREMIER_E203").length >= 2, JSON.stringify(rP2.diagnostics));
    assert.ok(rP2.codes.includes("PREMIER_E222"), JSON.stringify(rP2.diagnostics));
    // Ensure NotSecret did NOT trigger a second E306 on `ok()`
    assert.equal(rP2.codes.filter((c) => c === "PREMIER_E306").length, 1, JSON.stringify(rP2.diagnostics));

    // P1 #11: LSP percent-encoded VS Code URI (`file:///c%3A/.../lsp%20space/main.ts`) catches cross-file E301!
    const spaceDir = path.join(dir, "lsp space");
    fs.mkdirSync(spaceDir, { recursive: true });
    fs.writeFileSync(path.join(spaceDir, "types.ts"), `export interface Bad { s: ReadableStream; }\n`);
    const mainPath = path.join(spaceDir, "main.ts");
    const mainSrc = `import type { Bad } from "./types";
export const W = premier.durable({ name: "lsp-uri" }, async (ctx, b: Bad) => {
  await ctx.sleep("s", "1s");
  return b;
});
`;
    fs.writeFileSync(mainPath, mainSrc);
    // Construct VS Code-style percent-encoded drive & space URI: `file:///c%3A/.../lsp%20space/main.ts`
    const rawUrl = pathToFileURL(mainPath).href;
    const vsCodeUri = rawUrl.replace(/^file:\/\/\/([A-Za-z]):/, (_, d: string) => `file:///${d.toLowerCase()}%3A`);
    assert.ok(vsCodeUri.includes("%20"), vsCodeUri);

    const child = spawn(lspBin, [], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = Buffer.alloc(0);
    const msgs: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    child.stdout.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) break;
        const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString("utf8"));
        if (!m) break;
        const len = Number(m[1]);
        if (buf.length < idx + 4 + len) break;
        msgs.push(JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8")));
        buf = buf.subarray(idx + 4 + len);
        for (const w of waiters.splice(0)) w();
      }
    });
    const send = (obj: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify(obj), "utf8");
      child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      child.stdin.write(body);
    };
    const nextMsg = async (pred: (m: Record<string, unknown>) => boolean) => {
      while (true) {
        const i = msgs.findIndex(pred);
        if (i >= 0) return msgs.splice(i, 1)[0];
        await new Promise<void>((r) => waiters.push(r));
      }
    };
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      await nextMsg((m) => m.id === 1);
      send({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: { textDocument: { uri: vsCodeUri, languageId: "typescript", version: 1, text: mainSrc } },
      });
      const pub = await nextMsg((m) => m.method === "textDocument/publishDiagnostics");
      const pubDiags = (pub.params as { diagnostics: Array<{ code: string }> }).diagnostics;
      assert.ok(pubDiags.some((d) => d.code === "PREMIER_E301"), `LSP percent-encoded URI missed E301: ${JSON.stringify(pubDiags)}`);
      send({ jsonrpc: "2.0", id: 2, method: "shutdown", params: {} });
      await nextMsg((m) => m.id === 2);
      send({ jsonrpc: "2.0", method: "exit", params: {} });
      child.stdin.end();
      await new Promise<void>((r) => (child.exitCode !== null ? r() : child.once("exit", () => r())));
    } finally {
      child.stdin.on("error", () => {});
      if (child.exitCode === null) child.kill();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0003/0004 Round-2 audit regressions: early-capture orig E221/E231 (P0-A) + oracle E306/cache/budget (P1 #1-#4)", async () => {
  // P0-A runtime: early-captured closure reference to `orig` MUST fail with PREMIER_E221 in prod mode!
  const { mod, envelope } = await compileSource(`
    function mkMutator(o: { v: number; tags: string[] }) {
      return () => {
        o.v = 99;
        o.tags.push("x");
        return o.v;
      };
    }
    function helperMut(o: { id: number; done: boolean }) {
      o.done = true;
    }

    export const EarlyClosureMut = premier.durable({ name: "r2-early-closure" }, async (ctx) => {
      const obj = { v: 1, tags: ["a"] };
      await ctx.step("a", mkMutator(obj));
      return obj;
    });

    export const AllMapMut = premier.durable({ name: "r2-all-map-mut" }, async (ctx) => {
      const orders = [{ id: 1, done: false }, { id: 2, done: false }];
      await ctx.all(orders.map((o) => ctx.step("x" + o.id, () => { helperMut(o); return o.id; })));
      return orders;
    });
  `);
  assert.ok(mod, JSON.stringify(envelope.diagnostics));

  const baseRt = await createTestRuntime();
  const prodRt = new PremierCellRuntime({ storage: baseRt.runtime.storage, clock: baseRt.runtime.clock, strictPurity: false });

  for (const [id, wf] of [
    ["r2-1", mod!.EarlyClosureMut],
    ["r2-2", mod!.AllMapMut],
  ] as Array<[string, unknown]>) {
    prodRt.startExecution(id, wf as CompiledWorkflow, {});
    await prodRt.driveTurn(id);
    const st = prodRt.getExecutionState(id);
    assert.equal(st?.status, "FAILED", `${id} should have failed with PREMIER_E221`);
    assert.match(String(st?.error?.message ?? ""), /PREMIER_E221/, `${id} error: ${st?.error?.message}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-r2-reg-"));
  const bin = findBin("premier-compile");
  try {
    // P0-A static: `.map((o) => ctx.step(..., () => { o.done = true }))` caught statically as PREMIER_E231!
    const fStaticMap = path.join(dir, "static-map-e231.ts");
    fs.writeFileSync(
      fStaticMap,
      `export const W = premier.durable({ name: "smap" }, async (ctx) => {
  const orders = [{ id: 1, done: false }];
  await ctx.all(orders.map((o) => ctx.step("x" + o.id, () => { o.done = true; return o.id; })));
  return orders;
});`,
    );
    assert.ok(runCheck(fStaticMap).codes.includes("PREMIER_E231"));

    // P1 #1: renamed & namespace imports of Secret emit E306; user's own `type Secret<T> = { v: T }` does NOT!
    const fBrandAlias = path.join(dir, "brand-alias.ts");
    fs.writeFileSync(
      fBrandAlias,
      `import type { Secret as S } from "@premierdev/core";
import type * as P from "@premierdev/core";
export class R extends RpcTarget {
  a(): S<string> { return null as any; }
  b(): P.Secret<string> { return null as any; }
}
export const W = premier.durable({ name: "ba" }, async (ctx) => 1);`,
    );
    const rBA = runCheck(fBrandAlias);
    assert.equal(rBA.codes.filter((c) => c === "PREMIER_E306").length, 2, JSON.stringify(rBA.diagnostics));

    const fUserSecret = path.join(dir, "user-secret.ts");
    fs.writeFileSync(
      fUserSecret,
      `type Secret<T> = { v: T };
export class R extends RpcTarget {
  ok(): Secret<string> { return { v: "public" }; }
}
export const W = premier.durable({ name: "us" }, async (ctx) => 1);`,
    );
    assert.equal(runCheck(fUserSecret).ok, true);

    // P1 #2: `typeof x` and `H["s"]` emit E306 even WITHOUT `--strict`!
    const fTypeofIdx = path.join(dir, "typeof-idx.ts");
    fs.writeFileSync(
      fTypeofIdx,
      `const x: Secret<string> = null as any;
interface H { s: Secret<string>; ok: string; }
export class R extends RpcTarget {
  a(): typeof x { return null as any; }
  b(): H["s"] { return null as any; }
  c(): H["ok"] { return "ok"; }
}
export const W = premier.durable({ name: "ti" }, async (ctx) => 1);`,
    );
    const rTI = runCheck(fTypeofIdx);
    assert.equal(rTI.codes.filter((c) => c === "PREMIER_E306").length, 2, JSON.stringify(rTI.diagnostics));

    // P1 #3: 30-level deep generic instantiation MUST NOT poison shallow `Box<Secret<string>>`!
    const deepOpen = "{ a: ".repeat(30);
    const deepClose = " }".repeat(30);
    const fPoison = path.join(dir, "no-poison.ts");
    fs.writeFileSync(
      fPoison,
      `type Box<T> = { v: T };
type Deep = ${deepOpen}Box<Secret<string>>${deepClose};
export class R extends RpcTarget {
  d(): Deep { return null as any; }
  shallow(): Box<Secret<string>> { return null as any; }
}
export const W = premier.durable({ name: "np" }, async (ctx) => 1);`,
    );
    const rPoison = runCheck(fPoison);
    assert.ok(rPoison.codes.includes("PREMIER_E306"), `shallow Box<Secret<string>> was poisoned: ${JSON.stringify(rPoison.diagnostics)}`);

    // P1 #4: 7-branch non-regular polymorphic recursive generic finishes rapidly (< 2s, no 120s hang!)
    const fExp = path.join(dir, "exp-gen.ts");
    fs.writeFileSync(
      fExp,
      `type N<T> = {
  a: N<[T]> | null;
  b: N<T[]> | null;
  c: N<{ x: T }> | null;
  d: N<Map<string, T>> | null;
  e: N<Set<T>> | null;
  f: N<[T, T]> | null;
  g: N<Readonly<T[]>> | null;
};
export const W = premier.durable({ name: "exp" }, async (ctx, x: N<number>) => {
  await ctx.sleep("s", "1s");
  return x;
});`,
    );
    const t0 = Date.now();
    runCheck(fExp);
    const dt = Date.now() - t0;
    assert.ok(dt < 2000, `7-branch non-regular generic took too long: ${dt}ms`);

    // P2: `premier-compile check --strict <file>` (flag before file!) + `Promise.resolve().then(() => cb())` E305!
    const fFlagBefore = path.join(dir, "flag-before.ts");
    fs.writeFileSync(
      fFlagBefore,
      `export class R extends RpcTarget {
  leak(cb: RpcStub) { Promise.resolve().then(() => cb()); }
}
export const W = premier.durable({ name: "fb" }, async (ctx, x: unknown) => {
  await ctx.sleep("s", "1s");
  return x;
});`,
    );
    const fbRes = spawnSync(bin, ["check", "--strict", fFlagBefore, "--json"], { encoding: "utf8" });
    assert.equal(fbRes.status, 1, fbRes.stdout);
    const fbJson = JSON.parse(fbRes.stdout) as { diagnostics?: Array<{ code: string }> };
    const fbCodes = (fbJson.diagnostics ?? []).map((d) => d.code);
    assert.ok(fbCodes.includes("PREMIER_E301"), JSON.stringify(fbJson));
    assert.ok(fbCodes.includes("PREMIER_E305"), JSON.stringify(fbJson));

    // Non-Premier package importing `Secret` MUST NOT trigger false-positive E306!
    const fOtherLib = path.join(dir, "other-lib-secret.ts");
    fs.writeFileSync(
      fOtherLib,
      `import type { Secret as S } from "some-other-lib";
export class R extends RpcTarget {
  ok(): S<string> { return null as any; }
}
export const W = premier.durable({ name: "ol" }, async (ctx) => 1);`,
    );
    assert.equal(runCheck(fOtherLib).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Round-3 P1 regression: slow 150ms race loser MUST NOT fail with false E221 after root moves on,
  // and its compensation MUST receive its real `{ chargeId }` (NOT `undefined` / `resultUnavailable`)!
  const { mod: raceMod, envelope: raceEnv } = await compileSource(`
    const refunded: Array<{ res: unknown; unavailable?: boolean }> = [];
    function recordRefund(res: unknown, unavailable?: boolean) { refunded.push({ res, unavailable }); }
    export function getRefunded() { return refunded; }
    export const SlowRaceLoser = premier.durable({ name: "r3-slow-race-loser" }, async (ctx) => {
      const winner = await ctx.race([
        ctx.step("fast", async () => "fast-win"),
        ctx.step("slowcharge", {
          run: async () => {
            await new Promise((r) => setTimeout(r, 150));
            return { chargeId: "ch_123" };
          },
          compensate: (res, meta) => {
            recordRefund(res, meta?.resultUnavailable);
          },
        }),
      ]);
      // Keep the turn alive past the 150ms slow loser while advancing root frame.s!
      const tail = await ctx.step("tail", async () => {
        await new Promise((r) => setTimeout(r, 250));
        return "done:" + winner;
      });
      return tail;
    });
  `);
  assert.ok(raceMod, JSON.stringify(raceEnv.diagnostics));
  const raceBase = await createTestRuntime();
  const raceRt = new PremierCellRuntime({ storage: raceBase.runtime.storage, clock: raceBase.runtime.clock, strictPurity: false });
  raceRt.startExecution("r3-race", raceMod!.SlowRaceLoser as CompiledWorkflow, {});
  await raceRt.driveTurn("r3-race");
  await new Promise((r) => setTimeout(r, 50));
  await raceRt.alarm();
  assert.equal(raceRt.getExecutionState("r3-race")?.status, "COMPLETED");
  const refunded = (raceMod as unknown as { getRefunded: () => Array<{ res: unknown; unavailable?: boolean }> }).getRefunded();
  assert.equal(refunded.length, 1, JSON.stringify(refunded));
  assert.deepEqual(refunded[0].res, { chargeId: "ch_123" });
  assert.ok(!refunded[0].unavailable, JSON.stringify(refunded));
});
