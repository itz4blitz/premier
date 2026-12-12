// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { runInNewContext, Script } from "node:vm";
import { brotliCompressSync, constants } from "node:zlib";
import { encode } from "@premierdev/cde";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { TEMPLATES } from "../src/generated/playground.ts";
import { COMPILER_PANEL } from "../src/compiler-panel.ts";
import { renderDemoHtml } from "../src/ui.ts";

const output = resolve(import.meta.dirname, "../.cloudflare/output/v1/workers/default");
const assets = resolve(output, "assets");
const wasm = readFileSync(resolve(assets, "compiler/premier.wasm"));
const worker = readFileSync(resolve(assets, "compiler/worker.js"), "utf8");

interface Reply {
  id: number;
  phase: "syntax" | "full" | "error";
  result: {
    ok: boolean;
    diagnostics: Array<{ code: string; start: { line: number } }>;
    functions: Array<{ checkpoints: Array<{ label: string; kind: string }> }>;
    jsCode: string;
    sourceMap: string;
    lock: { integrity: string };
    diff: { overallClass: string } | null;
    entryFrames: number[][];
  };
}

function browserCompiler() {
  const replies: Reply[] = [];
  let loads = 0;
  const self = {
    postMessage(data: Reply) { replies.push(structuredClone(data)); },
    onmessage: async (_event: unknown) => {},
  };
  runInNewContext(worker, {
    self, TextEncoder, TextDecoder, WebAssembly,
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(url, "./premier.wasm");
      assert.equal(init.credentials, "omit");
      assert.equal(init.mode, "same-origin");
      assert.equal(init.body, undefined);
      loads++;
      return new Response(wasm);
    },
  });
  let nextId = 0;
  return async (source: string, baseline = source, input: unknown = null) => {
    const id = ++nextId;
    replies.length = 0;
    await self.onmessage({ data: { id, source, baseline, input } });
    assert.equal(loads, 1);
    assert.deepEqual(replies.map(r => [r.id, r.phase]), [[id, "syntax"], [id, "full"]], JSON.stringify(replies).slice(0, 250));
    return replies[1].result;
  };
}

test("all templates compile in the packaged Worker with real frame bytes and no host imports", async () => {
  const module = await WebAssembly.compile(wasm);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const compile = browserCompiler();
  const input = { orderId: "é👋", amountCents: 49000, metadata: [true, null, -2.5] };
  for (const [name, source] of Object.entries(TEMPLATES)) {
    const result = await compile(source, source, input);
    assert.equal(result.ok, true, name + JSON.stringify(result.diagnostics));
    assert.ok(result.functions[0].checkpoints.length > 1);
    assert.match(result.jsCode, /switch\s*\(\$f\.\$pc\)/);
    assert.match(result.lock.integrity, /^lock1:/);
    assert.equal(result.diff, null);
    assert.equal(JSON.parse(result.sourceMap).version, 3);
    assert.deepEqual(result.entryFrames[0], [...encode({ input }, "STORAGE_LOCAL")]);
    assert.deepEqual(await compile(source, source, input), result);
  }
});

test("unsaved edits change lock classification, diagnostics and IR, never run code", async () => {
  const compile = browserCompiler();
  const original = TEMPLATES.sleep;
  const edited = original.replace("edge-alarm", "new-alarm");
  const changed = await compile(edited, original);
  assert.equal(changed.ok, true);
  assert.ok(changed.functions[0].checkpoints.some(cp => cp.label === "new-alarm" && cp.kind === "Sleep"));
  assert.ok(changed.diff?.overallClass);
  const rejected = await compile(original.replace("ctx.sleep", "fetch"), original);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.diagnostics.some(d => d.code === "PREMIER_E101" && d.start.line > 0));
  assert.equal(rejected.jsCode, undefined);
  assert.equal((await compile("const x = (")).ok, false);
  assert.equal((await compile("x".repeat(65_537))).ok, false);
  const inert = await compile('throw new Error("must never execute");\n' + original);
  assert.equal(inert.ok, true);
  assert.match(inert.jsCode, /must never execute/);
});

test("packaged demo and compiler assets share a workerd routing table and meet the Brotli cap", async (t) => {
  const config = JSON.parse(readFileSync(resolve(output, "worker.config.json"), "utf8"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: readFileSync(resolve(output, "bundle/worker.js"), "utf8") }],
    compatibilityDate: config.compatibilityDate,
    compatibilityFlags: config.compatibilityFlags,
    durableObjects: { DEMO_CELL: { className: "DemoCell", useSQLite: true } },
    assets: {
      directory: assets,
      routerConfig: { has_user_worker: true },
      assetConfig: {
        html_handling: config.assets.htmlHandling,
        not_found_handling: config.assets.notFoundHandling,
      },
    },
  }));
  try {
    const get = (path: string) => mf.dispatchFetch("https://demo.premier.dev" + path);
    const homepage = await get("/");
    assert.equal(homepage.status, 200);
    const html = await homepage.text();
    assert.match(html, /Local compiler/);
    assert.ok(html.includes(COMPILER_PANEL));
    new Script(html.split("<script>")[1].split("</script>")[0]);
    const health = await get("/api/health");
    assert.deepEqual(await health.json(), { ok: true, service: "premier-demo" });
    const code = await get("/compiler/worker.js");
    assert.match(code.headers.get("content-type") ?? "", /javascript/);
    assert.equal(await code.text(), worker);
    const binary = await get("/compiler/premier.wasm");
    assert.match(binary.headers.get("content-type") ?? "", /application\/wasm/);
    assert.deepEqual(Buffer.from(await binary.arrayBuffer()), wasm);
    const size = [worker, html, wasm].reduce((total, source) => total + brotliCompressSync(source, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 8 },
    }).length, 0);
    t.diagnostic("WASM + Worker + HTML shell: " + size + " Brotli bytes");
    assert.ok(size <= 1800 * 1024);
  } finally {
    await mf.dispose();
  }
});

test("the editor loads compilation separately from deploying and running a workflow", () => {
  const html = renderDemoHtml();
  assert.ok(html.includes(COMPILER_PANEL));
  assert.ok(COMPILER_PANEL.includes('new Worker("/compiler/worker.js")'));
  assert.doesNotMatch(COMPILER_PANEL, /innerHTML|fetch\(|\beval\(|new Function|\/api\//);
  const start = html.slice(html.indexOf("async function startCurrentMode()"), html.indexOf('api("/api/start"'));
  assert.ok(start.includes("body.sessionId = state.sessionId"));
  assert.doesNotMatch(start, /sourceOf|compiler|\.getValue\(|pm_edit_/);
});
