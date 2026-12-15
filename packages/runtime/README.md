# @premierdev/runtime

Run compiled TypeScript workflows in a SQLite-backed cell. Each checkpoint stores the next instruction and the values needed to resume. A replacement worker can continue from that checkpoint with the matching workflow build.

## Choose a host

- **Node.js 24+** can run a cell from a SQLite file with a single owner. Keep the file on persistent storage. Your application owns process supervision, exclusive access, wake-ups and routing.
- **Self-hosted workerd** runs the Worker locally with [`premier serve`](https://premier.dev/docs/hosting/). Cluster mode is experimental.
- **Cloudflare Durable Objects** provide managed storage and alarms through the [Worker adapter](https://premier.dev/docs/deploy/).

For another host, implement [`CellStorageAdapter`](https://premier.dev/docs/where-it-runs/) and pass it to `PremierCellRuntime`. SQLite and key-value updates must commit together. The host must deliver alarms after restarts and keep one writer in charge of each cell. Existing adapters typed as `DoStorageAdapter` use the same contract.

## Worker entry point

`createPremierCellClass({ workflows, rpcKeyRing })` returns the Durable Object class to export from your Worker, and `createPremierWorkerHandler({ cellBindingName, rpcKeyRing })` forwards requests to it. Without `rpcKeyRing` on the cell class every RPC call is answered 401. With the same `rpcKeyRing` on the handler, an unsigned request is refused before any Durable Object is reached.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
