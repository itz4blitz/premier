# ADR-0005: AST → ANF-Lite → Small CFG IR → Flat `switch ($f.$pc)` Lowering, Liveness & VLQ `pcMap`

> **Implemented for the supported language subset.** The compiler lowers control flow, preserves live slots and restores pending completions through finally blocks. It emits [same-module durable calls](../../tests/e2e/runtime/durable-functions.test.ts) and [short-circuit assignments](../../tests/e2e/compiler/await-positions.test.ts). Optional calls with suspending arguments, suspending tagged templates and updates through an awaited key still receive a diagnostic. [Liveness and unwinding](../../tests/e2e/compiler/finally-liveness-frame.test.ts)

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler Backend Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md)

---

## 1. Context

To achieve **O(1) replay-free durable resumption** directly inside native V8 / `workerd` isolates (with zero custom VM like Trigora's BUSL-1.1 engine and zero top-to-bottom replay like Temporal/Vercel WDK), Premier compiles `premier.durable` and `premier.durable.fn` bodies into flat, serializable state machines while preserving **bit-exact ECMAScript semantics** across all control flow (`try/catch/finally`, `switch` fallthrough, labeled `break`/`continue`, short-circuit ops, strict left-to-right argument evaluation, and Array `for..of`).

---

## 2. Decisions

### 2.1 Six-Pass Lowering Pipeline (`crates/premier_ir` + `crates/premier_lower`)

```text
Oxc AST + Scoping + TypeOracle
  │ Pass 1: Scope Alpha-Renaming & Lexical Normalization
  │         (unique slot per lexical binding; hoist var/fn; lower param defaults into pc=0)
  ▼
  │ Pass 2: ANF-Lite Expression Flattening (Strict ECMAScript LTR Eval Order)
  │         (splits expressions containing `await` into temporaries $t_k + branch blocks)
  ▼
  │ Pass 3: Small CFG IR Construction
  │         (Basic Blocks + Static EX_TABLE + Per-Depth Finally Completion Slots $c_d)
  ▼
  │ Pass 4: Backward Bitset Dataflow Liveness Analysis & Verification
  │         (computes LiveIn/LiveOut/LiveAtSuspend; enforces PREMIER_E301 Wire check)
  ▼
  │ Pass 5: Linear-Block Coalescing, Slot Packing & Dead-Slot Trimming
  │         (merges adjacent non-suspending blocks sharing identical EX_TABLE handler)
  ▼
  │ Pass 6: Flat `while (true) { switch ($f.$pc) }` JS Emit + VLQ Source Map + pcMap
```

### 2.2 Small CFG IR & Static Exception Table (`EX_TABLE`)

- **Dense Frame Slots (`$f.$s[0..N-1]`), Persisted Loop Stack (`$f.$loop`), Deterministic RNG Cursor (`$f.$rng`) & LIFO Saga Log (`$f.$rb`):**
  - Alpha-renamed user bindings (`x$0`, `x$1`, ...) - eliminates all lexical shadowing conflicts across `switch` cases.
  - Expression temporaries (`$t0`, `$t1`, ...).
  - **`$f.$loop` (persisted `number[]`)**: Updated strictly on lowered loop back-edges and multi-step block-level `ctx.retry` (NEVER on step-level `ctx.step("charge", { retry }, fn)` so `stepCtx.idempotencyKey` remains **100% identical** across retries on ambiguous timeouts, eliminating double-charge bugs! Recursive `durable.fn` calls additionally hash `child_frame_id = H(parent_frame_id, call_site_id, parent_$f.$loop)`).
  - **`$f.$rng` (persisted `uint32` on `_premier_fibers.rng_seq`)**: Monotonic per-fiber counter incremented on `ctx.uuid()` / `ctx.random()` so generated IDs are 100% deterministic across crashes occurring before a `ctx.step` commits!
  - **Execution-Scoped LIFO Saga Table (`_premier_compensations`, v4 - ADR-0010 & ADR-0021)**: Populated by `ctx.step("label", { run, compensate })` and `ctx.onRollback(...)` into dedicated `_premier_compensations` (Core Table #13, `WITHOUT ROWID`), atomically promoted to the parent frame/fiber on normal child/branch return so multi-frame `durable.fn` calls and completed `ctx.all`/`ctx.map` branches NEVER drop compensations! Executed durably in strict reverse `seq` LIFO order on unhandled exceptions or `CANCEL` alongside `finally` blocks.
  - **Per-`finally`-depth completion slots (`$c_0 .. $c_{D-1}`)**, where $D$ is maximum lexical `try/finally` nesting depth (**incrementing `finallyDepth` inside `finally` bodies too**, so nested `try/finally` inside a `finally` allocates `$c_{d+1}` and never clobbers `$c_d`!). Each `$c_d` holds `0` (`NORMAL`) or a serializable Completion Record using **semantic `targetLabel` (NEVER raw integer `$pc`!)** so Class A/B upgrades never corrupt pending jumps:
    ```ts
    type CompRecord =
      | 0                                  // NORMAL
      | { t: 1; v: unknown }               // THROW
      | { t: 2; v: unknown }               // RETURN
      | { t: 3; targetLabel: string }      // JUMP (resolved via META.targetLabelToPc on resume!)
      | { t: 4; reason: unknown }          // CANCEL (unconditionally skips ALL CATCH incl. binding-less `catch {}`, runs shielded FINALLY + LIFO `_premier_compensations`, ADR-0014 & ADR-0021!)
      | { t: 5; nextInput: unknown; commitCompensations?: boolean }; // v4: CONTINUE_AS_NEW (unwinds all FINALLY blocks cleanly; aborts if FINALLY throws or if REGISTERED compensations exist without commitCompensations: true!)
    ```
- **Basic Block Terminators:** `Goto(pc)`, `Branch(cond, thenPc, elsePc)`, `YieldEffect(FrameEffect)` (ADR-0014 synchronous `CALL`/`STEP`/`MUTATE`/`SLEEP`/`WAIT_EVENT`/`FORK_JOIN`/`CHILD_WF` protocol - inter-module `durable.fn` calls emit symbolic `{ tag: "CALL", fnId }` resolved via bundle `FN_REGISTRY`, eliminating circular ESM TDZ!), `Return(val)`, `Throw(err)`, and `EndFinally(depth)`.
- **Static `EX_TABLE`:** Sorted half-open PC ranges `[startPc, endPc, handlerKind: 0 /*catch*/ | 1 /*finally*/, handlerPc, slotOrDepth]`, ordered innermost-first:
  - Optional catch binding (`catch { ... }`) uses sentinel **`slotOrDepth = -1` (`NO_SLOT`)** (never overwrites `$f.$s[0]`); destructured `catch ({ a = await ... })` binds raw error to `$err_tmp` and lowers destructuring at `handlerPc`.
  - `FINALLY` entries cover BOTH `try` AND `catch` ranges, with NO self-covering entry on `finally`.
  - `$c_d` is marked live across every suspension inside `finally`, and explicitly reset `$c_d = 0` on normal fallthrough into `finally` AND immediately after exit dispatch (preventing stale-`$c_d` loop leaks!).
  - Switch-scoped `let`/`const` slots initialize to an `UNINITIALIZED` TDZ sentinel (checked on read unless dominated by initialization). Destructuring with computed keys + `...rest` + `await` defaults preserves ECMAScript LTR target-before-default order. Labeled `BlockStatement`s and loops unwind intermediate `finally` depths via `{ t: 3, targetLabel }`.

### 2.3 Exact Lowering Semantics for All Complex JS Constructs

#### A. `try / catch / finally` (Suspension in ALL 3 Regions + Pending Completions)
For `try { T } catch (e) { C } finally { F }` at `finally`-depth `d`:
- `[T_start, T_end)` routes to `catch` (`C_start`) if present, else `finally` (`F_start`, depth `d`).
- `[C_start, C_end)` routes to `finally` (`F_start`, depth `d`).
- `[F_start, F_end)` is covered **only by the enclosing handler** (`d - 1` or outer `catch`), never by `F` itself.
- Normal exit of `T`/`C` sets `$c_d = { t: 3, targetLabel: afterLabel }; Goto(F_start)` (or `$c_d = 0` on direct fallthrough).
- `return expr` inside `T`/`C` evaluates `expr` (which may suspend!) into `$t_ret`, sets `$c_d = { t: 2, v: $t_ret }; Goto(F_start)`.
- Labeled `break`/`continue` targeting `targetLabel` at depth `d_target < d` sets `$c_d = { t: 3, targetLabel }; Goto(F_start)`.
- Abrupt completion inside `F` (flagged by `PREMIER_E231`) **clears `$c_d = 0`** and overrides `$c_d` per ECMAScript spec (propagating to `d - 1`), except it can NEVER override `CompRecord { t: 4, reason }` (`CANCEL`, ADR-0014).
- `EndFinally(d)` pops `$c = $f.$s[SLOT_C_d]`, resets `$f.$s[SLOT_C_d] = 0` immediately (preventing stale-`$c_d` loop leaks!), and dispatches:
  - `JUMP ({ t: 3, targetLabel })`: resolve `targetPc = META.targetLabelToPc[targetLabel]`; if crossing enclosing `finally` `d - 1`, forward `$c` to `$c_{d-1}` and jump to `F_{d-1}`; else jump to `targetPc`.
  - `RETURN ({ t: 2, v })`: if `d > 0`, forward `$c` to `$c_{d-1}` and jump to `F_{d-1}`; else yield `{ tag: "RETURN", value: $c.v }`.
  - `THROW ({ t: 1, v })`: invoke `$rt.dispatchThrow($f, $c.v, END_FINALLY_PC)`.
  - `CANCEL ({ t: 4, reason })`: if `d > 0`, forward `$c` to `$c_{d-1}` and jump to `F_{d-1}`; else yield `{ tag: "CANCEL_DONE", cleanupErrors }` (ADR-0014).

#### B. `switch` (Fallthrough, Mid-Block `default`, `await` in Case Tests & Bodies)
Lowered into **two sequential chains** preserving exact ECMAScript `CaseBlockEvaluation`:
1. Discriminant block evaluates `$t_disc = eval(disc)` → `Goto(Test_0)`.
2. **Test chain** evaluates non-default case tests in source order (may suspend) with `Branch($t_disc === $t_test, Body_i, Test_{i+1})`; last false edge jumps to `DefaultBodyPc` or `AfterSwitchPc`.
3. **Body chain** emits all clause bodies (including `default`) in exact source order with fallthrough `Goto(Body_{k+1})`; trims `$t_disc` and `$t_test` on body entry.

#### C. Short-Circuit, Optional Chaining, Logical & Compound Assignments, Strict LTR Evaluation
- **`a && b`**, **`a || b`**, **`a ?? b`**, **`c ? a : b`**, **`a?.b(await c())`**: Lowered via explicit `Branch` blocks so RHS never evaluates when LHS short-circuits and exact falsy/nullish values are preserved.
- **Logical assignments (`obj[k] ??= await rhs()`)** & **compound assignments (`obj[k()] += await v()`)**: Evaluate receiver `obj`, computed key `k`, and old value strictly **once** before suspending on RHS.
- **Nested calls (`foo(sideEffect(), await a(), await b())`)**: Every sibling expression left of the rightmost `await` is bound to `$t_i` in exact LTR order before suspending. Statically immutable callees (`Math.max`, imports, `ctx.*`) are referenced directly; method receivers (`items.push(await a())`) store `$t_obj` and resolve `.push` post-resume; computed dynamic functions (`getCb()(await a())`) are rejected by `PREMIER_E301` (`Wire` across suspension).

#### D. `for..of` Over Arrays & `using` / `await using`
- **Suspending `for (const x of arr)`** (`type(arr) <: readonly unknown[]`): Emits `$rt.assertStandardArray($t_arr)` (`Array.isArray(a) && a[Symbol.iterator] === Array.prototype[Symbol.iterator]`), checks `$t_idx >= $t_arr.length` dynamically every iteration (matching `%ArrayIteratorPrototype%` even if the loop mutates `arr` or hits sparse holes), increments `$t_idx` before body entry so `continue` jumps cleanly to `LoopHead`, and trims `$t_arr`/`$t_idx` on exit.
- **Non-suspending `for..of`** and **non-suspending synchronous `using`**: Emitted natively inside a single basic block.
- **v0.2 `DurableDisposable` (`using` across suspension):** Desugars `Symbol.for("premier.durableDispose")` handles into LIFO nested `try/catch/finally` blocks with standard ECMAScript `SuppressedError` chaining - zero IR extensions needed.

### 2.4 Backward Bitset CFG Liveness & Dead-Slot Trimming

Construct CFG successor edges including **both** normal edges, `EX_TABLE` exception edges, **and all `EndFinally(d)` outgoing edges** (`afterPc`, every `break`/`continue` target written to `$c_d`, enclosing `F_{d-1}`, and parent exception handler).

Run reverse-postorder bitset fixed-point iteration ($O(|V| \cdot \lceil N / 64 \rceil)$, <1 ms/fn):
$$\mathrm{LiveOut}[B] = \bigcup_{S \in \mathrm{succ}(B)} \mathrm{LiveIn}[S], \qquad \mathrm{LiveIn}[B] = \mathrm{Use}[B] \cup (\mathrm{LiveOut}[B] \setminus \mathrm{Def}[B])$$

At every suspension site $s$ (with `resumePc`, optional `resultSlot`, and handler $H = \mathrm{EX\_TABLE}[\text{resumePc}]$):
$$\mathrm{LiveAtSuspend}(s) = (\mathrm{LiveIn}[\text{resumePc}] \setminus \{\text{resultSlot}\}) \cup \mathrm{LiveIn}[H]$$

1. **Enforce `PREMIER_E301`:** Every slot in `LiveAtSuspend(s)` MUST be `Storable`. Ephemeral `Wire` handles used strictly *before* $s$ are absent from `LiveAtSuspend(s)` and therefore **legally permitted**.
2. **Immediate Dead-Slot Trimming:** Emit `$s[v] = undefined` before `$rt.invoke(...)` for every slot dying at $s$, and store `META.liveSlots[resumePc] = [...LiveAtSuspend(s)]`. The checkpoint serializer persists *only* indices in `liveSlots[pc]`.

### 2.5 Semantic Metadata Bridge, VLQ Source Maps & Post-Hibernation Symbolic Stack Traces

- **Semantic Upgrade Bridge (`META`):** Connects ADR-0005's dense runtime slots cleanly to ADR-0008's `types.lock` Class A/B evolution without persisting fragile coalesced slot indices or raw integer PCs across versions:
  - `labelToPc: Record<string, number>` & `pcToLabel: Record<number, string>`
  - `targetLabelToPc: Record<string, number>` (resolves `CompRecord { t: 3, targetLabel }`)
  - `liveSlotNames[resumePc]: Record<varName, slotIndex>` (checkpoint persistence encodes live variables by canonical name/schema ID via `liveSlotNames`, never raw coalesced integer indices!).
- Preserve originating TS `Span`s on every lowered node so `oxc_codegen` + `oxc_sourcemap` emits valid ECMA-426 Base64-VLQ `.js.map` files chained through Rolldown.
- Embed a compact Base64-VLQ **`META.pcMap`** (~2-4 bytes per PC mapping `pc → (Δline, Δcol, siteKind)`, archived separately in `bundles/${bundleHash}.pcmap.json` behind operator RBAC per ADR-0013). `formatDurableStack()` walks `_premier_stack_frames` top-down to render exact original TypeScript `(file:line:col)` frames after hibernation.

---

## 3. Consequences

- **Positive:** True O(1) resumption with zero event-log replay, minimal checkpoint payloads (dead slots trimmed automatically), exact ES2025 semantics verified by 10,000-program differential fuzzing (ADR-0012), and readable TypeScript stack traces after multi-day hibernations.
- **Negative / Risks:** Compiler lowering of `try/catch/finally` + `switch` + liveness is subtle and high-stakes - mitigated by requiring 100% pass on the 10,000-program differential fuzzer on every merge (ADR-0012).
