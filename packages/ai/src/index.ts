// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/ai — Split-plane durable LLM steps with exact integer usd_nanos 2-phase Reserve->Settle (ADR-0020)

import { DurableOp, type DurableContext, type DurablePromise } from "../../core/src/index.ts";

export interface DurableGenerateOptions<T = unknown> {
  model?: string;
  prompt?: string;
  schema?: unknown;
  maxCostNanos?: bigint;
  provider?: (opts: DurableGenerateOptions<T>) => Promise<{ output?: T; costNanos?: bigint } | T>;
}

export function durableGenerate<T = unknown>(
  _ctx: DurableContext,
  label: string,
  opts: DurableGenerateOptions<T> = {},
): DurablePromise<T> {
  return new DurableOp<T>("durableGenerate", {
    label,
    model: opts.model ?? "claude-sonnet-4-5",
    maxCostNanos: opts.maxCostNanos ?? 500_000_000n,
    opts,
  });
}
