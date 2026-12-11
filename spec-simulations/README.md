# Executable simulations of design documents

Scripts that run on Node.js 24 with no dependencies. There are two kinds, and the runner reports them separately.

| Kind | Files | What a pass means |
| :--- | :--- | :--- |
| Checks of shipped code | `shipped_*.ts` | The code in `packages/` or the compiler binary did what the design document says. |
| Simulations of a design | `sim_*.ts` | A model written from a design document behaves the way the document says. **No shipped code runs.** A pass says the design is self-consistent, not that Premier implements it. |

The runner also checks the Markdown files: relative links resolve, and `SealedRef` / `SecretRef` are paired with the right tag numbers.

## Run

```bash
cargo build -p premier_compiler_cli   # two of the shipped-code checks call the compiler
pnpm test:spec-sims                   # node spec-simulations/run_all.ts
```

The last line reads like this:

```text
Documentation checks: passed. Checks of shipped code: 7 of 7 passed. Simulations of a design, no shipped code: 10 of 10 passed.
```

## Checks of shipped code

| Script | Runs | Checks |
| :--- | :--- | :--- |
| `shipped_cde_vectors.ts` | `@premierdev/cde` | The twelve `TV` vectors of `docs/specs/PREMIER_CDE_WIRE_SPEC.md` decode and re-encode, eight are produced from plain JS values, key order on the wire does not depend on insertion order, and reject vectors `AV-01` to `AV-08` fail with the code the spec names. |
| `shipped_sqlite_schema.ts` | `packages/runtime/src/schema.ts` | The schema the runtime really creates: every migration step applied, a second run changes nothing, no table near Cloudflare's 100-column limit, the runtime's retention and GC queries search by index (`EXPLAIN QUERY PLAN`), compensations ordered newest first. |
| `shipped_cron_dst.ts` | `nextCronFireUtcMs` | Ten clock changes (skipped and repeated wall times, 30 and 45 minute offsets, the day Apia skipped) under both policies. |
| `shipped_runtime_primitives.ts` | `evaluateGcra`, `IsolateMemoryLeaseTable` | Burst and retry-after arithmetic, a bound on admissions per second, and the per-object and per-isolate memory lease caps. |
| `shipped_sealedref_and_rpc_signing.ts` | `sealRef`, `verifySealedRef`, `signRpcRequest`, `verifyRpcRequest` | A sealed reference opens only for its own tenant, workflow, execution, step and purpose and only until it expires; a signed request is accepted once, for one cell, body and path. |
| `shipped_cfg_and_saga.ts` | the compiler and the runtime | Real TypeScript compiled and run: a committed step is not run again after a crash, retries share an idempotency key, cancel skips `catch` and runs `finally` and compensations, fan-out compensations unwind in order, `continueAsNew` refuses to drop a pending compensation. |
| `shipped_manifest_signing.ts` | `signManifest`, `verifyManifest` | An ML-DSA-65 bundle manifest verifies; a flipped bit, an unknown or inherited key id, or another domain is refused. |
| `shipped_lockfile_jcs.ts` | `premier-compile lock-verify` | The example lockfile verifies; key order and whitespace do not matter; an edited value or an integer past 2^53 is refused. |

## Simulations of a design, no shipped code

| Script | Design it models |
| :--- | :--- |
| `sim_design_schema_transactions.ts` | Statements from the design documents against the designed 21-table schema in `docs/specs/AUTHORITATIVE_SQLITE_SCHEMA.sql` (the runtime ships a smaller schema). |
| `sim_search_fts5.ts` | ADR-0029 full-text and vector tables, their triggers and the query sanitizer. |
| `sim_int8_vector_scan.ts` | ADR-0029 brute-force int8 vector scan. Prints its time on the machine it ran on. |
| `sim_fair_queue_and_ai_ledger.ts` | ADR-0023 weighted fair queue and ADR-0020 reserve-then-settle budget ledger, per tenant. The runtime ships the ledger per execution (tested in `tests/e2e/runtime/ai.test.ts`); the queue is design only. |
| `sim_drr_and_tier_b_lru.ts` | ADR-0009/0015/0021 round-robin alarm pump with a 4-slot cache of loaded versions. |
| `sim_webhooks_and_outbound_guard.ts` | ADR-0027 webhook signing, wrapped webhook secrets and outbound URL guard. |
| `sim_key_hierarchy_and_bundle_manifest.ts` | ADR-0007/0013/0025 key hierarchy and crypto-shredding, ADR-0009 signed bundle manifest. Manifest signing ships (`shipped_manifest_signing.ts`); the key hierarchy and a loader that checks the code hash are design only. |
| `sim_celld_s3_cas.ts` | ADR-0011/0025 self-hosted lease held with compare-and-swap, against an in-memory stand-in for S3. |
| `sim_ws_dual_gate_and_auth.ts` | ADR-0006/0013/0030 WebSocket session revocation, active execution cap and cookie CSRF check. |
| `sim_pitr_restore_and_search_epoch.ts` | ADR-0025/0027/0029 behaviour after a point-in-time restore. |

When one of these designs ships, replace its `sim_` script with a `shipped_` one that imports the real code, and delete the model.
