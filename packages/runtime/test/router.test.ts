// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createAppRouter } from "../src/router.ts";
import { synthesizeProjectConfig } from "../../cli/src/config.ts";

test("API prefixes never fall through to public assets or HTML", async () => {
  const answer=(name:string)=>(()=>new Response(name));
  const app=createAppRouter({
    premier:answer("rpc"),
    routes: {"/webhooks":answer("signed"),"/api/orders":answer("orders"),"/api/orders/history":answer("history")},
    uploads:answer("uploads"),
    fallback:answer("ssr"),
  });
  const env={ASSETS:{fetch(req:Request){return new URL(req.url).pathname==="/app.js"?new Response("static"):new Response(null,{status:404});}}};
  for(const [path,expected] of [
    ["/__premier/health","rpc"],["/_premier/rpc","rpc"],["/__premier/upload/test","uploads"],
    ["/webhooks/stripe","signed"],["/api/orders/1","orders"],["/api/orders/history","history"],
    ["/app.js","static"],["/webhooks-else","ssr"],["/home","ssr"],
  ]) assert.equal(await (await app.fetch(new Request("https://app.test"+path),env)).text(),expected,path);
  for(const [path,status] of [["/api/missing",404],["/%61pi/orders",400],["/api%2fsecret",400]] as const)
    assert.equal((await app.fetch(new Request("https://app.test"+path),env)).status,status,path);
  assert.equal((await app.fetch(new Request("https://app.test/home",{method:"POST"}),env)).status,404);
  for (const path of ["/api/orders/%68istory","/__premier/%75pload/x"]) {
    assert.equal((await app.fetch(new Request("https://app.test"+path),env)).status,400);
  }
  assert.throws(()=>createAppRouter({premier:answer("x"),routes:{"/__premier/rpc":answer("no")}}));
});

test("static assets in both Cloudflare configs keep framework and app prefixes worker-first",()=>{
  const cfg={appId:"app",assets:{directory:"./dist/client",fallback:"spa" as const,routes:["/orders"]}};
  const wrangler=JSON.parse(synthesizeProjectConfig({...cfg,deploy:{tool:"wrangler"}}).content.split("\n").slice(1).join("\n"));
  assert.equal(wrangler.assets.not_found_handling,"single-page-application");
  assert.equal(wrangler.assets.directory,"../../dist/client");
  const cf=synthesizeProjectConfig(cfg).content;
  for(const route of ["/__premier/*","/_premier/*","/api/*","/orders/*","/webhooks/*"]){
    assert.ok(wrangler.assets.run_worker_first.includes(route));
    assert.ok(cf.includes(route));
  }
  assert.ok(cf.includes("bindings.assets()"));
  for(const directory of [".","..","../static",".premier","node_modules","/etc"]) {
    assert.throws(()=>synthesizeProjectConfig({...cfg,assets:{directory}}));
  }
});
