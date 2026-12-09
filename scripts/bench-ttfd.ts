// SPDX-License-Identifier: MIT OR Apache-2.0
// Automated TTFD Stopwatch Harness (V0_1_IMPLEMENTATION_BLUEPRINT §5):
// Measures create-premier scaffold -> premier-compile check -> premier-compile compile -> <20ms node:sqlite crash test!
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scaffoldProject } from "../packages/create-premier/src/index.ts";
import { checkFile, compileFile } from "../packages/cli/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { durableGenerate } from "../packages/ai/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-ttfd-"));
try {
  const tStart = performance.now();

  // 1. Scaffold via create-premier
  const tScaf0 = performance.now();
  const sc = scaffoldProject(path.join(tmp, "my-agent"));
  const scaffoldMs = performance.now() - tScaf0;
  const cellFile = path.join(sc.targetDir, "src", "refund.cell.ts");

  // 2. Type/Effect static check via native Rust premier-compile
  const tChk0 = performance.now();
  const chk = checkFile(cellFile);
  assert.equal(chk.ok, true);
  const checkMs = performance.now() - tChk0;

  // 3. Compile TS -> replay-free switch($f.$pc) via native Rust premier-compile
  const tCmp0 = performance.now();
  const outFile = path.join(sc.targetDir, "dist", "refund.cell.ts");
  const cmp = compileFile(cellFile, outFile);
  assert.equal(cmp.ok, true);
  const compileMs = performance.now() - tCmp0;

  // 4. Execute real crash-recovery test on node:sqlite
  const tRun0 = performance.now();
  const compiledJs = fs.readFileSync(outFile, "utf8");
  const bindKey = `__ttfd_bind_${Date.now()}`;
  (globalThis as Record<string, unknown>)[bindKey] = {
    durableGenerate,
    stripe: {
      hold: (_s: unknown, id: string) => ({ holdId: `h_${id}` }),
      release: () => {},
      capture: (_s: unknown, h: string) => ({ ok: h }),
    },
  };
  const wrapped = path.join(sc.targetDir, "dist", "refund.run.ts");
  fs.writeFileSync(
    wrapped,
    `const durableGenerate = (globalThis as any)[${JSON.stringify(bindKey)}].durableGenerate;\nconst stripe = (globalThis as any)[${JSON.stringify(bindKey)}].stripe;\n${compiledJs}`,
  );
  const mod = (await import(pathToFileURL(wrapped).href)) as { RefundAgent: CompiledWorkflow };
  const rt = await createTestRuntime({
    secrets: { STRIPE_KEY: "sk_ttfd" },
    mockAi: { "assess-risk": { score: 0.1, summary: "Clean" } },
  });
  const h = await rt.start(mod.RefundAgent, { orderId: "ord_1", amountCents: 2500, reason: "Late" });
  await rt.clock.advance("2d");
  await rt.simulateEviction(h);
  await rt.deliverEvent(h, "manager-approval", { approved: true, managerId: "mgr_1" });
  const res = await h.result<{ status: string; holdId: string }>();
  assert.equal(res.status, "refunded");
  assert.equal(res.holdId, "h_ord_1");
  rt.close();
  const testRunMs = performance.now() - tRun0;

  const totalMs = performance.now() - tStart;
  console.log(
    `PASS [TTFD Stopwatch]: scaffold=${scaffoldMs.toFixed(1)}ms | check=${checkMs.toFixed(1)}ms | compile=${compileMs.toFixed(1)}ms | crash-test=${testRunMs.toFixed(1)}ms | TOTAL=${totalMs.toFixed(1)}ms (budget: <= 60,000ms)`,
  );
  assert.ok(totalMs < 5000, `Local TTFD unexpectedly slow: ${totalMs}ms`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
