// SPDX-License-Identifier: MIT OR Apache-2.0
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { postgresStore } from "../../packages/runtime/src/postgres.ts";
import { createWorker } from "../../packages/runtime/src/worker.ts";
import { approval, type Engine, type OpenOptions } from "./engine.ts";

declare function provider(key: string, n: number): Promise<number>;

export async function open({ pool, concurrency, built }: OpenOptions): Promise<Engine> {
  const url = pathToFileURL(built.premier);
  (await import(new URL("bindings.ts", url).href)).bind(provider);
  const { Steps, Approval } = await import(url.href);
  const worker = createWorker({ store: postgresStore(pool), workflows: [Steps, Approval], concurrency });
  worker.run();
  return {
    async run(id, count) {
      await worker.start(Steps, count, { id });
      return await worker.result(id) as number;
    },
    async park(id, prior) {
      await worker.start(Approval, prior, { id });
      // The write that stores the wait also gives up the lease.
      while (!(await pool.query("SELECT 1 FROM premier.cells WHERE id = $1 AND owner IS NULL", [id])).rowCount) await delay(1);
    },
    async approve(id) {
      await worker.deliverEvent(id, "approval", approval);
      return await worker.result(id) as number;
    },
    completed: async id => (await worker.get(id))?.status === "COMPLETED",
    released: async () => {},
    close: () => worker.close(),
  };
}
