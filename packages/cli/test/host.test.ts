// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { hostEnvironment, startHost, superviseHost, type HostOptions } from "../src/host.ts";

test("premier build --target self-host and native workerd persist a SQLite cell across processes", {timeout:45_000}, async t=>{
  const target = path.resolve(import.meta.dirname,"../../../target");
  fs.mkdirSync(target, { recursive: true });
  const cwd=fs.mkdtempSync(path.join(target,"host-fixture-"));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(path.join(cwd, "dist/client"), {recursive:true});
  fs.writeFileSync(path.join(cwd, "dist/client/app.js"), "hello");
  fs.writeFileSync(path.join(cwd,"premier.config.json"), JSON.stringify({appId:"smoke",assets:{directory:"dist/client"},entrypoint:"./worker.ts",cells:[{className:"Counter",binding:"COUNTERS",entry:"./counter.cell.ts"}]}));
  fs.writeFileSync(path.join(cwd, "lib.ts"), "export const answer = 17;");
  fs.writeFileSync(path.join(cwd,"counter.cell.ts"), `
    import { answer } from "./lib.ts";
    export const Probe = premier.durable({ name: "stage-probe" }, async (ctx) => {
      await ctx.sleep("wait", "1h");
      return answer;
    });
  `);
  fs.writeFileSync(path.join(cwd,"worker.ts"),`
    import {DurableObject} from "cloudflare:workers";
    import {CounterModule} from "./.premier/generated/cells.ts";
    export class Counter extends DurableObject {
      async fetch() {
        const sql = this.ctx.storage.sql;
        sql.exec("CREATE TABLE IF NOT EXISTS counter(n INTEGER)");
        sql.exec("INSERT INTO counter VALUES(1)");
        return new Response(String(sql.exec("SELECT count(*) AS n FROM counter").one().n));
      }
    }
    export default {async fetch(req, env) {
      if (req.headers.has("x-forwarded-for") || req.headers.has("cf-access-jwt-assertion")) return new Response(null,{status:403});
      if (env.BINDING !== "a-test-value") return new Response(null,{status:401});
      if (new URL(req.url).pathname === "/app.js") return env.ASSETS.fetch(req);
      if (new URL(req.url).pathname === "/api/probe") return new Response(CounterModule.Probe.name);
      return env.COUNTERS.get(env.COUNTERS.idFromName("a")).fetch(req);
    }};
  `);
  assert.equal(fs.existsSync(path.join(cwd,".premier/generated/cells.ts")),false);
  const result=spawnSync(process.execPath,[path.resolve(import.meta.dirname,"../src/cli.ts"),"build","--target","self-host","--json"],{cwd,encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0,result.stderr+result.stdout);
  const configPath=JSON.parse(result.stdout).data.generatedConfig;
  const config=JSON.parse(fs.readFileSync(configPath,"utf8"));
  assert.ok(config.no_bundle);
  assert.match(config.main,/bundles\/[0-9a-f]{64}\.mjs$/);
  assert.ok(!JSON.stringify(config).includes("a-test-value"));
  const options:HostOptions={cwd,port:0,bindings:{BINDING:"a-test-value"}};
  for (const expected of ["1","2"]) {
    const host=await startHost(options);
    try {
      const response=await fetch(host.origin,{headers:{"x-forwarded-for":"203.0.113.3","cf-access-jwt-assertion":"fake"}});
      assert.equal(response.status,200,await response.clone().text());
      assert.equal(await response.text(),expected);
      assert.equal(await (await fetch(host.origin+"/app.js")).text(),"hello");
      assert.equal(await (await fetch(host.origin+"/api/probe")).text(),"stage-probe");
    } finally { await host.close(); }
  }
  await assert.rejects(startHost({...options, clusterBucket:"s3://incomplete"}),/cluster/i);
  for (const directory of [".", "bundles", ...(process.platform === "win32" ? ["../Dist", "BUNDLES"] : [])]) {
    fs.writeFileSync(configPath, JSON.stringify({...config, assets:{...config.assets, directory}}));
    await assert.rejects(startHost({...options, binary:"unused"}), /separate public directory/);
  }
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.appendFileSync(path.resolve(path.dirname(configPath),config.main),"\n// altered");
  await assert.rejects(startHost(options),/digest/i);
});

test("host inherits credentials only for the requested backend and ignores ambient routing", async () => {
  const source = {
    Path: "bin", SystemRoot: "windows", AWS_ACCESS_KEY_ID: "example", aws_secret_access_key: "secret",
    AWS_SESSION_TOKEN: "token", GOOGLE_APPLICATION_CREDENTIALS: "google.json", AWS_REGION: "us-west-2",
    WORKERD_CLUSTER_KEY: "stale", workerd_cluster_bucket: "s3://stale", APP_SECRET: "private",
    Aws_Endpoint_Url: "http://stale", AWS_ENDPOINT_URL_S3: "http://stale", AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://stale",
  };
  const platform = { Path: "bin", SystemRoot: "windows" };
  assert.deepEqual({...hostEnvironment(undefined, source)}, platform);
  const cluster = { bucket: "s3://bucket", addr: "127.0.0.1:7000", advertise: "10.0.0.1:7000", file: "key", endpoint: undefined };
  const common = {...platform, WORKERD_CLUSTER_KEY_FILE: "key"};
  assert.deepEqual({...hostEnvironment(cluster, source)}, {
    ...common, WORKERD_CLUSTER_BUCKET: "s3://bucket", AWS_ACCESS_KEY_ID: "example",
    AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "token", AWS_REGION: "us-west-2",
  });
  const endpoint = "https://storage.example";
  assert.equal(hostEnvironment({...cluster, endpoint}, source).AWS_ENDPOINT_URL, endpoint);
  assert.deepEqual({...hostEnvironment({...cluster, bucket:"gs://bucket"}, source)}, {
    ...common, WORKERD_CLUSTER_BUCKET: "gs://bucket", GOOGLE_APPLICATION_CREDENTIALS: "google.json",
  });
  const options = {cwd:".", clusterKeyFile:"unused", clusterAddr:cluster.addr, clusterAdvertise:cluster.advertise};
  for (const s3Endpoint of ["", "http://storage.example", "https://storage.example/path"]) {
    await assert.rejects(startHost({...options, clusterBucket:cluster.bucket, s3Endpoint}), /bare HTTPS origin/);
  }
  await assert.rejects(startHost({...options, clusterBucket:"gs://bucket", s3Endpoint:endpoint}), /S3 bucket/);
});

test("supervision reports unexpected exits and removes signal listeners after shutdown", async () => {
  const signals = new EventEmitter();
  const close = async () => assert.fail("unexpected shutdown request");
  await assert.rejects(superviseHost({close, closed:Promise.resolve({code:null, signal:"SIGKILL"})}, signals), /SIGKILL/);
  await assert.rejects(superviseHost({close, closed:Promise.resolve({code:3, signal:null})}, signals), /code 3/);
  assert.deepEqual(signals.eventNames(), []);
  const child = Promise.withResolvers<{code:null; signal:"SIGTERM"}>();
  let stops = 0;
  const serving = superviseHost({
    closed: child.promise,
    async close() { stops++; child.resolve({code:null, signal:"SIGTERM"}); },
  }, signals);
  signals.emit("SIGINT");
  signals.emit("SIGTERM");
  await serving;
  assert.equal(stops, 1);
  assert.deepEqual(signals.eventNames(), []);
});
