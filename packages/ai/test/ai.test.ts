// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  DurableOp,
  PREMIER_TRACK_OP,
  premier,
  type DurableContext,
  type StandardSchemaV1,
} from "@premierdev/core";
import type { CompiledWorkflow } from "../../runtime/src/index.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { durableGenerate, type DurableGenerateOptions } from "../src/index.ts";
import {
  ConsecutiveToolErrorsError,
  DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS,
  ToolApprovalDeniedError,
  addToolApprovalResponse,
  approvalEventName,
  createToolErrorBreaker,
  durableTool,
  executeDurableTool,
  recordToolErrorOutcome,
  signToolApprovalResponse,
  verifySignedToolApprovalResponse,
  verifyToolApprovalResponse,
  type ToolApprovalKeyRing,
} from "../src/agent.ts";

/** Minimal compiled-workflow helper that runs one or more `durableGenerate` calls through `PremierCellRuntime`. */
function makeGenerateWorkflow<I = unknown, O = unknown>(
  name: string,
  calls: ReadonlyArray<{
    label: string;
    buildOpts: (input: I, prev: unknown) => DurableGenerateOptions<unknown>;
  }>,
  combine: (results: unknown[]) => O = (r) => r[r.length - 1] as O,
): CompiledWorkflow {
  const wf: CompiledWorkflow = {
    $kind: "premier.compiled",
    name,
    bundleHash: `sha256:ai-test-${name}`,
    replayPlanHash: `rplan:ai-test-${name}`,
    functionHash: `fn1:ai-test-${name}`,
    inputSlot: "input",
    exTable: [],
    meta: {
      checkpoints: calls.map((c, pc) => ({
        pc,
        kind: "DurableGenerate",
        label: c.label,
        label_kind: "explicit",
        result_slot: `r${pc}`,
        resume_pc: pc + 1,
        branch_ops: [],
        enclosing_handlers: [],
        enclosing_loops: [],
      })),
      pcMap: [
        ...calls.map((c, pc) => ({ pc, line: pc + 1, col_utf16: 0, kind: "DurableGenerate", label: c.label })),
        { pc: calls.length, line: calls.length + 1, col_utf16: 0, kind: "Return", label: null },
      ],
      slots: ["input", ...calls.map((_, i) => `r${i}`)],
      labelToPc: Object.fromEntries(calls.map((c, pc) => [c.label, pc])),
      targetLabelToPc: Object.fromEntries(calls.map((c, pc) => [c.label, pc + 1])),
    },
    step($f, ctx, $resumeVal, $hasResume) {
      if ($hasResume && $f.$resSlot) {
        $f.s[$f.$resSlot] = $resumeVal;
        $f.$resSlot = null;
      }
      if ($f.$pc < calls.length) {
        const pc = $f.$pc;
        const spec = calls[pc];
        const prev = pc > 0 ? $f.s[`r${pc - 1}`] : undefined;
        const op = durableGenerate(ctx, spec.label, spec.buildOpts($f.s.input as I, prev));
        $f.$pc = pc + 1;
        $f.$resSlot = `r${pc}`;
        return { kind: "SUSPEND", suspendKind: "DurableGenerate", label: spec.label, op, nextPc: pc + 1 };
      }
      const results = calls.map((_, i) => $f.s[`r${i}`]);
      return { kind: "RETURN", value: combine(results) };
    },
  };
  return Object.freeze(wf);
}

// --- durableGenerate ---

test("durableGenerate constructs a tracked DurableOp with defaults", () => {
  const tracked: DurableOp<unknown>[] = [];
  const fakeCtx = {
    [PREMIER_TRACK_OP](op: DurableOp<unknown>) {
      tracked.push(op);
      return op;
    },
  } as unknown as DurableContext;

  const op = durableGenerate<string>(fakeCtx, "summarize", { prompt: "hello" });
  assert.ok(op instanceof DurableOp);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0], op);
  assert.equal(op.kind, "durableGenerate");
  const payload = op.payload as Record<string, unknown>;
  assert.equal(payload.label, "summarize");
  assert.equal(payload.maxCostNanos, 500_000_000n);
  const opts = payload.opts as Record<string, unknown>;
  assert.equal(opts.model, "claude-sonnet-4-5");
  assert.equal(opts.prompt, "hello");
  assert.equal(opts.maxCostNanos, 500_000_000n);

  // Without tracker symbol on ctx, still returns the DurableOp directly.
  const untracked = durableGenerate({} as DurableContext, "plain", { model: "gpt-5", maxCostNanos: 1_000n });
  assert.ok(untracked instanceof DurableOp);
  const untrackedPayload = untracked.payload as Record<string, unknown>;
  assert.equal(untrackedPayload.maxCostNanos, 1_000n);
  assert.equal((untrackedPayload.opts as Record<string, unknown>).model, "gpt-5");
});

