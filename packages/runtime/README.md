# @premierdev/runtime

Runs compiled Premier workflows on Cloudflare Durable Objects with SQLite storage.

`createPremierCellClass({ workflows, rpcKeyRing })` returns the Durable Object class to export from your Worker, and `createPremierWorkerHandler({ cellBindingName, rpcKeyRing })` forwards requests to it. Without `rpcKeyRing` on the cell class every RPC call is answered 401. With the same `rpcKeyRing` on the handler, an unsigned request is refused before any Durable Object is reached.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
