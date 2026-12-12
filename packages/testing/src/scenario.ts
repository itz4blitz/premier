// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { inspect } from "node:util";
import type { StandardSchemaV1 } from "@premierdev/client";
import { parseDurationMs, type CompiledWorkflow, type ExecutionSnapshot, type PremierLifecycleEvent } from "@premierdev/runtime";
import { isCrash, type CrashSchedule } from "./faults.ts";
import { createTestRuntime, type TestRuntime, type TestRuntimeOptions, type WorkflowHandle } from "./index.ts";

type EventSchemas = Record<string, StandardSchemaV1>;
// Transforming schemas can accept a different value from the one delivered to the workflow.
type EventPayload<S> = S extends { "~standard": { types?: { input: infer I } } }
  ? I : S extends StandardSchemaV1<infer T> ? T : never;

export interface WorkflowWait {
  fiberId: string;
  kind: string;
  label: string | null;
  event: string | null;
  wakeAtMs: number | null;
}

export interface ScenarioDriver<Events extends EventSchemas = EventSchemas> {
  readonly rt: TestRuntime;
  readonly handle: WorkflowHandle;
  /** Includes child waits in structured groups. */
  waits(): WorkflowWait[];
  expectWaiting(kind: "Sleep" | "Retry" | "WaitEvent" | "Join", label?: string): void;
  /** Require an active wait before sending. Use rt.deliverEvent for intentional early events. */
  send<Name extends keyof Events & string>(name: Name, payload: EventPayload<Events[Name]>): Promise<void>;
  advance(duration: string | number): Promise<void>;
  nextAlarm(): Promise<void>;
  evict(): Promise<void>;
  cancel(): Promise<void>;
}

export type ScenarioExpectation = (
  | { result: unknown; failure?: never; cancelled?: never }
  | { failure: { code: string; message?: string } | { message: string; code?: string }; result?: never; cancelled?: never }
  | { cancelled: true; result?: never; failure?: never }
) & {
  /** Exact step attempt order, including retries and replayed provider calls. */
  steps?: readonly string[];
  /** Exact handler labels in invocation order, including retries. */
  compensations?: readonly string[];
};

export interface ScenarioOptions<Events extends EventSchemas = EventSchemas> {
  workflow: CompiledWorkflow;
  input: unknown;
  executionId?: string;
  runtime?: TestRuntimeOptions;
  events?: Events;
  arrange?: (rt: TestRuntime) => void | Promise<void>;
  act?: (run: ScenarioDriver<Events>) => void | Promise<void>;
  expect: ScenarioExpectation;
}

export type ScenarioEvent = Pick<PremierLifecycleEvent, "type" | "timestampMs" | "generation" | "label" | "fiberId" | "attempt" | "code" | "status">;

export interface ScenarioReport {
  readonly snapshot: ExecutionSnapshot;
  readonly trace: readonly ScenarioEvent[];
  readonly crashes: readonly CrashSchedule[];
}

