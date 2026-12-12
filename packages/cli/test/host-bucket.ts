// SPDX-License-Identifier: MIT OR Apache-2.0
// Local conditional object store for exercising the installed workerd cluster implementation.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

export async function testBucket(file: string) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS objects (name TEXT PRIMARY KEY, data BLOB, etag TEXT, time TEXT)");
  const stats = { creates: 0, updates: 0, conflicts: 0, reads: 0, owners: new Map<string, number>() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const name = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    const row = db.prepare("SELECT * FROM objects WHERE name=?").get(name);
    const finish = (status: number, body?: Uint8Array | string) => {
      res.writeHead(status, { "content-length": body?.length ?? 0 });
      res.end(body);
    };
    if (req.method === "GET" && (url.searchParams.has("list-type") || url.searchParams.has("prefix"))) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const rows = db.prepare("SELECT * FROM objects WHERE substr(name,1,length(?))=? ORDER BY name").all(prefix, prefix);
      const keys = rows.map(r => "<Contents><Key>" + r.name + "</Key><LastModified>" + r.time +
        "</LastModified><ETag>" + r.etag + "</ETag><Size>" + (r.data as Uint8Array).length + "</Size></Contents>");
      return finish(200, "<ListBucketResult><IsTruncated>false</IsTruncated>" + keys.join("") + "</ListBucketResult>");
    }
    const expected = req.headers["if-match"];
    const absent = req.headers["if-none-match"];
    if ((expected && row?.etag !== expected) || (absent === "*" && row) || (absent && row?.etag === absent)) {
      if (req.method === "GET" || req.method === "HEAD") return finish(304);
      stats.conflicts++;
      return finish(412, "<Error><Code>PreconditionFailed</Code></Error>");
    }
    if (req.method === "PUT") {
      if (name.endsWith("/leader.json")) {
        const owner = JSON.parse(data.toString("utf8"));
        if (!expected && !absent) return finish(409);
        // A graceful release can write the outgoing epoch with no active
        // node. Keep that object in the store, but only count named owners.
        if (typeof owner.node === "string" && owner.node.length > 0) {
          stats.owners.set(owner.node, owner.epoch);
        }
      }
      const tag = '"' + createHash("sha256").update(data).digest("hex") + '"';
      db.prepare("INSERT OR REPLACE INTO objects VALUES(?,?,?,?)").run(name, data, tag, new Date().toISOString());
      if (expected) stats.updates++;
      if (absent) stats.creates++;
      res.setHeader("etag", tag);
      return finish(200);
    }
    if (req.method === "DELETE") {
      db.prepare("DELETE FROM objects WHERE name=?").run(name);
      return finish(204);
    }
    if (!row) return finish(404, "<Error><Code>NoSuchKey</Code></Error>");
    stats.reads++;
    res.setHeader("etag", String(row.etag));
    res.setHeader("last-modified", new Date(String(row.time)).toUTCString());
    finish(200, row.data as Uint8Array);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No object-store listener");
  return {
    endpoint: "http://127.0.0.1:" + addr.port, stats,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
    },
  };
}
