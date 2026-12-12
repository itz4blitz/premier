// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/vite - compiles `*.cell.ts` files in server builds and keeps them out of browser bundles.

import fs from "node:fs";
import { normalizePath, type Plugin } from "vite";
import { compileFile } from "@premierdev/cli";

const CELL_FILE_RE = /\.(cell|durable)\.ts$/;
// Vite's queries that ask for the file as something other than its module: its source as a string, a URL to the file
// as an asset, or a worker built from it. Each would put the workflow's source in a browser bundle, so they are refused.
// Every other query (`?v=`, say) is compiled like a plain import.
const AS_ASSET_RE = /[?&](raw|url|worker|sharedworker)\b/;
// `export const X = <string, number, boolean or null>` on its own line of the compiled module, with or without `;`.
// shortcut: with `preserveClientLiterals`, only literal constants survive into a client stub; any other export still fails the client build,
// which is safer than shipping code that may reach server imports.
const LITERAL_EXPORT_RE = /^export const [A-Za-z_$][\w$]*(?:\s*:\s*[\w ]+)?\s*=\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|-?\d[\d_]*(?:\.\d+)?n?|true|false|null)(?: as const)?[ \t]*;?[ \t]*$/gm;

export interface PremierVitePluginOptions {
  /** `"auto"` (default) follows the Vite environment. `"server"` and `"client"` force one output for every cell file. */
  mode?: "auto" | "server" | "client";
  /**
   * Also copy the cell file's literal constants into client stubs (default `false`). Their values ship to the browser,
   * so a hardcoded secret exported from a cell file would be published.
   */
  preserveClientLiterals?: boolean;
}

/**
 * - In a server environment a cell file becomes what `premier compile` emits for it: the `switch ($f.$pc)` state
 *   machines plus the file's own imports and helpers.
 * - In a client environment it becomes a module that exports `{ name }` for each workflow (plus the file's literal
 *   constants with `preserveClientLiterals`), so neither the workflow body nor anything the file imports can reach a
 *   browser bundle.
 * - `?raw`, `?url`, `?worker` and `?sharedworker` imports of a cell file fail the build.
 * The compiler reads the file from disk, so what an earlier plugin did to its source is not seen.
 */
export function premierVitePlugin({ mode = "auto", preserveClientLiterals = false }: PremierVitePluginOptions = {}): Plugin {
  const stamp = (name: string) => fs.existsSync(name) && fs.readFileSync(name, "utf8");
  const cache = new Map<string, { files: Map<string, ReturnType<typeof stamp>>; compiled: ReturnType<typeof compileFile> }>();

  return {
    name: "premier-vite",
    // Ahead of Vite's own TypeScript transform, which then strips the types the compiler passes through.
    enforce: "pre",
    handleHotUpdate({ file, modules, server }) {
      const affected = new Set(modules);
      for (const [cell, entry] of cache) {
        if (!entry.files.has(normalizePath(file))) continue;
        cache.delete(cell);
        for (const mod of server?.moduleGraph.getModulesByFile(cell) ?? []) affected.add(mod);
      }
      if (affected.size) return [...affected];
    },
    transform(_code, id, options) {
      const file = normalizePath(id.split("?")[0]);
      if (!CELL_FILE_RE.test(file)) return null;
      if (AS_ASSET_RE.test(id)) {
        this.error({
          id: file,
          message: `${id} would put its workflow source in the bundle.`,
        });
      }
      // The compiler sees dependencies that type erasure and client stubs hide from Vite.
      let entry = cache.get(file);
      if (!entry || [...entry.files].some(([name, source]) => stamp(name) !== source)) {
        const compiled = compileFile(file);
        const files = new Map([file, ...(compiled.data?.dependencies ?? [])].map(name => [normalizePath(name), stamp(name)]));
        entry = { files, compiled };
        cache.set(file, entry);
      }
      for (const [name] of entry.files) if (name !== file) this.addWatchFile?.(name);
      const { ok, data, diagnostics } = entry.compiled;
      if (!ok) {
        const first = diagnostics[0]?.start;
        // The compiler counts lines from 0, Rollup from 1; both count columns from 0.
        const loc = first?.line != null ? { file, line: first.line + 1, column: first.col_utf16 ?? 0 } : undefined;
        const msg = diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ");
        this.error({ id: file, loc, message: msg });
      }
      const code = data.jsCode!;
      // Vite 6 and later name the environment; without one the only signal is the ssr flag.
      const consumer = mode !== "auto" ? mode : (this.environment?.config.consumer ?? (options?.ssr ? "server" : "client"));
      if (consumer === "client") {
        const fns = data.functions as Array<{ export_name: string; durable_name: string }>;
        const stubs = fns.map((f) => `export const ${f.export_name} = Object.freeze({ name: ${JSON.stringify(f.durable_name)} });`);
        return { code: [...stubs, ...((preserveClientLiterals && code.match(LITERAL_EXPORT_RE)) || [])].join("\n") + "\n", map: null };
      }
      return { code, map: data.sourceMap };
    },
  };
}
