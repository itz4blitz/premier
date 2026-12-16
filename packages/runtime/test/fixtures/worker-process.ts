// SPDX-License-Identifier: MIT OR Apache-2.0
// One worker process for worker-kill.test.ts. It starts and signals every execution itself, so those calls die with it too.
import type { CompiledWorkflow } from "../../src/index.ts";
import { postgresStore } from "../../src/postgres.ts";
import { sqliteStore } from "../../src/sqlite.ts";
import { createWorker } from "../../src/worker.ts";
import { openPool, openProvider } from "../worker-kit.ts";

const [module, target, count] = process.argv.slice(2);
const { Flow } = await import(module) as { Flow: CompiledWorkflow };
const provider = openProvider(target);
(globalThis as Record<string, unknown>).provider = async (run: string, step: string, key: string) => {
  await new Promise(r => setTimeout(r, Math.random() * 150));
  const answer = await provider.call(run, step, key);
  await new Promise(r => setTimeout(r, Math.random() * 150));
  return answer;
};

const worker = createWorker({
  store: target.endsWith(".sqlite") ? sqliteStore(target) : postgresStore(openPool(8), { schema: target }),
  workflows: [Flow], leaseMs: 1500, pollMs: 100, concurrency: 24,
  onError: (error, id) => console.error(id, error),
});
worker.run();
const ids = Array.from({ length: Number(count) }, (_, i) => `run-${i}`).sort(() => Math.random() - 0.5);
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < ids.length) {
    const id = ids[next++];
    await worker.start(Flow, id, { id });
    await worker.deliverEvent(id, "go", id, { eventId: "go-" + id });
  }
}));
