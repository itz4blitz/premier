// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { premier, SecretRef } from "@premierdev/core";
import { createMockCloudflareDoState } from "../../testing/src/index.ts";
import { OutboxInboxEngine } from "../src/flow-control.ts";
import { PremierCellRuntime } from "../src/index.ts";
import { ensureRuntimeSchema } from "../src/schema.ts";
import { webhook, WebhookService, type WebhookServiceOptions, type VerifiedWebhook } from "../src/webhooks.ts";

test("generic alarm, pump and redrive leave managed webhooks to the guarded worker", async (t) => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  ensureRuntimeSchema(storage);
  const outbox = new OutboxInboxEngine({ storage, clock: { now: () => 1000 }, syncAlarm() {} });
  storage.run(`INSERT INTO _premier_outbox
    (idempotency_key,execution_id,target_kind,target_ref,payload_cde,available_at_ms)
    VALUES ('managed','exec','webhook','premier:webhook:v1:shop:ep',X'00',0)`);
  outbox.enqueue("exec", { idempotencyKey: "user", targetKind: "webhook", targetRef: "custom", payload: 1 });
  assert.equal(outbox.nextDueMs(), 1000);
  assert.deepEqual(await outbox.pumpOutbox(() => {}), { delivered: 1, retried: 0, deadLettered: 0 });
  assert.equal(outbox.nextDueMs(), null);
  storage.run("UPDATE _premier_outbox SET status='DLQ'");
  assert.equal(outbox.redriveDlq(), 0);
  assert.equal(outbox.redriveDlq("managed"), 0);
  assert.throws(() => outbox.enqueue("exec", { idempotencyKey: "fake", targetKind: "webhook",
    targetRef: "premier:webhook:v1:shop:ep", payload: 1 }), /reserved/i);
});

const now = 1_800_000_000_000;
const seconds = now / 1000;
const key = "whsec_" + Buffer.from("1234567890abcdef1234567890abcdef").toString("base64");
const old = "totally different key material xyz";
const ref = new SecretRef("CURRENT");
const previous = new SecretRef("OLD");
const resolveSecret = (k: SecretRef) => k.keyName === "CURRENT" ? key : old;
const raw = JSON.stringify({ id: "evt_41", webhookTimestamp: now });
const schema = premier.schema<{ id: string }>({ k: "object", p: [{ n: "id", s: { k: "string" } }] });
const definition = webhook.outbound({ events: { "payment.paid": schema } });
const hmac = (text: string) => createHmac("sha256", key).update(text).digest("hex");
const standard = (text: string, secret = key) =>
  "v1," + createHmac("sha256", secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : secret)
    .update(text).digest("base64");
function standardHeaders(body: string, ts = seconds, secret = key) {
  return { "webhook-id": "msg_1", "webhook-timestamp": String(ts),
    "webhook-signature": standard("msg_1." + ts + "." + body, secret) };
}
const req = (headers: HeadersInit, body = raw) => new Request("https://app.example/in", { method: "POST", headers, body });
const common = { path: "/in", schema, tenantKey: () => "shop", jurisdiction: "eu" as const, secrets: [ref] };
const edge = { resolveSecret, clock: { now: () => now } };

for (const provider of ["standard", "stripe", "github", "slack", "linear"] as const) {
  test(provider + " verifies the raw bytes before routing and rejects truncated tags", async () => {
    const headers: Record<string, string> = {
      standard: standardHeaders(raw),
      stripe: { "stripe-signature": "t=" + seconds + ",v1=" + hmac(seconds + "." + raw) },
      slack: { "x-slack-signature": "v0=" + hmac("v0:" + seconds + ":" + raw), "x-slack-request-timestamp": String(seconds) },
      github: { "x-hub-signature-256": "sha256=" + hmac(raw), "x-github-delivery": "gh_1" },
      linear: { "linear-signature": hmac(raw), "linear-delivery": "ln_1" },
    }[provider];
    const route = webhook.inbound({ ...common, provider });
    const calls: VerifiedWebhook<{ id: string }>[] = [];
    const bindings = { ...edge, dispatch: (v: VerifiedWebhook<{ id: string }>) => { calls.push(v); } };
    assert.equal((await route.fetch(req(headers, raw + " "), bindings)).status, 401);
    const name = Object.keys(headers).find(n => n.includes("signature"))!;
    assert.equal((await route.fetch(req({ ...headers, [name]: headers[name].slice(0, -5) }), bindings)).status, 401);
    assert.equal(calls.length, 0);
    assert.equal((await route.fetch(req(headers), bindings)).status, 200);
    assert.equal(calls[0].tenantId, "shop");
    assert.equal(calls[0].jurisdiction, "eu");
    assert.equal(calls[0].payload.id, "evt_41");
    if (provider === "stripe") assert.equal(calls[0].deliveryId, "evt_41");
    if (provider === "standard") assert.equal(calls[0].deliveryId, "msg_1");
  });
}

