// SPDX-License-Identifier: MIT OR Apache-2.0
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ENDED, MAX_BACKOFF_MS, type CellRow, type CellStore, type CellWrite, type CellWritten, type ClaimFilter, type StoredCell } from "./cell-store.ts";

type Row = Record<string, unknown>;

const TABLES = `
  CREATE TABLE IF NOT EXISTS templates (hash TEXT PRIMARY KEY, image BLOB NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS cells (
    id TEXT PRIMARY KEY, workflow TEXT NOT NULL, build TEXT NOT NULL, engine INTEGER NOT NULL,
    status TEXT NOT NULL, error_code TEXT, error_message TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, wake_at INTEGER,
    owner TEXT, written TEXT NOT NULL, epoch INTEGER NOT NULL, lease_until INTEGER, failures INTEGER NOT NULL DEFAULT 0,
    mail INTEGER NOT NULL DEFAULT 0, mail_done INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL, base_seq INTEGER NOT NULL, template TEXT NOT NULL, checksum INTEGER NOT NULL, base BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cell_log (cell_id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (cell_id, seq));
  CREATE TABLE IF NOT EXISTS cell_inbox (
    cell_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, name TEXT, payload BLOB, PRIMARY KEY (cell_id, seq)
  );
  CREATE INDEX IF NOT EXISTS cells_due ON cells (COALESCE(lease_until, wake_at));
  CREATE INDEX IF NOT EXISTS cells_created ON cells (created_at, id);
  CREATE INDEX IF NOT EXISTS cells_status ON cells (status, created_at, id);
  CREATE INDEX IF NOT EXISTS cells_workflow ON cells (workflow, created_at, id);
`;

const toRow = (r: Row): CellRow => ({
  id: r.id as string, workflow: r.workflow as string, build: r.build as string, status: r.status as string,
  errorCode: r.error_code as string | null, errorMessage: r.error_message as string | null,
  createdAt: r.created_at as number, updatedAt: r.updated_at as number,
  wakeAt: r.lease_until === null ? r.wake_at as number | null : null,
});

/**
 * Keep executions in one SQLite file, for local development, tests and single-machine apps. Share one store between the
 * workers of a process. Several processes may open the same file if they run on one machine and the file is on a local
 * disk, never on a network drive. Every call blocks the event loop, for up to five seconds while another process writes,
 * so keep `leaseMs` well above that. `":memory:"` lasts as long as the store.
 */
