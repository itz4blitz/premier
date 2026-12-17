// SPDX-License-Identifier: MIT OR Apache-2.0
import { ENDED, MAX_BACKOFF_MS, type CellRow, type CellStore, type CellWrite, type CellWritten, type ClaimFilter, type StoredCell } from "./cell-store.ts";

/** Any pool that runs one autocommit statement on the primary, such as `pg.Pool`. Its size and lifetime stay yours. */
export interface PostgresPool {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

export interface PostgresStoreOptions {
  /** Schema that holds Premier's tables (default "premier"). Lowercase letters, digits and underscores. */
  schema?: string;
  /** Create the schema and tables on first use (default true). Turn off when a migration tool runs `postgresSchema()`. */
  createSchema?: boolean;
}

type Row = Record<string, unknown>;

const NOW = "(extract(epoch FROM now()) * 1000)::bigint";
const ended = ENDED.map(s => `'${s}'`).join(", ");

function quoted(schema: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new TypeError("schema must be 1 to 63 lowercase letters, digits or underscores and not start with a digit");
  }
  return `"${schema}"`;
}

/** The DDL `postgresStore` runs on first use, as one statement that is safe to run from many processes at once. */
export function postgresSchema(schema = "premier"): string {
  const s = quoted(schema);
  return `DO $premier$ BEGIN
  IF to_regclass('${s}.cells') IS NOT NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('premier:${schema}', 0));
  CREATE SCHEMA IF NOT EXISTS ${s};
  CREATE TABLE IF NOT EXISTS ${s}.templates (hash text PRIMARY KEY, image bytea NOT NULL);
  CREATE TABLE IF NOT EXISTS ${s}.cells (
    id text COLLATE "C" PRIMARY KEY,
    workflow text NOT NULL, build text NOT NULL, engine integer NOT NULL,
    status text NOT NULL, error_code text, error_message text,
    created_at bigint NOT NULL, updated_at bigint NOT NULL, wake_at bigint,
    owner text, written text NOT NULL, epoch bigint NOT NULL, lease_until bigint, failures integer NOT NULL DEFAULT 0,
    mail bigint NOT NULL DEFAULT 0, mail_done bigint NOT NULL DEFAULT 0,
    seq bigint NOT NULL, base_seq bigint NOT NULL,
    template text NOT NULL REFERENCES ${s}.templates, checksum bigint NOT NULL,
    base bytea NOT NULL
  ) WITH (fillfactor = 70);
  CREATE TABLE IF NOT EXISTS ${s}.cell_log (
    cell_id text COLLATE "C" NOT NULL REFERENCES ${s}.cells ON DELETE CASCADE,
    seq bigint NOT NULL, data bytea NOT NULL, PRIMARY KEY (cell_id, seq)
  );
  CREATE TABLE IF NOT EXISTS ${s}.cell_inbox (
    cell_id text COLLATE "C" NOT NULL REFERENCES ${s}.cells ON DELETE CASCADE,
    seq bigint NOT NULL, event_id text NOT NULL, name text, payload bytea, PRIMARY KEY (cell_id, seq)
  );
  ALTER TABLE ${s}.cells ALTER COLUMN base SET STORAGE EXTERNAL;
  ALTER TABLE ${s}.cell_log ALTER COLUMN data SET STORAGE EXTERNAL;
  CREATE INDEX IF NOT EXISTS cells_due ON ${s}.cells ((COALESCE(lease_until, wake_at)));
  CREATE INDEX IF NOT EXISTS cells_created ON ${s}.cells (created_at, id);
  CREATE INDEX IF NOT EXISTS cells_status ON ${s}.cells (status, created_at, id);
  CREATE INDEX IF NOT EXISTS cells_workflow ON ${s}.cells (workflow, created_at, id);
END $premier$`;
}

const ROW = `id, workflow, build, status, error_code, error_message, created_at, updated_at,
  CASE WHEN lease_until IS NULL THEN wake_at END AS wake_at`;
const toRow = (r: Row): CellRow => ({
  id: r.id as string, workflow: r.workflow as string, build: r.build as string, status: r.status as string,
  errorCode: r.error_code as string | null, errorMessage: r.error_message as string | null,
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), wakeAt: r.wake_at == null ? null : Number(r.wake_at),
});