test("durableGenerate settles exact reported usd_nanos and falls back to maxCostNanos when omitted", async () => {
  const calls: string[] = [];
  const wf = makeGenerateWorkflow<null, [string, string]>(
    "ai-settle",
    [
      {
        label: "exact-cost",
        buildOpts: () => ({
          model: "claude-sonnet-4-5",
          prompt: "draft",
          maxCostNanos: 250_000n,
          provider: async (o) => {
            calls.push(`exact:${o.model}:${o.maxCostNanos}`);
            assert.ok(o.signal instanceof AbortSignal);
            assert.equal(typeof o.secret, "function");
            return { output: "draft-v1", costNanos: 42_500n };
          },
        }),
      },
      {
        label: "unreported-cost",
        buildOpts: () => ({
          prompt: "polish",
          maxCostNanos: 100_000n,
          provider: async () => {
            calls.push("unreported");
            return "polished-v1";
          },
        }),
      },
    ],
    (r) => r as [string, string],
  );

  const rt = await createTestRuntime({ maxBudgetNanos: 1_000_000n });
  const h = await rt.start(wf, null);
  const result = await h.result();

  assert.deepEqual(result, ["draft-v1", "polished-v1"]);
  assert.deepEqual(calls, ["exact:claude-sonnet-4-5:250000", "unreported"]);

  const ledger = rt.storage.all(
    `SELECT label, status, reserved_nanos, settled_nanos FROM _premier_ai_ledger ORDER BY created_at_ms, entry_id`,
  );
  assert.equal(ledger.length, 2);
  const byLabel = new Map(ledger.map((r) => [String(r.label), { ...r }]));
  assert.deepEqual(byLabel.get("exact-cost"), {
    label: "exact-cost",
    status: "SETTLED",
    reserved_nanos: "250000",
    settled_nanos: "42500",
  });
  assert.deepEqual(byLabel.get("unreported-cost"), {
    label: "unreported-cost",
    status: "AMBIGUOUS_ESTIMATE",
    reserved_nanos: "100000",
    settled_nanos: "100000",
  });
});

test("durableGenerate rejects invalid or exceeded usd_nanos budgets and refunds pre-flight errors", async () => {
  // 1. maxCostNanos <= 0n rejected with PREMIER_E_AI_BUDGET_INVALID
  const nonPositive = makeGenerateWorkflow("ai-non-positive", [
    {
      label: "bad-max",
      buildOpts: () => ({ maxCostNanos: 0n, provider: async () => ({ output: "never", costNanos: 1n }) }),
    },
  ]);
  const rt1 = await createTestRuntime({ maxBudgetNanos: 1_000_000n });
  const h1 = await rt1.start(nonPositive, null);
  await assert.rejects(h1.result(), (err: Error & { code?: string }) => {
    assert.equal(err.code, "PREMIER_E_AI_BUDGET_INVALID");
    return true;
  });

  // 2. Cumulative Reserve exceeds maxBudgetNanos -> PREMIER_E_AI_BUDGET_EXCEEDED without calling second provider
  let secondCalled = false;
  const overBudget = makeGenerateWorkflow("ai-over-budget", [
    {
      label: "first",
      buildOpts: () => ({
        maxCostNanos: 800n,
        provider: async () => ({ output: "ok", costNanos: 700n }),
      }),
    },
    {
      label: "second",
      buildOpts: () => ({
        maxCostNanos: 400n, // 700 + 400 = 1100 > 1000
        provider: async () => {
          secondCalled = true;
          return { output: "should-not-run", costNanos: 1n };
        },
      }),
    },
  ]);
  const rt2 = await createTestRuntime({ maxBudgetNanos: 1_000n });
  const h2 = await rt2.start(overBudget, null);
  await assert.rejects(h2.result(), (err: Error & { code?: string }) => {
    assert.equal(err.code, "PREMIER_E_AI_BUDGET_EXCEEDED");
    return true;
  });
  assert.equal(secondCalled, false);
  const ledger2 = rt2.storage.all(`SELECT label, status, settled_nanos FROM _premier_ai_ledger`).map((r) => ({ ...r }));
  assert.deepEqual(ledger2, [{ label: "first", status: "SETTLED", settled_nanos: "700" }]);

  // 3. Negative costNanos from provider -> PREMIER_E_AI_BUDGET_INVALID
  const negCost = makeGenerateWorkflow("ai-neg-cost", [
    {
      label: "neg",
      buildOpts: () => ({
        maxCostNanos: 500n,
        provider: async () => ({ output: "bad", costNanos: -10n }),
      }),
    },
  ]);
  const rt3 = await createTestRuntime({ maxBudgetNanos: 1_000n });
  const h3 = await rt3.start(negCost, null);
  await assert.rejects(h3.result(), (err: Error & { code?: string }) => {
    assert.equal(err.code, "PREMIER_E_AI_BUDGET_INVALID");
    return true;
  });

  // 4. Missing provider & mockAi -> pre-flight error refunds ledger to 0n
  const missingProvider = makeGenerateWorkflow("ai-no-provider", [
    { label: "missing", buildOpts: () => ({ maxCostNanos: 500n, prompt: "orphan" }) },
  ]);
  const rt4 = await createTestRuntime({ maxBudgetNanos: 1_000n });
  const h4 = await rt4.start(missingProvider, null);
  await assert.rejects(h4.result(), /No mockAi or provider configured/);
  const ledger4 = rt4.storage.all(`SELECT label, status, settled_nanos FROM _premier_ai_ledger`).map((r) => ({ ...r }));
  assert.deepEqual(ledger4, [{ label: "missing", status: "REFUNDED", settled_nanos: "0" }]);
});