test("edge rejects skew, expired keys, invalid JSON/schema, rate and streamed size before dispatch", async () => {
  const route = webhook.inbound({ ...common, provider: "standard", secrets: [ref, previous], previousExpiresAtMs: now + 1 });
  let calls = 0;
  const bindings = { ...edge, dispatch: () => { calls++; } };
  for (const ts of [seconds + 301, seconds - 301])
    assert.equal((await route.fetch(req(standardHeaders(raw, ts)), bindings)).status, 401);
  for (const body of ["{}", "bad"])
    assert.equal((await route.fetch(req(standardHeaders(body), body), bindings)).status, 400);
  const limited = webhook.inbound({ ...common, provider: "standard", maxBodyBytes: 10,
    rateLimit: { key: "ip", limit: 1, window: "1m" } });
  let reads = 0;
  const small = { ...bindings, resolveSecret: () => { reads++; return key; } };
  assert.equal((await limited.fetch(req({}), small)).status, 413);
  assert.equal((await limited.fetch(req({}), small)).status, 429);
  assert.equal(reads, 0);
  assert.equal(calls, 0);
  assert.equal((await route.fetch(req(standardHeaders(raw, seconds, old)), bindings)).status, 200);
  assert.equal((await route.fetch(req(standardHeaders(raw, seconds, old)), { ...bindings, clock: { now: () => now + 1 } })).status, 401);
  assert.equal(calls, 1);
  assert.throws(() => webhook.inbound({ ...common, provider: "standard", maxAgeSeconds: 301 }));
  assert.throws(() => webhook.inbound({ ...common, provider: "standard", secrets: [key as unknown as SecretRef] }));
});

test("ML-DSA-65 verifies the signed timestamp and body using the configured public key", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ML-DSA-65" }, false, ["sign", "verify"]) as CryptoKeyPair;
  const msg = new TextEncoder().encode("premier-webhook-pq-v1:key:" + seconds + ":" + raw);
  const sig = await crypto.subtle.sign("ML-DSA-65", keys.privateKey, msg);
  const headers = { "x-premier-kid": "key", "x-premier-timestamp": String(seconds),
    "x-premier-signature-pq": Buffer.from(sig).toString("base64url") };
  const route = webhook.inbound({ ...common, provider: "premier-pq", publicKeys: { key: keys.publicKey } });
  let calls = 0;
  const bindings = { ...edge, dispatch: () => { calls++; } };
  assert.equal((await route.fetch(req(headers, raw + " "), bindings)).status, 401);
  assert.equal((await route.fetch(req(headers), bindings)).status, 200);
  assert.equal(calls, 1);
});

function cell(t: test.TestContext, options: Partial<WebhookServiceOptions> = {}) {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  ensureRuntimeSchema(storage);
  let time = now;
  const sent: Request[] = [];
  const config: WebhookServiceOptions = {
    tenantId: "shop", jurisdiction: "eu", definition, storage, clock: { now: () => time }, resolveSecret,
    keys: { currentKid: () => 1, tenantKek: () => new Uint8Array(32).fill(41) },
    egress: { runtime: "self-hosted", proxy: { async fetch(r) { sent.push(r); return new Response(); } } },
    ...options,
  };
  return { storage, service: new WebhookService(config), sent, config, at: (n: number) => { time = n; } };
}
const endpoint = { endpointId: "invoice", url: "https://client.example/paid", events: ["payment.*"], secret: ref };

test("inbox dedup and synchronous handler effects commit together, including across eviction", async t => {
  const { service, config, storage } = cell(t);
  storage.exec("CREATE TABLE payments (id TEXT)");
  const route = webhook.inbound({ ...common, provider: "standard" });
  const receive = (svc: WebhookService, abort = false) => route.fetch(req(standardHeaders(raw)), {
    ...edge, dispatch: v => svc.receive(v, payload => {
      storage.run("INSERT INTO payments VALUES (?)", [payload.id]);
      if (abort) throw new Error("rollback");
    }),
  });
  assert.equal((await receive(service, true)).status, 500);
  assert.equal(storage.all("SELECT * FROM _premier_inbox").length, 0);
  assert.equal((await receive(service)).status, 200);
  assert.equal((await receive(new WebhookService(config))).status, 200);
  assert.equal((await receive(new WebhookService({ ...config, tenantId: "elsewhere" }))).status, 500);
  assert.equal(storage.all("SELECT * FROM payments").length, 1);
  assert.equal(storage.all("SELECT * FROM _premier_inbox").length, 1);
});

