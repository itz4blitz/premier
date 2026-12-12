// SPDX-License-Identifier: MIT OR Apache-2.0
import { SecretRef, type StandardSchemaV1 } from "@premierdev/core";
import { deriveTenantSubkey } from "./dr.ts";
import type { OtelAttributes, OtelTracerLike } from "./otel.ts";

export type Bytes = Uint8Array<ArrayBuffer>;
export type ResolveSecret = (ref: SecretRef) => string | Uint8Array | Promise<string | Uint8Array>;
export interface WebhookKeys {
  currentKid(): number;
  tenantKek(kid: number): Uint8Array | Promise<Uint8Array>;
}
export interface TenantWebhookSecret {
  readonly tenantId: string;
  readonly endpointId: string;
  readonly slot: "current" | "prev";
  readonly kid: number;
  readonly ciphertext: Uint8Array;
  readonly expiresAtMs?: number;
}
export const utf8 = new TextEncoder();
export const MAX_BODY = 1024 * 1024;
export const MAX_GRACE = 7 * 86400_000;
export function fail(name: string): never {
  const code = "PREMIER_E_WEBHOOK_" + name;
  throw Object.assign(new Error(code), { code });
}
export function bounded(n: number, max: number, min = 1): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) fail("CONFIG");
  return n;
}
export function identifier(value: string): string {
  // Neither a GLOB metacharacter nor the ':' separator may be an identity component.
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.@-]{1,160}$/.test(value)) fail("IDENTITY");
  return value;
}
export function checkSchema(schema: StandardSchemaV1) {
  if (schema?.["~standard"]?.version !== 1 || typeof schema["~standard"].validate !== "function") fail("SCHEMA");
}
export function bytes(value: ArrayBuffer | Uint8Array): Bytes {
  return new Uint8Array(value);
}
export function prefixed(prefix: string, body: Uint8Array): Bytes {
  const head = utf8.encode(prefix);
  const result = new Uint8Array(head.length + body.length);
  result.set(head);
  result.set(body, head.length);
  return result;
}
export function fromBase64(text: string): Bytes {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}
export async function resolveKey(ref: SecretRef, resolve: ResolveSecret | undefined, standard: boolean): Promise<Bytes> {
  if (!(ref instanceof SecretRef) || !resolve) fail("SECRET");
  const raw = await resolve(ref);
  const key = typeof raw === "string"
    ? standard && raw.startsWith("whsec_") ? fromBase64(raw.slice(6)) : utf8.encode(raw)
    : bytes(raw);
  if (!key.length) fail("SECRET");
  return key;
}
export async function hmacKey(raw: Bytes, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

async function dek(keys: WebhookKeys, tenantId: string, kid: number) {
  const raw = await deriveTenantSubkey(await keys.tenantKek(kid), kid, "blob-dek", tenantId);
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}
function aad(tenantId: string, endpointId: string, slot: TenantWebhookSecret["slot"]) {
  return utf8.encode("premier:webhook:v1:" + identifier(tenantId) + ":" + identifier(endpointId) + ":" + slot);
}
export async function wrapKey(keys: WebhookKeys, tenantId: string, endpointId: string,
                              slot: TenantWebhookSecret["slot"], kid: number, raw: Bytes): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await dek(keys, tenantId, kid);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(tenantId, endpointId, slot) }, key, raw);
  const blob = new Uint8Array(iv.length + sealed.byteLength);
  blob.set(iv);
  blob.set(new Uint8Array(sealed), iv.length);
  return blob;
}
export async function unwrapKey(keys: WebhookKeys, value: TenantWebhookSecret): Promise<Bytes> {
  const { tenantId, endpointId, slot, kid } = value;
  const key = await dek(keys, tenantId, kid);
  const blob = bytes(value.ciphertext);
  const algorithm = { name: "AES-GCM", iv: blob.subarray(0, 12), additionalData: aad(tenantId, endpointId, slot) };
  return new Uint8Array(await crypto.subtle.decrypt(algorithm, key, blob.subarray(12)));
}

export async function readCapped(stream: ReadableStream<Uint8Array> | null, limit: number, discard = false) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) fail("TOO_LARGE");
      if (!discard && value.length) chunks.push(value);
    }
  } finally {
    // A stalled peer must not keep a Worker subrequest slot open while we await cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (discard) return new Uint8Array(0);
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}

export function trace(tracer: OtelTracerLike | undefined, direction: "inbound" | "outbound", attributes: OtelAttributes) {
  try {
    const span = tracer?.startSpan("premier.webhook." + direction, {
      attributes: { "premier.webhook.direction": direction, ...attributes },
    });
    return (status: number) => {
      try {
        span?.setAttribute("http.response.status_code", status);
        span?.setStatus({ code: status >= 200 && status < 300 ? 1 : 2 });
        span?.end();
      } catch { /* Telemetry cannot change delivery semantics. */ }
    };
  } catch { return () => {}; }
}
