// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare `cf` 1.0 configuration for premier.dev (Workers Static Assets)

import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "premier-dev",
    compatibilityDate: "2026-12-08",
    domains: ["premier.dev", "www.premier.dev"],
    assets: {
      htmlHandling: "force-trailing-slash",
      notFoundHandling: "404-page",
    },
    observability: {
      enabled: true,
    },
  },
});
