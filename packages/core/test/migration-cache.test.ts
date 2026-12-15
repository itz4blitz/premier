// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeMigrationChainChecksum as chain, defineAppMigrations } from "../src/repo.ts";

const digest = (input: string) => createHash("sha256").update(input).digest("hex");

test("a repeated migration chain still reads every version and checksum, even on frozen input", () => {
  const reads: string[] = [];
  let suffix = "two";
  const migrations = Object.freeze([1, 2].map(n => Object.freeze({
    name: "m" + n, sql: "SELECT 1",
    get version() { reads.push("v" + n); return n; },
    get checksum() { reads.push("c" + n); return n === 1 ? "one" : suffix; },
  })));
  for (const value of ["two", "two", "changed", "two"]) {
    suffix = value;
    reads.length = 0;
    assert.equal(chain(migrations), digest("1:one|2:" + value));
    assert.deepEqual(reads, ["v1", "c1", "v2", "c2"]);
  }
});

test("an existing migration list can change versions, contents or length between boots", () => {
  const migrations = defineAppMigrations([
    { version: 1, name: "create", sql: "CREATE TABLE sample(id INTEGER)" },
  ]).map(m => ({ ...m }));
  const original = digest("1:" + migrations[0].checksum);
  assert.equal(chain(migrations), original);
  assert.equal(chain(migrations), original);
  migrations[0].version = 2;
  assert.equal(chain(migrations), digest("2:" + migrations[0].checksum));
  migrations[0].checksum = "other";
  assert.equal(chain(migrations), digest("2:other"));
  migrations.length = 0;
  assert.equal(chain(migrations), digest(""));
  assert.equal(chain([]), digest(""));
});

test("chains at and above the retention limit hash the entire input", () => {
  for (const size of [65_536, 65_537]) {
    const prefix = "a".repeat(size - 3);
    for (const suffix of ["x", "x", "y"]) {
      const checksum = prefix + suffix;
      assert.equal(chain([{ name: "m", version: 1, sql: "SELECT 1", checksum }]), digest("1:" + checksum));
    }
  }
});
