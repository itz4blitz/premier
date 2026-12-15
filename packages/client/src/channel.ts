// SPDX-License-Identifier: MIT OR Apache-2.0
// Browser-safe `ActorSocketPool`: 1 physical WebSocket per `(origin, actorKind, actorId, authPartition)`
// with refcounted logical subscriptions (`unsubGraceMs = 500`, `idleCloseMs = 5_000`), zero-wake ping
// keepalive (`25_000 ms`), `<epoch>:<seq>` cursor tracking, `gap_resync`, and `4401` in-band auth refresh (ADR-0019 §1.3).

export interface ClientWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: any) => void): void;
}

export interface ChannelEventItem<T = unknown> {
  cursor: string;
  ts: number;
  payload: T;
}

export interface GapResyncEvent {
  subId: string;
  channel: string;
  requestedCursor: string;
  oldestAvailableCursor: string;
  latestCursor: string;
  reason: string;
}

export interface SubscribeOptions<T = unknown> {
  channel: string;
  scopeHash?: string;
  params?: unknown;
  sinceCursor?: string;
  /** Maintain an independent replay cursor on the shared physical socket, including on immediate remount. */
  independentCursor?: boolean;
  onEvent: (event: ChannelEventItem<T>) => void;
  onGapResync?: (gap: GapResyncEvent) => void;
  onError?: (err: { code: string; message: string; retryable?: boolean }) => void;
}

export interface ActorSocketPoolOptions {
  /** Custom WebSocket factory (defaults to global `WebSocket`). */
  createWebSocket?: (url: string, protocols: string[]) => ClientWebSocketLike;
  /** Optional single-use ticket fetcher (`POST /__premier/ch-ticket`) for cross-origin / native auth. */
  fetchTicket?: (actorKind: string, actorId: string) => Promise<string>;
  /** Optional in-band token refresh callback invoked when the server emits `4401 auth_required`. */
  refreshAuth?: () => Promise<string | undefined>;
  unsubGraceMs?: number;
  idleCloseMs?: number;
  pingIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

interface LogicalSub {
  subId: string;
  channel: string;
  scopeHash: string;
  params?: unknown;
  lastCursor?: string;
  requestId?: number;
  listeners: Set<SubscribeOptions<any>>;
  unsubTimer: ReturnType<typeof setTimeout> | null;
  activeOnServer: boolean;
}

interface PooledConnection {
  poolKey: string;
  origin: string;
  actorKind: string;
  actorId: string;
  ws: ClientWebSocketLike | null;
  connecting: boolean;
  hardStopped: boolean;
  subs: Map<string | symbol, LogicalSub>;
  pingTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  nextReqId: number;
}

const HARD_STOP_CODES = new Set([4003]);
const FAST_RECONNECT_CODES = new Set([4500]);

export class ActorSocketPool {
  readonly #opts: Required<Pick<ActorSocketPoolOptions, "unsubGraceMs" | "idleCloseMs" | "pingIntervalMs" | "reconnectBaseMs" | "reconnectMaxMs">> &
    Pick<ActorSocketPoolOptions, "createWebSocket" | "fetchTicket" | "refreshAuth">;
  readonly #conns = new Map<string, PooledConnection>();
  #subSeq = 0;

  constructor(opts: ActorSocketPoolOptions = {}) {
    this.#opts = {
      createWebSocket: opts.createWebSocket,
      fetchTicket: opts.fetchTicket,
      refreshAuth: opts.refreshAuth,
      unsubGraceMs: opts.unsubGraceMs ?? 500,
      idleCloseMs: opts.idleCloseMs ?? 5_000,
      pingIntervalMs: opts.pingIntervalMs ?? 25_000,
      reconnectBaseMs: opts.reconnectBaseMs ?? 200,
      reconnectMaxMs: opts.reconnectMaxMs ?? 10_000,
    };
  }

