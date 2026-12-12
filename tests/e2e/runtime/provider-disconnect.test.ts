// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

// The receiver owns its own database. A dropped reply happens after its commit, before
// fetch sees any status. Retrying a request MUST NOT create a second external effect.
for (const scenario of ["lost", "cancel", "retry", "declined"] as const) {
  test(`HTTP provider commits before dropping the socket: ${scenario}`, { timeout: 30_000 }, async t => {
    const ledger = new DatabaseSync(":memory:");
    ledger.exec("CREATE TABLE effects (request_key TEXT PRIMARY KEY, operation TEXT, receipt TEXT)");
    const commit = ledger.prepare("INSERT OR IGNORE INTO effects VALUES (?, ?, ?)");
    const find = ledger.prepare("SELECT receipt FROM effects WHERE request_key = ? AND operation = '/hold'");
    const holds: string[] = [];
    const releases: string[] = [];
    let lookups = 0;
    const server = createServer((req, res) => {
      const key = String(req.headers["idempotency-key"]);
      if (req.url === "/lookup") {
        lookups++;
        res.end(String(find.get(key)?.receipt ?? ""));
        return;
      }
      if (req.url === "/hold" && scenario === "declined") {
        res.writeHead(409).end();
        return;
      }
      const hold = req.url === "/hold";
      const receipt = hold ? "receipt-" + key : String(req.headers["x-receipt"]);
      commit.run(key, req.url!, receipt);
      const requests = hold ? holds : releases;
      requests.push(key);
      if (requests.length === 1) req.socket.destroy();
      else res.end(receipt);
    });
    server.listen(0, "127.0.0.1");
    t.after(() => {
      server.close();
      server.closeAllConnections();
      ledger.close();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const send = async (op: string, key: string, receipt = "") => {
      const response = await fetch(origin + op, {
        method: "POST", headers: { "idempotency-key": key, "x-receipt": receipt },
      });
      if (!response.ok) throw new Error("provider declined");
      return response.text();
    };
    const { Order } = await load(`
      export const Order = premier.durable({ name: "order" }, async ctx => {
        const holdKey = ctx.uuid();
        return await ctx.step("hold", {
          idempotencyKey: holdKey,
          retry: { maxAttempts: ${scenario === "cancel" || scenario === "retry" ? 2 : 1}, backoffMs: 30000 },
          compensateOnAmbiguousTimeout: true,
          run: ({ idempotencyKey }) => send("/hold", idempotencyKey),
          compensate: async (receipt, undo) => {
            const id = receipt ?? await send("/lookup", holdKey);
            if (id) await send("/release", undo.idempotencyKey, id);
          },
        });
      });
    `, { send });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const order = await rt.start(Order, {});
    if (scenario === "cancel") rt.runtime.requestCancel(order.executionId);
    await rt.simulateEviction(order);
    await rt.clock.advance("1m");
    const effects = ledger.prepare("SELECT operation, receipt FROM effects ORDER BY rowid").all();
    const undo = scenario === "lost" || scenario === "cancel";
    assert.equal(order.status()?.status, scenario === "retry" ? "COMPLETED" : scenario === "cancel" ? "CANCELLED" : "FAILED");
    assert.equal(holds.length, scenario === "retry" ? 2 : scenario === "declined" ? 0 : 1);
    if (scenario === "retry") {
      assert.equal(holds[0], holds[1]);
      assert.equal(await order.result(), "receipt-" + holds[0]);
    }
    assert.deepEqual(effects.map(row => row.operation), undo ? ["/hold", "/release"] : scenario === "retry" ? ["/hold"] : []);
    assert.equal(lookups, undo ? 2 : 0);
    assert.equal(releases.length, undo ? 2 : 0);
    if (undo) {
      assert.equal(effects[0].receipt, effects[1].receipt);
      assert.equal(releases[0], releases[1]);
      assert.notEqual(releases[0], holds[0]);
    }
  });
}
