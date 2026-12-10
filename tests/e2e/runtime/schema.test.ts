// SPDX-License-Identifier: MIT OR Apache-2.0
// Schema versions: ordered migration steps in one transaction, a watermark that only moves up, and a
// refusal to run on a database written by newer code.

import test from "node:test";
import assert from "node:assert/strict";
import {
  MIGRATIONS,
  PremierCellRuntime,
  SCHEMA_VERSION,
  SCHEMA_WATERMARK_KEY,
  ensureRuntimeSchema,
  type DoStorageAdapter,
} from "../../../packages/runtime/src/index.ts";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";

const columns = (s: DoStorageAdapter, table: string) => s.all(`SELECT name FROM pragma_table_info('${table}')`).map((r) => r.name);

test("F16: a fresh database runs every migration step and is stamped with the code's version", () => {
  const { storage, close } = createMockCloudflareDoState();
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  assert.equal(ensureRuntimeSchema(storage), true);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION);
  assert.ok(columns(storage, "_premier_fibers").includes("slots_cde"));
  assert.equal(ensureRuntimeSchema(storage), false, "nothing to do the second time");
  close();
});

test("F16: a database stamped by newer code is refused and its watermark is left alone", () => {
  const { storage, close } = createMockCloudflareDoState();
  ensureRuntimeSchema(storage);
  storage.kv.put(SCHEMA_WATERMARK_KEY, SCHEMA_VERSION + 1);
  assert.throws(
    () => new PremierCellRuntime({ storage, clock: { now: () => 0 } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_SCHEMA_NEWER",
  );
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION + 1);
  close();
});

test("F16: only the steps a database is missing run, in order, and a failing step rolls the whole upgrade back", () => {
  const { storage, close } = createMockCloudflareDoState();
  const ran: string[] = [];
  const v1 = (s: DoStorageAdapter) => { ran.push("v1"); s.exec("CREATE TABLE t (a INTEGER)"); };
  const v2 = (s: DoStorageAdapter) => { ran.push("v2"); s.exec("ALTER TABLE t ADD COLUMN b INTEGER"); };
  const v3 = (s: DoStorageAdapter) => { ran.push("v3"); s.exec("ALTER TABLE t ADD COLUMN c INTEGER"); };
  const broken = () => { throw new Error("step failed"); };

  ensureRuntimeSchema(storage, [v1]);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 1);

  assert.throws(() => ensureRuntimeSchema(storage, [v1, v2, broken]), /step failed/);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 1, "the watermark moves only when every step committed");
  assert.deepEqual(columns(storage, "t"), ["a"], "v2 was rolled back with the failed step");

  ran.length = 0;
  assert.equal(ensureRuntimeSchema(storage, [v1, v2, v3]), true);
  assert.deepEqual(ran, ["v2", "v3"], "v1 is not run again");
  assert.deepEqual(columns(storage, "t"), ["a", "b", "c"]);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 3);

  // Older code (two steps) against this version-3 database: refused, never stamped back down.
  assert.throws(() => ensureRuntimeSchema(storage, [v1, v2]), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_SCHEMA_NEWER");
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 3);
  close();
});