test("subscriptions enforce public HTTPS, quotas and validation before transactional fan-out", async t => {
  const { service, storage } = cell(t, { maxEndpoints: 2, maxQueuedPerEndpoint: 1 });
  for (const url of ["http://a.example", "https://10.0.0.1", "https://8.8.8.8", "https://0x7f000001",
    "https://[::ffff:127.0.0.1]", "https://localhost.", "https://dns.local", "https://a.internal",
    "https://user:pass@x.example", "https://x.example:8080", "https://2852039166"])
    await assert.rejects(service.subscribe({ ...endpoint, url }));
  await service.subscribe(endpoint);
  await service.subscribe({ ...endpoint, endpointId: "other", events: ["orders.*"] });
  await assert.rejects(service.subscribe({ ...endpoint, endpointId: "third" }), { code: "PREMIER_E_WEBHOOK_QUOTA" });
  await assert.rejects(service.emit("payment.paid", {}));
  assert.throws(() => storage.transactionSync(() => {
    service.emitInTx("payment.paid", { id: "aborted" });
    throw new Error("abort");
  }), /abort/);
  assert.equal(service.nextDueMs(), null);
  assert.equal((await service.emit("payment.paid", { id: "good" })).length, 1);
  await assert.rejects(service.emit("payment.paid", { id: "bomb" }), { code: "PREMIER_E_WEBHOOK_QUOTA" });
  assert.equal(storage.all("SELECT * FROM _premier_outbox").length, 1);
});

test("unsigned durable rows sign at send, rotate both slots, sweep previous and rekey", async t => {
  let kid = 1;
  const { service, sent, storage, at } = cell(t, {
    keys: { currentKid: () => kid, tenantKek: (version) => new Uint8Array(32).fill(version) },
  });
  await service.subscribe(endpoint);
  const [id] = await service.emit("payment.paid", { id: "42" });
  assert.match(id, /^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
  const stored = Buffer.from(storage.get("SELECT payload_cde FROM _premier_outbox")!.payload_cde as Uint8Array).toString();
  assert.ok(!stored.includes(key) && !stored.includes("webhook-signature"));
  await assert.rejects(service.rotateSecret("invoice", previous, 8 * 86400000));
  await service.rotateSecret("invoice", previous, 600000);
  kid = 2;
  await service.rekeyLocalAeadTables(2);
  const row = storage.get("SELECT * FROM _premier_webhooks")!;
  assert.equal(row.secret_kid, 2);
  assert.equal(row.prev_secret_kid, 2);
  assert.ok(!JSON.stringify(row).includes(key));
  at(now + 400000);
  await service.pump();
  const request = sent[0];
  assert.equal(request.redirect, "manual");
  assert.equal(request.headers.get("webhook-id"), id);
  assert.equal(request.headers.get("webhook-timestamp"), String(seconds + 400));
  const body = await request.text();
  assert.deepEqual(JSON.parse(body), { type: "payment.paid", data: { id: "42" } });
  const text = id + "." + (seconds + 400) + "." + body;
  assert.equal(request.headers.get("webhook-signature"), standard(text, old) + " " + standard(text));
  assert.equal(service.nextDueMs(), now + 600000);
  at(now + 600000);
  await service.pump();
  assert.equal(storage.get("SELECT prev_secret_ciphertext AS old FROM _premier_webhooks")!.old, null);
  assert.equal(service.nextDueMs(), null);
});

test("retry-after is bounded and retries sign fresh bytes across eviction, exhaustion goes to DLQ", async t => {
  const timestamps: string[] = [];
  const { service, config, at, storage } = cell(t, {
    egress: { runtime: "self-hosted", proxy: { async fetch(request) {
      timestamps.push(request.headers.get("webhook-timestamp")!);
      return new Response(null, { status: 429, headers: { "retry-after": "600" } });
    } } },
  });
  await service.subscribe(endpoint);
  const [id] = await service.emit("payment.paid", { id: "42" });
  await service.pump();
  assert.equal(service.nextDueMs(), now + 600_000);
  for (let i = 1; i < 8; i++) {
    at(service.nextDueMs()!);
    assert.equal(await new WebhookService(config).pump(), 1);
  }
  assert.equal(service.nextDueMs(), null);
  assert.equal(timestamps.length, 8);
  assert.equal(timestamps[1], String(seconds + 600));
  assert.equal(storage.get("SELECT status FROM _premier_outbox")!.status, "DLQ");
  assert.equal(service.replay(id), true);
  assert.equal(service.replay(id), false);
});

test("a crashed send retains its ID and a late 410 cannot overwrite a recovered lease", async t => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const { service, config, at, storage } = cell(t, {
    egress: { runtime: "self-hosted", proxy: { fetch() { started.resolve(); return pending.promise; } } },
  });
  await service.subscribe(endpoint);
  const [id] = await service.emit("payment.paid", { id: "42" });
  const sending = service.pump();
  await started.promise;
  const sent: string[] = [];
  const fresh = new WebhookService({ ...config, egress: { runtime: "self-hosted", proxy: {
    async fetch(request) { sent.push(request.headers.get("webhook-id")!); return new Response(); },
  } } });
  assert.equal(await fresh.pump(), 0);
  assert.equal(fresh.nextDueMs(), now + 15000);
  at(now + 15001);
  assert.equal(await fresh.pump(), 1);
  pending.resolve(new Response(null, { status: 410 }));
  await sending;
  assert.deepEqual(sent, [id]);
  assert.equal(fresh.list()[0].state, "active");
  assert.equal(storage.all("SELECT * FROM _premier_outbox").length, 0);
});

