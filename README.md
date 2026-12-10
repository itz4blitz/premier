# Premier

Premier is a provider-agnostic, replay-free durable execution compiler and SQLite runtime for TypeScript. You write an `async` function that calls `ctx.step`, `ctx.sleep` and `ctx.waitEvent`. The compiler (Rust, `@premierdev/cli`, built on the Oxc parser) lowers it into a plain TypeScript state machine, and the runtime (`@premierdev/runtime`) stores that machine's live variables in SQLite at each checkpoint through a minimal pluggable `DoStorageAdapter` interface (SQLite + KV + single alarm). After a crash, a restart or a seven-day wait, the function continues directly from the last checkpoint instead of replaying from the top. Steps can carry a `compensate` function, and the runtime runs those in reverse order when a later step fails.

**Cloudflare Durable Objects** is Premier's flagship first-class production target (`createWorkerdStorageAdapter`, `createPremierCellClass`, `createPremierWorkerHandler`), and `@premierdev/testing` runs the exact same runtime locally in Node on `node:sqlite`.

```ts
import { premier } from "@premierdev/core";

export const Refund = premier.durable({ name: "refund" }, async (ctx, req: { id: string; cents: number }) => {
  const key = ctx.secret("STRIPE_KEY");
  const hold = await ctx.step("hold", {
    run: ({ secret }) => stripe.hold(secret(key), req.id, req.cents),
    compensate: (h, { secret }) => stripe.release(secret(key), h.id),
  });
  const decision = await ctx.waitEvent<{ approved: boolean }>("approve", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("declined"); // the hold is released
  await ctx.step("capture", ({ secret }) => stripe.capture(secret(key), hold.id));
  return { ok: true, holdId: hold.id };
});
```

## Status

Early v0.1. Read this before anything else:

- **Nothing is published to npm.** The packages build and pack, and `scripts/pack-smoke.ts` installs them from tarballs, but `npm install @premierdev/core` and `npx create-premier` do not work yet. You try Premier from a clone of this repository.
- **It has not run in production.** The runtime is tested in Node on `node:sqlite`, and the example Worker is tested in workerd through miniflare. `cf dev` and `cf deploy` are not exercised by any test here.
- **The design documents describe much more than the code does.** Everything under `docs/adr` and `docs/specs` is a design document. Each one starts with a banner saying how much of it is implemented. The table below is the summary.
- The API can change without notice until a first release.

## What works, what is partial, what is planned

"Works today" means the behaviour is exercised by tests in this repository (`tests/e2e`, `packages/*/test`, `cargo test`).

### Works today

