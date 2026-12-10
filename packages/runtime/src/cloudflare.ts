// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare (`exports.durableObject({ storage: "sqlite" })`): Durable Object cell class, signed HTTP batch RPC, Worker router.

import { decode as cdeDecode, encode as cdeEncode } from "../../cde/src/index.ts";
import { verifyRpcRequest, type KeyRing } from "./crypto.ts";
import { PremierCellRuntime, type CompiledWorkflow } from "./index.ts";
import type { DoStorageAdapter } from "./schema.ts";
import { createWorkerdStorageAdapter, type WorkerdDoStorageLike } from "./workerd-storage.ts";

/** Conservative UTF-8 byte ceiling leaving headroom for V8 structured-clone binary framing inside Cloudflare's 2,048 B cap. */
export const MAX_WS_ATTACHMENT_BYTES = 1536;

export interface CloudflareWebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
}

export interface CloudflareDoStateLike {
  /** The Durable Object's own `ctx.storage`. A ready-made `DoStorageAdapter` is taken as is (tests, other hosts). */
  storage: WorkerdDoStorageLike | DoStorageAdapter;
  /** The Durable Object's id. Its name (or, for an unnamed id, its string form) is what an RPC signature is bound to. */
  id?: { name?: string; toString(): string };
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
 * Named timers in `_premier_timers` for code around the workflows (the runtime itself parks sleeps on the fiber row).
 * They share the cell's one alarm with every sleeping execution: `syncAlarm` is `PremierCellRuntime.syncAlarm`.
 */
export class SingleAlarmMultiplexer {
  readonly storage: DoStorageAdapter;
  readonly #syncAlarm: () => void;
  constructor(storage: DoStorageAdapter, syncAlarm: () => void) {
    this.storage = storage;
    this.#syncAlarm = syncAlarm;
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
    this.#syncAlarm();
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
    this.#syncAlarm();
    return firedCount;
  }
}

export interface PremierCellClassOptions {
  workflows: readonly CompiledWorkflow[];
  clock?: { now(): number };
  secrets?: Record<string, string>;
  /**
   * Keys that callers of `POST /_premier/rpc` must sign with (`signRpcRequest`), or a function that reads them from the
   * Durable Object's `env`. Without a key ring every RPC call is answered 401.
   */
  rpcKeyRing?: KeyRing | ((env: Record<string, unknown>) => KeyRing | undefined);
  /**
   * Unsafe: serve `/_premier/rpc` to anyone who can reach the Worker, with no signature check. Only for local
   * development, or when your own Worker authenticates every request before it forwards it to the cell.
   */
  dangerouslyAllowUnauthenticatedRpc?: boolean;
  maxBudgetNanos?: bigint;
  methods?: Record<string, (args: unknown, runtime: PremierCellRuntime) => Promise<unknown> | unknown>;
}

/**
 * Create a Durable Object class (`exports.durableObject({ storage: "sqlite" })`) that runs the given workflows:
 * - wraps the Durable Object's own `ctx.storage`; the schema is brought up to date in the constructor, synchronously
 * - `alarm()`: one alarm for every sleeping or waiting execution in the cell
 * - `POST /_premier/rpc`: batch RPC (`premier.start`, `premier.deliverEvent`, `premier.status`, plus `methods`),
 *   signed for this cell unless `dangerouslyAllowUnauthenticatedRpc` is set, with `_premier_idempotency` dedup
 * - `acceptChannelSocket` / `publishChannel` for a subclass that adds its own WebSocket route (none is served here)
 */
export function createPremierCellClass(opts: PremierCellClassOptions) {
  return class PremierDurableCell {
    readonly state: CloudflareDoStateLike;
    readonly env: Record<string, unknown>;
    readonly runtime: PremierCellRuntime;
    readonly alarms: SingleAlarmMultiplexer;
    readonly storage: DoStorageAdapter;
    readonly #rpcKeyRing: KeyRing | undefined;

    constructor(state: CloudflareDoStateLike, env: Record<string, unknown> = {}) {
      this.state = state;
      this.env = env;
      this.storage = "sql" in state.storage ? createWorkerdStorageAdapter(state.storage) : state.storage;
      this.#rpcKeyRing = typeof opts.rpcKeyRing === "function" ? opts.rpcKeyRing(env) : opts.rpcKeyRing;
      const clock = opts.clock ?? { now: () => Date.now() };
      const secrets: Record<string, string> = { ...(opts.secrets ?? {}) };
      for (const [k, v] of Object.entries(env)) {
        if (typeof v === "string" && !(k in secrets)) secrets[k] = v;
      }
      this.runtime = new PremierCellRuntime({
        storage: this.storage,
        clock,
        secrets,
        maxBudgetNanos: opts.maxBudgetNanos,
      });
      for (const wf of opts.workflows) this.runtime.register(wf);
      this.alarms = new SingleAlarmMultiplexer(this.storage, () => this.runtime.syncAlarm());
      // A cold start: the alarm is whatever storage says is pending, including a turn the eviction cut off.
      this.runtime.syncAlarm();

      // Configure Hibernatable WebSocket auto-response so ping/pong keepalives NEVER wake the DO ($0 CPU)!
      if (typeof state.setWebSocketAutoResponse === "function") {
        const PairCtor = (globalThis as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }).WebSocketRequestResponsePair;
        state.setWebSocketAutoResponse(PairCtor ? new PairCtor("ping", "pong") : { request: "ping", response: "pong" });
      }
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
        const missed = this.storage.all(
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
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT INTO _premier_channel_log (channel_name, payload_cde, created_at_ms) VALUES (?, ?, ?)`,
          [channelName, blob, now],
        );
        const row = this.storage.get(`SELECT MAX(seq) AS seq FROM _premier_channel_log WHERE channel_name = ?`, [channelName]);
        seq = Number(row?.seq ?? 0);
      });
      const frame = JSON.stringify({ seq, channel: channelName, payload });
      for (const ws of this.state.getWebSockets?.(channelName) ?? []) {
        ws.send(frame);
      }
      return seq;
    }

    async alarm(): Promise<void> {
      // A named timer that is due is done once the alarm has fired for it; left unfired it would re-arm the alarm forever.
      this.alarms.drainDue(this.runtime.clock.now(), () => {});
      await this.runtime.alarm();
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== "/_premier/rpc" || request.method !== "POST") return new Response("Not Found", { status: 404 });
      const refuse = (status: number, code: string, message: string): Response =>
        new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json" } });

      const rawBody = new Uint8Array(await request.arrayBuffer());
      if (!opts.dangerouslyAllowUnauthenticatedRpc) {
        // The signature must name this Durable Object itself, never a header the caller chose.
        const cellId = this.state.id?.name ?? this.state.id?.toString();
        if (!this.#rpcKeyRing || !cellId) {
          return refuse(401, "PREMIER_E_RPC_AUTH_REQUIRED", "This cell has no RPC key ring, so it accepts no RPC calls (see rpcKeyRing)");
        }
        let auth: Awaited<ReturnType<typeof verifyRpcRequest>>;
        try {
          auth = await verifyRpcRequest({
            headers: request.headers,
            method: request.method,
            pathname: url.pathname,
            body: rawBody,
            keyRing: this.#rpcKeyRing,
            cellId,
            nowMs: this.runtime.clock.now(),
            checkAndRecordNonce: (nonce, expiresAtMs) => {
              let inserted = false;
              this.storage.transactionSync(() => {
                this.storage.run(`DELETE FROM _premier_rpc_nonces WHERE expires_at_ms < ?`, [this.runtime.clock.now()]);
                const exists = this.storage.get(`SELECT 1 AS ok FROM _premier_rpc_nonces WHERE nonce = ?`, [nonce]);
                if (!exists) {
                  this.storage.run(`INSERT INTO _premier_rpc_nonces (nonce, expires_at_ms) VALUES (?, ?)`, [nonce, expiresAtMs]);
                  inserted = true;
                }
              });
              return inserted;
            },
          });
        } catch {
          auth = { ok: false, code: "PREMIER_E_RPC_AUTH", message: "The RPC request could not be verified" };
        }
        if (!auth.ok) return refuse(401, auth.code, auth.message);
      }

      const isCde = (request.headers.get("content-type") ?? "").includes("application/premier-cde");
      let batch: RpcBatchItem[];
      try {
        const parsed: unknown = isCde ? cdeDecode(rawBody, "WIRE_EXTERNAL") : JSON.parse(new TextDecoder().decode(rawBody));
        if (!Array.isArray(parsed) || !parsed.every((c) => c !== null && typeof c === "object" && typeof (c as RpcBatchItem).method === "string")) {
          throw new Error("expected an array of { id, method, args }");
        }
        batch = parsed as RpcBatchItem[];
      } catch (err) {
        return refuse(400, "PREMIER_E_RPC_BODY", `Malformed RPC batch: ${(err as Error).message}`);
      }

      const encodeResponse = (v: unknown): Uint8Array<ArrayBuffer> => {
        const bytes = isCde ? cdeEncode(v, "WIRE_EXTERNAL") : new TextEncoder().encode(JSON.stringify(v));
        const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        out.set(bytes);
        return out;
      };
      const results: RpcBatchResult[] = [];
      for (const item of batch) {
        let outcome: Omit<RpcBatchResult, "id">;
        try {
          const cached = item.idempotencyKey
            ? this.storage.get(`SELECT result_cde FROM _premier_idempotency WHERE idempotency_key = ? AND expires_at_ms > ?`, [
                item.idempotencyKey,
                this.runtime.clock.now(),
              ])
            : undefined;
          if (cached) {
            outcome = cdeDecode(new Uint8Array(cached.result_cde as ArrayLike<number>), "STORAGE_LOCAL") as Omit<RpcBatchResult, "id">;
          } else {
            const value = await this.#dispatchRpcMethod(item.method, item.args);
            // The method ran. Its outcome is recorded under the key even when the result cannot be encoded, so a retry never runs it again.
            let record: Uint8Array | undefined;
            try {
              outcome = { ok: true, result: value };
              encodeResponse(value);
              if (item.idempotencyKey) record = cdeEncode(outcome, "STORAGE_LOCAL");
            } catch (err) {
              const message = `"${item.method}" ran, but its result cannot be sent back: ${(err as Error).message}`;
              outcome = { ok: false, error: { code: "PREMIER_E_RPC_RESULT", message } };
              if (item.idempotencyKey) record = cdeEncode(outcome, "STORAGE_LOCAL");
            }
            if (record) {
              const now = this.runtime.clock.now();
              this.storage.transactionSync(() => {
                this.storage.run(
                  `INSERT OR REPLACE INTO _premier_idempotency (idempotency_key, method, result_cde, created_at_ms, expires_at_ms)
                   VALUES (?, ?, ?, ?, ?)`,
                  [item.idempotencyKey, item.method, record, now, now + 86_400_000],
                );
              });
            }
          }
        } catch (err) {
          const e = err as { code?: string; message?: string };
          outcome = { ok: false, error: { code: e?.code, message: e?.message ?? String(err) } };
        }
        results.push({ id: item.id, ...outcome });
      }

      try {
        return new Response(encodeResponse(results), {
          status: 200,
          headers: { "content-type": isCde ? "application/premier-cde" : "application/json" },
        });
      } catch (err) {
        // Each result fits on its own but the batch does not (the wire profile caps its size); every keyed call is already recorded.
        return refuse(500, "PREMIER_E_RPC_RESPONSE", `The RPC response could not be encoded: ${(err as Error).message}`);
      }
    }

    async #dispatchRpcMethod(method: string, args: unknown): Promise<unknown> {
      const custom = opts.methods && Object.hasOwn(opts.methods, method) ? opts.methods[method] : undefined;
      if (custom) return await custom(args, this.runtime);
      const a = (args ?? {}) as Record<string, unknown>;
      const str = (key: string): string => {
        const v = a[key];
        if (typeof v !== "string" || !v) throw Object.assign(new Error(`${method} needs a string "${key}"`), { code: "PREMIER_E_RPC_ARGS" });
        return v;
      };
      if (method === "premier.start") {
        const execId = str("executionId");
        const wf = this.runtime.workflows.get(str("workflow"));
        if (!wf) throw new Error(`Unknown workflow: ${String(a.workflow)}`);
        this.runtime.startExecution(execId, wf, a.input);
        return await this.runtime.driveTurn(execId);
      }
      if (method === "premier.deliverEvent") {
        const execId = str("executionId");
        this.runtime.deliverEvent(execId, str("eventName"), a.payload);
        return await this.runtime.driveTurn(execId);
      }
      if (method === "premier.status") {
        return this.runtime.getExecutionState(str("executionId"));
      }
      throw Object.assign(new Error(`Unknown Premier RPC method: ${method}`), { code: "PREMIER_E_RPC_METHOD" });
    }
  };
}

/**
 * Create a Worker `fetch` handler that forwards the request to the cell (Durable Object) named by `resolveCellKey`,
 * or by the `x-premier-cell` header, or "default". The cell checks that the request was signed for the cell it reached.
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
