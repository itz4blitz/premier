# Premier v3 Compiler Lowering Worked Examples

> **Status: design document, partly implemented.** The compiler lowers to a `switch ($f.$pc)` state machine of this general shape. The listings here are hand-written design examples and are not compared with compiler output; real output is in `apps/docs/src/data/playground.json`. `premier.upgrade` lenses are not implemented. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.

> **Document:** `docs/specs/CFG_LOWERING_WORKED_EXAMPLES.md`  
> **Status:** Normative Reference / Verification Suite  
> **Covers:** ADR-0005 (CFG State-Machine Lowering), ADR-0008 (Class A/B `premier.upgrade` Lenses), ADR-0014 (Direct-Style Multi-Frame Call Stack & Structured Concurrency), ADR-0018 (Rust `CfgIr`), ADR-0021 (LIFO Saga Rollback)  
> **Audience:** Compiler engineers, runtime engineers, and conformance test authors.

---

## 0. Locked Runtime & Compiler Contract

All five torture cases in this specification conform strictly to the Premier v3 frame layout, dispatch protocol, exception table semantics, and atomic SQLite persistence contract.

### 0.1 Frame Layout (`$f`) & SQLite Mapping

Each active durable invocation owns one row in `_premier_stack_frames` (direct-style call stack per ADR-0014; zero replay of parent or sibling frames):

| Field | Type | SQLite Column | Invariant |
| --- | --- | --- | --- |
| `$f.$pc` | `number` | `pc` | Integer program counter indexed by `META.labelToPc`. Always set to `resumePc` **before** returning a `SuspendDescriptor`. |
| `$f.$s` | `unknown[]` | `locals_blob` | Flat local variable slots. Every slot **not** in `META.liveSlotsByPc[resumePc]` MUST be nulled (`= undefined`) immediately before returning a `SuspendDescriptor`. |
| `$f.$loop` | `unknown[]` | `loop_blob` | Active loop / concurrency cursors (e.g., `for-of` snapshotted `{ arr, i }`, `for-in` key snapshots, `ctx.map` bounded sliding windows). |
| `$f.$comp` | `CompRecord` | `comp_blob` | Pending abrupt completion record (see §0.2). Persisted across suspensions inside `finally` blocks and Saga drains. |
| `$f.$rng` | `number` (uint32) | `rng_seq` | Monotonic uint32 sequence counter for deterministic `ctx.uuid()` / `ctx.random()`. Advances **before** step commit and is isolated per `(workflowId, frameId)`. |
| `$f.$rb` | `RollbackEntry[]` | `rollback_log_blob` | LIFO Saga compensation stack (`Array<{ label, fnRef, arg, idempotencyKey }>`). Pushed atomically in the step-commit `transactionSync`; peeked on yield and popped only after compensation commits. |

### 0.2 Completion Records (`CompRecord`) & Exception Table (`EX_TABLE`)

```ts
type CompRecord =
  | { t: 0 }                            // Normal completion
  | { t: 1; e: unknown }                // Throw(e)  (canonical ADR-0005 numbering)
  | { t: 2; v: unknown }                // Return(v) (canonical ADR-0005 numbering)
  | { t: 3; targetPc: number }          // Break / Continue (persisted on disk as semantic `targetLabel` resolved via `META.targetLabelToPc` per ADR-0005!)
  | { t: 4; reason: unknown };          // Nursery CANCEL (skips all catch blocks)

interface ExEntry {
  startPc: number;                      // Inclusive start PC of protected region
  endPc: number;                        // Exclusive end PC (matches iff startPc <= pc < endPc)
  catchPc: number | null;               // Catch entry PC, or null if no catch
  finallyPc: number | null;             // Finally entry PC, or null if no finally
  skipsCatchOnCancel: true;             // Mandatory invariant: t === 4 NEVER enters catchPc
}
```

