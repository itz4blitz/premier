# ADR-0004: Two-Color Effect Lattice (`Async`/`Durable`), Value-Kind Typing (`Storable`/`Wire`) & `$premierFrame` Guard

> **Status: implemented.** In the code: `crates/premier_analyzer/src/oracle.rs` & `effect_checks.rs`, `crates/premier_oxc`, and `crates/premier_ir` enforce the two-color effect lattice and type-directed `Storable`/`Wire`/`Secret`/`SecretRef` value-kind diagnostics (`PREMIER_E101`, `E102`, `E201`–`E205`, `E210`–`E211`, `E220`–`E222`, `E230`–`E231`, `E240`–`E243`, `E301`, `E303`–`E306`, plus `--strict` fail-closed mode on `check` and `compile` for `any`/`unknown`/`Poison`); `packages/runtime` enforces the 4-layer `$premierFrame` guard (`COMPILED_REGISTRY`, synchronous `#inDurableTick`, `stepBarrierALS.run()`, poisoned `DurableOp.prototype.then`) and the CDE copy-on-capture snapshot parity guard (`PREMIER_E221` / `PREMIER_E301`) on outer live slots during `ctx.step` in both dev and production (preserving DAG sharing, Map/Set identity, `structuredClone`, and frozen objects). Note: standalone `premier.durable.fn` lowering to cross-function CPS frames is not yet lowered (direct `await` on `DurablePromise` vars emits `PREMIER_E101` rather than leaking raw `await`).

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** Premier Language & Safety Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md)

---

## 1. Context

The single biggest failure mode of previous JavaScript continuation compilers (and naive selective-CPS proposals) is **uncompiled intermediate frames**: if a compiled durable function passes a durable callback into an uncompiled npm package (`Array.prototype.map`, `Promise.all`, `p-retry`, `db.transaction`, AI SDK tool runners), unwinding the stack shatters or silently corrupts state. Similarly, attempting to serialize ephemeral host handles (`Cap'n Web RpcTarget`/`RpcStub`, `ReadableStream`, `WebSocket`, DOM nodes, `WeakMap`, `#private` classes, or shared mutable `let` bindings) across a 3-day hibernation causes unrecoverable runtime crashes.

Premier eliminates both classes of bugs completely via **two orthogonal compile-time lattices** backed by a **4-layer unbypassable runtime shadow-stack guard** (handling TypeScript unsoundness such as `as any` or untyped `.js` callers).

---

## 2. Decisions

### 2.1 Formal Two-Color Effect Lattice $(\mathcal{E}, \sqsubseteq, \sqcup)$

```text
          ⊤  (Illegal: Async ⊔ Durable - uncheckpointable interleaving)
         / \
     Async  Durable
         \ /
          ⊥  (Sync / Pure)
```

- **$\bot$ (`Sync`)**: Pure or synchronous JS code containing no `await` and no durable suspension. Runs freely in both `Async` and `Durable` worlds ($\bot \sqsubseteq \mathsf{Async}$, $\bot \sqsubseteq \mathsf{Durable}$).
- **$\mathsf{Async}$**: Ordinary V8 `async` functions and `Promise<T>`-returning code running on V8's native non-serializable stack.
- **$\mathsf{Durable}$**: Premier-compiled state machines (`premier.durable` / `premier.durable.fn`) executing on Premier's serializable `$premierFrame` heap stack.
- **$\top = \mathsf{Async} \sqcup \mathsf{Durable}$ (Rejected)**: Mixing native V8 `Promise` suspension with durable suspension in the same stack frame is statically illegal.

**Explicit Effect Bridges:**
1. **`Async → Durable` (Atomic Step Boundary):**
   `ctx.step<T extends Storable>(label?: string, fn: (stepCtx: StepContext) => T | Promise<T>, opts?: StepOptions): DurablePromise<T>`
   Runs `fn` atomically under effect $\mathsf{Async}$, persists `T` to the DO SQLite checkpoint, and resumes the `Durable` frame. Inside `fn`, durable operations are strictly forbidden, and captured outer `Storable` objects are **deep-cloned / `Object.freeze`d in dev/test** so mutating methods like `arr.push(1)` inside a step can NEVER silently mutate outer durable state across retries.
