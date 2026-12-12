// SPDX-License-Identifier: MIT OR Apache-2.0
import type { StandardSchemaV1 } from "@premierdev/core";
import { validateOutboundUrl } from "./security.ts";
import { bounded, checkSchema, fail, hmacKey, identifier, readCapped, utf8, type Bytes } from "./webhooks-shared.ts";

export type Events = Readonly<Record<string, StandardSchemaV1>>;
export interface WebhookDefinition<E extends Events = Events> {
  events: E;
  timeoutMs?: number;
  circuitBreaker?: { failureThreshold?: number; cooldownSeconds?: number; disableAfterOpenCycles?: number };
}
export type WebhookEgress = { runtime: "cloudflare" } | {
  runtime: "self-hosted";
  /** The service binding must resolve, filter, pin and connect in one native operation. */
  proxy: { fetch(request: Request): Promise<Response> };
};

export function outbound<E extends Events>(definition: WebhookDefinition<E>): WebhookDefinition<E> {
  for (const [name, schema] of Object.entries(definition.events)) {
    identifier(name);
    checkSchema(schema);
  }
  const breaker = definition.circuitBreaker;
  bounded(breaker?.cooldownSeconds ?? 900, 86400);
  bounded(breaker?.failureThreshold ?? 10, 1_000_000);
  bounded(breaker?.disableAfterOpenCycles ?? 3, 1_000_000);
  bounded(definition.timeoutMs ?? 10_000, 10_000);
  return Object.freeze({ ...definition, events: Object.freeze({ ...definition.events }), circuitBreaker: Object.freeze({ ...breaker }) });
}

export function guard(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { fail("URL"); }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.includes(":") || /^[0-9.]+$/.test(host) || host.endsWith(".localdomain") || parsed.hash)
    fail("URL");
  const verdict = validateOutboundUrl(url, { allowedHosts: [host], allowedMethods: ["POST"] },
    { method: "POST", redirect: "manual" });
  if (!verdict.ok) fail("URL");
  return verdict.url.href;
}

export function messageId(now: number): string {
  let n = BigInt(now);
  for (const b of crypto.getRandomValues(new Uint8Array(10))) n = (n << 8n) | BigInt(b);
  let ulid = "";
  for (let i = 0; i < 26; i++, n >>= 5n) ulid = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Number(n & 31n)] + ulid;
  return "msg_" + ulid;
}

export async function sign(keys: Bytes[], id: string, timestamp: string, body: string) {
  const data = utf8.encode(id + "." + timestamp + "." + body);
  const signatures: string[] = [];
  for (const raw of keys) {
    const key = await hmacKey(raw, "sign");
    const tag = await crypto.subtle.sign("HMAC", key, data);
    signatures.push("v1," + btoa(String.fromCharCode(...new Uint8Array(tag))));
  }
  return signatures.join(" ");
}

export interface DeliveryResult {
  status: number;
  error?: string;
  retry?: boolean;
  retryAfterMs?: number;
}
export async function send(egress: WebhookEgress, timeoutMs: number, url: string, body: string,
                           headers: Record<string, string>, now: () => number): Promise<DeliveryResult> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<DeliveryResult>(resolve => {
    timer = setTimeout(() => {
      resolve({ status: 0, error: "WEBHOOK_TIMEOUT", retry: true });
      abort.abort();
    }, timeoutMs);
  });
  async function perform(): Promise<DeliveryResult> {
    const request = new Request(guard(url), { method: "POST", redirect: "manual", signal: abort.signal, headers, body });
    const response = await (egress.runtime === "cloudflare" ? fetch(request) : egress.proxy.fetch(request));
    const { status } = response;
    if (status >= 300 && status < 400 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      return { status, error: "WEBHOOK_REDIRECT_BLOCKED" };
    }
    if (status === 410) {
      void response.body?.cancel().catch(() => {});
      return { status, error: "WEBHOOK_GONE" };
    }
    try {
      await readCapped(response.body, 65536, true);
    } catch {
      return { status, error: "WEBHOOK_RESPONSE_BODY", retry: true };
    }
    if (status >= 200 && status < 300) return { status };
    const retry = status === 429 || status >= 500;
    const after = response.headers.get("retry-after") ?? "";
    const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - now();
    return { status, error: "WEBHOOK_HTTP_" + status, retry, retryAfterMs: Math.min(3600_000, Math.max(ms || 0, 0)) };
  }
  try {
    return await Promise.race([perform(), timeout]);
  } catch {
    return { status: 0, error: "WEBHOOK_NETWORK", retry: true };
  } finally {
    clearTimeout(timer!);
  }
}
