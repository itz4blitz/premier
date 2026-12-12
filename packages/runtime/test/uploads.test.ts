// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { premier } from "../../core/src/index.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { UploadService, createUploadHandler, createR2UploadStore, type UploadStore } from "../src/uploads.ts";

const source = new Uint8Array([137,80,78,71,13,10,26,10,0,1,2,3]);
const policy = premier.upload.policy({ name: "avatars", maxBytes: 1024, allowedMime: ["image/png"], quarantine: true });
const request = { filename: "avatar.png", mime: "image/png", bytes: source.length };
const auth = { tenantId:"tenant", principalId:"alice" };
const scope = { tenantId:"tenant",cellId:"cell", jurisdiction:"eu" as const, keyRing:{activeKid:"a",keys:{a:crypto.randomUUID()}} };
const url = (path:string) => "https://app.test"+path;
async function setup(t: test.TestContext) {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules:true, script:"export default {fetch(){return new Response()}}", r2Buckets:["BUCKET"] }));
  t.after(()=>mf.dispose());
  const bucket = await mf.getR2Bucket("BUCKET");
  // The Node proxy cannot send FixedLengthStream over RPC. Use bytes for these tiny fixtures.
  // The Worker test below exercises the actual binding and FixedLengthStream.
  const store = createR2UploadStore({
    put: async (key,body,options) => bucket.put(key,await new Response(body).arrayBuffer(),options),
    delete: key=>bucket.delete(key),
    async get(key,options) {
      const o=await bucket.get(key,options);
      return o && {size:o.size,etag:o.etag,body:"body" in o ? o.body as unknown as ReadableStream<Uint8Array>:undefined};
    }
  });
  const rt = await createTestRuntime();
  t.after(()=>rt.close());
  const opts = { ...scope, runtime:rt.runtime, store, policies:[policy] };
  const ledger = new UploadService(opts);
  const gateway = (s: UploadStore = store) => createUploadHandler({ ...scope, store:s, ledger, clock:rt.runtime.clock });
  return {rt, bucket, ledger, store, gateway, opts};
}

test("workerd streams a sealed PUT into R2 through the real Worker binding", async t=>{
  const {ledger,rt}=await setup(t);
  const grant=await ledger.presign("avatars",request,auth);
  const reserved=await ledger.reserve(grant.path.split("/").at(-1)!);
  assert.ok(reserved && "lease" in reserved && reserved.lease);
  const code=await build({bundle:true,write:false,format:"esm",platform:"browser",target:"esnext",stdin:{
    resolveDir:import.meta.dirname,
    contents:`
      import { createR2UploadStore, createUploadHandler } from "../src/uploads.ts";
      export default {async fetch(req,env) {
        const store=createR2UploadStore(env.BUCKET);
        let receipt;
        const res=await createUploadHandler({... ${JSON.stringify(scope)},store,clock:{now:()=>${rt.runtime.clock.now()}},
          ledger:{reserve:async()=>({lease:"test"}),abandon:async()=>false,commit:async(_,etag)=>{receipt=etag}}})(req);
        if(receipt)res.headers.set("test-commit",receipt);
        return res;
      }};`,
  }});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:code.outputFiles[0].text,compatibilityDate:"2026-12-08",r2Buckets:["BUCKET"]}));
  t.after(()=>mf.dispose());
  const put=await mf.dispatchFetch(url(grant.path),{method:"PUT",body:source});
  assert.equal(put.status,201);
  const etag=put.headers.get("test-commit");
  assert.ok(etag);
  await ledger.commit(grant.path.split("/").at(-1)!,etag,reserved.lease);
  const bucket=await mf.getR2Bucket("BUCKET");
  assert.equal((await bucket.head(ledger.status(grant.id,auth)!.key))?.etag,etag);
});

test("upload policy and grants fail closed", async t => {
  for (const mime of ["text/html","image/svg+xml","*/*","application/xhtml+xml"]) {
    assert.throws(()=>premier.upload.policy({name:"bad",maxBytes:20,allowedMime:[mime]}));
  }
  const {ledger,gateway,rt,store}=await setup(t);
  await assert.rejects(ledger.presign("avatars",{...request, filename:"../hack"},auth));
  await assert.rejects(ledger.presign("avatars",{...request, sha256:"a".repeat(64)},auth));
  await assert.rejects(ledger.presign("avatars",request,{...auth, tenantId:"other"}));
  const g=await ledger.presign("avatars",request,auth);
  const put = (value:Uint8Array) => new Request(url(g.path),{method:"PUT",body:new Uint8Array(value)});
  const cross = createUploadHandler({...scope, tenantId:"other",store,ledger,clock:rt.runtime.clock});
  assert.equal((await cross(put(source))).status,403);
  assert.equal((await gateway()(put(new TextEncoder().encode("<script>xxxx")))).status,415);
  assert.equal((await gateway()(put(new Uint8Array([...source,4])))).status,413);
  assert.equal((await gateway()(put(source.slice(0,9)))).status,400);
  assert.equal(ledger.status(g.id,auth)?.state,"PENDING");
});

