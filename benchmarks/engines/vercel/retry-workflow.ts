// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHook, FatalError, getStepMetadata, RetryableError } from "workflow";

export type RetryResult = number | { value: number; receipt: string };

async function increment(amount: number, backoffMs: number): Promise<RetryResult> {
  "use step";
  const { stepId, attempt, maxAttempts } = getStepMetadata();
  if (maxAttempts !== 2) throw new FatalError("Expected exactly one retry");
  const host = globalThis as typeof globalThis & {
    retryProvider(key: string, attempt: number, amount: number): Promise<RetryResult>;
  };
  try {
    return await host.retryProvider(stepId, attempt, amount);
  } catch (error) {
    if (attempt === 1 && error instanceof Error && error.message === "Provider temporarily unavailable") {
      throw new RetryableError(error.message, { retryAfter: backoffMs });
    }
    throw new FatalError(error instanceof Error ? error.message : "Unexpected provider failure");
  }
}
increment.maxRetries = 1;

export async function approveRetry(token: string, backoffMs: number): Promise<RetryResult> {
  "use workflow";
  using hook = createHook<{ amount: number; note: string }>({ token });
  const event = await hook;
  return await increment(event.amount, backoffMs);
}
