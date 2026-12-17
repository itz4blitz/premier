# Premier implementation review

The [0.1.2 release review](releases/REL-0.1.2.md) records regression coverage and upgrade requirements for schema 16. The [ADR index](adr/README.md) separates current capabilities from proposed contracts.

## PostgreSQL worker

[ADR-0031](adr/ADR-0031-one-engine-postgres-store.md) runs the same engine inside any Node app and keeps each execution in PostgreSQL. It ships in 0.1.9.

| Question | Evidence | Boundary |
| --- | --- | --- |
| Does the workflow language behave the same on both stores? | [One suite for SQLite and PostgreSQL](../packages/runtime/test/worker.test.ts) | The suite does not cover model calls, secrets, spillover or upgrade lenses on this host. |
| Do executions survive worker deaths? | [Random kills with four processes](../packages/runtime/test/worker-kill.test.ts) | A provider must ignore repeated keys. A step interrupted more often than its attempts allow fails. |
| Does a plain app work end to end? | [HTTP example](../examples/postgres-worker/server.test.ts) | It has no authentication. |
| What is refused? | [Registration checks](../packages/runtime/test/worker.test.ts) | Cell-wide features need a cell host. Finished executions are not removed yet. |

## Framework review for 0.1.8

See the [0.1.8 release notes](releases/REL-0.1.8.md). This release adds a persistent single-owner Node 24+ SQLite cell host (`openNodeSqliteStorage` from `@premierdev/runtime/node-sqlite`, `startCellAlarms`, and the `CellStorageAdapter` alias) and advances the runtime schema from 16 to 17. Custom `workerd` hosts without native KV move application-owned keys out of `_premier_meta` into `_premier_app_kv` during upgrade.

On the compiler and runtime side, unsafe method lookups across awaited arguments now fail compilation with `PREMIER_E105`, replacing a named timer updates its identity and payload together with timer-generation checks on delivery and acknowledgement, and eligible ordinary waits commit the event and ready frame together. The [cold restart harness](../benchmarks/hosts.md) exercises persistent Node SQLite and local `workerd` across restarts; the Node cell host has no distributed failover and relies on the operator for persistent storage, routing, backups and process supervision.

## Framework review for 0.1.7

See the [upgrade notes](releases/REL-0.1.7.md). The [compiler tests](../tests/e2e/compiler/await-positions.test.ts) compare ordered step calls across eviction, including when a caught conversion error hides a side effect. The [alarm tests](../tests/e2e/runtime/tenant-fairness.test.ts) deliver events during and immediately after a turn. The [restore tests](../tests/e2e/runtime/restore-snapshot.test.ts) retain a dead-letter pin after removing its parent execution.

The isolated latency check reports five samples and enforces median budgets. Set `PREMIER_CHECK_LATENCY=1` when running the vertical slice tests to reproduce it.

## Framework review for 0.1.6

The [0.1.6 upgrade notes](releases/REL-0.1.6.md) cover shared queue limits, restore epoch reservations and iterator behavior. The [hosted drill](../benchmarks/hosted.md) measures scheduled arrival delay, two HTTP requests per approval, a separate receipt lookup and per-cell latency on disposable SQLite Durable Objects.

| Question | Evidence | Boundary |
| --- | --- | --- |
| Can one tenant fill a shared queue? | [Waiting caps and weighted grants](../tests/e2e/runtime/tenant-fairness.test.ts) | Enforce trusted identities and consistent limits per key. There is no fleet-wide scheduler. |
| Can a parked approval survive the loss of its cell? | [Independent backup](../apps/demo/test/drill-worker.ts) and [restore journal failures](../tests/e2e/runtime/restore-snapshot.test.ts) | The hosted fixture uses a synthetic hold receipt. Rehearse native provider rewind, real keys, blobs and routing with the [operator runbook](RESTORE_DRILL.md). |
| Do compiled iterators follow JavaScript? | [Nested defaults, generator close and early exits](../tests/e2e/compiler/await-positions.test.ts) | Use plain arrays when control flow requires a saved cursor. |
| What latency can an application expect? | [Hosted results](../benchmarks/hosted.md) | Measure your own traffic mix, region, external calls and peak heap before setting objectives. |

## Framework review for 0.1.5