**`EX_TABLE` Lowering & Sorting Rules:**
1. A `try { T } catch (e) { C } finally { F }` statement emits **two disjoint entries**:
   - `T` region: `{ startPc: T_start, endPc: T_end, catchPc: C_start, finallyPc: F_start, skipsCatchOnCancel: true }`
   - `C` region: `{ startPc: C_start, endPc: C_end, catchPc: null, finallyPc: F_start, skipsCatchOnCancel: true }`
   - Note: `T_end` is exclusive and MUST cover every **resume PC** inside `T` (so a throw or cancel delivered upon wake at a resume PC hits `T`'s entry).
2. `EX_TABLE` is sorted **innermost-first** (ascending by `endPc - startPc`, tie-broken by ascending `startPc`). The first matching entry for `$f.$pc` is guaranteed to be the innermost enclosing handler.

### 0.3 Shared Runtime Dispatch Helpers

Every compiled workflow executes synchronously inside a single-pass `while (true) { switch ($f.$pc) { ... } }` loop (zero Promise microtasks between sync blocks) and uses these two canonical helpers:

```js
/**
 * Routes Throw (t: 1) or Nursery CANCEL (t: 4) from current $f.$pc via EX_TABLE.
 * Returns null if control transferred inside this frame ($f.$pc updated),
 * or a terminal frame result if unwinding out of this frame.
 */
function __premierDispatch($f, exTable, comp, rbDrainPc) {
  $f.$comp = comp;
  const pc = $f.$pc;
  for (let i = 0; i < exTable.length; i++) {
    const e = exTable[i];
    if (pc >= e.startPc && pc < e.endPc) {
      if (comp.t === 1 && e.catchPc !== null) {
        $f.$pc = e.catchPc;
        return null;
      }
      // On CANCEL (t === 4), e.skipsCatchOnCancel === true skips catchPc unconditionally.
      if (e.finallyPc !== null) {
        $f.$pc = e.finallyPc;
        return null;
      }
    }
  }
  // No enclosing handler remains in this frame: drain LIFO Saga stack if non-empty.
  if (rbDrainPc !== null && $f.$rb.length > 0) {
    $f.$pc = rbDrainPc;
    return null;
  }
  return comp.t === 4
    ? { __premierCancelled: true, reason: comp.reason }
    : { __premierThrow: true, error: comp.e };
}

/**
 * Epilogue at the end of a `finally` block (executed at current $f.$pc, which is
 * outside the inner try/catch entries and inside any outer enclosing try entries).
 */
function __premierCompleteFinally($f, exTable, fallthroughPc, rbDrainPc) {
  const comp = $f.$comp;
  if (comp.t === 0) {
    $f.$pc = fallthroughPc;
    return null;
  }
  if (comp.t === 1 || comp.t === 4) {
    return __premierDispatch($f, exTable, comp, rbDrainPc);
  }
  const pc = $f.$pc;
  if (comp.t === 2) {
    for (let i = 0; i < exTable.length; i++) {
      const e = exTable[i];
      if (pc >= e.startPc && pc < e.endPc && e.finallyPc !== null) {
        $f.$pc = e.finallyPc;
        return null;
      }
    }
    return { __premierReturn: true, value: comp.v };
  }
  // comp.t === 3 (break / continue to comp.targetPc)
  for (let i = 0; i < exTable.length; i++) {
    const e = exTable[i];
    if (
      pc >= e.startPc &&
      pc < e.endPc &&
      e.finallyPc !== null &&
      (comp.targetPc < e.startPc || comp.targetPc >= e.endPc)
    ) {
      $f.$pc = e.finallyPc;
      return null;
    }
  }
  const target = comp.targetPc;
  $f.$comp = { t: 0 };
  $f.$pc = target;
  return null;
}
```

### 0.4 Atomic Commit & Resume Contract

When a compiled state machine returns `{ __premierSuspend: true, kind, label, payload }`:
1. The runtime executes **one atomic SQLite `transactionSync`** writing `{ pc: $f.$pc, locals_blob: $f.$s, loop_blob: $f.$loop, comp_blob: $f.$comp, rng_seq: $f.$rng, rollback_log_blob: $f.$rb, suspended_label: label, frame_hash: META.frameHashByLabel[label] }` alongside the durable intent record (step / timer / waitEvent / race / mapWindow / child call / compensation).
2. On resume, the runtime invokes `fn($f, $in, $ctx)` with `$in` as one of:
   - `{ kind: "init" }` (first invocation at `$f.$pc = 0`)
   - `{ kind: "ok", value }` (step/event/child resolved)
   - `{ kind: "throw", error }` (step/child threw)
   - `{ kind: "cancel", reason }` (nursery cancelled this fiber)
3. Calling another `durable` helper yields `{ __premierSuspend: true, kind: "call", label, payload: { fnRef, args } }`, which pushes a new child row onto `_premier_stack_frames` with `parent_frame_id = current.id` (ADR-0014). Parent never replays when the child returns.

---

## Torture Case 1: `try / catch / finally` with Suspensions in ALL THREE Blocks + `return` in `try`

Proves:
- Durable suspension inside `try`, `catch`, and `finally`.
- `return` inside `try` (and `catch`) parks `{ t: 2, v }` in `$f.$comp`, runs `finally` across a crash/resume boundary, and returns the preserved value upon `finally` completion.
- Backward liveness preserves `receiptId` across `"charge-card"` **strictly because of exceptional/cancel CFG edges** into `finally`, while aggressively nulling dead inputs (`orderId`, `amountCents`), dead `Error` objects (`err`), and all slots before `"write-audit"`.

### 1(a) Original TypeScript Input

```ts
export const processOrder = durable(
  async (ctx: DurableContext, orderId: string, amountCents: number) => {
    const auditTag = `ord:${orderId}`;
    let receiptId: string | null = null;

    try {
      const charge = await ctx.step("charge-card", () =>
        chargeCard(orderId, amountCents)
      );
      receiptId = charge.receiptId;
      return { status: "paid" as const, receiptId };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.sleep("retry-cooldown", "5s");
      return { status: "failed" as const, reason };
    } finally {
      await ctx.step("write-audit", () => writeAuditLog(auditTag, receiptId));
    }
  }
);
```

### 1(b) ANF-Lite, CFG Basic Blocks & Backward Liveness Table

**Slot Allocation:**

| Slot | Symbol | Scope / Origin |
| --- | --- | --- |
| `$s[0]` | `orderId` | Parameter 0 |
| `$s[1]` | `amountCents` | Parameter 1 |
| `$s[2]` | `auditTag` | Local `const` |
| `$s[3]` | `receiptId` | Local `let` |
| `$s[4]` | `charge` | Temp result of `"charge-card"` |
| `$s[5]` | `err` | `catch` binding |
| `$s[6]` | `reason` | Local `const` inside `catch` |

**CFG Basic Blocks (ANF-Lite):**
- **BB0 (`pc = 0`, entry / `try` start):** `$s[2] = "ord:" + $s[0]`; `$s[3] = null`; `$t0 = [$s[0], $s[1]]`; `SUSPEND step("charge-card", $t0) -> resume pc = 1`.
  - Normal edge: `0 -> 1` | Throw edge: `0 -> 2` | Cancel edge: `0 -> 4`
- **BB1 (`pc = 1`, `"charge-card"` resume):** `$s[4] = $res`; `$s[3] = $s[4].receiptId`; `$comp = { t: 2, v: { status: "paid", receiptId: $s[3] } }`; `GOTO pc = 4`.
  - Normal edge: `1 -> 4` | Throw edge (on step failure): `1 -> 2` | Cancel edge: `1 -> 4`
- **BB2 (`pc = 2`, `catch` entry):** `$s[5] = $comp.e`; `$comp = { t: 0 }`; `$s[6] = ($s[5] instanceof Error ? $s[5].message : String($s[5]))`; `SUSPEND sleep("retry-cooldown", 5000) -> resume pc = 3`.
  - Normal edge: `2 -> 3` | Throw/Cancel edge: `2 -> 4`
- **BB3 (`pc = 3`, `"retry-cooldown"` resume):** `$comp = { t: 2, v: { status: "failed", reason: $s[6] } }`; `GOTO pc = 4`.
  - Normal edge: `3 -> 4` | Throw/Cancel edge: `3 -> 4`
- **BB4 (`pc = 4`, `finally` entry):** `$t1 = [$s[2], $s[3]]`; `SUSPEND step("write-audit", $t1) -> resume pc = 5`.
  - Normal edge: `4 -> 5` | Throw/Cancel edge: `4 -> EXIT`
- **BB5 (`pc = 5`, `"write-audit"` resume & `finally` epilogue):** `COMPLETE_FINALLY(fallthrough = 6)`.
  - Normal edge (`t: 0`): `5 -> 6` | Abrupt (`t: 2 | 2 | 4`): `5 -> EXIT`
- **BB6 (`pc = 6`, normal exit):** `RETURN undefined`.

**Backward Liveness Table (at every Suspension Point):**

| Suspend Site | Label | Resume PC | Live-In Slots at Resume PC | Dead Slots Nulled Before Yield | Justification |
| --- | --- | --- | --- | --- | --- |
| `pc = 0` | `"charge-card"` | `1` | `[2, 3]` (`auditTag`, `receiptId`) | `$s[0]`, `$s[1]` | `orderId`/`amountCents` are consumed into step payload. `receiptId` (`$s[3]`) is overwritten on `1 -> 4` normal path, but **MUST remain live** for `1 -> 2 -> 4` (throw) and `1 -> 4` (cancel) edges into `finally`. |
| `pc = 2` | `"retry-cooldown"` | `3` | `[2, 3, 6]` (`auditTag`, `receiptId`, `reason`) | `$s[5]` (`err`) | `err` (`$s[5]`) is dead immediately after extracting `reason`; nulling prevents serializing an `Error` + stack trace into SQLite. |
| `pc = 4` | `"write-audit"` | `5` | `[]` (empty) | `$s[2]`, `$s[3]`, `$s[6]` | Return payload is already parked in `$f.$comp.v`; `"write-audit"` arguments are already captured in the step payload. Zero local slots needed on wake. |

### 1(c) Exact Emitted JavaScript State Machine (`switch ($f.$pc)` + `EX_TABLE` + `META`)

```js
const EX_TABLE = [
  { startPc: 0, endPc: 2, catchPc: 2, finallyPc: 4, skipsCatchOnCancel: true },
  { startPc: 2, endPc: 4, catchPc: null, finallyPc: 4, skipsCatchOnCancel: true },
];

export const META = {
  labelToPc: {
    "entry": 0,
    "charge-card": 1,
    "catch#1": 2,
    "retry-cooldown": 3,
    "finally#1": 4,
    "write-audit": 5,
    "exit": 6,
  },
  labelKind: {
    "entry": "auto",
    "charge-card": "explicit",
    "catch#1": "auto",
    "retry-cooldown": "explicit",
    "finally#1": "auto",
    "write-audit": "explicit",
    "exit": "auto",
  },
  liveSlotsByPc: {
    0: [0, 1],
    1: [2, 3],
    2: [2, 3],
    3: [2, 3, 6],
    4: [2, 3],
    5: [],
    6: [],
  },
  frameHashByLabel: {
    "charge-card": "fh_1a90c2e1",
    "retry-cooldown": "fh_4d7b10f8",
    "write-audit": "fh_9c02e4b3",
  },
  exTable: EX_TABLE,
};

export function processOrder$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $in.error }, null);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 4, reason: $in.reason }, null);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          $f.$s[2] = `ord:${$f.$s[0]}`;
          $f.$s[3] = null;
          const $a0 = $f.$s[0];
          const $a1 = $f.$s[1];
          // Dead-slot nulling for liveSlotsByPc[1] = [2, 3]
          $f.$s[0] = undefined;
          $f.$s[1] = undefined;
          $f.$pc = 1;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "charge-card",
            payload: { fnRef: "chargeCard", args: [$a0, $a1] },
          };
        }

        case 1: {
          $f.$s[4] = $res;
          $f.$s[3] = $f.$s[4].receiptId;
          $f.$s[4] = undefined;
          $f.$comp = { t: 2, v: { status: "paid", receiptId: $f.$s[3] } };
          $f.$pc = 4;
          continue;
        }

        case 2: {
          $f.$s[5] = $f.$comp.e;
          $f.$comp = { t: 0 };
          $f.$s[6] = $f.$s[5] instanceof Error ? $f.$s[5].message : String($f.$s[5]);
          // Dead-slot nulling for liveSlotsByPc[3] = [2, 3, 6]
          $f.$s[5] = undefined;
          $f.$pc = 3;
          return {
            __premierSuspend: true,
            kind: "sleep",
            label: "retry-cooldown",
            payload: { durationMs: 5000 },
          };
        }

        case 3: {
          $f.$comp = { t: 2, v: { status: "failed", reason: $f.$s[6] } };
          $f.$s[6] = undefined;
          $f.$pc = 4;
          continue;
        }

        case 4: {
          const $a0 = $f.$s[2];
          const $a1 = $f.$s[3];
          // Dead-slot nulling for liveSlotsByPc[5] = []
          $f.$s[2] = undefined;
          $f.$s[3] = undefined;
          $f.$s[6] = undefined;
          $f.$pc = 5;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "write-audit",
            payload: { fnRef: "writeAuditLog", args: [$a0, $a1] },
          };
        }

        case 5: {
          const $out = __premierCompleteFinally($f, EX_TABLE, 6, null);
          if ($out) return $out;
          continue;
        }

        case 6: {
          return { __premierReturn: true, value: undefined };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $e }, null);
      if ($out) return $out;
    }
  }
}
```

### 1(d) Step-by-Step Crash & Resume Trace

We trace **both** the happy path (with crash mid-`finally`) and the error path (with crash mid-`catch` sleep), proving zero replay and exact JS `CompRecord` preservation.

**Scenario A - `chargeCard("O-7", 4900)` succeeds, worker crashes mid-`"write-audit"` inside `finally`:**

| Step | Event / Action | `$f.$pc` | `$f.$s` (serialized) | `$f.$comp` | SQLite & Semantic Proof |
| --- | --- | --- | --- | --- | --- |
| 1 | Init `("O-7", 4900)` → runs `case 0` | `0 -> 1` | `[_, _, "ord:O-7", null]` | `{ t: 0 }` | `transactionSync` persists `$pc=1`, dead slots `0,1` nulled, step intent `"charge-card"`. |
| 2 | `"charge-card"` resolves `{ receiptId: "R-99" }` → `case 1 -> case 4` (tight sync loop, zero microtasks) | `1 -> 4 -> 5` | `[]` | `{ t: 2, v: { status: "paid", receiptId: "R-99" } }` | `case 1` updates `receiptId`, parks `{ t: 2, v }` in `$f.$comp`, jumps to `case 4`, nulls all slots, persists `$pc=5` + step intent `"write-audit"("ord:O-7", "R-99")`. |
| 3 | **PROCESS CRASH (`SIGKILL`)** while `writeAuditLog` is running | - | *(in SQLite)* `[]` | *(in SQLite)* `{ t: 2, v: { status: "paid", receiptId: "R-99" } }` | `"charge-card"` is **never replayed** (`$pc=5`). |
| 4 | Worker restarts, retries `"write-audit"` → resolves `undefined` → resumes at `case 5` | `5` | `[]` | `{ t: 2, v: { status: "paid", receiptId: "R-99" } }` | `__premierCompleteFinally` finds no outer `finally`, returns `{ __premierReturn: true, value: { status: "paid", receiptId: "R-99" } }`. Exact JS equivalence! |

**Scenario B - `chargeCard("O-8", 4900)` throws `Error("card_declined")`, worker crashes during `5s` `catch` sleep:**

| Step | Event / Action | `$f.$pc` | `$f.$s` (serialized) | `$f.$comp` | SQLite & Semantic Proof |
| --- | --- | --- | --- | --- | --- |
| 1 | Init `("O-8", 4900)` → `case 0` suspends | `0 -> 1` | `[_, _, "ord:O-8", null]` | `{ t: 0 }` | `$s[3]` (`null`) preserved via exception edge liveness. |
| 2 | `"charge-card"` throws `Error("card_declined")` → prologue matches `EX_TABLE[0]` (`0 <= 1 < 2`, `catchPc=2`) → runs `case 2` | `1 -> 2 -> 3` | `[_, _, "ord:O-8", null, _, _, "card_declined"]` | `{ t: 0 }` | `$s[5]` (`Error`) nulled before sleep. `transactionSync` persists `$pc=3` + `sleep(5000)`. |
| 3 | **PROCESS CRASH** during `5s` sleep | - | *(in SQLite)* `[_, _, "ord:O-8", null, _, _, "card_declined"]` | `{ t: 0 }` | Timer row in SQLite survives crash; neither `try` nor `catch` entry replays. |
| 4 | Timer fires → resumes `case 3 -> case 4` | `3 -> 4 -> 5` | `[]` | `{ t: 2, v: { status: "failed", reason: "card_declined" } }` | `writeAuditLog("ord:O-8", null)` runs with `receiptId === null`! |
| 5 | `"write-audit"` resolves → `case 5` | `5` | `[]` | `{ t: 2, v: { status: "failed", reason: "card_declined" } }` | Returns `{ status: "failed", reason: "card_declined" }`. |

---

## Torture Case 2: `ctx.race` Structured Nursery + `CANCEL` Bypassing Binding-less `catch {}` + LIFO Saga `compensate` Drain

Proves:
- Direct-style child frame push onto `_premier_stack_frames` via `ctx.race` nursery (ADR-0014 & ADR-0018).
- Atomic registration of Saga compensations into `$f.$rb` (`rollback_log_blob`) upon step commit.
- Winning sibling cancels losing sibling via `{ kind: "cancel", reason }`, which **skips binding-less `catch {}`** (`skipsCatchOnCancel: true`), executes `finally` durably, and drains `$f.$rb` in **strict LIFO order** (`releaseSeat` then `cancelFlight`) with crash-safe peek-before-yield + pop-on-commit before the parent `ctx.race` resolves.

### 2(a) Original TypeScript Input

```ts
export const bookFlightWithSeat = durable(
  async (ctx: DurableContext, tripId: string) => {
    try {
      const flight = await ctx.step("book-flight", {
        run: () => bookFlight(tripId),
        compensate: (f) => cancelFlight(f.pnr),
      });
      const seat = await ctx.step("reserve-seat", {
        run: () => reserveSeat(flight.pnr),
        compensate: (s) => releaseSeat(s.seatId),
      });
      await ctx.waitEvent("carrier-confirm", { key: flight.pnr });
      return { kind: "flight" as const, pnr: flight.pnr, seatId: seat.seatId };
    } catch {
      // Binding-less catch: MUST catch normal errors, MUST be SKIPPED on CANCEL!
      await ctx.step("log-swallowed-err", () => recordSwallowedError(tripId));
      return { kind: "fallback" as const };
    } finally {
      await ctx.step("release-lock", () => releaseTripLock(tripId));
    }
  }
);

export const bookFastestTravel = durable(
  async (ctx: DurableContext, tripId: string) => {
    return await ctx.race("travel-race", [
      () => bookFlightWithSeat(ctx, tripId),
      () => instantTrainBooking(ctx, tripId),
    ]);
  }
);
```

### 2(b) ANF-Lite, CFG Basic Blocks & Backward Liveness Table (`bookFlightWithSeat`)

**Slot Allocation (`bookFlightWithSeat`):**

| Slot | Symbol | Scope / Origin |
| --- | --- | --- |
| `$s[0]` | `tripId` | Parameter 0 |
| `$s[1]` | `flight` | Result of `"book-flight"` |
| `$s[2]` | `seat` | Result of `"reserve-seat"` |

**CFG Basic Blocks (`bookFlightWithSeat`):**
- **BB0 (`pc = 0`, entry / `try`):** `SUSPEND step("book-flight", args=[$s[0]], compensateRef="cancelFlight") -> pc = 1`.
- **BB1 (`pc = 1`, `"book-flight"` resume):** *(runtime atomically appended `cancelFlight` to `$f.$rb` on commit)*; `$s[1] = $res`; `SUSPEND step("reserve-seat", args=[$s[1].pnr], compensateRef="releaseSeat") -> pc = 2`.
- **BB2 (`pc = 2`, `"reserve-seat"` resume):** *(runtime atomically appended `releaseSeat` to `$f.$rb` on commit)*; `$s[2] = $res`; `SUSPEND waitEvent("carrier-confirm", key=$s[1].pnr) -> pc = 3`.
- **BB3 (`pc = 3`, `"carrier-confirm"` resume):** `$comp = { t: 2, v: { kind: "flight", pnr: $s[1].pnr, seatId: $s[2].seatId } }`; `GOTO pc = 6`.
- **BB4 (`pc = 4`, binding-less `catch {}`):** `$comp = { t: 0 }`; `SUSPEND step("log-swallowed-err", args=[$s[0]]) -> pc = 5`. *(Unreachable on `t === 4`!)*
- **BB5 (`pc = 5`, `"log-swallowed-err"` resume):** `$comp = { t: 2, v: { kind: "fallback" } }`; `GOTO pc = 6`.
- **BB6 (`pc = 6`, `finally`):** `SUSPEND step("release-lock", args=[$s[0]]) -> pc = 7`.
- **BB7 (`pc = 7`, `"release-lock"` resume & `finally` epilogue):** `COMPLETE_FINALLY(fallthrough = 10, rbDrainPc = 8)`.
- **BB8 (`pc = 8`, `$rb-drain` loop head):** If `$f.$rb.length === 0`, exit with `$f.$comp` (`__premierCancelled` or `__premierThrow`); else peek `$f.$rb[$f.$rb.length - 1]` and `SUSPEND compensate -> pc = 9`.
- **BB9 (`pc = 9`, `$rb-drain` resume):** `$f.$rb.pop()`; `GOTO pc = 8`.
- **BB10 (`pc = 10`, normal exit):** `RETURN undefined`.

**Backward Liveness Table (`bookFlightWithSeat`):**

| Suspend Site | Label | Resume PC | Live-In Slots at Resume PC | Dead Slots Nulled Before Yield | Justification |
| --- | --- | --- | --- | --- | --- |
| `pc = 0` | `"book-flight"` | `1` | `[0]` (`tripId`) | *(none)* | `tripId` live for `catch` (`pc = 4`) and `finally` (`pc = 6`). |
| `pc = 1` | `"reserve-seat"` | `2` | `[0, 1]` (`tripId`, `flight`) | *(none)* | `flight.pnr` needed at `pc = 2` and `pc = 3`. |
| `pc = 2` | `"carrier-confirm"` | `3` | `[0, 1, 2]` | *(none)* | `flight` and `seat` needed for return at `pc = 3`; `tripId` needed at `pc = 4, 6`. |
| `pc = 4` | `"log-swallowed-err"` | `5` | `[0]` (`tripId`) | `$s[1]`, `$s[2]` | `flight` & `seat` unreachable from `catch` or `finally`. |
| `pc = 6` | `"release-lock"` | `7` | `[]` | `$s[0]`, `$s[1]`, `$s[2]` | Compensation args live safely inside `$f.$rb`; no local slots survive `finally`. |
| `pc = 8` | `<entry.label>:comp` | `9` | `[]` | *(all already `undefined`)* | Drain loop reads exclusively from `$f.$rb` and `$f.$comp`. |

### 2(c) Exact Emitted JavaScript State Machine (`switch ($f.$pc)` + `EX_TABLE` + `META`)

```js
// --- Parent Workflow: bookFastestTravel ---
export const PARENT_META = {
  labelToPc: { "entry": 0, "travel-race": 1 },
  labelKind: { "entry": "auto", "travel-race": "explicit" },
  liveSlotsByPc: { 0: [0], 1: [] },
  frameHashByLabel: { "travel-race": "fh_7e31a904" },
  exTable: [],
};

export function bookFastestTravel$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") $res = $in.value;
  else if ($in.kind === "throw") return { __premierThrow: true, error: $in.error };
  else if ($in.kind === "cancel") return { __premierCancelled: true, reason: $in.reason };

  while (true) {
    switch ($f.$pc) {
      case 0: {
        const $tripId = $f.$s[0];
        $f.$s[0] = undefined; // Dead-slot nulling for liveSlotsByPc[1] = []
        $f.$pc = 1;
        return {
          __premierSuspend: true,
          kind: "race",
          label: "travel-race",
          payload: {
            branches: [
              { name: "flight", fnRef: "bookFlightWithSeat", args: [$tripId] },
              { name: "train", fnRef: "instantTrainBooking", args: [$tripId] },
            ],
          },
        };
      }
      case 1: {
        return { __premierReturn: true, value: $res };
      }
    }
  }
}

// --- Child Fiber A: bookFlightWithSeat ---
const EX_TABLE = [
  { startPc: 0, endPc: 4, catchPc: 4, finallyPc: 6, skipsCatchOnCancel: true },
  { startPc: 4, endPc: 6, catchPc: null, finallyPc: 6, skipsCatchOnCancel: true },
];
const RB_DRAIN_PC = 8;

export const META = {
  labelToPc: {
    "entry": 0,
    "book-flight": 1,
    "reserve-seat": 2,
    "carrier-confirm": 3,
    "catch#1": 4,
    "log-swallowed-err": 5,
    "finally#1": 6,
    "release-lock": 7,
    "$rb-drain": 8,
    "$rb-drain:resume": 9,
    "exit": 10,
  },
  labelKind: {
    "entry": "auto",
    "book-flight": "explicit",
    "reserve-seat": "explicit",
    "carrier-confirm": "explicit",
    "catch#1": "auto",
    "log-swallowed-err": "explicit",
    "finally#1": "auto",
    "release-lock": "explicit",
    "$rb-drain": "auto",
    "$rb-drain:resume": "auto",
    "exit": "auto",
  },
  liveSlotsByPc: {
    0: [0],
    1: [0],
    2: [0, 1],
    3: [0, 1, 2],
    4: [0],
    5: [0],
    6: [0],
    7: [],
    8: [],
    9: [],
    10: [],
  },
  frameHashByLabel: {
    "book-flight": "fh_2c88d1a0",
    "reserve-seat": "fh_6f14b29e",
    "carrier-confirm": "fh_a09c51d4",
    "log-swallowed-err": "fh_3b77e012",
    "release-lock": "fh_8d44f9c1",
  },
  exTable: EX_TABLE,
};

export function bookFlightWithSeat$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($f.$pc === 9) {
    // Compensation drain is non-cancellable; terminal failure escalates to DLQ.
    if ($in.kind === "throw") {
      return {
        __premierCompensationFailed: true,
        entry: $f.$rb[$f.$rb.length - 1],
        error: $in.error,
        cause: $f.$comp,
      };
    }
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $in.error }, RB_DRAIN_PC);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 4, reason: $in.reason }, RB_DRAIN_PC);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          const $a0 = $f.$s[0];
          $f.$pc = 1;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "book-flight",
            payload: { fnRef: "bookFlight", args: [$a0], compensateRef: "cancelFlight" },
          };
        }

        case 1: {
          $f.$s[1] = $res;
          const $pnr = $f.$s[1].pnr;
          $f.$pc = 2;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "reserve-seat",
            payload: { fnRef: "reserveSeat", args: [$pnr], compensateRef: "releaseSeat" },
          };
        }

        case 2: {
          $f.$s[2] = $res;
          const $pnr = $f.$s[1].pnr;
          $f.$pc = 3;
          return {
            __premierSuspend: true,
            kind: "waitEvent",
            label: "carrier-confirm",
            payload: { key: $pnr },
          };
        }

        case 3: {
          $f.$comp = {
            t: 2,
            v: { kind: "flight", pnr: $f.$s[1].pnr, seatId: $f.$s[2].seatId },
          };
          $f.$s[1] = undefined;
          $f.$s[2] = undefined;
          $f.$pc = 6;
          continue;
        }

        case 4: {
          // Binding-less catch {}: ONLY reachable via CompRecord { t: 1 }!
          $f.$comp = { t: 0 };
          const $a0 = $f.$s[0];
          // Dead-slot nulling for liveSlotsByPc[5] = [0]
          $f.$s[1] = undefined;
          $f.$s[2] = undefined;
          $f.$pc = 5;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "log-swallowed-err",
            payload: { fnRef: "recordSwallowedError", args: [$a0] },
          };
        }

        case 5: {
          $f.$comp = { t: 2, v: { kind: "fallback" } };
          $f.$pc = 6;
          continue;
        }

        case 6: {
          const $a0 = $f.$s[0];
          // Dead-slot nulling for liveSlotsByPc[7] = []
          $f.$s[0] = undefined;
          $f.$s[1] = undefined;
          $f.$s[2] = undefined;
          $f.$pc = 7;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "release-lock",
            payload: { fnRef: "releaseTripLock", args: [$a0] },
          };
        }

        case 7: {
          const $out = __premierCompleteFinally($f, EX_TABLE, 10, RB_DRAIN_PC);
          if ($out) return $out;
          continue;
        }

        case 8: {
          if ($f.$rb.length === 0) {
            return $f.$comp.t === 4
              ? { __premierCancelled: true, reason: $f.$comp.reason }
              : { __premierThrow: true, error: $f.$comp.e };
          }
          // Peek (do NOT pop until durable compensation commits at case 9!)
          const $entry = $f.$rb[$f.$rb.length - 1];
          $f.$pc = 9;
          return {
            __premierSuspend: true,
            kind: "compensate",
            label: `${$entry.label}:comp`,
            payload: {
              fnRef: $entry.fnRef,
              arg: $entry.arg,
              idempotencyKey: $entry.idempotencyKey,
            },
          };
        }

        case 9: {
          $f.$rb.pop();
          $f.$pc = 8;
          continue;
        }

        case 10: {
          return { __premierReturn: true, value: undefined };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $e }, RB_DRAIN_PC);
      if ($out) return $out;
    }
  }
}
```

### 2(d) Step-by-Step Crash & Resume Trace

Parent `bookFastestTravel("TRIP-5")` spawns two child frames (`F_flight`, `F_train`) in `_premier_stack_frames`.

| Step | Frame | Event / Action | `$f.$pc` | `$f.$comp` | `$f.$rb` (`rollback_log_blob`) | Proof of Semantics |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `Parent` | Runs `case 0` → yields `kind: "race"` | `0 -> 1` | `{ t: 0 }` | `[]` | Single `transactionSync` persists `Parent` at `$pc=1` and inserts child frames `F_flight` and `F_train`. |
| 2 | `F_flight` | Runs `case 0` → `"book-flight"` commits `{ pnr: "PNR-7X" }` | `0 -> 1` | `{ t: 0 }` | `[{ label: "book-flight", fnRef: "cancelFlight", arg: { pnr: "PNR-7X" }, idempotencyKey: "wf:F_flight:book-flight:comp" }]` | Step result AND `$f.$rb` push committed in **one** `transactionSync` (zero crash gap). |
| 3 | `F_flight` | Runs `case 1` → `"reserve-seat"` commits `{ seatId: "14A" }` → runs `case 2` → suspends on `"carrier-confirm"` | `1 -> 2 -> 3` | `{ t: 0 }` | `[cancelFlight("PNR-7X"), releaseSeat("14A")]` | Two compensations durably stacked; `F_flight` parked at `$pc=3`. |
| 4 | `F_train` | Completes with `{ kind: "train", ticketId: "TR-991" }` | `done` | `{ t: 0 }` | `[]` | Nursery records winner, holds `Parent` until losing fiber `F_flight` finishes structured teardown. |
| 5 | `F_flight` | Nursery delivers `{ kind: "cancel", reason: { winner: "train" } }` at `$pc=3` | `3 -> 6 -> 7` | `{ t: 4, reason: { winner: "train" } }` | `[cancelFlight("PNR-7X"), releaseSeat("14A")]` | `EX_TABLE[0]` matches (`0 <= 3 < 4`); **`skipsCatchOnCancel: true` skips `catchPc=4` (`"log-swallowed-err"` NEVER runs!)**; jumps straight to `finallyPc=6`, nulls `$s[0..2]`, suspends on `"release-lock"`. |
| 6 | `F_flight` | `"release-lock"` commits → `case 7 -> case 8` → yields `releaseSeat("14A")` | `7 -> 8 -> 9` | `{ t: 4, ... }` | `[cancelFlight("PNR-7X"), releaseSeat("14A")]` | `__premierCompleteFinally` sees `t === 4`, no outer `finally`, jumps to `RB_DRAIN_PC=8`; peeks top (`releaseSeat`) without popping. |
| 7 | `F_flight` | `releaseSeat("14A")` commits → `case 9` pops → `case 8` peeks `cancelFlight("PNR-7X")` → yields | `9 -> 8 -> 9` | `{ t: 4, ... }` | `[cancelFlight("PNR-7X")]` | Strict LIFO: `releaseSeat` completes before `cancelFlight` starts. |
| 8 | `F_flight` | **PROCESS CRASH (`SIGKILL`)** mid-`cancelFlight("PNR-7X")` | - | *(in SQLite)* `{ t: 4, ... }` | *(in SQLite)* `[cancelFlight("PNR-7X")]` | `releaseSeat` is already popped (never re-run); `cancelFlight` is still on top of `$f.$rb`. |
| 9 | `F_flight` | Worker restarts, retries `cancelFlight("PNR-7X")` with same `idempotencyKey` → commits → `case 9` pops → `case 8` sees `$f.$rb.length === 0` | `9 -> 8` | `{ t: 4, ... }` | `[]` | Returns `{ __premierCancelled: true, reason: { winner: "train" } }`. |
| 10 | `Parent` | Nursery sees all losing fibers drained → resumes `Parent` at `case 1` with `F_train`'s result | `1` | `{ t: 0 }` | `[]` | Returns `{ kind: "train", ticketId: "TR-991" }`. Zero orphan reservations, zero replayed steps! |

---

## Torture Case 3: `ctx.map` Sliding-Window Concurrency (`concurrency: 3`) + Deterministic `ctx.uuid()` Across Crash

Proves:
- Bounded sliding-window state stored in `$f.$loop[0]` (`inFlight` size strictly `<= 3`, preserving exact input ordering in `results`).
- Monotonic per-frame `$f.$rng` advancing **before** step commit, coupled with pure deterministic PRF `__premierUuid(workflowId, frameId, seq)` so BOTH pre-commit crashes and mid-step crashes produce the **exact same UUID / idempotency key** on recovery without colliding with subsequent `ctx.uuid()` calls.

### 3(a) Original TypeScript Input

```ts
export const dispatchBatchInvoices = durable(
  async (ctx: DurableContext, customerIds: string[]) => {
    const batchId = ctx.uuid(); // parent $f.$rng: 0 -> 1

    const receipts = await ctx.map(
      "send-invoices",
      customerIds,
      async (subCtx, customerId) => {
        const idempotencyKey = subCtx.uuid(); // child $f.$rng: 0 -> 1 BEFORE suspend!
        const res = await subCtx.step("post-invoice", () =>
          billingApi.createInvoice({ batchId, customerId, idempotencyKey })
        );
        return { customerId, invoiceId: res.invoiceId, idempotencyKey };
      },
      { concurrency: 3 }
    );

    const summaryId = ctx.uuid(); // parent $f.$rng: 1 -> 2
    await ctx.step("record-batch-summary", () =>
      db.saveSummary({ batchId, summaryId, count: receipts.length })
    );
    return { batchId, summaryId, receipts };
  }
);
```

### 3(b) ANF-Lite, CFG Basic Blocks & Backward Liveness Table

**Slot & Loop Cursor Allocation - Parent (`dispatchBatchInvoices`):**

| Storage | Symbol | Scope / Origin |
| --- | --- | --- |
| `$s[0]` | `customerIds` | Parameter 0 (snapshotted into `$loop[0].items`, then immediately nulled) |
| `$s[1]` | `batchId` | Local `const` (`ctx.uuid()` seq 0) |
| `$s[2]` | `receipts` | Ordered output array from `ctx.map` |
| `$s[3]` | `summaryId` | Local `const` (`ctx.uuid()` seq 1) |
| `$loop[0]` | `$w` | `{ items, nextIdx, concurrency: 3, inFlight: Record<frameId, idx>, results, completed }` |

**Slot Allocation - Lifted Child Mapper (`sendInvoices$mapper`):**

| Slot | Symbol | Scope / Origin |
| --- | --- | --- |
| `$s[0]` | `batchId` | Captured free variable passed as arg 0 |
| `$s[1]` | `customerId` | Item parameter (arg 1) |
| `$s[2]` | `idempotencyKey` | Local `const` (`subCtx.uuid()` seq 0) |

**CFG Basic Blocks:**
- **Parent:**
  - **BB0 (`pc = 0`):** `$s[1] = __premierUuid(wfId, frameId, $f.$rng++)`; initialize `$f.$loop[0]` with `items: $s[0].slice()`, `concurrency: 3`; null `$s[0]`; `GOTO pc = 1`.
  - **BB1 (`pc = 1`, `"send-invoices:pump"`):** If `$w.completed === $w.items.length`, move `$w.results -> $s[2]`, clear `$f.$loop[0] = undefined`, `GOTO pc = 3`. Else fill up to `3 - Object.keys($w.inFlight).length` new spawns into `$toSpawn` advancing `$w.nextIdx`, `SUSPEND mapWindow("send-invoices", { toSpawn, maxConcurrency: 3 }) -> pc = 2`.
  - **BB2 (`pc = 2`, `"send-invoices"` settle resume):** For each settled `{ childFrameId, itemIdx, value }` in `$res.settled`, write `$w.results[itemIdx] = value`, delete `$w.inFlight[childFrameId]`, increment `$w.completed`; `GOTO pc = 1`.
  - **BB3 (`pc = 3`, post-map):** `$s[3] = __premierUuid(wfId, frameId, $f.$rng++)`; `SUSPEND step("record-batch-summary", ...) -> pc = 4`.
  - **BB4 (`pc = 4`, `"record-batch-summary"` resume):** `RETURN { batchId: $s[1], summaryId: $s[3], receipts: $s[2] }`.
- **Child (`sendInvoices$mapper`):**
  - **BB0 (`pc = 0`):** `$s[2] = __premierUuid(wfId, childFrameId, $f.$rng++)`; capture payload; null dead `$s[0]`; `SUSPEND step("post-invoice", ...) -> pc = 1`.
  - **BB1 (`pc = 1`, `"post-invoice"` resume):** `RETURN { customerId: $s[1], invoiceId: $res.invoiceId, idempotencyKey: $s[2] }`.

**Backward Liveness Table:**

| Function | Suspend Site | Label | Resume PC | Live-In Slots at Resume PC | Dead Slots Nulled Before Yield | Justification |
| --- | --- | --- | --- | --- | --- | --- |
| Parent | `pc = 1` | `"send-invoices"` | `2` | `[1]` (`batchId`) | `$s[0]` (nulled at `pc = 0`) | `customerIds` lives in `$f.$loop[0].items`; `batchId` is needed for remaining spawns and `pc = 3`. |
| Parent | `pc = 3` | `"record-batch-summary"` | `4` | `[1, 2, 3]` | *(none; `$loop[0]` already cleared)* | All three fields are returned at `pc = 4`. |
| Child | `pc = 0` | `"post-invoice"` | `1` | `[1, 2]` (`customerId`, `idempotencyKey`) | `$s[0]` (`batchId`) | `batchId` is captured in `"post-invoice"` payload and never read again in the child. |

### 3(c) Exact Emitted JavaScript State Machine (`switch ($f.$pc)` + `EX_TABLE` + `META`)

```js
// --- Parent State Machine: dispatchBatchInvoices ---
const PARENT_EX_TABLE = [];

export const PARENT_META = {
  labelToPc: {
    "entry": 0,
    "send-invoices:pump": 1,
    "send-invoices": 2,
    "after-map": 3,
    "record-batch-summary": 4,
  },
  labelKind: {
    "entry": "auto",
    "send-invoices:pump": "auto",
    "send-invoices": "explicit",
    "after-map": "auto",
    "record-batch-summary": "explicit",
  },
  liveSlotsByPc: {
    0: [0],
    1: [1],
    2: [1],
    3: [1, 2],
    4: [1, 2, 3],
  },
  frameHashByLabel: {
    "send-invoices": "fh_5b22c810",
    "record-batch-summary": "fh_e190a4d7",
  },
  exTable: PARENT_EX_TABLE,
};

export function dispatchBatchInvoices$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, PARENT_EX_TABLE, { t: 1, e: $in.error }, null);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, PARENT_EX_TABLE, { t: 4, reason: $in.reason }, null);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          $f.$s[1] = __premierUuid($ctx.workflowId, $ctx.frameId, $f.$rng++);
          const $items = $f.$s[0].slice();
          $f.$loop[0] = {
            items: $items,
            nextIdx: 0,
            concurrency: 3,
            inFlight: {},
            results: new Array($items.length),
            completed: 0,
          };
          $f.$s[0] = undefined; // customerIds now dead (snapshotted in $loop[0])
          $f.$pc = 1;
          continue;
        }

        case 1: {
          const $w = $f.$loop[0];
          if ($w.completed === $w.items.length) {
            $f.$s[2] = $w.results;
            $f.$loop[0] = undefined;
            $f.$pc = 3;
            continue;
          }
          const $toSpawn = [];
          const $active = Object.keys($w.inFlight).length;
          while ($active + $toSpawn.length < $w.concurrency && $w.nextIdx < $w.items.length) {
            const $idx = $w.nextIdx++;
            $toSpawn.push({
              itemIdx: $idx,
              fnRef: "sendInvoices$mapper",
              args: [$f.$s[1], $w.items[$idx]],
            });
          }
          // Dead-slot nulling for liveSlotsByPc[2] = [1] (slots 0,2,3 already undefined)
          $f.$pc = 2;
          return {
            __premierSuspend: true,
            kind: "mapWindow",
            label: "send-invoices",
            payload: { toSpawn: $toSpawn, maxConcurrency: 3 },
          };
        }

        case 2: {
          const $w = $f.$loop[0];
          for (let $i = 0; $i < $res.settled.length; $i++) {
            const $s = $res.settled[$i];
            $w.results[$s.itemIdx] = $s.value;
            delete $w.inFlight[$s.childFrameId];
            $w.completed++;
          }
          $f.$pc = 1;
          continue;
        }

        case 3: {
          $f.$s[3] = __premierUuid($ctx.workflowId, $ctx.frameId, $f.$rng++);
          const $args = [
            { batchId: $f.$s[1], summaryId: $f.$s[3], count: $f.$s[2].length },
          ];
          // liveSlotsByPc[4] = [1, 2, 3] (all live; slot 0 already undefined)
          $f.$pc = 4;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "record-batch-summary",
            payload: { fnRef: "db.saveSummary", args: $args },
          };
        }

        case 4: {
          return {
            __premierReturn: true,
            value: { batchId: $f.$s[1], summaryId: $f.$s[3], receipts: $f.$s[2] },
          };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, PARENT_EX_TABLE, { t: 1, e: $e }, null);
      if ($out) return $out;
    }
  }
}

// --- Lifted Child Mapper State Machine: sendInvoices$mapper ---
const CHILD_EX_TABLE = [];

export const CHILD_META = {
  labelToPc: { "entry": 0, "post-invoice": 1 },
  labelKind: { "entry": "auto", "post-invoice": "explicit" },
  liveSlotsByPc: { 0: [0, 1], 1: [1, 2] },
  frameHashByLabel: { "post-invoice": "fh_c4019e22" },
  exTable: CHILD_EX_TABLE,
};

export function sendInvoices$mapper$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, CHILD_EX_TABLE, { t: 1, e: $in.error }, null);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, CHILD_EX_TABLE, { t: 4, reason: $in.reason }, null);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          // $f.$rng advances 0 -> 1 BEFORE step suspend & commit!
          $f.$s[2] = __premierUuid($ctx.workflowId, $ctx.frameId, $f.$rng++);
          const $args = [
            { batchId: $f.$s[0], customerId: $f.$s[1], idempotencyKey: $f.$s[2] },
          ];
          // Dead-slot nulling for liveSlotsByPc[1] = [1, 2]
          $f.$s[0] = undefined;
          $f.$pc = 1;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "post-invoice",
            payload: { fnRef: "billingApi.createInvoice", args: $args },
          };
        }

        case 1: {
          return {
            __premierReturn: true,
            value: {
              customerId: $f.$s[1],
              invoiceId: $res.invoiceId,
              idempotencyKey: $f.$s[2],
            },
          };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, CHILD_EX_TABLE, { t: 1, e: $e }, null);
      if ($out) return $out;
    }
  }
}
```

### 3(d) Step-by-Step Crash & Resume Trace

Input: `customerIds = ["C1", "C2", "C3", "C4", "C5"]` (`concurrency: 3`).

| Step | Frame | Event / Action | `$f.$pc` | `$f.$rng` | `$f.$loop[0]` / Child `$f.$s` | Determinism & Window Proof |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `Parent` | `case 0 -> case 1`: generates `batchId = UUID(wf, P, 0) = "u-batch-0"`; pumps first 3 items | `0 -> 1 -> 2` | `0 -> 1` | `nextIdx: 3`, `inFlight: { F0:0, F1:1, F2:2 }`, `completed: 0` | Window strictly bounded at 3; `C4`/`C5` not spawned. `transactionSync` commits parent + 3 child rows. |
| 2 | `Child F1 ("C2")` | `case 0`: generates `idempotencyKey = UUID(wf, F1, 0) = "u-c2-0"`, advances `$f.$rng` to `1`, nulls `batchId`, yields `"post-invoice"` | `0 -> 1` | `0 -> 1` | `$s = [_, "C2", "u-c2-0"]` | `transactionSync` persists `$pc=1`, `$rng=1`, `$s[2]="u-c2-0"`, and step payload `{ ..., idempotencyKey: "u-c2-0" }`. |
| 3 | `Child F1 ("C2")` | **PROCESS CRASH (`SIGKILL`)** while HTTP `billingApi.createInvoice` is in flight | - | *(in SQLite)* `1` | *(in SQLite)* `[_, "C2", "u-c2-0"]` | **Case 3A (post-commit crash):** recovery retries `"post-invoice"` directly from persisted step payload with the **exact same `"u-c2-0"`** (`case 0` never replays!). **Case 3B (pre-commit crash):** if crash happened before step 2's commit, `$pc=0, $rng=0` reruns `UUID(wf, F1, 0)` → deterministic PRF still yields **exact same `"u-c2-0"`**! |
| 4 | `Child F0 ("C1")` | Finishes first with `{ invoiceId: "INV-1" }` → wakes `Parent` at `case 2 -> case 1` | `Parent: 1 -> 1 -> 2` | `Parent: 2` | `nextIdx: 4`, `inFlight: { F1:1, F2:2, F3:3 }`, `results[0] = r0`, `completed: 1` | Slot freed by `C1` immediately spawns `C4 (idx 3)` (still `<= 3` in-flight). |
| 5 | `Child F1 ("C2")` | Idempotent retry succeeds (`"INV-2"`) → `case 1` returns `{ customerId: "C2", invoiceId: "INV-2", idempotencyKey: "u-c2-0" }` → wakes `Parent` | `Parent: 1 -> 1 -> 2` | `Parent: 2` | `nextIdx: 5`, `inFlight: { F2:2, F3:3, F4:4 }`, `results[1] = r1`, `completed: 2` | Spawns final item `C5 (idx 4)`. |
| 6 | `F3, F2, F4` | Settle out-of-order (`C4`, then `C3`, then `C5`) → `Parent` writes by `itemIdx` | `Parent: 1 -> 1 -> 3 -> 4` | `Parent: 2 -> 2` | `$loop[0] = undefined`; `$s = [_, "u-batch-0", [r0,r1,r2,r3,r4], "u-sum-1"]` | Input order preserved (`[r0..r4]`). Parent `$f.$rng` was completely isolated from children, so `summaryId = UUID(wf, P, 1) = "u-sum-1"`. |
| 7 | `Parent` | `"record-batch-summary"` resolves → `case 4` | `4` | `2` | `$s = [_, "u-batch-0", [r0..r4], "u-sum-1"]` | Returns `{ batchId: "u-batch-0", summaryId: "u-sum-1", receipts: [r0..r4] }`. |

---

## Torture Case 4: Nested `switch` with Fallthrough + `await ctx.step(...)` in `case` + Labeled `break outer;` Crossing `finally`

Proves:
- Exact JS `switch` fallthrough (`"vip"` → `"priority"`) lowered as a zero-overhead sync jump inside the dispatch loop.
- Durable suspension inside a nested `switch` inside `try`.
- Labeled `break outer;` escaping **both** switches AND crossing a `finally` block via `CompRecord { t: 3, targetPc: 12 }`, persisting `{ t: 3, targetPc: 12 }` across a crash inside `finally`, then completing the jump to `pc = 12` with zero lost variables (`carrier`, `trace`).

### 4(a) Original TypeScript Input

```ts
export const routeFulfillment = durable(
  async (
    ctx: DurableContext,
    tier: "vip" | "priority" | "standard",
    region: "us" | "eu"
  ) => {
    const trace: string[] = [];
    let carrier = "unassigned";

    outer: switch (tier) {
      case "vip":
        trace.push("vip-perk");
        // Intentional fallthrough into "priority"
      case "priority": {
        trace.push("priority-queue");
        try {
          switch (region) {
            case "us": {
              const quote = await ctx.step("fetch-us-air", () =>
                fetchUsAirQuote(tier)
              );
              carrier = quote.carrier;
              trace.push(`us:${carrier}`);
              if (quote.fastTrack) {
                break outer; // Crosses `finally` AND escapes BOTH switches!
              }
              break; // Escapes inner switch only
            }
            case "eu": {
              carrier = "dhl-eu";
              trace.push("eu:dhl-eu");
              break;
            }
          }
          trace.push("after-inner-switch");
        } finally {
          await ctx.step("log-routing-exit", () =>
            logRoutingExit(carrier, trace.length)
          );
        }
        trace.push("after-priority-try");
        break;
      }
      default:
        carrier = "ground";
        trace.push("standard-ground");
        break;
    }

    return { carrier, trace };
  }
);
```

### 4(b) ANF-Lite, CFG Basic Blocks & Backward Liveness Table

**Slot Allocation:**

| Slot | Symbol | Scope / Origin |
| --- | --- | --- |
| `$s[0]` | `tier` | Parameter 0 |
| `$s[1]` | `region` | Parameter 1 |
| `$s[2]` | `trace` | Local `const string[]` |
| `$s[3]` | `carrier` | Local `let string` |
| `$s[4]` | `quote` | Temp result of `"fetch-us-air"` |

**CFG Basic Blocks:**
- **BB0 (`pc = 0`, entry / outer switch dispatch):** `$s[2] = []`; `$s[3] = "unassigned"`; dispatch `tier`: `"vip" -> 1`, `"priority" -> 2`, `default -> 11`.
- **BB1 (`pc = 1`, `outer: case "vip"`):** `$s[2].push("vip-perk")`; **fallthrough `GOTO pc = 2`**.
- **BB2 (`pc = 2`, `outer: case "priority"`):** `$s[2].push("priority-queue")`; `GOTO pc = 3`.
- **BB3 (`pc = 3`, `try` start / inner switch dispatch):** dispatch `region`: `"us" -> 4`, `"eu" -> 6`, `default -> 7`.
- **BB4 (`pc = 4`, `inner: case "us"`):** `SUSPEND step("fetch-us-air", args=[$s[0]]) -> pc = 5`.
- **BB5 (`pc = 5`, `"fetch-us-air"` resume):** `$s[4] = $res`; `$s[3] = $s[4].carrier`; `$s[2].push("us:" + $s[3])`; if `$s[4].fastTrack`, `$comp = { t: 3, targetPc: 12 }; GOTO pc = 8`; else `GOTO pc = 7`.
- **BB6 (`pc = 6`, `inner: case "eu"`):** `$s[3] = "dhl-eu"`; `$s[2].push("eu:dhl-eu")`; `GOTO pc = 7`.
- **BB7 (`pc = 7`, `after-inner-switch`):** `$s[2].push("after-inner-switch")`; `$comp = { t: 0 }`; `GOTO pc = 8`.
- **BB8 (`pc = 8`, `finally#1`):** `SUSPEND step("log-routing-exit", args=[$s[3], $s[2].length]) -> pc = 9`.
- **BB9 (`pc = 9`, `"log-routing-exit"` resume & `finally` epilogue):** `COMPLETE_FINALLY(fallthrough = 10)`. *(If `t === 3, targetPc === 12`, clears `$comp` and jumps to `pc = 12`, skipping `pc = 10`!)*
- **BB10 (`pc = 10`, `after-priority-try`):** `$s[2].push("after-priority-try")`; `GOTO pc = 12`.
- **BB11 (`pc = 11`, `outer: default`):** `$s[3] = "ground"`; `$s[2].push("standard-ground")`; `GOTO pc = 12`.
- **BB12 (`pc = 12`, `after-outer` exit):** `RETURN { carrier: $s[3], trace: $s[2] }`.

**Backward Liveness Table:**

| Suspend Site | Label | Resume PC | Live-In Slots at Resume PC | Dead Slots Nulled Before Yield | Justification |
| --- | --- | --- | --- | --- | --- |
| `pc = 4` | `"fetch-us-air"` | `5` | `[2, 3]` (`trace`, `carrier`) | `$s[0]`, `$s[1]` (`tier`, `region`) | Neither `tier` nor `region` is ever read after `pc = 4`. `carrier` (`$s[3]`) is live via the `5 -> 8` throw/cancel edge into `finally`. |
| `pc = 8` | `"log-routing-exit"` | `9` | `[2, 3]` (`trace`, `carrier`) | `$s[0]`, `$s[1]`, `$s[4]` | Covers the `"eu"` / `default` paths where `$s[0], $s[1]` were not yet nulled. Both `trace` and `carrier` are required at `pc = 10` and `pc = 12`. |

### 4(c) Exact Emitted JavaScript State Machine (`switch ($f.$pc)` + `EX_TABLE` + `META`)

```js
const EX_TABLE = [
  { startPc: 3, endPc: 8, catchPc: null, finallyPc: 8, skipsCatchOnCancel: true },
];

export const META = {
  labelToPc: {
    "entry": 0,
    "outer:case-vip": 1,
    "outer:case-priority": 2,
    "try#1:inner-switch": 3,
    "inner:case-us": 4,
    "fetch-us-air": 5,
    "inner:case-eu": 6,
    "after-inner-switch": 7,
    "finally#1": 8,
    "log-routing-exit": 9,
    "after-priority-try": 10,
    "outer:default": 11,
    "after-outer": 12,
  },
  labelKind: {
    "entry": "auto",
    "outer:case-vip": "auto",
    "outer:case-priority": "auto",
    "try#1:inner-switch": "auto",
    "inner:case-us": "auto",
    "fetch-us-air": "explicit",
    "inner:case-eu": "auto",
    "after-inner-switch": "auto",
    "finally#1": "auto",
    "log-routing-exit": "explicit",
    "after-priority-try": "auto",
    "outer:default": "auto",
    "after-outer": "auto",
  },
  liveSlotsByPc: {
    0: [0, 1],
    1: [0, 1, 2, 3],
    2: [0, 1, 2, 3],
    3: [0, 1, 2, 3],
    4: [0, 2, 3],
    5: [2, 3],
    6: [2, 3],
    7: [2, 3],
    8: [2, 3],
    9: [2, 3],
    10: [2, 3],
    11: [2, 3],
    12: [2, 3],
  },
  frameHashByLabel: {
    "fetch-us-air": "fh_91f2a6c0",
    "log-routing-exit": "fh_3c80d4e5",
  },
  exTable: EX_TABLE,
};

export function routeFulfillment$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $in.error }, null);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, EX_TABLE, { t: 4, reason: $in.reason }, null);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          $f.$s[2] = [];
          $f.$s[3] = "unassigned";
          switch ($f.$s[0]) {
            case "vip": $f.$pc = 1; continue;
            case "priority": $f.$pc = 2; continue;
            default: $f.$pc = 11; continue;
          }
        }

        case 1: {
          $f.$s[2].push("vip-perk");
          $f.$pc = 2; // Fallthrough into case "priority"
          continue;
        }

        case 2: {
          $f.$s[2].push("priority-queue");
          $f.$pc = 3;
          continue;
        }

        case 3: {
          switch ($f.$s[1]) {
            case "us": $f.$pc = 4; continue;
            case "eu": $f.$pc = 6; continue;
            default: $f.$pc = 7; continue;
          }
        }

        case 4: {
          const $a0 = $f.$s[0];
          // Dead-slot nulling for liveSlotsByPc[5] = [2, 3]
          $f.$s[0] = undefined;
          $f.$s[1] = undefined;
          $f.$pc = 5;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "fetch-us-air",
            payload: { fnRef: "fetchUsAirQuote", args: [$a0] },
          };
        }

        case 5: {
          $f.$s[4] = $res;
          $f.$s[3] = $f.$s[4].carrier;
          $f.$s[2].push(`us:${$f.$s[3]}`);
          const $ft = $f.$s[4].fastTrack;
          $f.$s[4] = undefined;
          if ($ft) {
            // Labeled `break outer;` crossing finally#1 -> parks targetPc=12
            $f.$comp = { t: 3, targetPc: 12 };
            $f.$pc = 8;
            continue;
          }
          $f.$pc = 7;
          continue;
        }

        case 6: {
          $f.$s[3] = "dhl-eu";
          $f.$s[2].push("eu:dhl-eu");
          $f.$pc = 7;
          continue;
        }

        case 7: {
          $f.$s[2].push("after-inner-switch");
          $f.$comp = { t: 0 };
          $f.$pc = 8;
          continue;
        }

        case 8: {
          const $a0 = $f.$s[3];
          const $a1 = $f.$s[2].length;
          // Dead-slot nulling for liveSlotsByPc[9] = [2, 3]
          $f.$s[0] = undefined;
          $f.$s[1] = undefined;
          $f.$s[4] = undefined;
          $f.$pc = 9;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "log-routing-exit",
            payload: { fnRef: "logRoutingExit", args: [$a0, $a1] },
          };
        }

        case 9: {
          const $out = __premierCompleteFinally($f, EX_TABLE, 10, null);
          if ($out) return $out;
          continue;
        }

        case 10: {
          $f.$s[2].push("after-priority-try");
          $f.$pc = 12;
          continue;
        }

        case 11: {
          $f.$s[3] = "ground";
          $f.$s[2].push("standard-ground");
          $f.$pc = 12;
          continue;
        }

        case 12: {
          return {
            __premierReturn: true,
            value: { carrier: $f.$s[3], trace: $f.$s[2] },
          };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, EX_TABLE, { t: 1, e: $e }, null);
      if ($out) return $out;
    }
  }
}
```

### 4(d) Step-by-Step Crash & Resume Trace

Input: `tier = "vip"`, `region = "us"`, `fetchUsAirQuote("vip")` returns `{ carrier: "fedex-air", fastTrack: true }`.

| Step | Event / Action | `$f.$pc` | `$f.$s` (serialized) | `$f.$comp` | Proof of Semantics |
| --- | --- | --- | --- | --- | --- |
| 1 | Init `("vip", "us")` → sync chain `0 -> 1 -> 2 -> 3 -> 4` (zero microtasks!) | `0 -> 1 -> 2 -> 3 -> 4 -> 5` | `[_, _, ["vip-perk", "priority-queue"], "unassigned"]` | `{ t: 0 }` | Fallthrough `1 -> 2` executed cleanly; `tier` & `region` nulled before yielding `"fetch-us-air"`. |
| 2 | `"fetch-us-air"` resolves `{ carrier: "fedex-air", fastTrack: true }` → `5 -> 8` | `5 -> 8 -> 9` | `[_, _, ["vip-perk", "priority-queue", "us:fedex-air"], "fedex-air"]` | `{ t: 3, targetPc: 12 }` | `break outer;` parks `{ t: 3, targetPc: 12 }`, enters `finally` at `pc = 8`, yields `"log-routing-exit"("fedex-air", 3)` with `$pc = 9`. |
| 3 | **PROCESS CRASH (`SIGKILL`)** mid-`"log-routing-exit"` | - | *(in SQLite)* `[_, _, ["vip-perk", "priority-queue", "us:fedex-air"], "fedex-air"]` | *(in SQLite)* `{ t: 3, targetPc: 12 }` | Pending labeled break target (`12`) and all live locals survive crash atomically. |
| 4 | Worker restarts, retries `"log-routing-exit"` → resolves → `case 9 -> case 12` | `9 -> 12` | `[_, _, ["vip-perk", "priority-queue", "us:fedex-air"], "fedex-air"]` | `{ t: 3, targetPc: 12 } -> { t: 0 }` | `__premierCompleteFinally` finds no outer `finally`, clears `$f.$comp = { t: 0 }`, jumps to `pc = 12`: skipping BOTH `pc = 7` (`"after-inner-switch"`) and `pc = 10` (`"after-priority-try"`). |
| 5 | `case 12` executes | `12` | `[_, _, ["vip-perk", "priority-queue", "us:fedex-air"], "fedex-air"]` | `{ t: 0 }` | Returns `{ carrier: "fedex-air", trace: ["vip-perk", "priority-queue", "us:fedex-air"] }`. Zero lost variables, exact JS equivalence! |

*(Contrast: if `fastTrack` were `false`, `case 5` jumps to `pc = 7`, pushes `"after-inner-switch"`, enters `case 8` with `$f.$comp = { t: 0 }`, and `case 9` falls through to `pc = 10`, pushing `"after-priority-try"` before jumping to `pc = 12`.)*

---

## Torture Case 5: Class B In-Place Frame Upgrade (`premier.upgrade` Lens)

Proves (ADR-0021):
- Explicit label `"await-approval"` acts as a stable upgrade anchor even when **both** its PC shifts (`V1 pc = 2` → `V2 pc = 3`, due to an inserted `"check-sanctions"` step) **and** its live frame schema changes incompatibly (`{ amountCents: number }` → `{ amount: { cents: number, currency: "USD" } }`).
- Runtime detects `stored.frame_hash ("fh_v1_9a4c") !== META_V2.frameHashByLabel["await-approval"] ("fh_v2_3e7b")`, invokes the registered pure `premier.upgrade` lens, commits the upgraded V2 frame atomically in one SQLite `transactionSync`, and resumes directly at V2's `pc = 3` with zero replay of V1's `"validate-invoice"` or V2's `"check-sanctions"`.

### 5(a) Original TypeScript Input (`V1` vs `V2` + `premier.upgrade` Lens)

```ts
// ==================== V1 (deployed when workflow went to sleep) ====================
export const approveExpenseV1 = durable(
  async (
    ctx: DurableContext,
    invoiceId: string,
    amountCents: number,
    requesterEmail: string
  ) => {
    await ctx.step("validate-invoice", () =>
      validateInvoice(invoiceId, amountCents)
    );
    const decision = await ctx.waitEvent<{ approved: boolean }>(
      "await-approval",
      { key: invoiceId }
    );
    if (!decision.approved) {
      return { status: "rejected" as const, invoiceId };
    }
    const payout = await ctx.step("disburse-funds", () =>
      disburseUsd(invoiceId, amountCents, requesterEmail)
    );
    return { status: "paid" as const, payoutId: payout.id, amountCents };
  }
);

// ==================== V2 (new deployment with Class B Lens) ====================
type Money = { cents: number; currency: "USD" | "EUR" };

export const approveExpenseV2 = durable(
  {
    version: 2,
    upgrades: [
      premier.upgrade({
        atLabel: "await-approval",
        fromHash: "fh_v1_9a4c", // Matches META_V1.frameHashByLabel["await-approval"]
        transform(v1: {
          invoiceId: string;
          amountCents: number;
          requesterEmail: string;
        }) {
          return {
            invoiceId: v1.invoiceId,
            amount: { cents: v1.amountCents, currency: "USD" as const },
            requesterEmail: v1.requesterEmail,
          };
        },
      }),
    ],
  },
  async (
    ctx: DurableContext,
    invoiceId: string,
    amount: Money,
    requesterEmail: string
  ) => {
    await ctx.step("validate-invoice", () =>
      validateInvoiceV2(invoiceId, amount)
    );
    // Newly inserted step shifts `"await-approval"` resume PC from 2 -> 3!
    await ctx.step("check-sanctions", () =>
      checkSanctions(requesterEmail, amount.currency)
    );
    const decision = await ctx.waitEvent<{ approved: boolean }>(
      "await-approval",
      { key: invoiceId }
    );
    if (!decision.approved) {
      return { status: "rejected" as const, invoiceId };
    }
    const payout = await ctx.step("disburse-funds", () =>
      disburseMoney(invoiceId, amount, requesterEmail)
    );
    return { status: "paid" as const, payoutId: payout.id, amount };
  }
);
```

### 5(b) ANF-Lite, CFG Basic Blocks & Backward Liveness Comparison (`V1` vs `V2`)

**Slot Layout & Structural Hash Derivation at `"await-approval"`:**

| Version | Resume PC | Live Slots (`liveSlotsByPc`) | Canonical Slot Descriptor | `frameHashByLabel["await-approval"]` |
| --- | --- | --- | --- | --- |
| **V1** | `2` | `[0, 1, 2]` | `0:invoiceId:string \| 1:amountCents:number \| 2:requesterEmail:string \| loops:0 \| ex:0` | `"fh_v1_9a4c"` |
| **V2** | `3` | `[0, 1, 2]` | `0:invoiceId:string \| 1:amount:{cents:number,currency:"USD"\|"EUR"} \| 2:requesterEmail:string \| loops:0 \| ex:0` | `"fh_v2_3e7b"` *(MISMATCH → Class B)* |

**V2 CFG Basic Blocks:**
- **BB0 (`pc = 0`):** `SUSPEND step("validate-invoice") -> pc = 1`.
- **BB1 (`pc = 1`, `"validate-invoice"` resume):** `SUSPEND step("check-sanctions") -> pc = 2`.
- **BB2 (`pc = 2`, `"check-sanctions"` resume):** `SUSPEND waitEvent("await-approval", { key: $s[0] }) -> pc = 3`.
- **BB3 (`pc = 3`, `"await-approval"` resume - upgrade landing site!):** `$s[3] = $res`; if `!$s[3].approved`, `RETURN { status: "rejected", invoiceId: $s[0] }`; else capture `[$s[0], $s[1], $s[2]]`, null dead `$s[0], $s[2], $s[3]`, `SUSPEND step("disburse-funds") -> pc = 4`.
- **BB4 (`pc = 4`, `"disburse-funds"` resume):** `RETURN { status: "paid", payoutId: $res.id, amount: $s[1] }`.

**V2 Backward Liveness Table:**

| Suspend Site | Label | Resume PC | Live-In Slots at Resume PC | Dead Slots Nulled Before Yield | Justification |
| --- | --- | --- | --- | --- | --- |
| `pc = 0` | `"validate-invoice"` | `1` | `[0, 1, 2]` | *(none)* | All 3 inputs needed downstream. |
| `pc = 1` | `"check-sanctions"` | `2` | `[0, 1, 2]` | *(none)* | All 3 inputs needed at `pc = 2` / `pc = 3`. |
| `pc = 2` | `"await-approval"` | `3` | `[0, 1, 2]` | *(none)* | `invoiceId`, `amount`, `requesterEmail` all live on approval. |
| `pc = 3` | `"disburse-funds"` | `4` | `[1]` (`amount`) | `$s[0]`, `$s[2]`, `$s[3]` | Only `amount` (`$s[1]`) is returned at `pc = 4`; `invoiceId`, `requesterEmail`, and `decision` are dead! |

### 5(c) Exact Emitted JavaScript State Machine (`V1` Metadata + `V2` State Machine + Runtime Upgrade Gate)

```js
// --- V1 Metadata (recorded in SQLite when V1 frame went to sleep) ---
export const META_V1 = {
  labelToPc: { "entry": 0, "validate-invoice": 1, "await-approval": 2, "disburse-funds": 3 },
  labelKind: { "entry": "auto", "validate-invoice": "explicit", "await-approval": "explicit", "disburse-funds": "explicit" },
  liveSlotsByPc: { 0: [0, 1, 2], 1: [0, 1, 2], 2: [0, 1, 2], 3: [1] },
  frameHashByLabel: {
    "validate-invoice": "fh_v1_1102",
    "await-approval": "fh_v1_9a4c",
    "disburse-funds": "fh_v1_77d1",
  },
  exTable: [],
};

// --- V2 State Machine, Metadata & Compiled Lens Table ---
const EX_TABLE_V2 = [];

export const META_V2 = {
  labelToPc: {
    "entry": 0,
    "validate-invoice": 1,
    "check-sanctions": 2,
    "await-approval": 3,
    "disburse-funds": 4,
  },
  labelKind: {
    "entry": "auto",
    "validate-invoice": "explicit",
    "check-sanctions": "explicit",
    "await-approval": "explicit",
    "disburse-funds": "explicit",
  },
  liveSlotsByPc: {
    0: [0, 1, 2],
    1: [0, 1, 2],
    2: [0, 1, 2],
    3: [0, 1, 2],
    4: [1],
  },
  frameHashByLabel: {
    "validate-invoice": "fh_v2_08a1",
    "check-sanctions": "fh_v2_61c0",
    "await-approval": "fh_v2_3e7b",
    "disburse-funds": "fh_v2_8f42",
  },
  exTable: EX_TABLE_V2,
  // Compiler-emitted slot bindings for registered Class B lenses:
  lenses: {
    "await-approval:fh_v1_9a4c": {
      toHash: "fh_v2_3e7b",
      targetPc: 3,
      apply($sV1) {
        const $out = __userLens_awaitApproval_v1ToV2({
          invoiceId: $sV1[0],
          amountCents: $sV1[1],
          requesterEmail: $sV1[2],
        });
        return [$out.invoiceId, $out.amount, $out.requesterEmail, undefined];
      },
    },
  },
};

function __userLens_awaitApproval_v1ToV2(v1) {
  return {
    invoiceId: v1.invoiceId,
    amount: { cents: v1.amountCents, currency: "USD" },
    requesterEmail: v1.requesterEmail,
  };
}

export function approveExpenseV2$sm($f, $in, $ctx) {
  let $res = undefined;
  if ($in.kind === "ok") {
    $res = $in.value;
  } else if ($in.kind === "throw") {
    const $out = __premierDispatch($f, EX_TABLE_V2, { t: 1, e: $in.error }, null);
    if ($out) return $out;
  } else if ($in.kind === "cancel") {
    const $out = __premierDispatch($f, EX_TABLE_V2, { t: 4, reason: $in.reason }, null);
    if ($out) return $out;
  }

  while (true) {
    try {
      switch ($f.$pc) {
        case 0: {
          const $a0 = $f.$s[0];
          const $a1 = $f.$s[1];
          $f.$pc = 1;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "validate-invoice",
            payload: { fnRef: "validateInvoiceV2", args: [$a0, $a1] },
          };
        }

        case 1: {
          const $a0 = $f.$s[2];
          const $a1 = $f.$s[1].currency;
          $f.$pc = 2;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "check-sanctions",
            payload: { fnRef: "checkSanctions", args: [$a0, $a1] },
          };
        }

        case 2: {
          const $key = $f.$s[0];
          $f.$pc = 3;
          return {
            __premierSuspend: true,
            kind: "waitEvent",
            label: "await-approval",
            payload: { key: $key },
          };
        }

        case 3: {
          $f.$s[3] = $res;
          if (!$f.$s[3].approved) {
            return {
              __premierReturn: true,
              value: { status: "rejected", invoiceId: $f.$s[0] },
            };
          }
          const $a0 = $f.$s[0];
          const $a1 = $f.$s[1];
          const $a2 = $f.$s[2];
          // Dead-slot nulling for liveSlotsByPc[4] = [1]
          $f.$s[0] = undefined;
          $f.$s[2] = undefined;
          $f.$s[3] = undefined;
          $f.$pc = 4;
          return {
            __premierSuspend: true,
            kind: "step",
            label: "disburse-funds",
            payload: { fnRef: "disburseMoney", args: [$a0, $a1, $a2] },
          };
        }

        case 4: {
          return {
            __premierReturn: true,
            value: { status: "paid", payoutId: $res.id, amount: $f.$s[1] },
          };
        }
      }
    } catch ($e) {
      const $out = __premierDispatch($f, EX_TABLE_V2, { t: 1, e: $e }, null);
      if ($out) return $out;
    }
  }
}
```

### 5(d) Step-by-Step Upgrade, Crash & Resume Trace

| Step | Worker Build | Event / Runtime Gate | `pc` | `frame_hash` | `$f.$s` (`locals_blob`) | Proof of Class B Safety & Zero Replay |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **V1** | Runs `"validate-invoice"`, then suspends at `waitEvent("await-approval")` | `2` | `"fh_v1_9a4c"` | `["INV-42", 15000, "alice@acme.com", null]` | Persisted in `_premier_stack_frames` with `suspended_label = "await-approval"`, `workflow_version = 1`. |
| 2 | **Deploy V2** | Rolling deploy replaces worker binary with **V2** (`META_V2`). | *(sleeping)* `2` | `"fh_v1_9a4c"` | `["INV-42", 15000, "alice@acme.com", null]` | Sleeping frames remain untouched in SQLite until woken (lazy in-place upgrade). |
| 3 | **V2** | Event `{ approved: true }` arrives for `"INV-42"`. Runtime runs **Frame Compatibility Gate**:<br>1. `META_V2.labelKind["await-approval"] === "explicit"` ✓<br>2. Compare `"fh_v1_9a4c"` vs `META_V2.frameHashByLabel["await-approval"]` (`"fh_v2_3e7b"`) → **MISMATCH!**<br>3. Lookup `META_V2.lenses["await-approval:fh_v1_9a4c"]` → **FOUND!** *(Fail-closed quarantine if missing.)*<br>4. Run pure lens `apply($sV1)`. | `2 -> 3` | `"fh_v1_9a4c"` → `"fh_v2_3e7b"` | `["INV-42", { cents: 15000, currency: "USD" }, "alice@acme.com", null]` | **Single atomic SQLite `transactionSync`** updates `workflow_version = 2`, `pc = 3`, `frame_hash = "fh_v2_3e7b"`, `locals_blob = [...]`. |
| 4 | **V2** | Immediately dispatches `approveExpenseV2$sm($f, { kind: "ok", value: { approved: true } }, $ctx)` at **`pc = 3`**! | `3 -> 4` | `"fh_v2_3e7b"` | `[_, { cents: 15000, currency: "USD" }, _, _]` | **Neither `"validate-invoice"` nor `"check-sanctions"` replays!** `case 3` nulls dead slots `0,2,3`, sets `$pc = 4`, yields `"disburse-funds"` with `Money { cents: 15000, currency: "USD" }`. |
| 5 | **V2** | **PROCESS CRASH (`SIGKILL`)** mid-`"disburse-funds"` | - | *(in SQLite)* `"fh_v2_3e7b"` | *(in SQLite)* `[_, { cents: 15000, currency: "USD" }, _, _]` | Frame is already natively V2 (`frame_hash === META_V2.frameHashByLabel["disburse-funds"]` on commit of step 4); the upgrade lens **never runs twice**. |
| 6 | **V2** | Worker restarts, retries `"disburse-funds"` → resolves `{ id: "PAY-881" }` → resumes `case 4` | `4` | `"fh_v2_8f42"` | `[_, { cents: 15000, currency: "USD" }, _, _]` | Returns `{ status: "paid", payoutId: "PAY-881", amount: { cents: 15000, currency: "USD" } }`. |

---

## Summary Verification Matrix

| Torture Case | Frame Fields Exercised | `CompRecord` Variants | `EX_TABLE` / Upgrade Guarantee Verified | Zero-Replay Proof |
| --- | --- | --- | --- | --- |
| **1. `try/catch/finally` all-suspend** | `$pc`, `$s`, `$comp` | `t: 0`, `t: 2`, `t: 1` | Disjoint `try`/`catch` entries; `return` in `try`/`catch` preserved in `$comp` across `finally` crash; exception-edge liveness retains `receiptId` while nulling `err`. | `"charge-card"` & `sleep` never replayed after crash in `finally`. |
| **2. `ctx.race` + `CANCEL` + LIFO Saga** | `$pc`, `$s`, `$comp`, `$rb` | `t: 0`, `t: 2`, `t: 1`, `t: 4` | `skipsCatchOnCancel: true` skips binding-less `catch {}`; runs `finally` durably; drains `$f.$rb` (`releaseSeat` → `cancelFlight`) LIFO with peek-before-yield + pop-on-commit before parent resolves. | Completed `releaseSeat` never re-runs after crash mid-`cancelFlight`. |
| **3. `ctx.map(3)` + deterministic `uuid()`** | `$pc`, `$s`, `$loop`, `$rng` | `t: 0` | Bounded window (`inFlight <= 3`) in `$f.$loop[0]`; input order preserved; `$f.$rng` advances before step commit & is isolated per frame. | Pre-commit and mid-step crashes generate/reuse identical `idempotencyKey`. |
| **4. Nested `switch` + fallthrough + `break outer`** | `$pc`, `$s`, `$comp` | `t: 0`, `t: 1`, `t: 3` | Zero-overhead sync fallthrough (`1 -> 2`); `break outer;` crosses `finally` via `{ t: 3, targetPc: 12 }` persisted across crash; skips inner & outer post-`try` statements. | `"fetch-us-air"` never replays on crash inside `finally`; zero lost locals. |
| **5. Class B `premier.upgrade` lens** | `$pc`, `$s`, `META.frameHashByLabel` | `t: 0` | Explicit label stability anchor; hash mismatch triggers pure lens; atomic SQLite migration updates `pc` (`2 -> 3`), `frame_hash`, and `$s`; fail-closed if lens absent. | V1 `"validate-invoice"` and V2 `"check-sanctions"` never replay; lens runs once. |
