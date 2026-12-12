// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0027. The only operation allowed to resolve a Cell is dispatch, after all checks.
import { SecretRef, type StandardSchemaV1 } from "@premierdev/core";
import { sha256Hex } from "./crypto.ts";
import { parseFlowDurationMs } from "./flow-control.ts";
import type { OtelTracerLike } from "./otel.ts";
import { evaluateGcra } from "./schedulers.ts";
import { normalizeJurisdiction, type Jurisdiction } from "./spillover.ts";
import {
  MAX_BODY, bounded, checkSchema, fail, fromBase64, hmacKey, identifier, prefixed, readCapped, resolveKey,
  trace, unwrapKey, type Bytes, type ResolveSecret, type TenantWebhookSecret, type WebhookKeys,
} from "./webhooks-shared.ts";

type Provider = "standard" | "stripe" | "github" | "slack" | "linear" | "premier-pq" | "custom";
type Ref = SecretRef | TenantWebhookSecret;
export interface VerifiedWebhook<T = unknown> {
  tenantId: string;
  jurisdiction: Jurisdiction;
  provider: Provider;
  deliveryId: string;
  /** Inbox identity for GitHub and Linear, whose delivery ID headers are unsigned. */
  bodyDigest?: string;
  payload: T;
}
export interface WebhookBindings<T> {
  clock?: { now(): number };
  resolveSecret?: ResolveSecret;
  tenantKeys?: (tenantId: string) => WebhookKeys;
  tracer?: OtelTracerLike;
  /** Override the isolate-local bucket using a trusted edge rate limiter. */
  allow?: (path: string, ip: string) => boolean | Promise<boolean>;
  /** Throw or return a non-2xx Response to ask the sender to retry. */
  dispatch(message: VerifiedWebhook<T>): unknown;
}
export interface WebhookInboundOptions<T> {
  path: string;
  provider: Provider;
  schema: StandardSchemaV1<unknown, T>;
  tenantKey(value: T): string;
  jurisdiction?: Jurisdiction | ((tenantId: string) => Jurisdiction);
  secrets?: readonly Ref[];
  previousExpiresAtMs?: number;
  publicKeys?: Readonly<Record<string, CryptoKey>>;
  maxBodyBytes?: number;
  maxAgeSeconds?: number;
  rateLimit?: { key: "ip"; limit: number; window: string | number };
  /** Return a timestamp and optional ID covered by your provider's signature, or null on failure. */
  verify?: (headers: Headers, raw: Uint8Array) => Promise<{ timestampMs: number; deliveryId?: string } | null>;
}

function seconds(text: string | null): number {
  if (!text || !/^\d{1,12}$/.test(text)) fail("TIMESTAMP");
  return Number(text) * 1000;
}
function hex(text: string | null): Bytes {
  if (!text || !/^[a-f\d]{64}$/i.test(text)) fail("SIGNATURE");
  return Uint8Array.from(text.match(/../g)!, s => parseInt(s, 16));
}
function checkTime(now: number, timestamp: number, windowMs: number) {
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > windowMs) fail("TIMESTAMP");
}
function parse(body: Bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
}

