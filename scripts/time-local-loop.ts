// SPDX-License-Identifier: MIT OR Apache-2.0
// Local loop timer: how long the edit-to-result loop takes on this machine, in four parts:
// scaffold a project, check its workflow, compile it, and run it through a crash on node:sqlite.
// It fails if a step gives a wrong result. The times are printed for a person to read, not compared with a budget.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scaffoldProject } from "../packages/create-premier/src/index.ts";
import { checkFile, compileFile } from "../packages/cli/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-loop-"));
const times: string[] = [];
async function timed<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await run();
  times.push(`${name} ${(performance.now() - start).toFixed(0)} ms`);
  return result;
}

try {
  const start = performance.now();
  const project = await timed("scaffold", () => scaffoldProject(path.join(tmp, "my-agent")));
  const cellFile = path.join(project.targetDir, "src", "refund.cell.ts");
  const outFile = path.join(project.targetDir, "dist", "refund.cell.ts");

  await timed("check", () => assert.equal(checkFile(cellFile).ok, true));
  await timed("compile", () => assert.equal(compileFile(cellFile, outFile).ok, true));

  await timed("crash test", async () => {
    // What installing the scaffold's dependencies provides: the packages its workflow imports.
    const scope = path.join(project.targetDir, "node_modules", "@premierdev");
    fs.mkdirSync(scope, { recursive: true });
    for (const pkg of ["core", "ai"]) {
      fs.symlinkSync(path.resolve(import.meta.dirname, "..", "packages", pkg), path.join(scope, pkg), "junction");
    }
    const mod = (await import(pathToFileURL(outFile).href)) as { RefundAgent: CompiledWorkflow };
    const rt = await createTestRuntime({
      secrets: { STRIPE_KEY: "sk_loop" },
      mockAi: { "assess-risk": { score: 0.1, summary: "Clean" } },
    });
    const h = await rt.start(mod.RefundAgent, { orderId: "ord_1", amountCents: 2500, reason: "Late" });
    await rt.clock.advance("2d");
    await rt.simulateEviction(h);
    await rt.deliverEvent(h, "manager-approval", { approved: true, managerId: "mgr_1" });
    const res = await h.result<{ status: string; holdId: string }>();
    assert.equal(res.status, "refunded");
    assert.match(res.holdId, /^h_hold:ord_1:.+$/);
    rt.close();
  });

  console.log(`PASS [local loop timer]: ${times.join(", ")}; total ${(performance.now() - start).toFixed(0)} ms on this machine`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
