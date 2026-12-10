// SPDX-License-Identifier: MIT OR Apache-2.0
// Wrangler build configuration for `cf` 1.0 static asset bundling of apps/docs/dist

import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  assetsDirectory: "./dist",
});
