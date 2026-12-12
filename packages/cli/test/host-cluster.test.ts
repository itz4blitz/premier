// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { testBucket } from "./host-bucket.ts";
import { handoffHost, startHost } from "../src/host.ts";

async function address() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return "127.0.0.1:" + addr.port;
}

test("workerd persists cell state in the cluster bucket across disjoint hosts", { timeout: 75_000 }, async t => {
  const target = path.resolve(import.meta.dirname, "../../../target");
  fs.mkdirSync(target, { recursive: true });
  const cwd = fs.mkdtempSync(path.join(target, "host-cluster-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  const store = await testBucket(path.join(cwd, "objects.sqlite"));
  const file = path.join(cwd, "cluster.key");
  fs.writeFileSync(file, randomBytes(32).toString("hex"));
  fs.writeFileSync(path.join(cwd, "premier.config.json"), JSON.stringify({
    appId: "cluster-smoke", entrypoint: "./worker.ts",
    cells: [{className: "Counter", binding: "COUNTERS", entry: "./counter.cell.ts"}],
  }));
  fs.writeFileSync(path.join(cwd, "counter.cell.ts"), 'export const Probe = premier.durable({name:"probe"}, async (ctx) => await ctx.sleep("wait", "1h"));');
  fs.writeFileSync(path.join(cwd, "worker.ts"), `
    import { DurableObject } from "cloudflare:workers";
    export class Counter extends DurableObject {
      async fetch() {
        try {
        const sql = this.ctx.storage.sql;
        sql.exec("CREATE TABLE IF NOT EXISTS _premier_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
        sql.exec("CREATE TABLE IF NOT EXISTS _premier_fibers(status TEXT, fencing_token INTEGER)");
        sql.exec("INSERT INTO _premier_fibers SELECT 'WAITING',2 WHERE NOT EXISTS (SELECT 1 FROM _premier_fibers)");
        sql.exec("CREATE TABLE IF NOT EXISTS count_table(n INTEGER)");
        sql.exec("INSERT INTO count_table VALUES(1)");
        return Response.json([
          sql.exec("SELECT count(*) AS n FROM count_table").one().n,
          sql.exec("SELECT value FROM _premier_meta WHERE key='boot_epoch'").one().value,
          sql.exec("SELECT fencing_token FROM _premier_fibers").one().fencing_token,
        ]);
        } catch (error) { return new Response(error.stack); }
      }
    }
    export default { async fetch(req, env) {
      try { return await env.COUNTERS.get(env.COUNTERS.idFromName("customer")).fetch(req); }
      catch (error) { return new Response(error.stack); }
    }};
  `);
  const built = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/cli.ts"), "build", "--target", "self-host", "--json"], { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(built.status, 0, built.stderr + built.stdout);
  const launch = async (id: string) => {
    const addr = await address();
    return startHost({
      cwd, port: 0, clusterBucket: "s3://localtest/project", clusterKeyFile: file,
      clusterAddr: addr, clusterAdvertise: addr, s3Endpoint: store.endpoint, allowLoopbackHttp: true, dataDir: id,
    });
  };
  // These credentials are limited to the test process and the local S3 fixture.
  process.env.AWS_ACCESS_KEY_ID = "fixture";
  process.env.AWS_SECRET_ACCESS_KEY = "fixture";
  process.env.AWS_REGION = "us-east-1";
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_CREDENTIALS_FILE;
  const count = async (origin: string) => (await fetch(origin, { signal: AbortSignal.timeout(40_000) })).text();
  try {
    const addr = await address();
    await assert.rejects(startHost({
      cwd, clusterBucket: "s3://localtest/project", clusterKeyFile: file,
      clusterAddr: addr, clusterAdvertise: addr, binary: process.execPath,
    }), /workerd serve --help/);
    const primary = await launch("first");
    try {
      assert.equal(await count(primary.origin), '[1,"1",2]');
      await assert.rejects(handoffHost(primary, primary), /separate member/);
      // The HTTP listener can come up before the peer has joined. Force only
      // the first readiness probe to fail, then require a real workerd response.
      const probe = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }), { times: 1 });
      const successor = await launch("second");
      try {
        assert.match(String(probe.mock.calls[0].arguments[0]), /\/ready$/);
        assert.equal(await successor.ready(), true);
        assert.equal(await count(successor.origin), '[2,"1",2]');
        await handoffHost(primary, successor);
        assert.equal(await primary.ready(), false);
        // Windows terminates the process on SIGTERM. Allow the native lease to expire
        // before making a *single* non-idempotent post-failover request.
        if (process.platform === "win32") await new Promise(resolve => setTimeout(resolve, 25_000));
        assert.equal(await count(successor.origin), '[3,"2",3]');
        assert.deepEqual([...store.stats.owners.values()], [1, 2]);
      } finally { await successor.close(); }
      assert.ok(store.stats.creates > 1);
      assert.ok(store.stats.updates > 1);
      assert.ok(store.stats.reads > 1);
      assert.ok(store.stats.conflicts > 1);
    } finally { await primary.close(); }
  } finally { await store.close(); }
});
