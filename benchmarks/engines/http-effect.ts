// SPDX-License-Identifier: MIT OR Apache-2.0
// A shared provider for local SDK benchmarks. Deduplication lives at the
// receiver, so checking requests and checking unique effects are independent.
import { createServer } from "node:http";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

export async function serveEffects(effects: Map<string, number>) {
  const delayMs = 20;
  let requests = 0;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/increment");
      const { key, n } = JSON.parse((await buffer(req)).toString());
      assert.ok(typeof key === "string" && key);
      assert.ok(Number.isSafeInteger(n));
      requests++;
      await delay(delayMs);
      if (!effects.has(key)) effects.set(key, n + 1);
      const result = effects.get(key);
      assert.equal(result, n + 1, "provider key reused with a different input");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/increment";
  return {
    async invoke(key: string, n: number) {
      const result = await fetch(url, {
        method: "POST", body: JSON.stringify({ key, n }), headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(5000), redirect: "error",
      });
      assert.equal(result.status, 200);
      const value = await result.json();
      assert.equal(value, n + 1);
      return value as number;
    },
    check(count: number) {
      assert.equal(requests, count);
      requests = 0;
    },
    description: { transport: "loopback HTTP POST", delayMs, deduplication: "in-memory per operation key" },
    [Symbol.asyncDispose]() { return server[Symbol.asyncDispose](); },
  };
}