interface Proof {
  timestampMs?: number;
  id?: string;
  tenantId?: string;
}
async function authenticate<T>(o: WebhookInboundOptions<T>, bindings: WebhookBindings<T>, headers: Headers,
                               body: Bytes, now: number, windowMs: number): Promise<Proof> {
  const field = (name: string) => headers.get(name) ?? "";
  const provider = o.provider;
  if (provider === "custom") {
    const proof = await o.verify!(headers, body);
    if (!proof) fail("SIGNATURE");
    checkTime(now, proof.timestampMs, windowMs);
    return { timestampMs: proof.timestampMs, id: proof.deliveryId };
  }
  if (provider === "premier-pq") {
    const kid = identifier(field("x-premier-kid"));
    const ts = seconds(field("x-premier-timestamp"));
    checkTime(now, ts, windowMs);
    if (!Object.hasOwn(o.publicKeys!, kid)) fail("SIGNATURE");
    const tag = fromBase64(field("x-premier-signature-pq").replaceAll("-", "+").replaceAll("_", "/"));
    const data = prefixed("premier-webhook-pq-v1:" + kid + ":" + ts / 1000 + ":", body);
    if (!await crypto.subtle.verify("ML-DSA-65", o.publicKeys![kid], tag, data)) fail("SIGNATURE");
    return { timestampMs: ts };
  }

  const proof: Proof = {};
  let tags: Bytes[];
  let data = body;
  switch (provider) {
    case "standard": {
      const ts = seconds(field("webhook-timestamp"));
      proof.timestampMs = ts;
      proof.id = identifier(field("webhook-id"));
      data = prefixed(proof.id + "." + ts / 1000 + ".", body);
      tags = field("webhook-signature").trim().split(/\s+/, 8).filter(s => s.startsWith("v1,")).map(s => fromBase64(s.slice(3)));
      break;
    }
    case "stripe": {
      const parts = field("stripe-signature").split(",", 12).map(s => s.trim());
      const ts = seconds(parts.find(s => s.startsWith("t="))?.slice(2) ?? null);
      proof.timestampMs = ts;
      data = prefixed(ts / 1000 + ".", body);
      tags = parts.filter(s => s.startsWith("v1=")).map(s => hex(s.slice(3)));
      break;
    }
    case "slack": {
      const ts = seconds(field("x-slack-request-timestamp"));
      proof.timestampMs = ts;
      data = prefixed("v0:" + ts / 1000 + ":", body);
      const signature = field("x-slack-signature");
      if (!signature.startsWith("v0=")) fail("SIGNATURE");
      tags = [hex(signature.slice(3))];
      break;
    }
    case "github": {
      const signature = field("x-hub-signature-256");
      if (!signature.startsWith("sha256=")) fail("SIGNATURE");
      tags = [hex(signature.slice(7))];
      proof.id = identifier(field("x-github-delivery"));
      if (headers.has("x-premier-timestamp") || headers.has("x-premier-timestamp-sig"))
        proof.timestampMs = seconds(field("x-premier-timestamp"));
      break;
    }
    case "linear":
      proof.id = field("linear-delivery") || undefined;
      tags = [hex(field("linear-signature"))];
      break;
    default: fail("PROVIDER");
  }
  if (proof.timestampMs !== undefined) checkTime(now, proof.timestampMs, windowMs);
  if (!tags.length) fail("SIGNATURE");
  for (const [i, ref] of o.secrets!.entries()) {
    if (i === 1 && o.previousExpiresAtMs !== undefined && now >= o.previousExpiresAtMs) continue;
    const envRef = ref instanceof SecretRef;
    if (!envRef && (ref.slot === "prev" && !Number.isSafeInteger(ref.expiresAtMs) ||
                    ref.expiresAtMs !== undefined && now >= ref.expiresAtMs)) continue;
    const raw = envRef ? await resolveKey(ref, bindings.resolveSecret, provider === "standard")
      : await unwrapKey(bindings.tenantKeys!(ref.tenantId), ref);
    const key = await hmacKey(raw, "verify");
    raw.fill(0);
    for (const tag of tags) {
      if (!await crypto.subtle.verify("HMAC", key, tag, data)) continue;
      if (provider === "github" && proof.timestampMs !== undefined) {
        const input = "gh-ts:" + proof.timestampMs / 1000 + ":" + field("x-hub-signature-256");
        if (!await crypto.subtle.verify("HMAC", key, hex(field("x-premier-timestamp-sig")), new TextEncoder().encode(input))) continue;
      }
      if (!envRef) proof.tenantId = ref.tenantId;
      return proof;
    }
  }
  fail("SIGNATURE");
}

