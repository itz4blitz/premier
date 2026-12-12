// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0008/0009. The registry and its admission fences live in the cell's own SQLite transaction.
import { encode } from "@premierdev/cde";
import type { CompiledWorkflow, PremierCellRuntime } from "./index.ts";
import type { OutboxRecord } from "./flow-control.ts";
import type { DoStorageAdapter } from "./schema.ts";

export { VersionPool, loadSignedBundle, type VersionPoolOptions, type BundleManifest } from "./versions-loader.ts";

export type VersionStorage = Pick<DoStorageAdapter, "all" | "get" | "run" | "exec" | "transactionSync">;
export interface VersionInventory {
  bundleHash: string;
  status: "active" | "draining" | "retired";
  drainedAtMs: number | null;
  retireAfterMs: number | null;
  retiredAtMs: number | null;
  migration: { target: string; lens: string } | null;
  references: { executions: number; fibers: number; compensations: number; outbox: number; schedules: number };
  present: boolean;
  seq: number;
}

function fail(code: string, message: string): never {
  const name = "PREMIER_E_VERSION_" + code;
  throw Object.assign(new Error(name + ": " + message), { code: name });
}
function hash(value: string): string {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) fail("HASH", "Expected a compiler SHA-256 bundle hash");
  return value;
}
const TERMINAL = "('COMPLETED','CANCELLED','FAILED','FORCE_CANCELLED')";
const UNDO = "('PENDING','LOSER','FAILED')";
const REPORT = "premier:version:presence";
const PREFIX = REPORT + ":v1:";
const DDL = `
CREATE TABLE IF NOT EXISTS _premier_versions (
  bundle_hash TEXT NOT NULL PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','draining','retired')),
  drained_at INTEGER,
  retire_after INTEGER,
  retired_at INTEGER,
  target_hash TEXT,
  lens_id TEXT,
  present INTEGER NOT NULL DEFAULT 0 CHECK(present IN (0,1)),
  seq INTEGER NOT NULL DEFAULT 0 CHECK(seq>=0)
) WITHOUT ROWID, STRICT;
CREATE TABLE IF NOT EXISTS _premier_version_pins (
  kind TEXT NOT NULL CHECK(kind IN ('outbox','schedules')),
  ref TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  PRIMARY KEY(kind,ref)
) WITHOUT ROWID, STRICT;
CREATE TABLE IF NOT EXISTS _premier_version_config (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  cell_id TEXT,
  sync_interval_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_version_executions ON _premier_executions(bundle_hash,execution_id,status);
CREATE INDEX IF NOT EXISTS idx_version_pins ON _premier_version_pins(bundle_hash);
CREATE INDEX IF NOT EXISTS idx_version_outbox ON _premier_outbox(execution_id);
`;

// Fibers and undo rows inherit the execution hash. Keep an outbox pin beyond execution retention.
// The scheduler's "version" column is a coalescing counter. Only explicit deferred-work pins count.
function references(installed: boolean) {
  return `SELECT bundle_hash,'executions' AS kind FROM _premier_executions WHERE status NOT IN ${TERMINAL}
    UNION ALL SELECT e.bundle_hash,'fibers' FROM _premier_fibers f JOIN _premier_executions e USING(execution_id)
      WHERE f.status NOT IN ${TERMINAL}
    UNION ALL SELECT e.bundle_hash,'compensations' FROM _premier_compensations c JOIN _premier_executions e USING(execution_id)
      WHERE c.status IN ${UNDO}
    UNION ALL SELECT e.bundle_hash,'schedules' FROM _premier_schedules s JOIN _premier_executions e
      ON e.execution_id=s.active_run_id WHERE s.state=1
    UNION ALL ${installed
      ? "SELECT bundle_hash,kind FROM _premier_version_pins"
      : `SELECT e.bundle_hash,'outbox' FROM _premier_outbox o JOIN _premier_executions e USING(execution_id)
          WHERE NOT (o.target_kind='registry_sync' AND o.target_ref='${REPORT}')`}`;
}

