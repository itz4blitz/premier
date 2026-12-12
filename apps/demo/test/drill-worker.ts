// SPDX-License-Identifier: MIT OR Apache-2.0
// Isolated synthetic fixture only. Never bind these classes to production namespaces.
import { DurableObject, type DurableObjectNamespace } from "cloudflare:workers";
import { DemoCell, type DemoEnv } from "../src/worker.ts";
import { LimiterEngine, createWorkerdStorageAdapter } from "@premierdev/runtime";

interface Env extends DemoEnv {
  DRILL_DIGEST: string;
  RECEIPTS: DurableObjectNamespace;
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
}

// Outside the rewind domain. The same key can never record a second synthetic effect.
export class Receipts extends DurableObject<Env> {
  override async fetch(request: Request) {
    const key = await request.text();
    const kv = this.ctx.storage.kv!;
    const existing = kv.get(key);
    if (request.method === "PUT" && !existing) kv.put(key, crypto.randomUUID());
    return Response.json({ receipt: kv.get(key) ?? null, duplicate: !!existing });
  }
}

// Only the tables populated by a single parked approval. Metadata, schema, code and
// credentials come from the destination deployment. This is not a general SQL importer.
const tables = ["executions", "fibers", "steps", "compensations", "timers", "generations", "idempotency", "events"];
type Image = Record<string, Record<string, unknown>[]>;

export class DrillCell extends DemoCell {
  // A separate cell shares one queue between two saturated tenants. Rebuild
  // the limiter for each request so its in-memory sequence cannot carry over.
  private grants() {
    const kv = this.ctx.storage.kv!;
    const limiter = new LimiterEngine({
      storage: createWorkerdStorageAdapter(this.ctx.storage),
      clock: { now: Date.now }, syncAlarm() {},
      deliverLimiterEvent() { throw Error("Unexpected callback"); },
    });
    const key = "pool";
    const acquire = (tenantId: string) => limiter.acquirePermit({
      key, tenantId, maxConcurrent: 1, leaseTtl: "1m", weight: tenantId === "fast" ? 3 : 1,
      queue: { maxDepth: 16, maxDepthPerTenant: 8, waitTimeout: "1m" },
    });
    let lease = String(kv.get("holder") ?? "");
    if (!lease) {
      lease = acquire("holder").leaseId!;
      for (const tenant of ["fast", "regular"]) {
        for (let i = 0; i < 8; i++) if (!acquire(tenant).queued) throw Error("Early rejection");
        if (acquire(tenant).reason !== "queue_full") throw Error("Tenant cap ignored");
      }
    }
    const grants: string[] = [];
    for (let i = 0; i < 20; i++) {
      const next = limiter.releasePermit(key, lease).promoted!;
      grants.push(next.tenantId);
      if (!acquire(next.tenantId).queued) throw Error("Refill rejected");
      lease = next.leaseId;
    }
    kv.put("holder", lease);
    return Response.json(grants);
  }

  override async alarm() {
    if (!this.ctx.storage.kv!.get("sealed")) await super.alarm();
  }

