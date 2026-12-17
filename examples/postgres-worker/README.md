# Approvals in a plain Node app, kept in PostgreSQL

The smallest real app on `createWorker`. A `node:http` server starts an approval that may wait seven days, takes the decision, and shows what is running. State lives in your PostgreSQL. Without `DATABASE_URL` it uses a SQLite file.

| File | What it is |
| --- | --- |
| `src/approval.cell.ts` | The workflow. |
| `src/generated/approval.compiled.ts` | What `premier compile` makes of it. Run `pnpm compile` after each edit. |
| `src/premier.ts` | The worker and its store. |
| `src/server.ts` | The HTTP routes, startup and shutdown. |
| `server.test.ts` | Starts an approval in one process, kills it, and finishes in another. |

## Run it

Use Node.js 24.22 or later in 24.x, or 26.1 or later. From the repository root, after `pnpm install`:

```sh
cd examples/postgres-worker
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm start
```

```sh
curl -d '{"orderId":"ord_42"}' localhost:3000/approvals
curl localhost:3000/approvals/ord_42
```

Stop the server and start it again. The approval is still waiting.

```sh
curl -d '{"approved":true}' localhost:3000/approvals/ord_42/decision
curl localhost:3000/approvals/ord_42
curl localhost:3000/approvals
```

The routes have no login. Check who is calling before you deploy something like this.

`PREMIER_SCHEMA` changes the PostgreSQL schema (default `premier`), `SQLITE_FILE` the file (default `dev.sqlite`) and `PORT` the port.

## Test it

```sh
pnpm test
PREMIER_TEST_POSTGRES_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test
```

The first command runs on SQLite. The second runs on both.

To compile the workflow from this checkout, build the compiler once with `cargo build -p premier_compiler_cli`.

See [Where does it run?](https://premier.dev/docs/where-it-runs/) for deploys, retries, secrets and other frameworks.