export function readVersionInventory(db: Pick<VersionStorage, "get" | "all">): VersionInventory[] {
  const installed = !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_premier_versions'");
  const catalog = installed ? "SELECT * FROM _premier_versions"
    : `SELECT DISTINCT bundle_hash,'active' AS status,NULL AS drained_at,NULL AS retire_after,NULL AS retired_at,
               NULL AS target_hash,NULL AS lens_id,0 AS seq FROM _premier_executions`;
  const rows = db.all(`WITH catalog AS (${catalog}), refs AS (${references(installed)})
    SELECT v.*,COUNT(r.kind) AS live,COUNT(*) FILTER (WHERE kind='executions') AS executions,
      COUNT(*) FILTER (WHERE kind='fibers') AS fibers,COUNT(*) FILTER (WHERE kind='compensations') AS compensations,
      COUNT(*) FILTER (WHERE kind='outbox') AS outbox,COUNT(*) FILTER (WHERE kind='schedules') AS schedules
    FROM catalog v LEFT JOIN refs r ON v.bundle_hash=r.bundle_hash GROUP BY v.bundle_hash ORDER BY v.bundle_hash`);
  return rows.map(row => ({
    bundleHash: String(row.bundle_hash), status: row.status as VersionInventory["status"],
    drainedAtMs: row.drained_at as number | null, retireAfterMs: row.retire_after as number | null,
    retiredAtMs: row.retired_at as number | null, present: Number(row.live) > 0, seq: Number(row.seq),
    migration: row.target_hash === null ? null : { target: String(row.target_hash), lens: String(row.lens_id) },
    references: { executions: Number(row.executions), fibers: Number(row.fibers), compensations: Number(row.compensations),
      outbox: Number(row.outbox), schedules: Number(row.schedules) },
  }));
}

export function decodeVersionPresence(item: OutboxRecord) {
  if (item.targetKind !== "registry_sync" || item.targetRef !== REPORT || !item.idempotencyKey.startsWith(PREFIX) ||
      typeof item.payload !== "boolean") fail("REPORT", "Not a version presence record");
  const [cellId, bundleHash, seq] = JSON.parse(item.idempotencyKey.slice(PREFIX.length));
  if (typeof cellId !== "string" || !cellId.length || !Number.isSafeInteger(seq) || seq < 1) fail("REPORT", "Invalid sequence");
  return { cellId, bundleHash: hash(bundleHash), present: item.payload, seq: seq as number };
}

