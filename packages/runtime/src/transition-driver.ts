// SPDX-License-Identifier: MIT OR Apache-2.0
// Opt-in, compact execution protocol. All durable boundaries use TransitionStore.
// The SQL cell runtime remains responsible for the full workflow language.
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { decode, encode, type EncodeOptions } from "@premierdev/cde";
import { compareCaptures, pack, smallBytes } from "./transition-record.ts";
import { DurableOp } from "@premierdev/core/internal/durable-op";
import type { DurableStepContext } from "@premierdev/core";
import { parseDurationMs } from "./duration.ts";
import { key as checkId, integer } from "./transition-validation.ts";
import type { CompiledFrame, CompiledWorkflow } from "./index.ts";
import { syncSqlite, TransitionConflict, type TransitionAlarm, type TransitionCommit, type TransitionState, type TransitionStore } from "./transition.ts";
export * from "./transition.ts";
export * from "./dynamo-transitions.ts";

type Phase = "waiting" | "sleeping" | "running" | "completed" | "failed";
export interface Head {
  format: 1;
  name: string;
  plan: string;
  scope: string;
  count: number;
  phase: Phase;
  frame?: CompiledFrame;
  event?: string;
  key?: string;
  attempt?: number;
  /** Known failures consume the retry budget. An ambiguous crash only advances attempt. */
  failures?: number;
  result?: unknown;
  failure?: string;
}
export interface TransitionSnapshot {
  phase: Phase;
  version: number;
  alarmAtMs: number | null;
  count: number;
  event?: string;
  result?: unknown;
  failure?: string;
}

export interface TransitionExecutionOptions {
  store: TransitionStore;
  workflow: CompiledWorkflow;
  id: string;
  now?: () => number;
  /** An interrupted attempt can be dispatched again after this delay. */
  recoveryMs?: number;
  maxSteps?: number;
}

const unpack = (value: Uint8Array) => decode(value, "STORAGE_LOCAL");
type Capture = NonNullable<EncodeOptions["capture"]>;
type Provider = (ctx: DurableStepContext) => unknown;
type Retry = { maxAttempts: number; backoffMs: number };
type Dispatch = { kind: "step"; run: Provider; retry?: Retry; frame: CompiledFrame; before: Uint8Array | undefined; directReturn: boolean }
  | { kind: "wait"; event: string } | { kind: "sleep"; ms: number } | { kind: "return"; result: unknown };

function unsupported(): never {
  throw new TypeError("Compact execution expects step, sleep, untimed waitEvent or return");
}

