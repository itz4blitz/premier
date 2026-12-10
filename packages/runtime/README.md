# @premier/runtime

Runs compiled Premier workflows on Cloudflare Durable Objects with SQLite storage.

`createPremierCellClass({ workflows, rpcKeyRing })` returns the Durable Object class to export from your Worker, and `createPremierWorkerHandler({ cellBindingName })` forwards requests to it. Without `rpcKeyRing` every RPC call is answered 401.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
