# @premierdev/client

Small dependency-free RPC client for Premier cells.

`createPremierClient({ baseUrl, headers })` returns `{ call, pipe }`. A cell refuses unsigned calls, so pass a `headers` function that signs each request with `signRpcRequest` from `@premierdev/runtime/crypto`. Keep the signing key on a server.

Use `pipe()` and `.ref(...path)` to pass an earlier result to a later call in the same batch. Queue both before awaiting either. Input validators run concurrently and the batch keeps call order. If a validator rejects an input, dependent calls fail with `PREMIER_E_PIPELINE_UPSTREAM` and independent calls can still run.

If you enable retries, give each pipelined call its own `idempotencyKey`. The client retries a call only when its entire dependency chain can be retried together. Otherwise the caller receives the original transport error. `retryNonIdempotent` applies only to standalone calls.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
