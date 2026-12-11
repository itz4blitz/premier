# ADR-0014: Structured Concurrency, Durable Fiber Tree, Multi-Frame Stacks & Cancellation

> **Status: largely implemented.** In the code: `ctx.all`, `ctx.allSettled`, `ctx.race` (first-settlement), `ctx.any` (with `AggregateError`), sliding-window `ctx.map` (`onError: "fail-fast" | "collect"`), durable `ctx.retry` supervisor, durable child fibers in `_premier_fibers` for `sleep`/`waitEvent`/`step` retry backoff inside combinators (with race-loser event preservation and atomic Join wakeup), cancellation, and LIFO compensations. `ctx.continueAsNew` inside a combinator branch remains refused (`PREMIER_E110`). Remaining: vertical nested `premier.durable.fn` multi-frame call stacks (`_premier_stack_frames`). Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler & Runtime Semantics Architecture
- **Depends On:** [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md)

---

## 1. Context

A single-row `_premier_frames(execution_id PK)` model cannot represent **vertical nested durable calls** (`Workflow A → durable.fn B → durable.fn C`) or **horizontal structured concurrency** (`ctx.all`, `ctx.allSettled`, `ctx.race`, `ctx.any`, `ctx.map`, `ctx.retry`). Furthermore, naive JS combinators hit five severe semantic landmines:
1. Eager JS array evaluation in `ctx.all([fnA(), fnB()])` breaks single-callee `$armedToken` guards and fires side effects before the join node exists.
2. Cancelling a `ctx.race` loser by deleting its row skips `finally` cleanup (leaking external locks/leases), while throwing an ordinary `Error` lets user `catch (e)` swallow cancellation and create zombie branches.
3. Eagerly spawning 10,000 `ctx.map` children or packing all results into one parent blob hits DO SQLite's 8 MiB row limit.
4. Mixed-version stacks (`Frame A` Class A auto-upgraded to `V2`, awaiting `Frame C` Class C pinned on `V1`) corrupt if upgraded blindly without return-type subtyping.
5. Events arriving before `ctx.waitEvent` is reached get dropped unless buffered in an append-only event log.

---

## 2. Decisions

### 2.1 Rooted Durable Fiber Tree & Strict Nursery Rule

Every workflow execution (`execution_id`) owns a **rooted tree of Fibers** addressed by deterministic hierarchical `fiber_id` paths (`"0"`, `"0/j0:0"`, `"0/j0:1"`, `"0/j0:0/r0:a1"`):

- **Two Fiber Kinds:**
  - **`STACKFUL`**: Owns `1..64` call frames in `_premier_stack_frames` (`depth = 0 .. stack_depth - 1`). Used for the root workflow, `premier.durable.fn` calls, inline combinator closures, and `ctx.retry` attempts.
  - **`LEAF` (`LEAF_STEP | LEAF_TIMER | LEAF_EVENT | LEAF_CHILD_WF`)**: Zero stack frames; executes a single primitive op inside `ctx.all`/`ctx.race` (e.g. `ctx.sleep("24h")` in a timeout race) and cancels in O(1) with zero unwind cost.
- **Fiber State Machine:**
  `READY → RUNNING → { SUSPENDED_STEP | SUSPENDED_TIMER | SUSPENDED_EVENT | SUSPENDED_JOIN | SUSPENDED_CHILD_WF | COMPLETED | FAILED }`, and any non-terminal state `──(cancel)──► CANCELLING ──► { CANCELLED | FORCE_CANCELLED }`.
- **Strict Structured Concurrency Invariant (Nursery Rule):** A parent fiber in `SUSPENDED_JOIN` **MUST NOT** resume until `active_count === 0` (every spawned child fiber has reached a terminal state, including completing all `finally` cleanup blocks).

### 2.2 Cold Branded `DurableOp<T>` Descriptors & Synchronous `FrameEffect` Protocol

Calling `ctx.step`, `ctx.sleep`, `ctx.waitEvent`, `ctx.callChild`, `ctx.all`, `ctx.allSettled`, `ctx.race`, `ctx.any`, `ctx.map`, `ctx.retry`, or a `premier.durable.fn` **does NOT eagerly execute**. It synchronously constructs a frozen, branded **`DurableOp<T>`** descriptor carrying `$opTag`, arguments, and a poisoned `.then()` throwing `PremierUnawaitedDurableOpError`.

