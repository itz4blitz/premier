// SPDX-License-Identifier: MIT OR Apache-2.0
// Production Cloudflare `cf` 1.0 GA (`exports.durableObject({ storage: "sqlite" })`)
// Durable Object Cell Adapter + Worker Fetch Router + Single-Alarm Multiplexer + Hibernatable Channels

import { decode as cdeDecode, encode as cdeEncode } from "../../cde/src/index.ts";
import { verifyRpcRequest, type KeyRing } from "./crypto.ts";
import { PremierCellRuntime, type CompiledWorkflow } from "./index.ts";
import type { DoStorageAdapter } from "./schema.ts";

/** Conservative UTF-8 byte ceiling leaving headroom for V8 structured-clone binary framing inside Cloudflare's 2,048 B cap. */
export const MAX_WS_ATTACHMENT_BYTES = 1536;

export interface CloudflareWebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
}

export interface CloudflareDoStateLike {
  storage: DoStorageAdapter;
  blockConcurrencyWhile<T>(fn: () => Promise<T> | T): Promise<T>;
  acceptWebSocket?(ws: CloudflareWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): CloudflareWebSocketLike[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface RpcBatchItem {
  id: string | number;
  method: string;
  args?: unknown;
  idempotencyKey?: string;
}

export interface RpcBatchResult {
  id: string | number;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message: string };
}

/**
 * Single-Alarm Multiplexer for Cloudflare Durable Objects (which expose exactly 1 alarm slot).
 * Persists all sleeps/cron/retry timers in `_premier_timers` and always schedules `storage.setAlarm(min(due_at_ms))`.
 */
export class SingleAlarmMultiplexer {
  readonly storage: DoStorageAdapter;
  constructor(storage: DoStorageAdapter) {
    this.storage = storage;
  }

  schedule(timerId: string, executionId: string, kind: string, dueAtMs: number, payload: unknown = null): void {
    const blob = payload !== null ? cdeEncode(payload, "STORAGE_LOCAL") : null;
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_timers (timer_id, execution_id, kind, due_at_ms, payload_cde, fired)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(timer_id) DO UPDATE SET due_at_ms = excluded.due_at_ms, fired = 0, payload_cde = excluded.payload_cde`,
        [timerId, executionId, kind, dueAtMs, blob],
      );
    });
    this.#syncAlarmSlot();
  }

  drainDue(nowMs: number, onFire: (timer: { timerId: string; executionId: string; kind: string; dueAtMs: number; payload: unknown }) => void): number {
    const due = this.storage.all(
      `SELECT timer_id, execution_id, kind, due_at_ms, payload_cde FROM _premier_timers
       WHERE fired = 0 AND due_at_ms <= ? ORDER BY due_at_ms ASC, timer_id ASC`,
      [nowMs],
    );
    let firedCount = 0;
    for (const row of due) {
      const payload = row.payload_cde ? cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL") : null;
      onFire({
        timerId: String(row.timer_id),
        executionId: String(row.execution_id),
        kind: String(row.kind),
        dueAtMs: Number(row.due_at_ms),
        payload,
      });
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_timers SET fired = 1 WHERE timer_id = ?`, [row.timer_id]);
      });
      firedCount++;
    }
    this.#syncAlarmSlot();
    return firedCount;
  }

  syncAlarmSlot(minFloorMs = 0): void {
    const next = this.storage.get(`SELECT MIN(due_at_ms) AS next_due FROM _premier_timers WHERE fired = 0`);
    if (next && next.next_due != null) {
      this.storage.setAlarm(Math.max(Number(next.next_due), minFloorMs));
    }
  }

  #syncAlarmSlot(): void {
    this.syncAlarmSlot();
  }
}

export interface PremierCellClassOptions {
  workflows: readonly CompiledWorkflow[];
  cellId?: string;
  clock?: { now(): number };
  secrets?: Record<string, string>;
  rpcKeyRing?: KeyRing;
  maxBudgetNanos?: bigint;
  methods?: Record<string, (args: unknown, runtime: PremierCellRuntime) => Promise<unknown> | unknown>;
}