function installTriggers(db: VersionStorage) {
  // run() sends one complete CREATE TRIGGER through workerd without splitting the body on semicolons.
  const install = (name: string, event: string, body: string) =>
    db.run(`CREATE TRIGGER IF NOT EXISTS _premier_version_${name} ${event} BEGIN ${body} END`);
  const cde = (value: boolean) => Array.from(encode(value, "STORAGE_LOCAL"), b => b.toString(16).padStart(2, "0")).join("");
  install("report", "AFTER UPDATE OF seq ON _premier_versions WHEN NEW.seq!=OLD.seq", `
    SELECT RAISE(ABORT,'PREMIER_E_VERSION_RETIRED') WHERE NEW.status='retired' AND NEW.present=1;
    INSERT INTO _premier_outbox(idempotency_key,execution_id,target_kind,target_ref,payload_cde,available_at_ms)
      SELECT '${PREFIX}'||json_array(cell_id,NEW.bundle_hash,NEW.seq),'','registry_sync','${REPORT}',
       CASE NEW.present WHEN 1 THEN X'${cde(true)}' ELSE X'${cde(false)}' END,0 FROM _premier_version_config WHERE cell_id IS NOT NULL;`);

  // Boolean existence changes only. No per-step counter increments or decrements.
  const refresh = (filter = "1") => `UPDATE _premier_versions SET present=1-present,seq=seq+1
    WHERE (${filter}) AND present!=EXISTS(SELECT 1 FROM _premier_version_refs r WHERE r.bundle_hash=_premier_versions.bundle_hash);`;
  const admit = `SELECT RAISE(ABORT,'PREMIER_E_VERSION_DRAINING')
    WHERE EXISTS(SELECT 1 FROM _premier_versions WHERE bundle_hash=NEW.bundle_hash AND status!='active');`;
  install("admit", "BEFORE INSERT ON _premier_executions", admit);
  install("move", "BEFORE UPDATE OF bundle_hash ON _premier_executions WHEN NEW.bundle_hash!=OLD.bundle_hash", admit);
  const record = `INSERT INTO _premier_versions(bundle_hash) VALUES(NEW.bundle_hash) ON CONFLICT DO NOTHING;`;
  install("start", "AFTER INSERT ON _premier_executions", record + refresh("bundle_hash=NEW.bundle_hash"));
  install("status", `AFTER UPDATE OF bundle_hash,status ON _premier_executions
    WHEN NEW.bundle_hash!=OLD.bundle_hash OR (NEW.status IN ${TERMINAL})!=(OLD.status IN ${TERMINAL})`,
    record + refresh("bundle_hash IN (NEW.bundle_hash,OLD.bundle_hash)"));
  install("remove", "AFTER DELETE ON _premier_executions", refresh("bundle_hash=OLD.bundle_hash"));

  for (const [table, states] of [["fibers", TERMINAL], ["compensations", UNDO]]) {
    const update = (row: string) => refresh(`bundle_hash=(SELECT bundle_hash FROM _premier_executions WHERE execution_id=${row}.execution_id)`);
    install(table + "_i", `AFTER INSERT ON _premier_${table}`, update("NEW"));
    install(table + "_d", `AFTER DELETE ON _premier_${table}`, update("OLD"));
    install(table + "_u", `AFTER UPDATE OF status ON _premier_${table}
      WHEN (NEW.status IN ${states})!=(OLD.status IN ${states})`, update("NEW"));
  }
  install("pin_i", "AFTER INSERT ON _premier_version_pins", refresh("bundle_hash=NEW.bundle_hash"));
  install("pin_d", "AFTER DELETE ON _premier_version_pins", refresh("bundle_hash=OLD.bundle_hash"));
  install("outbox_i", `AFTER INSERT ON _premier_outbox
    WHEN NOT (NEW.target_kind='registry_sync' AND NEW.target_ref='${REPORT}')`,
    `INSERT INTO _premier_version_pins(kind,ref,bundle_hash)
       SELECT 'outbox',NEW.idempotency_key,bundle_hash FROM _premier_executions WHERE execution_id=NEW.execution_id;`);
  install("outbox_d", "AFTER DELETE ON _premier_outbox",
    "DELETE FROM _premier_version_pins WHERE kind='outbox' AND ref=OLD.idempotency_key;");
  install("schedule_i", "AFTER INSERT ON _premier_schedules WHEN NEW.active_run_id IS NOT NULL", refresh());
  install("schedule_u", "AFTER UPDATE OF state,active_run_id ON _premier_schedules", refresh());
  install("schedule_d", "AFTER DELETE ON _premier_schedules",
    "DELETE FROM _premier_version_pins WHERE kind='schedules' AND ref=OLD.schedule_id;" + refresh());
  db.run(refresh());
}

export interface VersionRegistryOptions {
  storage: VersionStorage;
  /** Set to enable co-transactional reports for the host's registry_sync dispatcher. */
  cellId?: string;
  clock?: { now(): number };
  syncIntervalMs?: number;
  assertOperational?(): void;
}

export class VersionRegistry {
  readonly #db: VersionStorage;
  readonly #clock: { now(): number };
  readonly #assertOperational?: () => void;