| Area | What it does |
| --- | --- |
| Compiler | `premier check`, `compile`, `inspect` and `lock-verify`. Compiles `const X = premier.durable({ name: "x" }, async (ctx, input) => { ... })` into a TypeScript module that holds a `switch ($f.$pc)` state machine, including loops, `try`/`catch`/`finally` and functions that capture the handler's variables. A construct it cannot compile is refused with a diagnostic and no output is written. |
| Durable operations | `ctx.step` (with `compensate`, `retry` and `idempotencyKey`), `ctx.mutate`, `ctx.sleep`, `ctx.waitEvent` (with a timeout), `ctx.now`, `ctx.random`, `ctx.uuid`, `ctx.secret`, `ctx.all`, `ctx.race`, `ctx.map`, `ctx.onRollback`, `ctx.continueAsNew`. |
| Runtime (`@premierdev/runtime`) | Provider-agnostic `PremierCellRuntime` built on the minimal `DoStorageAdapter` interface (`packages/runtime/src/schema.ts`: SQLite + KV + `transactionSync` + `setAlarm`). Checkpoints are written in the same transaction as the step result. One alarm per cell wakes sleeps, timeouts and retries. A cold start continues from the stored frame without replay. A step's result or final error is stored once: a step that has used up its attempts is not run again. |
| Rollback | Compensations run in reverse order when a workflow fails or is cancelled. The rollback itself is stored, so it continues after a restart. |
| Cloudflare Durable Objects adapter (flagship target) | `createWorkerdStorageAdapter`, `createPremierCellClass` and `createPremierWorkerHandler` wrap a SQLite Durable Object as a first-class host for `PremierCellRuntime`. The cell serves `POST /_premier/rpc` and rejects every request that is not signed with a key from its key ring. Given the same key ring, the Worker handler refuses an unsigned request before any Durable Object is reached. |
| Client (`@premierdev/client`) | `createPremierClient().call(method, [input], options)` with request batching, idempotency keys and Standard Schema validation. |
| Test harness (`@premierdev/testing`) | `createTestRuntime` implements `DoStorageAdapter` on in-memory `node:sqlite` to run compiled workflows in Node with a simulated clock, crash hooks and simulated cold starts. `verifyCrashSafety` crashes a workflow around each step and compares the final result. |
| Codec (`@premierdev/cde`) | Deterministic CBOR `encode` and `decode` with three profiles. Used for every checkpoint. |
| Secrets & signing | `ctx.secret(name)` stores the name, not the value. The value is only readable inside a step. `sealRef` and `verifySealedRef` make and check HMAC-SHA256 tokens (signed, not encrypted; the payload is readable by anyone who holds it). `generateSigningKeyPair`, `signManifest`, and `verifyManifest` provide native WebCrypto `ML-DSA-65` (NIST FIPS 204) post-quantum manifest signing. |
| AI ledger (`@premierdev/ai`) | `durableGenerate` stores the output of a model call once and books its cost against a per-execution budget. You pass the function that calls the model. Premier does not call a model itself. |
| Deploy check | Each compiled workflow carries a replay hash. `premier inspect <new> --diff <previous>` exits 1 when the new build cannot resume what the previous one stored. At run time such an execution is set to `BLOCKED` and nothing runs. |
| Scaffolder (`create-premier`) | `create-premier <directory>` writes a small project with a workflow, a Worker entry and a test. |
| Vite plugin (`@premierdev/vite`) | Compiles `*.cell.ts` and `*.durable.ts` in server environments and replaces them with stubs in client environments. Tested with Vite 6 production builds. |

### Partial

| Area | What exists | What is missing |
| --- | --- | --- |
| Determinism and secret lints | The compiler flags `Date.now()`, `Math.random()`, `fetch()`, timers, secrets held across a wait, and steps that change outer variables. | They are lints on one file. They follow names, not values: a value passed through a function call, a reassigned `let` or another module is not tracked. |
| SQL checks | Constant SQL passed to `.exec/.run/.get/.all` inside a `ctx.mutate` callback is parsed and limited to a fixed set of statements on your own tables. | SQL in variables, concatenations, imported helpers or class methods is not checked. There is no check at run time. |
| Cron and rate limiting | `parseCron`, `nextCronFireUtcMs` and `evaluateGcra` are tested library functions. | Nothing schedules a workflow from a cron expression, and nothing enforces a rate limit. |
| WebSocket channels | The cell class has `acceptChannelSocket` and `publishChannel` helper methods. | No route serves them and the client has no channel API. |
| Language server | `premier-lsp` speaks LSP over stdio and reports the compiler's diagnostics with three quick-fixes. | No editor extension. No hover, completion or inlay hints. |
| `types.lock` | `premier lock-verify` checks the integrity of a lock file. | Nothing generates one. Deploy checks use the replay hash instead. |
| Jurisdiction | `premier.durable({ jurisdiction })` is accepted. | It is not applied to anything. |
| Deploying to Cloudflare | The example has a `cloudflare.config.ts` and a Worker that pass tests in workerd. | `cf dev` and `cf deploy` have not been run by the tests. |
| Packaging | Every package builds to `dist/` and installs from a tarball (`scripts/pack-smoke.ts`). Every tarball, including the five compiler packages, contains `LICENSE-MIT` and `LICENSE-APACHE`. A release workflow exists: it builds the compiler for five platforms (Windows with the C runtime linked statically, Linux as static musl binaries) and publishes the tarballs the smoke test installed. | Nothing is published, and the release workflow has never run. Third-party licence notices do not ship with the compiler binaries. |

