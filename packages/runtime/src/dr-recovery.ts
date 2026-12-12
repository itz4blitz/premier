// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";
import type { PremierCellRuntime } from "./index.ts";
import {
  TenantKeyRegistry, reconcilePostRestoreFromReplays, type QuarantinedItemInput, type ReconciledItemResult,
  type RestoreIntent, type PostRestoreReplayTape, type ScopedReplayRecord,
} from "./dr.ts";

type RestoreRequest = Parameters<TenantKeyRegistry["armRestoreIntent"]>[0];
type ResumeOptions = Parameters<PremierCellRuntime["resumeFromRestoredPaused"]>[0];
export interface RestoreProvider {
  /** Use tenant, cell and restore ID as the provider's idempotency key. */
  arm(intent: RestoreIntent): Promise<void>;
  /** Check provider evidence outside the rewind domain. An early cell acknowledgement is insufficient. */
  status(intent: RestoreIntent): Promise<"unarmed" | "armed" | "restored" | "unknown">;
}
export interface RestoreReview extends QuarantinedItemInput, ReconciledItemResult {}

export interface RecoveryOptions extends ResumeOptions {
  replays?: readonly (ScopedReplayRecord | PostRestoreReplayTape)[];
  /** A replay match alone does not prove which request at a shared target succeeded. */
  resolveOutbox?: (item: RestoreReview) => Promise<"delivered" | "not-delivered" | "dead-letter" | "hold">;
  /** Explicit operator request. The first pass can be inspection-only. */
  resume?: boolean;
}

function fail(reason: string): never {
  throw Object.assign(new Error("PREMIER_E_RESTORE_BLOCKED: " + reason), { code: "PREMIER_E_RESTORE_BLOCKED" });
}

function inspect(storage: DoStorageAdapter, targetTs: number, tapes: NonNullable<RecoveryOptions["replays"]>) {
  const rows = storage.all(
    "SELECT 'outbox' AS kind, idempotency_key AS id, execution_id, target_ref AS label, status FROM _premier_outbox " +
    "WHERE status='QUARANTINED_POST_RESTORE' UNION ALL " +
    "SELECT 'step', idempotency_key, execution_id, step_key, status FROM _premier_steps " +
    "WHERE status NOT IN ('COMPLETED','FAILED') UNION ALL " +
    "SELECT 'ai_ledger', entry_id, execution_id, label, status FROM _premier_ai_ledger " +
    "WHERE status IN ('RESERVED','AMBIGUOUS_ESTIMATE') ORDER BY kind, id",
  );
  const entries = rows.map(row => ({
    kind: row.kind as QuarantinedItemInput["kind"], id: String(row.id), executionId: String(row.execution_id),
    label: String(row.label), status: String(row.status),
  }));
  const matches = reconcilePostRestoreFromReplays(entries, tapes, { targetRestoreTsMs: targetTs });
  return entries.map((entry, i) => ({ ...entry, ...matches[i] }));
}

/** Keep this journal in the regional registry, never the database being rewound. */
export class RestoreCoordinator {
  readonly #store: DoStorageAdapter;
  readonly #registry: TenantKeyRegistry;

  constructor(registryStorage: DoStorageAdapter) {
    this.#store = registryStorage;
    this.#registry = new TenantKeyRegistry(registryStorage);
    registryStorage.exec("CREATE TABLE IF NOT EXISTS _premier_tkr_recovery(" +
      "tenant_id TEXT, cell_id TEXT, restore_id TEXT, phase TEXT NOT NULL, epoch INTEGER, " +
      "PRIMARY KEY(tenant_id, cell_id, restore_id)) WITHOUT ROWID");
  }

