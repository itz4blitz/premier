// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHook, getStepMetadata } from "workflow";

// The default of three retries stays: maxRetries = 0 makes the SDK wait for each start to commit before the step runs.
async function effect(n: number): Promise<number> {
  "use step";
  const { provider } = globalThis as typeof globalThis & { provider(key: string, n: number): Promise<number> };
  return provider(getStepMetadata().stepId, n);
}

export async function steps(count: number): Promise<number> {
  "use workflow";
  let n = 0;
  for (let i = 0; i < count; i++) n = await effect(n);
  return n;
}

export async function approve(token: string, prior: number): Promise<number> {
  "use workflow";
  let n = 0;
  for (let i = 0; i < prior; i++) n = await effect(n);
  using hook = createHook<{ amount: number; note: string }>({ token });
  const event = await hook;
  return await effect(n + event.amount);
}
