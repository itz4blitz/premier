// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { createTestRuntime } from "../../testing/src/index.ts";
import { UploadService, type StagingPut } from "../src/uploads.ts";
import { createR2DirectUploads, type R2DirectUploadOptions } from "../src/uploads-r2.ts";

const partBytes = 5 * 1024 ** 2;
const settings = {
  accountId: "a".repeat(32), bucketName: "tenant-media", jurisdiction: "eu" as const,
  accessKeyId: "testAccess", secretAccessKey: "fixture-only", partBytes,
};
const scope = {
  tenantId: "a/b", cellId: "staging", jurisdiction: "eu" as const,
  keyRing: {activeKid: "a", keys: {a: crypto.randomUUID()}},
};
const owner = {tenantId:scope.tenantId, principalId:"test"};
const policy = {name:"images", maxBytes:5*1024**3, allowedMime:["image/png"] as const};
const request = {filename:"sample.png", mime:"image/png", direct:true};
const sample = new Uint8Array([137,80,78,71,13,10,26,10,1,2]);
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

// Independent implementation over the actual signed URL and required headers.
function verifyPut(put: StagingPut, key: string, size: number) {
  const url = new URL(put.url);
  assert.equal(url.host, settings.accountId + ".eu.r2.cloudflarestorage.com");
  assert.equal(decodeURIComponent(url.pathname), "/tenant-media/" + key);
  assert.equal(put.headers["content-length"], String(size));
  const signed = url.searchParams.get("X-Amz-SignedHeaders")!;
  const stamp = url.searchParams.get("X-Amz-Date")!;
  const day = stamp.slice(0,8);
  const scope = day+"/auto/s3/aws4_request";
  assert.equal(url.searchParams.get("X-Amz-Credential"),"testAccess/"+scope);
  assert.equal(url.searchParams.get("X-Amz-Expires"),"300");
  const query = url.search.slice(1).split("&").filter(p=>!p.startsWith("X-Amz-Signature=")).sort().join("&");
  const headers = new Headers({...put.headers,host:url.host});
  const canonical = signed.split(";").map(n => n+":"+headers.get(n)+"\n").join("");
  const hash = sha(["PUT",url.pathname,query,canonical,signed,"UNSIGNED-PAYLOAD"].join("\n"));
  let secret = Buffer.from("AWS4"+settings.secretAccessKey);
  for (const part of scope.split("/")) secret = createHmac("sha256", secret).update(part).digest();
  const expected = createHmac("sha256", secret).update(["AWS4-HMAC-SHA256", stamp, scope, hash].join("\n")).digest("hex");
  assert.equal(url.searchParams.get("X-Amz-Signature"), expected);
}

async function setup(t: test.TestContext) {
  const rt=await createTestRuntime();
  t.after(()=>rt.close());
  const now=rt.runtime.clock.now();
  // The local R2 binding supplies both staging and immutable multipart data.
  // The local S3 emulator does not enforce the destination precondition on
  // complete. Translate that single request here and test both outcomes.
  const code=await build({bundle:true,write:false,target:"esnext",format:"esm",platform:"browser",stdin:{
    resolveDir:import.meta.dirname,
    contents:`
      import {createUploadHandler} from "../src/uploads.ts";
      import {createR2DirectUploads} from "../src/uploads-r2.ts";
      export default { async fetch(req,env) {
        const clock={now:()=>${now}};
        const bucket=env.BUCKET;
        const {store}=createR2DirectUploads({...${JSON.stringify(settings)},bucket,clock,
          async fetch(url, init) {
            const u=new URL(url);
            if(init.headers["if-none-match"]!=="*" || !init.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")
              || init.redirect!=="error" || init.method!=="POST") throw new Error("Expected conditional signed completion");
            const key=decodeURIComponent(u.pathname).slice("/tenant-media/".length);
            if(await bucket.head(key)) return new Response(null,{status:412});
            const parts=[...init.body.matchAll(/<PartNumber>([0-9]+)<\\/PartNumber><ETag>"([^"]+)"<\\/ETag>/g)]
              .map(m=>({partNumber:Number(m[1]),etag:m[2]}));
            const result=await bucket.resumeMultipartUpload(key,u.searchParams.get("uploadId")).complete(parts);
            return new Response('<CompleteMultipartUploadResult><ETag>"'+result.etag+'"</ETag></CompleteMultipartUploadResult>');
          }});
        let receipt;
        const response=await createUploadHandler({...${JSON.stringify(scope)},store,clock,
          ledger:{reserve:async()=>({lease:"fixture"}),abandon:async()=>false,commit:async(_,etag)=>{receipt=etag}}})(req);
        if(receipt) response.headers.set("x-test-commit",receipt);
        return response;
      }};`,
  }});
  const mf=new Miniflare(convertV4MiniflareOptions({
    modules:true,script:code.outputFiles[0].text,compatibilityDate:"2026-12-08",r2Buckets:["BUCKET"],
  }));
  t.after(()=>mf.dispose());
  const bucket=await mf.getR2Bucket("BUCKET");
  const direct=createR2DirectUploads({...settings, clock:rt.runtime.clock,
    bucket:bucket as unknown as R2DirectUploadOptions["bucket"]});
  const ledger=new UploadService({...scope,...direct,runtime:rt.runtime,policies:[policy]});
  rt.runtime.registerAlarmService(ledger);
  const stage=(id:string)=>"eu/a%2Fb/staging/staging/"+id;
  const finish=(path:string, etags?:string[])=>mf.dispatchFetch("https://example.test"+path+"/complete",{
    method:"POST",body:etags && JSON.stringify({etags}),
  });
  return { ledger, bucket, direct, rt, stage, now, finish };
}

