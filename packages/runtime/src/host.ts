// SPDX-License-Identifier: MIT OR Apache-2.0
import {
  createPremierCellClass, type CellStorageAdapter, type KeyRing,
  type PremierCellClassOptions, type PremierCellRuntime,
} from "./index.ts";

export interface CellHostOptions extends Omit<PremierCellClassOptions,
  "rpcKeyRing" | "dangerouslyAllowUnauthenticatedRpc" | "secretNames" | "r2Bucket" |
  "r2Prefix" | "channels" | "streams" | "mcp" | "createOutboxDispatcher"> {
  /** A cell owns one durable database. Fence other writers before opening. */
  storage: CellStorageAdapter;
  cellId: string;
  rpcKeyRing: KeyRing;
}

export interface CellHost {
  readonly runtime: PremierCellRuntime;
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
}

/** Bind a single-owner SQLite adapter to the shared signed RPC and wake handlers.
 * The caller owns transport, durable alarm delivery, draining and storage lifetime.
 * No network listener, process globals or provider bindings are required. */
export async function openCellHost(options: CellHostOptions): Promise<CellHost> {
  const { storage, cellId, rpcKeyRing, ...config } = options;
  if (!cellId?.trim() || cellId !== cellId.trim()) throw new TypeError("Expected a stable cellId");
  if (!rpcKeyRing?.activeKid || !Object.hasOwn(rpcKeyRing.keys, rpcKeyRing.activeKid) ||
      !rpcKeyRing.keys[rpcKeyRing.activeKid]?.length) throw new TypeError("Expected an active RPC signing key");
  storage.transactionSync(() => {
    storage.run("CREATE TABLE IF NOT EXISTS _premier_host_owner (slot INTEGER PRIMARY KEY CHECK(slot=1), cell_id TEXT NOT NULL)");
    storage.run("INSERT OR IGNORE INTO _premier_host_owner(slot, cell_id) VALUES(1, ?)", [cellId]);
    if (storage.get("SELECT cell_id FROM _premier_host_owner WHERE slot=1")?.cell_id !== cellId) {
      throw new Error("Storage belongs to another Premier cell");
    }
  });
  const Cell = createPremierCellClass({ ...config, rpcKeyRing, dangerouslyAllowUnauthenticatedRpc: false });
  const cell = new Cell({ storage, id: { name: cellId, toString: () => cellId } });
  await cell.ready();
  return { runtime: cell.runtime, fetch: request => cell.fetch(request), alarm: () => cell.alarm() };
}
