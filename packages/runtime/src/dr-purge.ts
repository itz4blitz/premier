// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";
import { sha256Hex } from "./crypto.ts";

export const PURGE_DDL = "CREATE TABLE IF NOT EXISTS _premier_tkr_purge (" +
  "tenant_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, duration_ms INTEGER) WITHOUT ROWID;" +
  "CREATE TABLE IF NOT EXISTS _premier_tkr_purge_receipts (" +
  "tenant_id TEXT, target TEXT, n INTEGER NOT NULL, done INTEGER NOT NULL, PRIMARY KEY(tenant_id,target)) WITHOUT ROWID";

export function incomplete(message: string): never {
  throw Object.assign(new Error("PREMIER_E_SHRED_INCOMPLETE: " + message), {
    code: "PREMIER_E_SHRED_INCOMPLETE", httpStatus: 500, retryable: true,
  });
}

export function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) incomplete("Invalid purge count");
  return value;
}

// The inventory survives isolate loss without storing object names or customer cell IDs.
// Never drop a target on retry, even when its original purge failed before acknowledgement.
export async function purgeInventory(cells: readonly { cellId: string; cellIdHex: string; countRemainingRows?: unknown }[], keys: readonly string[], tier2: boolean) {
  const id = async (scope: unknown[]) => sha256Hex(new TextEncoder().encode(JSON.stringify(scope)));
  if (new Set(cells.map(c => c.cellId)).size !== cells.length || new Set(keys).size !== keys.length) {
    incomplete("Duplicate purge target");
  }
  return [
    ...await Promise.all(cells.map(c => id(["cell", c.cellId, c.cellIdHex, !!c.countRemainingRows]))),
    ...await Promise.all(keys.map(k => id(["object", k]))),
    ...(tier2 ? ["search"] : []),
  ];
}

type Targets = Record<string, { count: number; done: boolean }>;

/** Called inside the registry transaction that destroys the tenant salts. */
export function beginPurge(storage: DoStorageAdapter, tenant: string, inventory: string[]) {
  const old = storage.get("SELECT * FROM _premier_tkr_purge WHERE tenant_id=?", [tenant]);
  const targets: Targets = Object.create(null);
  const generation = Number(old?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) incomplete("Invalid purge generation");
  const supplied = new Set(inventory);
  for (const row of storage.all("SELECT target,n,done FROM _premier_tkr_purge_receipts WHERE tenant_id=?", [tenant])) {
    const key = String(row.target);
    if (!supplied.has(key)) incomplete("Retry omitted a prior purge target");
    targets[key] = { count: count(Number(row.n)), done: row.done === 1 };
  }
  for (const key of supplied) {
    if (targets[key]) continue;
    targets[key] = { count: 0, done: false };
    storage.run("INSERT INTO _premier_tkr_purge_receipts VALUES(?,?,0,0)", [tenant, key]);
  }
  storage.run("INSERT INTO _premier_tkr_purge(tenant_id,generation) VALUES(?,?) " +
    "ON CONFLICT(tenant_id) DO UPDATE SET generation=excluded.generation", [tenant, generation]);
  const fence = () => {
    if (storage.get("SELECT generation FROM _premier_tkr_purge WHERE tenant_id=?", [tenant])?.generation !== generation) {
      incomplete("Purge superseded by another attempt");
    }
  };
  return {
    fence,
    duration(elapsed: number) {
      const ms = old?.duration_ms == null ? elapsed : Number(old.duration_ms);
      storage.run("UPDATE _premier_tkr_purge SET duration_ms=? WHERE tenant_id=? AND generation=?", [ms, tenant, generation]);
      return ms;
    },
    target(key: string) { return targets[key]; },
    record(key: string, n: number, done = true) {
      storage.transactionSync(() => {
        fence();
        const target = targets[key];
        target.count = count(target.count + count(n));
        target.done = done;
        storage.run("UPDATE _premier_tkr_purge_receipts SET n=?,done=? WHERE tenant_id=? AND target=?",
          [target.count, done ? 1 : 0, tenant, key]);
      });
    },
    finish() {
      fence();
      if (Object.values(targets).some(t => !t.done)) incomplete("Pending purge targets remain");
      storage.run("DELETE FROM _premier_tkr_purge_receipts WHERE tenant_id=?", [tenant]);
      storage.run("DELETE FROM _premier_tkr_purge WHERE tenant_id=?", [tenant]);
    },
  };
}