test("R2 SigV4 grants bind path, size, expiry and checksum, and sweep a replay after promotion", async t=>{
  const {ledger,bucket,direct,rt,stage,now,finish}=await setup(t);
  const grant=await ledger.presign("images",{...request,bytes:sample.length,sha256:sha(sample)},owner);
  const key=stage(grant.id);
  verifyPut({url:grant.directUrl!,headers:grant.directHeaders!},key,sample.length);
  assert.equal(grant.directHeaders!["x-amz-checksum-sha256"],Buffer.from(sha(sample),"hex").toString("base64"));
  assert.equal(grant.directHeaders!["if-none-match"],"*");
  for (const invalid of [key.replace("eu/","global/"),key.replace("/staging/staging/","/staging/uploads/")]) {
    await assert.rejects(direct.presignStaging({key:invalid,bytes:5,expiresAtMs:now+300_000}));
  }
  await assert.rejects(direct.presignStaging({key,bytes:5,expiresAtMs:now+301_000}));
  const altered=sample.slice();
  altered[9]++;
  await bucket.put(key,altered);
  assert.equal((await finish(grant.path)).status,412);
  await bucket.put(key,sample);
  const token=grant.path.split("/").at(-1)!;
  const claim=await ledger.reserve(token);
  assert.ok(claim && "lease" in claim && claim.lease);
  const response=await finish(grant.path);
  assert.equal(response.status,201);
  await ledger.commit(token,response.headers.get("x-test-commit")!,claim.lease);
  const published=ledger.status(grant.id,owner)!.key;
  assert.equal(await bucket.head(key),null);
  await bucket.put(key,altered);
  await rt.clock.advance("6m");
  assert.equal(await bucket.head(key),null);
  assert.equal(sha(new Uint8Array(await (await bucket.get(published))!.arrayBuffer())),sha(sample));
});

test("real workerd R2 multipart streams with signed part lengths, checksum, conditional publish and abort on expiry", async t=>{
  const {ledger,bucket,rt,stage,finish}=await setup(t);
  const bytes=new Uint8Array(partBytes+17);
  bytes.set(sample);
  bytes.fill(42,partBytes);
  const grant=await ledger.presign("images",{...request,bytes:bytes.length,sha256:sha(bytes)},owner);
  const key=stage(grant.id);
  assert.equal(grant.directUrl,undefined);
  assert.equal(grant.directParts?.length,2);
  const parts=grant.directParts!;
  const id=new URL(parts[0].url).searchParams.get("uploadId")!;
  const session=bucket.resumeMultipartUpload(key,id);
  const etags:string[]=[];
  for (const [i,put] of parts.entries()) {
    const chunk=bytes.subarray(i*partBytes,(i+1)*partBytes);
    verifyPut(put,key,chunk.length);
    assert.equal(new URL(put.url).searchParams.get("partNumber"),String(i+1));
    etags.push((await session.uploadPart(i+1,chunk)).etag);
  }
  assert.equal((await finish(grant.path,["wrong"])).status,400);
  const token=grant.path.split("/").at(-1)!;
  const claim=await ledger.reserve(token);
  assert.ok(claim && "lease" in claim && claim.lease);
  const response=await finish(grant.path,etags);
  assert.equal(response.status,201);
  await ledger.commit(token,response.headers.get("x-test-commit")!,claim.lease);
  const published=ledger.status(grant.id,owner)!.key;
  const stored=await bucket.get(published);
  assert.equal(stored?.etag,response.headers.get("x-test-commit"));
  assert.equal(sha(new Uint8Array(await stored!.arrayBuffer())),sha(bytes));
  assert.equal(await bucket.head(key),null);
  // Resolve an ambiguous commit as a replay, retaining the immutable ETag.
  await bucket.put(key,bytes);
  const replay=await finish(grant.path,etags);
  assert.equal(replay.status,200);
  assert.equal(replay.headers.get("x-test-commit"),stored!.etag);
  const orphan=await ledger.presign("images",{...request,bytes:bytes.length},owner);
  const abandoned=bucket.resumeMultipartUpload(stage(orphan.id),new URL(orphan.directParts![0].url).searchParams.get("uploadId")!);
  await abandoned.uploadPart(1,sample);
  await rt.clock.advance("6m");
  assert.equal(ledger.status(orphan.id,owner),null);
  await assert.rejects(abandoned.uploadPart(2,sample));
  assert.equal((await bucket.head(published))?.etag,stored!.etag);
  assert.equal(rt.storage.all("SELECT * FROM _premier_upload_staging").length,0);
});
