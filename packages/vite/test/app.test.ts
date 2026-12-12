// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createBuilder, createServer, isRunnableDevEnvironment, type Plugin } from "vite";
import { createMockCloudflareDoState, createTestRuntime } from "../../testing/src/index.ts";
import { PremierCellRuntime, type CompiledWorkflow } from "../../runtime/src/index.ts";
import { signRpcRequest } from "../../runtime/src/crypto.ts";
import { premierApp, type PremierAppOptions } from "../src/app.ts";
import { devArchive } from "../src/dev.ts";

const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "premier app ")));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const entries = { client: "ui.ts", worker: "edge.ts", cell: "do.ts", container: "job.ts" };
const durable = (label: string) => `
  import { message } from "./message.ts";
  export const Invoice = premier.durable({ name: "invoice" }, async (ctx) => {
    await ctx.sleep("${label}", "1h");
    return message();
  });
`;

function fixture() {
  const root = fs.mkdtempSync(path.join(temp, "app-"));
  const file = (id: string) => path.join(root, id);
  const write = (id: string, code: string) => fs.writeFileSync(file(id), code);
  write("account.cell.ts", durable("first"));
  write("message.ts", 'export const message = (): string => "SERVER_ONLY";');
  write("ui.ts", 'export { Invoice } from "./account.cell"; export { workflows } from "virtual:premier/rpc-manifest";');
  write("edge.ts", 'export { Invoice } from "./account.cell.ts"; export { containers } from "virtual:premier/container-manifest";');
  write("do.ts", 'export { workflows } from "virtual:premier/cell-registry"; export { ledger } from "virtual:premier/repositories";');
  write("job.ts", 'import { platform } from "node:os"; export const machine = platform();');
  write("ledger.repo.ts", 'export const ledger = "TENANT_ONLY";');
  const options: PremierAppOptions = {
    entries, repositories: ["ledger.repo.ts"],
    project: { appId: "test", containers: [{ name: "job", image: { reference: "CONTAINER_SECRET" } }] },
  };
  const app = async (plugins: Plugin[] = []) => {
    const builder = await createBuilder({
      root, configFile: false, logLevel: "silent", build: { sourcemap: true, minify: false },
      resolve: { alias: {
        "@ui": file("ui.ts"),
        "@premierdev/runtime": path.resolve(import.meta.dirname, "../../runtime/src/index.ts"),
        "@premierdev/client/adapters": path.resolve(import.meta.dirname, "../../client/src/adapters.ts"),
        "@premierdev/client": path.resolve(import.meta.dirname, "../../client/src/index.ts"),
      } }, plugins: [premierApp(options), ...plugins],
    });
    await builder.buildApp();
    return builder;
  };
  return { root, file, write, app, options };
}

test("Vite 8 builds the four roles in order with separate code, maps and registries", async () => {
  const { app, file } = fixture();
  const order: string[] = [];
  await app([{ name: "order", generateBundle() { order.push(this.environment.name); } }]);
  assert.deepEqual(order, ["cell", "container", "worker", "client"]);
  const output = (role: string) => import(pathToFileURL(file("dist/" + role + "/index.mjs")).href);
  const cell = await output("cell");
  assert.equal(cell.ledger, "TENANT_ONLY");
  assert.equal(cell.workflows.length, 1);
  assert.equal(cell.workflows[0].name, "invoice");
  assert.equal((await output("container")).machine, os.platform());
  for (const role of ["client", "worker"]) {
    const bundle = await output(role);
    assert.deepEqual(bundle.Invoice, { name: "invoice" });
    assert.ok(Object.isFrozen(bundle.Invoice));
    if (role === "client") assert.deepEqual(bundle.workflows, [{ name: "invoice" }]);
    else assert.deepEqual(bundle.containers, [{ name: "job" }]);
    const dir = file("dist/" + role);
    for (const artifact of fs.readdirSync(dir)) {
      assert.doesNotMatch(fs.readFileSync(path.join(dir, artifact), "utf8"), /SERVER_ONLY|CONTAINER_SECRET|TENANT_ONLY|\$pc|message\.ts|ctx\.sleep/);
    }
  }
});

