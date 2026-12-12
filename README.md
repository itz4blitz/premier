# Premier

Replay-free durable execution for TypeScript. Write multi-day jobs, checkouts, and approval flows as plain `async` functions (`ctx.step`, `ctx.sleep`, `ctx.waitEvent`). A fast Rust compiler (`@premierdev/cli`) rewrites them into plain TypeScript state machines, and `@premierdev/runtime` persists live variables to SQLite through `DoStorageAdapter`.

After eviction or a seven-day wait, a supported workflow resumes at its saved checkpoint. A crash after a provider call but before its receipt is committed can repeat that call. Pass the step's idempotency key to the provider. On failure, registered compensations run in reverse order and can themselves retry.

The [implementation review](docs/IMPLEMENTATION_REVIEW.md) explains the recovery guarantees and open release risks. The [ADR index](docs/adr/README.md) tracks all 30 design decisions against the local source.

Ships with **Cloudflare Durable Objects** (`createWorkerdStorageAdapter`, `createPremierCellClass`, `createPremierWorkerHandler`) and local **Node `node:sqlite`** tests (`@premierdev/testing`). Live demo: [demo.premier.dev](https://demo.premier.dev) · Docs: [premier.dev](https://premier.dev) · [Benchmarks](https://premier.dev/docs/benchmarks).

```ts
import { premier } from "@premierdev/core";

export const Refund = premier.durable({ name: "refund" }, async (ctx, req: { id: string; cents: number }) => {
  const key = ctx.secret("STRIPE_KEY");
  const holdKey = ctx.uuid();
  const hold = await ctx.step("hold", {
    idempotencyKey: holdKey,
    compensateOnAmbiguousTimeout: true,
    run: ({ secret, idempotencyKey }) => stripe.hold(secret(key), req.id, req.cents, idempotencyKey),
    compensate: async (receipt, { secret, idempotencyKey }) => {
      const apiKey = secret(key);
      const id = receipt?.holdId ?? await stripe.findHoldId(apiKey, holdKey);
      if (id) await stripe.release(apiKey, id, idempotencyKey);
    },
  });
  const decision = await ctx.waitEvent<{ approved: boolean }>("approve", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("declined"); // releases the hold
  await ctx.step("capture", ({ secret, idempotencyKey }) => stripe.capture(secret(key), hold.holdId, idempotencyKey));
  return { ok: true, holdId: hold.holdId };
});
```

## Quickstart

Requires Node 24+. The starter supplies the example payment adapter. These commands use the npm registry. For unreleased source changes use `pnpm smoke:pack` after the local build.

```bash
npx create-premier my-app
cd my-app
npm install
npm run check
npm run compile
npm test
```

## Packages in this checkout

| Area | What it does |
| --- | --- |
| Compiler (`@premierdev/cli`) | `premier check`, `compile`, `inspect`, `build`, `doctor` and lockfile commands. Lowers supported `premier.durable` handlers into state machines with live-slot pruning, `try`/`catch`/`finally`, loops and capture lifting. |
| Durable operations (`@premierdev/core`) | `ctx.step` (`compensate`, `retry`, `idempotencyKey`), `ctx.mutate`, `ctx.sleep`, `ctx.waitEvent`, `ctx.now`, `ctx.random`, `ctx.uuid`, `ctx.secret`, `ctx.all`, `ctx.race`, `ctx.map`, `ctx.onRollback`, `ctx.continueAsNew`. |
| Runtime (`@premierdev/runtime`) | Provider-agnostic `PremierCellRuntime` over `DoStorageAdapter` (SQLite + KV + `transactionSync` + `setAlarm`), Cloudflare Durable Objects adapter (`createWorkerdStorageAdapter`, `createPremierCellClass`, `createPremierWorkerHandler`), R2 checkpoint spillover (`@premierdev/runtime/spillover`), OpenTelemetry observer (`@premierdev/runtime/otel`), and pure WebCrypto signing (`@premierdev/runtime/crypto`: signed RPC, `sealRef`, `ML-DSA-65` manifest signing). |
| Rollback | Compensations run in LIFO order on failure or cancel, persisted across restarts. |
| Client (`@premierdev/client`) | `createPremierClient().call(...)` with request batching, idempotency keys, and Standard Schema validation. |
| Testing (`@premierdev/testing`) | `createTestRuntime` on in-memory `node:sqlite` with simulated clock, cold-eviction simulation, and `verifyCrashSafety`. |
| Codec (`@premierdev/cde`) | Deterministic CBOR `encode` / `decode` used for every checkpoint. |
| AI ledger (`@premierdev/ai`) | `durableGenerate` caches model output once and enforces per-execution `usd_nanos` budgets. |
| Deploy safety | `premier inspect <new> --diff <previous>` catches breaking checkpoint edits in CI; mismatched live executions block safely without corrupting state. |
| Scaffolder & Vite | `create-premier` project scaffolder and `@premierdev/vite` build plugin. |

### Roadmap / design documents

The checkout includes a project type oracle, migrations, streaming, schedules, limiters and checkpoint compression. Each has limits described in the [decision index](docs/adr/README.md). Clustered self-hosting, remote version placement, asset pipelines and hybrid search are still proposals.

## Developing from source

Requires Node 24+, pnpm 10+, and Rust 1.88+:

```bash
git clone https://github.com/itz4blitz/premier.git
cd premier
pnpm install
cargo build -p premier_compiler_cli -p premier_lsp
pnpm test
```

## Documentation

- Site: [premier.dev](https://premier.dev), built from [`apps/docs`](apps/docs). Start with the [quickstart](apps/docs/src/content/docs/docs/quickstart.mdx) and the [API reference](apps/docs/src/content/docs/docs/api-reference.mdx).
- Package READMEs: [`packages/*/README.md`](packages).
- Example: [`examples/ai-approval-agent`](examples/ai-approval-agent).

### Design documents

Read the [implementation review](docs/IMPLEMENTATION_REVIEW.md) first. Proposed designs describe the longer-term direction.

- [`docs/adr`](docs/adr/README.md): 30 architecture decision records, with an index that gives the status of each.
- [`docs/specs`](docs/specs): design specifications, including the wire format of the codec and a competitive comparison.
- [`docs/ARCHITECTURE_OVERVIEW.md`](docs/ARCHITECTURE_OVERVIEW.md), [`docs/EXPLAINED_SIMPLY.md`](docs/EXPLAINED_SIMPLY.md), [`docs/FAQ.md`](docs/FAQ.md), [`docs/GLOSSARY.md`](docs/GLOSSARY.md): overviews of the design.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities through GitHub private vulnerability reporting, as described in [SECURITY.md](SECURITY.md).

## License

MIT OR Apache-2.0. See [LICENSE-MIT](LICENSE-MIT) and [LICENSE-APACHE](LICENSE-APACHE).