test("immutable proxy upload, cold quarantine, retried completion, signed range and hard deletion", async t => {
  const {ledger, gateway, rt, opts, bucket} = await setup(t);
  const g=await ledger.presign("avatars",request,auth);
  const stream=new ReadableStream({start(ctrl){ctrl.enqueue(source.slice(0,2));ctrl.enqueue(source.slice(2));ctrl.close();}});
  const upload=await gateway()(new Request(url(g.path),{method:"PUT",body:stream,duplex:"half"} as RequestInit));
  assert.equal(upload.status,201,await upload.text());
  assert.equal(ledger.status(g.id,auth)?.state,"QUARANTINED");
  await assert.rejects(ledger.signDownload(g.id,auth));
  const keys:string[]=[];
  const cold = new UploadService({...opts,scan:async()=>true,onComplete:async ({id})=>{keys.push(id);if(keys.length===1)throw new Error("lost ack");}});
  rt.runtime.registerAlarmService(cold);
  await rt.clock.advance("10s");
  assert.deepEqual(keys,[g.id,g.id]);
  const download = await cold.signDownload(g.id,auth);
  await assert.rejects(cold.signDownload(g.id,{...auth,principalId:"bob"}));
  const read=()=>gateway()(new Request(url(download),{headers:{range:"bytes=1-4"}}));
  const res=await read();
  assert.equal(res.status,206);
  assert.match(res.headers.get("content-disposition")!,/^attachment/);
  assert.equal(res.headers.get("content-range"),"bytes 1-4/12");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()),source.slice(1,5));
  const other=source.slice();other[1]=0;
  assert.notEqual((await gateway()(new Request(url(g.path),{method:"PUT",body:other}))).status,201);
  await cold.remove(g.id,auth);
  assert.equal((await gateway()(new Request(url(g.path),{method:"PUT",body:source}))).status,403);
  assert.equal((await read()).status,404);
  assert.equal((await bucket.list()).objects.length,0);
});

test("direct grants sign staging only, reject swapped object versions, and reap abandoned leases", async t=>{
  const {ledger,store,rt,gateway,bucket,opts}=await setup(t);
  let staging="";
  const direct=new UploadService({...opts,presignStaging:async grant=>{staging=grant.key;return "https://storage.test/staging";}});
  const g=await direct.presign("avatars",{...request,direct:true},auth);
  assert.match(staging,/^eu\/.*\/staging\//);
  await bucket.put(staging,source);
  const raced=gateway({...store,async promote(from,to,etag){
    await bucket.put(staging,new TextEncoder().encode("<script>xxxx"));
    return store.promote(from,to,etag);
  }});
  const finish=()=>new Request(url(g.path+"/complete"),{method:"POST"});
  assert.equal((await raced(finish())).status,412);
  assert.equal((await gateway()(finish())).status,415);
  rt.runtime.registerAlarmService(ledger);
  await rt.clock.advance("6m");
  assert.equal(ledger.status(g.id,auth),null);
  assert.equal((await bucket.list()).objects.length,0);
  assert.equal((await gateway()(finish())).status,403);
});

test("a completed staging upload remains idempotent after removal of staging",async t=>{
  const {opts,gateway,bucket}=await setup(t);
  let staging="";
  const ledger=new UploadService({...opts,presignStaging:async grant=>{staging=grant.key;return "https://storage.test/staging";}});
  const g=await ledger.presign("avatars",{...request,direct:true},auth);
  await bucket.put(staging,source);
  const finish=()=>gateway()(new Request(url(g.path+"/complete"),{method:"POST"}));
  assert.equal((await finish()).status,201);
  assert.equal(await bucket.head(staging),null);
  assert.equal((await finish()).status,200);
});

test("deletion during a slow PUT cannot leave a file behind",async t=>{
  const {ledger,store,gateway,bucket}=await setup(t);
  const g=await ledger.presign("avatars",request,auth);
  const raced=gateway({...store,async create(key,stream,size){
    await ledger.remove(g.id,auth);
    return store.create(key,stream,size);
  }});
  const put=await raced(new Request(url(g.path),{method:"PUT",body:source}));
  assert.ok(put.status>=400);
  assert.equal((await bucket.list()).objects.length,0);
});
