// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare configuration (`cf` 1.0) for the refund agent example: `cf dev` to run it locally, `cf deploy` to ship it.
// RPC callers sign with the `PREMIER_RPC_KEY` secret (`cf secret put PREMIER_RPC_KEY`).

import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const name = "premier-ai-approval-agent";

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    exports: {
      RefundCell: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      REFUND_CELL: bindings.durableObject({ worker: name, exportName: "RefundCell" }),
    },
  },
});
