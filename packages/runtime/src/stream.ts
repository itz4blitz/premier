// SPDX-License-Identifier: MIT OR Apache-2.0
// Stateless Tier-2 Edge Worker `stream` protocol: credit-based WebSocket multiplexing (`premier.stream.v2`)
// + automatic SSE fallback with ByteLengthQueuingStrategy (32 KiB) & HMAC-signed cancel endpoint (ADR-0006 §2.2, ADR-0019 §2).

import { isRegisteredError } from "@premierdev/core";

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  let hex = "";
  for (let i = 0; i < sig.length; i++) hex += sig[i].toString(16).padStart(2, "0");
  return hex;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const STREAM_LIMITS = Object.freeze({
  maxOpenStreamsPerSession: 8,
  defaultCredits: 16,
  minCredits: 4,
  maxCredits: 256,
  backpressureTimeoutMs: 30_000,
  sseKeepaliveMs: 15_000,
  sseHighWaterMarkBytes: 32_768,
  cancelTokenTtlMs: 300_000,
} as const);

export type StreamProcedure<I = unknown, O = unknown> = (
  input: I,
  ctx: { signal: AbortSignal; streamId: string; request?: Request; auth?: unknown },
) => AsyncIterable<O> | Promise<AsyncIterable<O>>;

export interface StreamCancelStore {
  markCancelled(streamId: string, ttlMs: number): void | Promise<void>;
  isCancelled(streamId: string): boolean | Promise<boolean>;
}

export interface StreamHandlerOptions {
  /** Map of procedure path -> async-iterable producer (runs in stateless Edge Worker, NEVER pins a DO). */
  procedures: Record<string, StreamProcedure<any, any>>;
  /** Secret used to HMAC-sign `X-Premier-Cancel-Token` for SSE proxy-safe cancellation. */
  cancelSecret: string;
  /** Optional auth verifier for incoming HTTP/WS requests. Return `{ ok: true, auth? }` or `{ ok: false, status?, message? }`. */
  authenticate?: (request: Request) => { ok: boolean; auth?: unknown; status?: number; message?: string } | Promise<{ ok: boolean; auth?: unknown; status?: number; message?: string }>;
  /** CSWSH Origin allowlist for `GET /__premier/stream` WebSocket upgrades (defaults to same-origin when omitted/empty). */
  allowedOrigins?: readonly string[];
  /** Optional cross-isolate cancel store (e.g., KV / DO) so SSE `POST /__premier/stream/cancel` works across isolates. */
  cancelStore?: StreamCancelStore;
  /** Derive a session bucket key for `maxOpenStreamsPerSession` across WS + SSE (defaults to principal/auth header). */
  sessionKeyOf?: (request?: Request, auth?: unknown) => string;
  /** Redact non-`PREMIER_E_*` producer error messages (default true). */
  redactErrors?: boolean;
  maxOpenStreamsPerSession?: number;
  backpressureTimeoutMs?: number;
  sseKeepaliveMs?: number;
  clock?: { now(): number };
}

export type PremierStreamHandlerOptions = StreamHandlerOptions;

export interface StreamSocketLike {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

const enc = new TextEncoder();

function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return `${prefix}_${hex}`;
}

export async function signCancelToken(streamId: string, expMs: number, secret: string): Promise<string> {
  const payload = `${streamId}.${expMs}`;
  const sig = await hmacSha256Hex(secret, payload);
  return `${payload}.${sig}`;
}

export async function verifyCancelToken(
  token: string,
  secret: string,
  nowMs: number,
): Promise<{ ok: true; streamId: string } | { ok: false; reason: string }> {
  if (typeof token !== "string") return { ok: false, reason: "missing_token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed_token" };
  const [streamId, expStr, sig] = parts;
  const expMs = Number(expStr);
  if (!streamId || !Number.isSafeInteger(expMs) || expMs <= nowMs) {
    return { ok: false, reason: "expired_token" };
  }
  const expected = await hmacSha256Hex(secret, `${streamId}.${expMs}`);
  if (!timingSafeEqualHex(sig, expected)) return { ok: false, reason: "invalid_signature" };
  return { ok: true, streamId };
}

interface ActiveWsStream {
  sid: string;
  ac: AbortController;
  credits: number;
  wake: (() => void) | null;
  done: boolean;
}

/**
 * Create a stateless Edge Worker stream handler serving:
 *   - `GET /__premier/stream` (WebSocket `premier.stream.v2`, credit-based backpressure)
 *   - `POST /__premier/stream/<procPath>` (SSE fallback with `ByteLengthQueuingStrategy(32 KiB)`)
 *   - `POST /__premier/stream/cancel` (HMAC-signed `X-Premier-Cancel-Token` out-of-band cancel)
 */
