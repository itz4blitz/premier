// SPDX-License-Identifier: MIT OR Apache-2.0
// The error scrubber takes whatever a step or compensation threw. It must record it and never throw itself.

import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "../runtime/helpers.ts";

const SECRET = "sk_live_scrub_fuzz_0123456789";

const throwing = (): never => {
  throw new TypeError("getter exploded");
};
const cyclic = (): Error => {
  const a = new Error("outer") as Error & { cause?: unknown };
  const b = new Error(`inner ${SECRET}`) as Error & { cause?: unknown };
  a.cause = b;
  b.cause = a;
  return a;
};

/** Odd things a step can throw; each is built fresh, after the secret was exposed. */
const SHAPES: Record<string, () => unknown> = {
  "numeric code": () => Object.assign(new Error("HTTP 404 from upstream"), { code: 404 }),
  "DOMException from a timed-out fetch": () => new DOMException(`timed out calling ${SECRET}`, "TimeoutError"),
  "AbortError": () => new DOMException("aborted", "AbortError"),
  "null prototype": () => Object.assign(Object.create(null), { marker: 1 }),
  "null prototype with fields": () => Object.assign(Object.create(null), { name: 7, message: { text: SECRET }, code: [SECRET] }),
  "getters that throw": () =>
    Object.defineProperties({}, {
      name: { get: throwing },
      message: { get: throwing },
      code: { get: throwing },
      cause: { get: throwing },
    }),
  "toString that throws": () => ({ toString: throwing, [Symbol.toPrimitive]: throwing }),
  "proxy whose every trap throws": () => new Proxy({}, { get: throwing, has: throwing, ownKeys: throwing, getOwnPropertyDescriptor: throwing, getPrototypeOf: throwing }),
  "cyclic cause": cyclic,
  "cause with throwing getters": () => new Error("x", { cause: Object.defineProperty({}, "message", { get: throwing }) }),
  "message is an object": () => Object.assign(new Error(), { message: { secret: SECRET } }),
  "code is an object": () => Object.assign(new Error("m"), { code: { toString: throwing } }),
  "bigint code": () => Object.assign(new Error("m"), { code: 14n }),
  "symbol": () => Symbol(SECRET),
  "undefined": () => undefined,
  "null": () => null,
  "number": () => 503,
  "bigint": () => 2n ** 80n,
  "function": () => () => SECRET,
  "string holding the secret": () => `Bearer ${SECRET}`,
  "AggregateError of odd values": () => new AggregateError([Object.create(null), Symbol("s"), cyclic()], `many ${SECRET}`),
};

test("security R1: whatever a step that used a secret throws, it runs maxAttempts times, is recorded FAILED, and the workflow's catch runs", async () => {
  let runs = 0;
  let shape = "";
  const mod = await load(
    `export const Call = premier.durable({ name: "scrub-fuzz" }, async (ctx) => {
      const key = ctx.secret("API_KEY");
      try {
        await ctx.step("call", { retry: { maxAttempts: 2 }, run: ({ secret }) => { secret(key).expose("call"); hit(); throw make(); } });
      } catch (e) {
        return { caught: true };
      }
      return { caught: false };
    });`,
    { hit: () => void runs++, make: () => SHAPES[shape]() },
  );
  for (shape of Object.keys(SHAPES)) {
    runs = 0;
    const rt = await createTestRuntime({ secrets: { API_KEY: SECRET } });
    const h = await rt.start(mod.Call, {});
    assert.deepEqual([h.status()?.status, h.status()?.result], ["COMPLETED", { caught: true }], shape);
    assert.equal(runs, 2, `${shape}: the body runs maxAttempts times, no more`);
    const row = rt.storage.get(`SELECT status, attempts, error_cde FROM _premier_steps`)!;
    assert.deepEqual([row.status, row.attempts], ["FAILED", 2], shape);
    assert.ok(!Buffer.from(row.error_cde as Uint8Array).toString("latin1").includes(SECRET), `${shape}: the secret is not in the stored error`);
    rt.close();
  }
});

test("security R1: a compensation that used a secret and throws an odd value is recorded FAILED once and the rollback ends", async () => {
  let runs = 0;
  let shape = "";
  const mod = await load(
    `export const Pay = premier.durable({ name: "scrub-fuzz-comp" }, async (ctx) => {
      const key = ctx.secret("API_KEY");
      await ctx.step("charge", { run: () => 1, compensate: (r, c) => { c.secret(key).expose("refund"); hit(); throw make(); } });
      throw new Error("no stock");
    });`,
    { hit: () => void runs++, make: () => SHAPES[shape]() },
  );
  for (shape of Object.keys(SHAPES)) {
    runs = 0;
    const rt = await createTestRuntime({ secrets: { API_KEY: SECRET } });
    const h = await rt.start(mod.Pay, {});
    assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E_COMPENSATION_FAILED"], shape);
    assert.equal(runs, 1, shape);
    assert.equal(rt.storage.get(`SELECT status FROM _premier_compensations`)?.status, "FAILED", shape);
    assert.ok(!JSON.stringify(h.status()?.error).includes(SECRET), `${shape}: the secret is not in the execution's error`);
    rt.close();
  }
});

test("security R1: a numeric code reaches the workflow's catch as text, as it does without a secret", async () => {
  const mod = await load(
    `export const Call = premier.durable({ name: "scrub-code" }, async (ctx) => {
      const key = ctx.secret("API_KEY");
      try {
        await ctx.step("call", ({ secret }) => { secret(key).expose("call"); throw Object.assign(new Error("HTTP 404"), { code: 404 }); });
      } catch (e) {
        return { code: e.code, message: e.message };
      }
    });`,
  );
  const rt = await createTestRuntime({ secrets: { API_KEY: SECRET } });
  const h = await rt.start(mod.Call, {});
  assert.deepEqual(h.status()?.result, { code: "404", message: "HTTP 404" });
  rt.close();
});

test("docs-truth R6: a secret of 8 characters or more is scrubbed from Base64 wherever it sits in a longer string", async () => {
  let message = "";
  const mod = await load(
    `export const Call = premier.durable({ name: "scrub-b64" }, async (ctx) => {
      const key = ctx.secret("API_KEY");
      await ctx.step("call", ({ secret }) => { secret(key).expose("call"); throw new Error(make()); });
    });`,
    { make: () => message },
  );
  for (const secret of ["abcd1234", "abcdefg1234", "abcdefgh1234", "p4ssw0rd-16chars"]) {
    for (const user of ["user", "use", "us", ""]) {
      message = `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")} and tail ${Buffer.from(`${user}:${secret}:more`).toString("base64")}`;
      const rt = await createTestRuntime({ secrets: { API_KEY: secret } });
      const h = await rt.start(mod.Call, {});
      const stored = String(h.status()?.error?.message);
      assert.match(stored, /\[REDACTED:Secret\]/, `${secret} after "${user}:"`);
      // What is left around the redaction decodes to nothing of the secret beyond one partial character at each edge.
      for (const part of stored.split(/[^A-Za-z0-9+/=]+/)) {
        const decoded = Buffer.from(part, "base64").toString("latin1");
        for (let i = 0; i + 3 <= secret.length; i++) assert.ok(!decoded.includes(secret.slice(i, i + 3)), `${secret} after "${user}:": "${part}" still decodes to part of the secret`);
      }
      rt.close();
    }
  }
});