[GH-10](https://github.com/itz4blitz/premier/issues/10) follows the [0.1.4 terminal event optimization](releases/REL-0.1.4.md) through the ordinary driver, compiler, storage adapters and deployment tooling. See the [upgrade notes](releases/REL-0.1.5.md) before changing a deployment lock.

| Area | Evidence | Remaining work |
| --- | --- | --- |
| Event admission | [Parked, buffered and child waits](../tests/e2e/runtime/hydration-admission.test.ts) and [rollback](../tests/e2e/runtime/branch-cleanup.test.ts) | Calibrate the decoded-size estimate against actual peak heap under concurrent traffic. Check a mixture of large payloads, busy cells and idle cells. |
| Latency | The [hosted drill](../benchmarks/hosted.md) records p95 and p99 for two fixed arrival rates on disposable Durable Objects. | Repeat it with your own traffic and region. Record queue delay, fairness across tenants and provider latency separately. |
| Language fidelity | [Destructuring across waits](../tests/e2e/compiler/await-positions.test.ts) and [binary value ownership](../packages/cde/test/cde.test.ts) | Nested array patterns, defaults and `for…of` loops can still exhaust an iterator before the body finishes. Use finite, side-effect-free sources there. |
| First deploy and upgrades | [Installed starter](../scripts/pack-smoke.ts), [deployment inputs](../packages/cli/test/project-lock.test.ts) and [previous releases](../scripts/verify-upgrade.ts) | Rehearse failover from an independent backup on the target host. Verify credentials, resource identities, routing, retained workflow versions and provider reconciliation. |

The [ADR index](adr/README.md) still marks partial implementations individually. In particular, keep public demo execution restricted to deployed templates and test migrations against retained production plans before a rollout.

## Framework review for 0.1.3

This revision keeps schema 16. A nested workflow stores its callers in the same checkpoint graph as its active locals. A parked stack needs the original compatible plan, including the module's helper table. Retain that build through a rollout. Test [nested returns and exceptions](../tests/e2e/runtime/durable-functions.test.ts) and [child cleanup](../tests/e2e/runtime/branch-cleanup.test.ts) before changing its helpers.

The [native session](../packages/cli/test/native-session.test.ts) shares compiler work within a build. [Vite](../packages/vite/README.md) uses the session for multi-target builds and retains development versions. The optional [TypeScript checker](../tests/e2e/semantic/tsgo.test.ts) resolves package exports. The [browser compiler](../apps/demo/test/wasm.test.ts) runs locally on edited text. Only deployed templates can execute on the demo service.

The [cluster host](../packages/cli/HOSTING.md) uses workerd ownership and fences stale writers. The [recovery coordinator](../packages/runtime/test/dr-recovery.test.ts) records provider receipts and retries unfinished work. The [fleet CLI](../packages/cli/test/version-fleet.test.ts) needs every relevant database path. Rehearse these operations against the target deployment before relying on a recovery deadline.

Run `pnpm test:fuzz:extended` for the [stratified workload](../scripts/fuzz-differential.ts) and [negative cases](../scripts/fuzz-negative.ts). Use the [ADR index](adr/README.md) for the scope of each result.

## Framework review for 0.1.2

Keep durable decisions in the cell, stream bytes through the Worker, and give external effects stable identities. Preserve this separation in every adapter. These tests exercise the interfaces that cross those boundaries.

| Area | Executable evidence | Boundary to verify in your app |
| --- | --- | --- |
| Authoring and testing | [Absolute deadlines and events](../tests/e2e/runtime/scheduling-sugar.test.ts), [failure scenarios](../packages/testing/test/scenario.test.ts), [offline replay](../packages/cli/test/replay.test.ts) | Named checkpoints must survive refactors. Replaying recorded requests cannot certify arbitrary provider code. |
| Wire and storage | [Client adapters](../packages/client/test/adapters.test.ts), [Cap’n Web gateway tests](../packages/client/test/), [Rust checkpoint codec](../crates/premier_cde/) | The application selects the public capability surface. Rust handles the wire representation and requires a JavaScript host for full language-specific validation. |
| Long-running versions | [Parked execution upgrades](../tests/e2e/deploy/manual-upgrade.test.ts), [signed versions](../packages/runtime/test/versions.test.ts), [inventory](../packages/cli/test/versions.test.ts) | The operator must retain executable artifacts and reconcile the inventory for all cells before removing a version. |
| Delivery and file handling | [Durable alarms](../packages/runtime/test/service-alarms.test.ts), [webhooks](../packages/runtime/test/webhooks.test.ts), [R2 upload races](../packages/runtime/test/uploads.test.ts), [routing](../packages/runtime/test/router.test.ts) | Supply external idempotency, signing keys, scoped storage, scanning, lifecycle rules and protected egress. Register each alarm service again on cold start. |
| Retrieval and identity | [Tenant search](../packages/runtime/test/search.test.ts), [authorization and session lifecycle](../packages/runtime/test/auth.test.ts) | Configure the identity and embedding providers, tenant routing, and revocation delivery. SCIM coverage is limited to the documented Users operations. |
| Native host | [Clean build, state and process restart](../packages/cli/test/host.test.ts), [signed package smoke](../scripts/pack-smoke.ts) | The single-host path exercises native workerd. Cluster failover and recovery under load require a separate deployment drill. |

## Initial milestone review

The [initial public milestone](adr/ADR-0012-differential-fuzzing-verification-and-roadmap.md) centers on a durable AI workflow with human approval. The release candidate can take an order through a signed request, model call, payment reservation, cold wait, approval, capture or reversal. The supported production target is a Worker with SQLite Durable Objects. The application owns identity, provider reconciliation and retained deployment artifacts.

| Area | What to run | Limit |
| --- | --- | --- |
| Typed TypeScript and durable control flow | [Replay storage](../tests/e2e/compiler/replay-storage.test.ts), [operand evaluation](../tests/e2e/compiler/early-operand-order.test.ts), `pnpm test:fuzz:extended` | The compiler covers a documented subset. Type projections can lose information at opaque boundaries. |
| Browser, Worker and cell | [Three-environment Vite build](../packages/vite/test/build.test.ts), [independent Cap’n Web HTTP client](../packages/client/test/capnweb.test.ts), [signed pipeline](../tests/e2e/cloudflare/signed-pipeline.test.ts) | Applications expose explicit methods at the edge. The cell protocol is private to Premier. |
| Eviction and external writes | [HTTP disconnect](../tests/e2e/runtime/provider-disconnect.test.ts), [ambiguous step recovery](../tests/e2e/runtime/ambiguous-step-recovery.test.ts) | Verify idempotency and lookup support with the actual provider before moving funds. |
| Cold alarms and restore | [Alarm backlog](../tests/e2e/runtime/alarm-recovery-batch.test.ts), [disk restore](../tests/e2e/runtime/restore-snapshot.test.ts), [registry in workerd](../tests/e2e/cloudflare/registry-workerd.test.ts) | Memory admission uses estimates of decoded checkpoint sizes. A hosted restore drill requires the deployment's backups, keys and independent registry. |
| Adoption and upgrades | [Platform installs](../scripts/verify-platform-install.ts), [previous release upgrades](../scripts/verify-upgrade.ts), [deployment guard](../packages/cli/test/project-lock.test.ts) | The release tests do not measure account setup time, Cloudflare deployment time or idle billing. |

## Historical baseline

Reviewed locally on 2026-12-11. The baseline covers eight commits from `20466bb` to `8f25ce2`, the unfinished recovery, security and metering changes, and the fixes in this working tree. This review describes source behavior. A published package, a live deployment or a production recovery drill requires its own evidence.

## Verdict

**Premier has a working durable TypeScript compiler and SQLite runtime. The full platform remains incomplete.** At the 0.1.1 baseline, four proposed capabilities lacked a product API. Use the [current decision index](adr/README.md) for the follow-up review. A feature with a working implementation may still have open deployment, portability or performance requirements.

The most useful promise to keep is simple. A developer can write a long-running business process as ordinary TypeScript, point to the places where it might repeat work, and safely resume it after an eviction or a deployment. The [vision](adr/ADR-0001-vision-positioning-and-prior-art-boundaries.md) now gives that promise measurable acceptance criteria. The old competitive rankings had no reproducible dataset.

## Where durability begins and ends

| Boundary | What Premier can establish | Application or operator responsibility |
| --- | --- | --- |
| TypeScript to checkpoint | The compiler lowers supported waits to control flow and persists the live frame. Resume jumps to a saved program counter. | Use named operations. Keep ordinary callbacks free of hidden durable waits. Measure decode, fetch and scheduling costs separately from control flow. |
| SQLite mutation | Domain writes, outbox intent and a recoverable mutation result can commit in one local transaction. | Keep external I/O outside the transaction. Retain enough local storage for staged results. |
| External effect | A completed recorded step is reused. A lost receipt can produce another attempt with the same key. | Use globally scoped execution IDs, provider-side deduplication and a way to resolve an ambiguous outcome. Give the undo operation its own key. |
| RPC and events | Signed request verification, nonces, typed contracts and optional delivery checks cover specific boundaries. | Authenticate the actual principal, authorize each tenant and method, validate untrusted payloads and apply egress policy. An RPC reference can be valid on the wire while being unsafe to checkpoint. |
| Upgrade | Known live type changes can alter fingerprints. The runtime can block, use retained code or apply a registered forward lens. | Archive the deployed contract and binaries. Exercise the actual lens on prior state and keep database changes compatible throughout a rolling deployment. |

## Findings addressed in this checkout

The order below prioritizes irreversible business effects and lost or misinterpreted state over convenience features.

| Failure reproduced or gap found | Change and executable evidence |
| --- | --- |
| A mutation committed SQL before storing an oversized result. A failed blob upload followed by restart could debit an account twice. | [Migration 15](../packages/runtime/src/schema.ts) stages result chunks with the mutation. [Recovery tests](../tests/e2e/runtime/mutation-spill-recovery.test.ts) verify a single debit and outbox delivery for root, child and batch operations. A legacy completed row with no recoverable receipt fails closed with `PREMIER_E_MUTATION_RESULT_MISSING`. Reconcile it against domain records before intervening. |
| A successful external step could lose its compensation when its result exceeded storage limits. | [Crash tests](../tests/e2e/runtime/step-spill-compensation.test.ts) exercise the step journal and undo path. The [callback type](../packages/core/src/index.ts) now admits an absent receipt. The [starter](../packages/create-premier/src/index.ts) keeps a separate provider lookup key. Its maps are local stand-ins. |
| A cell could begin work without consulting an independent recovery registry. A late or failed registry request could stall admission. | [Cloudflare tests](../tests/e2e/cloudflare/registry-boot.test.ts) cover signed admission, shared checks, deadline, retry, quarantine and local tombstones. [A workerd test](../tests/e2e/cloudflare/registry-workerd.test.ts) reconstructs a cell against a separate SQLite registry. Registry integration is opt-in. A cold-start check does not provide continuous revocation. |
| Finalization could strand a buffered schedule. A permit change could commit without waking its waiter. | [Flow recovery](../tests/e2e/runtime/flow-recovery.test.ts) verifies alarm recovery, pause and resume, and rollback on failed event inserts. |
| An evicted cell could lose a settled AI charge before export. | [Settlement tests](../tests/e2e/runtime/metering-settlement.test.ts) verify a positive provider cost survives outbox failure, eviction and redelivery. Each such settlement adds a metadata write. The sink must deduplicate. Prior exports lack enough detail for automatic backfill. |
| Equal slot names could disguise incompatible live types. A freshly regenerated lock could also hide an incompatible release. | [Upgrade tests](../tests/e2e/deploy/adr-0008-0018-lockfile-and-upgrades.test.ts) exercise refusal and transformation. The [project checks](../packages/cli/test/project-lock.test.ts) verify source freshness, an optional independent release baseline and multi-entry failures. Build outputs are staged until validation succeeds. Individual file replacement cannot guarantee directory-wide atomicity through power loss or concurrent builds. |
| A spill read could allocate memory before admission. Fresh cells also applied every historical migration. | [Admission tests](../tests/e2e/runtime/hydration-admission.test.ts) cover fetching and decompression. Custom blob clients still need transport bounds. [Schema tests](../tests/e2e/runtime/schema.test.ts) compare fresh initialization with the full migration chain and preserve pending outbox rows during upgrade. |
| A dependency-only edit could leave Vite serving stale code. A project could pass local checks while missing a usable deploy configuration. | [Vite](../packages/vite/test/build.test.ts) tracks dependencies resolved by the native compiler. [Doctor](../packages/cli/test/doctor.test.ts) distinguishes skipped checks from failed checks. [Package smoke tests](../scripts/pack-smoke.ts) install tarballs and exercise the CLI and generated application. |
| The fuzzer's global trace hook triggered a compiler diagnostic before differential execution. | The [fuzzer](../scripts/fuzz-differential.ts) now compares module-local compensation traces as well as results, errors and step order. The [migration example](../apps/docs/src/content/docs/docs/migrating-a-job.mdx) has a [test](../tests/e2e/compiler/migration-guide.test.ts) that compiles the published snippet and injects a lost response and a second eviction. |

## Historical 0.1.1 verification on Windows x64

- The full workspace run passed 102 Rust tests, 575 Node tests and three demo tests. The clean install packed nine packages plus the native compiler and language server, then compiled and tested a new project. The final focused run passed 20 checks, including a further regression for tenant IDs containing separators in billing keys.
- The extended differential campaign covered every seed from 1 through 10,000. Native and compiled execution agreed both normally and after cold starts. Of those programs, 7,882 returned and 2,118 threw. A total of 1,368 exercised compensation. The native reference executed 54,920 steps. Throwing programs count as successful checks only when errors, steps and rollback traces agree.
- The docs build produced 23 pages. The relative link checker found zero broken links across 86 Markdown files. All 25 bundle entries passed their configured budgets. Eight checks exercised implementation code and ten ran standalone design simulations.
- TypeScript, formatting, Clippy and an offline Cargo dependency check passed. The offline check used the locally available advisory data. Other operating systems, cloud deployment and production delivery remain unverified.

## Upgrade drill on the handoff

The [test runtime regression](../tests/e2e/runtime/track2.test.ts) changes the active build twice and evicts between changes. The harness now retains all registered replay plans in addition to the current default.

In a separate local drill, the compiled refund module and its provider adapters were read from `8f25ce2`. Each run began on that module, reached manager approval, registered the new build and reconstructed the cell from SQLite. With both builds retained, approval captured once and decline released once. Neither path called the model a second time. With the old build removed, the same approval blocked with `PREMIER_E_VERSION_MISMATCH`. This exercised historical compiler output on the current runtime. It did not restore a production snapshot or exercise an older runtime binary.

## Release decisions still open

1. **Keep exercising old releases.** The upgrade suite resumes real 0.1.0 and 0.1.1 SQLite and Worker executions. Add each supported release and account for frames that predate type metadata. Some opaque calls and SQL expressions remain unknown to type projection. The optional Corsa bridge has no production caller. A matching lock cannot prove a deployed lens is correct. See [deploy checks](../apps/docs/src/content/docs/docs/deploy.mdx).
2. **Exercise the host boundary.** Test snapshot restoration, fencing, reconciliation and outbox redrive using a deployed, separately administered registry. Audit key storage, application tables, checkpoints, backups and logs together. Registry tombstones and encrypted spill objects alone cannot establish tenant-wide cryptographic erasure. Set operator deadlines only after timed drills.
3. **Measure and limit resources.** Vary live bytes, joins, event queues, tenant count and provider latency. Measure cold and warm runs and actual billed work. Include custom stores, regional placement and dependency outages. The test budget for one local workflow cannot establish a service objective.
4. **Exercise deployed integrations.** The remote version multiplexer and clustered host need fleet-level persistence and failover tests. Exercise the configured webhook proxy, bucket lifecycle, embedding provider and identity provider in each target jurisdiction.

## How to reproduce the checks

Use a checkout-specific Cargo target directory so the Node suite resolves the compiler just built. Run `pnpm test` for Rust, TypeScript, workerd, demo tests, differential execution, package smoke tests, size checks, invariants and design simulations. Run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo deny check` and `pnpm --filter @premierdev/docs build` separately. The default fuzzer covers 200 seeds. Replay a failure with `node scripts/fuzz-differential.ts --seed N --count 1`.

For the larger campaign, `pnpm test:fuzz:extended` runs 10,000 deterministic seeds in isolated groups of 250. The [batch driver](../crates/premier_compiler_cli/examples/fuzz_batch.rs) builds a new type oracle for every generated source. The first output of each batch is compared byte for byte with the CLI. The [runner](../scripts/fuzz-campaign.ts) saves a log for each group and stops on a failed range. This exercises a generated grammar of import-free programs. It does not cover arbitrary third-party packages or every fault in ADR-0012.

The [simulation runner](../spec-simulations/run_all.ts) labels tests of real implementation separately from standalone design simulations. Passing a design simulation leaves the corresponding feature's implementation status unchanged.