  /** Subscribe to a logical channel on `(origin, actorKind, actorId, authPartition)`. Returns an unsubscribe function. */
  subscribe<T = unknown>(
    target: { origin: string; actorKind: string; actorId: string; authPartition?: string },
    subOpts: SubscribeOptions<T>,
  ): () => void {
    const partition = target.authPartition ?? "default";
    const poolKey = `${target.origin}\0${target.actorKind}\0${target.actorId}\0${partition}`;
    let conn = this.#conns.get(poolKey);
    if (!conn) {
      conn = {
        poolKey,
        origin: target.origin.replace(/\/+$/, ""),
        actorKind: target.actorKind,
        actorId: target.actorId,
        ws: null,
        connecting: false,
        hardStopped: false,
        subs: new Map(),
        pingTimer: null,
        idleTimer: null,
        reconnectTimer: null,
        reconnectAttempt: 0,
        nextReqId: 1,
      };
      this.#conns.set(poolKey, conn);
    }

    if (conn.idleTimer !== null) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }

    const scopeHash = subOpts.scopeHash ?? "";
    const subKey = subOpts.independentCursor ? Symbol() : `${subOpts.channel}\0${scopeHash}`;
    let sub = conn.subs.get(subKey);
    if (!sub) {
      sub = {
        subId: `sub_${++this.#subSeq}`,
        channel: subOpts.channel,
        scopeHash,
        params: subOpts.params,
        lastCursor: subOpts.sinceCursor,
        listeners: new Set(),
        unsubTimer: null,
        activeOnServer: false,
      };
      conn.subs.set(subKey, sub);
    } else if (sub.unsubTimer !== null) {
      // React StrictMode double-mount reuse within `unsubGraceMs` — zero network churn!
      clearTimeout(sub.unsubTimer);
      sub.unsubTimer = null;
    }
    sub.listeners.add(subOpts);