test("durableGenerate validates and transforms output via StandardSchemaV1", async () => {
  const scoreSchema: StandardSchemaV1<unknown, { score: number; tier: string }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(value) {
        if (!value || typeof value !== "object" || typeof (value as Record<string, unknown>).score !== "number") {
          return { issues: [{ message: "expected object with numeric score" }] };
        }
        const score = (value as { score: number }).score;
        return { value: { score, tier: score >= 80 ? "high" : "low" } };
      },
    },
  };

  // Also verify premier.schema() is assignable to DurableGenerateOptions.schema.
  const coreSchema = premier.schema<{ ok: boolean }>({
    k: "object",
    p: [{ n: "ok", s: { k: "boolean" } }],
  });

  const okWf = makeGenerateWorkflow("ai-schema-ok", [
    {
      label: "score",
      buildOpts: () => ({
        maxCostNanos: 100n,
        schema: scoreSchema,
        provider: async () => ({ output: { score: 92 }, costNanos: 25n }),
      }),
    },
    {
      label: "flag",
      buildOpts: () => ({
        maxCostNanos: 100n,
        schema: coreSchema,
        provider: async () => ({ output: { ok: true }, costNanos: 10n }),
      }),
    },
  ], (r) => r);

  const rtOk = await createTestRuntime({ maxBudgetNanos: 1_000n });
  const hOk = await rtOk.start(okWf, null);
  assert.deepEqual(await hOk.result(), [{ score: 92, tier: "high" }, { ok: true }]);

  const badWf = makeGenerateWorkflow("ai-schema-bad", [
    {
      label: "bad-score",
      buildOpts: () => ({
        maxCostNanos: 100n,
        schema: scoreSchema,
        provider: async () => ({ output: { score: "not-a-number" }, costNanos: 25n }),
      }),
    },
  ]);
  const rtBad = await createTestRuntime({ maxBudgetNanos: 1_000n });
  const hBad = await rtBad.start(badWf, null);
  await assert.rejects(hBad.result(), /expected object with numeric score/);
});

// --- durableTool, HITL approvals, RBAC & circuit breaker ---