- Inline durable closures inside combinators (`ctx.all([async (c) => ...])`, `ctx.map(items, async (item, c) => ...)`, `ctx.retry(policy, async (c, attempt) => ...)`) are lifted at compile time into synthetic compiled functions (`<parentFnId>$branch_<id>`, `$map_<id>`, `$retry_<id>`) recorded in `types.lock`. Captured immutable `const`s are CBOR-deep-cloned into child arguments so sibling fibers never share mutable JS heaps.
- Every compiled durable function executes **synchronously** per turn, accepting `ResumeInput` (`START | VALUE | THROW | CANCEL`) and returning a serializable **`FrameEffect`**:
  - `CALL { fnId, args, retSlot, nextPc }` (symbolic `fnId` resolved via bundle `FN_REGISTRY`: eliminates circular ESM TDZ!)
  - `STEP { label, stepFnId, args, idempotent?, retSlot, nextPc }`
  - `MUTATE { label, repo, method, args, retSlot, nextPc }` (co-transactional synchronous host Repository write!)
  - `SLEEP { label, wakeAtMs, nextPc }`
  - `WAIT_EVENT { label, eventKey, timeoutMs?, retSlot, nextPc }`
  - `FORK_JOIN { label, policy, spec, retSlot, nextPc }`
  - `CHILD_WF { label, targetRef, input, onParentCancel, retSlot, nextPc }`
  - `CONTINUE_AS_NEW { input }`
  - `RETURN { value }`, `THROW { error }`, `CANCEL_DONE { cleanupErrors }`

### 2.3 Combinator Semantics (`JoinPolicy`)

| Combinator | `policy` | On Child `COMPLETED` | On Child `FAILED` | When `active_count === 0` |
| :--- | :--- | :--- | :--- | :--- |
| `ctx.all(ops)` | `ALL` | Store in `_premier_join_results(join_id, slot)`. | First failure stores `error_blob` & cancels siblings. | Error → `THROW(err + suppressed)`; else ordered `T[]` → `VALUE`. |
| `ctx.allSettled(ops)` | `ALL_SETTLED` | Store `{ status: "fulfilled", value }`. | Store `{ status: "rejected", reason }`. No cancel. | Ordered `PromiseSettledResult<T>[]` → `VALUE`. |
| `ctx.race(ops)` | `RACE` | First winner locks `winner_slot` & cancels siblings. | First failure locks `winner_slot` & cancels siblings. | Winner `VALUE` or `THROW` (+ loser cleanup errors suppressed). |
| `ctx.any(ops)` | `ANY` | First success locks `winner_slot` & cancels siblings. | Store error in `_premier_join_results`. | Winner → `VALUE`; else `THROW(AggregateError)`. |
| `ctx.map(items, fn, { concurrency, onError })` | `MAP` | Store at `slot_index`; if `next_index < total_count` and not failing/cancelling, **sliding-window spawn** `next_index++` in same txn! | `'fail-fast'` (default): stop spawning & cancel siblings; `'collect'`: record error & spawn next. | `VALUE(results[])` or `THROW`. |
| `ctx.retry(policy, fn)` | `RETRY` | Resolve supervisor → `VALUE`. | If `attempt + 1 < maxAttempts` & `retryIf(err)`: compute deterministic jitter delay, park in `SUSPENDED_TIMER`, increment `attempt`. Else `THROW(err)`. | On timer fire: spawn fresh child `<parent>/r<site>:a<attempt>` (fresh `fiber_id` → fresh `_premier_steps` namespace!). |

### 2.4 Two-Phase Durable Cancellation Protocol (`CompRecord { t: 4, reason }`)

1. **Top-Down Mark (Single `transactionSync`):**
   - `LEAF_TIMER` / `LEAF_EVENT` → immediately `CANCELLED` (unconsumed rows in `_premier_events` stay untouched!).
   - `SUSPENDED_CHILD_WF` → if `onParentCancel === "abandon"`, `CANCELLED`; else `CANCELLING` + enqueue `CANCEL_CHILD` in `_premier_outbox`.
   - `STACKFUL` in `SUSPENDED_JOIN` → mark `CANCELLING` + `cancel_deadline_ms` (default `5m`), recursively cancel all non-terminal children (parent waits for children before running its own `finally`).
   - `STACKFUL` in `READY` / `SUSPENDED_TIMER` / `SUSPENDED_EVENT` → mark `CANCELLING`, enqueue `{ kind: "CANCEL", reason }`.
   - `STACKFUL` in `SUSPENDED_STEP` → mark `CANCELLING`, fire in-memory `abortControllers.get(fiberId)?.abort(reason)`. If the in-flight step settles while `CANCELLING`, persist step audit/idempotency, then inject `CANCEL` instead of advancing `$pc`.
