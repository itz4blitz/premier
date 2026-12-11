// SPDX-License-Identifier: MIT OR Apache-2.0
// Full-stack local dev server for `premier.dev`:
// - Serves built Astro + Starlight static assets (`apps/docs/dist`)
// - Routes `/api/refund/*` to the REAL compiled `RefundCell` DO over `node:sqlite`
// - Routes `/api/compile` to the REAL native Rust `premier-compile` binary

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";
import type { WorkerdDoStorageLike } from "../../../packages/runtime/src/index.ts";
import { RefundCell } from "./worker.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIST_DIR = path.join(ROOT, "apps", "docs", "dist");
const COMPILER_BIN = resolveCompilerBinary();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".pf_fragment": "application/octet-stream",
  ".pf_index": "application/octet-stream",
  ".pf_meta": "application/octet-stream",
  ".pagefind": "application/octet-stream",
};

function createLocalWorkerdStorage(): WorkerdDoStorageLike {
  const db = new DatabaseSync(":memory:");
  const kvMap = new Map<string, unknown>();
  let txDepth = 0;

  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        if (/^\s*(SELECT|WITH)/i.test(query)) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as Record<string, unknown>[];
          return { toArray: () => rows.map((r) => ({ ...r })) };
        }
        stmt.run(...(bindings as SQLInputValue[]));
        return { toArray: () => [] };
      },
    },
    kv: {
      get: (k) => kvMap.get(k),
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
    },
    setAlarm: () => {},
    transactionSync<T>(fn: () => T): T {
      if (txDepth > 0) return fn();
      txDepth++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        txDepth--;
      }
    },
  };
}

function handleCompile(source: string): { ok: boolean; ms: number; js?: string; diagnostics?: unknown[] } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-play-"));
  const srcPath = path.join(tmpDir, "input.cell.ts");
  // premier-compile writes TypeScript and refuses an --out path that is not .ts/.mts/.tsx.
  const outPath = path.join(tmpDir, "out.ts");
  fs.writeFileSync(srcPath, source, "utf8");
  const t0 = performance.now();
  try {
    const checkRaw = execFileSync(COMPILER_BIN, ["check", srcPath, "--json"], { cwd: ROOT, encoding: "utf8" });
    const parsed = JSON.parse(checkRaw) as { diagnostics?: unknown[] };
    if (parsed.diagnostics && parsed.diagnostics.length > 0) {
      return { ok: false, ms: Math.round(performance.now() - t0), diagnostics: parsed.diagnostics };
    }
    execFileSync(COMPILER_BIN, ["compile", srcPath, "--out", outPath], { cwd: ROOT, stdio: "pipe" });
    const js = fs.readFileSync(outPath, "utf8");
    return { ok: true, ms: Math.round(performance.now() - t0), js };
  } catch (err) {
    const stdout = (err as { stdout?: Buffer | string }).stdout;
    if (stdout) {
      try {
        const parsed = JSON.parse(String(stdout)) as { diagnostics?: unknown[] };
        if (parsed.diagnostics) return { ok: false, ms: Math.round(performance.now() - t0), diagnostics: parsed.diagnostics };
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      ms: Math.round(performance.now() - t0),
      diagnostics: [{ code: "PREMIER_E_COMPILE", message: err instanceof Error ? err.message : String(err) }],
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const cell = new RefundCell(
  {
    storage: createLocalWorkerdStorage(),
    blockConcurrencyWhile: async (fn) => await fn(),
  },
  { STRIPE_KEY: process.env.STRIPE_KEY ?? "sk_test_premier_live_demo_99" },
);

const PORT = Number(process.env.PORT ?? 8787);

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = (req.url ?? "/").split("?")[0];
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

    if (urlPath === "/api/compile" && req.method === "POST") {
      const payload = JSON.parse(body?.toString("utf8") || "{}") as { source?: string };
      const result = handleCompile(String(payload.source ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (urlPath.startsWith("/api/refund/")) {
      const webReq = new Request(`http://127.0.0.1:${PORT}${req.url ?? "/"}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const webRes = await cell.fetch(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      res.end(Buffer.from(await webRes.arrayBuffer()));
      return;
    }

    // Serve Astro + Starlight built static assets cleanly
    const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
    let candidate = path.join(DIST_DIR, safeRel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      candidate = path.join(candidate, "index.html");
    } else if (!fs.existsSync(candidate) && fs.existsSync(`${candidate}.html`)) {
      candidate = `${candidate}.html`;
    } else if (!fs.existsSync(candidate) && fs.existsSync(path.join(candidate, "index.html"))) {
      candidate = path.join(candidate, "index.html");
    }

    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
      fs.createReadStream(candidate).pipe(res);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found");
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`premier.dev + live RefundCell DO listening at http://127.0.0.1:${PORT}`);
});