/** Drive one compiled execution, recover armed crashes, check its outcome and always release the database. */
export async function runScenario<Events extends EventSchemas = EventSchemas>(
  options: ScenarioOptions<Events>,
): Promise<ScenarioReport> {
  const expected = options.expect;
  if (!expected || ["result", "failure", "cancelled"].filter(key => Object.hasOwn(expected, key)).length !== 1 ||
      ("cancelled" in expected && expected.cancelled !== true) ||
      ("failure" in expected && typeof expected.failure?.code !== "string" && typeof expected.failure?.message !== "string")) {
    throw new TypeError("Expect one result, failure with code or message, or cancelled: true");
  }
  for (const [name, schema] of Object.entries(options.events ?? {})) {
    if (typeof schema?.["~standard"]?.validate !== "function") throw new TypeError(`Invalid event schema for "${name}"`);
  }
  const trace: ScenarioEvent[] = [];
  const executionId = options.executionId ?? "exec_1";
  const rt = await createTestRuntime({
    ...options.runtime,
    lifecycleEvents: "all",
    onLifecycleEvent(event) {
      if (event.executionId === executionId) {
        // Keep payloads, errors, credentials and wall-clock durations out of reproducible traces.
        const { type, timestampMs, generation, label, fiberId, attempt, code, status } = event;
        trace.push({ type, timestampMs, generation, label, fiberId, attempt, code, status });
      }
      if (event.type === "dead_letter" || options.runtime?.lifecycleEvents === "all") options.runtime?.onLifecycleEvent?.(event);
    },
  });
  try {
    await options.arrange?.(rt);
    const handle = await rt.start(options.workflow, options.input, { executionId });
    let recovered = 0;
    async function recover() {
      // The first recovered turn may itself reach a second armed crash point.
      while (recovered < rt.faults.crashes.length) {
        recovered = rt.faults.crashes.length;
        await rt.simulateEviction(handle);
      }
    }
    await recover();
    function waits(): WorkflowWait[] {
      return rt.storage.all(
        `SELECT fiber_id, wait_kind, wait_label, wait_event, wake_at_ms FROM _premier_fibers
         WHERE execution_id = ? AND status = 'WAITING' ORDER BY fiber_id`,
        [executionId],
      ).map(row => ({
        fiberId: String(row.fiber_id), kind: String(row.wait_kind), label: row.wait_label as string | null,
        event: row.wait_event as string | null, wakeAtMs: row.wake_at_ms as number | null,
      }));
    }
    async function nextAlarm() {
      try {
        await rt.clock.next();
      } catch (err) {
        if (!isCrash(err) || recovered === rt.faults.crashes.length) throw err;
      }
      await recover();
    }
    await options.act?.({
      rt, handle, waits, nextAlarm,
      expectWaiting(kind, label) {
        const pending = waits();
        assert.ok(pending.some(w => w.kind === kind && (label === undefined || w.label === label)),
          `${executionId}: expected ${kind} ${label ?? ""}, current waits ${inspect(pending)}`);
      },
      async send(name, payload) {
        if (options.events && !Object.hasOwn(options.events, name)) throw new Error(`No schema for event "${name}"`);
        const pending = waits();
        if (!pending.some(w => w.kind === "WaitEvent" && w.event === name)) {
          throw new Error(`${executionId}: no active wait for "${name}", current waits ${inspect(pending)}`);
        }
        assert.ok(await rt.deliverEvent(handle, name, payload, options.events?.[name]), `Event "${name}" did not wake ${executionId}`);
        await recover();
      },
      async advance(duration) {
        const target = rt.clock.now() + parseDurationMs(duration);
        // Recover between alarms without losing the remainder of the requested time jump.
        for (let n = 0; rt.storage.alarmAtMs !== null && rt.storage.alarmAtMs <= target; n++) {
          if (n >= 1_000) throw new Error(`${executionId}: advance exceeded 1,000 alarms`);
          await nextAlarm();
        }
        await rt.clock.advance(target - rt.clock.now());
      },
      async evict() {
        await rt.simulateEviction(handle);
        await recover();
      },
      async cancel() {
        await rt.cancel(handle);
        await recover();
      },
    });
    rt.faults.assertConsumed();
    const snapshot = await rt.runtime.getExecutionStateAsync(executionId);
    assert.ok(snapshot, `Missing execution ${executionId}`);
    const status = "result" in expected ? "COMPLETED" : "failure" in expected ? "FAILED" : "CANCELLED";
    assert.equal(snapshot.status, status, `${executionId}: expected ${status}, got ${snapshot.status} ${snapshot.error?.code ?? snapshot.waitKind ?? ""}`);
    if ("result" in expected) assert.deepEqual(snapshot.result, expected.result);
    if (expected.failure) {
      if (expected.failure.code !== undefined) assert.equal(snapshot.error?.code, expected.failure.code);
      if (expected.failure.message !== undefined) assert.equal(snapshot.error?.message, expected.failure.message);
    }
    const labels = (type: ScenarioEvent["type"]) => trace.filter(e => e.type === type).map(e => e.label);
    if (expected.steps) assert.deepEqual(labels("step_start"), expected.steps);
    if (expected.compensations) assert.deepEqual(labels("compensate_start"), expected.compensations);
    return { snapshot, trace, crashes: rt.faults.crashes };
  } finally {
    rt.close();
  }
}
