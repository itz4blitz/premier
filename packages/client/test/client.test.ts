// SPDX-License-Identifier: MIT OR Apache-2.0
// What a caller of @premierdev/client sees when a request goes wrong, against a fetch the test controls.

import test from "node:test";
import assert from "node:assert/strict";
import { PremierRpcError, createPremierClient, type StandardSchemaV1 } from "../src/index.ts";

type Sent = Array<{ id: number; method: string; args: unknown }>;

/** A client whose fetch records each request body and answers with `respond`. */
function clientWith(respond: (sent: Sent) => Response | Promise<Response>) {
  const requests: Sent[] = [];
  const client = createPremierClient({
    baseUrl: "https://app.example/",
    fetch: async (_url, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      requests.push(sent);
      return respond(sent);
    },
  });
  return { client, requests };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rpcError = (code: string, status?: number) => (e: unknown) =>
  e instanceof PremierRpcError && e.code === code && (status === undefined || e.status === status);

test("an HTTP error that is not JSON fails every call in the batch with the status", async () => {
  const { client, requests } = clientWith(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.two")]);
  assert.equal(requests.length, 1);
  for (const s of settled) {
    assert.equal(s.status, "rejected");
    assert.ok(rpcError("PREMIER_E_HTTP", 502)((s as PromiseRejectedResult).reason));
    assert.match(((s as PromiseRejectedResult).reason as Error).message, /HTTP 502/);
  }
});

test("a 200 whose body is not a result array is an error, not a silent undefined", async () => {
  const { client } = clientWith(() => json({ hello: "world" }));
  await assert.rejects(() => client.call("a.one"), rpcError("PREMIER_E_HTTP", 200));
});

test("when fetch itself fails, every call in the batch rejects with that failure", async () => {
  const down = new TypeError("fetch failed");
  const { client } = clientWith(() => Promise.reject(down));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.two")]);
  assert.deepEqual(settled.map((s) => (s as PromiseRejectedResult).reason), [down, down]);
});

test("a call the server sent no result for rejects on its own", async () => {
  const { client } = clientWith((sent) => json(sent.filter((c) => c.method !== "a.lost").map((c) => ({ id: c.id, ok: true, result: c.method }))));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.lost"), client.call("a.three")]);
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.ok(rpcError("PREMIER_E_RPC")((settled[1] as PromiseRejectedResult).reason));
  assert.equal((settled[2] as PromiseFulfilledResult<unknown>).value, "a.three");
});

test("input that fails its schema is never sent; output that fails its schema is rejected", async () => {
  const positive: StandardSchemaV1<number> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v) => (typeof v === "number" && v > 0 ? { value: v } : { issues: [{ message: "must be a positive number" }] }),
    },
  };
  const { client, requests } = clientWith((sent) => json(sent.map((c) => ({ id: c.id, ok: true, result: -1 }))));

  await assert.rejects(
    () => client.call("a.charge", [-5], { inputSchema: positive }),
    (e: unknown) => rpcError("PREMIER_E_VALIDATION", 400)(e) && (e as PremierRpcError).issues?.length === 1,
  );
  assert.equal(requests.length, 0, "nothing was sent");

  // The server's answer failing its schema is the server's fault, not the caller's.
  await assert.rejects(() => client.call("a.charge", [5], { outputSchema: positive }), rpcError("PREMIER_E_SCHEMA_OUTPUT", 502));
  assert.equal(requests.length, 1);
});

test("more than one argument is refused before anything is sent", async () => {
  const { client, requests } = clientWith(() => json([]));
  await assert.rejects(() => client.call("a.one", [1, 2] as never), rpcError("PREMIER_E_RPC_ARGS", 400));
  assert.equal(requests.length, 0);
});

const echo = (sent: Sent) => json(sent.map((c) => ({ id: c.id, ok: true, result: c.method })));

test("rejected input fails its pipeline locally while independent siblings still run", async () => {
  const { client, requests } = clientWith(echo);
  const invalid: StandardSchemaV1 = { "~standard": { version: 1, vendor: "test", validate: async () => ({ issues: ["invalid"] }) } };
  const first = client.pipe("first", [1], { inputSchema: invalid });
  const second = client.pipe("second", [first.ref()]);
  const third = client.call("third", [second.ref()]);
  const sibling = client.call("sibling");
  await Promise.all([
    assert.rejects(first, rpcError("PREMIER_E_VALIDATION")),
    assert.rejects(second, rpcError("PREMIER_E_PIPELINE_UPSTREAM")),
    assert.rejects(third, rpcError("PREMIER_E_PIPELINE_UPSTREAM")),
    sibling,
  ]);
  assert.equal(await sibling, "sibling");
  assert.deepEqual(requests.map((batch) => batch.map((item) => item.method)), [["sibling"]]);
  await assert.rejects(client.call("later", [first.ref()]), rpcError("PREMIER_E_PIPELINE_REF"));
});