### Planned or design only

These appear in the design documents and have no code in this repository:

- A type oracle and any check that needs TypeScript types.
- `types.lock` generation, state migrations and `premier.upgrade`.
- `premier dev`, `premier deploy`, `premier serve`, `premier replay`, `premier doctor` and `premier.config.ts`.
- Built-in adapters for other production hosts (Postgres, AWS, Fly, etc.) and self-hosted clustering outside Cloudflare. The compiler and runtime core are provider-agnostic via `DoStorageAdapter`, so custom adapters can be implemented, but only the Cloudflare Durable Objects adapter and the Node `node:sqlite` test harness ship in v0.1.
- Streaming RPC, and channels reachable from the client.
- Checkpoint compression and spillover of large values to object storage.
- Outbox and inbox tables, facets and containers.
- Durable schedules, limiters and debounce as workflow primitives.
- Webhooks, uploads, full-text search, authentication and access control.
- Tracing, metering and cost attribution.
- Point-in-time recovery and key shredding.
- MCP integration and framework adapters.
- Source maps, hot reload and an in-browser compiler.

## Try it from a clone

You need Node 24 or newer, pnpm 10 or newer, and a Rust toolchain (1.88 or newer) to build the compiler.

```bash
git clone https://github.com/itz4blitz/premier.git
cd premier
pnpm install
cargo build -p premier_compiler_cli
node scripts/pack-smoke.ts --keep
```

`pack-smoke.ts` builds the packages, packs them, installs the tarballs in a temporary directory outside the repository, runs `create-premier` from its tarball, then compiles and tests the project it wrote. It needs network access or a warm pnpm store for third-party dependencies. With `--keep` it prints a line that starts with `Kept` and names the directory it left behind; the scaffolded project is in `my-app` inside it:

```bash
cd <the directory it printed>/my-app
pnpm run check     # premier check src/refund.cell.ts
pnpm run compile   # writes src/generated/refund.compiled.ts
pnpm test          # runs the workflow in Node with a simulated clock
```

Edit `src/refund.cell.ts`, run `pnpm run compile` again, then `pnpm test`.

To run the repository's own checks:

```bash
pnpm test:ts         # TypeScript tests
pnpm test:rust       # cargo build and cargo test
pnpm test:spec-sims  # executable simulations of the design documents
pnpm test            # all of these, plus typecheck, the fuzzer, the pack smoke test and the repository checks
```

## Documentation

- Site: [premier.dev](https://premier.dev), built from [`apps/docs`](apps/docs). Start with the [quickstart](apps/docs/src/content/docs/docs/quickstart.mdx) and the [API reference](apps/docs/src/content/docs/docs/api-reference.mdx).
- Package READMEs: [`packages/*/README.md`](packages).
- Example: [`examples/ai-approval-agent`](examples/ai-approval-agent).

### Design documents

These describe where the project is meant to go. They are not a description of the code. Each starts with a status banner.

- [`docs/adr`](docs/adr/README.md): 30 architecture decision records, with an index that gives the status of each.
- [`docs/specs`](docs/specs): design specifications, including the wire format of the codec and a competitive comparison.
- [`docs/ARCHITECTURE_OVERVIEW.md`](docs/ARCHITECTURE_OVERVIEW.md), [`docs/EXPLAINED_SIMPLY.md`](docs/EXPLAINED_SIMPLY.md), [`docs/FAQ.md`](docs/FAQ.md), [`docs/GLOSSARY.md`](docs/GLOSSARY.md): overviews of the design.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities through GitHub private vulnerability reporting, as described in [SECURITY.md](SECURITY.md).

## License

MIT OR Apache-2.0. See [LICENSE-MIT](LICENSE-MIT) and [LICENSE-APACHE](LICENSE-APACHE).
