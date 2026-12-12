// SPDX-License-Identifier: MIT OR Apache-2.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { newHttpBatchRpcSession, type RpcStub } from "capnweb";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

interface PublicOrders {
  call(name: string, arg: unknown): Promise<string>;
}

test("an independent Cap'n Web client pipelines through the edge to a signed SQLite cell", { timeout: 60_000 }, async t => {
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname, loader: "ts",
      contents: `
        import * as capnweb from "capnweb";
        import { createCapnWebHandler, capnWebMethod } from "../src/capnweb.ts";
        import { createPremierClient } from "../src/index.ts";
        import { createPremierCellClass, createPremierWorkerHandler, signRpcRequest } from "../../runtime/src/index.ts";
        const rpcKeyRing = env => ({ activeKid: "k1", keys: { k1: env.CELL_KEY } });
        export const Orders = createPremierCellClass({
          workflows: [], rpcKeyRing,
          methods: { lookup: id => "order-" + id, report: id => "status-" + id },
        });
        const worker = createPremierWorkerHandler({ cellBindingName: "ORDERS", rpcKeyRing });
        const text = { "~standard": { version: 1, vendor: "test", validate: value =>
          typeof value === "string" ? { value: value.trim() } : { issues: [{message: "text required"}] } } };
        let requests = 0;
        let calls = 0;
        export default { async fetch(req, env) {
          if (new URL(req.url).pathname === "/counts") return Response.json({requests, calls});
          requests++;
          const handle = createCapnWebHandler(capnweb, {
            maxBodyBytes: 4096,
            maxCalls: 2,
            open(request) {
              if (request.headers.get("authorization") !== "test-user") return null;
              const client = createPremierClient({
                baseUrl: "https://orders.internal",
                fetch: (url, init) => { calls++; return worker.fetch(new Request(url, init), env); },
                headers: req => signRpcRequest({ ...req, kid: "k1", cellId: "shop", secret: env.CELL_KEY,
                  tsMs: Date.now(), nonce: crypto.randomUUID() }),
              });
              return {
                lookup: capnWebMethod(text, text, id => client.call("lookup", [id])),
                report: capnWebMethod(text, text, id => client.call("report", [id])),
                invalid: capnWebMethod(text, text, () => ({ private: env.CELL_KEY })),
                failed: capnWebMethod(text, text, () => { throw new Error(env.CELL_KEY); }),
              };
            },
          });
          return handle(req);
        } };
      `,
    },
    target: "esnext", platform: "neutral", format: "esm", conditions: ["workerd"], bundle: true, write: false,
    external: ["node:*", "cloudflare:*"],
  });
  const key = crypto.randomUUID();
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "gateway.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    durableObjects: { ORDERS: { className: "Orders", useSQLite: true } },
    bindings: { CELL_KEY: key },
  }));
  t.after(() => mf.dispose());
  const origin = (await mf.ready).origin;
  const session = () => {
    const request = new Request(origin + "/batch", { headers: { authorization: "test-user" } });
    const api: RpcStub<PublicOrders> = newHttpBatchRpcSession<PublicOrders>(request);
    t.after(() => api[Symbol.dispose]());
    return api;
  };
  const api = session();
  const id = api.call("lookup", " 42 ");
  assert.equal(await api.call("report", id), "status-order-42");
  const counts = () => fetch(origin + "/counts").then(res => res.json());
  assert.deepEqual(await counts(), { requests: 1, calls: 2 });
  for (const [method, value] of [["lookup", 42], ["unknown", "id"], ["invalid", "id"], ["failed", "id"]] as const) {
    await assert.rejects(Promise.resolve(session().call(method, value)), (err: Error) =>
      !String(err).includes(key) && !err.stack?.includes(key) && err.message.includes("Request refused"));
  }
  assert.deepEqual(await counts(), { requests: 5, calls: 2 });
  const limited = session();
  const results = await Promise.allSettled([1, 2, 3].map(i => limited.call("lookup", String(i))));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 2);
  assert.equal((await fetch(origin, {method: "POST", body: "[]"})).status, 401);
  assert.equal((await fetch(origin, {method: "POST", headers:{ authorization:"test-user" }, body: "x".repeat(4097)})).status, 413);
  assert.equal((await fetch(origin)).status, 405);
});
