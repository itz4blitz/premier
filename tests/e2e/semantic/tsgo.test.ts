// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const cli = path.resolve(import.meta.dirname, "../../../packages/cli/src/cli.ts");

test("TypeScript 7 checks native project boundaries, package exports and diagnostics", () => {
  // Keep deliberately broken fixture projects out of source scans and release staging.
  const scratch = path.join(import.meta.dirname, "target");
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "case-"));
  try {
    const write = (name: string, text: string) => fs.writeFileSync(path.join(root, name), text);
    function run(status: number, ...args: string[]) {
      const child = spawnSync(process.execPath, [cli, ...args, "--json"], {
        cwd: root, encoding: "utf8", windowsHide: true, timeout: 45_000,
      });
      assert.equal(child.status, status, child.error?.message ?? child.stdout + child.stderr);
      return JSON.parse(child.stdout);
    }
    fs.mkdirSync(path.join(root, "node_modules/@example/shipping/types"), { recursive: true });
    write("node_modules/@example/shipping/package.json", JSON.stringify({
      name: "@example/shipping", exports: { "./model": { types: "./types/model.d.ts" } },
    }));
    write("node_modules/@example/shipping/types/model.d.ts", "export interface Shipment { tag: string }");
    write("tsconfig.json", JSON.stringify({
      compilerOptions: { strict: true, module: "ESNext", moduleResolution: "bundler", types: [], paths: { "@example/models": ["./barrel.ts"] } },
      include: ["*.ts"],
    }));
    write("barrel.ts", 'export type { Shipment } from "@example/shipping/model";');
    write("globals.d.ts", `declare function identity<T>(value:T): T;
    declare const premier: { durable(
      opts: { name: string },
      run: (ctx: { sleep(id:string, value:string): Promise<void> }, input: any) => Promise<string>
    ): unknown };`);
    const source = `// 🚚
import type { Shipment } from "@example/models";
export const Ship = premier.durable({ name: "ship" }, async (ctx, req: Shipment) => {
  await ctx.sleep("pause", "1s");
  return req.tag;
});`;
    const file = "ship.cell.ts";
    write("local.ts", "export interface Shipment { tag: string }");
    write(file, source.replace("@example/models", "./local"));
    const local = run(0, "compile", file, "--strict");
    const checked = run(0, "compile", file, "--tsconfig", "tsconfig.json", "--strict");
    assert.deepEqual(checked.data.functions, local.data.functions);
    assert.equal(checked.data.jsCode, local.data.jsCode);
    const generic = source.replace("await ctx.sleep", "const tag = identity(req.tag); await ctx.sleep").replace("return req.tag;", "return tag;");
    write(file, generic);
    run(0, "check", file, "--tsconfig", "tsconfig.json", "--strict");
    const span = (fragment: string) => {
      const start = Buffer.from(generic).indexOf(fragment);
      return { file, start, end: start + Buffer.byteLength(fragment) };
    };
    const queries = [
      [0, 1, "getTypeAtPosition", span("identity(req.tag)")],
      [0, 2, "getSymbolAtPosition", span("Shipment")],
      [0, 3, "getModuleExports", { file }],
    ];
    const bridge = spawnSync(process.execPath, [path.join(path.dirname(cli), "tsgo-bridge.ts"), "tsconfig.json"], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 45_000,
      input: queries.map(query => JSON.stringify(query)).join("\n") + "\n",
    });
    assert.equal(bridge.status, 0, bridge.error?.message ?? bridge.stderr);
    const [type, symbol, exports] = bridge.stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(type[3]?.typeString, "string", JSON.stringify(type));
    assert.equal(symbol[3]?.name, "Shipment", JSON.stringify(symbol));
    assert.equal(path.basename(symbol[3].file), "model.d.ts");
    assert.equal(exports[3]?.[0]?.name, "Ship", JSON.stringify(exports));
    write(file, source);
    const native = run(0, "compile", file, "--tsconfig", "tsconfig.json", "--strict");
    assert.deepEqual(native.data.dependencies.map((p: string) => path.basename(p)).sort(), ["barrel.ts", "model.d.ts"]);
    const oldLock = run(0, "lock-gen", file, "--tsconfig", "tsconfig.json", "-o", "types.lock").data.lockfile;
    write("worker.ts", "export {};");
    write("premier.config.json", JSON.stringify({
      appId: "shipping", typeOracle: { mode: "tsgo-ipc", strictLocks: true },
      cells: [{ className: "Shipping", binding: "SHIPPING", entry: file }],
    }));
    run(0, "build");
    const artifact = path.join(root, ".premier/generated/Shipping.compiled.ts");
    const previous = fs.readFileSync(artifact, "utf8");
    write("node_modules/@example/shipping/types/model.d.ts", "export interface Shipment { tag: string; note: string }");
    const newLock = run(0, "lock-gen", file, "--tsconfig", "tsconfig.json").data.lockfile;
    assert.notEqual(newLock.workflows.ship.paramsHash, oldLock.workflows.ship.paramsHash);
    run(3, "build");
    write("node_modules/@example/shipping/types/model.d.ts", "export interface Shipment { tag: string; stream: ReadableStream }");
    const blocked = run(1, "check", file, "--tsconfig", "tsconfig.json");
    assert.ok(blocked.diagnostics.some((d: { code: string }) => d.code === "PREMIER_E301"));
    write(file, source.replace("req.tag", "req.missing"));
    const diagnostic = run(1, "check", file, "--tsconfig", "tsconfig.json");
    assert.equal(diagnostic.diagnostics[0].code, "TS2339");
    assert.match(diagnostic.diagnostics[0].message, /missing/);
    write("premier.config.json", JSON.stringify({
      appId: "shipping", typeOracle: { mode: "tsgo-ipc" },
      cells: [{ className: "Shipping", binding: "SHIPPING", entry: file }],
    }));
    const build = run(2, "build");
    assert.equal(build.diagnostics[0].code, "TS2339");
    assert.equal(fs.readFileSync(artifact, "utf8"), previous);
    const unavailable = run(2, "compile", file, "--tsconfig", "absent.json");
    assert.equal(unavailable.diagnostics[0].code, "PREMIER_E_TYPE_ORACLE");
    assert.match(unavailable.diagnostics[0].message, /Missing tsconfig/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
