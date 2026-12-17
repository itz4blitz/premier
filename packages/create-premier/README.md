# create-premier

Create a durable TypeScript workflow, its tests and the hosts you want to run. Use Node.js 24.22+ in the 24.x series or 26.12+ in the 26.x series. The compiler comes prebuilt.

The target flags below need Premier 0.1.9 or later. Earlier starters only include the Worker entry point.

```sh
npm create premier@latest orders
cd orders
npm install
npm test
```

Choose an empty directory. Both hosts use the same refund workflow and tests. The payment and risk providers are local examples.

| Starter | Command | Includes |
| --- | --- | --- |
| Both (default) | `npm create premier@latest orders` | Both entry points, a Node container recipe and Worker tooling |
| Node | `npm create premier@latest orders -- --target node` | Persistent SQLite service and a Dockerfile for a server or cloud VM |
| Cloudflare | `npm create premier@latest orders -- --target cloudflare` | Worker, Durable Object and Cloudflare CLI |
| PostgreSQL | `npm create premier@latest orders -- --target postgres` | Node worker backed by PostgreSQL (`postgresStore`) with local `sqliteStore` fallback |

The JavaScript API accepts the same targets through `scaffoldProject(directory, { target: "postgres" })`.

## Node service

Set `PREMIER_RPC_KEY` and `STRIPE_KEY` in the service environment. Use a random signing key and a fake Stripe value for the demo. Run `npm run dev:node` to compile and serve locally. To build and start separately, use `npm run build:node` followed by `npm start`. The default starter uses `premier.node.config.ts` for this build. The Node-only starter uses `premier.config.ts`.

The default address is `http://127.0.0.1:8787`. Set `HOST` and `PORT` to change it. Check `GET /healthz` and use signed requests on `POST /_premier/rpc` with key ID `k1` and cell ID `default`. Terminate TLS at a reverse proxy before exposing it publicly.

Set `PREMIER_DB` to a persistent local file (default `./refunds.sqlite`). Keep exactly one active owner per file. Use a process supervisor and drain the service before moving a database. A container needs persistent storage that supports SQLite file locks. An ephemeral function filesystem cannot retain the cell across invocations.

For a new Node deployment, run `npm run lock:node` once and review and commit `premier.node.deployment.lock.json`. Run `npm run check:node` on later builds. The container build runs this check and requires the `package-lock.json` produced by npm. Export both environment variables before running these commands.

```sh
docker build -t orders .
docker run --rm -p 127.0.0.1:8787:8787 -v orders-data:/data -e PREMIER_RPC_KEY -e STRIPE_KEY orders
```

## Cloudflare Worker

Set `PREMIER_RPC_KEY` and `STRIPE_KEY` in `.dev.vars` for local use and run `npm run dev`. Edit `premier.config.ts` to change the Worker and its cells. After installation, `npm run build` generates the modules and Cloudflare config under `.premier/generated/`. Commit `premier.do-migrations.lock.json` to preserve the history of Durable Object classes. See [Deploy](https://premier.dev/docs/deploy) for local secrets and deployment.

After `npm run build`, run `npx cf build` to bundle the Worker locally. The starter includes Wrangler as the Cloudflare CLI's build driver. Keep development dependencies installed on your build runner.

For a new app, `npm run deploy:first` creates the reviewed deployment baseline before calling Cloudflare. Commit `premier.deployment.lock.json`. Later `npm run deploy` commands stop if that baseline is missing or changed. Use `npx premier build --deployment-lock candidate` to review an upgrade and test old executions before promoting a new baseline.

## PostgreSQL worker

Scaffold a `createWorker` app backed by PostgreSQL with `npm create premier@latest orders -- --target postgres`. Run `npm test` right away without an external database — tests run against `sqliteStore` and verify restart/eviction recovery and `onRollback` compensation.

Run `npm run dev` to compile `src/approval.cell.ts` and start the HTTP server locally using `dev.sqlite` (override with `SQLITE_FILE`). Set `DATABASE_URL` (and optionally `PREMIER_SCHEMA`, default `premier`) to run against PostgreSQL. The default address is `http://127.0.0.1:3000/approvals` (override with `HOST` and `PORT`), with `GET /healthz`, `POST /approvals`, `GET /approvals/:id`, and `POST /approvals/:id/decision`.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
