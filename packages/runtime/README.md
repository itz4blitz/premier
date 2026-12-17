# @premierdev/runtime

Run compiled TypeScript workflows inside your Node app with PostgreSQL, or in a SQLite-backed cell. Each checkpoint stores the next instruction and the values needed to resume.

## In your Node app

`createWorker` needs Node.js 24.22 or later in 24.x, or 26.1 or later. Compile the workflow with `premier compile` from `@premierdev/cli` first. Install `pg` for PostgreSQL.

```ts
import pg from "pg";
import { postgresStore } from "@premierdev/runtime/postgres";
import { createWorker } from "@premierdev/runtime/worker";
import { approval } from "./generated/approval.compiled.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", console.error);
const worker = createWorker({ store: postgresStore(pool), workflows: [approval] });
worker.run();

await worker.start(approval, { id: "ord_42" }, { id: "ord_42" });
await worker.deliverEvent("ord_42", "manager-approval", { approved: true });
console.log(await worker.result("ord_42"));
```

`sqliteStore("dev.sqlite")` from `@premierdev/runtime/sqlite` keeps the state in a file instead. Workflows that use `ctx.mutate`, repositories or `ctx.search`, and schedules, shared limits, channels and streams, need a cell. Read [the guide](https://premier.dev/docs/where-it-runs/) for deploys, retries, secrets and limits.

## In a cell

- **Node.js 24+** can run a cell from a SQLite file with a single owner. Keep the file on persistent storage. Your application owns process supervision, exclusive access, wake-ups and routing.
- **Self-hosted workerd** runs the Worker locally with [`premier serve`](https://premier.dev/docs/hosting/). Cluster mode is experimental.
- **Cloudflare Durable Objects** provide managed storage and alarms through the [Worker adapter](https://premier.dev/docs/deploy/).

For another host, implement [`CellStorageAdapter`](https://premier.dev/docs/where-it-runs/) and pass it to `PremierCellRuntime`. SQLite and key-value updates must commit together. The host must deliver alarms after restarts and keep one writer in charge of each cell. Existing adapters typed as `DoStorageAdapter` use the same contract.

## Worker entry point

`createPremierCellClass({ workflows, rpcKeyRing })` returns the Durable Object class to export from your Worker, and `createPremierWorkerHandler({ cellBindingName, rpcKeyRing })` forwards requests to it. Without `rpcKeyRing` on the cell class every RPC call is answered 401. With the same `rpcKeyRing` on the handler, an unsigned request is refused before any Durable Object is reached.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