export function inbound<T>(options: WebhookInboundOptions<T>) {
  const o = { ...options, secrets: options.secrets?.slice() };
  checkSchema(o.schema);
  const windowMs = bounded(o.maxAgeSeconds ?? 300, 300) * 1000;
  const bytes = bounded(o.maxBodyBytes ?? MAX_BODY, MAX_BODY);
  const burst = bounded(o.rateLimit?.limit ?? 120, 1_000_000);
  const period = bounded(parseFlowDurationMs(o.rateLimit?.window ?? "1m"), 86400_000);
  if (!o.path.startsWith("/") || (o.previousExpiresAtMs !== undefined && !Number.isSafeInteger(o.previousExpiresAtMs))) fail("CONFIG");
  if (o.provider === "premier-pq") {
    if (!o.publicKeys) fail("SECRET");
  } else if (o.provider === "custom") {
    if (typeof o.verify !== "function") fail("CONFIG");
  } else if (!o.secrets || !o.secrets.length || o.secrets.length > 2 ||
             o.secrets.some(r => !(r instanceof SecretRef) && !(r?.ciphertext instanceof Uint8Array))) fail("SECRET");

  const buckets = new Map<string, number>();
  function allow(ip: string, now: number) {
    const result = evaluateGcra({ nowMs: now, tatMs: buckets.get(ip) ?? now, burst, emissionMs: Math.ceil(period / burst) });
    if (result.allowed) {
      if (buckets.size >= 4096 && !buckets.has(ip)) buckets.delete(buckets.keys().next().value!);
      buckets.set(ip, result.newTatMs);
    }
    return result.allowed;
  }
  return {
    path: o.path,
    async fetch(request: Request, bindings: WebhookBindings<T>): Promise<Response> {
      const status = (code: number) => new Response(null, { status: code });
      if (new URL(request.url).pathname !== o.path) return status(404);
      if (request.method !== "POST") return status(405);
      const clock = bindings.clock ?? Date;
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (!(bindings.allow ? await bindings.allow(o.path, ip) : allow(ip, clock.now()))) return status(429);
      let body: Bytes;
      try {
        body = await readCapped(request.body, bytes);
      } catch (err) {
        return status((err as { code?: string })?.code === "PREMIER_E_WEBHOOK_TOO_LARGE" ? 413 : 400);
      }
      let proof: Proof;
      try {
        const now = clock.now();
        if (!Number.isSafeInteger(now)) fail("TIMESTAMP");
        proof = await authenticate(o, bindings, request.headers, body, now, windowMs);
      } catch { return status(401); }

      let message: VerifiedWebhook<T>;
      try {
        const parsed = parse(body);
        if (o.provider === "linear") {
          // Linear signs the JSON bytes, including the millisecond timestamp.
          if (!Number.isSafeInteger(parsed?.webhookTimestamp) || Math.abs(clock.now() - parsed.webhookTimestamp) > windowMs)
            return status(401);
          proof.timestampMs = parsed.webhookTimestamp;
        }
        if (o.provider === "stripe") proof.id = parsed?.id;
        if (o.provider === "slack") proof.id = parsed?.event_id;
        const validated = await o.schema["~standard"].validate(parsed);
        if (validated.issues) return status(400);
        const tenantId = identifier(o.tenantKey(validated.value));
        if (proof.tenantId && proof.tenantId !== tenantId) return status(401);
        const jurisdiction = normalizeJurisdiction(typeof o.jurisdiction === "function" ? o.jurisdiction(tenantId) : o.jurisdiction);
        const deliveryId = proof.id ? identifier(proof.id) : await sha256Hex(prefixed(proof.timestampMs! / 1000 + ".", body));
        message = { provider: o.provider, payload: validated.value, tenantId, jurisdiction, deliveryId };
        if (o.provider === "github" || o.provider === "linear") message.bodyDigest = await sha256Hex(body);
      } catch { return status(400); }

      const end = trace(bindings.tracer, "inbound", {
        "premier.webhook.provider": o.provider, "premier.webhook.delivery_id": message.deliveryId,
      });
      try {
        const response = await bindings.dispatch(message);
        if (response instanceof Response && !response.ok) fail("DISPATCH");
        end(200);
        return status(200);
      } catch {
        end(500);
        return status(500);
      }
    },
  };
}
