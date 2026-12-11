// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import util from "node:util";
import {
  DurableOp,
  PREMIER_CDE_TAG,
  PREMIER_TRACK_OP,
  PREMIER_WIRE,
  PremierUncompiledFrameError,
  Secret,
  SealedRef,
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

test("SecretRef and SealedRef carry the codec brand as a symbol-keyed method that JSON cannot reproduce", () => {
  const ref = new SecretRef("STRIPE_SECRET_KEY");
  const sealed = new SealedRef("body.sig");
  assert.deepEqual(ref[PREMIER_CDE_TAG](), [40965, { keyName: "STRIPE_SECRET_KEY" }]);
  assert.deepEqual(sealed[PREMIER_CDE_TAG](), [40964, { token: "body.sig" }]);
  assert.equal(PREMIER_CDE_TAG, Symbol.for("premier.cde.tag"));
  assert.throws(() => new SealedRef(""), TypeError);
  assert.throws(() => { (sealed as { token: string }).token = "other"; }, TypeError);

  // What survives JSON has the same fields but no brand, and the brand does not depend on the class name.
  for (const v of [ref, sealed]) {
    const copy = JSON.parse(JSON.stringify(v));
    assert.equal(copy[PREMIER_CDE_TAG], undefined);
    assert.deepEqual(copy, { ...v });
    assert.equal(Object.keys(v).includes("constructor"), false);
  }
  assert.throws(() => {
    (SecretRef.prototype as unknown as Record<symbol, unknown>)[PREMIER_CDE_TAG] = () => [40965, { keyName: "OTHER" }];
  }, TypeError);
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

test("PREMIER_TRACK_OP is the registry symbol a runtime ctx exposes for helpers such as durableGenerate", () => {
  assert.equal(PREMIER_TRACK_OP, Symbol.for("premier.track.op"));
});

test("premier.error warns on colliding error codes with different names and keeps the first registration", () => {
  const First = premier.error("FirstCollision", "ERR_COLLIDE_TEST");
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    // Re-registering with the same name is silent.
    assert.equal(premier.error("FirstCollision", "ERR_COLLIDE_TEST"), First);
    assert.equal(warnings.length, 0);
    // Registering a different name under the same code warns and preserves First.
    assert.equal(premier.error("SecondCollision", "ERR_COLLIDE_TEST"), First);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ERR_COLLIDE_TEST/);
  } finally {
    console.warn = origWarn;
  }
});