test("placement fails before any output, including through helpers, aliases and dynamic imports", async () => {
  for (const [name, code] of [
    ["message.ts", 'export const message = () => import("@ui");'],
    ["edge.ts", 'export * from "./job.ts";'],
    ["ui.ts", 'export * from "virtual:premier/cell-registry";'],
    ["ui.ts", 'export * from "./ledger.repo.ts";'],
    ["ui.ts", 'export { default } from "./account.cell.ts?raw";'],
    ["ui.ts", 'export { default } from "./account.cell.ts?url";'],
    ["ui.ts", 'export const src = new URL("./account.cell.ts", import.meta.url);'],
    ["ui.ts", 'export const hidden = premier.durable({ name: "hidden" }, async () => 1);'],
    ["ui.ts", 'export * from "node:fs";'],
  ]) {
    const { app, write, file } = fixture();
    write(name, code);
    await assert.rejects(() => app(), /PREMIER_E401/, name);
    assert.equal(fs.existsSync(file("dist")), false);
  }
});

test("failed revisions keep the previous lock and active plans, and retirement requires host evidence", async () => {
  const { root, file } = fixture();
  const state = ".premier/state/v3/";
  const lock = () => fs.readFileSync(file(state + "dev-lock.json"), "utf8");
  const plans = (replayPlanHash: string) => [{ name: "invoice", replayPlanHash }];
  const archive = devArchive(root, { maxPinnedDevRevisions: 1 });
  await archive.replace("first", plans("a"));
  await archive.replace("second", plans("b"));
  const prior = lock();
  await assert.rejects(() => archive.replace("third", plans("c")), /maxPinnedDevRevisions/);
  assert.equal(lock(), prior);
  const restarted = devArchive(root, { maxPinnedDevRevisions: 1, isVersionActive: (_name, hash) => hash === "b" });
  await restarted.replace("third", plans("c"));
  const current = JSON.parse(lock());
  assert.deepEqual(current.retained, [JSON.parse(prior).active]);
  fs.writeFileSync(file(state + "bundles/" + current.retained[0].hash + "/cell.mjs"), "corrupt");
  await assert.rejects(() => restarted.replace("fourth", plans("d")), /Corrupt Premier dev revision/);
  assert.deepEqual(JSON.parse(lock()), current);
});

test("compiler and strict lock failures stop all four builds", async () => {
  const { app, options, write, file } = fixture();
  options.project!.typeOracle = { strictLocks: true };
  await assert.rejects(() => app(), /Missing types.lock/);
  assert.equal(fs.existsSync(file("dist")), false);
  options.project!.typeOracle = undefined;
  write("account.cell.ts", 'export const Bad = premier.durable({name:"bad"}, async () => Math.random());');
  await assert.rejects(() => app(), /PREMIER_E243/);
  assert.equal(fs.existsSync(file("dist")), false);
});

