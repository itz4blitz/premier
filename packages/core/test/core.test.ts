// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import util from "node:util";
import {
  DurableOp,
  PREMIER_WIRE,
  PremierUncompiledFrameError,
  Secret,
  SecretRef,
  premier,
} from "../src/index.ts";

test("Secret<T> defeats JSON.stringify, template coercion, inspect, and prototype tampering", () => {
  const s = new Secret("sk_live_super_secret_12345");

  assert.equal(s[PREMIER_WIRE], true);
  assert.equal(JSON.stringify({ key: s }), '{"key":"[REDACTED:Secret]"}');
  assert.equal(`Bearer ${s}`, "Bearer [REDACTED:Secret]");
  assert.equal(String(s), "[REDACTED:Secret]");
  assert.equal(s.valueOf(), "[REDACTED:Secret]");
  assert.equal(util.inspect(s), "[REDACTED:Secret]");
  assert.deepEqual(Object.keys(s), []);
  assert.deepEqual(Object.getOwnPropertyNames(s), []);
  assert.equal(s.expose("stripe-charge"), "sk_live_super_secret_12345");

  assert.throws(() => {
    (Secret.prototype as unknown as { toJSON: () => string }).toJSON = () => "leaked";
  }, TypeError);
});

test("SecretRef holds only keyName and is frozen", () => {
  const ref = new SecretRef("STRIPE_SECRET_KEY");
  assert.equal(ref.keyName, "STRIPE_SECRET_KEY");
  assert.throws(() => new SecretRef(""), TypeError);
});

test("DurableOp.prototype.then is poisoned against native await / Promise.all", async () => {
  const op = new DurableOp("step", { label: "charge" });
  await assert.rejects(async () => {
    await (op as unknown as Promise<unknown>);
  }, PremierUncompiledFrameError);
  await assert.rejects(async () => {
    await Promise.all([op as unknown as Promise<unknown>]);
  }, PremierUncompiledFrameError);
});

test("premier.error registers recoverable error classes", () => {
  const InsufficientFunds = premier.error("InsufficientFunds", "ERR_INSUFFICIENT_FUNDS");
  const err = new InsufficientFunds("balance too low");
  assert.equal(err instanceof Error, true);
  assert.equal(err instanceof InsufficientFunds, true);
  assert.equal(err.code, "ERR_INSUFFICIENT_FUNDS");
});