    if (conn.ws && conn.ws.readyState === 1) {
      if (!sub.activeOnServer) this.#sendSub(conn, sub);
    } else if (!conn.connecting && !conn.hardStopped) {
      void this.#connect(conn);
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      sub!.listeners.delete(subOpts);
      if (sub!.listeners.size > 0) return;
      const unsubscribe = () => {
        sub!.unsubTimer = null;
        if (sub!.listeners.size > 0) return;
        conn!.subs.delete(subKey);
        if (conn!.ws && conn!.ws.readyState === 1 && sub!.activeOnServer) {
          conn!.ws.send(JSON.stringify({ t: "unsub", id: conn!.nextReqId++, subId: sub!.subId }));
        }
        if (conn!.subs.size === 0) {
          conn!.idleTimer = setTimeout(() => {
            conn!.idleTimer = null;
            if (conn!.subs.size === 0) this.#teardown(conn!, 1000, "IdleClose");
          }, this.#opts.idleCloseMs);
        }
      };
      if (subOpts.independentCursor) unsubscribe();
      else sub!.unsubTimer = setTimeout(unsubscribe, this.#opts.unsubGraceMs);
    };
  }

  /** Number of active pooled physical connections (for diagnostics & tests). */
  connectionCount(): number {
    return this.#conns.size;
  }

  /** Close every pooled socket immediately. */
  closeAll(): void {
    for (const conn of [...this.#conns.values()]) this.#teardown(conn, 1000, "PoolClosed");
  }

  async #connect(conn: PooledConnection): Promise<void> {
    if (conn.connecting || conn.hardStopped) return;
    conn.connecting = true;
    try {
      const wsOrigin = conn.origin.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
      let qs = "v=2&codec=json";
      if (this.#opts.fetchTicket) {
        const ticket = await this.#opts.fetchTicket(conn.actorKind, conn.actorId);
        qs += `&ticket=${encodeURIComponent(ticket)}`;
      }
      const url = `${wsOrigin}/__premier/ch/${encodeURIComponent(conn.actorKind)}/${encodeURIComponent(conn.actorId)}?${qs}`;
      const ws = this.#opts.createWebSocket
        ? this.#opts.createWebSocket(url, ["premier.v2.json"])
        : (new WebSocket(url, ["premier.v2.json"]) as unknown as ClientWebSocketLike);
      conn.ws = ws;

      ws.addEventListener("open", () => {
        if (conn.ws !== ws) return;
        conn.connecting = false;
        if (conn.pingTimer !== null) clearInterval(conn.pingTimer);
        if (this.#opts.pingIntervalMs > 0) {
          conn.pingTimer = setInterval(() => {
            if (conn.ws === ws && conn.ws.readyState === 1) conn.ws.send('{"t":"ping"}');
          }, this.#opts.pingIntervalMs);
        }
        for (const sub of conn.subs.values()) {
          sub.activeOnServer = false;
          this.#sendSub(conn, sub);
        }
      });

      ws.addEventListener("message", (ev: { data: unknown }) => {
        if (conn.ws !== ws) return;
        if (typeof ev.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const t = msg.t;
        // Reset reconnect backoff only once the connection actually completes a protocol exchange (not on bare open, avoiding 4029 storms!).
        if (t === "sub_ok" || t === "event" || t === "events" || t === "pong" || t === "auth_ok") {
          conn.reconnectAttempt = 0;
        }
        if (t === "event") {
          const sub = this.#findSubById(conn, String(msg.subId ?? ""));
          if (!sub) return;
          const cursor = String(msg.cursor ?? "");
          const item: ChannelEventItem = { cursor, ts: Number(msg.ts ?? 0), payload: msg.payload };
          for (const l of sub.listeners) l.onEvent(item);
          if (cursor) sub.lastCursor = cursor;
          if (cursor && conn.ws?.readyState === 1) {
            conn.ws.send(JSON.stringify({ t: "ack", subId: sub.subId, cursor }));
          }
        } else if (t === "events" && Array.isArray(msg.items)) {
          const sub = this.#findSubById(conn, String(msg.subId ?? ""));
          if (!sub) return;
          let last = sub.lastCursor;
          for (const raw of msg.items as Array<Record<string, unknown>>) {
            const cursor = String(raw.cursor ?? "");
            if (cursor) last = cursor;
            const item: ChannelEventItem = { cursor, ts: Number(raw.ts ?? 0), payload: raw.payload };
            for (const l of sub.listeners) l.onEvent(item);
          }
          if (last) {
            sub.lastCursor = last;
            if (conn.ws?.readyState === 1) conn.ws.send(JSON.stringify({ t: "ack", subId: sub.subId, cursor: last }));
          }
        } else if (t === "gap_resync") {
          const sub = this.#findSubById(conn, String(msg.subId ?? ""));
          if (!sub) return;
          const latestCursor = String(msg.latestCursor ?? "");
          const gap: GapResyncEvent = {
            subId: sub.subId,
            channel: String(msg.channel ?? sub.channel),
            requestedCursor: String(msg.requestedCursor ?? ""),
            oldestAvailableCursor: String(msg.oldestAvailableCursor ?? ""),
            latestCursor,
            reason: String(msg.reason ?? "gap"),
          };
          for (const l of sub.listeners) l.onGapResync?.(gap);
        } else if (t === "sub_ok") {
          const sub = this.#findSubById(conn, String(msg.subId ?? ""));
          // sub_ok advertises the head *before* replay or a gap notice. Only a new
          // live subscription without a requested cursor starts at that head.
          if (sub && !sub.lastCursor && typeof msg.cursor === "string") sub.lastCursor = msg.cursor;
        } else if (t === "auth_required" && this.#opts.refreshAuth) {
          void Promise.resolve(this.#opts.refreshAuth())
            .then((token) => {
              if (conn.ws === ws && conn.ws.readyState === 1 && token) {
                conn.ws.send(JSON.stringify({ t: "auth_refresh", id: conn.nextReqId++, token }));
              }
            })
            .catch((err: unknown) => {
              const errObj = {
                code: "PREMIER_E_AUTH_REFRESH_FAILED",
                message: err instanceof Error ? err.message : String(err),
                retryable: false,
              };
              for (const sub of conn.subs.values()) {
                for (const l of sub.listeners) l.onError?.(errObj);
              }
            });
        } else if (t === "error") {
          const sub = msg.subId ? this.#findSubById(conn, String(msg.subId))
            : typeof msg.id === "number" ? [...conn.subs.values()].find(s => s.requestId === msg.id) : undefined;
          const errObj = {
            code: String(msg.code ?? "PREMIER_E_CHANNEL"),
            message: String(msg.message ?? "Channel error"),
            retryable: Boolean(msg.retryable),
          };
          if (sub) {
            if (sub.requestId === msg.id) sub.activeOnServer = false;
            for (const l of sub.listeners) l.onError?.(errObj);
          }
        }
      });

      ws.addEventListener("close", (ev: { code?: number; reason?: string }) => {
        // Ignore stale socket close events after a replacement socket or teardown already superseded `conn.ws`!
        if (conn.ws !== ws) return;
        conn.connecting = false;
        conn.ws = null;
        if (conn.pingTimer !== null) {
          clearInterval(conn.pingTimer);
          conn.pingTimer = null;
        }
        for (const sub of conn.subs.values()) sub.activeOnServer = false;
        const code = Number(ev?.code ?? 1006);
        if (HARD_STOP_CODES.has(code)) {
          conn.hardStopped = true;
          if (this.#conns.get(conn.poolKey) === conn) this.#conns.delete(conn.poolKey);
          const errObj = {
            code: `PREMIER_E_WS_CLOSE_${code}`,
            message: ev?.reason || `Channel closed permanently (${code})`,
            retryable: false,
          };
          for (const sub of conn.subs.values()) {
            for (const l of sub.listeners) l.onError?.(errObj);
          }
          return;
        }
        if (conn.subs.size === 0) {
          if (this.#conns.get(conn.poolKey) === conn) this.#conns.delete(conn.poolKey);
          return;
        }
        const delayMs = FAST_RECONNECT_CODES.has(code)
          ? 100 + Math.floor(Math.random() * 400)
          : Math.min(this.#opts.reconnectMaxMs, this.#opts.reconnectBaseMs * 2 ** conn.reconnectAttempt++);
        conn.reconnectTimer = setTimeout(() => {
          conn.reconnectTimer = null;
          if (conn.subs.size > 0 && !conn.hardStopped) void this.#connect(conn);
        }, delayMs);
      });
    } catch {
      conn.connecting = false;
      if (conn.subs.size > 0 && !conn.hardStopped) {
        const delayMs = Math.min(this.#opts.reconnectMaxMs, this.#opts.reconnectBaseMs * 2 ** conn.reconnectAttempt++);
        conn.reconnectTimer = setTimeout(() => {
          conn.reconnectTimer = null;
          if (conn.subs.size > 0) void this.#connect(conn);
        }, delayMs);
      }
    }
  }

  #sendSub(conn: PooledConnection, sub: LogicalSub): void {
    if (!conn.ws || conn.ws.readyState !== 1) return;
    sub.activeOnServer = true;
    sub.requestId = conn.nextReqId++;
    conn.ws.send(
      JSON.stringify({
        t: "sub",
        id: sub.requestId,
        subId: sub.subId,
        channel: sub.channel,
        scopeHash: sub.scopeHash,
        ...(sub.params !== undefined ? { params: sub.params } : {}),
        ...(sub.lastCursor ? { sinceCursor: sub.lastCursor } : {}),
      }),
    );
  }

  #findSubById(conn: PooledConnection, subId: string): LogicalSub | undefined {
    for (const s of conn.subs.values()) if (s.subId === subId) return s;
    return undefined;
  }

  #teardown(conn: PooledConnection, code: number, reason: string): void {
    if (conn.pingTimer !== null) clearInterval(conn.pingTimer);
    if (conn.idleTimer !== null) clearTimeout(conn.idleTimer);
    if (conn.reconnectTimer !== null) clearTimeout(conn.reconnectTimer);
    for (const sub of conn.subs.values()) {
      if (sub.unsubTimer !== null) clearTimeout(sub.unsubTimer);
    }
    conn.subs.clear();
    conn.hardStopped = true;
    this.#conns.delete(conn.poolKey);
    try {
      conn.ws?.close(code, reason);
    } catch {
      // ignore
    }
    conn.ws = null;
  }
}
