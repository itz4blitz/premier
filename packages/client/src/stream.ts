// SPDX-License-Identifier: MIT OR Apache-2.0
// Browser-safe stateless `stream` client: credit-based WebSocket (`premier.stream.v2`) with
// automatic 2.5s timeout / failure fallback to SSE (`POST /__premier/stream/<proc>`) +
// 10-minute transport cache + signed out-of-band cancel (`POST /__premier/stream/cancel`) (ADR-0019 §2).

import type { ClientWebSocketLike } from "./channel.ts";

export interface StreamClientOptions {
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  createWebSocket?: (url: string, protocols: string[]) => ClientWebSocketLike;
  wsConnectTimeoutMs?: number;
  sseCooldownMs?: number;
  defaultCredits?: number;
  clock?: { now(): number };
}

const SSE_CACHE_KEY = "premier:streamTransport";

export function createStreamClient(opts: StreamClientOptions) {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const clock = opts.clock ?? { now: () => Date.now() };
  const wsConnectTimeoutMs = opts.wsConnectTimeoutMs ?? 2_500;
  const sseCooldownMs = opts.sseCooldownMs ?? 10 * 60_000;
  const defaultCredits = Math.max(4, Math.min(256, opts.defaultCredits ?? 16));
  const base = opts.baseUrl.replace(/\/+$/, "");

  let sseUntilMs = 0;
  let seq = 0;

  const isSsePreferred = (): boolean => {
    const now = clock.now();
    if (sseUntilMs > now) return true;
    try {
      const ss = (globalThis as { sessionStorage?: Storage }).sessionStorage;
      const raw = ss?.getItem(SSE_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { transport?: string; untilMs?: number };
        if (parsed.transport === "sse" && typeof parsed.untilMs === "number" && parsed.untilMs > now) {
          sseUntilMs = parsed.untilMs;
          return true;
        }
      }
    } catch {
      // sessionStorage unavailable
    }
    return false;
  };

  const markSseFallback = (): void => {
    sseUntilMs = clock.now() + sseCooldownMs;
    try {
      const ss = (globalThis as { sessionStorage?: Storage }).sessionStorage;
      ss?.setItem(SSE_CACHE_KEY, JSON.stringify({ transport: "sse", untilMs: sseUntilMs }));
    } catch {
      // ignore
    }
  };

  const resolveHeaders = async (): Promise<Record<string, string>> => {
    if (!opts.headers) return {};
    return typeof opts.headers === "function" ? await opts.headers() : opts.headers;
  };

  async function* openViaSse<T>(proc: string, input: unknown, signal?: AbortSignal): AsyncGenerator<T, void, void> {
    const hdrs = await resolveHeaders();
    const res = await fetchFn(`${base}/__premier/stream/${encodeURIComponent(proc)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...hdrs },
      body: JSON.stringify(input ?? null),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`PREMIER_E_STREAM_HTTP: SSE stream "${proc}" failed with HTTP ${res.status}`);
    }
    let cancelToken = res.headers.get("x-premier-cancel-token") ?? "";
    const fireCancel = () => {
      if (!cancelToken) return;
      const tok = cancelToken;
      cancelToken = "";
      void fetchFn(`${base}/__premier/stream/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-premier-cancel-token": tok, ...hdrs },
        body: JSON.stringify({ token: tok }),
        keepalive: true,
      }).catch(() => {});
    };
    signal?.addEventListener("abort", fireCancel, { once: true });

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let finished = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          if (!finished && !signal?.aborted) {
            throw Object.assign(new Error("SSE stream terminated unexpectedly before completion event"), {
              code: "PREMIER_E_STREAM_TRUNCATED",
            });
          }
          break;
        }
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventType = "message";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (!line || line.startsWith(":")) continue; // keepalive / comment
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += (dataStr ? "\n" : "") + line.slice(5).trimStart();
          }
          if (!dataStr) continue;
          if (eventType === "meta") {
            const meta = JSON.parse(dataStr) as { cancelToken?: string };
            if (meta.cancelToken) cancelToken = meta.cancelToken;
          } else if (eventType === "chunk") {
            yield JSON.parse(dataStr) as T;
          } else if (eventType === "done" || eventType === "cancel") {
            finished = true;
            return;
          } else if (eventType === "error") {
            finished = true;
            const e = JSON.parse(dataStr) as { code?: string; message?: string };
            throw Object.assign(new Error(e.message ?? "Stream error"), { code: e.code ?? "PREMIER_E_STREAM_ERROR" });
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", fireCancel);
      if (!finished) fireCancel();
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
  }

  async function connectWs(): Promise<ClientWebSocketLike> {
    const wsUrl = `${base.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://")}/__premier/stream`;
    return await new Promise<ClientWebSocketLike>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        done(() => {
          try {
            ws?.close(1000, "ConnectTimeout");
          } catch {
            // ignore
          }
          reject(new Error("PREMIER_E_WS_CONNECT_TIMEOUT"));
        });
      }, wsConnectTimeoutMs);
      let ws: ClientWebSocketLike;
      try {
        ws = opts.createWebSocket
          ? opts.createWebSocket(wsUrl, ["premier.stream.v2"])
          : (new WebSocket(wsUrl, ["premier.stream.v2"]) as unknown as ClientWebSocketLike);
      } catch (err) {
        done(() => reject(err));
        return;
      }
      ws.addEventListener("open", () => done(() => resolve(ws)));
      ws.addEventListener("error", () => done(() => reject(new Error("PREMIER_E_WS_CONNECT_FAILED"))));
      ws.addEventListener("close", () => done(() => reject(new Error("PREMIER_E_WS_CLOSED_BEFORE_OPEN"))));
    });
  }

  // Shared multiplexed WebSocket session (`sid` multiplexing across concurrent `stream()` calls, ADR-0019 §2)!
  let sharedWs: ClientWebSocketLike | null = null;
  let sharedWsConnecting: Promise<ClientWebSocketLike> | null = null;
  type StreamListener = {
    onMessage: (msg: Record<string, unknown>) => void;
    onClose: () => void;
  };
  const listenersBySocket = new WeakMap<ClientWebSocketLike, Map<string, StreamListener>>();
  let acquiring = 0;

  async function acquireSharedWs(): Promise<ClientWebSocketLike> {
    if (sharedWs && sharedWs.readyState === 1) return sharedWs;
    if (sharedWsConnecting) return sharedWsConnecting;
    sharedWsConnecting = connectWs()
      .then((ws) => {
        sharedWs = ws;
        sharedWsConnecting = null;
        const activeWsListeners = new Map<string, StreamListener>();
        listenersBySocket.set(ws, activeWsListeners);
        ws.addEventListener("message", (ev: { data: unknown }) => {
          if (typeof ev.data !== "string") return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          const sid = typeof msg.sid === "string" ? msg.sid : "";
          if (sid) activeWsListeners.get(sid)?.onMessage(msg);
        });
        ws.addEventListener("close", () => {
          if (sharedWs === ws) sharedWs = null;
          for (const l of [...activeWsListeners.values()]) l.onClose();
        });
        return ws;
      })
      .catch((err) => {
        sharedWsConnecting = null;
        throw err;
      });
    return sharedWsConnecting;
  }

  async function* openViaWs<T>(
    ws: ClientWebSocketLike,
    proc: string,
    input: unknown,
    credits: number,
    signal?: AbortSignal,
  ): AsyncGenerator<T, void, void> {
    const activeWsListeners = listenersBySocket.get(ws)!;
    const sid = `s_${++seq}`;
    const lowWater = Math.max(1, Math.floor(credits / 2));
    let consumedSinceReplenish = 0;
    const queue: T[] = [];
    let ended = false;
    let streamErr: Error | null = null;
    let wake: (() => void) | null = null;

    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };

    const onAbort = () => {
      if (!ended && ws.readyState === 1) ws.send(JSON.stringify({ t: "cancel", sid }));
      ended = true;
      notify();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    activeWsListeners.set(sid, {
      onMessage: (msg) => {
        if (msg.t === "chunk") {
          queue.push(msg.data as T);
          notify();
        } else if (msg.t === "done" || msg.t === "cancel") {
          ended = true;
          notify();
        } else if (msg.t === "error") {
          streamErr = Object.assign(new Error(String(msg.message ?? "Stream error")), {
            code: String(msg.code ?? "PREMIER_E_STREAM_ERROR"),
          });
          ended = true;
          notify();
        }
      },
      onClose: () => {
        if (!ended && !streamErr) {
          streamErr = Object.assign(new Error("Stream WebSocket closed unexpectedly before completion"), {
            code: "PREMIER_E_STREAM_CLOSED",
          });
        }
        ended = true;
        notify();
      },
    });

    try {
      ws.send(JSON.stringify({ t: "open", sid, proc, input, credits }));
      while (true) {
        while (queue.length > 0) {
          const item = queue.shift()!;
          consumedSinceReplenish += 1;
          // Replenish credits at 50% low-water mark (ADR-0019 §2)
          if (consumedSinceReplenish >= lowWater && ws.readyState === 1 && !ended) {
            ws.send(JSON.stringify({ t: "credit", sid, n: consumedSinceReplenish }));
            consumedSinceReplenish = 0;
          }
          yield item;
        }
        if (streamErr) throw streamErr;
        if (ended) return;
        await new Promise<void>((r) => {
          wake = r;
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      activeWsListeners.delete(sid);
      if (!ended && ws.readyState === 1) ws.send(JSON.stringify({ t: "cancel", sid }));
      closeIdle(ws);
    }
  }

  function closeIdle(ws: ClientWebSocketLike) {
    if (acquiring || sharedWs !== ws || listenersBySocket.get(ws)?.size) return;
    sharedWs = null;
    try { ws.close(1000, "StreamIdle"); } catch { /* already closed */ }
  }

  /** Open a stream procedure, preferring credit-based WS (multiplexed by `sid`) and automatically falling back to SSE on proxy failure/timeout. */
  async function* stream<T = unknown>(
    proc: string,
    input?: unknown,
    callOpts: { credits?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<T, void, void> {
    if (callOpts.signal?.aborted) return;
    if (isSsePreferred()) {
      yield* openViaSse<T>(proc, input, callOpts.signal);
      return;
    }
    const rawCredits = callOpts.credits;
    const safeCredits =
      typeof rawCredits === "number" && Number.isFinite(rawCredits)
        ? Math.max(4, Math.min(256, Math.trunc(rawCredits)))
        : defaultCredits;
    let ws: ClientWebSocketLike;
    acquiring++;
    try {
      ws = await acquireSharedWs();
    } catch {
      acquiring--;
      if (callOpts.signal?.aborted) return;
      markSseFallback();
      yield* openViaSse<T>(proc, input, callOpts.signal);
      return;
    }
    acquiring--;
    if (callOpts.signal?.aborted) return closeIdle(ws);
    yield* openViaWs<T>(ws, proc, input, safeCredits, callOpts.signal);
  }

  return Object.freeze({
    stream,
    isSsePreferred,
    resetTransportCache: () => { sseUntilMs = 0; },
    close: () => {
      if (sharedWs) {
        const ws = sharedWs;
        sharedWs = null;
        try { ws.close(1000, "ClientClosed"); } catch { /* ignore */ }
      }
    },
  });
}
