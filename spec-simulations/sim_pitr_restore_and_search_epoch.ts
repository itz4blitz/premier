// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: what a cell does after a point-in-time restore (ADR-0025/0027/0029):
// refuse to boot without the key registry, pause, quarantine pending side effects, re-wrap local secrets,
// reconcile against the provider's record, and move to a new search epoch. The classes below are the model.
import assert from "node:assert/strict";

class KeyRegistry {
  online = true;
  activeKeyVersion = 2;
  pendingRestores = new Set<string>();
  searchEpochByCell = new Map<string, number>();

  coldBootCheck(cellId: string): { activeKeyVersion: number; restorePending: boolean } {
    if (!this.online) throw Object.assign(new Error("REGISTRY_UNREACHABLE"), { status: 503 });
    return { activeKeyVersion: this.activeKeyVersion, restorePending: this.pendingRestores.has(cellId) };
  }
  // Epochs only go up: a restore never hands out one that was used before.
  allocateNextSearchEpoch(cellId: string): number {
    const next = (this.searchEpochByCell.get(cellId) ?? 1) + 1;
    this.searchEpochByCell.set(cellId, next);
    return next;
  }
}

class VectorStore {
  vectors = new Map<string, { epoch: number; docVersion: number }>();
  upsert(cellId: string, epoch: number, docId: string, docVersion: number): boolean {
    const key = `${cellId}:${epoch}:${docId}`;
    if ((this.vectors.get(key)?.docVersion ?? -1) >= docVersion) return false;
    this.vectors.set(key, { epoch, docVersion });
    return true;
  }
  count(epoch: number): number {
    return [...this.vectors.values()].filter((v) => v.epoch === epoch).length;
  }
}

type OutboxStatus = "PENDING" | "QUARANTINED_POST_RESTORE" | "RECONCILED_SKIP" | "DLQ";
type LedgerStatus = "RESERVED" | "AMBIGUOUS_ESTIMATE" | "SETTLED_FROM_PRMR";

class RestorableCell {
  opMode: "ACTIVE" | "RESTORED_PAUSED" = "ACTIVE";
  activeKeyVersion = 1;
  searchEpoch = 1;
  fiber = { id: "fib-1", fencingToken: 10 };
  outbox: Array<{ id: string; stepId: string; status: OutboxStatus }> = [
    { id: "ob-1", stepId: "stripe-charge", status: "PENDING" },
    { id: "ob-2", stepId: "send-email", status: "PENDING" },
  ];
  webhooks = [{ endpointId: "ep-1", secretKid: 1 }];
  aiLedger: Array<{ id: string; status: LedgerStatus; reservedNanos: bigint; settledNanos: bigint }> = [
    { id: "llm-1", status: "RESERVED", reservedNanos: 2_000_000_000n, settledNanos: 0n },
    { id: "llm-2", status: "RESERVED", reservedNanos: 1_500_000_000n, settledNanos: 0n },
  ];
  readonly cellId: string;
  readonly registry: KeyRegistry;
  constructor(cellId: string, registry: KeyRegistry) {
    this.cellId = cellId;
    this.registry = registry;
  }

  coldBoot(): void {
    const reg = this.registry.coldBootCheck(this.cellId);
    if (!reg.restorePending) return;
    this.opMode = "RESTORED_PAUSED";
    this.activeKeyVersion = reg.activeKeyVersion;
    this.fiber.fencingToken++;
    for (const ob of this.outbox) if (ob.status === "PENDING") ob.status = "QUARANTINED_POST_RESTORE";
    // A reservation whose call may have happened after the snapshot stays charged in full.
    for (const row of this.aiLedger) {
      if (row.status === "RESERVED") Object.assign(row, { status: "AMBIGUOUS_ESTIMATE", settledNanos: row.reservedNanos });
    }
  }

  acceptCallback(token: number): 200 | 409 {
    return this.opMode === "ACTIVE" && this.fiber.fencingToken === token ? 200 : 409;
  }

