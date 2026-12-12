// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0028. Staging grants and immutable promotion for Cloudflare R2.
import { createR2UploadStore, type R2UploadBucket, type UploadServiceOptions, type UploadStore } from "./uploads.ts";
import type { Jurisdiction } from "./spillover.ts";

interface Part { partNumber: number; etag: string }
interface Multipart {
  readonly uploadId: string;
  uploadPart(partNumber: number, body: ReadableStream<Uint8Array>): Promise<Part>;
  complete(parts: Part[]): Promise<{ etag: string }>;
  abort(): Promise<void>;
}

export interface R2DirectUploadOptions {
  /** The binding and S3 credentials must address the same jurisdiction-specific bucket. */
  bucket: R2UploadBucket & {
    createMultipartUpload(key: string): Promise<Multipart>;
    resumeMultipartUpload(key: string, uploadId: string): Multipart;
  };
  accountId: string;
  bucketName: string;
  jurisdiction: Jurisdiction;
  accessKeyId: string;
  secretAccessKey: string;
  /** Use credentials from Worker secrets. Never expose these options to the browser. */
  clock?: { now(): number };
  /** 5 MiB to 512 MiB. The final part may be smaller. Defaults to 64 MiB. */
  partBytes?: number;
  /** Server-side transport for conditional completion. Redirects must be disabled. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const encoder = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map(n => n.toString(16).padStart(2, "0")).join("");
const digest = async (s: string) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
const escape = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonicalQuery = (params: Record<string, string>) =>
  Object.entries(params).map(([key,value]) => escape(key) + "=" + escape(value)).sort().join("&");

async function mac(key: ArrayBuffer | string, data: string) {
  const signingKey = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", signingKey, encoder.encode(data));
}

// One signing key per grant, even for large multipart plans. Query signing
// is restricted to PUT. Final-key requests never leave the trusted Worker.
async function signer(options: R2DirectUploadOptions, now: number) {
  const { accountId, jurisdiction, accessKeyId, secretAccessKey, bucketName } = options;
  const host = accountId + (jurisdiction === "global" ? "" : "." + jurisdiction) + ".r2.cloudflarestorage.com";
  const date = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const scope = day + "/auto/s3/aws4_request";
  const key = await mac(await mac(await mac(await mac("AWS4" + secretAccessKey, day), "auto"), "s3"), "aws4_request");
  const credential = accessKeyId + "/" + scope;
  return async (method: "PUT" | "POST", object: string, params: Record<string,string>,
    headers: Record<string,string>, expires?: number, body = "") => {
    const uri = "/" + escape(bucketName) + "/" + object.split("/").map(escape).join("/");
    const payload = method === "PUT" ? "UNSIGNED-PAYLOAD" : await digest(body);
    if (method === "POST") {
      headers["x-amz-date"] = date;
      headers["x-amz-content-sha256"] = payload;
    }
    const signed: Record<string,string> = { ...headers, host };
    const names = Object.keys(signed).sort();
    const fields = names.join(";");
    const canonical = names.map(name => name + ":" + signed[name] + "\n").join("");
    if (method === "PUT") {
      params = {
        ...params,
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": credential,
        "X-Amz-Date": date,
        "X-Amz-Expires": String(expires),
        "X-Amz-SignedHeaders": fields,
        "X-Amz-Content-Sha256": payload,
      };
    }
    const query = canonicalQuery(params);
    const request = [method, uri, query, canonical, fields, payload].join("\n");
    const signature = hex(await mac(key, ["AWS4-HMAC-SHA256", date, scope, await digest(request)].join("\n")));
    let url = "https://" + host + uri + "?" + query;
    if (method === "PUT") url += "&X-Amz-Signature=" + signature;
    else headers.authorization = "AWS4-HMAC-SHA256 Credential=" + credential + ", SignedHeaders=" + fields + ", Signature=" + signature;
    return { url, headers };
  };
}

// Part ETags are opaque provider identifiers, not necessarily MD5.
const etagPattern = /^[A-Za-z0-9_+=/-]{1,256}$/;

async function finish(options: R2DirectUploadOptions, to: string, upload: Multipart, parts: Part[], now: number) {
  // The Worker binding's complete() has no destination precondition. Only
  // CompleteMultipartUpload with If-None-Match:* can atomically publish it.
  const body = "<CompleteMultipartUpload>" + parts.map(({partNumber, etag}) => {
    if (!etagPattern.test(etag)) throw new Error("Invalid R2 part ETag");
    return "<Part><PartNumber>" + partNumber + '</PartNumber><ETag>"' + etag + '"</ETag></Part>';
  }).join("") + "</CompleteMultipartUpload>";
  const sign = await signer(options, now);
  const {url, headers} = await sign("POST", to, {uploadId: upload.uploadId},
    {"if-none-match":"*", "content-type":"application/xml"}, undefined, body);
  const response = await (options.fetch ?? fetch)(url, { method:"POST", headers, body, redirect:"error" });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 412) return null;
    throw new Error("R2 multipart completion rejected (" + response.status + ")");
  }
  // S3 can return an embedded error after a 200 status.
  const xml = await response.text();
  const etag = /<ETag>(?:&quot;|")?([a-f0-9]{32}(?:-\d+)?)(?:&quot;|")?<\/ETag>/i.exec(xml)?.[1];
  if (!etag || !/<CompleteMultipartUploadResult[\s>]/.test(xml) || /<Error[\s>]/.test(xml)) {
    throw new Error("R2 multipart completion failed");
  }
  return etag;
}

/** Spread the result into UploadServiceOptions. The edge and cell use the same store.
 * For multipart uploads PUT each part with its signed headers, then POST
 * { etags: string[] } in part order to the grant's /complete path. */
export function createR2DirectUploads(config: R2DirectUploadOptions): {
  store: UploadStore;
  presignStaging: NonNullable<UploadServiceOptions["presignStaging"]>;
} {
  const options = { ...config };
  const { bucket, jurisdiction, partBytes = 64 * 1024 ** 2 } = options;
  if (!/^[a-f0-9]{32}$/.test(options.accountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(options.bucketName)
      || !["global","eu","fedramp"].includes(jurisdiction) || !/^[A-Za-z0-9_-]+$/.test(options.accessKeyId) || !options.secretAccessKey
      || !Number.isSafeInteger(partBytes) || partBytes < 5 * 1024 ** 2 || partBytes > 512 * 1024 ** 2) {
    throw new TypeError("Invalid R2 direct upload configuration");
  }
  const now = () => options.clock?.now() ?? Date.now();
  const base = createR2UploadStore(bucket);
  const assertKey = (key: string) => {
    if (!key.startsWith(jurisdiction + "/") || !/^[a-z]+\/[^/]+\/[^/]+\/staging\/[a-f0-9-]{36}$/.test(key)
        || key.split("/").some(segment => segment === "." || segment === "..")) {
      throw new Error("Expected a staging key in the configured jurisdiction");
    }
  };

  const store: UploadStore = {
    ...base,
    async abortStaging(key, id) {
      assertKey(key);
      await bucket.resumeMultipartUpload(key, id).abort();
    },
    async completeStaging(key, id, etags) {
      assertKey(key);
      if (etags.some(etag => !etagPattern.test(etag))) throw new Error("Invalid R2 part ETag");
      await bucket.resumeMultipartUpload(key, id).complete(etags.map((etag, i) => ({ partNumber:i+1, etag })));
    },
    async promote(from, to, etag, bytes) {
      assertKey(from);
      if (to !== from.replace(/\/staging\/([^/]+)$/, "/uploads/$1")) throw new Error("Mismatched R2 promotion key");
      if (bytes === undefined || bytes <= partBytes) return base.promote(from, to, etag);
      const upload = await bucket.createMultipartUpload(to);
      let published = false;
      try {
        const parts: Part[] = [];
        for (let offset = 0; offset < bytes; offset += partBytes) {
          const length = Math.min(partBytes, bytes - offset);
          // R2 UploadPartCopy does not implement source If-Match. Each ranged
          // GET is independently pinned and its known-length stream is piped
          // directly to uploadPart. Never materialize a part in Worker memory.
          const part = await base.read(from, { offset, length }, etag);
          if (!part) return null;
          if (part.size !== bytes) {
            await part.body.cancel();
            return null;
          }
          parts.push(await upload.uploadPart(parts.length + 1, part.body));
        }
        const result = await finish(options, to, upload, parts, now());
        published = result !== null;
        return result;
      } finally {
        if (!published) await upload.abort();
      }
    },
  };

  return {
    store,
    async presignStaging({key, bytes, expiresAtMs, sha256}) {
      assertKey(key);
      const at = now();
      const ttl = Math.floor(expiresAtMs / 1000) - Math.floor(at / 1000);
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 5 * 1024 ** 3 ||
          !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300) throw new RangeError("Invalid staging grant");
      const sign = await signer(options, at);
      if (bytes <= partBytes) {
        const headers: Record<string, string> = { "content-length": String(bytes), "if-none-match": "*" };
        if (sha256 !== undefined) {
          if (!/^[a-f0-9]{64}$/.test(sha256)) throw new TypeError("Invalid SHA-256");
          headers["x-amz-checksum-sha256"] = btoa(sha256.match(/../g)!.map(pair => String.fromCharCode(parseInt(pair,16))).join(""));
        }
        return sign("PUT", key, {}, headers, ttl);
      }
      const upload = await bucket.createMultipartUpload(key);
      try {
        const parts = [];
        for (let offset = 0; offset < bytes; offset += partBytes) {
          const length = Math.min(partBytes, bytes - offset);
          const part = await sign("PUT", key, { partNumber: String(parts.length + 1), uploadId: upload.uploadId },
            { "content-length":String(length) }, ttl);
          parts.push(part);
        }
        return { uploadId: upload.uploadId, parts };
      } catch (error) {
        await upload.abort();
        throw error;
      }
    },
  };
}
