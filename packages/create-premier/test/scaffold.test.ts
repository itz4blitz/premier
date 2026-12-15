// SPDX-License-Identifier: MIT OR Apache-2.0
// The `create-premier` bin, and proof that the project it writes works: it compiles, its own test passes, and its
// Worker entry runs in workerd. Packages are linked from this repo here; scripts/pack-smoke.ts does it from tarballs.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolveCompilerBinary } from "../../cli/src/index.ts";
import { Secret } from "../../core/src/index.ts";
import { createPremierClient } from "../../client/src/index.ts";
import { signRpcRequest } from "../../runtime/src/index.ts";

const PACKAGES = path.resolve(import.meta.dirname, "..", "..");
const BIN = path.join(PACKAGES, "create-premier", "src", "bin.ts");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "create-premier-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = { ...process.env, PREMIER_COMPILE_BIN: resolveCompilerBinary(), npm_config_user_agent: "pnpm/12.0.0 node/v24" };
delete env.NODE_TEST_CONTEXT; // or the project's own `node --test` run reports to this one and prints nothing
const run = (cwd: string, file: string, ...args: string[]) => spawnSync(process.execPath, [file, ...args], { cwd, encoding: "utf8", env });

function listFiles(dir: string, base = dir): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).replaceAll("\\", "/")]))
    .sort();
}

test("without a directory, or with one that has files in it, nothing is written", () => {
  const none = run(TMP, BIN);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /Usage: create-premier <directory>/);
  assert.equal(run(TMP, BIN, "--help").status, 0);

  const taken = path.join(TMP, "taken");
  fs.mkdirSync(taken);
  fs.writeFileSync(path.join(taken, "notes.txt"), "mine");
  const refused = run(TMP, BIN, "taken");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not empty/);
  assert.deepEqual(listFiles(taken), ["notes.txt"]);

  const badName = run(TMP, BIN, "My App");
  assert.equal(badName.status, 1);
  assert.match(badName.stderr, /lowercase/);
  assert.equal(fs.existsSync(path.join(TMP, "My App")), false);
  assert.match(badName.stderr, /--name/);
  const tooLong = run(TMP, BIN, "long-name", "--name", "x".repeat(64));
  assert.equal(tooLong.status, 1);
  assert.match(tooLong.stderr, /63/);
  assert.equal(fs.existsSync(path.join(TMP, "long-name")), false);
  assert.equal(run(TMP, BIN, "max-name", "--name", "x".repeat(63)).status, 0);
  assert.equal(run(TMP, BIN, "a", "b").status, 1, "one directory only");
  assert.equal(run(TMP, BIN, "x", "--nmae", "y").status, 1, "an unknown option is refused");
});

test("--name names the project when the directory's own name cannot, as in `create-premier . --name my-app`", () => {
  const dir = path.join(TMP, "My_App");
  fs.mkdirSync(dir);
  const created = run(dir, BIN, ".", "--name", "my-app");
  assert.equal(created.status, 0, created.stderr);
  assert.doesNotMatch(created.stdout, /\bcd /, "already in the project");
  const named = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name: string };
  assert.equal(named.name, "my-app");
  assert.match(fs.readFileSync(path.join(dir, "premier.config.ts"), "utf8"), /appId: "my-app"/);
  const refused = run(TMP, BIN, "other", "--name", "Bad_Name");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /"Bad_Name" cannot be a project name/);
});

test("the quickstart shows the actual starter workflow and its first eviction test", () => {
  const created = run(TMP, BIN, "quickstart");
  assert.equal(created.status, 0, created.stderr);
  const guide = fs.readFileSync(path.join(PACKAGES, "../apps/docs/src/content/docs/docs/quickstart.mdx"), "utf8").replaceAll("\r\n", "\n");
  for (const file of ["src/refund.cell.ts", "test/refund.test.ts"]) {
    const section = guide.split('```ts title="' + file + '"\n')[1];
    assert.ok(section, file);
    const example = section.split("\n   ```")[0].replace(/^   /gm, "");
    const source = fs.readFileSync(path.join(TMP, "quickstart", file), "utf8").replaceAll("\r\n", "\n");
    const expected = file.startsWith("test/") ? source.slice(0, source.indexOf("\n});") + 4) : source.trimEnd();
    assert.equal(example, expected, file);
  }
});

