// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/vite — Vite 8 Environment API 4-tier compiler plugin (`client | worker | cell | container`, ADR-0002)

import { compileFile } from "../../cli/src/index.ts";

export type PremierEnvironment = "client" | "worker" | "cell" | "container";

export interface PremierVitePlugin {
  readonly name: "premier-vite";
  readonly sharedDuringBuild: true;
  config(): {
    environments: Record<PremierEnvironment, { consumer: "client" | "server" }>;
  };
  transform(code: string, id: string, env: PremierEnvironment): { code: string; map: null } | null;
}

const CELL_FILE_RE = /\.(cell|durable)\.ts$/;

/**
 * Vite 8 Environment API plugin coordinating all 4 Premier execution tiers with
 * `sharedDuringBuild: true`:
 * - In `cell` / `worker`: compiles `*.cell.ts` via native Rust `premier-compile` into replay-free `switch ($f.$pc)` state machines.
 * - In `client`: strips all server/secret/SQL code and emits a thin `@premier/client` RPC stub (`<= 15 kB` browser guarantee!).
 */
export function premierVitePlugin({ rpcBaseUrl = "" }: { rpcBaseUrl?: string } = {}): PremierVitePlugin {
  return {
    name: "premier-vite",
    sharedDuringBuild: true,
    config() {
      return {
        environments: {
          client: { consumer: "client" },
          worker: { consumer: "server" },
          cell: { consumer: "server" },
          container: { consumer: "server" },
        },
      };
    },
    transform(_code: string, id: string, env: PremierEnvironment) {
      if (!CELL_FILE_RE.test(id)) return null;
      const compiled = compileFile(id);
      if (!compiled.ok) {
        const msg = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ");
        throw new Error(`Premier compile failed for ${id}: ${msg}`);
      }
      const fns = (compiled.data.functions as Array<{ export_name: string; durable_name: string }>) ?? [];
      if (env === "client") {
        // Browser bundle receives ONLY typed thin RPC stubs — zero server secrets, zero SQLite, zero CBOR!
        const lines = [
          `import { createPremierClient } from "@premier/client";`,
          `const __premierClient = createPremierClient({ baseUrl: ${JSON.stringify(rpcBaseUrl)} });`,
          ...fns.map(
            (f) =>
              `export const ${f.export_name} = Object.freeze({ start: (input) => __premierClient.call(${JSON.stringify(`${f.durable_name}.start`)}, [input]), status: (id) => __premierClient.call(${JSON.stringify(`${f.durable_name}.status`)}, [id]) });`,
          ),
        ];
        return { code: lines.join("\n") + "\n", map: null };
      }
      return { code: String(compiled.data.jsCode ?? ""), map: null };
    },
  };
}
