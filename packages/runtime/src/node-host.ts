// SPDX-License-Identifier: MIT OR Apache-2.0
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { startCellAlarms } from "./index.ts";
import { openCellHost, type CellHostOptions } from "./host.ts";
import { openNodeSqliteStorage, type NodeSqliteOptions } from "./node-sqlite.ts";

export interface NodeHostOptions extends Omit<CellHostOptions, "storage" | "clock">, NodeSqliteOptions {
  /** One persistent local SQLite file per cell, including its WAL. */
  filename: string;
  /** Defaults to loopback. Terminate TLS at a trusted reverse proxy. */
  host?: string;
  /** Defaults to 8787. Use 0 to request an ephemeral port. */
  port?: number;
  /** Process-local diagnostics only. Never returned to clients. */
  onError?: (error: unknown) => void;
}

export interface NodeHost {
  /** Local base URL for createPremierClient. */
  readonly url: string;
  /** Stop accepting requests, drain active work and release the file lock. */
  close(): Promise<void>;
}

// Adapt lazily so the shared RPC reader enforces its limit even on chunked
// bodies. Cancelling a large upload must leave the socket alive to send 413.
function rpcRequest(req: IncomingMessage, url: URL): Request {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  if (req.method !== "POST") return new Request(url, { method: req.method, headers });
  const source = req.iterator({ destroyOnReturn: false });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await source.next();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    async cancel() { await source.return?.(); },
  }, { highWaterMark: 0 });
  return new Request(url, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

/** Start one single-owner cell on a Node 24+ service. Register all retained
 * workflow plans on every boot. Only signed RPC, CORS preflight (when enabled)
 * and GET /healthz are exposed. The host owns its alarm pump until close(). */
export async function startNodeHost(options: NodeHostOptions): Promise<NodeHost> {
  const { filename, newFilePageSize, cellId, host = "127.0.0.1", port = 8787, rpcKeyRing, onError, ...config } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("Invalid port");
  const path = config.rpcPath ?? "/_premier/rpc";
  if (!path.startsWith("/") || path === "/healthz" || new URL(path, "http://localhost").pathname !== path) {
    throw new TypeError("Expected an absolute RPC path distinct from /healthz");
  }
  const report = (error: unknown) => {
    try {
      if (onError) onError(error);
      else console.error("Premier Node host operation failed");
    } catch { /* a diagnostics failure must not interrupt recovery */ }
  };
  const storage = openNodeSqliteStorage(filename, { newFilePageSize });
  try {
    const cell = await openCellHost({ ...config, storage, cellId, rpcKeyRing });
    const runtime = cell.runtime;
    const active = new Set<Promise<void>>();
    let closing: Promise<void> | undefined;
    let url: string;
    const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
      if (closing) {
        res.writeHead(503, { connection: "close" }).end();
        return;
      }
      const work = serve(req, res).catch(error => {
        report(error);
        if (!res.headersSent) res.writeHead(500, { connection: "close" });
        res.end();
      }).finally(() => { active.delete(work); });
      active.add(work);
    });

    async function serve(req: IncomingMessage, res: ServerResponse) {
      const endpoint = new URL(req.url ?? "/", url);
      if (endpoint.pathname === "/healthz" && req.method === "GET") {
        res.writeHead(runtime.isOperational() ? 200 : 503, { "cache-control": "no-store" }).end();
        return;
      }
      if (endpoint.origin !== new URL(url).origin || endpoint.pathname !== path ||
          (req.method !== "POST" && req.method !== "OPTIONS")) {
        res.writeHead(404).end();
        return;
      }
      const response = await cell.fetch(rpcRequest(req, endpoint));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (closing || !req.complete) res.setHeader("connection", "close");
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(bytes);
    }

    server.listen({ host, port });
    await once(server, "listening");
    const address = server.address()!;
    if (typeof address === "string") throw new Error("Expected a TCP listener");
    url = "http://" + (address.family === "IPv6" ? "[" + address.address + "]" : address.address) + ":" + address.port;
    server.on("error", report);
    const alarms = startCellAlarms({ getAlarm: () => storage.getAlarm(), deliver: () => cell.alarm(), onError: report });
    // A turn can schedule its wake before the rest of its HTTP batch finishes.
    // Refresh after the synchronous transaction settles, including on rollback.
    const setAlarm = storage.setAlarm.bind(storage);
    const deleteAlarm = storage.deleteAlarm.bind(storage);
    storage.setAlarm = at => { setAlarm(at); queueMicrotask(alarms.refresh); };
    storage.deleteAlarm = () => { deleteAlarm(); queueMicrotask(alarms.refresh); };
    return {
      url,
      close() {
        return closing ??= (async () => {
          const drained = new Promise<void>(resolve => server.close(() => resolve()));
          // HTTP disconnects can precede completion of the workflow turn.
          await Promise.all([alarms.stop(), drained, ...active]);
          storage.close();
        })();
      },
    };
  } catch (error) {
    storage.close();
    throw error;
  }
}
