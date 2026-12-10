# ADR-0016: Public TypeScript API (`@premierdev/core`), Frontend Integration (`@premierdev/client`), Local Testing (`@premierdev/testing`) & Incremental Adoption

> **Status: design document, partly implemented.** In the code: `@premierdev/core`, `@premierdev/testing` and `@premierdev/client`. Size and timing budgets here are targets; the checks that exist are `scripts/check-bundle-sizes.ts` and the timing assertions in `tests/e2e/vertical-slice/vs01-to-vs10.test.ts`. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** Rolldown integration; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the framework adapter packages; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Developer Experience & API Architecture
- **Depends On:** [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context & Five Non-Negotiable DX Laws

To achieve Bun/Vite-grade developer love and viral open-source adoption, Premier's public TypeScript API MUST obey five strict DX laws:
1. **Zero Decorators, Zero Codegen Loops:** Plain TypeScript functions and config objects (no `@premier.pin` TS decorators, no `"use server"` / `"use workflow"` directives).
2. **One Canonical Name Per Concept:** Retire every scattered alias (`premier.durableFn` → `premier.durable.fn`; `ctx.waitForEvent` → `ctx.waitEvent`; `ctx.idempotencyKeyAs("uuid")` → `ctx.uuid()`; `premier.run(wf, x)` → `wf.run(x)` / `wf.start(x)`).
3. **Zero Duplicate Schema Authoring:** `premier.schema<T>()` compiles pure TypeScript types into zero-`eval` `StandardSchemaV1 & StandardJSONSchemaV1` validators.
4. **Make the Cheap, Correct Architecture the Only Easy Path:** Expose ONLY **`stream`** (ephemeral active token/log stream on stateless `capnweb` WS gateway - never pins a DO) vs. **`channel`** (hibernatable DO WebSocket `ctx.acceptWebSocket` with `sinceCursor` SSR gap replay - $0 idle billing).
5. **20 ms Local Confidence:** Any 30-day sleep, crash-after-step, DO eviction, or V1→V2 lens upgrade MUST run deterministically in Vitest in milliseconds.

---

## 2. Decisions

### 2.1 Unified Package Surface

| Package | Responsibility |
| :--- | :--- |
| **`@premierdev/core`** | `premier` namespace (`schema`, `error`, `topic`, `worker`, `cell`, `container`, `mcp`, `durable`, `durable.fn`, `upgrade`), `Storable`/`Wire`/`Secret`/`SecretRef`/`Redacted`/`SealedRef`/`InternalDurableRef` types |
| **`@premierdev/client`** | Framework-agnostic typed RPC client (**≤ 15 kB min+gzip**, zero CBOR/deflate by default!), `capnweb` HTTP batch pipelining, `stream` & hibernatable `channel` clients |
| **`@premierdev/astro`** (v3) | **≤ 4 kB min+gzip**: Cloudflare Tier-1 Astro Vite 8 plugin, Actions/SSR prefetch + Island live `channel` hydration (ADR-0021, ADR-0022) |
| **`@premierdev/react`** | **≤ 4 kB min+gzip**: `useWorkflow`, `useChannel`, `useStream`, `useAction`, `<PremierProvider>` |
| **`@premierdev/tanstack`** | **≤ 4 kB min+gzip**: `premierQueryOptions`, `useChannelPatch` (live hibernatable DO WS → `QueryClient` cache patching), TanStack Start SSR hydration |
| **`@premierdev/vue` / `@premierdev/solid` / `@premierdev/svelte`** | **≤ 4 kB min+gzip**: Thin ~80-LOC reactive adapters over `@premierdev/client` |
| **`@premierdev/hono`** | **≤ 4 kB min+gzip**: `premierHandler`, `premierValidator` drop-in Hono v4+ middleware + `premier.mcp` mounting (ADR-0022) |
| **`@premierdev/ai`** (v5) | Split-plane durable LLM steps, integer `usd_nanos` 2-phase Reserve→Settle budget ledger, `needsApproval` → `ctx.waitEvent` (ADR-0020) |
| **`@premierdev/vite`** | Vite 8 Environment API plugin (`client \| worker \| cell \| container`, `sharedDuringBuild: true`) + Rolldown Rust-side Hook Filters + `.premier/versions/` type generation |
| **`@premierdev/testing`** | Vitest `<20 ms` virtual clock, real in-memory SQLite + `@premierdev/cde`, eviction/crash fault injection, `testUpgrade()` |

### 2.2 Canonical `@premierdev/core` Public API

```ts
export declare const premier: {
  /** Compile a pure TS type T into zero-eval StandardSchemaV1 + StandardJSONSchemaV1. */
  schema<T>(): PremierSchema<T>;

  /** Register a Storable custom Error subclass preserving `instanceof` across hibernation. */
  error<TCode extends string>(name: string, code: TCode): PremierErrorConstructor<TCode>;

  /** Typed pub/sub topic for co-transactional outbox delivery. */
  topic<TPayload extends Storable>(name: string): TopicDef<TPayload>;

  /** Tier 2: Stateless Edge Worker RPC / AsyncIterable stream (default-deny auth policy). */
  worker<TInput extends Wire = void, TOutput extends Wire = unknown>(
    config: WorkerConfig<TInput>,
    fn: (ctx: WorkerContext, input: TInput) => Promise<TOutput> | AsyncIterable<TOutput>
  ): WorkerDef<TInput, TOutput>;

  /** Tier 3: Stateful DO SQLite Actor + Typed Repositories + Hibernatable Channels. */
  cell<TMethods extends CellMethods, TChannels extends ChannelMap = {}>(
    config: CellConfig<TChannels>,
    factory: (ctx: CellContext<TChannels>) => TMethods
  ): CellDef<TMethods, TChannels>;

  /** Tier 4: Heavy OCI microVM Container (`this.ctx.container` / `OciContainerAdapter`). */
  container<TMethods extends ContainerMethods>(
    config: ContainerConfig,
    factory: (ctx: ContainerContext) => TMethods
  ): ContainerDef<TMethods>;

  /** Durable Workflow entrypoint (with typed events, progress channel, placement, budgets, pinVersion). */
  durable: DurableFactory; // callable `premier.durable(config, fn)` + `premier.durable.fn(name, fn)`

  /** Compiler-verified pure Forward Frame Upgrade Lens (types auto-generated from `types.lock`). */
  upgrade<TWorkflow extends DurableDef<any, any, any, any>, TFrom extends number, TTo extends number>(
    workflow: TWorkflow,
    spec: UpgradeSpec<TWorkflow, TFrom, TTo>
  ): UpgradeLens<TWorkflow, TFrom, TTo>;
};
```

#### Key `DurableContext` Ergonomics (v3)
- **Optional Labels with `labelKind` Safety (ADR-0008, ADR-0018):** `ctx.sleep("7d")` and `ctx.step(() => ...)` work out of the box (compiler records `labelKind: "auto"` in `types.lock`; inserting/reordering above an `"auto"` label is caught as Class B/C rather than silently shifting resume points!), while explicit labels (`ctx.step("stripe-payout", ...)`, `ctx.waitEvent("manager-wait", "decision", { timeout: "3d" })`) record `labelKind: "explicit"` and are LSP-suggested for long-lived/upgraded points.
- **Compiler-Native Saga Compensation (ADR-0021):** `ctx.step("book-flight", { run, compensate, compensateOnAmbiguousTimeout? })` and `ctx.onRollback(label, fnRef, payload)` register durable LIFO rollback steps that run on **both** unhandled throw AND parent Nursery `CANCEL` (routing permanent compensation failures to `premier dlq` without aborting earlier compensations).
- **Deterministic Primitives, Secrets & Bounded History:** `ctx.uuid()` (backed by persisted `_premier_fibers.rng_seq`), `ctx.idempotencyKey`, `ctx.now()`, `ctx.random()`, `ctx.secret("KEY")` (returns `Storable` `SecretRef` resolved strictly inside `ctx.step`), and `ctx.continueAsNew(nextInput)` (2-phase generation handoff, ADR-0020). Raw `Date.now()`, `Math.random()`, `crypto.randomUUID()`, or raw `fetch()` inside `premier.durable` trigger instant LSP diagnostics with 1-click autofix.
- **Co-Transactional Repository Mutations & Jurisdictions:** `await ctx.mutate("mark-paid", ledger.setStatus, expenseId, "approved")` executes synchronously inside Phase 3 `transactionSync` alongside checkpoint commit (works identically across native isolates AND pinned Dynamic Workers!). Cells support declarative `premier.cell({ jurisdiction?: "eu" | "fedramp" })` and per-call `OrgCell.forTenant(auth, id, { jurisdiction: "eu" })` (ADR-0021).
- **Typed Events, MCP & Progress:** Declared directly on `premier.durable({ events: { decision: premier.schema<...>() }, progress: premier.schema<...>(), placement: "per-execution", limits: { maxSteps: 500 }, pinVersion?: { since, reason } })` and `premier.mcp(...)` (ADR-0020), giving 100% end-to-end autocomplete across `ctx.waitEvent("decision")`, `handle.send("decision", payload)`, `ctx.publish(progress)`, and `useWorkflow(Def, id)`.
- **Handle-First Uniformity:** `.start(input, opts?)`, `.run(input, opts?)`, `.get(id)` / `.forTenant(auth, id)`, `.ref(id)` across `cell`, `container`, and `durable`.

### 2.3 Frontend Transport Transparency & SSR Cursor Gap Replay (`@premierdev/client` + `@premierdev/tanstack`)

| Frontend Call | Underlying Transport (ADR-0006) | Idle DO Billing | Key Behavior |
| :--- | :--- | :---: | :--- |
| `worker(x)` / `cell.fn()` / `wf.status()` / `wf.send()` | `capnweb` **HTTP Batch** (microtask pipelining) | $0 | Auto-batches concurrent calls in 1 RTT; automatic `dedupeKey` on `.send()` |
| `useStream(fn)` / `client.stream(...)` | `capnweb` **WebSocket on stateless gateway** | **$0 (never pins DO)** | `AbortController` cancels upstream generator on unmount; ideal for LLM tokens & container logs |
| `useChannel(handle)` / `useWorkflow(Def, id)` | Native **DO Hibernatable WebSocket** (`ctx.acceptWebSocket`) | **$0** | Multiplexes hooks to 1 socket/actor; auto-reconnects with `?sinceCursor=` |

- **SSR → Hydration Zero-Gap Contract:** During SSR (TanStack Start, Astro, React Router), `useWorkflow` / `useChannel` never open sockets; loaders call `.status()` / Repository queries over HTTP Batch and pass `{ snapshot, cursor }`. On client mount, the hook renders `snapshot` immediately (zero spinner flash) and opens the Hibernatable WebSocket with `?sinceCursor=<cursor>` to replay any events emitted during the SSR→hydration gap.
- **`@premierdev/tanstack`:** `premierQueryOptions(ExpenseLedger.get(id).listPending)` + `useChannelPatch(ledger.channel("updates"), queryKey, (draft, msg) => ...)` patches TanStack Query caches live over hibernatable WebSockets.

### 2.4 Local Testing Harness (`@premierdev/testing` + Vitest - <20 ms Multi-Week Tests)

Uses **real in-memory SQLite + real `@premierdev/cde` serialization** (not fake JS mocks) so non-`Storable` leaks, SQLite migration errors, and lens bugs fail loudly in local unit tests:

```ts
await using rt = await createTestRuntime({ startTime: "2026-06-01T09:00:00Z", seed: 42 });
rt.faults.failStepOnce("stripe-payout", new Error("Stripe 503"));
const handle = await ApproveExpense.start({ tenantId: "acme", amountCents: 250_00, currency: "USD" });

await rt.simulateEviction(handle); // Serializes to SQLite bytes, drops all JS objects, forces cold rehydrate!
await rt.clock.advance("3d");      // Fires 3-day reminder timer in 0.5 ms!
await rt.deliverEvent(handle, "decision", { approved: true, reviewer: "vp@acme.com" });
expect(await handle.result()).toMatchObject({ status: "approved" });

// Automated eviction fuzzing at EVERY checkpoint boundary:
await rt.verifyEvictionSafety(ApproveExpense, async (r) => { ... });

// Golden V1 -> V2 Upgrade Lens verification:
const upgraded = await rt.testUpgrade(ApproveExpense, v1WaitingFixture, upgradeApproveExpenseV1ToV2);
```

### 2.5 Zero-Rewrite Incremental Adoption Ladder

Teams NEVER need a big-bang rewrite to adopt Premier:
- **Level 0 (2 minutes - Zero Runtime Lock-In):** Add `@premierdev/vite`, replace Zod with `premier.schema<T>()` inside existing Hono (`sValidator`), TanStack Router (`validateSearch`), Vercel AI SDK v6 (`tool({ inputSchema })`), or MCP Server v2 (`registerTool`). Instant bundle size & speed win.
- **Level 1 (5 minutes - Drop-In Durable Workflows):** Mount `app.all("/_premier/*", premierHandler({ workflows: [TrialOnboarding] }))` on an existing Hono / Cloudflare Workers app and trigger `await TrialOnboarding.start(...)` from existing routes & webhooks.
- **Level 2 (Full 4-Tier Distributed TypeScript):** Adopt `premier.cell` Repositories, Hibernatable `channel`s, `premier.container` sandboxes, and `types.lock` CI gates across the whole codebase.

---

## 3. Consequences

- **Positive:** Cohesive, decorator-free, end-to-end typed API that beats Temporal, Vercel Workflow, and Convex on Day-1 ergonomics; zero-rewrite adoption ladder removes the #1 barrier to viral OSS growth; `<20ms` Vitest harness with real eviction & upgrade testing turns durable workflows from terrifying to joyful.
- **Negative / Risks:** Optional step labels require clean compiler AST-anchor stability warnings in `premier diff` when developers reorder unnamed steps - solved by clear LSP hints encouraging named labels on long-lived steps.
