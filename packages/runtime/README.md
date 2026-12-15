# @premierdev/runtime

Run compiled TypeScript workflows in a SQLite-backed cell or use the preview transition worker with SQLite, PostgreSQL or DynamoDB. Each checkpoint stores the next instruction and the values needed to resume.

## One worker across stores (preview)

Use `createTransitionWorker` from `@premierdev/runtime/transitions` for plain steps, untimed event waits, sleeps and returns. Choose a `TransitionStore` at boot. The same compiled workflow and worker calls run against each store. See [the adapter guide](https://premier.dev/docs/where-it-runs/) for setup and limitations. Existing cells retain their original storage and full workflow semantics. Compact state uses a separate format. Keep in-flight workflows on their original driver.

The [approval example](../../examples/portable-client/approval.ts) connects an HTTP handler and a scheduled job to the same store. The full runtime stays out of the worker bundle. The host must authenticate requests, isolate tenants, arrange periodic polling and keep the correct compiled code available. A reachable provider can complete a request even if the worker dies before storing the receipt. Forward the idempotency key to the provider.

### Implement a store

Implement the [seven operations](./src/transition.ts) and run the shared [conformance suite](./test/transition-conformance.ts) against a disposable database. Supply a function that reopens the same durable data using a new client. The suite checks a real compiled workflow before and after an interrupted receipt, concurrent writers, stale alarms, duplicate keys and rollback.

- `initialize` creates an empty execution once. Only an explicit `claim` advances its owner epoch.
- `read`, `event` and `step` return committed state. Preserve the distinction between a missing event and a recorded event with no payload.
- `commit` checks epoch, version and optional alarm token. It atomically advances the state and deadline, records an input event, completes the prior receipt and opens the next intent as applicable. A pure calculation may supply a matching intent and receipt. Coalesce those into one write for [PostgreSQL](https://www.postgresql.org/docs/current/queries-with.html#QUERIES-WITH-MODIFYING) and [DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html).
- `due` returns a bounded page of deadline tokens. Keep the deadline armed until a conditional commit consumes it. Notifications can repeat, including [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/). Alert on repeated poll failures since unavailable builds or persistent store errors can occupy the first page.

From the repository root with the native compiler built, run the following checks.

```sh
node --test packages/runtime/test/transition*.test.ts packages/runtime/test/dynamo-transitions.test.ts
node --test tests/e2e/runtime/transition-workerd.test.ts examples/portable-client/contract.test.ts
```

The PostgreSQL integration runs when `PREMIER_TEST_POSTGRES_CONTAINER` names a disposable Docker container running PostgreSQL with local access for `psql -U postgres`. It creates a temporary schema and drops it after the test.

To run the DynamoDB integration, set `PREMIER_TEST_DYNAMO_CONTAINER` to a disposable container running DynamoDB Local on port 8000. Set `PREMIER_TEST_DYNAMO_PYTHON` to the path of Python with boto3 inside that container. It defaults to `/opt/code/localstack/.venv/bin/python`. Run `node packages/runtime/test/transition-ddb-check.ts`. That check creates and removes its own table. These checks use local database clients and exercise no hosted accounts.

## Choose a host

- **Node.js 24+** can run a cell from a SQLite file with a single owner. Keep the file on persistent storage. Your application owns process supervision, exclusive access, wake-ups and routing.
- **Self-hosted workerd** runs the Worker locally with [`premier serve`](https://premier.dev/docs/hosting/). Cluster mode is experimental.
- **Cloudflare Durable Objects** provide managed storage and alarms through the [Worker adapter](https://premier.dev/docs/deploy/).

For another host, implement [`CellStorageAdapter`](https://premier.dev/docs/where-it-runs/) and pass it to `PremierCellRuntime`. SQLite and key-value updates must commit together. The host must deliver alarms after restarts and keep one writer in charge of each cell. Existing adapters typed as `DoStorageAdapter` use the same contract.

## Worker entry point

`createPremierCellClass({ workflows, rpcKeyRing })` returns the Durable Object class to export from your Worker, and `createPremierWorkerHandler({ cellBindingName, rpcKeyRing })` forwards requests to it. Without `rpcKeyRing` on the cell class every RPC call is answered 401. With the same `rpcKeyRing` on the handler, an unsigned request is refused before any Durable Object is reached.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