  /** Reconcile against what the provider says ran after the restore point. Returns each outbox row's classification. */
  reconcile(executedSteps: Set<string>, actualLlmNanos: Map<string, bigint>): string[] {
    const report: string[] = [];
    for (const ob of this.outbox) {
      if (ob.status !== "QUARANTINED_POST_RESTORE") continue;
      const ran = executedSteps.has(ob.stepId);
      ob.status = ran ? "RECONCILED_SKIP" : "DLQ";
      report.push(ran ? "POST_RESTORE_ALREADY_EXECUTED" : "INDETERMINATE_SIDE_EFFECT");
    }
    for (const row of this.aiLedger) {
      const actual = actualLlmNanos.get(row.id);
      if (row.status === "AMBIGUOUS_ESTIMATE" && actual !== undefined) Object.assign(row, { status: "SETTLED_FROM_PRMR", settledNanos: actual });
    }
    return report;
  }

  rekeyLocalSecrets(): void {
    for (const wh of this.webhooks) wh.secretKid = Math.max(wh.secretKid, this.activeKeyVersion);
  }

  resume(): void {
    if (this.webhooks.some((w) => w.secretKid < this.activeKeyVersion)) throw new Error("ERR_UNREKEYED_LOCAL_AEAD_ROWS");
    if (this.outbox.some((o) => o.status === "QUARANTINED_POST_RESTORE")) throw new Error("ERR_UNRECONCILED_OUTBOX");
    this.searchEpoch = this.registry.allocateNextSearchEpoch(this.cellId);
    this.opMode = "ACTIVE";
  }
}

const registry = new KeyRegistry();
const vectors = new VectorStore();
const cell = new RestorableCell("cell-eu-42", registry);

// Written before the rewind: a document created after the restore point, and one at a version later rewound.
assert.ok(vectors.upsert("cell-eu-42", 1, "doc-99", 1));
assert.ok(vectors.upsert("cell-eu-42", 1, "doc-1", 5));
registry.pendingRestores.add("cell-eu-42");

registry.online = false;
assert.throws(() => cell.coldBoot(), (e: unknown) => (e as { status?: number }).status === 503);
assert.equal(cell.opMode, "ACTIVE");
console.log("PASS [1/5 cold boot]: with the key registry unreachable the cell refuses to boot (503)");

registry.online = true;
cell.coldBoot();
assert.equal(cell.opMode, "RESTORED_PAUSED");
assert.equal(cell.fiber.fencingToken, 11);
assert.ok(cell.outbox.every((o) => o.status === "QUARANTINED_POST_RESTORE"));
assert.equal(cell.acceptCallback(10), 409);
assert.ok(cell.aiLedger.every((r) => r.status === "AMBIGUOUS_ESTIMATE" && r.settledNanos === r.reservedNanos));
console.log("PASS [2/5 pause]: fencing token bumped, pending outbox rows quarantined, the old callback token refused, reservations kept charged");

assert.throws(() => cell.resume(), /ERR_UNREKEYED_LOCAL_AEAD_ROWS/);
cell.rekeyLocalSecrets();
assert.throws(() => cell.resume(), /ERR_UNRECONCILED_OUTBOX/);
assert.deepEqual(cell.reconcile(new Set(["stripe-charge"]), new Map([["llm-1", 420_000_000n]])), ["POST_RESTORE_ALREADY_EXECUTED", "INDETERMINATE_SIDE_EFFECT"]);
cell.resume();
assert.equal(cell.opMode, "ACTIVE");
assert.equal(cell.searchEpoch, 2);
console.log("PASS [3/5 resume gates]: resume waits for re-wrapped secrets and a reconciled outbox; the charge that already ran is skipped");

assert.equal(vectors.count(cell.searchEpoch), 0, "a document from the old epoch is visible");
assert.ok(vectors.upsert("cell-eu-42", cell.searchEpoch, "doc-1", 3), "version 3 was refused because version 5 existed in the old epoch");
assert.equal(vectors.count(cell.searchEpoch), 1);
console.log("PASS [4/5 search epoch]: nothing from the old epoch is visible, and a rewound document can be written again");

assert.deepEqual(cell.aiLedger.map((r) => [r.status, r.settledNanos]), [["SETTLED_FROM_PRMR", 420_000_000n], ["AMBIGUOUS_ESTIMATE", 1_500_000_000n]]);
console.log("PASS [5/5 AI ledger]: the confirmed call settles at its real cost; the unconfirmed one stays charged in full");

console.log("ALL passed (simulation of a design, no shipped code)");