  override async fetch(request: Request) {
    const { sql, kv } = this.ctx.storage;
    const path = new URL(request.url).pathname;
    if (kv!.get("sealed")) return new Response("fenced", { status: 409 });
    if (path === "/grants") return this.grants();
    if (path === "/backup") {
      const image = this.ctx.storage.transactionSync(() => {
        kv!.put("sealed", true);
        return Object.fromEntries(tables.map(name => [name, sql.exec("SELECT * FROM _premier_" + name).toArray()]));
      });
      const alarm = await this.ctx.storage.getAlarm();
      await this.ctx.storage.deleteAlarm();
      return new Response(JSON.stringify({ image, alarm }, (_, v) => v instanceof ArrayBuffer ? { bytes: Array.from(new Uint8Array(v)) } : v));
    }
    if (path === "/restore") {
      const { image, alarm } = JSON.parse(await request.text(), (_, v) =>
        v && Array.isArray(v.bytes) ? new Uint8Array(v.bytes).buffer : v) as { image: Image; alarm: number | null };
      const restored = this.ctx.storage.transactionSync(() => {
        if (sql.exec("SELECT 1 FROM _premier_executions LIMIT 1").toArray().length) {
          return new Response("destination occupied", { status: 409 });
        }
        for (const name of tables) {
          for (const row of image[name]) {
            const columns = Object.keys(row);
            if (!columns.every(k => /^[a-z_][a-z_0-9]*$/.test(k))) throw Error("Invalid column");
            sql.exec("INSERT INTO _premier_" + name + " (" + columns.join(",") + ") VALUES (" +
              columns.map(() => "?").join(",") + ")", ...Object.values(row));
          }
        }
        return Response.json({ restored: image.executions.length });
      });
      if (restored.ok && alarm !== null) await this.ctx.storage.setAlarm(alarm);
      return restored;
    }
    return super.fetch(request);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (request.method !== "POST" || !env.DRILL_DIGEST ||
        await digest(request.headers.get("authorization") ?? "") !== env.DRILL_DIGEST) {
      return new Response(null, { status: 403 });
    }
    const { pathname } = new URL(request.url);
    const session = request.headers.get("x-drill-cell") ?? "";
    if (!/^[a-z0-9-]{1,48}$/.test(session)) return new Response(null, { status: 400 });
    const receipt = env.RECEIPTS.get(env.RECEIPTS.idFromName(session.split("-")[0]));
    const record = async (key: string, method = "PUT") => {
      const response = await receipt.fetch("https://fixture/receipt", { method, body: key });
      if (!response.ok) throw Error("Missing provider response");
      return await response.json() as { receipt: string | null; duplicate: boolean };
    };
    const cell = env.DEMO_CELL.get(env.DEMO_CELL.idFromName(session));
    const body = await request.text();
    if (pathname === "/grants" && session.endsWith("-pool")) return cell.fetch("https://fixture/grants");
    if (pathname === "/backup") {
      if (!session.endsWith("-source")) return new Response(null, { status: 400 });
      const response = await cell.fetch("https://fixture/backup");
      if (!response.ok) return response;
      const image = await response.text();
      await record(session + await digest(image));
      return new Response(image);
    }
    if (pathname === "/restore") {
      if (!session.endsWith("-target") ||
          !(await record(session.replace(/-target$/, "-source") + await digest(body), "POST")).receipt) {
        return new Response("unverified backup", { status: 409 });
      }
      const { image } = JSON.parse(body) as { image: Image };
      const hold = image.steps.find(s => String(s.step_key).endsWith("hold-funds"));
      if (!hold || !(await record(String(hold.idempotency_key), "POST")).receipt) {
        return new Response("unconfirmed hold", { status: 409 });
      }
      return cell.fetch("https://fixture/restore", { method: "POST", body });
    }
    if (pathname !== "/start" && pathname !== "/event") return new Response(null, { status: 404 });
    const response = await cell.fetch("https://fixture/api" + pathname, { method: "POST", body });
    if (!response.ok) return response;
    const data = await response.json() as any;
    const steps = data.inspect.tables.steps;
    const keys = steps.map((s: any) => s.idempotency_key);
    const start = performance.now();
    const hold = await record(keys[0], pathname === "/start" ? "PUT" : "POST");
    return Response.json({
      session: data.sessionId, id: data.executionId, plan: data.inspect.tables.executions[0].replay_plan_hash,
      status: data.snapshot.status, wait: data.snapshot.waitKind, result: data.snapshot.result,
      keys, once: steps.every((s: any) => s.runs === 1 && s.attempts === 1 && s.status === "COMPLETED"),
      rollback: data.inspect.tables.compensations.filter((c: any) => c.status === "EXECUTED").map((c: any) => c.label),
      hold, providerMs: performance.now() - start,
    });
  },
};
