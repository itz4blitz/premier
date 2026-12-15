// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TransitionStore } from "../../packages/runtime/src/transition-driver.ts";
import { compileSource, harnessImport } from "../../tests/e2e/compiler/harness.ts";
import { createApprovalService } from "./approval.ts";

/** Reopen the same disposable, initially empty store for each invocation. */
export async function approvalConformance(open: () => Promise<{ store: TransitionStore; close?: () => void }>) {
  const source = readFileSync(new URL("./approval.cell.ts", import.meta.url), "utf8");
  const { mod, envelope } = await compileSource(source.replace("../../packages/core/src/index.ts", harnessImport("packages/core/src/index.ts")));
  assert.ok(mod?.Approval, JSON.stringify(envelope.diagnostics));
  const workflow = mod.Approval;
  const headers = { authorization: "Bearer fixture" };
  let now = 100;
  async function invoke<T>(fn: (app: ReturnType<typeof createApprovalService>) => Promise<T>,
    build = workflow, retainedWorkflows?: (typeof workflow)[]) {
    const connection = await open();
    try {
      return await fn(createApprovalService({
        workflow: build, retainedWorkflows, store: connection.store, now: () => now,
        async authorize(header) { return header === headers.authorization ? "demo" : null; },
      }));
    } finally { connection.close?.(); }
  }
  const origin = "https://example.invalid";
  async function park(path: string, build = workflow) {
    const start = await invoke(app => app.lambda({ requestContext: { http: { method: "POST" } }, headers,
      rawPath: path, rawQueryString: "" }), build);
    assert.equal(start.statusCode, 200);
    assert.equal(JSON.parse(start.body).phase, "waiting");
    const approve = () => invoke(app => app.azure(new Request(origin + path + "?units=4", { method: "PUT", headers })), build);
    assert.equal(JSON.parse((await approve()).body).phase, "sleeping");
    return approve;
  }

  // An earlier deadline owned by a different build occupies the first page.
  const older = { ...workflow, bundleHash: "older" };
  await park("/approval/2", older);
  now++;
  const path = "/approval/1";
  const url = origin + path;
  const approve = await park(path);
  assert.equal((await approve()).status, 409);
  assert.deepEqual(await invoke(app => app.poll()), []);
  now += 60_000;
  const first = await invoke(app => app.pollPage(1));
  assert.equal(first.outcomes.length, 1);
  assert.equal(first.outcomes[0].wake.id, "approval:demo:2");
  const blocked = first.outcomes[0].outcome;
  assert.equal(blocked.status, "rejected");
  assert.match(blocked.reason.message, /Incompatible compact workflow/);
  assert.ok(first.next);
  const saved = JSON.parse(JSON.stringify(first.next));
  const second = await invoke(app => app.pollPage(1, saved));
  assert.equal(second.outcomes.length, 1);
  assert.equal(second.outcomes[0].wake.id, "approval:demo:1");
  assert.equal(second.outcomes[0].outcome.status, "fulfilled");
  // Skipping the incompatible alarm must leave it available to its owner.
  const remaining = await invoke(app => app.poll(), workflow, [older]);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].wake.id, "approval:demo:2");
  assert.equal(remaining[0].outcome.status, "fulfilled");
  const restored = await invoke(app => app.fetch(new Request(origin + "/approval/2", { headers })), workflow, [older]);
  assert.deepEqual(await restored.json(), { phase: "completed", result: { cents: 500 } });
  let response = "";
  await invoke(app => app.express({ method: "GET", originalUrl: path, headers }, {
    status(code) { assert.equal(code, 200); }, set() {}, send(body) { response = body; },
  }));
  assert.deepEqual(JSON.parse(response), { phase: "completed", result: { cents: 500 } });
  assert.equal((await invoke(app => app.fetch(new Request(url)))).status, 403);
  assert.equal(await (await invoke(app => app.fetch(new Request(url, { headers })))).text(), response);
}
