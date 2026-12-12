// SPDX-License-Identifier: MIT OR Apache-2.0
import { defineUploadPolicy, SealedRef, type UploadPolicy } from "@premierdev/core";
import { sealRef, verifySealedRef, type KeyRing } from "./crypto.ts";
import type { PremierCellRuntime } from "./index.ts";
import type { Jurisdiction } from "./spillover.ts";

export interface UploadScope {
  tenantId: string;
  cellId: string;
  jurisdiction: Jurisdiction;
  keyRing: KeyRing;
}
export interface UploadHandle {
  readonly id: string;
  readonly name: string;
  readonly filename: string;
  readonly mime: string;
  readonly bytes: number;
  readonly key: string;
}
type Ticket = UploadHandle & {
  direct: boolean; expires: number; sha256?: string;
  multipart?: { uploadId: string; count: number };
};
export interface StagingPut {
  url: string;
  headers: Record<string,string>;
}
type Download = UploadHandle & { etag: string; public: boolean; expires: number };
type Actor = { tenantId: string; principalId: string };
type Clock = { now(): number };
type ObjectData = { body: ReadableStream<Uint8Array>; etag: string; size: number };
type ByteRange = { offset: number; length: number };
export interface UploadStore {
  /** Create only, never overwrite. Resolve only after the entire stream was durably accepted. */
  create(key: string, stream: ReadableStream<Uint8Array>, size: number): Promise<string | null>;
  read(key: string, range?: ByteRange, etag?: string): Promise<ObjectData | null>;
  /** Conditional copy. A changed source or existing destination must not overwrite the destination. */
  promote(from: string, to: string, etag: string, bytes?: number): Promise<string | null>;
  completeStaging?(key: string, uploadId: string, etags: string[]): Promise<void>;
  abortStaging?(key: string, uploadId: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface R2UploadBucket {
  put(key: string, body: ReadableStream<Uint8Array>, options: { onlyIf: { etagDoesNotMatch: string } }): Promise<{etag:string} | null>;
  get(key: string, options?: { range?: ByteRange; onlyIf?: { etagMatches: string } }): Promise<{ body?: ReadableStream<Uint8Array>; etag: string; size: number } | null>;
  delete(key: string): Promise<void>;
}

/** Wrap a jurisdiction-specific R2 binding. Use createR2DirectUploads for multipart promotion. */
export function createR2UploadStore(bucket: R2UploadBucket): UploadStore {
  const create: UploadStore["create"] = async (key, body, length) => {
    // R2 requires a known byte length for transformed streams. The input validator checks the actual length too.
    const Fixed = (globalThis as { FixedLengthStream?: new(size:number) => TransformStream<Uint8Array,Uint8Array> }).FixedLengthStream;
    const fixed = Fixed && new Fixed(length);
    let rejected: unknown;
    const pipe = fixed && body.pipeTo(fixed.writable).catch(error => { rejected=error; });
    try {
      const result = await bucket.put(key, fixed?.readable ?? body, { onlyIf: { etagDoesNotMatch: "*" } });
      if (!result && fixed) await fixed.readable.cancel().catch(()=>{});
      if (result) await pipe;
      if (rejected) throw rejected;
      return result?.etag ?? null;
    } catch (error) {
      if (fixed) await fixed.readable.cancel().catch(()=>{});
      throw rejected ?? error;
    }
  };
  const read: UploadStore["read"] = async (key, range, etag) => {
    const file = await bucket.get(key, { ...(range ? {range} : {}), ...(etag ? {onlyIf: {etagMatches:etag}} : {}) });
    if (!file?.body) return null;
    if (etag && file.etag !== etag) {
      await file.body.cancel();
      return null;
    }
    return { body:file.body, etag:file.etag, size:file.size };
  };
  return {
    create, read, delete: key=>bucket.delete(key),
    async promote(from,to,etag) {
      const source = await read(from, undefined, etag);
      return source ? create(to,source.body,source.size) : null;
    },
  };
}

export interface UploadServiceOptions extends UploadScope {
  runtime: PremierCellRuntime;
  policies: readonly UploadPolicy[];
  store: UploadStore;
  presignStaging?: (grant: { key: string; bytes: number; expiresAtMs: number; sha256?: string }) =>
    Promise<string | StagingPut | { uploadId: string; parts: StagingPut[] }>;
  /** Return false to reject the object. Throw to retry after an infrastructure error. */
  scan?: (handle: UploadHandle) => Promise<boolean>;
  /** Use handle.id to deduplicate a durable workflow start or media job. */
  onComplete?: (handle: UploadHandle) => Promise<void>;
}
function prefix(scope: UploadScope) {
  if (!scope.tenantId || !scope.cellId || !["global","eu","fedramp"].includes(scope.jurisdiction)) throw new TypeError("Invalid upload scope");
  return [scope.jurisdiction,scope.tenantId,scope.cellId].map(s => encodeURIComponent(s).replaceAll(".", "%2E")).join("/");
}
function aad(scope: UploadScope, purpose: "upload" | "download") {
  return { tenantId:scope.tenantId,workflowId:"premier.upload",executionId:scope.cellId,stepSeq:0,purpose,jurisdiction:scope.jurisdiction };
}
async function open<T extends {expires:number}>(token:string, scope:UploadScope, purpose:"upload"|"download", nowMs:number):Promise<T> {
  if (!Number.isSafeInteger(nowMs) || !token || token.length>8192) throw new Error("Invalid capability");
  const data=await verifySealedRef(new SealedRef<T>(token),{keyRing:scope.keyRing,expectedAad:aad(scope,purpose),nowMs});
  if (data.expires<=nowMs) throw new Error("Expired capability");
  return data;
}
const staging = (key:string) => key.replace(/\/uploads\/([^/]+)$/, "/staging/$1");
function handle(row: Record<string, unknown>): UploadHandle {
  return Object.freeze({id:String(row.id),name:String(row.policy),filename:String(row.filename),mime:String(row.mime),bytes:Number(row.bytes),key:String(row.object_key)});
}

/** Cell-side ledger. Upload rows have distinct lifetimes from checkpoint blobs and cannot be reaped as spillover. */
export class UploadService {
  readonly #opts: UploadServiceOptions;
  readonly #policies = new Map<string,UploadPolicy>();
  readonly #scope: string;
  readonly #rt: PremierCellRuntime;
  constructor(opts: UploadServiceOptions) {
    this.#scope=prefix(opts);
    this.#opts={...opts};
    this.#rt=opts.runtime;
    for (const p of opts.policies) {
      if (this.#policies.has(p.name)) throw new TypeError("Duplicate upload policy");
      this.#policies.set(p.name,defineUploadPolicy(p));
    }
    this.#rt.storage.exec(`CREATE TABLE IF NOT EXISTS _premier_uploads (
      scope TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL, object_key TEXT NOT NULL,
      policy TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
      state TEXT NOT NULL, etag TEXT, public INTEGER NOT NULL, due INTEGER, tries INTEGER NOT NULL DEFAULT 0,
      claim TEXT, PRIMARY KEY(scope,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS _premier_uploads_due ON _premier_uploads(scope,due);
      CREATE TABLE IF NOT EXISTS _premier_upload_staging (
        scope TEXT NOT NULL, id TEXT NOT NULL, object_key TEXT NOT NULL, multipart_id TEXT,
        due INTEGER NOT NULL, PRIMARY KEY(scope,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS _premier_upload_staging_due ON _premier_upload_staging(scope,due);`);
  }

  #authorize(actor: Actor) {
    this.#rt.assertOperational();
    if (!actor?.principalId || actor.tenantId!==this.#opts.tenantId) throw new Error("Upload access denied");
  }
  #read(id:string) {
    return this.#rt.storage.get("SELECT * FROM _premier_uploads WHERE scope=? AND id=?",[this.#scope,id]);
  }
  status(id:string, actor:Actor) {
    this.#authorize(actor);
    const row=this.#read(id);
    if (!row || row.owner!==actor.principalId) return null;
    return {...handle(row),state:String(row.state)};
  }

  async presign(name:string, input:{ filename:string; mime:string; bytes:number; direct?:boolean; sha256?: string }, actor:Actor) {
    this.#authorize(actor);
    const policy=this.#policies.get(name);
    if (!policy || !Number.isSafeInteger(input.bytes) || input.bytes<1 || input.bytes>policy.maxBytes ||
        !policy.allowedMime.includes(input.mime) || !/^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,159}$/.test(input.filename) ||
        input.filename.includes("..") || (input.sha256 && !/^[a-f0-9]{64}$/.test(input.sha256))) throw new TypeError("Invalid upload request");
    const direct=!!input.direct || input.bytes>100*1024*1024;
    if (input.sha256 !== undefined && (!direct || !/^[a-f0-9]{64}$/.test(input.sha256)))
      throw new TypeError("A SHA-256 condition requires a direct staging signer");
    if (direct && !this.#opts.presignStaging) throw new Error("A direct staging signer is required");
    const id=crypto.randomUUID();
    const key=this.#scope+"/uploads/"+id;
    const expires=this.#rt.clock.now()+300_000;
    const {filename,mime,bytes}=input;
    const ticket:Ticket={id,key,name,filename,mime,bytes,direct,expires};
    if (input.sha256) ticket.sha256=input.sha256;
    const {storage}=this.#rt;
    storage.run(`INSERT INTO _premier_uploads(scope,id,owner,object_key,policy,filename,mime,bytes,state,public,due)
      VALUES (?,?,?,?,?,?,?,?,'PENDING',?,?)`,[this.#scope,id,actor.principalId,key,name,filename,mime,bytes,policy.visibility==="public"?1:0,expires]);
    this.#rt.syncAlarm();
    await this.#rt.flushAlarms();
    this.#rt.assertOperational();
    let directUrl: string | undefined, directHeaders: Record<string,string> | undefined;
    let directParts: StagingPut[] | undefined;
    if (direct) {
      const target=staging(key);
      const signed=await this.#opts.presignStaging!({key:target,bytes,expiresAtMs:expires,sha256:input.sha256});
      if (typeof signed==="string") directUrl=signed;
      else if ("parts" in signed) {
        if (!this.#opts.store.completeStaging || !this.#opts.store.abortStaging || !signed.uploadId ||
            signed.parts.length<1 || signed.parts.length>1024 || signed.parts.some(part=>new URL(part.url).protocol!=="https:")) {
          throw new Error("Invalid multipart staging plan");
        }
        ticket.multipart={uploadId:signed.uploadId,count:signed.parts.length};
        directParts=signed.parts;
      } else {
        directUrl=signed.url;
        directHeaders=signed.headers;
      }
      if (!directParts && (!directUrl || new URL(directUrl).protocol!=="https:")) throw new Error("Invalid staging URL");
      // An unexpired signed PUT can recreate staging after successful promotion.
      // Reap it even if the active upload has already been removed.
      this.#rt.assertOperational();
      storage.run(`INSERT INTO _premier_upload_staging(scope,id,object_key,multipart_id,due)
        VALUES(?,?,?,?,?)`,[this.#scope,id,target,ticket.multipart?.uploadId ?? null,expires]);
      this.#rt.syncAlarm();
      await this.#rt.flushAlarms();
    }
    const ref=await sealRef(ticket,{keyRing:this.#opts.keyRing,aad:aad(this.#opts,"upload"),expiresAtMs:expires});
    return {id,expiresAtMs:expires,path:"/__premier/upload/"+ref.token,directUrl,directHeaders,directParts};
  }

  /** Only the trusted edge may reserve a write. Never forward its lease to a caller. */
  async reserve(token: string) {
    const ticket = await open<Ticket>(token, this.#opts, "upload", this.#rt.clock.now());
    this.#rt.assertOperational();
    const row = this.#read(ticket.id);
    if (!row || row.object_key !== ticket.key || row.state === "DELETING") return null;
    if (row.state === "ACTIVE" || row.state === "QUARANTINED") return { completed: true } as const;
    if (row.state !== "PENDING" || Number(row.due) <= this.#rt.clock.now()) return null;
    if (row.claim) return { busy: true } as const;
    const lease = crypto.randomUUID();
    this.#rt.storage.run("UPDATE _premier_uploads SET claim=? WHERE scope=? AND id=? AND claim IS NULL",
      [lease, this.#scope, ticket.id]);
    return { lease } as const;
  }

  /** Only a permanently removed id permits late writer cleanup after a failed or ambiguous commit. */
  abandon(id: string, lease: string) {
    this.#rt.assertOperational();
    const row = this.#read(id);
    if (!row || row.state === "DELETING") return true;
    this.#rt.storage.run("UPDATE _premier_uploads SET claim=NULL WHERE scope=? AND id=? AND state='PENDING' AND claim=?",
      [this.#scope, id, lease]);
    return false;
  }

  /** Trusted edge-to-cell operation, never exposed as a public RPC. */
  async commit(token:string, etag:string, lease:string) {
    const ticket=await open<Ticket>(token,this.#opts,"upload",this.#rt.clock.now());
    this.#rt.assertOperational();
    const policy=this.#policies.get(ticket.name);
    const row=this.#read(ticket.id);
    if (!row || !lease || row.claim!==lease || !etag || !policy || row.object_key!==ticket.key || !policy.allowedMime.includes(ticket.mime) ||
        ticket.bytes>policy.maxBytes || Number(row.due)<=this.#rt.clock.now() || row.state!=="PENDING") {
      if (row && row.etag===etag && ["ACTIVE","QUARANTINED"].includes(String(row.state))) return;
      throw new Error("Expired or conflicting upload");
    }
    const state=policy.quarantine ? "QUARANTINED":"ACTIVE";
    const due=policy.quarantine || this.#opts.onComplete ? this.#rt.clock.now():null;
    if (ticket.multipart) this.#rt.storage.run("UPDATE _premier_upload_staging SET multipart_id=NULL WHERE scope=? AND id=?",[this.#scope,ticket.id]);
    this.#rt.storage.run("UPDATE _premier_uploads SET state=?,etag=?,due=?,claim=NULL WHERE scope=? AND id=? AND state='PENDING'",
      [state,etag,due,this.#scope,ticket.id]);
    this.#rt.syncAlarm();
    await this.#rt.flushAlarms();
  }

  async signDownload(id:string,actor:Actor,ttlMs=300_000) {
    this.#authorize(actor);
    const row=this.#read(id);
    if (!row || row.owner!==actor.principalId || row.state!=="ACTIVE" || !Number.isSafeInteger(ttlMs) || ttlMs<1 || ttlMs>300_000)
      throw new Error("Download unavailable");
    const expires=this.#rt.clock.now()+ttlMs;
    const data:Download={...handle(row),etag:String(row.etag),public:row.public===1 && this.#policies.get(String(row.policy))?.visibility==="public",expires};
    const ref=await sealRef(data,{keyRing:this.#opts.keyRing,aad:aad(this.#opts,"download"),expiresAtMs:expires});
    return "/__premier/download/"+ref.token;
  }

  async remove(id:string,actor:Actor) {
    if (!this.status(id,actor)) throw new Error("Upload unavailable");
    this.#rt.storage.run("UPDATE _premier_uploads SET state='DELETING',due=?,claim=NULL WHERE scope=? AND id=?",
      [this.#rt.clock.now(),this.#scope,id]);
    this.#rt.syncAlarm();
    await this.#process(id);
  }

  nextDueMs() {
    const t=this.#rt.storage.get(`SELECT MIN(due) AS t FROM (
      SELECT MIN(due) AS due FROM _premier_uploads WHERE scope=?
      UNION ALL SELECT MIN(due) AS due FROM _premier_upload_staging WHERE scope=?
    )`,[this.#scope,this.#scope])?.t;
    return t==null ? null : Number(t);
  }
  async pump() {
    const {storage,clock}=this.#rt;
    const stages=storage.all("SELECT * FROM _premier_upload_staging WHERE scope=? AND due<=? ORDER BY due,id LIMIT 16",[this.#scope,clock.now()]);
    for (const row of stages) {
      this.#rt.assertOperational();
      const params=[this.#scope,row.id];
      const key=String(row.object_key);
      storage.run("UPDATE _premier_upload_staging SET due=? WHERE scope=? AND id=?",[clock.now()+60_000,...params]);
      try {
        if (row.multipart_id) {
          if (!this.#opts.store.abortStaging) continue;
          await this.#opts.store.abortStaging(key,String(row.multipart_id));
          storage.run("UPDATE _premier_upload_staging SET multipart_id=NULL WHERE scope=? AND id=?",params);
        }
        await this.#opts.store.delete(key);
        storage.run("DELETE FROM _premier_upload_staging WHERE scope=? AND id=?",params);
      } catch {
        // Retry at the reserved deadline without dropping the cleanup record.
      }
    }
    if (stages.length && this.#rt.isOperational()) this.#rt.syncAlarm();
    const rows=this.#rt.storage.all("SELECT id FROM _premier_uploads WHERE scope=? AND due<=? ORDER BY due,id LIMIT 16",[this.#scope,this.#rt.clock.now()]);
    for (const {id} of rows) await this.#process(String(id));
    return rows.length+stages.length;
  }

  async #process(id:string) {
    this.#rt.assertOperational();
    const row=this.#read(id);
    const {storage,clock}=this.#rt;
    if (!row || row.due==null || Number(row.due)>clock.now()) return;
    const claim=crypto.randomUUID();
    const key=String(row.object_key);
    const deleting=row.state==="PENDING" || row.state==="DELETING";
    const args=[this.#scope,id,claim];
    storage.run("UPDATE _premier_uploads SET state=?,claim=?,due=? WHERE scope=? AND id=?",
      [deleting?"DELETING":row.state,claim,clock.now()+60_000,this.#scope,id]);
    const current=()=>{
      this.#rt.assertOperational();
      return this.#read(id)?.claim===claim;
    };
    try {
      if (deleting) {
        await this.#opts.store.delete(staging(key));
        if (!current()) return;
        await this.#opts.store.delete(key);
        if (current()) storage.run("DELETE FROM _premier_uploads WHERE scope=? AND id=? AND claim=?",args);
        return;
      }
      if (row.state==="QUARANTINED") {
        if (!this.#opts.scan) throw new Error("Missing scanner");
        const clean=await this.#opts.scan(handle(row));
        if (!current()) return;
        if (clean!==true) {
          storage.run("UPDATE _premier_uploads SET state='DELETING',due=? WHERE scope=? AND id=? AND claim=?",[clock.now(),...args]);
          return;
        }
        storage.run("UPDATE _premier_uploads SET state='ACTIVE' WHERE scope=? AND id=? AND claim=?",args);
      }
      if (this.#opts.onComplete) await this.#opts.onComplete(handle(row));
      if (current()) storage.run("UPDATE _premier_uploads SET claim=NULL,due=NULL WHERE scope=? AND id=? AND claim=?",args);
    } catch {
      if (current()) storage.run("UPDATE _premier_uploads SET tries=tries+1,claim=NULL,due=? WHERE scope=? AND id=? AND claim=?",
        [clock.now()+Math.min(3_600_000,1_000*2**Math.min(12,Number(row.tries))),...args]);
    } finally {
      if (this.#rt.isOperational()) this.#rt.syncAlarm();
    }
  }
}

class IngestError extends Error {
  readonly status: number;
  constructor(status:number) { super("Upload rejected"); this.status=status; }
}

async function partEtags(req: Request, count: number): Promise<string[]> {
  if (!req.body) throw new IngestError(400);
  const reader=req.body.getReader();
  const decoder=new TextDecoder();
  let json="", size=0;
  for (;;) {
    const chunk=await reader.read();
    if (chunk.done) break;
    size+=chunk.value.length;
    if (size>count*280+256) {
      await reader.cancel();
      throw new IngestError(413);
    }
    json+=decoder.decode(chunk.value,{stream:true});
  }
  try {
    const {etags}=JSON.parse(json+decoder.decode());
    if (!Array.isArray(etags) || etags.length!==count) throw new IngestError(400);
    return etags.map((etag:unknown)=>{
      if (typeof etag!=="string" || !/^(?:"[A-Za-z0-9_+=/-]{1,256}"|[A-Za-z0-9_+=/-]{1,256})$/.test(etag)) throw new IngestError(400);
      return etag.replaceAll('"',"");
    });
  } catch {
    throw new IngestError(400);
  }
}

// Pinned reads also cover multipart staging, where the provider's checksum
// may describe the part digests rather than SHA-256 of the original bytes.
async function verifyDigest(store: UploadStore, key: string, etag: string, expected: string) {
  const DigestStream=(crypto as Crypto & {
    DigestStream?: new(name:string) => WritableStream<Uint8Array> & { digest:Promise<ArrayBuffer> };
  }).DigestStream;
  if (!DigestStream) throw new Error("A Worker DigestStream is required for SHA-256 verification");
  const file=await store.read(key,undefined,etag);
  if (!file) throw new IngestError(412);
  const hash=new DigestStream("SHA-256");
  const [digest]=await Promise.all([hash.digest,file.body.pipeTo(hash)]);
  const actual=[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,"0")).join("");
  if (actual!==expected) throw new IngestError(412);
}
function matches(bytes: Uint8Array, mime:string) {
  const ascii=(n:number,count:number)=>String.fromCharCode(...bytes.subarray(n,n+count));
  switch (mime) {
    case "image/png": return [137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b);
    case "image/jpeg": return bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
    case "image/gif": return ["GIF87a","GIF89a"].includes(ascii(0,6));
    case "image/webp": return ascii(0,4)==="RIFF" && ascii(8,4)==="WEBP";
    case "application/pdf": return ascii(0,5)==="%PDF-";
    case "video/mp4": return ascii(4,4)==="ftyp";
    default: return false;
  }
}

// Verify a bounded prefix before opening the writer. Count the rest under the writer's backpressure.
async function validate(body:ReadableStream<Uint8Array>, ticket:Ticket, inspectOnly=false) {
  const reader=body.getReader();
  const first=new Uint8Array(Math.min(12,ticket.bytes));
  let seen=0, tail:Uint8Array|undefined;
  try {
    while(seen<first.length) {
      const chunk=await reader.read();
      if (chunk.done) throw new IngestError(400);
      const size=Math.min(first.length-seen,chunk.value.length);
      first.set(chunk.value.subarray(0,size),seen);
      seen+=chunk.value.length;
      if (seen>ticket.bytes) throw new IngestError(413);
      if (size<chunk.value.length) tail=chunk.value.subarray(size);
    }
    if (!matches(first,ticket.mime)) throw new IngestError(415);
  } catch(e) {
    await reader.cancel().catch(()=>{});
    throw e;
  }
  if (inspectOnly) await reader.cancel();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first);
      if (tail?.length) controller.enqueue(tail);
    },
    async pull(controller) {
      const next=await reader.read();
      if (next.done) {
        if (seen!==ticket.bytes) throw new IngestError(400);
        controller.close();
        return;
      }
      seen+=next.value.length;
      if (seen>ticket.bytes) {
        await reader.cancel();
        throw new IngestError(413);
      }
      controller.enqueue(next.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

function parseRange(value:string, size:number):ByteRange | undefined {
  const match=/^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return;
  const offset=match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const end=match[1] && match[2] ? Math.min(Number(match[2]),size-1) : size-1;
  if (offset>end || !Number.isSafeInteger(offset) || !Number.isSafeInteger(end)) return;
  return {offset,length:end-offset+1};
}

export function createUploadHandler(opts: UploadScope & {
  store:UploadStore;
  ledger:Pick<UploadService,"commit" | "reserve"> & {
    abandon(id: string, lease: string): boolean | Promise<boolean>;
  };
  clock?:Clock;
}) {
  const base=prefix(opts)+"/uploads/";
  const now=()=>opts.clock?.now() ?? Date.now();
  const reject=(status:number)=>new Response(null,{status,headers:{"cache-control":"no-store"}});
  return async (req:Request):Promise<Response>=>{
    const route=/^\/__premier\/(upload|download)\/([a-zA-Z0-9_.-]+)(\/complete)?$/.exec(new URL(req.url).pathname);
    if (!route) return reject(404);
    const [,action,token,complete]=route;
    if (action==="download") {
      if (complete || (req.method!=="GET" && req.method!=="HEAD")) return reject(405);
      const info=await open<Download>(token,opts,"download",now()).catch(()=>null);
      if (!info || info.key!==base+info.id) return reject(403);
      const wanted=req.headers.get("range");
      const range=wanted!==null ? parseRange(wanted,info.bytes) : undefined;
      if (wanted!==null && !range) return new Response(null,{status:416,headers:{"content-range":"bytes */"+info.bytes}});
      const object=await opts.store.read(info.key,range,info.etag);
      if (!object) return reject(404);
      const headers=new Headers({
        "content-type":info.mime, "content-disposition":'attachment; filename="'+info.filename+'"',
        "cache-control":info.public ? "public, max-age=31536000, immutable":"private, no-store",
        "content-security-policy":"default-src 'none'; sandbox", "x-content-type-options":"nosniff",
        "accept-ranges":"bytes","content-length":String(range?.length ?? info.bytes),
        "etag":'"'+info.etag+'"',
      });
      if (range) headers.set("content-range","bytes "+range.offset+"-"+(range.offset+range.length-1)+"/"+info.bytes);
      if (req.method==="HEAD") await object.body.cancel();
      return new Response(req.method==="HEAD" ? null:object.body,{headers,status:range?206:200});
    }
    const grant=await open<Ticket>(token,opts,"upload",now()).catch(()=>null);
    if (!grant || grant.key!==base+grant.id) return reject(403);
    if (grant.direct!==!!complete || req.method!==(complete?"POST":"PUT")) return reject(405);
    const key=grant.key;
    const reservation = await opts.ledger.reserve(token).catch(() => undefined);
    if (reservation === undefined) return reject(503);
    if (!reservation) return reject(403);
    if ("completed" in reservation) return Response.json({ id: grant.id });
    if ("busy" in reservation) return reject(409);
    const { lease } = reservation;
    let committed = false;
    try {
      let etag:string|null;
      if (grant.direct) {
        const from=staging(key);
        const range={offset:0,length:Math.min(grant.bytes,4096)};
        let obj=await opts.store.read(from,range);
        if (!obj && grant.multipart) {
          if (!opts.store.completeStaging) return reject(503);
          const etags=await partEtags(req,grant.multipart.count);
          await opts.store.completeStaging(from,grant.multipart.uploadId,etags);
          obj=await opts.store.read(from,range);
        }
        if (!obj) return reject(404);
        if (obj.size!==grant.bytes) {
          await obj.body.cancel();
          return reject(413);
        }
        await validate(obj.body,grant,true);
        if (grant.sha256) await verifyDigest(opts.store,from,obj.etag,grant.sha256);
        etag=await opts.store.promote(from,key,obj.etag,grant.bytes);
      } else {
        const declared=req.headers.get("content-length");
        if (!req.body || (declared!==null && Number(declared)!==grant.bytes)) return reject(400);
        etag=await opts.store.create(key,await validate(req.body,grant),grant.bytes);
      }
      // An earlier attempt may have written the immutable object and lost its commit response.
      const created=!!etag;
      if (!etag) {
        const existing=await opts.store.read(key,{offset:0,length:Math.min(4096,grant.bytes)});
        if (!existing) return reject(412);
        if (existing.size!==grant.bytes) {
          await existing.body.cancel();
          return reject(412);
        }
        await validate(existing.body,grant,true);
        if (grant.sha256) await verifyDigest(opts.store,key,existing.etag,grant.sha256);
        etag=existing.etag;
      }
      if (grant.expires<=now()) return reject(403);
      await opts.ledger.commit(token,etag,lease);
      committed = true;
      if (grant.direct) await opts.store.delete(staging(key)).catch(()=>{});
      return Response.json({id:grant.id},{status:created?201:200});
    } catch(error) {
      return reject(error instanceof IngestError ? error.status:503);
    } finally {
      if (!committed) {
        try {
          if (await opts.ledger.abandon(grant.id, lease)) await opts.store.delete(key);
        } catch {
          // On a lost acknowledgement the object may already be active. Never delete on uncertainty.
        }
      }
    }
  };
}