const CELL = "id, epoch, seq, base_seq, template, checksum, base, mail, mail_done";
const toCell = (r: Row): StoredCell => ({
  id: r.id as string, epoch: Number(r.epoch), seq: Number(r.seq), baseSeq: Number(r.base_seq),
  template: r.template as string, checksum: Number(r.checksum), base: r.base as Uint8Array,
  log: (r.log as Uint8Array | null) ?? new Uint8Array(), mail: Number(r.mail), mailDone: Number(r.mail_done),
});

/**
 * Keep executions in PostgreSQL 13 or later. Use a pool in autocommit mode that reaches the primary: a replica or a
 * driver that retries statements by itself would break the ownership checks. Give the pool a timeout of its own as well
 * (`query_timeout` in `pg`), so it replaces a connection that stopped answering instead of keeping it.
 */
export function postgresStore(pool: PostgresPool, options: PostgresStoreOptions = {}): CellStore {
  const schema = options.schema ?? "premier", s = quoted(schema);
  let ready = false;
  const query = async (text: string, values: unknown[]): Promise<Row[]> => {
    if (!ready) {
      // Callers do not share one promise here: if its query never answered, all of them would wait for it for ever.
      const { level } = (await pool.query("SELECT current_setting('transaction_isolation') AS level")).rows[0];
      if (!/^read /.test(level)) {
        throw Object.assign(new Error(`PREMIER_E_ISOLATION_LEVEL: this pool runs statements at "${level}". Premier needs "read committed", because at any other level PostgreSQL refuses statements that met a concurrent one. Set default_transaction_isolation for this pool's connections, role or database`),
          { code: "PREMIER_E_ISOLATION_LEVEL" });
      }
      if (options.createSchema !== false) await pool.query(postgresSchema(schema));
      ready = true;
    }
    return (await pool.query(text, values)).rows;
  };
  /** Whether this very write is the one the row holds. Asked in a new statement, which sees what the failed one waited for. */
  const landed = async (w: CellWrite): Promise<CellWritten | null> => answer(await query(
    `SELECT mail, lease_until IS NULL AS released FROM ${s}.cells WHERE id = $1 AND epoch = $2 AND written = $3`,
    [w.id, w.epoch + (w.claim ? 1 : 0), w.token]));
  const answer = ([row]: Row[]): CellWritten | null => row ? { released: row.released === true, mail: Number(row.mail) } : null;
  /** Collects parameters so every value stays out of the SQL text. */
  const params = () => {
    const values: unknown[] = [];
    return { values, $: (value: unknown, type: string) => `$${values.push(value)}::${type}` };
  };
  const log = `(SELECT string_agg(l.data, ''::bytea ORDER BY l.seq) FROM ${s}.cell_log l WHERE l.cell_id = c.id AND l.seq > c.base_seq) AS log`;
  const runnable = ($: (v: unknown, t: string) => string, take: ClaimFilter) =>
    `c.build = ANY(${$(take.builds, "text[]")}) AND c.engine <= ${$(take.engine, "integer")}`;

  return {
    async getTemplate(hash) {
      return (await query(`SELECT image FROM ${s}.templates WHERE hash = $1`, [hash]))[0]?.image as Uint8Array | undefined;
    },
    async putTemplate(hash, image) {
      await query(`INSERT INTO ${s}.templates (hash, image) VALUES ($1, $2) ON CONFLICT (hash) DO NOTHING`, [hash, image]);
    },

    async insert(w: CellWrite) {
      const { values, $ } = params(), m = w.meta, image = w.image!;
      const rows = await query(
        `INSERT INTO ${s}.cells (id, workflow, build, engine, status, error_code, error_message, created_at, updated_at,
           wake_at, owner, written, epoch, lease_until, seq, base_seq, template, checksum, base)
         VALUES (${$(w.id, "text")}, ${$(m.workflow, "text")}, ${$(m.build, "text")}, ${$(m.engine, "integer")}, ${$(m.status, "text")},
           ${$(m.errorCode, "text")}, ${$(m.errorMessage, "text")}, ${$(m.createdAt, "bigint")}, ${$(m.updatedAt, "bigint")},
           ${$(w.release ? w.wakeAt : null, "bigint")}, ${$(w.release ? null : w.token, "text")}, ${$(w.token, "text")}, ${$(w.epoch + 1, "bigint")},
           ${w.release ? "NULL" : `${NOW} + ${$(w.leaseMs, "bigint")}`}, 1, 1,
           ${$(image.template, "text")}, ${$(image.checksum, "bigint")}, ${$(image.base, "bytea")})
         ON CONFLICT (id) DO NOTHING RETURNING mail, lease_until IS NULL AS released`, values);
      return answer(rows) ?? landed(w);
    },

    async write(w) {
      const { values, $ } = params(), m = w.meta, image = w.image;
      const id = $(w.id, "text"), next = image && $(w.seq + 1, "bigint"), done = $(w.mailDone, "bigint");
      // A sender increments `mail` under this same row lock, so it either counts here or finds the lease gone.
      const free = w.release ? `c.mail = ${done}` : "false";
      const rows = await query(
        `WITH w AS (
           UPDATE ${s}.cells c SET status = ${$(m.status, "text")}, build = ${$(m.build, "text")}, engine = ${$(m.engine, "integer")},
             error_code = ${$(m.errorCode, "text")}, error_message = ${$(m.errorMessage, "text")}, updated_at = ${$(m.updatedAt, "bigint")},
             failures = 0, mail_done = ${done}, written = ${$(w.token, "text")}, epoch = c.epoch + ${w.claim ? 1 : 0}
             ${w.release || w.claim ? `,
             owner = CASE WHEN ${free} THEN NULL ELSE ${w.claim ? $(w.token, "text") : "c.owner"} END,
             lease_until = CASE WHEN ${free} THEN NULL ELSE ${w.claim ? `${NOW} + ${$(w.leaseMs, "bigint")}` : "c.lease_until"} END,
             wake_at = CASE WHEN ${free} THEN ${$(w.wakeAt, "bigint")} ELSE c.wake_at END` : ""}
             ${image ? `, seq = ${next}, checksum = ${$(image.checksum, "bigint")}` : ""}
             ${image?.base ? `, base = ${$(image.base, "bytea")}, base_seq = ${next}` : ""}
           WHERE c.id = ${id} AND c.epoch = ${$(w.epoch, "bigint")} AND c.seq = ${$(w.seq, "bigint")}
             AND ${w.claim ? `c.mail = ${done} AND (c.lease_until IS NULL OR c.lease_until <= ${NOW})` : "c.lease_until IS NOT NULL"}
           RETURNING c.id, c.mail, c.lease_until IS NULL AS released
         )
         ${image?.delta ? `, l AS (INSERT INTO ${s}.cell_log (cell_id, seq, data) SELECT id, ${next}, ${$(image.delta, "bytea")} FROM w)` : ""}
         ${image?.base ? `, f AS (DELETE FROM ${s}.cell_log l USING w WHERE l.cell_id = w.id)` : ""}
         ${w.mailDone ? `, i AS (DELETE FROM ${s}.cell_inbox i USING w WHERE i.cell_id = w.id AND i.seq <= ${done})` : ""}
         SELECT mail, released FROM w`, values);
      return answer(rows) ?? landed(w);
    },

    async send(id, mail, take, now) {
      const { values, $ } = params();
      const free = take ? `((c.lease_until IS NULL OR c.lease_until <= ${NOW}) AND ${runnable($, take)})` : "false";
      const owner = $(take?.owner ?? null, "text"), at = $(now, "bigint");
      const [row] = await query(
        `WITH u AS (
           UPDATE ${s}.cells c SET
             epoch = c.epoch + CASE WHEN ${free} THEN 1 ELSE 0 END,
             owner = CASE WHEN ${free} THEN ${owner} ELSE c.owner END,
             lease_until = CASE WHEN ${free} THEN ${NOW} + ${$(take?.leaseMs ?? 0, "bigint")} ELSE c.lease_until END,
             mail = c.mail + CASE WHEN ${free} THEN 0 ELSE 1 END,
             wake_at = CASE WHEN ${free} OR c.lease_until IS NOT NULL THEN c.wake_at ELSE ${at} END
           WHERE c.id = ${$(id, "text")} AND c.status NOT IN (${ended})
           RETURNING c.*, c.owner IS NOT DISTINCT FROM ${owner} AND ${owner} IS NOT NULL AS claimed
         ), i AS (
           INSERT INTO ${s}.cell_inbox (cell_id, seq, event_id, name, payload)
             SELECT u.id, u.mail, ${$(mail.eventId, "text")}, ${$(mail.name, "text")}, ${$(mail.payload, "bytea")} FROM u WHERE NOT u.claimed
         )
         SELECT claimed, ${CELL}, ${log} FROM u c`, values);
      if (row) return row.claimed ? toCell(row) : "stored";
      return (await query(`SELECT 1 FROM ${s}.cells WHERE id = $1`, [id])).length ? "ended" : null;
    },

    async claimDue(take, now, limit) {
      const { values, $ } = params(), at = $(now, "bigint");
      return (await query(
        `WITH due AS (
           SELECT c.id FROM ${s}.cells c
           WHERE COALESCE(c.lease_until, c.wake_at) <= GREATEST(${at}, ${NOW})
             AND CASE WHEN c.lease_until IS NULL THEN c.wake_at <= ${at} ELSE c.lease_until <= ${NOW} END
             AND ${runnable($, take)}
           ORDER BY COALESCE(c.lease_until, c.wake_at) LIMIT ${$(limit, "integer")} FOR UPDATE SKIP LOCKED
         ), c AS (
           UPDATE ${s}.cells c SET epoch = c.epoch + 1, owner = ${$(take.owner, "text")}, lease_until = ${NOW} + ${$(take.leaseMs, "bigint")}
           FROM due WHERE c.id = due.id RETURNING c.*
         )
         SELECT ${CELL}, ${log} FROM c`, values)).map(toCell);
    },

    async renew(cells, leaseMs) {
      return (await query(
        `UPDATE ${s}.cells c SET lease_until = ${NOW} + $3::bigint FROM unnest($1::text[], $2::bigint[]) AS h(id, epoch)
         WHERE c.id = h.id AND c.epoch = h.epoch AND c.lease_until IS NOT NULL RETURNING c.id`,
        [cells.map(c => c.id), cells.map(c => c.epoch), leaseMs])).map(r => r.id as string);
    },

    async abandon(id, owner, now, failed) {
      await query(
        `UPDATE ${s}.cells SET epoch = epoch + 1, owner = NULL, lease_until = NULL, failures = failures + $4::integer,
           wake_at = $3::bigint + CASE WHEN $4::integer = 0 THEN 0 ELSE LEAST(${MAX_BACKOFF_MS}, 1000 * 2 ^ LEAST(failures, 9))::bigint END
         WHERE id = $1 AND owner = $2 AND lease_until IS NOT NULL`, [id, owner, now, failed ? 1 : 0]);
    },

    async mail(ids) {
      return (await query(
        `SELECT cell_id, seq, event_id, name, payload FROM ${s}.cell_inbox WHERE cell_id = ANY($1::text[]) ORDER BY cell_id, seq`, [ids],
      )).map(r => ({
        id: r.cell_id as string, seq: Number(r.seq), eventId: r.event_id as string,
        name: r.name as string | null, payload: r.payload as Uint8Array | null,
      }));
    },

    async get(id) {
      const [row] = await query(`SELECT ${ROW} FROM ${s}.cells WHERE id = $1`, [id]);
      return row && toRow(row);
    },
    async load(id) {
      const [row] = await query(`SELECT ${CELL}, ${log} FROM ${s}.cells c WHERE id = $1`, [id]);
      return row && toCell(row);
    },

    async list(q) {
      const { values, $ } = params(), where = ["true"];
      if (q.status !== undefined) where.push(`status = ${$(q.status, "text")}`);
      if (q.workflow !== undefined) where.push(`workflow = ${$(q.workflow, "text")}`);
      if (q.before) where.push(`(created_at, id) < (${$(q.before.createdAt, "bigint")}, ${$(q.before.id, "text")})`);
      return (await query(
        `SELECT ${ROW} FROM ${s}.cells WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${$(q.limit, "integer")}`, values,
      )).map(toRow);
    },

    async stranded(builds, engine, since) {
      return (await query(
        `SELECT build, count(*) AS count FROM ${s}.cells
         WHERE COALESCE(lease_until, wake_at) <= $3::bigint AND NOT (build = ANY($1::text[]) AND engine <= $2::integer)
         GROUP BY build ORDER BY build LIMIT 20`, [builds, engine, since],
      )).map(r => ({ build: r.build as string, count: Number(r.count) }));
    },
  };
}