test("Vite HMR pins the old executable and its imports across server and SQLite host restarts", { timeout: 20_000 }, async t => {
  const { root, options, write, file } = fixture();
  let update = Promise.withResolvers<void>();
  const start = () => createServer({
    root, configFile: false, logLevel: "silent", server: { middlewareMode: true, watch: null, ws: false },
    plugins: [premierApp(options), {
      name: "observe-premier-update",
      hotUpdate() { if (this.environment.name === "cell") update.resolve(); },
    }],
  });
  let server = await start();
  t.after(() => server.close());
  async function registry() {
    const cell = server.environments.cell;
    assert.ok(isRunnableDevEnvironment(cell));
    const loaded = await cell.runner.import<{ workflows: CompiledWorkflow[] }>("virtual:premier/cell-registry");
    return loaded.workflows;
  }
  async function change(name: string, source: string) {
    update = Promise.withResolvers<void>();
    write(name, source);
    server.watcher.emit("change", file(name));
    await update.promise;
  }
  const state = ".premier/state/v3/";
  const lock = () => JSON.parse(fs.readFileSync(file(state + "dev-lock.json"), "utf8"));
  write(state + "domain-data", "untouched");
  const initial = lock();
  await change("edge.ts", 'export const ttl = 100;');
  assert.deepEqual(lock(), initial);
  const [first] = await registry();
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const parked = await rt.start(first, {});
  assert.equal(parked.status()?.status, "RUNNING");
  await change("message.ts", 'export const message = () => "COMPATIBLE";');
  const compatible = lock();
  assert.notEqual(compatible.active.hash, initial.active.hash);
  assert.deepEqual(compatible.retained, []);
  await change("account.cell.ts", durable("different"));
  assert.deepEqual(lock().retained, [compatible.active]);
  await change("message.ts", 'export const message = () => "NEW";');
  assert.deepEqual(lock().retained, [compatible.active]);
  await server.close();
  server = await start();
  const versions = await registry();
  assert.equal(versions.length, 2);
  const cold = new PremierCellRuntime({ storage: rt.storage, clock: { now: () => rt.clock.now() + 3_600_000 } });
  for (const workflow of versions) cold.registerVersion(workflow);
  await cold.alarm();
  assert.equal(await parked.result(), "COMPATIBLE");
  assert.notEqual(cold.workflows.get("invoice")!.replayPlanHash, first.replayPlanHash);
  const fresh = await rt.start(versions.at(-1)!, {});
  await rt.clock.advance("1h");
  assert.equal(await fresh.result(), "NEW");
  assert.equal(fs.readFileSync(file(state + "domain-data"), "utf8"), "untouched");
});

test("the built browser adapter reaches the signed Worker and a SQLite cell through the generated registry", async t => {
  const { write, file, app } = fixture();
  write("ui.ts", [
    'import { Invoice } from "./account.cell.ts";',
    'import { createWorkflowClient } from "@premierdev/client/adapters";',
    'import { createPremierClient } from "@premierdev/client";',
    'export const bind = options => createWorkflowClient(createPremierClient(options), Invoice);',
  ].join("\n"));
  write("edge.ts", [
    'import { createPremierWorkerHandler } from "@premierdev/runtime";',
    'export const edge = options => createPremierWorkerHandler({ cellBindingName: "CELL", ...options });',
  ].join("\n"));
  write("do.ts", [
    'import { workflows } from "virtual:premier/cell-registry";',
    'import { createPremierCellClass } from "@premierdev/runtime";',
    'export const bind = options => createPremierCellClass({ workflows, ...options });',
  ].join("\n"));
  await app();
  const output = (role: string) => import(pathToFileURL(file("dist/" + role + "/index.mjs")).href);
  const state = createMockCloudflareDoState("cell-a");
  t.after(() => state.close());
  let now = Date.now();
  const rpcKeyRing = { activeKid: "test", keys: { test: crypto.randomUUID() } };
  const config = { rpcKeyRing, clock: { now: () => now } };
  const Cell = (await output("cell")).bind(config);
  const edge = (await output("worker")).edge(config);
  const env = { CELL: { idFromName: (name: string) => name, get: () => new Cell(state, {}) } };
  const baseUrl = "https://fixture.invalid";
  const fetch = (url: string, init: RequestInit) => edge.fetch(new Request(url, init), env);
  const ui = await output("client");
  await assert.rejects(ui.bind({ baseUrl, fetch }).get("unsigned").start({}), /auth|signature|signed/i);
  const handle = ui.bind({
    baseUrl, fetch, headers: ({ body }: { body: string }) => signRpcRequest({
      method: "POST", pathname: "/_premier/rpc", body, cellId: "cell-a", kid: "test",
      secret: rpcKeyRing.keys.test, tsMs: now, nonce: crypto.randomUUID(),
    }),
  }).get("order-7");
  assert.equal((await handle.start({})).status, "RUNNING");
  now += 3_600_000;
  await new Cell(state, {}).alarm();
  assert.equal((await handle.status()).result, "SERVER_ONLY");
});
