# ADR-0011: Zero-Lock-In Self-Hosting (`premier serve` on `workerd`+`celld`) & `premier replay` v1.5 Hook

> **Partial.** `premier serve` supervises native workerd and verifies cluster readiness. workerd coordinates per-object leases through conditional writes. Generated SQLite cells advance the boot epoch and live fiber tokens when ownership moves. [Two native processes](../../packages/cli/test/host-cluster.test.ts) exercise forwarding and takeover using separate directories and a local S3-compatible test store. [Stale writer tests](../../packages/cli/test/host-fence.test.ts) cover a return to the original node. [Replay](../../packages/cli/test/replay.test.ts) operates offline. Public-cloud failover, OCI provisioning and automated remote bundle publication remain outside this evidence. [Hosting guide](../../packages/cli/HOSTING.md) · [Implementation review](../IMPLEMENTATION_REVIEW.md)

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Portability & Observability Architecture
- **Depends On:** [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context

The #1 historical enterprise objection to Cloudflare Workers and Durable Objects was proprietary vendor lock-in. In October 2026, Cloudflare acquired Deno and **merged Deno's open-source `celld` directly into `workerd`**, enabling multi-node self-hosted Workers & SQLite Durable Objects coordinated purely via atomic conditional writes on S3, R2, or GCS (`workerd serve --experimental`, zero Raft/ZooKeeper required).

However, verified December 2026 `workerd` clustering has **four concrete limitations** that Premier MUST architect around from Day 1 so `premier serve` works cleanly out of the box:
1. **`kv_namespaces` and `queues` are FORBIDDEN in clustered mode** (`workerd` fails on startup if either is declared alongside `--cluster-addr`).
2. **Azure Blob Storage is unsupported** (bucket must support S3/R2/GCS conditional writes).
3. **No built-in `ctx.container` microVM orchestrator** inside standalone `workerd`.
4. **No zero-downtime rolling upgrades across cluster nodes** (all nodes must match code/config versions; node restarts drain active WS/requests).

Additionally, because Premier already routes 100% of external I/O, clock, RNG, Repository RPCs, and Container calls through its **Zero-Trust Typed Capability Membrane**, we should design a zero-overhead interceptor hook in v1 that unlocks deterministic **`premier replay`** (including `--live-fork` AI agent iteration) in v1.5 with zero user code changes.

---

## 2. Decisions

### 2.1 Three-Target Unified Deployment Matrix (`@premierdev/runtime-adapter`)

One codebase and one `types.lock` target all three environments seamlessly:

| Capability | `premier dev` (Local) | `premier deploy` (Cloudflare Edge) | `premier serve` (Self-Hosted `workerd`+`celld`) |
| :--- | :--- | :--- | :--- |
| **JS/Wasm Runtime** | Vite 8 + `@cloudflare/vite-plugin` + embedded `workerd` | Cloudflare Workers | Open-source `workerd serve --experimental` (Docker / bare-metal / K8s) |
| **Stateful Cells (`cell`)** | Local SQLite (`.premier/state/`) | Cloudflare DO SQLite (10 GB, PITR) | Clustered `workerd` DO SQLite backed by S3/R2/GCS CAS leases (`WORKERD_CLUSTER_BUCKET`) |
| **Isolated Facets** | Local `ctx.facets` | Cloudflare DO Facets (`ctx.facets`) | `workerd` `ctx.facets` (bundled atomically into root DO bucket log!) |
| **Pinned Legacy Versions** | Local `worker_loaders` + `.premier/bundles/` | Cloudflare Dynamic Workers (Tiered slots + Version-Sharded Offload) + `env.PREMIER_BUNDLES` | `workerd` `worker_loaders` (`--experimental`) + **`S3BundleStoreAdapter`** (SigV4, `ML-DSA-65` (FIPS 204) verified) |
| **Spillover Blobs (>512 KiB) & Container IO (>10 MiB)** | Local `.premier/blobs/` | `env.PREMIER_BLOBS` (R2, AES-256-GCM + HMAC CAS) | **`S3BlobStoreAdapter`** (SigV4 S3/MinIO/R2/GCS, identical AES-256-GCM + HMAC CAS) |
| **Containers (`container`)** | Local Docker/Podman sidecar (`OciContainerAdapter`: Unix socket / loopback TCP + ephemeral bearer token emulating `SANDBOX_TRANSPORT: "rpc"`) | Cloudflare Containers (`this.ctx.container`, `SANDBOX_TRANSPORT: "rpc"`) | `OciContainerAdapter` (Docker/Podman/K8s Unix socket or mTLS loopback TCP + per-container ephemeral bearer token + local SSRF-proof HTTP/HTTPS egress proxy) |
| **Coordination, Flags & Key Hygiene** | Single-node localhost (auto-injects `nodejs_als`; local `eu`/`fedramp` jurisdiction bucket emulation!) | Cloudflare Global Edge (auto-injects `nodejs_als`; real jurisdictional R2/DO routing) | S3/R2/GCS CAS leases (~20s lease, epoch-fenced into `_premier_fibers.fencing_token` + `_premier_meta.boot_epoch`; auto-injects `nodejs_als`; **HKDF-SHA256** domain-separated subkeys from `WORKERD_CLUSTER_KEY` with `kid` rotation, ADR-0013) |

### 2.2 Portable Core Invariant & Self-Hosted Edge Hardening
- Premier's portable core relies **exclusively** on **DO SQLite + S3-compatible object storage + `workerd` isolate loader + optional OCI container runtime** (ZERO `kv_namespaces` or `queues`!). Durable async messaging and crash-proof `0→1`/`1→0` version-presence transitions use `_premier_outbox` (ADR-0009 v3); `premier.config.ts` auto-injects `compatibility_flags: ["nodejs_als"]` into every generated `wrangler.jsonc` / `workerd` config (ADR-0019).
- **Mandatory Self-Hosted Security Posture (ADR-0013):**
  - Strip untrusted `CF-Connecting-IP`, `X-Forwarded-For`, and `Cf-Access-*` headers unless arriving over mTLS or an explicit `trustedProxies` CIDR allowlist.
  - Wrap `workerd` in Firecracker/gVisor/VM isolation if executing untrusted user/AI code off-Cloudflare, and use blue/green drain during cluster upgrades.
  - Note that `ctx.facets` are strictly trusted-only and optional for pure portable deployments.

### 2.3 `premier serve` CLI & Build Output
`premier build --target self-host` emits `dist/wrangler.json` (natively parsed by `workerd serve`) and uploads immutable `dist/bundles/<bundleHash>.mjs` chunks to the configured S3/MinIO/R2/GCS bucket.
```bash
premier serve \
  --bundle ./dist \
  --cluster-bucket s3://premier-prod-state/acme-billing \
  --cluster-key-file /run/secrets/cluster-key \
  --cluster-addr 10.0.4.12:7000 \
  --cluster-advertise 10.0.4.12:7000 \
  --s3-endpoint https://minio.internal:9000 \
  --port 8787
```

### 2.4 v1 Zero-Overhead `CapabilityInterceptor` Hook → v1.5 `premier replay`

Embed a minimal interceptor interface into Premier's capability membrane in v1 (defaulting to a statically elided `NoopInterceptor` when `traceMode === "off"`: **0% hot-path overhead**):

```ts
export interface CapabilityInterceptor {
  onBeforeCall(ev: {
    executionId: string;
    bundleHash: string;
    seq: number;
    capability: "step" | "repo" | "container" | "clock" | "random" | "event";
    target: string;
    args: unknown;
  }): Promise<{ shortCircuit: true; result?: unknown; error?: SerializedError } | { shortCircuit: false }>;

  onAfterCall(ev: {
    executionId: string;
    seq: number;
    durationMs: number;
    result?: unknown;
    error?: SerializedError;
    meta?: { llmTokens?: { in: number; out: number }; httpStatus?: number };
  }): Promise<void>;
}
```

**v1.5 Capabilities Unlocked With Zero User Code Rewrite (per ADR-0013):**
1. **Record Mode (`traceMode: "record"`):** Scrubs `Secret<T>`, `Redacted<T>`, auth headers (`Authorization`, `Cookie`, `X-Api-Key`), and token regexes **BEFORE buffering**, encrypts with AES-256-GCM (`k_replay(tenantId)`) + HMAC-SHA256 footer, and flushes to **`replays/v1/${tenantId}/${executionId}/${bundleHash}.ndjson.zst.enc`** via `ctx.waitUntil` (default 14-day TTL + GDPR crypto-shredding).
2. **Deterministic Offline Replay (`premier replay <executionId>`):** Verifies HMAC footer, enforces **`maxDecompressedBytes = 64 MiB`** (defeating Zstd zip-bombs), boots local `workerd` with `ReplayInterceptor`, and replays every step (including multi-turn LLM tool chains) in milliseconds at **$0 API cost**.
3. **Counterfactual Live Fork (`premier replay <executionId> --at-step 11 --live-fork --patch ./src`):** Replays steps `0..11` deterministically ($0), then flips the membrane interceptor to live execution from step `12` onward with external side-effecting egress **hard-denied/stubbed by default**!

---

## 3. Consequences

- **Positive:** Eliminates vendor lock-in with open-source portability across Cloudflare and self-hosted `workerd`+`celld` + S3/MinIO/GCS deployments, and enables built-in deterministic offline replay and `--live-fork` AI-agent iteration without requiring external tracing infrastructure.
- **Negative / Risks:** Clustered `workerd` write latency equals S3/R2/GCS RTT (~15-50 ms per acknowledged batch); Premier mitigates this naturally by batching domain writes + checkpoint + outbox into a single `transactionSync` commit per turn (ADR-0010).
