# @premierdev/client

Small dependency-free RPC client for Premier cells.

`createPremierClient({ baseUrl, headers })` returns `{ call, pipe }`. A cell refuses unsigned calls, so pass a `headers` function that signs each request with `signRpcRequest` from `@premierdev/runtime/crypto`. Keep the signing key on a server.

Use `pipe()` and `.ref(...path)` to pass an earlier result to a later call in the same batch. Queue both before awaiting either. Input validators run concurrently and the batch keeps call order. If a validator rejects an input, dependent calls fail with `PREMIER_E_PIPELINE_UPSTREAM` and independent calls can still run.

If you enable retries, give each pipelined call its own `idempotencyKey`. The client retries a call only when its entire dependency chain can be retried together. Otherwise the caller receives the original transport error. `retryNonIdempotent` applies only to standalone calls.

## Cap’n Web HTTP batches

Install `capnweb@^0.13.1` in the app to use this optional Worker entry. Mount it on a separate POST route. A browser authenticates to the app, and the Worker holds the signing key for the cell. The application supplies the authentication function, the signed Premier client and Standard Schema validators.

```ts
import * as transport from "capnweb";
import { createCapnWebHandler, capnWebMethod } from "@premierdev/client/capnweb";

export const orders = createCapnWebHandler(transport, {
  async open(request) {
    const user = await authenticateAndCheckOrigin(request);
    if (!user) return null;
    const cell = signedClientFor(user.tenant);
    return {
      status: capnWebMethod(orderIdSchema, publicStatusSchema, async orderId => {
        await requireReadAccess(user, orderId);
        const state = await cell.call<{ status: string } | null>("premier.status", [{ executionId: orderId }]);
        return state?.status ?? "UNKNOWN";
      }),
    };
  },
});
```

Only methods returned for this request can run. Keep method inputs and outputs to cloneable data. Authorization belongs inside each method when it depends on the arguments. A batch has a default limit of 100 calls and 1 MiB of incoming data. Calls that have already run can commit even when a later call fails. Give each write a stable application key.

```ts
import { newHttpBatchRpcSession } from "capnweb";

interface Orders {
  call(name: "status", orderId: string): Promise<string>;
}

const batch = newHttpBatchRpcSession<Orders>("/api/orders");
try {
  const states = await Promise.all([batch.call("status", "a"), batch.call("status", "b")]);
  console.log(states);
} finally {
  batch[Symbol.dispose]();
}
```

Durable cells keep Premier's signed RPC protocol. A batch is request-scoped, so open a new session for subsequent work. For progress callbacks on a long-lived connection use the [WebSocket gateway](https://premier.dev/docs/capnweb/) in `@premierdev/client/capnweb-socket`. The [client adapters](https://premier.dev/docs/adapters/) also support typed calls, query keys and server-side rendering.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