test("a validator can call the same client without joining the batch it is validating", { timeout: 2000 }, async () => {
  const { client, requests } = clientWith(echo);
  const inputSchema: StandardSchemaV1 = {
    "~standard": { version: 1, vendor: "test", validate: async () => ({ value: await client.call("lookup") }) },
  };
  assert.equal(await client.call("submit", [], { inputSchema }), "submit");
  assert.deepEqual(requests.map((batch) => batch.map((item) => item.method)), [["lookup"], ["submit"]]);
  assert.equal(requests[1][0].args, "lookup");
});

test("a validator can await an earlier call from the same tick without stalling independent calls", async () => {
  const { client, requests } = clientWith(echo);
  const earlier = client.call("lookup");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2000);
  const inputSchema: StandardSchemaV1 = {
    "~standard": { version: 1, vendor: "test", validate: async () => ({ value: await earlier }) },
  };
  try {
    const submit = client.call("submit", [], { inputSchema, signal: ac.signal });
    assert.deepEqual(await Promise.all([earlier, submit, client.call("other")]), ["lookup", "submit", "other"]);
    assert.equal(requests.flat().find(item => item.method === "submit")?.args, "lookup");
  } finally {
    clearTimeout(timer);
  }
});

test("a validator timeout drops its descendants, freeing unrelated siblings", async () => {
  const requests: Sent[] = [];
  const client = createPremierClient({
    timeoutMs: 50,
    fetch: async (_, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      requests.push(sent);
      return echo(sent);
    },
  });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2000);
  const inputSchema: StandardSchemaV1 = {
    "~standard": { version: 1, vendor: "test", validate: () => new Promise(() => {}) },
  };
  try {
    const parent = client.pipe("parent", [], { inputSchema, signal: ac.signal });
    const child = client.call("child", [parent.ref()]);
    await Promise.all([
      assert.rejects(parent, rpcError("PREMIER_E_TIMEOUT", 408)),
      assert.rejects(child, rpcError("PREMIER_E_PIPELINE_UPSTREAM")),
      client.call("sibling"),
    ]);
    assert.deepEqual(requests.flat().map(item => item.method), ["sibling"]);
  } finally {
    clearTimeout(timer);
  }
});

test("a stalled signer times out and retries only a complete keyed chain", async () => {
  let attempts = 0;
  const requests: Sent[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const client = createPremierClient({
    timeoutMs: 50, retry: { baseDelayMs: 0, maxAttempts: 2 },
    headers: () => ++attempts === 1 ? new Promise(() => {}) : {},
    fetch: async (_, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      requests.push(sent);
      return echo(sent);
    },
  });
  try {
    const signal = controller.signal;
    const unsafe = client.pipe("unsafe", [], { signal });
    const dependent = client.call("child", [unsafe.ref()], { idempotencyKey: "child", signal });
    const safe = client.pipe("safe", [], { idempotencyKey: "safe", signal });
    const kept = client.call("kept", [safe.ref()], { idempotencyKey: "kept", signal });
    await Promise.all([
      assert.rejects(unsafe, rpcError("PREMIER_E_TIMEOUT", 408)),
      assert.rejects(dependent, rpcError("PREMIER_E_TIMEOUT", 408)),
      safe, kept,
    ]);
    assert.equal(attempts, 2);
    assert.deepEqual(requests.map(batch => batch.map(item => item.id)), [[2, 3]]);
  } finally {
    clearTimeout(timer);
  }
});

test("aborting a running validator releases its batch even if validation never returns", { timeout: 2000 }, async () => {
  const { client, requests } = clientWith(echo);
  const ac = new AbortController();
  const inputSchema: StandardSchemaV1 = {
    "~standard": { version: 1, vendor: "test", validate: () => { queueMicrotask(() => ac.abort()); return new Promise(() => {}); } },
  };
  const parent = client.pipe("parent", [], { inputSchema, signal: ac.signal });
  const child = client.call("child", [parent.ref()]);
  const sibling = client.call("sibling");
  await Promise.all([
    assert.rejects(parent, rpcError("PREMIER_E_ABORTED")),
    assert.rejects(child, rpcError("PREMIER_E_PIPELINE_UPSTREAM")),
    sibling,
  ]);
  assert.equal(await sibling, "sibling");
  assert.deepEqual(requests.map((batch) => batch.map((item) => item.method)), [["sibling"]]);
});

test("an aborted parent during backoff prevents any retry of its descendants", { timeout: 2000 }, async () => {
  let sends = 0;
  const client = createPremierClient({
    retry: { baseDelayMs: 10_000, maxDelayMs: 10_000 },
    fetch: async () => (sends++, new Response("busy", { status: 503 })),
  });
  const ac = new AbortController();
  const parent = client.pipe("parent", [], { idempotencyKey: "p", signal: ac.signal });
  const child = client.call("child", [parent.ref()], { idempotencyKey: "c" });
  const dropped = client.call("unkeyed");
  await Promise.all([
    assert.rejects(parent, rpcError("PREMIER_E_ABORTED")),
    assert.rejects(child, rpcError("PREMIER_E_HTTP", 503)),
    assert.rejects(dropped, rpcError("PREMIER_E_HTTP", 503)).then(() => ac.abort()),
  ]);
  assert.equal(sends, 1);
});

test("retryNonIdempotent allows a standalone retry without repeating an unkeyed parent", async () => {
  const batches: Sent[] = [];
  const client = createPremierClient({
    retry: { baseDelayMs: 0, retryNonIdempotent: true },
    fetch: async (_url, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      batches.push(sent);
      return batches.length === 1 ? new Response("busy", { status: 503 }) : echo(sent);
    },
  });
  const parent = client.pipe("parent");
  const child = client.call("child", [parent.ref()], { idempotencyKey: "c" });
  const sibling = client.call("sibling");
  await Promise.all([
    assert.rejects(parent, rpcError("PREMIER_E_HTTP", 503)),
    assert.rejects(child, rpcError("PREMIER_E_HTTP", 503)),
    sibling,
  ]);
  assert.deepEqual(batches.map((batch) => batch.map((item) => item.method)), [["parent", "child", "sibling"], ["sibling"]]);
});

test("a call made while a request is in flight does not wait for it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { client, requests } = clientWith(async (sent) => {
    if (sent[0].method === "slow") await gate;
    return echo(sent);
  });
  const slow = client.call("slow");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await client.call("fast"), "fast");
  release();
  assert.equal(await slow, "slow");
  assert.equal(requests.length, 2);
});

