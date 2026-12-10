// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/vite - compiles `*.cell.ts` files in server builds and keeps them out of browser bundles.

import type { Plugin } from "vite";
import { compileFile } from "@premierdev/cli";

const CELL_FILE_RE = /\.(cell|durable)\.ts$/;

/**
 * - In a server environment a cell file becomes what `premier compile` emits for it: the `switch ($f.$pc)` state
 *   machines plus the file's own imports and helpers.
 * - In a client environment it becomes a module that exports only `{ name }` for each workflow, so neither the
 *   workflow body nor anything the file imports can reach a browser bundle.
 * The compiler reads the file from disk, so what an earlier plugin did to its source is not seen.
 */
export function premierVitePlugin(): Plugin {
  return {
    name: "premier-vite",
    // Ahead of Vite's own TypeScript transform, which then strips the types the compiler passes through.
    enforce: "pre",
    transform(_code, id, options) {
      const file = id.split("?")[0];
      if (!CELL_FILE_RE.test(file)) return null;
      const compiled = compileFile(file);
      if (!compiled.ok) {
        const msg = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ");
        throw new Error(`Premier compile failed for ${file}: ${msg}`);
      }
      // Vite 6 and later name the environment; without one the only signal is the ssr flag.
      const consumer = this.environment?.config.consumer ?? (options?.ssr ? "server" : "client");
      if (consumer === "client") {
        const fns = (compiled.data.functions as Array<{ export_name: string; durable_name: string }>) ?? [];
        const stubs = fns.map((f) => `export const ${f.export_name} = Object.freeze({ name: ${JSON.stringify(f.durable_name)} });`);
        return { code: stubs.join("\n") + "\n", map: null };
      }
      return { code: String(compiled.data.jsCode ?? ""), map: null };
    },
  };
}
