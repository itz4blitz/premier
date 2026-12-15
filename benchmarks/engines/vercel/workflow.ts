// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHook, getStepMetadata } from "workflow";

async function effect(n: number): Promise<number> {
  "use step";
  const { stepId, attempt, maxAttempts } = getStepMetadata();
  if (maxAttempts !== 1) throw new Error("Expected retries to be disabled");
  const host = globalThis as typeof globalThis & { approvalProvider(key: string, n: number, attempt: number): Promise<number> };
  return host.approvalProvider(stepId, n, attempt);
}
effect.maxRetries = 0;

export async function approve(token: string, count: number): Promise<number> {
  "use workflow";
  using hook = createHook<{ amount: number; note: string }>({ token });
  const event = await hook;
  let n = event.amount;
  for (let i = 0; i < count; i++) n = await effect(n);
  return n;
}

export async function approveHistory(token: string, priorSteps: number): Promise<number> {
  "use workflow";
  let n = 0;
  for (let i = 0; i < priorSteps; i++) n = await effect(n);
  using hook = createHook<{ amount: number; note: string }>({ token });
  const event = await hook;
  return await effect(n + event.amount);
}
