# ADR-0028: Edge Static Assets, Full-Stack Routing, Durable File Uploads & Media Pipelines (`premier.upload`)

> **Implementation in 0.1.3.** The [router](../../packages/runtime/test/router.test.ts) keeps API routes ahead of public assets. The [upload service](../../packages/runtime/test/uploads.test.ts) tracks pending writes, quarantine, active files and cleanup. The [R2 adapter](../../packages/runtime/src/uploads-r2.ts) signs five-minute staging PUTs and multipart plans, streams ETag-pinned reads, and publishes immutable objects with a destination precondition. The edge can verify a supplied SHA-256 through Worker DigestStream. A staging cleanup record survives successful promotion and user deletion until the signed URLs expire. Hosts still provision credentials, CORS, lifecycle rules, scanning and media processing.
>
> **Provider-specific decision.** [R2's S3 compatibility table](https://developers.cloudflare.com/r2/api/s3/api/) lists source If-Match as unsupported for UploadPartCopy. The adapter therefore reads each range with the verified ETag and sends the stream to the multipart writer. It signs `If-None-Match: *` on the final CompleteMultipartUpload request. [Local tests](../../packages/runtime/test/uploads-r2.test.ts) exercise the R2 binding and check signed requests. A real S3 endpoint and bucket lifecycle rules require deployment-specific verification.

- **Status:** Accepted
- **Date:** 2026-12-09
- **Related:** ADR-0002 (Vite/Astro), ADR-0007 & ADR-0025 (`_premier_blob_refs` & PITR GC), ADR-0010 (`premier.container`), ADR-0013 (`SealedRef`), ADR-0016 & ADR-0022 (Full-Stack SSR), ADR-0019 (Workers Static Assets)

## 1. Context & Problem

Full-stack applications built on Premier routinely ingest 50 MB-5 GiB PDFs, images, and videos while serving bundled SPAs or SSR frontends (Vite 8 Environment API, Astro, TanStack Start) from the same origin. Naive implementations fail on five failure modes:

1. **Durable Object 128 MiB OOM & Wall-Time Billing:** Streaming uploads through a Durable Object buffers multi-megabyte payloads inside the isolate and holds the DO active for tens of seconds over slow mobile links, burning DO duration billing and blocking single-threaded SQLite turns.
2. **Orphaned R2 Objects & Multipart Leaks:** Clients that abort mid-upload leave unreferenced objects and open multipart sessions in R2 with no atomic ledger tying them to a tenant cell.
3. **MIME Spoofing & Stored XSS:** Trusting client-supplied `Content-Type` headers or serving uploaded `.svg`/`.html` inline on the app origin enables same-origin XSS and polyglot payloads.
4. **In-Isolate Media Processing:** Running ClamAV, FFmpeg, PDF text extraction, or `sharp` transforms inside a Worker or DO exhausts CPU limits and 128 MiB RAM.
5. **Static Asset vs. API Routing Ambiguity:** Misconfigured asset fallbacks either incur billable Worker invocations for every JS/CSS/image request or shadow `/__premier/*` runtime and webhook endpoints.

Premier v5 solves all five with **zero `kv_namespaces`** and **zero Cloudflare `queues` bindings**, reusing jurisdiction-pinned R2 buckets (`PREMIER_BLOBS`, `PREMIER_BLOBS_EU`, `PREMIER_BLOBS_FEDRAMP`; `S3BlobStoreAdapter` on self-hosted `premier serve` / `workerd`+`celld`), `_premier_blob_refs`, `SealedRef` (`Tag 40964`), `premier.container`, and Cloudflare Workers Static Assets.

## 2. Zero-DO-Buffering Upload Protocol (`premier.upload`)

Uploads are declared with a statically checked policy and execute across three decoupled phases so file bytes **never enter a Durable Object**.

```ts
export const invoiceUpload = premier.upload.policy({
  name: "invoice-pdf",
  maxBytes: 50 * 1024 * 1024, // required (<= 5 GiB)
  allowedMime: ["application/pdf", "image/png", "image/webp"],
  visibility: "private",      // default; "public" requires explicit opt-in
  onUploadComplete: processInvoiceWorkflow, // optional durable cell workflow
});
```

### Phase 1: Authorize & Mint `PENDING` Lease (`< 2 ms` DO Turn, v5.2 Staging-Isolated)

Inside a Cell handler, `const grant = await ctx.uploads.presign(invoiceUpload, { filename, declaredMime, sizeBytes })`:
1. Verifies `ctx.auth` and checks `sizeBytes <= policy.maxBytes`, filename sanitization, and `declaredMime ∈ policy.allowedMime`.
2. Allocates a UUIDv7 `upload_id` (`blob_id`) and inserts a `PENDING` row into `_premier_blob_refs` (`ADR-0007`/`0025`) with `blob_kind = 'upload'`, `content_hmac = NULL` (allowed because spillover CAS dedup index is strictly scoped to `blob_kind = 'spillover' AND content_hmac IS NOT NULL`!), `r2_key = "${jur}/${cellIdHex}/uploads/${upload_id}"`, `staging_r2_key = "${jur}/${cellIdHex}/staging/${upload_id}"` (for Direct S3 Mode), optional `multipart_upload_id`, `kid = active_key_version`, `byte_length = sizeBytes`, and `gc_after = now + (directSinglePart ? 5m : 15m)` in one `transactionSync()`.
3. Mints a short-lived jurisdiction-pinned **`SealedRef` Upload Capability** (`Tag 40964`, `ADR-0013`) binding `(cellIdHex, upload_id, jur, maxBytes, allowedMimeHash, exp, mode)` via AES-256-GCM/HMAC-SHA256:
   - **Proxy Mode (`<= 100 MiB`, default for browsers, zero CORS/S3-creds):** returns `PUT /__premier/upload/:token` (or multipart `/part/:n`) handled by the stateless Edge Worker (routes `> 100 MiB` strictly to Direct S3 Mode to respect Cloudflare Worker request body ceilings).
   - **Direct S3 Mode (opt-in / `> 100 MiB` native & SDK clients):** returns an R2 S3 Presigned PUT / CreateMultipartUpload URL scoped **STRICTLY to `staging_r2_key` (`${jur}/${cellIdHex}/staging/${upload_id}`: NEVER `/uploads/`!)**, signing exact `Content-Length` (and `x-amz-checksum-sha256` for single-part) with tight TTL (`<= 5m` single-part, `<= 15m` multipart).

If the client disconnects or never commits, the `PENDING` row expires at `gc_after` and Alarm Pump P2 calls `abortMultipartUpload(staging_r2_key, multipart_upload_id)` (when non-null), deletes `staging_r2_key`, and purges the row - backed by mandatory R2 bucket Lifecycle Rules (`AbortIncompleteMultipartUpload` after 1 day + expire `*/staging/*` after 1 day, verified by `premier doctor` `DOC-08`!) as defense-in-depth.

### Phase 2: Zero-DO Streaming Ingest (`0 ms` DO Duration, `0 B` DO RAM)

In Proxy Mode (`<= 100 MiB`), the stateless Edge Worker verifies the `SealedRef` signature, expiry, and jurisdiction bucket routing (`PREMIER_BLOBS*` / `S3BlobStoreAdapter`), then streams `request.body` without ever calling `req.arrayBuffer()` (zero isolate OOM!):
1. Enforces `Content-Length <= maxBytes` and tracks live streamed bytes (aborting with `413` if a chunked stream exceeds `maxBytes`).
2. Peeks the **first 4 KiB** via a `TransformStream` to sniff magic bytes (`file-type` signatures + UTF-8/XML checks) - **never trusting client `Content-Type`** (noting magic-byte peeking validates MIME consistency and is paired with response sandboxing + optional async AV quarantine to defeat polyglots like PNG+HTML or ZIP/APK). Mismatches against `allowedMime` immediately abort the stream with `415 Unsupported Media Type`.
3. Computes streaming SHA-256 while piping via `FixedLengthStream` / `R2MultipartUpload` directly to `${jur}/${cellIdHex}/uploads/${upload_id}`.

### Phase 3: Atomic Staging-to-Immutable Promotion & Durable Container Media Pipeline (v5.2 TOCTOU-Proof)

The client calls `POST /__premier/upload/:token/complete` (or automatically at end-of-stream for single-shot proxy uploads):
1. **Atomic Single-Call Verification + `CopyObject If-Match` Promotion (Eliminates Post-Commit Presigned-URL Overwrite TOCTOU!):**
   - For Direct S3 Mode, the Edge Worker executes **one** atomic R2 `get(staging_r2_key, { range: { offset: 0, length: 4096 } })` reading magic bytes, `size`, and `etag` in a single request (zero `HEAD`/Range race!).
   - It then promotes server-side via R2 S3 `CopyObject` (`UploadPartCopy` if `> 5 GiB`) from `staging_r2_key` to immutable `r2_key` (`${jur}/${cellIdHex}/uploads/${upload_id}`) with **`x-amz-copy-source-if-match: <verified_etag>`** (atomically aborting with `412` if tampered mid-flight!), and immediately `DELETE`s `staging_r2_key`: making it mathematically impossible for a still-valid presigned PUT URL to overwrite an `ACTIVE` object after verification!
2. Calls the owning Cell's internal commit RPC. Inside a single `transactionSync()`, the Cell strictly transitions `_premier_blob_refs` **`PENDING → ACTIVE`** (or **`PENDING → QUARANTINED`** when async ClamAV scanning is enabled, promoting `QUARANTINED → ACTIVE` once clean), sets **`domain_ref_count = 1`** by default (Split Refcount Rule: domain-owned uploads stay `ACTIVE` across `ctx.continueAsNew` P2 frame reaping - which ONLY decrements `workflow_ref_count`! Only explicit `scope: "ephemeral"` uploads start with `domain_ref_count = 0` and can be promoted via `ctx.uploads.pin(handle)` inside `transactionSync()`; `ctx.uploads.delete(handle)` clears `domain_ref_count`, transitioning to `DELETING` iff `workflow_ref_count == 0 AND domain_ref_count == 0`!), persists verified `etag`, `byte_length`, and `content_sha256`, nulls `staging_r2_key`/`multipart_upload_id`, and returns a compact **`UploadHandle`** (`Storable` CBOR struct containing `{ uploadId, cellId, jur, sizeBytes, mime, sha256, etag }`: file bytes are **never** inlined into workflow checkpoints or SQLite rows). Reads pass `onlyIf: { etagMatches: row.etag }` to fail closed on out-of-band tampering.
3. If `policy.onUploadComplete` is set, the same `transactionSync()` enqueues the durable workflow step in the Cell's SQLite ledger (zero Cloudflare Queues). Heavy processing (ClamAV virus scan, FFmpeg transcode, PDF OCR, `sharp` thumbnails) runs inside `premier.container` (`ADR-0010`): the workflow mints a short-lived (`<= 5m`) read-only `SealedRef` URL and passes it to the container - **never raw R2 credentials**. Derived variants are written back through the same scoped `PENDING → ACTIVE` upload flow.

## 3. Secure Downloads & Deterministic Edge Asset Routing

### Signed Downloads (`ctx.uploads.signDownload`)

```ts
const url = await ctx.uploads.signDownload(handle, {
  ttlSec: 300,
  disposition: "attachment", // mandatory default
  filename: "invoice-2026.pdf",
});
```

- `signDownload` mints a jurisdiction-pinned, tenant-verified `SealedRef` (`Tag 40964`) URL (`GET /__premier/download/:token`, recommended on a dedicated sandboxed origin `uploads.<domain>`) validated statelessly at the Edge Worker (supporting HTTP `Range` requests and `onlyIf: { etagMatches }`) while reading from the matching `PREMIER_BLOBS*` bucket.
- Default response headers for private uploads: `Content-Disposition: attachment; filename="..."`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `Content-Security-Policy: default-src 'none'; sandbox` (never serving untrusted SVG/HTML inline on the app origin!).
- CDN-cached public assets require explicit `visibility: "public"` on the policy (emitting `Cache-Control: public, max-age=31536000, immutable` on content-addressed URLs) and disallow active scriptable MIME types unless served from a dedicated isolated asset domain.

### Deterministic Full-Stack Route Precedence

`@premierdev/vite` (Vite 8 Environment API) and `@premierdev/astro` (`ADR-0002`/`0016`/`0022`) compile `premier.config.ts` into `wrangler.jsonc` `assets` (`ADR-0019`) with strict 4-tier precedence:

| Priority | Route Class | Execution Path | Worker Cost |
| :--- | :--- | :--- | :--- |
| **1** | `/__premier/*` (RPC, WS, MCP, uploads, downloads, health) | `run_worker_first` → Premier Edge Runtime | Worker |
| **2** | User `premier.worker` & `premier.webhook` API routes | `run_worker_first` → Generated API Router | Worker |
| **3** | Static build outputs (`dist/client/*`: JS, CSS, fonts, images) | Cloudflare Workers Static Assets (`ASSETS`) | **Zero Worker invocations** |
| **4** | Fallback (`single-page-application` or Astro / TanStack Start SSR) | `not_found_handling: "single-page-application"` or Worker SSR via `env.ASSETS.fetch()` | Zero (SPA) / Worker (SSR) |

```jsonc
// Generated wrangler.jsonc excerpt (zero kv_namespaces, zero queues)
{
  "assets": {
    "directory": "./dist/client",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application", // or "none" for Astro/TanStack SSR
    "run_worker_first": ["/__premier/*", "/api/*", "/webhooks/*"]
  }
}
```

On self-hosted `premier serve`, `workerd` mirrors this exact 4-tier routing table using an embedded static asset service bound to `ASSETS`.

## 4. Compiler Diagnostics (`PREMIER_E314`-`PREMIER_E316`)

| Code | Severity | Trigger & Remediation |
| :--- | :--- | :--- |
| `PREMIER_E314` | Error | Non-serializable streaming/file handle (`File`, `Blob`, `ReadableStream`, `WritableStream`, `TransformStream`, `FormData`, `Request`, `Response`) passed as a durable `step`, workflow, or Cell RPC argument. Pass an `UploadHandle` obtained from `ctx.uploads` instead. (`Uint8Array`/`ArrayBuffer` remain valid `Storable`, auto-spilling `> 512 KiB` with a `16 MiB` runtime isolate-OOM guard.) |
| `PREMIER_E315` | Error | `premier.upload.policy` omits `maxBytes`, sets `maxBytes > 5 GiB`, or specifies an empty/wildcard (`*/*`) `allowedMime` without `allowArbitraryBinary: true`. |
| `PREMIER_E316` | Error | `signDownload` or `visibility: "public"` serves untrusted active MIME types (`text/html`, `image/svg+xml`, `application/xhtml+xml`, `text/javascript`) with `disposition: "inline"` without an isolated asset domain or sanitizer policy. |

## 5. Consequences & Verification

### Consequences
- **Positive:** Uploads scale to 5 GiB with zero DO memory or duration pressure; static frontend assets bypass Worker invocations entirely; zero KV/Queues dependencies preserve single-binary `premier serve` parity; `SealedRef` + magic-byte sniffing eliminate CORS secret exposure and MIME-spoof XSS.
- **Trade-offs:** Proxy Mode streams through the Edge Worker (constant `< 2 MiB` streaming RAM); Direct S3 Mode requires one extra 4 KiB `Range` read on commit for magic-byte verification.

### Verification Plan
1. **Orphan GC on Aborted Upload:** Start a presigned upload, upload partial bytes/parts, drop connection without calling `/complete`, advance clock past `gc_after` (`15m`), and assert the Cell GC alarm transitions/removes the `PENDING` row and `HEAD` on R2 returns `404` with zero active multipart uploads.
2. **Magic-Byte MIME Spoof Rejection:** Upload an HTML `<script>` file and an ELF binary claiming `Content-Type: image/png` against an `image/png`-only policy (both Proxy and Direct S3 modes); verify `415` rejection and zero `ACTIVE` rows in `_premier_blob_refs`.
3. **100 MiB Streaming Memory & DO Budget:** Stream a 100 MiB upload over throttled bandwidth; assert Worker peak RSS `< 2 MiB`, DO memory delta `0 B`, and combined Phase 1 + Phase 3 DO execution `< 4 ms`.
4. **GDPR Tenant Shred (`< 60s`):** Execute `premier tenant shred <tenantId>` on a cell with 500 uploaded blobs; verify `_premier_blob_refs` tombstoning, tenant `kid` key destruction, and full prefix deletion of `${jur}/${cellIdHex}/uploads/*` (bypassing 31d `pitrSafeMode` floor under explicit shred) completing in `< 60s`.
5. **Route Precedence E2E:** Against Vite 8 SPA and Astro SSR fixtures, verify `/__premier/*` and `/api/*` hit the Worker, hashed static assets hit `ASSETS` with zero Worker execution, and unknown client routes resolve to SPA/SSR fallback.
