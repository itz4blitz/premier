// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare `cf` 1.0 configuration for demo.premier.dev (SQLite Durable Object live demo).

import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const name = "premier-demo";

export default defineConfig({
  worker: {
    name,
    entrypoint,
    domains: ["demo.premier.dev"],
    assets: { htmlHandling: "none", notFoundHandling: "none" },
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    exports: {
      DemoCell: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DEMO_CELL: bindings.durableObject({ worker: name, exportName: "DemoCell" }),
    },
    observability: {
      enabled: true,
    },
  },
});
