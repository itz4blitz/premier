// SPDX-License-Identifier: MIT OR Apache-2.0
// The plugin inside real Vite builds of a small fixture: what a browser bundle and a server bundle end up containing.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, createBuilder, createServer, normalizePath, type Rollup } from "vite";
import { premierVitePlugin } from "../src/index.ts";

const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "premier-vite-")));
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

test("literal constants reach a client bundle only with preserveClientLiterals", async () => {
  fs.writeFileSync(path.join(TMP, "secret.cell.ts"), `export const WEBHOOK_SECRET = "sk_live_LEAK_MARKER";\nexport const Job = premier.durable({ name: "secret" }, async (ctx) => await ctx.step("a", () => 1));\n`);
  fs.writeFileSync(path.join(TMP, "secret-entry.ts"), `import * as cell from "./secret.cell.ts";\ndocument.title = JSON.stringify(cell);\n`);
  const options = { build: { write: false, minify: false, rollupOptions: { input: path.join(TMP, "secret-entry.ts") } } };
  assert.doesNotMatch(await bundle(options), /sk_live_LEAK_MARKER/);
  assert.match(await bundle({ ...options, plugins: [premierVitePlugin({ preserveClientLiterals: true })] }), /sk_live_LEAK_MARKER/);
});

test("a server build gets the compiled state machine, with the cell file's own imports bundled", async () => {
  const code = await bundle({ build: { write: false, minify: false, ssr: path.join(TMP, "server-entry.ts"), rollupOptions: { external: [/^@premierdev\//] } } });
  assert.match(code, /switch \(\$f\.\$pc\)/);
  for (const kept of ["SERVER_ONLY_MARKER", "HELPER_MARKER", "STRIPE_KEY", "refund-agent"]) assert.ok(code.includes(kept), `"${kept}" belongs in the server bundle`);
  assert.doesNotMatch(code, /interface RefundInput|TAG: string/, "the TypeScript the compiler passes through is stripped by Vite");
});

test("one Vite application build isolates client stubs from the worker and cell state machines", async () => {
  const names = ["client", "worker", "cell"] as const;
  const outputs = new Map<string, { code: string; artifacts: string; modules: string[] }>();
  const environment = (name: typeof names[number]) => {
    const input = path.join(TMP, `entry-${name}.ts`);
    fs.writeFileSync(input, `export { Refund } from "./refund.cell.ts"; export const role = "${name}-entry";`);
    return {
      consumer: name === "client" ? "client" as const : "server" as const,
      build: {
        write: false, minify: false, sourcemap: true,
        rollupOptions: { input, preserveEntrySignatures: "strict" as const, external: [/^@premierdev\//] },
      },
    };
  };
  const app = await createBuilder({
    root: TMP, configFile: false, logLevel: "silent",
    plugins: [premierVitePlugin(), {
      name: "collect-premier-test-output",
      generateBundle(_options, bundle) {
        const files = Object.values(bundle);
        const chunks = files.filter(file => file.type === "chunk");
        const entry = chunks.find(file => file.isEntry);
        assert.ok(entry, this.environment.name);
        outputs.set(this.environment.name, {
          code: entry.code,
          artifacts: files.map(file => file.type === "chunk"
            ? file.code + JSON.stringify(file.map)
            : Buffer.from(file.source).toString("utf8")).join("\n"),
          modules: chunks.flatMap(file => Object.keys(file.modules)),
        });
      },
    }],
    environments: { client: environment("client"), worker: environment("worker"), cell: environment("cell") },
    builder: {
      sharedPlugins: true,
      async buildApp(builder) {
        // All three transforms share a compiler cache. Start with server code so a cached
        // compilation must still pass through the client stub projection.
        for (const name of ["worker", "client", "cell"]) await builder.build(builder.environments[name]);
      },
    },
  });
  await app.buildApp();
  assert.deepEqual([...outputs.keys()].sort(), [...names].sort());
  const browser = outputs.get("client")!;
  assert.doesNotMatch(browser.artifacts, /SERVER_ONLY_MARKER|HELPER_MARKER|STRIPE_KEY|hold-funds|\$pc|@premierdev\/core|server-helper/);
  assert.ok(!browser.modules.some(id => id.includes("server-helper")));
  const client = await import("data:text/javascript;base64," + Buffer.from(browser.code).toString("base64"));
  assert.equal(client.role, "client-entry");
  assert.deepEqual(client.Refund, { name: "refund-agent" });
  assert.ok(Object.isFrozen(client.Refund));
  for (const name of ["worker", "cell"]) {
    const server = outputs.get(name)!;
    assert.ok(server.modules.some(id => id.endsWith("server-helper.ts")), name);
    assert.match(server.code, /switch\s*\(\$f\.\$pc\)/);
    for (const marker of [`${name}-entry`, "SERVER_ONLY_MARKER", "HELPER_MARKER", "STRIPE_KEY", "hold-funds", "refund-agent"]) {
      assert.ok(server.code.includes(marker), `${name} lost ${marker}`);
    }
  }
});

test("a cell file the compiler refuses fails the build with its diagnostic, located for the error overlay", async () => {
  type Diagnostic = { id?: string; loc?: { file?: string; line: number; column: number } };
  const bad = path.join(TMP, "bad.cell.ts");
  fs.writeFileSync(bad, `export const Bad = premier.durable({ name: "bad" }, async (ctx) => {\n  return Math.random();\n});\n`);
  fs.writeFileSync(path.join(TMP, "bad-entry.ts"), `export { Bad } from "./bad.cell.ts";\n`);
  for (const buildOptions of [{ ssr: path.join(TMP, "bad-entry.ts") }, { rollupOptions: { input: path.join(TMP, "bad-entry.ts") } }]) {
    await assert.rejects(
      () => bundle({ build: { write: false, ...buildOptions } }),
      (err: Diagnostic & { message: string; errors?: Diagnostic[] }) => {
        assert.match(err.message, /PREMIER_E243/);
        // Rolldown wraps plugin diagnostics in an aggregate error. Rollup throws the diagnostic directly.
        const diagnostic = err.errors?.[0] ?? err;
        assert.equal(fs.realpathSync.native(diagnostic.id ?? diagnostic.loc?.file ?? ""), bad);
        assert.equal(diagnostic.loc?.line, 2, "the bundler counts lines from 1");
        assert.equal(diagnostic.loc?.column, 9, "the column of Math.random");
        return true;
      },
    );
  }
});

test("a ?raw, ?url or ?worker import of a cell file fails a real build instead of bundling its source", async () => {
  for (const query of ["raw", "url", "worker", "sharedworker", "worker&inline"]) {
    const entry = path.join(TMP, `asset-${query}-entry.ts`);
    fs.writeFileSync(entry, `import src from "./refund.cell.ts?${query}";\ndocument.title = String(src);\n`);
    await assert.rejects(() => bundle({ build: { write: false, rollupOptions: { input: entry } } }), /would put its workflow source in the bundle/, query);
  }
});

// The hook on its own, as Vite calls it, for what a production build does not reach.
const context = { error: (e: { message: string }) => { throw Object.assign(new Error(e.message), e); } };
const transform = (plugin: ReturnType<typeof premierVitePlugin>, id: string, ssr = true) =>
  (plugin.transform as (this: object, code: string, id: string, options: { ssr: boolean }) => { code: string; map: unknown } | null).call(context, "", id, { ssr });

test("?raw, ?url and ?worker imports of a cell file are refused; any other query is still compiled", () => {
  const file = path.join(TMP, "refund.cell.ts");
  const plugin = premierVitePlugin();
  for (const query of ["raw", "url", "worker", "sharedworker", "worker&inline", "v=1&raw"]) assert.throws(() => transform(plugin, `${file}?${query}`), /would put its workflow source/, query);
  assert.equal(transform(plugin, `${path.join(TMP, "server-helper.ts")}?raw`), null, "other files are not the plugin's business");
  assert.doesNotMatch(transform(plugin, `${file}?v=abc123`, false)!.code, /SERVER_ONLY_MARKER|server-helper/);
});

test("mode forces the server or client output whatever the environment says", () => {
  const file = path.join(TMP, "refund.cell.ts");
  assert.match(transform(premierVitePlugin({ mode: "server" }), file, false)!.code, /switch \(\$f\.\$pc\)/);
  assert.doesNotMatch(transform(premierVitePlugin({ mode: "client" }), file, true)!.code, /\$pc/);
});

test("a client stub omits literal constants unless preserveClientLiterals, and never reaches server code", () => {
  const file = path.join(TMP, "consts.cell.ts");
  fs.writeFileSync(
    file,
    `import { premier } from "@premierdev/core";
import { helper } from "./server-helper.ts";
export const EVENT = "manager-approval";
export const LIMIT: number = 5_000;
export const NO_SEMI = "kept"
export const WEBHOOK_SECRET = "sk_live_LEAK_MARKER";
export const derived = helper(null, "SERVER_ONLY_MARKER", "x");
export const Job = premier.durable({ name: "consts" }, async (ctx) => await ctx.step("a", () => 1));
`,
  );
  assert.equal(transform(premierVitePlugin(), file, false)!.code, 'export const Job = Object.freeze({ name: "consts" });\n');
  const { code } = transform(premierVitePlugin({ preserveClientLiterals: true }), file, false)!;
  assert.match(code, /export const WEBHOOK_SECRET = "sk_live_LEAK_MARKER";/);
  assert.match(code, /export const EVENT = "manager-approval";/);
  assert.match(code, /export const LIMIT: number = 5_000;/);
  assert.match(code, /export const NO_SEMI = "kept"\n/, "a literal without a semicolon is kept");
  assert.match(code, /export const Job = Object\.freeze\(\{ name: "consts" \}\);/);
  assert.doesNotMatch(code, /derived|helper|SERVER_ONLY_MARKER|import/);
});

test("an unchanged cell file is compiled once", () => {
  const file = path.join(TMP, "cached.cell.ts");
  const source = `export const Job = premier.durable({ name: "cached" }, async (ctx) => await ctx.step("a", () => 1));\n`;
  fs.writeFileSync(file, source);
  const plugin = premierVitePlugin();
  const first = transform(plugin, file)!.code;
  const before = process.env.PREMIER_COMPILE_BIN;
  process.env.PREMIER_COMPILE_BIN = process.execPath; // a compiler run from here on would fail
  try {
    assert.equal(transform(plugin, file)!.code, first);
    assert.equal(transform(plugin, file, false)!.code.includes('"cached"'), true);
    fs.writeFileSync(file, source + "// changed\n");
    assert.throws(() => transform(plugin, file));
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
});

test("a hot update of a cell file drops its compiled copy, even when its size and mtime look unchanged", () => {
  const file = path.join(TMP, "hot.cell.ts");
  fs.writeFileSync(file, `export const Job = premier.durable({ name: "hot" }, async (ctx) => await ctx.step("a", () => 1));\n`);
  const plugin = premierVitePlugin();
  transform(plugin, file);
  const hot = plugin.handleHotUpdate as (ctx: { file: string }) => void;
  const before = process.env.PREMIER_COMPILE_BIN;
  process.env.PREMIER_COMPILE_BIN = process.execPath; // a compiler run from here on would fail
  try {
    hot({ file: path.join(TMP, "server-helper.ts") });
    assert.doesNotThrow(() => transform(plugin, file), "another file's update keeps the cache");
    hot({ file });
    assert.throws(() => transform(plugin, file), "the next transform compiles again");
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
});

test("local changes refresh compiler diagnostics through type-only barrel imports without HMR", () => {
  const file = path.join(TMP, "shipment.cell.ts");
  const types = path.join(TMP, "shipment.types.ts");
  fs.writeFileSync(types, "export interface Shipment { tag: string }");
  fs.writeFileSync(path.join(TMP, "barrel.ts"), 'export type { Shipment } from "./shipment.types.js";');
  fs.writeFileSync(file, `import type { Shipment } from "./barrel";
    export const Ship = premier.durable({ name: "ship" }, async (ctx, req: Shipment) => {
      await ctx.sleep("pause", "1s");
      return req.tag;
    });`);
  const plugin = premierVitePlugin();
  transform(plugin, file);
  fs.writeFileSync(types, "export interface Shipment { tag: string; stream: ReadableStream }");
  assert.throws(() => transform(plugin, file), /PREMIER_E301/);
  fs.writeFileSync(types, "export interface Shipment { tag: string }");
  assert.doesNotThrow(() => transform(plugin, file));
});

test("Vite receives just the affected cells for erased type and transitive helper edits", async () => {
  const plugin = premierVitePlugin();
  const cell = path.join(TMP, "refresh.cell.ts");
  const other = path.join(TMP, "independent.cell.ts");
  const types = path.join(TMP, "refresh.types.ts");
  const helper = path.join(TMP, "nested.ts");
  fs.writeFileSync(types, "export interface Request { tag: string }");
  fs.writeFileSync(helper, 'export const helper = () => "ok";');
  fs.writeFileSync(path.join(TMP, "outer.ts"), 'export { helper } from "./nested.ts";');
  fs.writeFileSync(cell, `import type { Request } from "./refresh.types.ts";
    import { helper } from "./outer";
    export const Job = premier.durable({ name: "refresh" }, async (ctx, req: Request) => {
      await ctx.step("send", () => helper());
      return req.tag;
    });`);
  fs.writeFileSync(other, 'export const Other = premier.durable({ name: "independent" }, async () => 42);');
  const server = await createServer({ root: TMP, configFile: false, logLevel: "silent", plugins: [plugin],
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
  try {
    await server.transformRequest("/refresh.cell.ts");
    await server.transformRequest("/independent.cell.ts");
    const hot = plugin.handleHotUpdate as (ctx: object) => Array<{ file: string }> | undefined;
    const original = { file: normalizePath(helper) };
    for (const file of [types, helper]) {
      const modules = hot({ server, file: normalizePath(file), modules: [original] });
      assert.deepEqual(modules?.map((m) => m.file), [original.file, normalizePath(cell)]);
      transform(plugin, cell);
    }
    assert.equal(hot({ server, file: normalizePath(path.join(TMP, "nothing.ts")), modules: [] }), undefined);
  } finally {
    await server.close();
  }
});