function plain(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stepOptions(opts: { run: Provider; retry?: Partial<Retry> }) {
  if (!plain(opts) || typeof opts.run !== "function" ||
      Reflect.ownKeys(opts).some(k => k !== "run" && k !== "retry")) unsupported();
  const p = opts.retry;
  if (p === undefined) return;
  if (!plain(p) ||
      Reflect.ownKeys(p).some(k => k !== "maxAttempts" && k !== "backoffMs")) unsupported();
  const { maxAttempts = 1, backoffMs = 0 } = p;
  integer(maxAttempts, 1, "Invalid step retry policy");
  integer(backoffMs, 0, "Invalid step retry policy");
  return { maxAttempts, backoffMs };
}

// Constructing the operation must never start a provider. Reject dropped
// operations and options instead of silently changing the requested contract.
function advance(wf: CompiledWorkflow, step: CompiledWorkflow["step"], frame: CompiledFrame, mode: number): Dispatch {
  let op: DurableOp | undefined;
  let retry: Retry | undefined;
  const create = (kind: string, value: unknown) => {
    if (op) unsupported();
    return op = new DurableOp(kind, value);
  };
  const ctx = {
    step(label: string, run: Provider | { run: Provider; retry?: Partial<Retry> }, ...extra: unknown[]) {
      if (!label || extra.length) unsupported();
      if (typeof run === "function") return create("step", run);
      retry = stepOptions(run);
      return create("step", run.run);
    },
    waitEvent(label: string, event: string = label, ...extra: unknown[]) {
      if (typeof event !== "string" || !event || extra.length) unsupported();
      return create("wait", event);
    },
    sleep(_label: string, delay: number | string, ...extra: unknown[]) {
      if (extra.length) unsupported();
      return create("sleep", Math.ceil(parseDurationMs(delay)));
    },
  };
  const result = Reflect.apply(step, wf, [frame, ctx, undefined, false]);
  if (result.kind === "RETURN" && !op) return { kind: "return", result: result.value };
  if (result.kind !== "SUSPEND" || !op || op !== result.op) unsupported();
  if (op.kind === "wait") return { kind: "wait", event: op.payload as string };
  if (op.kind === "sleep") return { kind: "sleep", ms: op.payload as number };
  // A tiny snapshot keeps both the slots and head on the single-pass
  // writer. On a miss, a certified switch can defer to the head encoder.
  return { kind: "step", run: op.payload as Provider, retry, frame,
    before: mode > 1 ? undefined : mode ? smallBytes(frame.s) : pack(frame.s),
    directReturn: result.returnClears !== undefined && !!frame.$resSlot };
}

function assign(frame: CompiledFrame, value: unknown) {
  if (frame.$resSlot) frame.s[frame.$resSlot] = value;
  frame.$resSlot = null;
  return frame;
}

type Writes = Partial<Pick<TransitionCommit, "eventId" | "eventPayload" | "intent" | "receipt" | "alarmToken">>;
type WorkerOptions = Omit<TransitionExecutionOptions, "id" | "workflow">;

/**
 * Claim one execution after routing to its exclusive owner. Opening a second
 * owner fences the first owner's writes. A provider accepting a request just
 * before a crash must deduplicate the stable idempotency key.
 */
export async function openTransitionExecution(options: TransitionExecutionOptions) {
  const settings = checkExecution(options, options.workflow, options.id);
  const execution = bindExecution(settings, await settings.store.claim(settings.id));
  // Only this API hands out a reusable handle. Worker requests own a fresh
  // binding apiece and already compete on the store's versioned commit.
  let busy = false;
  async function exclusive(fn: () => Promise<TransitionSnapshot> | TransitionSnapshot) {
    if (busy) throw new Error("Execution already active");
    busy = true;
    try { return await fn(); } finally { busy = false; }
  }
  return {
    snapshot: execution.snapshot,
    start: (input: unknown) => exclusive(() => execution.start(input)),
    deliverEvent: (eventId: string, name: string, payload: unknown) =>
      exclusive(() => execution.deliverEvent(eventId, name, payload)),
    alarm: (token: number) => exclusive(() => execution.alarm(token)),
  };
}

// Symbol.for keeps the pin across package instances. A normal object spread
// copies it too, e.g. when a host disables the pure-step evaluator.
const buildDigest = Symbol.for("@premierdev/runtime/transition-build/v1");
type TransitionBuild = CompiledWorkflow & { readonly [buildDigest]?: string };

/** Bind the host's release digest (workflow and provider dependencies) to
 * new executions. Supply the original digest and code to resume them. */
export function pinTransitionBuild(workflow: CompiledWorkflow, digest: string): CompiledWorkflow {
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new TypeError("Invalid transition build digest");
  }
  return Object.freeze({ ...workflow, [buildDigest]: digest });
}

// Preserve the exact two-element identity of unpinned and older checkpoints.
function planOf(wf: TransitionBuild) {
  const digest = wf[buildDigest];
  return JSON.stringify(digest === undefined ? [wf.bundleHash, wf.replayPlanHash]
    : [wf.bundleHash, wf.replayPlanHash, digest]);
}

function checkExecution(options: WorkerOptions, wf: CompiledWorkflow, id: string, store = options.store) {
  const { now = Date.now, recoveryMs = 30_000, maxSteps = 100_000 } = options;
  const cps = (wf.meta as { checkpoints?: Array<{ kind: string }> })?.checkpoints;
  if (wf.$kind !== "premier.compiled" || wf.exTable.length || wf.functions?.length ||
      wf.compensations && Object.keys(wf.compensations).length ||
      wf.config && Object.keys(wf.config).some(k => k !== "name") ||
      !cps?.every(c => c.kind === "Step" || c.kind === "WaitEvent" || c.kind === "Sleep")) unsupported();
  integer(maxSteps, 1, "Invalid execution bounds");
  integer(recoveryMs, 1, "Invalid execution bounds");
  return { wf, id, store, now, recoveryMs, maxSteps, plan: planOf(wf) };
}

