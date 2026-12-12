// SPDX-License-Identifier: MIT OR Apache-2.0

export type CrashPhase = "before-step" | "after-run" | "after-step" | "after-mutate" | "after-comp" | "after-generate" | "after-wake";
export type CrashPoint = `${CrashPhase}:${string}`;
export interface CrashSchedule {
  readonly point: CrashPoint;
  /** One-based visit to this point, counted from when the fault was armed. */
  readonly occurrence: number;
}

export const isCrash = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "INJECTED_CRASH";

/** Faults belong to the test, so unconsumed entries survive a cold start. */
export function createFaults() {
  const failures: { label: string; error: Error; executionId?: string }[] = [];
  const pending = new Map<CrashPoint, { occurrence: number; visits: number }>();
  const crashes: CrashSchedule[] = [];
  return {
    hasPending: () => pending.size !== 0 || failures.length !== 0,
    onStep(label: string, executionId: string) {
      const index = failures.findIndex(f => f.label === label && (f.executionId === undefined || f.executionId === executionId));
      return index === -1 ? undefined : failures.splice(index, 1)[0].error;
    },
    onPoint(point: CrashPoint) {
      const fault = pending.get(point);
      if (!fault || ++fault.visits < fault.occurrence) return;
      pending.delete(point);
      crashes.push({ point, occurrence: fault.occurrence });
      throw Object.assign(new Error(`Injected crash at ${point} #${fault.occurrence}`), { code: "INJECTED_CRASH" });
    },
    faults: {
      /** Fail the next matching live attempt before calling the provider. Repeated failures queue in order. */
      failStepOnce(label: string, error: Error, executionId?: string): void {
        if (!(error instanceof Error) || isCrash(error)) throw new TypeError("failStepOnce requires an Error. Use crashOnce for process crashes.");
        failures.push({ label, error, executionId });
      },
      crashOnce(point: CrashPoint, occurrence = 1): void {
        if (!Number.isSafeInteger(occurrence) || occurrence < 1) throw new RangeError("Crash occurrence must be a positive integer");
        if (pending.has(point)) throw new Error(`A crash is already armed at ${point}`);
        pending.set(point, { occurrence, visits: 0 });
      },
      get crashes(): readonly CrashSchedule[] {
        return crashes.map(c => ({ ...c }));
      },
      assertConsumed(): void {
        const missed = [
          ...failures.map(f => `step ${f.label}${f.executionId === undefined ? "" : " in " + f.executionId}`),
          ...Array.from(pending, ([point, f]) => `${point} #${f.occurrence} (reached ${f.visits} times)`),
        ];
        if (missed.length) throw new Error(`Unused test faults: ${missed.join(", ")}`);
      },
    },
  };
}
