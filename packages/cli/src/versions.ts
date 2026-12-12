// SPDX-License-Identifier: MIT OR Apache-2.0
import { statSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseArgs } from "node:util";
import { readVersionInventory, VersionRegistry, type VersionInventory, type VersionStorage } from "@premierdev/runtime/versions";

const usage = `Usage: premier versions <command> --db <existing-cell.sqlite> [--json]
  ls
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

export async function versionsCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { db: { type: "string" }, json: { type: "boolean" }, lens: { type: "string" } } });
  const [command, bundle, target] = positionals;
  const expected = command === "ls" ? 1 : command === "migrate" ? 3
    : ["inspect", "register", "drain", "prune"].includes(command) ? 2 : 0;
  if (!expected || !values.db || positionals.length !== expected ||
      positionals.slice(1).some(h => !/^sha256:[0-9a-f]{64}$/.test(h)) ||
      (command === "migrate" ? !/^[A-Za-z0-9_.-]{1,128}$/.test(values.lens ?? "") : values.lens !== undefined)) {
    process.stderr.write(usage + "\n");
    return 2;
  }
  if (!statSync(values.db).isFile()) throw new Error("Expected an existing cell database");
  const readOnly = command === "ls" || command === "inspect";
  const db = new DatabaseSync(values.db, { readOnly, timeout: 5000 });
  try {
    const storage = adapter(db);
    let result: VersionInventory | VersionInventory[];
    if (readOnly) {
      const rows = readVersionInventory(storage);
      if (command === "ls") result = rows;
      else {
        const row = rows.find(r => r.bundleHash === bundle);
        if (!row) throw new Error("Unknown bundle");
        result = row;
      }
    } else {
      result = storage.transactionSync(() => {
        const registry = new VersionRegistry({ storage });
        switch (command) {
          case "register": return registry.register(bundle);
          case "drain": return registry.drain(bundle);
          case "migrate": return registry.migrate(bundle, target, values.lens!);
          case "prune": return registry.prune(bundle);
          default: throw new Error(usage);
        }
      });
    }
    const text = values.json ? JSON.stringify(result) : (Array.isArray(result) ? result : [result]).map(format).join("\n");
    await new Promise<void>((resolve, reject) => process.stdout.write(text + "\n", err => err ? reject(err) : resolve()));
    return 0;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("PREMIER_E_VERSION_")) {
      process.stderr.write(err.message + "\n");
      return 3;
    }
    throw err;
  } finally {
    db.close();
  }
}