test("a broken endpoint delays its queue, other endpoints progress and only one probe runs", async t => {
  const disabled: string[] = [];
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let bad = 0;
  const { service, config, storage, at } = cell(t, {
    definition: webhook.outbound({ events: definition.events, circuitBreaker: { failureThreshold: 1, cooldownSeconds: 120 } }),
    onEvent(event) { disabled.push(event.type + "/" + event.endpointId); },
    egress: { runtime: "self-hosted", proxy: { async fetch(request) {
      if (request.url.includes("good.example")) return new Response();
      if (++bad === 1) return new Response(null, { status: 503 });
      started.resolve();
      return pending.promise;
    } } },
  });
  await service.subscribe(endpoint);
  await service.subscribe({ ...endpoint, endpointId: "working", url: "https://good.example/" });
  await service.emit("payment.paid", { id: "1" });
  await service.emit("payment.paid", { id: "2" });
  await service.pump();
  assert.equal(service.list()[0].state, "open");
  await service.pump();
  assert.deepEqual(storage.all("SELECT attempts FROM _premier_outbox ORDER BY attempts").map(r => r.attempts), [0, 1]);
  assert.equal(service.nextDueMs(), now + 120000);
  at(now + 120000);
  const half = service.pump();
  await started.promise;
  assert.equal(service.list()[0].state, "half_open");
  assert.equal(await new WebhookService(config).pump(), 0);
  assert.equal(bad, 2);
  pending.resolve(new Response(null, { status: 410 }));
  await half;
  assert.equal(service.list()[0].state, "disabled");
  assert.equal(service.list()[1].state, "active");
  assert.equal(service.nextDueMs(), null);
  assert.deepEqual(disabled, ["premier.webhook.endpoint_disabled/invoice"]);
});

test("redirects, oversized responses and stalled requests are contained without persisting peer errors", async t => {
  let cancelled = false;
  const { service, storage } = cell(t, {
    definition: webhook.outbound({ events: definition.events, timeoutMs: 50 }),
    egress: { runtime: "self-hosted", proxy: { async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/redirect": return Response.redirect("http://127.0.0.1/");
        case "/large": return new Response(new ReadableStream({
          start(c) { c.enqueue(new Uint8Array(65537)); }, cancel() { cancelled = true; },
        }));
        case "/secret": throw new Error(key);
        default: return new Promise<Response>(() => {});
      }
    } } },
  });
  for (const id of ["redirect", "large", "secret", "timeout"])
    await service.subscribe({ ...endpoint, endpointId: id, url: "https://a.example/" + id });
  await service.emit("payment.paid", { id: "1" });
  await service.pump();
  assert.equal(cancelled, true);
  const rows = storage.all("SELECT last_error, status FROM _premier_outbox ORDER BY target_ref");
  assert.equal(rows.length, 4);
  assert.equal(rows[1].last_error, "WEBHOOK_REDIRECT_BLOCKED");
  assert.equal(rows[1].status, "DLQ");
  assert.equal(rows[3].last_error, "WEBHOOK_TIMEOUT");
  assert.ok(!JSON.stringify(rows).includes(key));
});

