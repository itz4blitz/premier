# Premier implementation review

The [0.1.2 candidate review](releases/REL-0.1.2.md) records the follow-up audit, regression coverage, and upgrade requirements for schema 16. The original findings below describe the 0.1.1 baseline.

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

**Premier has a working durable TypeScript compiler and SQLite runtime. The full platform remains incomplete.** The [30-decision index](adr/README.md) records 24 decisions with partial implementations, two with related building blocks and four whose main capability remains a design. The categories describe feature coverage. They do not measure percentage complete, effort or readiness.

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

## Local verification on Windows x64

- The full workspace run passed 102 Rust tests, 575 Node tests and three demo tests. The clean install packed nine packages plus the native compiler and language server, then compiled and tested a new project. The final focused run passed 20 checks, including a further regression for tenant IDs containing separators in billing keys.
- The extended differential campaign covered every seed from 1 through 10,000. Native and compiled execution agreed both normally and after cold starts. Of those programs, 7,882 returned and 2,118 threw. A total of 1,368 exercised compensation. The native reference executed 54,920 steps. Throwing programs count as successful checks only when errors, steps and rollback traces agree.
- The docs build produced 23 pages. The relative link checker found zero broken links across 86 Markdown files. All 25 bundle entries passed their configured budgets. Eight checks exercised implementation code and ten ran standalone design simulations.
- TypeScript, formatting, Clippy and an offline Cargo dependency check passed. The offline check used the locally available advisory data. Other operating systems, cloud deployment and production delivery remain unverified.

## Upgrade drill on the handoff

The [test runtime regression](../tests/e2e/runtime/track2.test.ts) changes the active build twice and evicts between changes. The harness now retains all registered replay plans in addition to the current default.

In a separate local drill, the compiled refund module and its provider adapters were read from `8f25ce2`. Each run began on that module, reached manager approval, registered the new build and reconstructed the cell from SQLite. With both builds retained, approval captured once and decline released once. Neither path called the model a second time. With the old build removed, the same approval blocked with `PREMIER_E_VERSION_MISMATCH`. This exercised historical compiler output on the current runtime. It did not restore a production snapshot or exercise an older runtime binary.

## Release decisions still open

1. **Prove upgrades with real release artifacts.** Run previous-binary fixtures through the new runtime and compiler. Account for frames that predate type metadata. Some opaque calls and SQL expressions remain unknown to type projection. The optional Corsa bridge has no production caller. A matching lock cannot prove a deployed lens is correct. See [deploy checks](../apps/docs/src/content/docs/docs/deploy.mdx).
2. **Exercise the host boundary.** Test snapshot restoration, fencing, reconciliation and outbox redrive using a deployed, separately administered registry. Audit key storage, application tables, checkpoints, backups and logs together. Registry tombstones and encrypted spill objects alone cannot establish tenant-wide cryptographic erasure. Set operator deadlines only after timed drills.
3. **Measure and limit resources.** Vary live bytes, joins, event queues, tenant count and provider latency. Measure cold and warm runs and actual billed work. Include custom stores, regional placement and dependency outages. The test budget for one local workflow cannot establish a service objective.
4. **Finish the support surface before broadening it.** Gate a release on signed RPC, a clean package install for each target platform, a documented migration path and previous-version recovery. The remote version multiplexer and clustered host need their own persistence and failover tests. Webhooks, assets, search and integrated identity each need a supported authoring API, host wiring and failure tests before being advertised as complete.

## How to reproduce the checks

Use a checkout-specific Cargo target directory so the Node suite resolves the compiler just built. Run `pnpm test` for Rust, TypeScript, workerd, demo tests, differential execution, package smoke tests, size checks, invariants and design simulations. Run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo deny check` and `pnpm --filter @premierdev/docs build` separately. The default fuzzer covers 200 seeds. Replay a failure with `node scripts/fuzz-differential.ts --seed N --count 1`.

For the larger campaign, `pnpm test:fuzz:extended` runs 10,000 deterministic seeds in isolated groups of 250. The [batch driver](../crates/premier_compiler_cli/examples/fuzz_batch.rs) builds a new type oracle for every generated source. The first output of each batch is compared byte for byte with the CLI. The [runner](../scripts/fuzz-campaign.ts) saves a log for each group and stops on a failed range. This exercises a generated grammar of import-free programs. It does not cover arbitrary third-party packages or every fault in ADR-0012.

The [simulation runner](../spec-simulations/run_all.ts) labels tests of real implementation separately from standalone design simulations. Passing a design simulation leaves the corresponding feature's implementation status unchanged.
