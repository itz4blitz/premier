// SPDX-License-Identifier: MIT OR Apache-2.0
// The Cloudflare cell and Worker handler: which secrets workflows see, a failing cold-start flush, and `rpcPath`.

import test from "node:test";
import assert from "node:assert/strict";
import { createPremierCellClass, createPremierWorkerHandler } from "../../runtime/src/cloudflare.ts";
import { createMockCloudflareDoState } from "../../testing/src/index.ts";

type State = ConstructorParameters<ReturnType<typeof createPremierCellClass>>[0];

test("an env copy of the RPC key in uppercase hex or with stray whitespace never reaches ctx.secret", () => {
  const key = "k3y-material-for-tests\n";
  const hex = Buffer.from(key).toString("hex");
  const Cell = createPremierCellClass({ workflows: [], rpcKeyRing: { activeKid: "a", keys: { a: key } } });
  const state = createMockCloudflareDoState();
  const cell = new Cell(state as unknown as State, {
    UPPER: hex.toUpperCase(),
    UPPER_NL: `${hex.toUpperCase()}\n`,
    TRIMMED: key.trim(),
    PADDED: ` ${key.trim()}\r\n`,
    OTHER: "unrelated",
  });
  assert.deepEqual(cell.runtime.secrets, { OTHER: "unrelated" });
});

test("a cold start whose alarm flush fails logs it instead of leaving a rejection unhandled", async (t) => {
  const state = createMockCloudflareDoState();
  const Cell = createPremierCellClass({ workflows: [] });
  void new Cell(state as unknown as State).runtime;
  const logged = t.mock.method(console, "error", () => {});
  (state.storage as { flushAlarms?: () => Promise<void> }).flushAlarms = async () => {
    throw new Error("no alarm for you");
  };
  new Cell(state as unknown as State);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(logged.mock.callCount(), 1);
});

test("an rpcPath without a leading slash matches whole path segments only", async () => {
  const cors = { origin: "*" };
  const Cell = createPremierCellClass({ workflows: [], rpcPath: "rpc", cors });
  const cell = new Cell(createMockCloudflareDoState() as unknown as State);
  const handler = createPremierWorkerHandler({ cellBindingName: "CELL", rpcPath: "rpc", cors });
  const env = { CELL: { idFromName: (n: string) => n, get: () => cell } };
  for (const [path, status] of [["/rpc", 204], ["/api/rpc", 204], ["/myrpc", 404]] as const) {
    const preflight = () => new Request(`https://x.test${path}`, { method: "OPTIONS", headers: { origin: "https://a.test" } });
    assert.equal((await cell.fetch(preflight())).status, status, `cell ${path}`);
    if (status === 204) assert.equal((await handler.fetch(preflight(), env)).status, status, `worker ${path}`);
  }
});
