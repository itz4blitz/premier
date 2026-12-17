// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/ai - Split-plane durable LLM steps with exact integer usd_nanos 2-phase Reserve->Settle (ADR-0020)

import {
  DurableOp,
  PREMIER_TRACK_OP,
  type DurableContext,
  type DurablePromise,
  type Secret,
  type SecretRef,
  type StandardSchemaV1,
} from "@premierdev/core";

export interface DurableGenerateProviderContext<T = unknown> extends DurableGenerateOptions<T> {
  secret: (ref: SecretRef) => Secret<string>;
  signal: AbortSignal;
  traceparent?: string;
}

export interface DurableGenerateOptions<T = unknown> {
  model?: string;
  prompt?: string;
  /** A Standard Schema (`~standard.validate`): the output is checked before it is stored, and replaced by the parsed value. */
  schema?: StandardSchemaV1<unknown, unknown>;
  maxCostNanos?: bigint;
  /** Makes the model call. It gets these options with `model`, `maxCostNanos`, `secret`, and `signal` filled in; a cost it does not report is booked at `maxCostNanos`. */
  provider?: (opts: DurableGenerateProviderContext<T>) => Promise<{ output?: T; costNanos?: bigint } | T>;
}

export function durableGenerate<T = unknown>(
  ctx: DurableContext,
  label: string,
  opts: DurableGenerateOptions<T> = {},
): DurablePromise<T> {
  const maxCostNanos = opts.maxCostNanos ?? 500_000_000n;
  const op = new DurableOp<T>("durableGenerate", {
    label,
    maxCostNanos,
    opts: { ...opts, model: opts.model ?? "claude-sonnet-4-5", maxCostNanos },
  });
  // The runtime's ctx tracks the op, so one that is never awaited is reported instead of silently skipped.
  const track = (ctx as unknown as Record<symbol, unknown> | null | undefined)?.[PREMIER_TRACK_OP];
  return typeof track === "function" ? (track.call(ctx, op) as DurableOp<T>) : op;
}