test("the project it writes compiles, passes its own test, and its Worker entry serves signed RPC in workerd", { timeout: 120_000 }, async () => {
  fs.mkdirSync(path.join(TMP, "my-app")); // an existing empty directory is fine
  const created = run(TMP, BIN, "my-app");
  assert.equal(created.status, 0, created.stderr);
  for (const next of ["cd my-app", "pnpm install", "pnpm run check", "pnpm run compile", "pnpm test"]) assert.ok(created.stdout.includes(next), `prints "${next}"`);

  const app = path.join(TMP, "my-app");
  const workerSource = fs.readFileSync(path.join(app, "src/worker.ts"), "utf8");
  assert.match(workerSource, /\.\.\.PRODUCTION_CIRCUIT_BREAKERS,/);
  assert.match(workerSource, /secretNames: \["STRIPE_KEY"\]/);
  // The demo models a provider that can recover a receipt from the original operation key.
  const { stripe } = await import(pathToFileURL(path.join(app, "src", "lib.ts")).href);
  const providerKey = new Secret("sk_test_scaffold");
  const held = await stripe.hold(providerKey, "retry", 2500, "hold-key");
  assert.deepEqual(await stripe.hold(providerKey, "retry", 2500, "hold-key"), held);
  assert.equal(await stripe.findHoldId(providerKey, "hold-key"), held.holdId);
  assert.notEqual((await stripe.hold(providerKey, "retry", 2500, "another-key")).holdId, held.holdId);
  assert.deepEqual(listFiles(app), [".gitignore", "cloudflare.config.ts", "package.json", "pnpm-workspace.yaml", "premier.config.ts", "src/lib.ts", "src/refund.cell.ts", "src/worker.ts", "test/refund.test.ts", "tsconfig.json"]);
  const pkg = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")) as {
    name: string;
    engines: { node: string };
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.equal(pkg.name, "my-app");
  assert.equal(pkg.engines.node, "^24.22.0 || ^26.12.0", "starter must support both Premier and its Cloudflare CLI");
  const tsconfig = JSON.parse(fs.readFileSync(path.join(app, "tsconfig.json"), "utf8")) as { include: string[] };
  assert.deepEqual(tsconfig.include, ["src", "test", "cloudflare.config.ts", "premier.config.ts"]);
  assert.match(fs.readFileSync(path.join(app, ".gitignore"), "utf8"), /^\.premier\/generated\//m);

  // Every package a file imports is a declared dependency, at this release's version.
  const { version } = JSON.parse(fs.readFileSync(path.join(PACKAGES, "create-premier", "package.json"), "utf8")) as { version: string };
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  const imported = new Set<string>();
  for (const file of listFiles(app).filter((f) => f.endsWith(".ts"))) {
    for (const m of fs.readFileSync(path.join(app, file), "utf8").matchAll(/from "([^."][^"]*)"/g)) imported.add(m[1]);
  }
  for (const spec of imported) {
    if (spec.startsWith("node:")) continue;
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    assert.ok(name in declared, `${spec} is imported, so ${name} must be a dependency`);
  }
  for (const [name, range] of Object.entries(declared)) if (name.startsWith("@premierdev/")) assert.equal(range, `^${version}`);

  // What installing would give it: the Premier packages, here linked from this repo.
  fs.mkdirSync(path.join(app, "node_modules", "@premierdev"), { recursive: true });
  for (const name of Object.keys(declared).filter((n) => n.startsWith("@premierdev/"))) {
    fs.symlinkSync(path.join(PACKAGES, name.slice("@premierdev/".length)), path.join(app, "node_modules", name), "junction");
  }

  // Its own scripts, with the two bins an install would put on PATH spelled out. "test" and "typecheck" compile
  // first, so they work on a project that was never compiled.
  assert.equal(pkg.scripts.build, "premier build");
  assert.equal(pkg.scripts.doctor, "premier doctor");
  assert.equal(pkg.scripts.dev, "premier build && cf dev");
  assert.equal(pkg.scripts["deploy:first"], "premier build --deployment-lock init && cf deploy");
  assert.equal(pkg.scripts.deploy, "premier build --deployment-lock check && cf deploy");
  for (const script of [pkg.scripts.test, pkg.scripts.typecheck]) assert.ok(script.startsWith(`${pkg.scripts.compile} && `), script);
  assert.ok("typescript" in pkg.devDependencies && "@types/node" in pkg.devDependencies);
  assert.ok(pkg.devDependencies.wrangler, "cf needs a local build and dev server implementation");
  const cli = path.join(PACKAGES, "cli", "src", "cli.ts");
  const compiled = run(app, cli, ...pkg.scripts.compile.split(" ").slice(1));
  assert.equal(compiled.status, 0, compiled.stderr);
  const guard = (script: string) => run(app, cli, ...pkg.scripts[script].split(" && ")[0].split(" ").slice(1));
  assert.equal(guard("deploy").status, 3, "an ordinary build cannot create a deployment baseline");
  const first = guard("deploy:first");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const baseline = JSON.parse(fs.readFileSync(path.join(app, "premier.deployment.lock.json"), "utf8"));
  assert.ok(baseline.sources["src/lib.ts"], "the provider must belong to the reviewed deployment");
  assert.equal(guard("deploy").status, 0);
  const contract = run(app, cli, "lock-gen", "src/refund.cell.ts", "-o", "types.lock");
  assert.equal(contract.status, 0, contract.stderr);
  const config = path.join(app, "premier.config.ts");
  const original = fs.readFileSync(config, "utf8");
  fs.writeFileSync(config, original.replace("appId:", "typeOracle: { strictLocks: true }, appId:"));
  const strict = guard("deploy");
  assert.equal(strict.status, 0, strict.stdout + strict.stderr);
  fs.writeFileSync(config, original);
  assert.ok(fs.existsSync(path.join(app, ".premier", "generated", "RefundCell.compiled.ts")));
  const doctor = run(app, cli, "doctor", "--json");
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).ok, true);
  // The repo's own TypeScript and @types/node stand in for the installed ones.
  const ROOT_MODULES = path.resolve(PACKAGES, "..", "node_modules");
  fs.mkdirSync(path.join(app, "node_modules", "@types"), { recursive: true });
  fs.symlinkSync(path.join(ROOT_MODULES, "@types", "node"), path.join(app, "node_modules", "@types", "node"), "junction");
  const cf = fs.realpathSync(path.resolve(PACKAGES, "../apps/demo/node_modules/cf"));
  fs.symlinkSync(cf, path.join(app, "node_modules", "cf"), "junction");
  const typed = run(app, path.join(ROOT_MODULES, "typescript", "bin", "tsc"), "--noEmit");
  assert.equal(typed.status, 0, typed.stdout + typed.stderr);
  assert.match(pkg.scripts.test, /&& node --test /);
  const tested = spawnSync(process.execPath, pkg.scripts.test.split(" && ")[1].split(" ").slice(1), { cwd: app, encoding: "utf8", env });
  assert.equal(tested.status, 0, tested.stdout + tested.stderr);
  assert.match(tested.stdout, /pass [1-9]/);
  assert.match(tested.stdout, /fail 0/);

  // The Worker entry, bundled as it would be deployed and run in workerd with the binding its config declares.
  const { loadAndParseConfig } = await import(pathToFileURL(path.resolve(cf, "../@cloudflare/config/dist/index.mjs")).href);
  const { worker } = (await loadAndParseConfig(path.join(app, "cloudflare.config.ts"), { mode: "production" })).config;
  assert.equal(worker.name, "my-app");
  assert.equal(fs.realpathSync(worker.entrypoint), fs.realpathSync(path.join(app, "src", "worker.ts")));
  assert.equal(worker.env.REFUND_CELL.exportName, "RefundCell");
  assert.equal(worker.env.REFUND_CELL.worker, worker.name);
  assert.equal(worker.exports.RefundCell.storage, "sqlite");
  const bundle = await build({
    entryPoints: [worker.entrypoint],
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const key = "scaffold-smoke-hmac-key-0123456789";
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: worker.compatibilityDate,
      compatibilityFlags: worker.compatibilityFlags,
      durableObjects: { REFUND_CELL: { className: "RefundCell", useSQLite: true } },
      bindings: { PREMIER_RPC_KEY: key, STRIPE_KEY: "sk_test_scaffold" },
    }),
  );
  try {
    const unsigned = await mf.dispatchFetch("http://app.local/_premier/rpc", { method: "POST", body: "[]" });
    assert.equal(unsigned.status, 401);
    await unsigned.arrayBuffer();

    const client = createPremierClient({
      baseUrl: "http://app.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: key, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId: "default" }),
    });
    type State = { status: string; waitKind: string | null; result?: { status: string; holdId: string } };
    const executionId = "refund:ord_1";
    const started = await client.call<State>("premier.start", [
      { executionId, workflow: "refund-agent", input: { orderId: "ord_1", amountCents: 2500, reason: "Late" } },
    ]);
    assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);
    const done = await client.call<State>("premier.deliverEvent", [{ executionId, eventName: "manager-approval", payload: { approved: true } }]);
    assert.deepEqual([done.status, done.result?.status], ["COMPLETED", "refunded"]);
    assert.match(done.result?.holdId ?? "", /^h_hold:ord_1:.+$/);
  } finally {
    await mf.dispose();
  }
});