  #current(tenantId: string, cellId: string, restoreId: string) {
    const check = this.#registry.coldBootCheck(tenantId, cellId, Date.now());
    const intent = check.pendingRestore ?? check.lastAppliedRestore;
    if (check.tenantState !== "ACTIVE" || !intent || intent.restoreId !== restoreId) fail("Restore was superseded or tenant is unavailable");
    return intent;
  }

  /** Journal the request before contacting the provider. Lost replies require a status check on retry. */
  async arm(request: RestoreRequest, provider: RestoreProvider) {
    const { tenantId, cellId, restoreId } = request;
    const key = [tenantId, cellId, restoreId];
    this.#registry.armRestoreIntent(request);
    const intent = this.#current(tenantId, cellId, restoreId);
    this.#store.run("INSERT OR IGNORE INTO _premier_tkr_recovery VALUES(?,?,?,'recorded',NULL)", key);
    const phase = () => this.#store.get("SELECT phase FROM _premier_tkr_recovery WHERE tenant_id=? AND cell_id=? AND restore_id=?", key)?.phase;
    if (phase() !== "recorded") return intent;
    const status = await provider.status(intent);
    this.#current(tenantId, cellId, restoreId);
    if (phase() !== "recorded") return intent;
    if (status === "unarmed") await provider.arm(intent);
    else if (status !== "armed" && status !== "restored") fail("Provider could not verify the restore request");
    this.#current(tenantId, cellId, restoreId);
    this.#store.run("UPDATE _premier_tkr_recovery SET phase='armed' WHERE tenant_id=? AND cell_id=? AND restore_id=? AND phase='recorded'", key);
    return intent;
  }

  /** Resume only a verified rewind. All mutations are fenced by the restore ID and boot epoch. */
  async recover(cell: PremierCellRuntime, restoreId: string, provider: RestoreProvider, options: RecoveryOptions) {
    if (this.#store === cell.storage) fail("Recovery journal must be outside the restored cell");
    const { tenantId, doId: cellId } = cell;
    const key = [tenantId, cellId, restoreId];
    const current = () => this.#current(tenantId, cellId, restoreId);
    const intent = current();
    const job = this.#store.get("SELECT phase, epoch FROM _premier_tkr_recovery WHERE tenant_id=? AND cell_id=? AND restore_id=?", key);
    if (!job || job.phase === "recorded") fail("Restore request has no confirmed provider receipt");
    if (await provider.status(intent) !== "restored") fail("Provider has not confirmed the rewind");
    current();
    const check = await cell.coldBootSync();
    const epoch = cell.bootEpoch;
    const fence = () => {
      const latest = current();
      if (latest.appliedAtMs == null || !check || check.tenantId !== tenantId ||
          cell.bootEpoch !== epoch || epoch <= intent.preRestoreBootEpoch ||
          cell.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value !== restoreId) {
        fail("Cell and registry disagree on restore or epoch");
      }
    };
    fence();
    const finish = () => {
      fence();
      if (cell.opMode !== "ACTIVE" || !cell.restoreAudit(epoch).some(r => r.restoreId === restoreId && r.action === "resumed")) {
        fail("No durable resume receipt");
      }
      this.#store.run("UPDATE _premier_tkr_recovery SET phase='resumed', epoch=? WHERE tenant_id=? AND cell_id=? AND restore_id=?", [epoch, ...key]);
      return { phase: "resumed" as const, epoch, pending: [] as RestoreReview[] };
    };
    if (cell.opMode === "ACTIVE" && job.epoch === epoch) return finish();
    if (cell.opMode !== "RESTORED_PAUSED" || job.phase === "resumed") fail("Cell is not paused for this restore");
    this.#store.run("UPDATE _premier_tkr_recovery SET phase='review', epoch=? WHERE tenant_id=? AND cell_id=? AND restore_id=?", [epoch, ...key]);
    const review = () => inspect(cell.storage, intent.targetTs, options.replays ?? []);
    for (const item of review()) {
      if (item.kind !== "outbox" || !options.resolveOutbox) continue;
      const result = await options.resolveOutbox(item);
      fence();
      if (result === "hold") continue;
      if (result !== "delivered" && result !== "not-delivered" && result !== "dead-letter") fail("Invalid outbox decision");
      cell.reconcileRestoredOutbox(restoreId, item.id,
        result === "delivered" ? "confirmed" : result === "not-delivered" ? "retry" : "dead-letter");
    }
    fence();
    const pending = review();
    if (pending.length || options.resume !== true) return { phase: "review" as const, epoch, pending };
    if (!options.emitVersionPresenceSnapshot) fail("A version-presence snapshot sink is required");
    await cell.resumeFromRestoredPaused(options);
    return finish();
  }
}