export function createPremierStreamHandler(opts: StreamHandlerOptions) {
  const clock = opts.clock ?? { now: () => Date.now() };
  const maxStreams = opts.maxOpenStreamsPerSession ?? STREAM_LIMITS.maxOpenStreamsPerSession;
  const bpTimeoutMs = opts.backpressureTimeoutMs ?? STREAM_LIMITS.backpressureTimeoutMs;
  const keepaliveMs = opts.sseKeepaliveMs ?? STREAM_LIMITS.sseKeepaliveMs;
  const redactErrors = opts.redactErrors !== false;
  const activeSse = new Map<string, AbortController>();
  const sessionCounts = new Map<string, number>();

  const deriveSessionKey = (request?: Request, auth?: unknown, fallbackAnonId?: string): string => {
    if (opts.sessionKeyOf) return opts.sessionKeyOf(request, auth);
    if (auth && typeof auth === "object") {
      const a = auth as Record<string, unknown>;
      if (typeof a.sessionId === "string" && a.sessionId) return `sid:${a.sessionId}`;
      if (typeof a.principalId === "string" && a.principalId) return `uid:${a.principalId}`;
      if (typeof a.userId === "string" && a.userId) return `uid:${a.userId}`;
    }
    const authHdr = request?.headers.get("authorization");
    if (authHdr) return `hdr:${authHdr.slice(0, 64)}`;
    const ip = request?.headers.get("cf-connecting-ip");
    if (ip) return `ip:${ip}`;
    return fallbackAnonId ?? "anon";
  };

  const tryAcquireSessionSlot = (key: string): boolean => {
    const cur = sessionCounts.get(key) ?? 0;
    if (cur >= maxStreams) return false;
    sessionCounts.set(key, cur + 1);
    return true;
  };

  const releaseSessionSlot = (key: string): void => {
    const cur = sessionCounts.get(key) ?? 0;
    if (cur <= 1) sessionCounts.delete(key);
    else sessionCounts.set(key, cur - 1);
  };

  const formatProducerError = (err: unknown): { code: string; message: string } => {
    const rawCode =
      err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? String((err as { code: string }).code)
        : undefined;
    if (isRegisteredError(err)) {
      return { code: rawCode ?? "PREMIER_E_STREAM_ERROR", message: err instanceof Error ? err.message : String(err) };
    }
    if (!redactErrors) {
      return { code: rawCode ?? "PREMIER_E_STREAM_ERROR", message: err instanceof Error ? err.message : String(err) };
    }
    return { code: "PREMIER_E_STREAM_ERROR", message: "Internal stream error" };
  };

  /** Attach a WebSocket session controller (usable with Cloudflare `WebSocketPair` or any WebSocket mock). */
  function createWsSession(ws: StreamSocketLike, auth?: unknown, request?: Request) {
    const sessionKey = deriveSessionKey(request, auth, `ws:${randomId("anon")}`);
    const streams = new Map<string, ActiveWsStream>();
    let closed = false;

    const send = (frame: Record<string, unknown>) => {
      if (closed) return;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        closed = true;
      }
    };

    const waitForCredit = (entry: ActiveWsStream): Promise<boolean> => {
      if (entry.credits > 0) return Promise.resolve(true);
      if (entry.ac.signal.aborted || closed) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.wake = null;
          entry.ac.signal.removeEventListener("abort", onAbort);
          resolve(ok);
        };
        const onAbort = () => finish(false);
        const timer = setTimeout(() => {
          entry.ac.abort(new Error("PREMIER_E_STREAM_BACKPRESSURE_TIMEOUT"));
          finish(false);
        }, bpTimeoutMs);
        entry.ac.signal.addEventListener("abort", onAbort, { once: true });
        entry.wake = () => {
          if (entry.credits > 0) finish(true);
        };
      });
    };

    const nextWithAbort = (iterator: AsyncIterator<unknown>, signal: AbortSignal): Promise<IteratorResult<unknown> | null> =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return resolve(null);
        const onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        iterator.next().then(
          (r) => {
            signal.removeEventListener("abort", onAbort);
            resolve(r);
          },
          (e) => {
            signal.removeEventListener("abort", onAbort);
            reject(e);
          },
        );
      });

    const runStream = async (entry: ActiveWsStream, proc: StreamProcedure, input: unknown) => {
      let iterator: AsyncIterator<unknown> | null = null;
      let seq = 0;
      try {
        const iterable = await proc(input, { signal: entry.ac.signal, streamId: entry.sid, request, auth });
        iterator = iterable[Symbol.asyncIterator]();
        while (!closed && !entry.ac.signal.aborted) {
          const hasCredit = await waitForCredit(entry);
          if (!hasCredit) break;
          // Consume 1 credit BEFORE calling `iterator.next()` so producer never outruns consumer!
          entry.credits -= 1;
          const next = await nextWithAbort(iterator, entry.ac.signal);
          if (next === null || entry.ac.signal.aborted || closed) break;
          if (next.done) {
            send({ t: "done", sid: entry.sid, seq });
            entry.done = true;
            return;
          }
          seq += 1;
          send({ t: "chunk", sid: entry.sid, seq, data: next.value === undefined ? null : next.value });
        }
        if (entry.ac.signal.aborted && !entry.done) {
          const reason = entry.ac.signal.reason;
          if (reason instanceof Error && reason.message === "PREMIER_E_STREAM_BACKPRESSURE_TIMEOUT") {
            send({
              t: "error",
              sid: entry.sid,
              code: "PREMIER_E_STREAM_BACKPRESSURE_TIMEOUT",
              message: `Stream "${entry.sid}" stalled waiting for client credits for ${bpTimeoutMs} ms`,
            });
          } else {
            send({ t: "cancel", sid: entry.sid });
          }
        }
      } catch (err) {
        if (!entry.ac.signal.aborted) {
          const fe = formatProducerError(err);
          send({ t: "error", sid: entry.sid, code: fe.code, message: fe.message });
        }
      } finally {
        entry.done = true;
        if (streams.delete(entry.sid)) releaseSessionSlot(sessionKey);
        // Never block cleanup indefinitely if a wedged producer ignores `signal` and hangs in `return()`.
        if (iterator?.return) {
          void Promise.resolve(iterator.return()).catch(() => {});
        }
      }
    };

    const onMessage = (raw: string | ArrayBuffer | Uint8Array): void => {
      if (closed) return;
      let msg: Record<string, unknown>;
      try {
        const str = typeof raw === "string" ? raw : new TextDecoder().decode(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
        const parsed: unknown = JSON.parse(str);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected object");
        msg = parsed as Record<string, unknown>;
      } catch {
        ws.close?.(4000, "ProtocolError");
        onClose();
        return;
      }

      const sid = typeof msg.sid === "string" ? msg.sid : "";
      if (msg.t === "open") {
        const procName = typeof msg.proc === "string" ? msg.proc : "";
        if (!sid || !procName) {
          send({ t: "error", sid, code: "PREMIER_E_STREAM_ARGS", message: "open requires sid and proc" });
          return;
        }
        if (streams.has(sid)) {
          send({ t: "error", sid, code: "PREMIER_E_STREAM_DUPLICATE_SID", message: `Stream "${sid}" already open` });
          return;
        }
        const proc = Object.hasOwn(opts.procedures, procName) ? opts.procedures[procName] : undefined;
        if (!proc) {
          send({ t: "error", sid, code: "PREMIER_E_STREAM_NOT_FOUND", message: `Unknown stream procedure "${procName}"` });
          return;
        }
        if (!tryAcquireSessionSlot(sessionKey)) {
          send({
            t: "error",
            sid,
            code: "PREMIER_E_STREAM_LIMIT",
            message: `At most ${maxStreams} concurrent open streams per session`,
          });
          return;
        }
        const requested = typeof msg.credits === "number" && Number.isFinite(msg.credits) ? Math.trunc(msg.credits) : STREAM_LIMITS.defaultCredits;
        const initialCredits = Math.max(STREAM_LIMITS.minCredits, Math.min(STREAM_LIMITS.maxCredits, requested));
        const entry: ActiveWsStream = {
          sid,
          ac: new AbortController(),
          credits: initialCredits,
          wake: null,
          done: false,
        };
        streams.set(sid, entry);
        void runStream(entry, proc, msg.input);
        return;
      }

      if (msg.t === "credit") {
        const entry = streams.get(sid);
        const n = typeof msg.n === "number" && Number.isInteger(msg.n) && msg.n > 0 ? msg.n : 0;
        if (entry && n > 0) {
          entry.credits = Math.min(STREAM_LIMITS.maxCredits, entry.credits + n);
          entry.wake?.();
        }
        return;
      }

      if (msg.t === "cancel") {
        const entry = streams.get(sid);
        if (entry) {
          entry.ac.abort(new Error("client_cancel"));
          entry.wake?.();
        }
      }
    };

    const onClose = (): void => {
      if (closed) return;
      closed = true;
      // N4: delete each stream AND release its session slot synchronously (runStream's finally checks `streams.delete(sid)` so it never double-releases!).
      for (const [sid, entry] of [...streams.entries()]) {
        if (streams.delete(sid)) releaseSessionSlot(sessionKey);
        entry.ac.abort(new Error("socket_closed"));
        entry.wake?.();
      }
    };

    return { onMessage, onClose, activeCount: () => streams.size };
  }

  /** Handle HTTP requests for `/__premier/stream`, `/__premier/stream/<procPath>`, and `/__premier/stream/cancel`. */
  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Out-of-band signed SSE cancel (`POST /__premier/stream/cancel`)
    if (pathname.endsWith("/__premier/stream/cancel") && request.method === "POST") {
      let token = request.headers.get("x-premier-cancel-token") ?? "";
      if (!token) {
        try {
          const body = (await request.json()) as { token?: unknown };
          if (typeof body?.token === "string") token = body.token;
        } catch {
          // ignore
        }
      }
      const check = await verifyCancelToken(token, opts.cancelSecret, clock.now());
      if (!check.ok) {
        return new Response(JSON.stringify({ ok: false, error: { code: "PREMIER_E_INVALID_CANCEL_TOKEN", reason: check.reason } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const ac = activeSse.get(check.streamId);
      if (opts.cancelStore) {
        await opts.cancelStore.markCancelled(check.streamId, STREAM_LIMITS.cancelTokenTtlMs);
      }
      if (ac) {
        ac.abort(new Error("client_sse_cancel"));
        activeSse.delete(check.streamId);
      }
      return new Response(JSON.stringify({ ok: true, cancelled: Boolean(ac) || Boolean(opts.cancelStore), streamId: check.streamId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    // Authenticate before opening any stream
    let auth: unknown;
    if (opts.authenticate) {
      const verdict = await opts.authenticate(request);
      if (!verdict.ok) {
        return new Response(JSON.stringify({ error: { code: "PREMIER_E_UNAUTHORIZED", message: verdict.message ?? "Unauthorized" } }), {
          status: verdict.status ?? 401,
          headers: { "content-type": "application/json" },
        });
      }
      auth = verdict.auth;
    }

    // 2. WebSocket primary stream (`GET /__premier/stream`)
    if (pathname.endsWith("/__premier/stream") && request.method === "GET") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      // CSWSH protection: fail closed when Origin is missing or not explicitly allowed (defaults to same-origin).
      const origin = request.headers.get("origin");
      const effectiveOrigins = opts.allowedOrigins && opts.allowedOrigins.length > 0 ? opts.allowedOrigins : [url.origin];
      if (!origin || !effectiveOrigins.includes(origin)) {
        return new Response(
          JSON.stringify({ error: { code: "PREMIER_E_ORIGIN_FORBIDDEN", message: `Origin "${origin ?? "<missing>"}" is not allowed for stream upgrades` } }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      const WsPairCtor = (globalThis as unknown as { WebSocketPair?: new () => { 0: WebSocket; 1: WebSocket & { accept(): void } } })
        .WebSocketPair;
      if (!WsPairCtor) {
        return new Response("WebSocketPair unavailable in this runtime", { status: 501 });
      }
      const pair = new WsPairCtor();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      const session = createWsSession(server as unknown as StreamSocketLike, auth, request);
      server.addEventListener("message", (ev: MessageEvent) => session.onMessage(ev.data as string | ArrayBuffer));
      server.addEventListener("close", () => session.onClose());
      server.addEventListener("error", () => session.onClose());
      const proto = request.headers.get("sec-websocket-protocol")?.includes("premier.stream.v2")
        ? { "sec-websocket-protocol": "premier.stream.v2" }
        : {};
      return new Response(null, { status: 101, webSocket: client, headers: proto } as ResponseInit & { webSocket: WebSocket });
    }

    // 3. Automatic SSE fallback (`POST /__premier/stream/<procPath>`)
    const marker = "/__premier/stream/";
    const idx = pathname.indexOf(marker);
    if (idx !== -1 && request.method === "POST") {
      let procPath: string;
      try {
        procPath = decodeURIComponent(pathname.slice(idx + marker.length));
      } catch {
        return new Response(JSON.stringify({ error: { code: "PREMIER_E_STREAM_PATH", message: "Malformed percent-encoding in stream path" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      const proc = Object.hasOwn(opts.procedures, procPath) ? opts.procedures[procPath] : undefined;
      if (!proc) {
        return new Response(JSON.stringify({ error: { code: "PREMIER_E_STREAM_NOT_FOUND", message: `Unknown stream procedure "${procPath}"` } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      const sessionKey = deriveSessionKey(request, auth);
      if (!tryAcquireSessionSlot(sessionKey)) {
        return new Response(
          JSON.stringify({ error: { code: "PREMIER_E_STREAM_LIMIT", message: `At most ${maxStreams} concurrent open streams per session` } }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      let input: unknown;
      try {
        const text = await request.text();
        input = text ? JSON.parse(text) : undefined;
      } catch (err) {
        releaseSessionSlot(sessionKey);
        return new Response(JSON.stringify({ error: { code: "PREMIER_E_STREAM_ARGS", message: (err as Error).message } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }

      const streamId = randomId("st");
      const cancelToken = await signCancelToken(streamId, clock.now() + STREAM_LIMITS.cancelTokenTtlMs, opts.cancelSecret);
      const ac = new AbortController();
      activeSse.set(streamId, ac);
      request.signal?.addEventListener("abort", () => ac.abort(new Error("request_aborted")), { once: true });

      let iterator: AsyncIterator<unknown> | null = null;
      let seq = 0;
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let cleanedUp = false;

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        activeSse.delete(streamId);
        releaseSessionSlot(sessionKey);
        if (iterator?.return) {
          void Promise.resolve(iterator.return()).catch(() => {});
        }
      };

      const body = new ReadableStream<Uint8Array>(
        {
          async start(controller) {
            controller.enqueue(enc.encode(`event: meta\ndata: ${JSON.stringify({ streamId, cancelToken })}\n\n`));
            try {
              const iterable = await proc(input, { signal: ac.signal, streamId, request, auth });
              iterator = iterable[Symbol.asyncIterator]();
            } catch (err) {
              const fe = formatProducerError(err);
              controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify(fe)}\n\n`));
              cleanup();
              controller.close();
              return;
            }
            if (keepaliveMs > 0) {
              keepaliveTimer = setInterval(() => {
                if (ac.signal.aborted) return;
                try {
                  controller.enqueue(enc.encode(`: keepalive\n\n`));
                } catch {
                  // controller closed
                }
              }, keepaliveMs);
              (keepaliveTimer as { unref?: () => void }).unref?.();
            }
          },
          async pull(controller) {
            if (!iterator) return;
            if (!ac.signal.aborted && opts.cancelStore && (await opts.cancelStore.isCancelled(streamId))) {
              ac.abort(new Error("distributed_sse_cancel"));
            }
            if (ac.signal.aborted) {
              try {
                controller.enqueue(enc.encode(`event: cancel\ndata: {}\n\n`));
                controller.close();
              } catch {
                // already closed
              }
              cleanup();
              return;
            }
            try {
              const next = await new Promise<IteratorResult<unknown> | null>((resolve, reject) => {
                if (ac.signal.aborted) return resolve(null);
                const onAbort = () => resolve(null);
                ac.signal.addEventListener("abort", onAbort, { once: true });
                iterator!.next().then(
                  (r) => {
                    ac.signal.removeEventListener("abort", onAbort);
                    resolve(r);
                  },
                  (e) => {
                    ac.signal.removeEventListener("abort", onAbort);
                    reject(e);
                  },
                );
              });
              if (next === null || ac.signal.aborted) {
                try {
                  controller.enqueue(enc.encode(`event: cancel\ndata: {}\n\n`));
                } catch {
                  // ignore
                }
                cleanup();
                try {
                  controller.close();
                } catch {
                  // ignore
                }
                return;
              }
              if (next.done) {
                controller.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ seq })}\n\n`));
                cleanup();
                controller.close();
                return;
              }
              seq += 1;
              const encodedVal = JSON.stringify(next.value === undefined ? null : next.value);
              controller.enqueue(enc.encode(`id: ${seq}\nevent: chunk\ndata: ${encodedVal}\n\n`));
            } catch (err) {
              if (!ac.signal.aborted) {
                const fe = formatProducerError(err);
                controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify(fe)}\n\n`));
              }
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
            }
          },
          cancel() {
            ac.abort(new Error("stream_reader_cancelled"));
            cleanup();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: STREAM_LIMITS.sseHighWaterMarkBytes }),
      );

      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "x-premier-stream-id": streamId,
          "x-premier-cancel-token": cancelToken,
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  }

  return Object.freeze({ fetch, createWsSession, activeSseCount: () => activeSse.size });
}