test("durableTool enforces fail-closed needsApproval when requiredRoles is set and executes with schema validation", async () => {
  const numericAmountSchema: StandardSchemaV1<{ amount: number }, { amount: number }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(raw) {
        if (!raw || typeof raw !== "object") return { issues: [{ message: "args must be object" }] };
        const n = Number((raw as Record<string, unknown>).amount);
        if (!Number.isFinite(n) || n <= 0) return { issues: [{ message: "amount must be positive" }] };
        return { value: { amount: Math.round(n) } };
      },
    },
  };

  const basic = durableTool({
    name: "quote",
    description: "Quote a price",
    inputSchema: numericAmountSchema,
    execute: (args, ctx) => ({ total: args.amount * 2, callId: ctx.toolCallId, approver: ctx.approverId }),
  });
  assert.equal(basic.$kind, "premier.ai.tool");
  assert.equal(basic.needsApproval, false);
  assert.deepEqual(basic.requiredRoles, []);
  assert.equal(Object.isFrozen(basic), true);

  const out = await executeDurableTool(basic, "tc-1", { amount: 12.6 });
  assert.deepEqual(out, { total: 26, callId: "tc-1", approver: undefined });

  await assert.rejects(
    executeDurableTool(basic, "tc-2", { amount: -5 }),
    (err: Error & { code?: string }) => err.code === "PREMIER_E_VALIDATION" && /amount must be positive/.test(err.message),
  );

  // Fail-closed: requiredRoles forces needsApproval === true even when needsApproval is explicitly false.
  const gated = durableTool({
    name: "wire-transfer",
    description: "Transfer funds",
    needsApproval: false,
    requiredRoles: ["finance", "approver"],
    execute: (args: { amount: number }, ctx) => ({ sent: args.amount, by: ctx.approverId }),
  });
  assert.equal(gated.needsApproval, true);
  assert.deepEqual(gated.requiredRoles, ["finance", "approver"]);

  await assert.rejects(
    executeDurableTool(gated, "tc-3", { amount: 500 }),
    (err: unknown) => err instanceof ToolApprovalDeniedError && err.code === "PREMIER_E_TOOL_APPROVAL_DENIED",
  );
});

test("approvalEventName formats canonical event names and rejects empty IDs", () => {
  assert.equal(approvalEventName("tc_42"), "approval:tc_42");
  assert.throws(() => approvalEventName(""), TypeError);
  assert.throws(() => approvalEventName("   "), TypeError);
});

test("verifyToolApprovalResponse enforces toolCallId, approverId, own-properties, denial reason, and RBAC roles", () => {
  const ok = addToolApprovalResponse({
    toolCallId: "tc-10",
    approved: true,
    approverId: "alice@example.com",
    roles: ["finance", "auditor"],
  });
  assert.deepEqual(
    verifyToolApprovalResponse(ok, { toolCallId: "tc-10", requiredRoles: ["auditor", "finance"] }),
    { approved: true, approverId: "alice@example.com", roles: ["finance", "auditor"] },
  );

  // Missing required role fails closed.
  const missingRole = verifyToolApprovalResponse(ok, { toolCallId: "tc-10", requiredRoles: ["finance", "cfo"] });
  assert.equal(missingRole.approved, false);
  if (!missingRole.approved) assert.match(missingRole.reason, /lacks required RBAC role "cfo"/);

  // Wrong toolCallId rejected.
  const wrongTool = verifyToolApprovalResponse(ok, { toolCallId: "tc-other" });
  assert.equal(wrongTool.approved, false);
  if (!wrongTool.approved) assert.match(wrongTool.reason, /toolCallId mismatch/);

  // Explicit rejection surfaces reason.
  const denied = verifyToolApprovalResponse(
    addToolApprovalResponse({ toolCallId: "tc-10", approved: false, approverId: "bob", roles: [], reason: "Out of policy" }),
    { toolCallId: "tc-10" },
  );
  assert.deepEqual(denied, { approved: false, reason: "Out of policy" });

  // Blank approverId rejected.
  const noApprover = verifyToolApprovalResponse(
    { toolCallId: "tc-10", approved: true, approverId: "   ", roles: ["finance"] },
    { toolCallId: "tc-10" },
  );
  assert.equal(noApprover.approved, false);

  // Prototype-inherited approval properties are rejected (strict own-property checks).
  const protoForged = Object.create({
    toolCallId: "tc-10",
    approved: true,
    approverId: "attacker",
    roles: ["finance"],
  });
  const forgedVerdict = verifyToolApprovalResponse(protoForged, { toolCallId: "tc-10", requiredRoles: ["finance"] });
  assert.equal(forgedVerdict.approved, false);

  // Non-object / array payload rejected.
  assert.equal(verifyToolApprovalResponse(null, { toolCallId: "tc-10" }).approved, false);
  assert.equal(verifyToolApprovalResponse([], { toolCallId: "tc-10" }).approved, false);
});