function bindExecution(settings: ReturnType<typeof checkExecution>, row: TransitionState, decoded?: Head, create = false,
  onWait?: (row: TransitionState) => void) {
  const { wf, id, store, now, recoveryMs, maxSteps, plan } = settings;
  const sync = syncSqlite.get(store);
  // Consume the freshly read head once. The reducer mutates its frame, so
  // subsequent calls (including retries after a rollback) must decode anew.
  let first = decoded ?? (row.state === null ? undefined : unpack(row.state) as Head);
  if (first && (first.format !== 1 || first.name !== wf.name || first.plan !== plan)) {
    throw new Error("Incompatible compact workflow or checkpoint");
  }
  const head = (): Head | undefined => {
    if (row.state === null) return;
    const h = first ?? unpack(row.state) as Head;
    first = undefined;
    return h;
  };
  function view(h: Head | undefined): TransitionSnapshot | undefined {
    if (!h) return;
    return { phase: h.phase, count: h.count, event: h.event, version: row.version,
      alarmAtMs: row.alarmAtMs, result: h.result, failure: h.failure };
  }
  const snapshot = () => view(head());
  // End-of-turn commits can return their snapshot directly. A continuing
  // turn only needs one if checkpointing failed and the turn must stop.
  function save(h: Head, alarmAtMs: number | null, writes: Writes): TransitionSnapshot | Promise<TransitionSnapshot>;
  function save(h: Head, alarmAtMs: number | null, writes: Writes, continuing?: boolean, capture?: Capture, trusted?: boolean): TransitionSnapshot | undefined | Promise<TransitionSnapshot | undefined>;
  function save(h: Head, alarmAtMs: number | null, writes: Writes, continuing = false, capture?: Capture, trusted?: boolean): TransitionSnapshot | undefined | Promise<TransitionSnapshot | undefined> {
    let state: Uint8Array;
    try {
      if (alarmAtMs !== null) integer(alarmAtMs, 0, "Invalid deadline");
      state = capture ? encode(h, "STORAGE_LOCAL", { isProxy: types.isProxy, capture }) : pack(h, undefined, trusted);
      // Shared-reference tags can depend on the enclosing graph. Fall back
      // before commit, so the provider never runs without an isolated copy.
      if (capture) capture.bytes ??= pack(capture.target);
    } catch (error) {
      // Reject deterministic checkpoint errors before sending a transaction.
      // Preserve the preceding effect, without starting or charging another.
      const previous = head();
      if (!(writes.alarmToken !== undefined && previous?.phase === "sleeping") && (!writes.receipt || writes.intent === writes.receipt.key)) throw error;
      return save({ format: 1, scope: h.scope, name: h.name, plan,
        count: previous!.count, phase: "failed", failure: "continuation" }, null,
        { receipt: writes.receipt, alarmToken: writes.alarmToken });
    }
    const change: TransitionCommit = { id, epoch: row.epoch, version: row.version, alarmAtMs, state, eventId: writes.eventId, eventPayload: writes.eventPayload, intent: writes.intent, receipt: writes.receipt, alarmToken: writes.alarmToken };
    if (sync && store.commit === sync[1] && (!create || row.version)) return row = sync[2]("", change)!, continuing ? undefined : view(h)!;
    return (async () => {
      if (create && !row.version) {
        try {
          row = await store.commit({ ...change, create: true });
          return continuing ? undefined : view(h)!;
        } catch (error) {
          if (!(error instanceof TransitionConflict) || error.code !== "stale") throw error;
          // A prior two-phase start may have stopped after allocating v0.
          // Only that empty row can be completed with a fresh fenced commit.
          const existing = await store.read(id);
          if (!existing || existing.version || existing.state !== null) throw new Error("Execution already exists");
          change.epoch = existing.epoch;
        }
      }
      row = await store.commit(change);
      return continuing ? undefined : view(h)!;
    })();
  }
  // A direct return has already round-tripped through the receipt codec.
  // Share that canonical value with the caller after the final commit.
  function finish(h: Head, count: number, result: Uint8Array, writes: Writes) {
    const done: Head = { format: 1, name: wf.name, plan, scope: h.scope, count,
      phase: "completed", result: unpack(result) };
    return save(done, null, writes, false, undefined, !result[3]) as TransitionSnapshot | Promise<TransitionSnapshot>;
  }
  // Keep the original pre-step frame until the callback returns. A crash
  // reconstructs its closure by reducing only that block with the same key.
  async function drive(h: Head, initial: CompiledFrame, writes: Writes, retry = false,
    initialStep?: CompiledWorkflow["step"]): Promise<TransitionSnapshot> {
    let frame = initial;
    let count = h.count, tree = !!row.state && !row.state[3] && !writes.eventPayload?.[3];
    const base = { format: 1 as const, name: wf.name, plan, scope: h.scope };
    for (;;) {
      let saved: CompiledFrame | Uint8Array;
      let op: Dispatch;
      let pure = 0;
      try {
        // Static dispatch blocks only clear dead slots and construct the
        // closure. Copy those two containers, preserving all value aliases.
        // Other blocks can execute arbitrary reducers and need a deep copy.
        // Read step once. A host can replace the switch or expose it via an
        // accessor while retaining descriptors from the original build.
        const step = initialStep ?? wf.step;
        initialStep = undefined;
        const dispatch = (row.state ? wf.dispatchSteps?.[frame.$pc] : wf.firstStep) && wf.isOriginalStep?.(step);
        // A certified entry or no-edit tail can take the mutation snapshot
        // from the checkpoint on initial dispatch and retry alike. A step
        // that might hit the limit still validates slots before consuming an event.
        const reuse = !!(dispatch && count < maxSteps && (!row.state || wf.ordinaryTailV1?.(step, frame.$pc)));
        pure = reuse && !retry && row.state ? wf.pureTailCapturesV1?.(step, frame.$pc) ?? 0 : 0;
        saved = (pure & 2) ? frame : dispatch ? { ...frame, s: { ...frame.s } } : pack(frame);
        op = advance(wf, step, frame, (pure & 2) ? 2 : +reuse);
        if (retry && op.kind !== "step") throw new Error("Mismatched provider intent");
      } catch (error) {
        // A failed timer continuation must consume that wake or every poll
        // can keep returning the same due row. A pending intent stays armed.
        if (!writes.receipt && !(writes.alarmToken !== undefined && h.phase === "sleeping")) throw error;
        return await save({ ...base, count, phase: "failed", failure: "continuation" }, null, writes);
      }
      if (op.kind === "return") {
        // An arbitrary reducer result can alias caller-owned data. Expose
        // only the canonical value decoded from the committed checkpoint.
        await save({ ...base, count, phase: "completed", result: op.result }, null, writes, true);
        return snapshot()!;
      }
      if (!retry && ++count > maxSteps) {
        return await save({ ...base, count: count - 1, phase: "failed", failure: "step-limit" }, null, writes);
      }
      if (op.kind === "wait") {
        const wait = await save({ ...base, count, phase: "waiting", frame, event: op.event }, null, writes);
        if (onWait && wait.phase === "waiting") onWait(row);
        return wait;
      }
      if (op.kind === "sleep") {
        return await save({ ...base, count, phase: "sleeping", frame }, now() + op.ms, writes);
      }
      const key = h.scope + ":" + count;
      if (retry && h.key !== key) throw new Error("Mismatched provider intent");
      const attempt = retry ? h.attempt! + 1 : 1;
      if (!retry) writes.intent = key;
      // First commit includes the event. Each following commit pairs the
      // preceding receipt with the next intent. No provider runs under a lock.
      const parked = saved instanceof Uint8Array ? unpack(saved) as CompiledFrame : saved;
      if (!op.before) parked.s = op.frame.s;
      const running: Head = { ...base, count, phase: "running", frame: parked, key, attempt };
      if (retry && h.failures) running.failures = h.failures;
      const capture: Capture | undefined = op.before || (pure & 2) ? undefined : { target: parked.s };
      const pending = save(running, now() + recoveryMs, writes, true, capture, !!(pure & 2) && tree);
      const stopped = pending ? await pending : undefined;
      if (stopped) return stopped;
      const before = op.before ?? capture?.bytes;
      let result: Uint8Array | undefined;
      let rejected = true;
      try {
        let sig: AbortSignal | undefined;
        const raw = (pure & 1) ? (op.run as () => unknown)() : op.run({ idempotencyKey: key, attempt, get signal() { return sig ??= new AbortController().signal; }, secret: unsupported });
        const value = (pure & 2) ? raw : await raw;
        rejected = false;
        // A mutation follows the same permanent failure path as an
        // unencodable result, even when the step has a retry policy.
        if ((pure & 2) || !compareCaptures(before!, pack(op.frame.s))) result = pack(value);
      } catch {
        // A backoff keeps the original intent and pre-provider frame. Never
        // retry a mutated capture or an unencodable successful result.
        const failures = (running.failures ?? 0) + 1;
        if (rejected && op.retry && failures < op.retry.maxAttempts) {
          const deadline = now() + op.retry.backoffMs;
          let unchanged = false;
          try { unchanged = !!(pure & 2) || !compareCaptures(before!, pack(op.frame.s)); } catch { /* invalid captures */ }
          if (unchanged && Number.isSafeInteger(deadline) && deadline >= 0) {
            const pending = head()!;
            pending.failures = failures;
            if (!op.retry.backoffMs) {
              // Record rejection and rearm recovery in the next attempt's
              // fenced write, without polling or spending another step.
              h = pending;
              frame = pending.frame!;
              writes = {};
              retry = true;
              continue;
            }
            return await save(pending, deadline, {});
          }
        }
      }
      if (!result) {
        return await save({ ...base, count, phase: "failed", failure: "step" }, null,
          { receipt: { key, result: pack(new Error("Step failed")) } });
      }
      writes = { receipt: { key, result } };
      if (op.directReturn) return finish(h, count, result, writes) as Promise<TransitionSnapshot>;
      tree &&= !result[3];
      frame = assign(op.frame, unpack(result));
      retry = false;
    }
  }
  return {
    snapshot,
    start(input: unknown) {
      if (row.state !== null) throw new Error("Execution already exists");
      const frame: CompiledFrame = { $pc: 0, $loop: 0, $rng: 0, $resSlot: null,
        s: wf.inputSlot ? { [wf.inputSlot]: unpack(pack(input)) } : {} };
      return drive({ format: 1, name: wf.name, plan, scope: randomUUID(), count: 0, phase: "running" }, frame, {});
    },
    deliverEvent(eventId: string, name: string, payload: unknown, encoded?: Uint8Array) {
      const h = head();
      if (h?.phase !== "waiting" || h.event !== name) throw new Error("No matching event wait");
      const eventPayload = encoded ?? pack(payload);
      const frame = h.frame!;
      const tail = wf.terminalSteps?.[frame.$pc];
      const step = tail && wf.step;
      if (tail && wf.isOriginalStep?.(step) && tail.eventSlot === frame.$resSlot && h.count < maxSteps) {
        let result: Uint8Array | undefined;
        try { result = pack(tail.run({ ...frame.s, [tail.eventSlot]: unpack(eventPayload) })); }
        catch { /* Nonprimitive operands use the ordinary generated switch. */ }
        if (result) {
          const key = h.scope + ":" + (h.count + 1);
          return finish(h, h.count + 1, result,
            { eventId, eventPayload, intent: key, receipt: { key, result } });
        }
      }
      return drive(h, assign(frame, unpack(eventPayload)), { eventId, eventPayload }, false, step);
    },
    alarm(token: number) {
      const h = head();
      if (!h || token !== row.version || row.alarmAtMs === null || now() < row.alarmAtMs ||
          h.phase !== "running" && h.phase !== "sleeping") throw new TransitionConflict("stale-alarm");
      const retry = h.phase === "running";
      return drive(h, retry ? h.frame! : assign(h.frame!, undefined), { alarmToken: token }, retry);
    },
  };
}