2. **`Durable → Async` (Handle-First Root Trampoline):**
   `wf.start(input, opts?)` / `wf.run(input, opts?)` (ADR-0016) boots or attaches to a durable fiber and returns an ordinary `Promise`.

### 2.2 Formal Value-Kind Lattice (`Storable` vs `Wire`: Like Rust `'static` vs `Send`)

We strictly separate **live transmissible RPC capabilities** from **persistable durable values** (critical because Cap'n Web `RpcTarget`/`RpcStub` handles are session-scoped and die upon browser disconnect or isolate eviction):

- **`Storable` (Allowed across durable suspension / persisted to DO SQLite):**
  - Primitives (`null`, `undefined`, `boolean`, `number`, `bigint`, `string`), plain objects (preserving intra-frame DAG aliasing via CBOR Tag 28/29 in trusted storage; cycles rejected on untrusted wire), `Array`/`ReadonlyArray`, `Date`, `RegExp`, `URL`, `Map`, `Set`, `Uint8Array` / TypedArrays / `ArrayBuffer`, built-in `Error` subclasses (`Error`, `TypeError`, `RangeError`, etc.) plus registered `premier.error("Name", code)` subclasses (preserving `instanceof` across hibernation; **v3:** non-`Storable` `Error.cause` values such as `Response` or `AbortSignal` from failed `fetch` calls undergo **lossy safe-coercion up to depth 5** to `{ name, message, code?, status? }` so serialization never enters a crash loop!), **`SecretRef`** (v3: `Storable` key-name handle from `ctx.secret("KEY")` resolved strictly inside `ctx.step`: stores only the key name, never raw secret material!), **`InternalDurableRef<T>`** (internal-only) & **`SealedRef<T>`** (externally verifiable signed capability, ADR-0013), top-level stateless `DurableFnRef` (internal-only by `fnHash`), v0.2 **`DurableDisposable`** (`Storable`-backed lease handles), and structural compositions thereof.
- **`Wire` / Non-Storable (Allowed across live RPC boundaries via Cap'n Web; FORBIDDEN live across any durable suspension point):**
  - `RpcTarget`, `RpcStub`, `RpcPromise`, `ReadableStream`, `WritableStream`, `TransformStream`, `Request`, `Response`, `Headers`, `WebSocket`, `AbortController`, `AbortSignal`, `EventTarget`, DOM `Node`/`Element`/`Window`/`Document`, `MessagePort`, `WeakMap`, `WeakSet`, `Promise`, `PromiseLike`, `Iterator`/`AsyncIterator`, `symbol`, arbitrary uncompiled `Function`, any unregistered class or class with `#private` fields, **`Secret<T>`** (explicitly Non-Storable per ADR-0013 - never crosses suspension or leaves `ctx.step`!), and any type carrying `readonly [PREMIER_WIRE]: true`.
  - Structural propagation: any object/tuple/array/union transitively containing a `Wire` or `Secret<T>` field is classified as `Wire` (unions `Storable | Wire` default to `Wire` unless narrowed by control flow prior to suspension). Any opaque, `any`/`unknown`, or unresolved conditional/mapped type from `TypeOracle` (`WireOpaque(UnknownWire)`, ADR-0003) **fails closed** as `Wire` (`PREMIER_E301`) - never silently assumed `Storable`.

### 2.3 Canonical `Durable` Declaration & `DurablePromise<T>` Type Trick

A function compiles as `Durable` **if and only if** it is a direct syntactic `async` function/arrow argument to a canonical `@premierdev/core` binding:
- `premier.durable(config, async (ctx, input) => { ... })`
- `premier.durable.fn(name, async (ctx, ...args) => { ... })`

*(See [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md) for the full unified `@premierdev/core` public signatures; legacy aliases `premier.durableFn` and `ctx.waitForEvent` are retired.)*

To preserve 100% standard TypeScript `await` type inference (`const x = await ctx.step(...)` infers `x: T`) while preventing accidental assignment to `PromiseLike<T>`:
```ts
declare const __durable: unique symbol;
declare const __durableOnly: unique symbol;

export interface DurablePromise<T> {
  readonly [__durable]: T;
  // Unwraps under TS `Awaited<T>` (checks only arg 0),
  // yet is NOT assignable to `PromiseLike<T>` (arg 1 is required & unforgeable):
  then(onfulfilled: (value: T) => unknown, __guard: typeof __durableOnly): never;
}
```
Because ES2015+ `Promise.all` accepts `readonly unknown[]`, static enforcement + cold branded `DurableOp<T>` descriptors + poisoned runtime `.then` close the remaining gap.

### 2.4 Complete Static Compile-Time Diagnostic Catalog

*(See [docs/adr/README.md](README.md#canonical-diagnostic-code-registry-premier_e101e403) for the unified registry including `E303`-`E404`.)*

| Code | Category | Exact Static Check | LSP Quick-Fix / Resolution |
| :--- | :--- | :--- | :--- |
| **`PREMIER_E101`** | Raw `Async` `await` in `Durable` | `await expr` inside `Durable` where `type(expr)` is NOT `DurablePromise<T>` (catches raw `Promise`, `fetch()`, `any`, `unknown`). | Wrap in `await ctx.step("label", () => expr)`. |
| **`PREMIER_E102`** | `Durable` op in `Async`/`Sync` | Calling a `premier.durable.fn` or `ctx.*` durable method outside a `Durable` body (including inside `ctx.step`). | Call via `wf.start(...)` or lift caller to `premier.durable.fn`. |
| **`PREMIER_E201`** | `DurableFn` type widening | Widening a durable function/closure to `Function`, `(...args) => Promise<T>`, `any`, or `unknown`. | Keep typed as durable or pass only to `@premierdev/core` combinators. |
| **`PREMIER_E202`** | Uncompiled HOF capture | Passing a durable function/closure into any callee outside `ctx.{all,allSettled,race,any,map,retry}`. Explicitly flags `Array.prototype.*`, `Promise.*`, `p-retry`, `setTimeout`, AI SDK `tool({ execute })`. | Replace with `ctx.map` / `ctx.all` / `ctx.retry` or sequential `for..of`. |
| **`PREMIER_E203`** | `DurableContext` escape | Passing `ctx` to an uncompiled function, capturing `ctx` in an escaping closure, or storing `ctx` on an object/module var. | Pass `ctx` only directly to a statically known `premier.durable.fn`. |
| **`PREMIER_E204`** | `this` / `super` in `Durable` | Referencing `this` or `super` inside durable scope (permitted only inside a regular function/class inside `ctx.step`). | Pass explicit `Storable` parameters instead of class `this`. |
| **`PREMIER_E205`** | `arguments` / `new.target` | Referencing `arguments` or `new.target` inside durable scope. | Use explicit rest parameters `(...args)`. |
| **`PREMIER_E210`** | Non-Array `for..of` suspension | Suspending inside `for (lhs of iter)` where `type(iter)` is NOT strictly assignable to `readonly unknown[]`. | Materialize: `for (const x of Array.from(iter))`. |
| **`PREMIER_E211`** | `for await..of` in `Durable` | Any `for await..of` inside a `Durable` body. | Consume stream inside `ctx.step` or paginate via explicit cursor loop. |
| **`PREMIER_E220`** | Shared mutable `let`/`var` capture | A `let`/`var` inside a `Durable` scope captured by an inner closure AND mutated (including property mutations via `oxc_semantic` AST check), where the closure escapes, runs concurrently, or crosses suspension. | Use `const` bindings or return updated values. |
| **`PREMIER_E221`** | Outer mutation inside `ctx.step` | Writing (`=`, `+=`, `++`, member assignment, or mutator methods like `arr.push`/`map.set`) to an enclosing `Durable` binding from inside `ctx.step`. **v3 Parity Guard:** Both dev (`@premierdev/testing`) and production execute `ctx.step` against shallow-frozen / copy-on-capture snapshots of outer live bindings so silent dev-vs-prod mutation divergence is impossible. | Return new value from `ctx.step` and assign in durable body. |
| **`PREMIER_E222`** | Block `ctx.retry` wraps single/idempotent `ctx.step` (v4) | Wrapping a single `ctx.step` or any step reading `stepCtx.idempotencyKey` inside block-level `ctx.retry(...)` (which increments `$f.$loop` and would break Stripe/API deduplication on ambiguous timeouts!). | Move `{ retry }` directly onto `ctx.step("label", { retry }, fn)` so `idempotencyKey` stays identical across retries. |
| **`PREMIER_E230`** | `using`/`await using` across suspension (v0.1) | Lexical `using`/`await using` block enclosing a suspension point in v0.1 (non-suspending block allowed; v0.2 adds `DurableDisposable`). | Scope inside non-suspending block or use `try/finally` with `Storable` lease IDs. |
| **`PREMIER_E231`** | Abrupt jump in durable `finally` | `return`, `break`, or `continue` inside a durable `finally` block (cannot override `CANCEL`, ADR-0014). | Move control transfer after `finally`. |
| **`PREMIER_E240`-`E243`** | Banned dynamic/generator/ambient non-deterministic syntax (v4) | `eval`/`new Function` (`E240`), `with` (`E241`), generator passed to `premier.durable*` (`E242`), or ambient `Date.now()`/`new Date()`/`Math.random()`/`crypto.randomUUID()`/`performance.now()` (`E243`: prevents `--live-fork` exit-42 divergence!). | Use standard `async` functions and `ctx.now()`/`ctx.random()`/`ctx.uuid()`. |
| **`PREMIER_E301`** | `Wire` or `Secret<T>` live across suspension | Any slot in `LiveAtSuspend(s)` (ADR-0005) whose resolved type is `Wire` or `Secret<T>`. | Extract `Storable` data (or `SecretRef`) before suspension so the handle is dead at `s`. |

### 2.5 Four-Layer Unbypassable Hybrid `$premierFrame` Runtime Shadow-Stack Guard

Defends against `as any`, `@ts-ignore`, custom non-native Thenables dropping `AsyncLocalStorage` in `workerd`, and untyped `.js` callers so silent checkpoint corruption is **impossible** (always throws deterministic `PremierUncompiledFrameError`):

1. **Unforgeable Compiled Registry (`WeakMap`):** Module-private `COMPILED_REGISTRY` holds all compiler-emitted state machines. `$rt` refuses to dispatch any non-registered durable callee.
2. **Cold Branded `DurableOp<T>` Descriptors + Synchronous `inDurableTick` Guard:** Calling `ctx.*` or a `premier.durable.fn` never starts eagerly - it returns a frozen cold `DurableOp<T>` descriptor (fixing eager array evaluation in `ctx.all([fnA(), fnB()])`, ADR-0014). The synchronous state-machine trampoline sets `inDurableTick = true` strictly around `fn.step(...)` in `try/finally`. Even if a custom non-native Thenable (Knex/Drizzle/Bluebird) drops `AsyncLocalStorage` context inside `ctx.step`, `inDurableTick === false` immediately rejects any durable call!
3. **`AsyncLocalStorage` Step Barrier (Strictly `als.run()`):** `ctx.step(label, fn)` executes `fn` inside `stepBarrierALS.run({ inAtomicStep: true, stepLabel }, fn)` (requiring only `compatibility_flags = ["nodejs_als"]` or `nodejs_compat`; **NEVER** calls `enterWith()` or `disable()`, which throw `TypeError` in `workerd`!). Provides exact diagnostic step names when breached across async microtasks.
4. **Poisoned `DurableOp.prototype.then` / `DurablePromise.prototype.then`:** Passing an unawaited `DurableOp` to V8's native `await` or `Promise.all([op])` triggers `then()`, which unconditionally throws `PremierUncompiledFrameError`.

---

## 3. Consequences

- **Positive:** Solves the core durability and suspension engineering challenges without forcing developers into `function*`/`yield*` or monadic FP syntax; 85-95% of app code stays normal `async` inside `ctx.step` leaves while orchestrators gain O(1) durable resume.
- **Negative / Risks:** Developers migrating from Temporal/Inngest must learn not to write raw `await fetch(...)` directly inside `premier.durable` without `ctx.step(...)`: mitigated by instant <5 ms `premier lsp` squiggles and 1-click quick-fixes (ADR-0003).