test("abort rejects at once, also while the input is still being validated, and nothing is sent", async () => {
  const never: StandardSchemaV1 = { "~standard": { version: 1, vendor: "test", validate: () => new Promise(() => {}) } };
  const { client, requests } = clientWith(echo);
  const ac = new AbortController();
  const pending = client.call("a.one", [1], { inputSchema: never, signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, rpcError("PREMIER_E_ABORTED"));
  assert.equal(requests.length, 0);
});

test("one call larger than maxBodyBytes is refused locally", async () => {
  const { client, requests } = clientWith(echo);
  await assert.rejects(client.call("a.big", ["x".repeat(1024 * 1024)]), rpcError("PREMIER_E_RPC_BODY_TOO_LARGE", 413));
  assert.equal(requests.length, 0);
});

test("retry sends keyed calls again with fresh headers, and leaves unkeyed ones failed", async () => {
  const bodies: Sent[] = [];
  const nonces: string[] = [];
  let n = 0;
  const client = createPremierClient({
    headers: () => ({ "x-premier-nonce": String(++n) }),
    retry: { baseDelayMs: 1 },
    fetch: async (_url, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      bodies.push(sent);
      nonces.push((init!.headers as Record<string, string>)["x-premier-nonce"]);
      if (bodies.length === 1) throw new TypeError("fetch failed");
      if (bodies.length === 2) return new Response("busy", { status: 503 });
      return echo(sent);
    },
  });
  const [keyed, unkeyed] = await Promise.allSettled([client.call("a.keyed", [], { idempotencyKey: "k" }), client.call("a.unkeyed")]);
  assert.equal(keyed.status === "fulfilled" && keyed.value, "a.keyed");
  assert.equal(unkeyed.status, "rejected");
  assert.deepEqual(bodies.map((b) => b.length), [2, 1, 1]);
  assert.deepEqual(nonces, ["1", "2", "3"]);
});

test("retry stops at maxAttempts, and does not repeat a refusal that cannot change", async () => {
  let status = 502;
  let sends = 0;
  const client = createPremierClient({
    retry: { maxAttempts: 2, baseDelayMs: 1, retryNonIdempotent: true },
    fetch: async () => (sends++, new Response("no", { status })),
  });
  await assert.rejects(client.call("a.one"), rpcError("PREMIER_E_HTTP", 502));
  assert.equal(sends, 2);
  status = 401;
  await assert.rejects(client.call("a.one"), rpcError("PREMIER_E_HTTP", 401));
  assert.equal(sends, 3);
});

test("timeoutMs ends an attempt that gets no answer", async () => {
  const client = createPremierClient({
    timeoutMs: 20,
    fetch: (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
  });
  // AbortSignal.timeout does not keep Node alive on its own.
  const alive = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(client.call("a.one"), rpcError("PREMIER_E_TIMEOUT", 408));
  } finally {
    clearTimeout(alive);
  }
});

test("without AbortSignal.any, timeoutMs and a caller's abort still end the call", async () => {
  const any = AbortSignal.any;
  (AbortSignal as { any?: unknown }).any = undefined;
  const alive = setTimeout(() => {}, 2000);
  try {
    const hang: typeof fetch = (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    await assert.rejects(createPremierClient({ timeoutMs: 20, fetch: hang }).call("a.one"), rpcError("PREMIER_E_TIMEOUT", 408));
    const caller = new AbortController();
    const call = createPremierClient({ timeoutMs: 1000, fetch: hang }).call("a.one", undefined, { signal: caller.signal });
    setTimeout(() => caller.abort(), 5);
    await assert.rejects(call, { name: "PremierRpcError", message: "RPC call aborted" });
  } finally {
    AbortSignal.any = any;
    clearTimeout(alive);
  }
});

test("a validator that returns no result object is a failure, not a pass", async () => {
  const broken = { "~standard": { version: 1, vendor: "test", validate: () => undefined } } as unknown as StandardSchemaV1;
  const { client, requests } = clientWith(echo);
  await assert.rejects(client.call("a.one", [1], { inputSchema: broken }), rpcError("PREMIER_E_VALIDATION", 400));
  await assert.rejects(client.call("a.one", [], { outputSchema: broken }), rpcError("PREMIER_E_SCHEMA_OUTPUT", 502));
  assert.equal(requests.length, 1);
});

test("a per-call error code carries the HTTP status it stands for", async () => {
  const codes = ["PREMIER_E_FORBIDDEN", "PREMIER_E_RPC_AUTH_REQUIRED", "PREMIER_E_RPC_ARGS", "PREMIER_E_NOT_FOUND", "PREMIER_E_EXECUTION_NOT_FOUND", "APP_E_OTHER"];
  const { client } = clientWith((sent) => json(sent.map((c, i) => ({ id: c.id, ok: false, error: { code: codes[i], message: "no" } }))));
  const settled = await Promise.allSettled(codes.map(() => client.call("a.one")));
  assert.deepEqual(settled.map((s) => ((s as PromiseRejectedResult).reason as PremierRpcError).status), [403, 401, 400, 404, 404, 500]);
});

test("a baseUrl with a query string keeps it after the RPC path", async () => {
  const urls: string[] = [];
  const paths: string[] = [];
  const client = createPremierClient({
    baseUrl: "https://app.example/api/?tenant=a",
    headers: (req) => (paths.push(req.pathname), {}),
    fetch: async (url, init) => (urls.push(String(url)), echo(JSON.parse(String(init?.body)) as Sent)),
  });
  await client.call("a.one");
  assert.deepEqual([urls, paths], [["https://app.example/api/_premier/rpc?tenant=a"], ["/api/_premier/rpc"]]);
});

test("a 200 whose body broke off is retried for a keyed call", async () => {
  let sends = 0;
  const client = createPremierClient({
    retry: { baseDelayMs: 1 },
    fetch: async (_url, init) => (++sends === 1 ? new Response('[{"id":0,"ok":tr', { status: 200 }) : echo(JSON.parse(String(init?.body)) as Sent)),
  });
  assert.equal(await client.call("a.keyed", [], { idempotencyKey: "k" }), "a.keyed");
  assert.equal(sends, 2);
});

test("Retry-After on a 429 sets the pause, and one longer than maxDelayMs is not waited out", async () => {
  const at: number[] = [];
  let retryAfter = "1";
  const client = createPremierClient({
    retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2000 },
    fetch: async (_url, init) =>
      at.push(Date.now()) % 2 === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": retryAfter } }) : echo(JSON.parse(String(init?.body)) as Sent),
  });
  assert.equal(await client.call("a.keyed", [], { idempotencyKey: "k1" }), "a.keyed");
  assert.ok(at[1] - at[0] >= 990, `waited ${at[1] - at[0]} ms of the 1 s asked for`);
  retryAfter = "3600";
  await assert.rejects(client.call("a.keyed", [], { idempotencyKey: "k2" }), rpcError("PREMIER_E_HTTP", 429));
  assert.equal(at.length, 3, "no second attempt an hour out");
});

test("aborting during the retry pause ends the pause, and nothing is sent again", async () => {
  let sends = 0;
  const client = createPremierClient({ retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 }, fetch: async () => (sends++, new Response("busy", { status: 503 })) });
  const ac = new AbortController();
  const call = client.call("a.keyed", [], { idempotencyKey: "k", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 10));
  const started = Date.now();
  ac.abort();
  await assert.rejects(call, rpcError("PREMIER_E_ABORTED"));
  // The test would hang for a minute (the pause's timer keeps Node alive) if the pause were not cut short.
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(Date.now() - started < 1000);
  assert.equal(sends, 1);
});
