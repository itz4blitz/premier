# REL-0.1.2 · Premier 0.1.2

This release targets TypeScript teams moving a background job to SQLite-backed Durable Objects. The [architecture review](../IMPLEMENTATION_REVIEW.md) and [ADR index](../adr/README.md) document the implementation and its limits. Check the release tag and npm provenance for publication status.

## Framework additions

- Wait for an absolute deadline with `ctx.sleepUntil`, use an event name as its checkpoint label, and infer heterogeneous results from parallel waits.
- Script failure scenarios with [the testing library](../../apps/docs/src/content/docs/docs/testing.mdx). Inspect encrypted capability recordings and compare mock forks using [offline replay](../../apps/docs/src/content/docs/docs/replay.mdx).
- Use [client adapters](../../apps/docs/src/content/docs/docs/adapters.mdx) or the optional [Cap’n Web gateway](../../apps/docs/src/content/docs/docs/capnweb.mdx) with an authenticated session.
- Run [self-hosted workerd](../../apps/docs/src/content/docs/docs/hosting.mdx), keep compiled Workers by digest, inspect [version inventories](../../apps/docs/src/content/docs/docs/versions.mdx) and upgrade eligible parked executions through registered lenses.
- Integrate [webhooks](../../apps/docs/src/content/docs/docs/webhooks.mdx), [file uploads and static assets](../../apps/docs/src/content/docs/docs/uploads.mdx), [tenant search](../../apps/docs/src/content/docs/docs/search.mdx) and [authentication](../../apps/docs/src/content/docs/docs/auth.mdx) through separate runtime imports. The guides identify required host bindings.
- Verify checkpoint interoperability with [the Rust codec](../../crates/premier_cde/README.md). The TypeScript codec remains the Worker implementation.

## What an adopter should be able to rely on

| Contract | Evidence |
| --- | --- |
| A compiler rewrite preserves the order of side effects and exceptions on supported expressions. | [Operand tests](../../tests/e2e/compiler/early-operand-order.test.ts) compare native and compiled execution, including eviction. They exercise a missing method receiver, computed properties, template conversion, iterable and object spreads, and compatibility fingerprints. |
| A first provider call has a recovery wake. A failed alarm write prevents dispatch. | [Start recovery](../../tests/e2e/cloudflare/start-recovery.test.ts) and [alarm write failures](../../tests/e2e/cloudflare/alarm-write-failure.test.ts) exercise cold starts, concurrent recalculation, failed writes and retries. |
| An opt-in compensating step retains its undo after an ambiguous response. | [Recovery tests](../../tests/e2e/runtime/ambiguous-step-recovery.test.ts) cover cancellation in backoff, a later rejection or success, a lost receipt and a late race loser. They check that a refund failure after eviction still prevents shipment in both `race` and `any`. |
| Two workflow identities cannot collapse to the same key by moving a separator. | [Provider and undo tests](../../tests/e2e/runtime/step-options.test.ts) and [AI ledger tests](../../tests/e2e/runtime/ai.test.ts) exercise delimiter-like input, independent cells, old key formats and retry reservations. |
| A signed batch preserves dependencies through validation, cancellation and retries. | [Signed pipeline tests](../../tests/e2e/cloudflare/signed-pipeline.test.ts) run through the Worker and cell. [Client tests](../../packages/client/test/client.test.ts) cover asynchronous inputs, signing and transport failures. |
| An existing execution can cross a deployment. | [Upgrade check](../../scripts/verify-upgrade.ts) installs released packages in a temporary project, parks an order, then opens its SQLite storage with the candidate. It verifies approval, decline, an incompatible build and a crash after provider success. It also replaces a running Worker and checks a cached signed start, the old approval and a new start. |

## Results of the second review

- [Version and retention checks](../../packages/runtime/test/versions.test.ts) hold failed refunds for retry, keep the configured retirement grace period across registry instances and bound active streams through completion. Review unresolved compensations before changing retention or retiring a build.
- [Auth lifecycle checks](../../packages/runtime/test/auth.test.ts) and [socket tests](../../packages/client/test/capnweb-socket.test.ts) exercise a revocation delivered before start and during asynchronous validation. Use the workflow-cell `revokeExecution` receiver and unique execution IDs.
- [Webhook delivery](../../packages/runtime/test/webhooks.test.ts) retries a rejected dispatch and deduplicates by authenticated content when provider delivery IDs are unsigned. [Workflow search](../../tests/e2e/runtime/workflow-search.test.ts) records bounded local reads across eviction.

