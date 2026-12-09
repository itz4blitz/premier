// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/ai — Split-plane durable LLM steps with exact integer usd_nanos 2-phase Reserve->Settle (ADR-0020)

import { DurableOp } from "../../core/src/index.mjs";

/**
 * Create a cold DurableOp for a split-plane durable LLM call backed by `_premier_ai_ledger`.
 * Phase 1 atomically reserves worst-case `maxCostNanos` inside DO `transactionSync`;
 * Phase 2 runs off-DO; Phase 3 settles exact spend (or conservatively locks `AMBIGUOUS_ESTIMATE`).
 */
export function durableGenerate(_ctx, label, opts = {}) {
  return new DurableOp("durableGenerate", {
    label,
    model: opts.model ?? "claude-sonnet-4-5",
    maxCostNanos: opts.maxCostNanos ?? 500_000_000n, // default $0.50 worst-case ceiling
    opts,
  });
}
