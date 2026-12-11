# AI approval agent (refund) example

A durable refund workflow on a Cloudflare Durable Object (SQLite): an AI risk check, a funds hold with a compensation,
a wait for a manager's approval, and a cooling-off sleep woken by the Durable Object's alarm. A declined refund
rolls back the hold (saga, last in first out).

| File | What it is |
| --- | --- |
| `src/refund.cell.ts` | The workflow source (`premier.durable`). |
| `src/generated/refund.compiled.ts` | What `premier-compile` makes of it. Regenerate with `pnpm compile`. |
| `src/worker.ts` | The Worker and the `RefundCell` Durable Object: signed `POST /_premier/rpc`, plus the open `/api/refund/*` demo routes. |
| `src/dev-server.ts` | A Node server for the docs site's live demo: the same cell on `node:sqlite`, and `/api/compile`. |
| `cloudflare.config.ts` | `cf` 1.0 configuration. |

## Run it

From the repository root, after `pnpm install` and a build of the compiler (`cargo build -p premier_compiler_cli`):

```sh
cd examples/ai-approval-agent
pnpm compile    # src/refund.cell.ts -> src/generated/refund.compiled.ts
pnpm cf:dev     # workerd, through cf dev
pnpm dev        # or: the Node dev server on http://127.0.0.1:8787 (serves apps/docs/dist if it is built)
```

## Call it

RPC callers sign each request with `PREMIER_RPC_KEY` (`cf secret put PREMIER_RPC_KEY`; for `cf dev`, put it in your
local vars). Without the key every `/_premier/rpc` request is answered 401, and a request whose body is not
`application/json` or `application/premier-cde` is answered 415.

```ts
import { createPremierClient } from "@premierdev/client";
import { signRpcRequest } from "@premierdev/runtime";

const cellId = "tenant-a";
const client = createPremierClient({
  baseUrl: "http://localhost:8787",
  // Server-side only: the key must never reach a browser.
  headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: process.env.PREMIER_RPC_KEY!, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
});

await client.call("premier.start", [{ executionId: "refund-ord_1", workflow: "refund-agent", input: { orderId: "ord_1", amountCents: 4900, reason: "Cracked screen" } }]);
await client.call("premier.deliverEvent", [{ executionId: "refund-ord_1", eventName: "manager-approval", payload: { approved: true, managerId: "mgr_1" } }]);
await client.call("premier.status", [{ executionId: "refund-ord_1" }]);
```

`executionId` may not contain `..`, `/`, `\` or NUL.

The `/api/refund/*` routes (`start`, `evict`, `decide`, `state`) are open on purpose for the public demo page and all
share one `demo` cell. Remove them before you deploy this for anything real.

## Tests

`tests/e2e/cloudflare/example.test.ts` (Node, workerd-shaped storage) and `tests/e2e/cloudflare/workerd.test.ts`
(the bundled worker inside real workerd through Miniflare) cover it:

```sh
node --test tests/e2e/cloudflare/example.test.ts tests/e2e/cloudflare/workerd.test.ts
```