export function sqliteStore(path: string): CellStore & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  db.exec(`BEGIN IMMEDIATE; ${TABLES} COMMIT;`);
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const prepare = (sql: string) => {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, statement = db.prepare(sql));
    return statement;
  };
  const all = (sql: string, ...values: unknown[]) => prepare(sql).all(...values as SQLInputValue[]) as Row[];
  const run = (sql: string, ...values: unknown[]) => Number(prepare(sql).run(...values as SQLInputValue[]).changes);
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };
  const cell = (id: string): StoredCell | undefined => {
    const [r] = all("SELECT * FROM cells WHERE id = ?", id);
    return r && {
      id, epoch: r.epoch as number, seq: r.seq as number, baseSeq: r.base_seq as number, template: r.template as string,
      checksum: r.checksum as number, base: r.base as Uint8Array, mail: r.mail as number, mailDone: r.mail_done as number,
      log: Buffer.concat(all("SELECT data FROM cell_log WHERE cell_id = ? AND seq > ? ORDER BY seq", id, r.base_seq).map(l => l.data as Uint8Array)),
    };
  };
  const claim = (id: string, take: ClaimFilter): StoredCell => {
    run("UPDATE cells SET epoch = epoch + 1, owner = ?, lease_until = ? WHERE id = ?", take.owner, Date.now() + take.leaseMs, id);
    return cell(id)!;
  };
  const landed = (w: CellWrite): CellWritten | null => {
    const [row] = all("SELECT mail, lease_until FROM cells WHERE id = ? AND epoch = ? AND written = ?", w.id, w.epoch + (w.claim ? 1 : 0), w.token);
    return row ? { released: row.lease_until === null, mail: row.mail as number } : null;
  };
  const isEnded = (status: unknown) => (ENDED as readonly unknown[]).includes(status);

  return {
    async getTemplate(hash) { return all("SELECT image FROM templates WHERE hash = ?", hash)[0]?.image as Uint8Array | undefined; },
    async putTemplate(hash, image) { run("INSERT OR IGNORE INTO templates (hash, image) VALUES (?, ?)", hash, image); },

    async insert(w) {
      const m = w.meta, image = w.image!;
      const created = run(`INSERT INTO cells (id, workflow, build, engine, status, error_code, error_message, created_at, updated_at,
          wake_at, owner, written, epoch, lease_until, seq, base_seq, template, checksum, base)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        w.id, m.workflow, m.build, m.engine, m.status, m.errorCode, m.errorMessage, m.createdAt, m.updatedAt,
        w.release ? w.wakeAt : null, w.release ? null : w.token, w.token, w.epoch + 1, w.release ? null : Date.now() + w.leaseMs,
        image.template, image.checksum, image.base);
      return created ? { released: w.release, mail: 0 } : landed(w);
    },

    async write(w) {
      return tx(() => {
        const [row] = all("SELECT mail, owner, lease_until, wake_at FROM cells WHERE id = ? AND epoch = ? AND seq = ?", w.id, w.epoch, w.seq);
        const held = row && row.lease_until !== null;
        if (!row || (w.claim ? row.mail !== w.mailDone || held && Number(row.lease_until) > Date.now() : !held)) return landed(w);
        const m = w.meta, image = w.image, mail = row.mail as number, released = w.release && mail === w.mailDone;
        run(`UPDATE cells SET status = ?, build = ?, engine = ?, error_code = ?, error_message = ?, updated_at = ?, failures = 0,
            mail_done = ?, written = ?, epoch = epoch + ?, owner = ?, lease_until = ?, wake_at = ? WHERE id = ?`,
          m.status, m.build, m.engine, m.errorCode, m.errorMessage, m.updatedAt, w.mailDone, w.token, w.claim ? 1 : 0,
          released ? null : w.claim ? w.token : row.owner, released ? null : w.claim ? Date.now() + w.leaseMs : row.lease_until,
          released ? w.wakeAt : row.wake_at, w.id);
        if (image) run("UPDATE cells SET seq = ?, checksum = ? WHERE id = ?", w.seq + 1, image.checksum, w.id);
        if (image?.base) {
          run("UPDATE cells SET base = ?, base_seq = ? WHERE id = ?", image.base, w.seq + 1, w.id);
          run("DELETE FROM cell_log WHERE cell_id = ?", w.id);
        } else if (image) run("INSERT INTO cell_log (cell_id, seq, data) VALUES (?, ?, ?)", w.id, w.seq + 1, image.delta);
        if (w.mailDone) run("DELETE FROM cell_inbox WHERE cell_id = ? AND seq <= ?", w.id, w.mailDone);
        return { released, mail };
      });
    },

    async send(id, mail, take, now) {
      return tx(() => {
        const [row] = all("SELECT status, build, engine, lease_until, mail FROM cells WHERE id = ?", id);
        if (!row) return null;
        if (isEnded(row.status)) return "ended";
        const leased = row.lease_until !== null;
        if (take && (!leased || Number(row.lease_until) <= Date.now()) &&
            take.builds.includes(row.build as string) && Number(row.engine) <= take.engine) return claim(id, take);
        run("UPDATE cells SET mail = mail + 1, wake_at = CASE WHEN lease_until IS NULL THEN ? ELSE wake_at END WHERE id = ?", now, id);
        run("INSERT INTO cell_inbox (cell_id, seq, event_id, name, payload) VALUES (?, ?, ?, ?, ?)",
          id, Number(row.mail) + 1, mail.eventId, mail.name, mail.payload);
        return "stored";
      });
    },

    async claimDue(take, now, limit) {
      return tx(() => {
        const clock = Date.now();
        return all(`SELECT id FROM cells WHERE COALESCE(lease_until, wake_at) <= ?
            AND CASE WHEN lease_until IS NULL THEN wake_at <= ? ELSE lease_until <= ? END
            AND build IN (SELECT value FROM json_each(?)) AND engine <= ?
            ORDER BY COALESCE(lease_until, wake_at) LIMIT ?`,
          Math.max(now, clock), now, clock, JSON.stringify(take.builds), take.engine, limit).map(r => claim(r.id as string, take));
      });
    },

    async renew(cells, leaseMs) {
      return tx(() => cells.filter(c => run(
        "UPDATE cells SET lease_until = ? WHERE id = ? AND epoch = ? AND lease_until IS NOT NULL", Date.now() + leaseMs, c.id, c.epoch)).map(c => c.id));
    },

    async abandon(id, owner, now, failed) {
      run(`UPDATE cells SET epoch = epoch + 1, owner = NULL, lease_until = NULL, failures = failures + ?1,
          wake_at = ?2 + CASE WHEN ?1 = 0 THEN 0 ELSE MIN(${MAX_BACKOFF_MS}, 1000 << MIN(failures, 9)) END
          WHERE id = ?3 AND owner = ?4 AND lease_until IS NOT NULL`, failed ? 1 : 0, now, id, owner);
    },

    async mail(ids) {
      return all("SELECT * FROM cell_inbox WHERE cell_id IN (SELECT value FROM json_each(?)) ORDER BY cell_id, seq", JSON.stringify(ids)).map(r => ({
        id: r.cell_id as string, seq: r.seq as number, eventId: r.event_id as string,
        name: r.name as string | null, payload: r.payload as Uint8Array | null,
      }));
    },

    async get(id) {
      const [row] = all("SELECT * FROM cells WHERE id = ?", id);
      return row && toRow(row);
    },
    async load(id) { return tx(() => cell(id)); },

    async list(q) {
      const where = ["1"], values: unknown[] = [];
      if (q.status !== undefined) { where.push("status = ?"); values.push(q.status); }
      if (q.workflow !== undefined) { where.push("workflow = ?"); values.push(q.workflow); }
      if (q.before) { where.push("(created_at, id) < (?, ?)"); values.push(q.before.createdAt, q.before.id); }
      return all(`SELECT * FROM cells WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`, ...values, q.limit).map(toRow);
    },

    async stranded(builds, engine, since) {
      return all(`SELECT build, count(*) AS count FROM cells WHERE COALESCE(lease_until, wake_at) <= ?
          AND NOT (build IN (SELECT value FROM json_each(?)) AND engine <= ?) GROUP BY build ORDER BY build LIMIT 20`,
        since, JSON.stringify(builds), engine).map(r => ({ build: r.build as string, count: r.count as number }));
    },

    close() { db.close(); },
  };
}