test("runtime alarm recovers managed rows without dispatching to the application's outbox", async t => {
  const { storage, config, sent } = cell(t);
  let generic = 0;
  function boot() {
    const runtime = new PremierCellRuntime({ storage, clock: { now: () => now }, outboxDispatcher() { generic++; } });
    const hooks = new WebhookService({ ...config, syncAlarm: () => runtime.syncAlarm(),
      assertOperational: () => runtime.assertOperational(), dispatchEpoch: () => runtime.isOperational() ? runtime.bootEpoch : null });
    runtime.registerAlarmService(hooks);
    return { runtime, hooks };
  }
  const { hooks } = boot();
  await hooks.subscribe(endpoint);
  await hooks.emit("payment.paid", { id: "1" });
  assert.equal(storage.alarmAtMs, now);
  await boot().runtime.alarm();
  assert.equal(sent.length, 1);
  assert.equal(generic, 0);
  assert.equal(storage.alarmAtMs, null);
});

test("a restore fences late replies and quarantined rows cannot be sent or replayed", async t => {
  let epoch = 1;
  const { service, storage } = cell(t, {
    dispatchEpoch: () => epoch, egress: { runtime: "self-hosted", proxy: { async fetch() {
      epoch++;
      return new Response();
    } } },
  });
  await service.subscribe(endpoint);
  const [id] = await service.emit("payment.paid", { id: "1" });
  await assert.rejects(service.pump(), { code: "PREMIER_E_WEBHOOK_FENCED" });
  assert.equal(storage.get("SELECT status FROM _premier_outbox")!.status, "PENDING");
  storage.run("UPDATE _premier_outbox SET status='QUARANTINED_POST_RESTORE'");
  assert.equal(service.replay(id), false);
  assert.equal(service.nextDueMs(), null);
});

test("wrapped Edge secrets bind to tenant, endpoint and slot, and cannot authorize a different tenant", async t => {
  const { service, config } = cell(t);
  await service.subscribe(endpoint);
  const [secret] = service.wrappedSecrets(endpoint.endpointId);
  let calls = 0;
  const verify = (obj: typeof secret, tenantId = "shop") =>
    webhook.inbound({ ...common, provider: "standard", secrets: [obj], tenantKey: () => tenantId })
      .fetch(req(standardHeaders(raw)), { ...edge, tenantKeys: () => config.keys, dispatch: () => { calls++; } });
  assert.equal((await verify(secret, "other")).status, 401);
  assert.equal((await verify({ ...secret, tenantId: "other" }, "other")).status, 401);
  assert.equal((await verify({ ...secret, endpointId: "elsewhere" })).status, 401);
  assert.equal((await verify({ ...secret, slot: "prev", expiresAtMs: now + 1 })).status, 401);
  assert.equal((await verify(secret)).status, 200);
  assert.equal(calls, 1);
});

for (const provider of ["github", "linear"] as const) {
  test(provider + " treats unsigned delivery IDs as metadata across retries and distinct signed bodies", async t => {
    const { config, service } = cell(t);
    const missingDigest = { tenantId: "shop", jurisdiction: "eu" as const, provider, deliveryId: "delivery-1", payload: {} };
    assert.throws(() => service.receive(missingDigest, () => assert.fail("missing signed digest")),
      { code: "PREMIER_E_WEBHOOK_IDENTITY" });
    const route = webhook.inbound({ ...common, provider });
    const received: string[] = [];
    const second = JSON.stringify({ id: "evt_42", webhookTimestamp: now });
    for (const [id, body] of [["delivery-1", raw], ["delivery-2", raw], ["delivery-1", second], ["delivery-3", second]]) {
      const headers: HeadersInit = provider === "github"
        ? { "x-github-delivery": id, "x-hub-signature-256": "sha256=" + hmac(body) }
        : { "linear-delivery": id, "linear-signature": hmac(body) };
      const service = new WebhookService(config);
      const result = await route.fetch(req(headers, body), {
        ...edge, dispatch: v => service.receive(v, (payload, meta) => { received.push(payload.id + "/" + meta.deliveryId); }),
      });
      assert.equal(result.status, 200);
    }
    assert.deepEqual(received, ["evt_41/delivery-1", "evt_42/delivery-1"]);
  });
}

test("edge acknowledges a dispatch Response only on success", async () => {
  const route = webhook.inbound({ ...common, provider: "standard" });
  for (const status of [403, 503, 204]) {
    const result = await route.fetch(req(standardHeaders(raw)), {
      ...edge, dispatch: async () => new Response(null, { status }),
    });
    assert.equal(result.status, status === 204 ? 200 : 500);
  }
});
