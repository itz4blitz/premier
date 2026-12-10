// SPDX-License-Identifier: MIT OR Apache-2.0
// The plugin inside real Vite builds of a small fixture: what a browser bundle and a server bundle end up containing.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, type Rollup } from "vite";
import { premierVitePlugin } from "../src/index.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "premier-vite-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

fs.writeFileSync(
  path.join(TMP, "refund.cell.ts"),
  `import { premier } from "@premierdev/core";
import { helper } from "./server-helper.ts";

export interface RefundInput { orderId: string }
const TAG: string = "SERVER_ONLY_MARKER";

export const Refund = premier.durable({ name: "refund-agent" }, async (ctx, req: RefundInput) => {
  const key = ctx.secret("STRIPE_KEY");
  const hold = await ctx.step("hold-funds", ({ secret }) => helper(secret(key), TAG, req.orderId));
  return { holdId: hold };
});
`,
);
fs.writeFileSync(path.join(TMP, "server-helper.ts"), `export const helper = (key: unknown, tag: string, id: string): string => tag + id + typeof key + "HELPER_MARKER";\n`);
fs.writeFileSync(path.join(TMP, "client-entry.ts"), `import { Refund } from "./refund.cell.ts";\ndocument.title = "start " + Refund.name;\n`);
fs.writeFileSync(path.join(TMP, "server-entry.ts"), `export { Refund } from "./refund.cell.ts";\n`);

async function bundle(options: Parameters<typeof build>[0]): Promise<string> {
  const out = (await build({ root: TMP, configFile: false, logLevel: "silent", plugins: [premierVitePlugin()], ...options })) as Rollup.RollupOutput | Rollup.RollupOutput[];
  return [out]
    .flat()
    .flatMap((o) => o.output)
    .map((chunk) => (chunk.type === "chunk" ? chunk.code : String(chunk.source)))
    .join("\n");
}

test("a client build gets the workflow's name and none of the cell file, nor anything the cell file imports", async () => {
  const code = await bundle({ build: { write: false, minify: false, rollupOptions: { input: path.join(TMP, "client-entry.ts"), external: [/^@premierdev\//] } } });
  assert.match(code, /refund-agent/, "the client can name the workflow");
  for (const leaked of ["SERVER_ONLY_MARKER", "HELPER_MARKER", "STRIPE_KEY", "hold-funds", "$pc", "@premierdev/core"]) {
    assert.ok(!code.includes(leaked), `"${leaked}" must not be in a browser bundle`);
  }
});

test("a server build gets the compiled state machine, with the cell file's own imports bundled", async () => {
  const code = await bundle({ build: { write: false, minify: false, ssr: path.join(TMP, "server-entry.ts"), rollupOptions: { external: [/^@premierdev\//] } } });
  assert.match(code, /switch \(\$f\.\$pc\)/);
  for (const kept of ["SERVER_ONLY_MARKER", "HELPER_MARKER", "STRIPE_KEY", "refund-agent"]) assert.ok(code.includes(kept), `"${kept}" belongs in the server bundle`);
  assert.doesNotMatch(code, /interface RefundInput|TAG: string/, "the TypeScript the compiler passes through is stripped by Vite");
});

test("a cell file the compiler refuses fails the build with its diagnostic", async () => {
  fs.writeFileSync(path.join(TMP, "bad.cell.ts"), `export const Bad = premier.durable({ name: "bad" }, async (ctx) => Math.random());\n`);
  fs.writeFileSync(path.join(TMP, "bad-entry.ts"), `export { Bad } from "./bad.cell.ts";\n`);
  for (const buildOptions of [{ ssr: path.join(TMP, "bad-entry.ts") }, { rollupOptions: { input: path.join(TMP, "bad-entry.ts") } }]) {
    await assert.rejects(() => bundle({ build: { write: false, ...buildOptions } }), /PREMIER_E243/);
  }
});
