// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { startNodeHost } from "../../packages/runtime/src/node-host.ts";
import { compileSource, harnessImport } from "../../tests/e2e/compiler/harness.ts";
import { createQuoteRoutes } from "./routes.ts";
import { createApprovalService } from "./approval.ts";
import { openNodeSqliteStorage } from "../../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore } from "../../packages/runtime/src/transition-driver.ts";

test("a function can execute directly on a shared store across four independent host bindings", async t => {
  const dir = mkdtempSync(join(tmpdir(), "premier-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL("./approval.cell.ts", import.meta.url), "utf8");
  const { mod, envelope } = await compileSource(source.replace("../../packages/core/src/index.ts", harnessImport("packages/core/src/index.ts")));
  assert.ok(mod?.Approval, JSON.stringify(envelope.diagnostics));
  const workflow = mod.Approval;
  const headers = { authorization: "Bearer fixture" };
  let now = 100;
  async function invoke<T>(fn: (app: ReturnType<typeof createApprovalService>) => Promise<T>) {
    const storage = openNodeSqliteStorage(join(dir, "approval.sqlite"));
    try {
      return await fn(createApprovalService({
        workflow, store: createSqliteTransitionStore(storage), now: () => now,
        async authorize(header) { return header === headers.authorization ? "demo" : null; },
      }));
    } finally { storage.close(); }
  }
  const path = "/approval/1";
  const url = "https://example.invalid" + path;
  const start = await invoke(app => app.lambda({ requestContext: { http: { method: "POST" } }, headers,
    rawPath: path, rawQueryString: "" }));
  assert.equal(start.statusCode, 200);
  assert.equal(JSON.parse(start.body).phase, "waiting");
  const approve = () => invoke(app => app.azure(new Request(url + "?units=4", { method: "PUT", headers })));
  assert.equal(JSON.parse((await approve()).body).phase, "sleeping");
  assert.equal((await approve()).status, 409);
  assert.deepEqual(await invoke(app => app.poll()), []);
  now += 60_000;
  assert.equal((await invoke(app => app.poll()))[0].outcome.status, "fulfilled");
  let response = "";
  await invoke(app => app.express({ method: "GET", originalUrl: path, headers }, {
    status(code) { assert.equal(code, 200); }, set() {}, send(body) { response = body; },
  }));
  assert.deepEqual(JSON.parse(response), { phase: "completed", result: { cents: 500 } });
  assert.equal((await invoke(app => app.fetch(new Request(url)))).status, 403);
  assert.equal(await (await invoke(app => app.fetch(new Request(url, { headers })))).text(), response);
});

// Compile the actual example. The compiler harness copies it into a temporary directory.
const source = readFileSync(new URL("./quote.cell.ts", import.meta.url), "utf8");
const { mod, envelope } = await compileSource(source.replace("../../packages/core/src/index.ts", harnessImport("packages/core/src/index.ts")));
assert.ok(mod?.Quote, JSON.stringify(envelope.diagnostics));

type Call = (method: string, query: string, authorization?: string) => Promise<{ status: number; body: string }>;
function adapters(routes: ReturnType<typeof createQuoteRoutes>): Record<string, Call> {
  const url = "https://quotes.example.invalid/quote?";
  return {
    async vercel(method, query, authorization) {
      const request = new Request(url + query, { method, headers: authorization ? { authorization } : {} });
      const response = await routes.vercel[method === "GET" ? "GET" : "POST"](request);
      return { status: response.status, body: await response.text() };
    },
    async lambda(method, query, authorization) {
      const response = await routes.lambda({ requestContext: { http: { method } }, rawPath: "/quote", rawQueryString: query, headers: { authorization } });
      return { status: response.statusCode, body: response.body };
    },
    azure(method, query, authorization) {
      return routes.azure(new Request(url + query, { method, headers: authorization ? { authorization } : {} }));
    },
    async google(method, query, authorization) {
      const response = { status: 0, body: "" };
      await routes.google({ method, originalUrl: "/quote?" + query, headers: { authorization } }, {
        status(code) { response.status = code; },
        set() {},
        send(body) { response.body = body; },
      });
      return response;
    },
  };
}

test("Fetch in workerd and four function contracts share durable results across a Node restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "premier-portable-"));
  const filename = join(dir, "quotes.sqlite");
  const secret = crypto.randomUUID();
  const cellId = "pricing";
  let authorizedCalls = 0;
  async function boot() {
    return startNodeHost({
      filename, port: 0, cellId, workflows: [mod!.Quote],
      rpcKeyRing: { activeKid: "k1", keys: { k1: secret } },
      authorize({ keyId, method, cellId: signedCell }) {
        authorizedCalls++;
        return keyId === "k1" && signedCell === cellId && ["premier.start", "premier.status"].includes(method);
      },
    });
  }
  let host = await boot();
  t.after(async () => { await host.close(); rmSync(dir, { recursive: true, force: true }); });
  // Bundle for a Web-only runtime. No Node polyfills or provider SDKs.
  const bundle = await build({
    stdin: { resolveDir: import.meta.dirname, contents: `
      import { createQuoteRoutes } from "./routes.ts";
      export default {
        fetch(request, env) {
          return createQuoteRoutes({
            baseUrl: env.URL, secret: env.KEY, cellId: "pricing", kid: "k1",
            async authorize(header) { return header === "Bearer editor" ? "demo" : null; },
          }).fetch(request);
        },
      };
    ` },
    bundle: true, write: false, platform: "neutral", format: "esm", logLevel: "silent",
  });
  async function edge(method: "GET" | "POST") {
    const mf = new Miniflare(convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "quote.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08",
      bindings: { URL: host.url, KEY: secret },
    }));
    try {
      const url = "https://quotes.example.invalid/quote?slot=1" + (method === "POST" ? "&units=3" : "");
      const result = await mf.dispatchFetch(url, { method, headers: { authorization: "Bearer editor" } });
      assert.equal(result.status, 200, await result.clone().text());
      assert.deepEqual(await result.json(), { slot: "1", status: "COMPLETED", cents: 375 });
    } finally {
      await mf.dispose();
    }
  }
  function connect() {
    return adapters(createQuoteRoutes({
      baseUrl: host.url, cellId, secret, kid: "k1",
      async authorize(header, operation) {
        if (header === "Bearer reader" && operation === "read") return "demo";
        if (header === "Bearer editor") return "demo";
        if (header === "Bearer other") return "another";
        return null;
      },
    }));
  }
  await edge("POST");
  const clients = connect();
  for (const [index, [provider, call]] of Object.entries(clients).entries()) {
    const payload = "slot=" + (index + 1) + "&units=3";
    const before = authorizedCalls;
    assert.equal((await call("POST", payload)).status, 403, provider);
    assert.equal((await call("POST", payload, "Bearer reader")).status, 403, provider);
    assert.equal((await call("POST", "slot=1&units=101", "Bearer editor")).status, 400, provider);
    assert.equal((await call("GET", "slot=1&slot=2", "Bearer reader")).status, 400, provider);
    assert.equal(authorizedCalls, before);
    const first = await call("POST", payload, "Bearer editor");
    assert.equal(first.status, 200, provider + ": " + first.body);
    assert.equal(JSON.parse(first.body).cents, 375);
    assert.equal((await call("POST", payload, "Bearer editor")).body, first.body);
    assert.equal((await call("POST", payload.replace("units=3", "units=4"), "Bearer editor")).status, 409);
    assert.equal((await call("GET", "slot=" + (index + 1), "Bearer other")).status, 404);
  }
  await host.close();
  host = await boot();
  await edge("GET");
  for (const call of Object.values(connect())) {
    for (const slot of ["1", "2", "3", "4"]) {
      const read = await call("GET", "slot=" + slot, "Bearer reader");
      assert.equal(read.status, 200);
      assert.deepEqual(JSON.parse(read.body), { slot, status: "COMPLETED", cents: 375 });
    }
  }
});