2. **Bottom-Up Shielded Unwind:**
   - Cancellation uses **`CompRecord { t: 4, reason }`** (`CANCEL`), which **bypasses all `CATCH (0)` entries in `EX_TABLE`** and dispatches **ONLY to `FINALLY (1)`** blocks!
   - Durable cleanup (`ctx.step`, `ctx.sleep`, `durable.fn`) runs shielded inside `finally` (`ctx.signal.aborted === true`) up to `cancel_deadline_ms`. Errors inside `finally` append to `cleanupErrors[]` (cannot override `CANCEL`).
   - On `cancel_deadline_ms` expiry, DO alarm transitions to `FORCE_CANCELLED` (`PremierCancellationTimeoutError`) and notifies the parent `JoinNode` so parents never deadlock.

### 2.5 Multi-Frame Mixed-Version Stack Upgrades (`V1 → V2`)

Each frame row in `_premier_stack_frames` carries its own **`bundle_hash`**:
1. **Lazy Per-Frame Upgrade:** Evaluated only when a frame becomes the active top frame (on wake at `depth = K-1`, or when `K-1` pops and exposes `K-2`).
2. **Return-Contract Subtyping (`types.lock`):** Every `call` suspension point records `returnTypeHash`. Caller `B` is Class A auto-upgradable iff `V1.liveVars <: V2.liveVars` at `B`'s semantic label **AND** (when callee `C` is Class C pinned to `V1`) `V1.returnType(C) <: V2.expectedReturnType(B, label)`. Otherwise `premier check` requires a Class B return-lens or pinning `B`.
3. **Lexical Bundle Affinity:** When pinned `Frame_C` (`V1`) invokes a new `durable.fn D()`, `D` inherits `bundle_hash = V1` (guaranteed to exist in `V1`). When `Frame_C` returns/throws/cancels, DO pops `Frame_C`, upgrades `Frame_B` in-place to `V2`, and resumes `Frame_B` natively in the main DO isolate!

### 2.6 Early-Arrival Events (`_premier_events`) & Hybrid `workerd` Step Barrier

- **Append-Only `_premier_events`:** Incoming verified events (ADR-0013) insert into `_premier_events(execution_id, event_seq AUTOINCREMENT, event_key, idempotency_key UNIQUE, payload_blob, consumed_by_fiber, created_at_ms)`. `WAIT_EVENT` atomically claims the earliest `consumed_by_fiber IS NULL` matching row inside `transactionSync`, eliminating early-arrival drops and race-loser stealing.
- **Hybrid `workerd` `AsyncLocalStorage` Guard:** Verified Dec 2026 `workerd` implements `AsyncLocalStorage` natively in C++ (`jsg::AsyncContextFrame`), **but** `enterWith()`/`disable()` throw `TypeError` and custom non-native Thenables (Knex/Drizzle/Bluebird) can drop ALS context. Premier therefore combines synchronous `inDurableTick` (true ONLY during the synchronous `fn.step(...)` turn) with `stepBarrierALS.run(barrier, fn)` (strictly `.run()`, requiring only `nodejs_als` / `nodejs_compat`). Even if a custom Thenable drops ALS, `inDurableTick === false` + cold `DurableOp` still blocks illegal durable calls inside `ctx.step`.

---

## 3. Consequences

- **Positive:** Complete, mathematically sound structured concurrency (`all`, `allSettled`, `race`, `any`, `map`, `retry`), leak-free `finally` cancellation, 8 MiB-safe sliding-window `ctx.map`, mixed-version call-stack upgrades, and zero lost early-arrival events.
- **Negative / Risks:** Normalized fiber/stack tables add ~2 extra table ops on concurrent fan-out (zero overhead on sequential single-fiber workflows via ADR-0015's compact inline fast-path).