const wakeKey = (wake: TransitionAlarm) => wake.token + ":" + wake.id;

/** One provider-independent entrypoint for event consumers, HTTP handlers and
 * scheduled jobs. Use one store per routing namespace. A versioned write must
 * win before any external call, even when two hosts receive the same event. */
export function createTransitionWorker(options: WorkerOptions & {
  /** One active build per workflow name. Only active builds accept new starts. */
  workflows: readonly CompiledWorkflow[];
  /** Prior builds and dependencies for persisted runs. Match the name, compiler hashes and optional release digest. */
  retainedWorkflows?: readonly CompiledWorkflow[];
}) {
  return buildWorker(options).worker;
}

// The versioned entry point uses the same registry, pin checks and driver.
export function buildWorker(options: Parameters<typeof createTransitionWorker>[0], onWait?: (row: TransitionState) => void) {
  const { store, workflows, now = Date.now } = options;
  const registry = new Map<string, CompiledWorkflow>();
  for (const wf of workflows) {
    if (registry.has(wf.name)) throw new Error("Duplicate workflow name");
    registry.set(wf.name, wf);
  }
  // Avoid creating a version index on hosts with just the active builds.
  // bindExecution still checks the actual descriptor against the stored head.
  let retained: Map<string, Map<string, CompiledWorkflow>> | undefined;
  if (options.retainedWorkflows?.length) {
    retained = new Map();
    for (const wf of options.retainedWorkflows) {
      const current = registry.get(wf.name);
      const plan = planOf(wf);
      const versions = retained.get(wf.name) ?? new Map<string, CompiledWorkflow>();
      if (versions.has(plan) || current && planOf(current) === plan) throw new Error("Duplicate workflow build");
      versions.set(plan, wf);
      retained.set(wf.name, versions);
    }
  }
  function resolve(name: string, plan?: string) {
    const wf = (plan === undefined ? undefined : retained?.get(name)?.get(plan)) ?? registry.get(name);
    if (!wf) throw new Error("Workflow not registered");
    return wf;
  }
  function load(id: string, row: TransitionState | undefined, decoded?: Head) {
    if (!row?.state) throw new Error("Unknown transition execution");
    const h = decoded ?? unpack(row.state) as Head;
    return bindExecution(checkExecution(options, resolve(h.name, h.plan), id, store), row, h, false, onWait);
  }
  async function alarm({ id, token }: TransitionAlarm) {
    return await load(id, await store.read(id)).alarm(token);
  }
  // Keep one cutoff per sweep. Newly scheduled work must not keep extending
  // the tail of a sweep while a formerly incompatible execution waits at its head.
  type Sweep = { throughMs: number; cursor: string };
  let pending: Sweep | undefined;
  let selecting: Promise<void> | undefined;
  let active: Set<string> | undefined;
  async function select(limit: number, after?: Sweep) {
    const throughMs = after?.throughMs ?? now();
    if (after && !store.duePage) throw new TypeError("Store does not support paged alarms");
    const page = store.duePage ? await store.duePage(throughMs, limit, after?.cursor)
      : { alarms: await store.due(throughMs, limit) };
    return { alarms: page.alarms, next: page.cursor ? { throughMs, cursor: page.cursor } : undefined };
  }
  async function deliver(alarms: TransitionAlarm[], busy?: Set<string>) {
    const settled = await Promise.allSettled(alarms.map(w => alarm(w).finally(() => busy?.delete(wakeKey(w)))));
    return alarms.map((wake, i) => ({ wake, outcome: settled[i] }));
  }
  const worker = {
    async start(id: string, name: string, input: unknown) {
      const workflow = resolve(name);
      const create = store.supportsAtomicStart;
      const row = create ? { id: checkId(id), version: 0, epoch: 1, state: null, alarmAtMs: null } : await store.initialize(id);
      if (row.state !== null) throw new Error("Execution already exists");
      return await bindExecution(checkExecution(options, workflow, id, store), row, undefined, create, onWait).start(input);
    },
    async deliverEvent(id: string, eventId: string, name: string, payload: unknown) {
      const s = syncSqlite.get(store);
      return load(id, s && store.read === s[0] ? s[2](id) : await store.read(id)).deliverEvent(eventId, name, payload);
    },
    async inspect(id: string) { return load(id, await store.read(id)).snapshot()!; },
    alarm,
    /** Legacy stores can still poll one page, but cannot continue past blocked rows. */
    supportsPaging: typeof store.duePage === "function",
    /** Read an alarm page without starting delivery. Pass each selected wake
     * to alarm() for the usual deadline, ownership and version checks. */
    selectPage: select,
    async pollPage(limit = 16, after?: Sweep) {
      const { alarms, next } = await select(limit, after);
      return { outcomes: await deliver(alarms), next };
    },
    // The durable index is authoritative. A notification can be delivered
    // early, more than once or never. Poll after a restart to repair misses.
    async poll(limit = 16) {
      const prior = selecting, gate = Promise.withResolvers<void>();
      selecting = gate.promise;
      try {
        await prior;
        let page = await select(limit, pending);
        if (pending && !page.alarms.length && !page.next) page = await select(limit);
        pending = page.next;
        const busy = active ??= new Set();
        return deliver(page.alarms.filter(w => { const k = wakeKey(w); return !busy.has(k) && !!busy.add(k); }), busy);
      } finally { gate.resolve(); }
    },
  };
  return { worker, resolve, load, store };
}
