// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare `cf` 1.0 GA configuration for the Durable AI Refund Agent Hero Demo
// Run `cf dev` locally or `cf deploy` to ship to Cloudflare Workers + DO SQLite.

import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  name: "premier-ai-approval-agent",
  compatibilityDate: "2026-12-08",
  compatibilityFlags: ["nodejs_compat", "nodejs_als"],
  entrypoint,
  exports: {
    RefundCell: exports.durableObject({ storage: "sqlite" }),
  },
  bindings: {
    REFUND_CELL: bindings.durableObject({ className: "RefundCell" }),
  },
});
