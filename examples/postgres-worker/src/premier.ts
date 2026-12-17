// SPDX-License-Identifier: MIT OR Apache-2.0
import pg from "pg";
import { postgresStore } from "@premierdev/runtime/postgres";
import { sqliteStore } from "@premierdev/runtime/sqlite";
import { createWorker } from "@premierdev/runtime/worker";
import { approval } from "./generated/approval.compiled.ts";

const { DATABASE_URL, PREMIER_SCHEMA, SQLITE_FILE = "dev.sqlite" } = process.env;
const pool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL }) : undefined;
pool?.on("error", console.error); // without a listener, a dropped idle connection ends the process

export { approval };
export const worker = createWorker({
  store: pool ? postgresStore(pool, { schema: PREMIER_SCHEMA }) : sqliteStore(SQLITE_FILE),
  workflows: [approval],
});

export async function stop() {
  await worker.close();
  await pool?.end();
}
