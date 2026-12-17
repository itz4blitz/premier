// SPDX-License-Identifier: MIT OR Apache-2.0
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { approval, stop, worker } from "./premier.ts";

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) if ((text += chunk).length > 10_000) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch { return null; }
}

// Anyone who can reach this server can approve an order. Check who is calling before you deploy something like it.
async function route(request: IncomingMessage): Promise<[status: number, body: unknown]> {
  const path = /^\/approvals(?:\/([\w-]{1,64})(\/decision)?)?$/.exec(request.url!);
  if (!path) return [404, { error: "not found" }];
  const [, id, decision] = path, { method } = request;

  if (!id && method === "GET") return [200, await worker.list({ workflow: "approval", limit: 20 })];
  if (!id && method === "POST") {
    const orderId = (await readJson(request))?.orderId;
    if (typeof orderId !== "string" || !/^[\w-]{1,64}$/.test(orderId)) return [400, { error: "orderId must be letters, digits, _ or -" }];
    // The order is the execution ID, so sending the same order again returns the first run.
    return [202, await worker.start(approval, { id: orderId }, { id: orderId })];
  }

  const run = id ? await worker.get(id) : null;
  if (id && !run) return [404, { error: "not found" }];
  if (run && !decision && method === "GET") {
    return [200, run.status === "COMPLETED" ? { ...run, result: await worker.result(run.id) } : run];
  }
  if (run && decision && method === "POST") {
    const approved = (await readJson(request))?.approved;
    if (typeof approved !== "boolean") return [400, { error: "approved must be true or false" }];
    // One event ID per order, so a double click counts once.
    const accepted = await worker.deliverEvent(run.id, "manager-approval", { approved }, { eventId: "decision" });
    return accepted ? [202, { accepted }] : [409, { error: "already decided" }];
  }
  return [405, { error: "method not allowed" }];
}

const server = createServer(async (request, response) => {
  const [status, body] = await route(request).catch((error: unknown) => {
    console.error(error);
    return [500, { error: "internal error" }] as const;
  });
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
});

worker.run();
server.listen(Number(process.env.PORT ?? 3000), () => {
  console.log(`http://localhost:${(server.address() as AddressInfo).port}/approvals`);
});

process.once("SIGTERM", () => server.close(stop));
