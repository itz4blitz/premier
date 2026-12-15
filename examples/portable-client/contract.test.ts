// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startNodeHost } from "../../packages/runtime/src/node-host.ts";
import { compileSource, harnessImport } from "../../tests/e2e/compiler/harness.ts";
import { createQuoteRoutes } from "./routes.ts";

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
      const response = await routes.lambda({ requestContext: { http: { method } }, rawQueryString: query, headers: { authorization } });
      return { status: response.statusCode, body: response.body };
    },
    azure(method, query, authorization) {
      return routes.azure({ method, url: url + query, headers: new Headers(authorization ? { authorization } : {}) });
    },
    async google(method, query, authorization) {
      const response = { status: 0, body: "" };
      await routes.google({ method, originalUrl: "/quote?" + query, get: () => authorization }, {
        status(code) { response.status = code; },
        set() {},
        send(body) { response.body = body; },
      });
      return response;
    },
  };
}

test("four HTTP contracts use one signed cell and observe each other's durable results", async t => {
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
  for (const call of Object.values(connect())) {
    for (const slot of ["1", "2", "3", "4"]) {
      const read = await call("GET", "slot=" + slot, "Bearer reader");
      assert.equal(read.status, 200);
      assert.deepEqual(JSON.parse(read.body), { slot, status: "COMPLETED", cents: 375 });
    }
  }
});
