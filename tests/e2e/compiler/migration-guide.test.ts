// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "./harness.ts";

test("the migration guide survives a crash after provider success and a separate eviction during the wait", async (t) => {
  const guide = readFileSync(new URL("../../../apps/docs/src/content/docs/docs/migrating-a-job.mdx", import.meta.url), "utf8");
  const source = guide.match(/```ts title="src\/ticket.cell.ts"\r?\n([\s\S]*?)```/u)?.[1];
  assert.ok(source, "expected a compilable ticket workflow in the migration guide");
  const { mod, envelope, outPath } = await compileSource(source, {
    // The compiler harness creates its scratch module outside this checkout.
    "node_modules/@premierdev/core/package.json": JSON.stringify({ type: "module", exports: "./index.js" }),
    "node_modules/@premierdev/core/index.js": `export * from "${new URL("../../../packages/core/src/index.ts", import.meta.url).href}";`,
    "provider.ts": `
      export const keys: string[] = [];
      export const tickets = new Map<string, string>();
      export async function openTicket(order: string, key: string): Promise<string> {
        keys.push(key);
        if (!tickets.has(key)) tickets.set(key, "ticket-" + order);
        return tickets.get(key)!;
      }
    `,
  });
  assert.ok(mod?.TicketJob, JSON.stringify(envelope.diagnostics));
  const provider = await import(new URL("./provider.ts", pathToFileURL(outPath)).href);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  rt.setCrashHook("after-run:open", () => {
    throw Object.assign(new Error("lost response"), { code: "INJECTED_CRASH" });
  });
  const job = await rt.start(mod.TicketJob, { orderId: "42" }, { executionId: "ticket-42" });
  assert.equal(provider.keys.length, 1);
  await rt.simulateEviction(job);
  assert.equal(provider.keys.length, 2);
  assert.ok(provider.keys[0]);
  assert.equal(provider.keys[0], provider.keys[1]);
  assert.equal(provider.tickets.size, 1);
  await rt.simulateEviction(job);
  assert.equal(await rt.deliverEvent(job, "ticket-closed", { resolution: "shipped" }), true);
  assert.deepEqual(await job.result(), { ticketId: "ticket-42", resolution: "shipped" });
  assert.equal(provider.keys.length, 2);
});
