// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { newWebSocketRpcSession } from "capnweb";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

interface OrdersApi {
  call(name: string, arg: unknown): Promise<string>;
  progress(name: string, arg: unknown, report: (value: string) => Promise<void>): Promise<string>;
}

test("an active Cap'n Web session authenticates at the edge, pipelines calls to a signed cell and reports progress", { timeout: 60_000 }, async t => {
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname, loader: "ts",
      contents: `
        import * as capnweb from "capnweb";
        import { createCapnWebSocketHandler, capnWebMethod, capnWebProgressMethod } from "../src/capnweb-socket.ts";
        import { createPremierClient } from "../src/index.ts";
        import { createPremierCellClass, createPremierWorkerHandler, signRpcRequest } from "../../runtime/src/index.ts";
        const rpcKeyRing = env => ({ activeKid: "k1", keys: { k1: env.CELL_KEY } });
        export const Orders = createPremierCellClass({
          workflows: [], rpcKeyRing,
          methods: { lookup: id => "order-" + id },
        });
        const worker = createPremierWorkerHandler({ cellBindingName: "ORDERS", rpcKeyRing });
        const text = { "~standard": { version: 1, vendor: "test", validate: value =>
          typeof value === "string" ? { value: value.trim() } : { issues: [{message: "text required"}] } } };
        let calls = 0;
        export default { async fetch(req, env) {
          if (new URL(req.url).pathname === "/counts") return Response.json(calls);
          return createCapnWebSocketHandler(capnweb, {
            allowedOrigins: ["https://app.example"],
            maxMessageBytes: 1024,
            maxConcurrentCalls: 2,
            open(request) {
              if (request.headers.get("cookie") !== "session=ok") return null;
              const client = createPremierClient({
                baseUrl: "https://orders.internal",
                fetch: (url, init) => { calls++; return worker.fetch(new Request(url, init), env); },
                headers: req => signRpcRequest({ ...req, kid: "k1", cellId: "shop", secret: env.CELL_KEY,
                  tsMs: Date.now(), nonce: crypto.randomUUID() }),
              });
              let valid = !request.headers.has("x-revoked");
              const revokeDuringValidation = { "~standard": { version: 1, vendor: "test", async validate(value) {
                await Promise.resolve();
                valid = false;
                return { value };
              } } };
              return {
                expiresAtMs: Date.now() + 60000,
                authorize: () => valid,
                methods: {
                  lookup: capnWebMethod(text, text, id => client.call("lookup", [id])),
                  delayed: capnWebMethod(revokeDuringValidation, text, id => client.call("lookup", [id])),
                  delayedProgress: capnWebProgressMethod(revokeDuringValidation, text, text, id => client.call("lookup", [id])),
                  revoke: capnWebMethod(text, text, () => { valid = false; return env.CELL_KEY; }),
                  fail: capnWebMethod(text, text, () => { throw new Error(env.CELL_KEY); }),
                  invalid: capnWebMethod(text, text, () => ({ private: env.CELL_KEY })),
                  watch: capnWebProgressMethod(text, text, text, async (id, report) => {
                    await report(" checking " + id + " ");
                    return client.call("lookup", [id]);
                  }),
                  badProgress: capnWebProgressMethod(text, text, text, async (id, report) => {
                    await report({ private: env.CELL_KEY });
                    return "never";
                  }),
                },
              };
            },
          })(req);
        } };
      `,
    },
    target: "esnext", platform: "neutral", format: "esm", conditions: ["workerd"], bundle: true, write: false,
    external: ["node:*", "cloudflare:*"],
  });
  const key = crypto.randomUUID();
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "socket.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    durableObjects: { ORDERS: { className: "Orders", useSQLite: true } },
    bindings: { CELL_KEY: key },
  }));
  t.after(() => mf.dispose());
  const url = "https://api.example/socket";
  const upgrade = { Upgrade: "websocket", Origin: "https://app.example", Cookie: "session=ok" };
  assert.equal((await mf.dispatchFetch(url)).status, 426);
  assert.equal((await mf.dispatchFetch(url, { headers: { ...upgrade, Origin: "https://bad.example" } })).status, 403);
  assert.equal((await mf.dispatchFetch(url, { headers: { Upgrade: "websocket" } })).status, 403);
  assert.equal((await mf.dispatchFetch(url, { headers: { ...upgrade, Cookie: "session=wrong" } })).status, 401);
  assert.equal((await mf.dispatchFetch(url, { headers: { ...upgrade, "x-revoked": "yes" } })).status, 401);

  async function connect() {
    const res = await mf.dispatchFetch(url, { headers: upgrade });
    assert.equal(res.status, 101);
    const ws = res.webSocket!;
    ws.accept();
    const api = newWebSocketRpcSession<OrdersApi>(ws as unknown as WebSocket);
    const close = new Promise<number>(resolve => ws.addEventListener("close", event => resolve(event.code)));
    t.after(() => api[Symbol.dispose]());
    return { api, ws, close };
  }

  const { api, close } = await connect();
  const result = api.call("lookup", " 42 ");
  assert.equal(await api.call("lookup", result), "order-order-42");
  const updates: string[] = [];
  const report = async (value: string) => { updates.push(value); };
  assert.equal(await api.progress("watch", " 13 ", report), "order-13");
  assert.deepEqual(updates, ["checking 13"]);
  for (const [name, value] of [["lookup", 13], ["invalid", "foo"], ["fail", "foo"], ["constructor", "42"]] as const) {
    await assert.rejects(Promise.resolve(api.call(name, value)), (e: Error) =>
      e.message === "Request refused" && !e.stack?.includes(key));
  }
  await assert.rejects(Promise.resolve(api.progress("badProgress", "1", report)), /Request refused/);
  assert.equal(updates.length, 1);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let held = 0;
  async function waitForRelease() {
    if (++held === 2) started.resolve();
    await release.promise;
  }
  const waiting = Promise.all(["a", "b"].map(id => api.progress("watch", id, waitForRelease)));
  await started.promise;
  await assert.rejects(Promise.resolve(api.call("lookup", "over-capacity")), /Request refused/);
  release.resolve();
  assert.deepEqual(await waiting, ["order-a", "order-b"]);
  await assert.rejects(Promise.resolve(api.call("revoke", "1")), (e: Error) => !e.message.includes(key));
  assert.equal(await close, 4401);
  for (const useProgress of [false, true]) {
    const session = await connect();
    const operation = useProgress ? session.api.progress("delayedProgress", "1", report) : session.api.call("delayed", "1");
    await assert.rejects(Promise.resolve(operation));
    assert.equal(await session.close, 4401);
    assert.equal(await (await mf.dispatchFetch("https://api.example/counts")).json(), 5,
      "revocation during input validation must prevent the cell call");
  }
  const oversized = await connect();
  oversized.ws.send("♥".repeat(500));
  assert.equal(await oversized.close, 4409);
  const unsupported = await connect();
  unsupported.ws.send('["pipe"]');
  assert.equal(await unsupported.close, 4400);
  assert.equal(await (await mf.dispatchFetch("https://api.example/counts")).json(), 5);
});