  constructor(options: VersionRegistryOptions) {
    this.#db = options.storage;
    this.#clock = options.clock ?? Date;
    this.#assertOperational = options.assertOperational;
    const interval = options.syncIntervalMs ?? 30000;
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400_000) fail("INTERVAL", "Invalid sync interval");
    this.#write(() => {
      const db = this.#db;
      db.exec(DDL);
      db.run("INSERT OR IGNORE INTO _premier_version_config(singleton,sync_interval_ms) VALUES(1,?)", [interval]);
      const prior = db.get("SELECT cell_id,sync_interval_ms FROM _premier_version_config")!;
      const persisted = Number(prior.sync_interval_ms);
      if (interval > persisted) {
        db.run("UPDATE _premier_version_config SET sync_interval_ms=?", [interval]);
        // Keep inventory and CLI eligibility times accurate for drains already in progress.
        db.run(`UPDATE _premier_versions SET retire_after=MAX(retire_after,drained_at+?)
          WHERE status='draining'`, [this.#grace()]);
      }
      if (options.cellId !== undefined) {
        const cellId = options.cellId;
        if (!cellId.length || cellId.length > 256) fail("CELL", "Invalid cell ID");
        if (prior.cell_id !== null && prior.cell_id !== cellId) fail("CELL", "This database belongs to another cell");
        if (prior.cell_id === null) {
          db.run("UPDATE _premier_version_config SET cell_id=?", [cellId]);
          // Existing local inventory may predate reporting. Bootstrap it as a fresh edge.
          db.run("UPDATE _premier_versions SET seq=seq+1 WHERE present=1");
        }
      }
      db.run(`CREATE VIEW IF NOT EXISTS _premier_version_refs AS ${references(true)}`);
      db.run("INSERT OR IGNORE INTO _premier_versions(bundle_hash) SELECT DISTINCT bundle_hash FROM _premier_executions");
      db.run(`INSERT OR IGNORE INTO _premier_version_pins(kind,ref,bundle_hash)
        SELECT 'outbox',o.idempotency_key,e.bundle_hash FROM _premier_outbox o JOIN _premier_executions e USING(execution_id)
        WHERE NOT (o.target_kind='registry_sync' AND o.target_ref='${REPORT}')`);
      installTriggers(db);
    });
  }

  // Other hosts can raise the interval after this instance opened the database.
  // Read it while holding the same write transaction as the transition.
  #grace() {
    const interval = Number(this.#db.get("SELECT sync_interval_ms FROM _premier_version_config WHERE singleton=1")?.sync_interval_ms);
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400_000) fail("INTERVAL", "Invalid sync interval");
    return Math.max(60000, interval * 2);
  }

  #write<T>(fn: () => T): T {
    return this.#db.transactionSync(() => {
      this.#assertOperational?.();
      const op = this.#db.get("SELECT value FROM _premier_meta WHERE key='op_mode'");
      if (op && op.value !== "ACTIVE") fail("FENCED", "Cell is paused or being erased");
      return fn();
    });
  }

  list() { return readVersionInventory(this.#db); }
  inspect(bundleHash: string) {
    hash(bundleHash);
    return this.list().find(v => v.bundleHash === bundleHash) ?? fail("UNKNOWN", "Unknown bundle");
  }
  register(bundleHash: string) {
    return this.#write(() => {
      this.#db.run("INSERT OR IGNORE INTO _premier_versions(bundle_hash) VALUES(?)", [hash(bundleHash)]);
      const version = this.inspect(bundleHash);
      if (version.status === "retired") fail("RETIRED", "A retired hash cannot be registered again");
      return version;
    });
  }
  pinSchedule(scheduleId: string, bundleHash: string) {
    this.#write(() => {
      if (this.inspect(bundleHash).status !== "active") fail("DRAINING", "Cannot pin a draining version");
      if (!this.#db.get("SELECT 1 FROM _premier_schedules WHERE schedule_id=? AND kind IN (2,3)", [scheduleId]))
        fail("SCHEDULE", "Expected an existing debounce or throttle row");
      this.#db.run("INSERT INTO _premier_version_pins(kind,ref,bundle_hash) VALUES('schedules',?,?)", [scheduleId, bundleHash]);
    });
  }
  /** Attribute a message whose parent had already been removed before the registry was installed. */
  pinOutbox(idempotencyKey: string, bundleHash: string) {
    this.#write(() => {
      if (this.inspect(bundleHash).status === "retired") fail("RETIRED", "Cannot pin a retired version");
      if (!this.#db.get("SELECT 1 FROM _premier_outbox WHERE idempotency_key=?", [idempotencyKey]))
        fail("UNKNOWN", "Unknown outbox message");
      this.#db.run("INSERT INTO _premier_version_pins(kind,ref,bundle_hash) VALUES('outbox',?,?)", [idempotencyKey, bundleHash]);
    });
  }
  drain(bundleHash: string) {
    return this.#write(() => {
      const version = this.inspect(bundleHash);
      if (version.status === "retired") fail("RETIRED", "Already retired");
      if (version.status === "draining") return version;
      if (this.#db.get("SELECT 1 FROM _premier_versions WHERE status='draining' AND target_hash=?", [bundleHash]))
        fail("MIGRATION", "Complete the migration into this version first");
      const now = this.#clock.now();
      const retireAfter = now + this.#grace();
      if (!Number.isSafeInteger(retireAfter) || now < 0) fail("CLOCK", "Invalid drain clock");
      this.#db.run("UPDATE _premier_versions SET status='draining',drained_at=?,retire_after=? WHERE bundle_hash=?",
        [now, retireAfter, bundleHash]);
      return this.inspect(bundleHash);
    });
  }
  prune(bundleHash: string) {
    return this.#write(() => {
      const version = this.inspect(bundleHash);
      if (version.status === "retired") return version;
      if (version.status !== "draining") fail("DRAIN", "Drain the version before pruning");
      const now = this.#clock.now();
      if (version.retireAfterMs === null || version.drainedAtMs === null || !Number.isSafeInteger(now) ||
          now < Math.max(version.retireAfterMs, version.drainedAtMs + this.#grace())) fail("GRACE", "Drain grace period still active");
      if (version.present) fail("REFERENCES", "Live references remain in this cell");
      // A pre-install message without a parent has no recoverable bundle identity. Native delivery
      // services have self-contained payloads and do not require a historical workflow to dispatch.
      const detached = this.#db.get(`SELECT 1 FROM _premier_outbox o
        LEFT JOIN _premier_version_pins p ON p.kind='outbox' AND p.ref=o.idempotency_key
        WHERE p.ref IS NULL AND o.target_kind!='registry_sync'
          AND NOT (o.target_kind='event' AND o.target_ref='premier.metering.usage')
          AND NOT (o.target_kind='webhook' AND o.target_ref GLOB 'premier:webhook:v1:*') LIMIT 1`);
      if (detached) fail("UNRESOLVED", "Attribute detached outbox rows with pinOutbox before retirement");
      this.#db.run("UPDATE _premier_versions SET status='retired',retired_at=? WHERE bundle_hash=?", [now, bundleHash]);
      return this.inspect(bundleHash);
    });
  }

  /** Queue a trusted named migration. Never load JS from a CLI argument or rewrite raw CDE. */
  migrate(from: string, to: string, lens: string) {
    return this.#write(() => {
      const source = this.inspect(from);
      if (source.status !== "draining") fail("DRAIN", "Drain the source first");
      if (source.migration && (source.migration.lens !== lens || source.migration.target !== to))
        fail("MIGRATION", "This drain already has a different migration");
      if (this.inspect(to).status !== "active" || !/^[A-Za-z0-9_.-]{1,128}$/.test(lens))
        fail("MIGRATION", "An active target and named lens are required");
      this.#db.run("UPDATE _premier_versions SET target_hash=?,lens_id=? WHERE bundle_hash=?", [to, lens, from]);
      return this.inspect(from);
    });
  }

  async applyMigration(runtime: PremierCellRuntime, executionId: string, lens: string, target: CompiledWorkflow) {
    if (runtime.storage !== this.#db) fail("CELL", "Upgrade must run on the owning runtime");
    const execution = this.#db.get("SELECT bundle_hash,durable_name FROM _premier_executions WHERE execution_id=?", [executionId]);
    if (!execution || execution.durable_name !== target.name) fail("MIGRATION", "Workflow identity mismatch");
    const source = this.inspect(String(execution.bundle_hash));
    if (source.status !== "draining" || source.migration?.target !== target.bundleHash || source.migration.lens !== lens)
      fail("MIGRATION", "No matching authorized migration");
    const result = await runtime.upgradeExecution(executionId, target, source.bundleHash);
    if (result !== "upgraded") fail("MIGRATION", "Frame was not moved to the target bundle");
    return this.inspect(source.bundleHash);
  }
}
