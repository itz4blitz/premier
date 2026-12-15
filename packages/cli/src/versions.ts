// SPDX-License-Identifier: MIT OR Apache-2.0
import { realpathSync, statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseArgs } from "node:util";
import { readVersionInventory, VersionRegistry, type VersionInventory, type VersionStorage } from "@premierdev/runtime/versions";

const usage = `Usage: premier versions <command> --db <existing-cell.sqlite> [--db <cell.sqlite> ...] [--timeout-ms 5000] [--json]
  ls
  reconcile
  inspect <hash>
  register <hash>
  drain <hash>
  migrate <from> <to> --lens <name>
  prune <hash>`;

function adapter(db: DatabaseSync): VersionStorage {
  return {
    exec: sql => db.exec(sql),
    run: (sql, params = []) => db.prepare(sql).run(...params as SQLInputValue[]),
    all: (sql, params = []) => db.prepare(sql).all(...params as SQLInputValue[]),
    get: (sql, params = []) => db.prepare(sql).get(...params as SQLInputValue[]),
    transactionSync(fn) {
      if (db.isTransaction) return fn();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function format(row: VersionInventory) {
  const refs = Object.entries(row.references).map(([kind, count]) => kind + "=" + count).join(" ");
  const retirement = row.status === "draining" ? " eligibleAfterMs=" + row.retireAfterMs : "";
  const migration = row.migration ? " migrationTarget=" + row.migration.target + " lens=" + row.migration.lens : "";
  return [row.bundleHash, row.status, refs].join("  ") + retirement + migration;
}

interface Cell {
  file: string;
  db: DatabaseSync;
  storage: VersionStorage;
  cellId: string | null;
}

function summary(cells: Cell[], rows: VersionInventory[][]) {
  const versions = new Map<string, {
    bundleHash: string; status: VersionInventory["status"] | "mixed" | "incomplete";
    cells: number; present: boolean; references: VersionInventory["references"];
    retireAfterMs: number | null;
  }>();
  for (const inventory of rows) {
    for (const row of inventory) {
      const item = versions.get(row.bundleHash) ?? {
        bundleHash: row.bundleHash, status: row.status, cells: 0, present: false, retireAfterMs: null,
        references: { executions: 0, fibers: 0, compensations: 0, outbox: 0, schedules: 0 },
      };
      item.cells++;
      item.present ||= row.present;
      if (item.status !== row.status) item.status = "mixed";
      if (row.retireAfterMs !== null) item.retireAfterMs = Math.max(item.retireAfterMs ?? 0, row.retireAfterMs);
      for (const kind of Object.keys(item.references) as Array<keyof VersionInventory["references"]>) {
        item.references[kind] += row.references[kind];
        if (!Number.isSafeInteger(item.references[kind])) throw new Error("Unsafe version reference count");
      }
      versions.set(row.bundleHash, item);
    }
  }
  const coverage = rows.map(inventory => new Set(inventory.map(row => row.bundleHash)));
  return {
    cells: cells.map(({ file, cellId }, index) => ({ file, cellId, versions: rows[index] })),
    versions: [...versions.values()].sort((a, b) => a.bundleHash.localeCompare(b.bundleHash)).map(item => ({
      ...item,
      status: item.cells === cells.length ? item.status : "incomplete",
      missingCells: cells.flatMap(({ file, cellId }, i) => coverage[i].has(item.bundleHash) ? [] : [{ file, cellId }]),
    })),
  };
}

/** Acquire every lock in a stable order and check every gate before committing any change.
 * SQLite files have independent journals. A failure during commit reports which cells
 * committed so the operator can reconcile and safely repeat the idempotent command. */
function inventory(files: string[], command: string, bundle: string, target: string, lens: string | undefined, timeout: number) {
  const readOnly = command === "ls" || command === "inspect";
  const identities = new Set<string>();
  const paths = files.map(file => {
    const canonical = realpathSync(file);
    const stat = statSync(canonical, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected an existing cell database");
    const key = stat.ino === 0n ? canonical : stat.dev + ":" + stat.ino;
    if (identities.has(key)) throw new Error("Duplicate cell database: " + canonical);
    identities.add(key);
    return canonical;
  }).sort();
  const cells: Cell[] = [];
  const ids = new Set<string>();
  const committed: string[] = [];
  const deadline = performance.now() + timeout;
  try {
    for (const file of paths) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error("Version inventory lock timeout: " + file);
      const db = new DatabaseSync(file, { readOnly, timeout: remaining });
      const cell: Cell = { file, db, storage: adapter(db), cellId: null };
      cells.push(cell);
      try {
        db.exec(readOnly ? "BEGIN" : "BEGIN EXCLUSIVE");
        if (cell.storage.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_premier_version_config'")) {
          const id = cell.storage.get("SELECT cell_id FROM _premier_version_config WHERE singleton=1")?.cell_id;
          if (typeof id === "string") {
            if (ids.has(id)) throw new Error("Duplicate version registry cell ID: " + id);
            ids.add(id);
            cell.cellId = id;
          }
        }
      } catch (err) {
        const message = (err as Error).message;
        throw new Error((/locked|busy/i.test(message) ? "Version inventory lock timeout" : message) + ": " + file);
      }
    }
    const catalog = cells.map(cell => readVersionInventory(cell.storage));
    if (command === "inspect" && !catalog.some(rows => rows.some(row => row.bundleHash === bundle))) {
      throw new Error("Unknown bundle");
    }
    const known = catalog.some(rows => rows.some(row => row.bundleHash === bundle));
    const results = cells.map(({ storage }, index) => {
      if (readOnly) return command === "ls" ? catalog[index] : catalog[index].filter(row => row.bundleHash === bundle);
      // Installing the registry repairs stale presence bits and enqueues changed edges
      // in the same transaction for cells configured with a registry_sync dispatcher.
      const registry = new VersionRegistry({ storage });
      switch (command) {
        case "reconcile": return registry.list();
        case "register": return [registry.register(bundle)];
        case "drain":
          // A cell with no prior execution still needs to fence future admissions.
          if (known && !catalog[index].some(row => row.bundleHash === bundle)) registry.register(bundle);
          return [registry.drain(bundle)];
        case "migrate": return [registry.migrate(bundle, target, lens!)];
        case "prune": return [registry.prune(bundle)];
        default: throw new Error(usage);
      }
    });
    const report = summary(cells, results);
    for (const cell of cells) {
      cell.db.exec("COMMIT");
      if (!readOnly) committed.push(cell.file);
    }
    return report;
  } catch (err) {
    if (committed.length) {
      throw new Error("Partial version update. Reconcile before retrying. Committed " + JSON.stringify(committed) + ". " + (err as Error).message);
    }
    throw err;
  } finally {
    for (const { db } of cells.reverse()) {
      // Closing also rolls back an uncommitted transaction, including DDL.
      db.close();
    }
  }
}

export async function versionsCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { db: { type: "string", multiple: true }, "timeout-ms": { type: "string" }, json: { type: "boolean" }, lens: { type: "string" } } });
  const [command, bundle, target] = positionals;
  const expected = command === "ls" || command === "reconcile" ? 1 : command === "migrate" ? 3
    : ["inspect", "register", "drain", "prune"].includes(command) ? 2 : 0;
  const timeout = values["timeout-ms"] ?? "5000";
  if (!expected || !values.db?.length || !/^[1-9][0-9]{0,4}$/.test(timeout) || Number(timeout) > 60000 || positionals.length !== expected ||
      positionals.slice(1).some(h => !/^sha256:[0-9a-f]{64}$/.test(h)) ||
      (command === "migrate" ? !/^[A-Za-z0-9_.-]{1,128}$/.test(values.lens ?? "") : values.lens !== undefined)) {
    process.stderr.write(usage + "\n");
    return 2;
  }
  try {
    const report = inventory(values.db, command, bundle, target, values.lens, Number(timeout));
    const single = report.cells.length === 1 && command !== "reconcile";
    const rows = report.cells[0].versions;
    const result = single ? command === "ls" ? rows : rows[0] : report;
    const text = values.json ? JSON.stringify(result) : single ? rows.map(format).join("\n") :
      report.cells.map(cell => [cell.file, ...cell.versions.map(format)].join("\n")).join("\n");
    await new Promise<void>((resolve, reject) => process.stdout.write(text + "\n", err => err ? reject(err) : resolve()));
    return 0;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("PREMIER_E_VERSION_")) {
      process.stderr.write(err.message + "\n");
      return 3;
    }
    throw err;
  }
}
