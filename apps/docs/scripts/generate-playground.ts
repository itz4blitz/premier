// SPDX-License-Identifier: MIT OR Apache-2.0
// Compiles the examples shown on /compiler-examples with the real compiler binary and writes src/data/playground.json.
// Run from anywhere: node apps/docs/scripts/generate-playground.ts
// With --check it writes nothing and exits 1 when the committed JSON differs from what the compiler produces now.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileFile } from "../../../packages/cli/src/index.ts";

interface Example {
  id: string;
  title: string;
  blurb: string;
  /** "ok", or the diagnostic code the compiler must report for this source. */
  expect: string;
  source: string;
}

const EXAMPLES: Example[] = [
  {
    id: "refund",
    title: "Refund workflow",
    blurb: "The payment adapter supplies hold, release and capture. Find the saved hold in the generated frame, then follow the switch to the approval decision.",
    expect: "ok",
    source: `import { premier } from "@premierdev/core";
import { payments } from "./payments.ts";

export const Refund = premier.durable(
  { name: "refund" },
  async (ctx, order: { id: string }) => {
    const hold = await ctx.step("hold", {
      run: ({ idempotencyKey }) =>
        payments.hold(order.id, idempotencyKey),
      compensate: (receipt, { idempotencyKey }) =>
        payments.release(order.id, receipt?.id, idempotencyKey),
    });

    const decision = await ctx.waitEvent<{ approved: boolean }>(
      "approve", "manager-approval", { timeout: "7d" },
    );
    if (!decision.approved) throw new Error("Declined");

    return await ctx.step("capture", ({ idempotencyKey }) =>
      payments.capture(hold.id, idempotencyKey),
    );
  },
);
`,
  },
  {
    id: "secret",
    title: "Secret held across a sleep",
    blurb: "An exposed secret value would have to be written into the checkpoint, so the compiler refuses it.",
    expect: "PREMIER_E301",
    source: `import { premier } from "@premierdev/core";

export const BadSecret = premier.durable({ name: "bad-secret" }, async (ctx) => {
  const raw = ctx.secret("STRIPE_KEY").expose("oops");
  await ctx.sleep("wait", "1m");
  return raw;
});
`,
  },
  {
    id: "mutate",
    title: "Step that mutates an outer variable",
    blurb: "A step's effect on workflow state has to be its return value, because only that is checkpointed.",
    expect: "PREMIER_E231",
    source: `import { premier } from "@premierdev/core";

export const BadMutate = premier.durable({ name: "bad-mutate" }, async (ctx) => {
  const items: number[] = [];
  await ctx.step("add", () => {
    items.push(1);
    return true;
  });
  return items;
});
`,
  },
  {
    id: "sql",
    title: "SQL statement outside the allowed set",
    blurb: "Constant SQL inside a ctx.mutate callback is parsed. Only a single SELECT, INSERT, UPDATE, DELETE, CREATE TABLE, CREATE INDEX or DROP INDEX passes.",
    expect: "PREMIER_E506",
    source: `import { premier } from "@premierdev/core";

export const BadSql = premier.durable({ name: "bad-sql" }, async (ctx) => {
  await ctx.mutate("bump", (db) => db.exec("PRAGMA user_version = 7"));
  return true;
});
`,
  },
  {
    id: "wait-in-branch",
    title: "Sleep inside ctx.all",
    blurb: "A timer and a step run as separate branches. The join waits for both, even across a restart.",
    expect: "ok",
    source: `import { premier } from "@premierdev/core";

export const ParallelWait = premier.durable({ name: "parallel-wait" }, async (ctx) => {
  await ctx.all([ctx.sleep("nap", "1m"), ctx.step("work", () => 1)]);
  return true;
});
`,
  },
  {
    id: "clock",
    title: "Date.now() in a workflow",
    blurb: "The wall clock gives a different answer after a restart. Use await ctx.now(), which is recorded once.",
    expect: "PREMIER_E243",
    source: `import { premier } from "@premierdev/core";

export const BadClock = premier.durable({ name: "bad-clock" }, async (ctx) => {
  const startedAt = Date.now();
  await ctx.sleep("wait", "1m");
  return startedAt;
});
`,
  },
];

interface RawDiagnostic {
  code: string;
  message: string;
  severity?: string;
  start?: { line: number; col_utf16: number };
  suggested_fix?: string | null;
}

const outFile = path.resolve(import.meta.dirname, "..", "src", "data", "playground.json");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-playground-"));
const examples = EXAMPLES.map((ex) => {
  const file = path.join(tmp, `${ex.id}.cell.ts`);
  fs.writeFileSync(file, ex.source);
  const env = compileFile(file);
  const diagnostics = (env.diagnostics as RawDiagnostic[]).map((d) => ({
    code: d.code,
    severity: d.severity ?? "error",
    // the compiler's JSON positions are zero-based; the page shows them one-based, as the CLI's plain output does
    line: (d.start?.line ?? 0) + 1,
    column: (d.start?.col_utf16 ?? 0) + 1,
    message: d.message,
    fix: d.suggested_fix ?? null,
  }));
  const got = env.ok ? "ok" : diagnostics.map((d) => d.code).join(",");
  if (ex.expect === "ok" ? !env.ok : !diagnostics.some((d) => d.code === ex.expect)) {
    throw new Error(`example ${ex.id}: expected ${ex.expect}, the compiler reported ${got}`);
  }
  const compiled = env.ok ? String((env.data as { jsCode?: unknown }).jsCode ?? "") : null;
  if (env.ok && !compiled) throw new Error(`example ${ex.id}: compiled but returned no code`);
  return { id: ex.id, title: ex.title, blurb: ex.blurb, source: ex.source, ok: env.ok, exitCode: env.exitCode, compiled, diagnostics };
});
fs.rmSync(tmp, { recursive: true, force: true });

const json = JSON.stringify({ generatedBy: "apps/docs/scripts/generate-playground.ts", examples }, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (!fs.existsSync(outFile) || fs.readFileSync(outFile, "utf8").replaceAll("\r\n", "\n") !== json) {
    console.error("src/data/playground.json is stale: run node apps/docs/scripts/generate-playground.ts");
    process.exit(1);
  }
  console.log(`playground.json matches the compiler (${examples.length} examples)`);
} else {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, json);
  console.log(`wrote ${examples.length} examples to ${outFile}`);
}