test("signToolApprovalResponse and verifySignedToolApprovalResponse enforce HMAC integrity, expiry, tenant/execution/tool binding, and key rotation", async () => {
  const keyRing: ToolApprovalKeyRing = {
    activeKid: "k2",
    keys: {
      k1: new Uint8Array(32).fill(0x11),
      k2: "super-secret-approval-signing-key-v2",
    },
  };
  const nowMs = 1_700_000_000_000;
  const expMs = nowMs + 60_000;

  const signed = await signToolApprovalResponse(
    {
      toolCallId: "tc-wire-1",
      approved: true,
      approverId: "cfo@acme.test",
      roles: ["approver", "finance"],
      tenantId: "tenant-acme",
      executionId: "exec-99",
      expMs,
    },
    keyRing,
  );
  assert.equal(signed.kid, "k2");
  assert.equal(typeof signed.sig, "string");

  // Valid signed approval succeeds (and passes execution through executeDurableTool).
  const valid = await verifySignedToolApprovalResponse(signed, {
    toolCallId: "tc-wire-1",
    tenantId: "tenant-acme",
    executionId: "exec-99",
    keyRing,
    requiredRoles: ["finance", "approver"],
    nowMs,
  });
  assert.deepEqual(valid, { approved: true, approverId: "cfo@acme.test", roles: ["approver", "finance"] });

  const wireTool = durableTool({
    name: "wire",
    description: "Wire funds",
    requiredRoles: ["finance"],
    execute: (args: { usd: number }, ctx) => ({ usd: args.usd, approvedBy: ctx.approverId }),
  });
  const wireRes = await executeDurableTool(
    wireTool,
    "tc-wire-1",
    { usd: 2500 },
    signed,
    { tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.deepEqual(wireRes, { usd: 2500, approvedBy: "cfo@acme.test" });

  // Role ordering is canonicalized (reordering roles does not break valid signature).
  const reorderedRoles = { ...signed, roles: ["finance", "approver"] };
  assert.equal(
    (
      await verifySignedToolApprovalResponse(reorderedRoles, {
        toolCallId: "tc-wire-1",
        tenantId: "tenant-acme",
        executionId: "exec-99",
        keyRing,
        nowMs,
      })
    ).approved,
    true,
  );

  // Tampered approverId fails HMAC check.
  const tamperedApprover = await verifySignedToolApprovalResponse(
    { ...signed, approverId: "mallory@acme.test" },
    { toolCallId: "tc-wire-1", tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.equal(tamperedApprover.approved, false);
  if (!tamperedApprover.approved) assert.match(tamperedApprover.reason, /Invalid approval HMAC signature/);

  // Tampered roles fails HMAC check.
  const tamperedRoles = await verifySignedToolApprovalResponse(
    { ...signed, roles: ["approver", "finance", "superadmin"] },
    { toolCallId: "tc-wire-1", tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.equal(tamperedRoles.approved, false);

  // Tampered / malformed signature rejected.
  const flippedChar = signed.sig![0] === "A" ? "B" : "A";
  const flippedSig = await verifySignedToolApprovalResponse(
    { ...signed, sig: flippedChar + signed.sig!.slice(1) },
    { toolCallId: "tc-wire-1", tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.equal(flippedSig.approved, false);

  const malformedSig = await verifySignedToolApprovalResponse(
    { ...signed, sig: "not+valid/base64url==" },
    { toolCallId: "tc-wire-1", tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.equal(malformedSig.approved, false);
  if (!malformedSig.approved) assert.match(malformedSig.reason, /Malformed approval signature/);

  // Expired signature rejected (including exact boundary nowMs === expMs).
  const expiredAtBoundary = await verifySignedToolApprovalResponse(signed, {
    toolCallId: "tc-wire-1",
    tenantId: "tenant-acme",
    executionId: "exec-99",
    keyRing,
    nowMs: expMs,
  });
  assert.equal(expiredAtBoundary.approved, false);
  if (!expiredAtBoundary.approved) assert.match(expiredAtBoundary.reason, /expired/i);

  // Wrong executionId, tenantId, or toolCallId binding rejected.
  const wrongExec = await verifySignedToolApprovalResponse(signed, {
    toolCallId: "tc-wire-1",
    tenantId: "tenant-acme",
    executionId: "exec-other",
    keyRing,
    nowMs,
  });
  assert.equal(wrongExec.approved, false);
  if (!wrongExec.approved) assert.match(wrongExec.reason, /tenantId\/executionId mismatch/);

  const wrongTenant = await verifySignedToolApprovalResponse(signed, {
    toolCallId: "tc-wire-1",
    tenantId: "tenant-other",
    executionId: "exec-99",
    keyRing,
    nowMs,
  });
  assert.equal(wrongTenant.approved, false);

  const wrongTool = await verifySignedToolApprovalResponse(signed, {
    toolCallId: "tc-wire-2",
    tenantId: "tenant-acme",
    executionId: "exec-99",
    keyRing,
    nowMs,
  });
  assert.equal(wrongTool.approved, false);

  // Key rotation: k1-signed token still verifies while k2 is activeKid; unknown kid fails closed.
  const signedWithK1 = await signToolApprovalResponse(
    {
      toolCallId: "tc-wire-1",
      approved: true,
      approverId: "cfo@acme.test",
      roles: ["finance"],
      tenantId: "tenant-acme",
      executionId: "exec-99",
      expMs,
    },
    { activeKid: "k1", keys: keyRing.keys },
  );
  assert.equal(
    (
      await verifySignedToolApprovalResponse(signedWithK1, {
        toolCallId: "tc-wire-1",
        tenantId: "tenant-acme",
        executionId: "exec-99",
        keyRing,
        nowMs,
      })
    ).approved,
    true,
  );

  const unknownKid = await verifySignedToolApprovalResponse(
    { ...signed, kid: "k-revoked" },
    { toolCallId: "tc-wire-1", tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
  );
  assert.equal(unknownKid.approved, false);
  if (!unknownKid.approved) assert.match(unknownKid.reason, /Unknown or empty approval signing kid/);

  // Missing active key on signToolApprovalResponse fails closed.
  await assert.rejects(
    signToolApprovalResponse(
      {
        toolCallId: "tc-wire-1",
        approved: true,
        approverId: "cfo@acme.test",
        roles: ["finance"],
        tenantId: "tenant-acme",
        executionId: "exec-99",
        expMs,
      },
      { activeKid: "missing", keys: {} },
    ),
    /PREMIER_E_APPROVAL_KEY/,
  );

  // executeDurableTool throws ToolApprovalDeniedError on tampered signed payload.
  await assert.rejects(
    executeDurableTool(
      wireTool,
      "tc-wire-1",
      { usd: 2500 },
      { ...signed, approverId: "mallory@acme.test" },
      { tenantId: "tenant-acme", executionId: "exec-99", keyRing, nowMs },
    ),
    (err: unknown) => err instanceof ToolApprovalDeniedError && err.toolCallId === "tc-wire-1",
  );
});

test("consecutive-error circuit breaker tracks streaks, resets on success, trips at cap, and fails closed on corrupt state", () => {
  assert.equal(DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS, 5);
  assert.deepEqual(createToolErrorBreaker(), { consecutiveErrors: 0, maxErrors: 5 });
  assert.deepEqual(createToolErrorBreaker(0), { consecutiveErrors: 0, maxErrors: 5 });
  assert.deepEqual(createToolErrorBreaker(Number.NaN), { consecutiveErrors: 0, maxErrors: 5 });
  assert.deepEqual(createToolErrorBreaker(3.9), { consecutiveErrors: 0, maxErrors: 3 });

  let breaker = createToolErrorBreaker(3);
  breaker = recordToolErrorOutcome(breaker, false, new Error("timeout 1"));
  assert.deepEqual(breaker, { consecutiveErrors: 1, maxErrors: 3 });
  breaker = recordToolErrorOutcome(breaker, false, "timeout 2");
  assert.deepEqual(breaker, { consecutiveErrors: 2, maxErrors: 3 });

  // A single success resets consecutiveErrors back to 0.
  breaker = recordToolErrorOutcome(breaker, true);
  assert.deepEqual(breaker, { consecutiveErrors: 0, maxErrors: 3 });

  breaker = recordToolErrorOutcome(breaker, false, "err-a");
  breaker = recordToolErrorOutcome(breaker, false, "err-b");
  assert.throws(
    () => recordToolErrorOutcome(breaker, false, new Error("err-c")),
    (err: unknown) =>
      err instanceof ConsecutiveToolErrorsError &&
      err.code === "PREMIER_E_MAX_CONSECUTIVE_TOOL_ERRORS" &&
      err.consecutiveErrors === 3 &&
      err.maxErrors === 3 &&
      /err-c/.test(err.message),
  );

  // Corrupt / non-integer state fails closed immediately.
  assert.throws(
    () => recordToolErrorOutcome({ consecutiveErrors: Number.NaN, maxErrors: 3 }, true),
    ConsecutiveToolErrorsError,
  );
  assert.throws(
    () => recordToolErrorOutcome({ consecutiveErrors: -1, maxErrors: 3 }, true),
    ConsecutiveToolErrorsError,
  );
});