/**
 * Create a production Cloudflare `cf` 1.0 GA Durable Object Cell class (`exports.durableObject({ storage: "sqlite" })`).
 * Features:
 * - Cold-boot DDL once inside `ctx.blockConcurrencyWhile(...)` (zero per-request DDL, KV schema watermark)
 * - Single-Alarm Multiplexer (`alarm()`)
 * - Explicit per-execution turn queue (prevents re-entrancy when `ctx.step` releases Cloudflare's implicit input gate!)
 * - Signed HTTP Batch RPC (`POST /_premier/rpc`) with `_premier_idempotency` dedup
 * - Hibernatable WebSockets (`/_premier/channel/:name`) with `setWebSocketAutoResponse("ping", "pong")`,
 *   2,048-byte `serializeAttachment` upfront guard, and `?afterSeq=N` lossless replay!
 */
export function createPremierCellClass(opts: PremierCellClassOptions) {
  return class PremierDurableCell {
    readonly state: CloudflareDoStateLike;
    readonly env: Record<string, unknown>;
    readonly runtime: PremierCellRuntime;
    readonly alarms: SingleAlarmMultiplexer;
    readonly #turnQueues = new Map<string, Promise<unknown>>();

    constructor(state: CloudflareDoStateLike, env: Record<string, unknown> = {}) {
      this.state = state;
      this.env = env;
      const clock = opts.clock ?? { now: () => Date.now() };
      const secrets: Record<string, string> = { ...(opts.secrets ?? {}) };
      for (const [k, v] of Object.entries(env)) {
        if (typeof v === "string" && !(k in secrets)) secrets[k] = v;
      }
      this.runtime = new PremierCellRuntime({
        storage: state.storage,
        clock,
        secrets,
        maxBudgetNanos: opts.maxBudgetNanos,
      });
      for (const wf of opts.workflows) this.runtime.register(wf);
      this.alarms = new SingleAlarmMultiplexer(state.storage);

      // Configure Hibernatable WebSocket auto-response so ping/pong keepalives NEVER wake the DO ($0 CPU)!
      if (typeof state.setWebSocketAutoResponse === "function") {
        const PairCtor = (globalThis as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }).WebSocketRequestResponsePair;
        state.setWebSocketAutoResponse(PairCtor ? new PairCtor("ping", "pong") : { request: "ping", response: "pong" });
      }
    }

    /** Serialize turns per executionId so concurrent fetch() calls during external step I/O never interleave. */
    enqueueTurn<T>(executionId: string, fn: () => Promise<T>): Promise<T> {
      const prev = this.#turnQueues.get(executionId) ?? Promise.resolve();
      const next = prev.then(fn, fn);
      const cleanup = next.finally(() => {
        if (this.#turnQueues.get(executionId) === cleanup) this.#turnQueues.delete(executionId);
      });
      this.#turnQueues.set(executionId, cleanup);
      return next;
    }

    /** Attach a hibernatable WebSocket with strict upfront 2,048-byte attachment check and `?afterSeq=N` replay. */
    acceptChannelSocket(
      ws: CloudflareWebSocketLike,
      channelName: string,
      attachment: Record<string, unknown> = {},
      afterSeq?: number,
    ): void {
      const meta = { channelName, ...attachment };
      const encodedLen = new TextEncoder().encode(JSON.stringify(meta)).byteLength;
      if (encodedLen > MAX_WS_ATTACHMENT_BYTES) {
        throw Object.assign(
          new Error(`PREMIER_E_WS_ATTACHMENT_LIMIT: WebSocket attachment ${encodedLen} B exceeds Cloudflare 2048 B limit`),
          { code: "PREMIER_E_WS_ATTACHMENT_LIMIT" },
        );
      }
      this.state.acceptWebSocket?.(ws, [channelName]);
      ws.serializeAttachment(meta);

      if (typeof afterSeq === "number" && Number.isFinite(afterSeq)) {
        const missed = this.state.storage.all(
          `SELECT seq, payload_cde FROM _premier_channel_log WHERE channel_name = ? AND seq > ? ORDER BY seq ASC`,
          [channelName, afterSeq],
        );
        for (const row of missed) {
          const payload = cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL");
          ws.send(JSON.stringify({ seq: Number(row.seq), channel: channelName, payload }));
        }
      }
    }

    /** Publish a durable sequenced message to a channel (persisted in SQLite + fanned out to hibernated sockets). */
    publishChannel(channelName: string, payload: unknown): number {
      const now = this.runtime.clock.now();
      const blob = cdeEncode(payload, "STORAGE_LOCAL");
      let seq = 0;
      this.state.storage.transactionSync(() => {
        this.state.storage.run(
          `INSERT INTO _premier_channel_log (channel_name, payload_cde, created_at_ms) VALUES (?, ?, ?)`,
          [channelName, blob, now],
        );
        const row = this.state.storage.get(`SELECT MAX(seq) AS seq FROM _premier_channel_log WHERE channel_name = ?`, [channelName]);
        seq = Number(row?.seq ?? 0);
      });
      const frame = JSON.stringify({ seq, channel: channelName, payload });
      for (const ws of this.state.getWebSockets?.(channelName) ?? []) {
        ws.send(frame);
      }
      return seq;
    }

    async alarm(): Promise<void> {
      try {
        const now = this.runtime.clock.now();
        const dueExecIds = new Set<string>();
        this.alarms.drainDue(now, (t) => dueExecIds.add(t.executionId));
        const waitingFibers = this.state.storage.all(
          `SELECT execution_id FROM _premier_fibers WHERE status = 'WAITING' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ?`,
          [now],
        );
        for (const f of waitingFibers) dueExecIds.add(String(f.execution_id));
        for (const execId of dueExecIds) {
          await this.enqueueTurn(execId, () => this.runtime.driveTurn(execId));
        }
      } finally {
        // Always re-query MIN(due_at_ms) post-commit so concurrent earlier schedules are never clobbered
        // and coarse-clock early wakeups never strand future timers!
        this.alarms.syncAlarmSlot(this.runtime.clock.now() + 1);
      }
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/_premier/rpc" && request.method === "POST") {
        const rawBody = new Uint8Array(await request.arrayBuffer());
        if (opts.rpcKeyRing) {
          const auth = await verifyRpcRequest({
            headers: request.headers,
            method: request.method,
            pathname: url.pathname,
            body: rawBody,
            keyRing: opts.rpcKeyRing,
            cellId: opts.cellId ?? "default",
            nowMs: this.runtime.clock.now(),
            checkAndRecordNonce: (nonce, expiresAtMs) => {
              let inserted = false;
              this.state.storage.transactionSync(() => {
                this.state.storage.run(`DELETE FROM _premier_rpc_nonces WHERE expires_at_ms < ?`, [this.runtime.clock.now()]);
                const exists = this.state.storage.get(`SELECT 1 AS ok FROM _premier_rpc_nonces WHERE nonce = ?`, [nonce]);
                if (!exists) {
                  this.state.storage.run(`INSERT INTO _premier_rpc_nonces (nonce, expires_at_ms) VALUES (?, ?)`, [nonce, expiresAtMs]);
                  inserted = true;
                }
              });
              return inserted;
            },
          });
          if (!auth.ok) {
            return new Response(JSON.stringify({ error: { code: auth.code, message: auth.message } }), {
              status: 401,
              headers: { "content-type": "application/json" },
            });
          }
        }

        const isCde = (request.headers.get("content-type") ?? "").includes("application/premier-cde");
        const batch = (isCde
          ? cdeDecode(rawBody, "WIRE_EXTERNAL")
          : JSON.parse(new TextDecoder().decode(rawBody))) as RpcBatchItem[];

        const results: RpcBatchResult[] = [];
        for (const item of batch) {
          try {
            if (item.idempotencyKey) {
              const cached = this.state.storage.get(
                `SELECT result_cde FROM _premier_idempotency WHERE idempotency_key = ? AND expires_at_ms > ?`,
                [item.idempotencyKey, this.runtime.clock.now()],
              );
              if (cached) {
                results.push({
                  id: item.id,
                  ok: true,
                  result: cdeDecode(new Uint8Array(cached.result_cde as ArrayLike<number>), "STORAGE_LOCAL"),
                });
                continue;
              }
            }
            const value = await this.#dispatchRpcMethod(item.method, item.args);
            if (item.idempotencyKey) {
              const now = this.runtime.clock.now();
              this.state.storage.transactionSync(() => {
                this.state.storage.run(
                  `INSERT OR REPLACE INTO _premier_idempotency (idempotency_key, method, result_cde, created_at_ms, expires_at_ms)
                   VALUES (?, ?, ?, ?, ?)`,
                  [item.idempotencyKey, item.method, cdeEncode(value, "STORAGE_LOCAL"), now, now + 86_400_000],
                );
              });
            }
            results.push({ id: item.id, ok: true, result: value });
          } catch (err) {
            const e = err as { code?: string; message?: string };
            results.push({ id: item.id, ok: false, error: { code: e?.code, message: e?.message ?? String(err) } });
          }
        }

        if (isCde) {
          const cdeOut = cdeEncode(results, "WIRE_EXTERNAL");
          const outBuf = new Uint8Array(new ArrayBuffer(cdeOut.byteLength));
          outBuf.set(cdeOut);
          return new Response(outBuf, {
            status: 200,
            headers: { "content-type": "application/premier-cde" },
          });
        }
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response("Not Found", { status: 404 });
    }

    async #dispatchRpcMethod(method: string, args: unknown): Promise<unknown> {
      const custom = opts.methods?.[method];
      if (custom) return await custom(args, this.runtime);
      const a = (args ?? {}) as Record<string, unknown>;
      if (method === "premier.start") {
        const execId = String(a.executionId);
        const wf = this.runtime.workflows.get(String(a.workflow));
        if (!wf) throw new Error(`Unknown workflow: ${String(a.workflow)}`);
        return await this.enqueueTurn(execId, async () => {
          this.runtime.startExecution(execId, wf, a.input);
          return this.runtime.driveTurn(execId);
        });
      }
      if (method === "premier.deliverEvent") {
        const execId = String(a.executionId);
        return await this.enqueueTurn(execId, async () => {
          this.runtime.deliverEvent(execId, String(a.eventName), a.payload);
          return this.runtime.driveTurn(execId);
        });
      }
      if (method === "premier.status") {
        return this.runtime.getExecutionState(String(a.executionId));
      }
      throw Object.assign(new Error(`Unknown Premier RPC method: ${method}`), { code: "PREMIER_E_RPC_METHOD" });
    }
  };
}

/**
 * Create a production Cloudflare Worker `fetch` handler routing `/_premier/rpc` and `/_premier/channel/:name`
 * directly to the configured Durable Object binding (`cf` 1.0 GA `bindings.durableObject(...)`).
 */
export function createPremierWorkerHandler(opts: {
  cellBindingName: string;
  resolveCellKey?: (req: Request) => string;
}) {
  return {
    async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
      const ns = env[opts.cellBindingName] as {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(req: Request): Promise<Response> };
      } | undefined;
      if (!ns) {
        return new Response(`Missing DO binding "${opts.cellBindingName}"`, { status: 500 });
      }
      const key = opts.resolveCellKey ? opts.resolveCellKey(request) : (request.headers.get("x-premier-cell") ?? "default");
      const stub = ns.get(ns.idFromName(key));
      return stub.fetch(request);
    },
  };
}
