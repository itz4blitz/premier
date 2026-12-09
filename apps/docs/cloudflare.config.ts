// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare `cf` 1.0 GA config for premier.dev (Workers Static Assets + Live RefundCell DO)

import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "../../examples/ai-approval-agent/src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  name: "premier-dev",
  compatibilityDate: "2026-12-08",
  compatibilityFlags: ["nodejs_compat", "nodejs_als"],
  entrypoint,
  assets: {
    directory: "./dist",
    binding: "ASSETS",
  },
  exports: {
    RefundCell: exports.durableObject({ storage: "sqlite" }),
  },
  bindings: {
    REFUND_CELL: bindings.durableObject({ className: "RefundCell" }),
  },
});