- [The HTTP test](../../tests/e2e/runtime/provider-disconnect.test.ts) commits requests in a separate SQLite ledger and drops the connection after both the write and its reversal. The runtime recognizes nested transport errors. A retry commits a single hold. Cancellation during backoff and terminal failure each produce one release, even if the release response is lost.
- [Provider identity tests](../../tests/e2e/runtime/step-options.test.ts) check that two tenants can use the same order ID without generating the same lookup UUID. Cold starts keep the stored scope, and pre-v16 executions keep their previous sequences.
- [Restore tests](../../tests/e2e/runtime/restore-snapshot.test.ts) open a real disk backup and check fencing, activation and dispatch across restarts. [Worker tests](../../tests/e2e/cloudflare/registry-workerd.test.ts) exercise recovery with an independent registry.
- [Compiler and runtime regressions](../../tests/e2e/compiler/replay-storage.test.ts) cover accepted input, unnamed results, compensation captures and receipts. A frame-only lens cannot migrate an outstanding undo. The [demo](../../apps/demo/test/demo.test.ts) retains plans from both the original build and 0.1.1.
- The starter now uses a [reviewed deployment baseline](../../apps/docs/src/content/docs/docs/deploy.mdx) that checks workflow plans, provider sources, Worker configuration and storage bindings. Normal local builds leave the baseline alone.
- [Native installation](../../scripts/verify-platform-install.ts) checks the release tarballs using an empty npm cache, executes the platform compiler and language server and runs the generated starter. The release workflow requires all six targets before tag publication. A candidate branch has no publication step.

## Upgrade checklist

1. Back up storage before the first schema 16 boot. A rollback must retain a runtime that understands the migrated schema. Keep old compiled modules and adapters registered while their executions drain.
2. Review expressions with spreads or computed methods that span a suspension. A changed live temporary can require the previous compiled build. A prior compiler may already have discarded data from an earlier expression. Retain manual reconciliation for those cases.
3. Treat default operation keys as opaque. Existing executions retain legacy external keys. New executions persist a scope derived from jurisdiction, host-supplied tenant and cell identities, and execution ID. Applications must still choose stable explicit keys and deduplicate provider operations. Use a fresh execution ID for each new logical operation.
4. Set `compensateOnAmbiguousTimeout` only when the undo handler can look up the original request. Unknown receipts can be `undefined`. Reconcile effects from previous versions separately. Recovery cannot reconstruct missing historical provider records.
5. Use identical arguments for a retry. Older RPC records with ambiguous omitted or null arguments can reject a retry as key reuse. Verify the previous result before issuing a different key. Set a client timeout to bound application validators and signing callbacks.

## Additional compatibility notes

- For builds on 0.1.1, keep browser source maps private and keep cell files out of browser worker imports. The 0.1.2 plugin omits server source from client maps and checks asset queries before worker bundling.
- The optional [Cap’n Web gateway](../../packages/client/README.md) takes the transport from the host. Existing signed clients continue using the same endpoint. Keep the signing key in the Worker.
- Cold alarms resume a bounded page of blocked executions at a time. Pending race reversals get an independent scan, so a previous page of blocked orders cannot hide a later refund.

## First candidate pass on Windows x64 on 2026-12-11

- Rust formatting, Clippy with warnings denied, 102 Rust tests, strict TypeScript checks, 626 Node tests and four demo tests passed.
- The differential campaign compared 10,000 generated programs with native execution, both with and without cold starts. The ordinary CLI run also passed 200 cases. These tests cover the generator's language subset.
- Both previous public versions, 0.1.0 and 0.1.1, passed four SQLite scenarios and a signed Worker replacement apiece. Old cached starts survived, old approvals finished and fresh orders selected the new plan.
- [Pack smoke](../../scripts/pack-smoke.ts) installed local tarballs, started the language server, built the scaffold, ran its four tests and executed the [signed refund guide](../../apps/docs/src/content/docs/docs/calling-from-your-app.mdx) from a separate production-only caller against workerd. The docs build produced 23 pages. Size limits, repository invariants and all eight shipped-code checks passed. Ten additional design simulations do not establish implementation.
- The [public package checker](../../scripts/verify-public-release.ts) matched all 14 packages for [0.1.1](REL-0.1.1.md) against that release's build output and provenance metadata.

## Integrated candidate checks

- [Recovery tests](../../tests/e2e/cloudflare/start-recovery.test.ts) interrupt a detached refund twice, once after the original charge and once during recovery. Another execution cannot erase its alarm, even when the winning workflow has finished. The provider sees the same receipt and idempotency key on every attempt.
- [Pack smoke](../../scripts/pack-smoke.ts) compiles and type-checks the README example in the generated project. It uses the Cloudflare CLI to build the starter, then runs the signed refund guide against that Worker bundle in workerd. The CLI needs a build driver, so the starter includes Wrangler. Use Node.js 24.22+ (24.x) or 26.12+ (26.x) for this path.
- The compiler's locked Oxc dependencies require Rust 1.98 or newer when building from source. The npm starter uses a prebuilt compiler and language server.

## Before announcing

1. Confirm CI and the release rehearsal on the candidate commit. Check all six native installation jobs, including Windows ARM64 and macOS x64, which use cross-compiled binaries.
2. Test a deployment with a pending approval, a provider that accepts a write and loses the response, and an isolated restore from backup. Confirm the old execution can finish once and provider lookup can resolve the lost receipt. The starter uses a simulated payment API. The local checks do not certify a provider or a production recovery procedure.
3. After publishing, download the release workflow's `tarballs` artifact and run `node scripts/verify-public-release.ts <tarballs-dir> 0.1.2 <commit-sha>`. A version listing can appear before its tarball is downloadable. The script checks bytes and provenance metadata. It does not verify Sigstore signatures.
4. Install the public starter in a fresh directory and run the quickstart and signed example. Verify the live demo can resume a request started before the rollout. Record any skipped remote doctor checks separately.
