// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createSqliteTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

test("both runtimes reject a step changing only the final byte of a large captured event", async t => {
  const input = new Uint8Array(16 * 1024 + 3);
  const writes: number[] = [];
  const { Upload } = await load(`
    export const Upload = premier.durable({ name: "upload" }, async ctx => {
      const bytes = await ctx.waitEvent<Uint8Array>("gate", "file");
      return await ctx.step("send", () => send(bytes));
    });
  `, {
    send(bytes: Uint8Array) {
      bytes[bytes.length - 1] = 1;
      writes.push(bytes.length);
      return "sent";
    },
  });
  const rt = await createTestRuntime({ strictPurity: false });
  t.after(() => rt.close());
  const handle = await rt.start(Upload, {});
  await rt.deliverEvent(handle, "file", input);
  assert.deepEqual(writes, [input.length]);
  assert.equal(handle.status()?.status, "FAILED");
  assert.equal(handle.status()?.error?.code, "PREMIER_E221");

  const store = createSqliteTransitionStore(rt.storage);
  const worker = createTransitionWorker({ store, workflows: [Upload] });
  await worker.start("portable", Upload.name, {});
  const end = await worker.deliverEvent("portable", "event", "file", input);
  assert.deepEqual(writes, [input.length, input.length]);
  assert.equal(end.phase, "failed");
  assert.equal(end.failure, "step");
  assert.equal(end.alarmAtMs, null);
  assert.equal(input.at(-1), 0);
});
