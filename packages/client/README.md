# @premierdev/client

Small dependency-free RPC client for Premier cells.

`createPremierClient({ baseUrl, headers })` returns `{ call }`. A cell refuses unsigned calls, so pass a `headers` function that signs each request with `signRpcRequest` from `@premierdev/runtime`. Keep the signing key on a server.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
