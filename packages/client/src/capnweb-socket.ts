// SPDX-License-Identifier: MIT OR Apache-2.0
import type { StandardSchemaV1 } from "./index.ts";
import { invoke, parse, redact, type CapnWebMethod } from "./capnweb-method.ts";
export { capnWebMethod, type CapnWebMethod } from "./capnweb-method.ts";

const progress = Symbol("validated progress method");
type SocketTransport = Pick<typeof import("capnweb"), "RpcTarget" | "RpcSession">;
type Report = (message: unknown) => Promise<void>;

export interface CapnWebProgressMethod {
  readonly [progress]: (input: unknown, report: Report, signal: AbortSignal, beforeInvoke: () => Promise<void>) => Promise<unknown>;
}

/** The validated reporter belongs to this call. Await it before returning. */
export function capnWebProgressMethod<I, P, O>(
  input: StandardSchemaV1<I>,
  update: StandardSchemaV1<P>,
  output: StandardSchemaV1<O>,
  handler: (input: I, report: (value: P) => Promise<void>, signal: AbortSignal) => O | Promise<O>,
): CapnWebProgressMethod {
  return {
    async [progress](arg, report, signal, beforeInvoke) {
      const send = async (message: P) => report(structuredClone(await parse(update, message)));
      const value = await parse(input, arg);
      await beforeInvoke();
      const result = await handler(value, send, signal);
      return structuredClone(await parse(output, result));
    },
  };
}

export interface CapnWebSocketAccess {
  /** Absolute session expiry. The edge also closes any connection older than 30 minutes. */
  expiresAtMs: number;
  /** Recheck session validity before each invocation, progress update and result. */
  authorize(): boolean | Promise<boolean>;
  methods: Readonly<Record<string, CapnWebMethod | CapnWebProgressMethod>>;
}
export interface CapnWebSocketOptions {
  allowedOrigins: readonly string[];
  open(request: Request): CapnWebSocketAccess | null | Promise<CapnWebSocketAccess | null>;
  maxMessageBytes?: number;
  maxConcurrentCalls?: number;
  maxCalls?: number;
  idleTimeoutMs?: number;
}

function limit(n: number, cap: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > cap) throw new RangeError("Invalid socket limit");
  return n;
}
type AcceptSocket = WebSocket & { accept(): void };
type WorkerPair = new () => { 0: WebSocket; 1: AcceptSocket };

/** An active, edge-terminated session. Never attach a live capability table to a hibernating cell. */
export function createCapnWebSocketHandler(transport: SocketTransport, options: CapnWebSocketOptions) {
  const origins = new Set(options.allowedOrigins);
  if (!origins.size) throw new TypeError("At least one trusted origin is required");
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) throw new TypeError("Invalid socket origin");
  }
  const maxBytes = limit(options.maxMessageBytes ?? 65536, 1024 * 1024);
  const concurrent = limit(options.maxConcurrentCalls ?? 16, 16);
  const maxCalls = limit(options.maxCalls ?? 1024, 10000);
  const idle = limit(options.idleTimeoutMs ?? 30000, 30000);
  const encoder = new TextEncoder();

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 426, headers: { Upgrade: "websocket" } });
    if (!origins.has(request.headers.get("origin") ?? "")) return new Response(null, { status: 403 });
    const access = await options.open(request);
    async function isAuthorized() {
      try { return await access?.authorize() === true; } catch { return false; }
    }
    if (!access || !Number.isSafeInteger(access.expiresAtMs) || !await isAuthorized() ||
        access.expiresAtMs <= Date.now()) return new Response(null, { status: 401 });
    const methods = new Map(Object.entries(access.methods));
    const expiresAt = Math.min(access.expiresAtMs, Date.now() + 30 * 60_000);
    const Pair = (globalThis as { WebSocketPair?: WorkerPair }).WebSocketPair;
    if (!Pair) return new Response(null, { status: 501 });
    const { 0: client, 1: server } = new Pair();
    const controller = new AbortController();
    const { signal } = controller;
    const queue: string[] = [];
    let buffered = 0;
    let pending: { resolve: (frame: string) => void; reject: (error: Error) => void } | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let active = 0;
    let calls = 0;
    let session: import("capnweb").RpcSession;

    function stop(code?: number) {
      if (signal.aborted) return;
      clearTimeout(timer);
      controller.abort();
      queue.length = 0;
      pending?.reject(redact());
      pending = undefined;
      if (code) {
        try { server.close(code, "Session closed"); } catch { /* Peer already disconnected. */ }
      }
    }
    function touch() {
      clearTimeout(timer);
      timer = setTimeout(() => stop(Date.now() >= expiresAt ? 4401 : 4408), Math.min(idle, expiresAt - Date.now()));
    }
    async function authorize() {
      if (signal.aborted || !await isAuthorized() || signal.aborted || Date.now() >= expiresAt) {
        stop(4401);
        throw redact();
      }
    }

    async function run(name: string, arg: unknown, callback?: (value: unknown) => Promise<unknown>) {
      if (++calls > maxCalls || active >= concurrent || typeof name !== "string") throw redact();
      const method = methods.get(name);
      if (!method) throw redact();
      active++;
      let live = true;
      let sending = false;
      try {
        await authorize();
        const report = async (value: unknown) => {
          if (!live || sending || !callback) throw redact();
          sending = true;
          try {
            await authorize();
            if (!live) throw redact();
            await callback(value);
          } finally { sending = false; }
        };
        let value: unknown;
        // An asynchronous input validator can outlive the session. Guard the handler too.
        if (callback && progress in method) value = await method[progress](arg, report, signal, authorize);
        else if (!callback && invoke in method) value = await method[invoke](arg, authorize);
        else throw redact();
        live = false;
        await authorize();
        return value;
      } finally {
        live = false;
        active--;
      }
    }
    class Gateway extends transport.RpcTarget {
      call(name: string, arg: unknown) { return run(name, arg); }
      progress(name: string, arg: unknown, callback: (value: unknown) => Promise<unknown>) {
        if (typeof callback !== "function") throw redact();
        return run(name, arg, callback);
      }
    }

    // Cap'n Web's message cap uses UTF-16 code units. Also bound actual wire bytes, queued
    // frames, and both live capability tables. This gateway supports callbacks, not raw pipes.
    function frameBytes(frame: string) {
      if (typeof frame !== "string" || frame.length > maxBytes) return maxBytes + 1;
      return encoder.encode(frame).byteLength;
    }
    server.addEventListener("message", ({ data }) => {
      if (signal.aborted) return;
      const size = frameBytes(data);
      if (size > maxBytes || queue.length >= 32 || buffered + size > 1024 * 1024) return stop(4409);
      if (Date.now() >= expiresAt) return stop(4401);
      touch();
      if (pending) {
        pending.resolve(data);
        pending = undefined;
      } else {
        buffered += size;
        queue.push(data);
      }
    });
    server.addEventListener("close", () => stop());
    server.addEventListener("error", () => stop(4400));
    server.accept();
    touch();
    session = new transport.RpcSession({
      async receive() {
        if (signal.aborted) throw redact();
        let frame = queue.shift();
        if (frame === undefined) frame = await new Promise<string>((resolve, reject) => { pending = { resolve, reject }; });
        else buffered -= frameBytes(frame);
        const stats = session.getStats();
        if (stats.exports >= 256 || stats.imports >= 256) {
          stop(4409);
          throw redact();
        }
        const kind = JSON.parse(frame)?.[0];
        if (kind === "stream" || kind === "pipe") throw redact();
        return frame;
      },
      send(frame: string) {
        if (signal.aborted) return;
        if (Date.now() >= expiresAt) return stop(4401);
        if (frameBytes(frame) > maxBytes) return stop(4409);
        server.send(frame);
      },
      abort: () => stop(4400),
    }, new Gateway(), {
      onSendError: redact,
      limits: { maxMessageSize: maxBytes, maxDepth: 64, maxBigIntDigits: 256 },
    });
    return new Response(null, { status: 101, webSocket: client } as ResponseInit & { webSocket: WebSocket });
  };
}
