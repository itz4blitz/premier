// SPDX-License-Identifier: MIT OR Apache-2.0
// Live Premier demo workflows compiled by `premier-compile` into zero-replay switch($f.$pc) state machines.

import { premier } from "@premierdev/core";

export interface ApprovalDemoInput {
  orderId: string;
  amountCents: number;
  merchant?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  approver?: string;
  note?: string;
}

export interface SleepDemoInput {
  label?: string;
}

export const approvalDemo = premier.durable(
  {
    name: "approval-demo",
  },
  async (ctx, input: ApprovalDemoInput) => {
    const txId = ctx.uuid();
    const paymentKey = ctx.secret("DEMO_PAYMENT_KEY");

    const hold = await ctx.step("hold-funds", {
      retry: { maxAttempts: 3 },
      run: ({ idempotencyKey, secret }) => {
        const verified = secret(paymentKey).expose("authorize-hold").length > 0;
        return {
          holdId: `hold_${input.orderId}_${input.amountCents}`,
          amountCents: input.amountCents,
          currency: "USD",
          merchant: input.merchant ?? "Premier Cloud",
          authVerified: verified,
          idempotencyKey,
          heldAtMs: Date.now(),
        };
      },
      compensate: (held, { idempotencyKey, secret }) => ({
        action: "release-funds",
        holdId: held.holdId,
        amountCents: held.amountCents,
        authVerified: secret(paymentKey).expose("release-hold").length > 0,
        idempotencyKey,
        releasedAtMs: Date.now(),
      }),
    });

    const risk = await ctx.step("risk-check", {
      run: ({ idempotencyKey }) => {
        const dollars = input.amountCents / 100;
        const score = dollars >= 1000 ? 0.84 : dollars >= 250 ? 0.42 : 0.14;
        const tier = score >= 0.75 ? "high" : score >= 0.35 ? "elevated" : "low";
        return {
          checkId: `risk_${input.orderId}`,
          score,
          tier,
          recommendation: score >= 0.75 ? "manual-review" : "approve",
          idempotencyKey,
          checkedAtMs: Date.now(),
        };
      },
      compensate: (assessment, { idempotencyKey }) => ({
        action: "void-risk-lock",
        checkId: assessment.checkId,
        idempotencyKey,
        voidedAtMs: Date.now(),
      }),
    });

    const decision = await ctx.waitEvent<ApprovalDecision>("manager-approval", "manager-approval", {
      timeout: "1h",
    });

    if (!decision.approved) {
      throw new Error(decision.note ? `Manager declined: ${decision.note}` : "Manager declined approval");
    }

    const capture = await ctx.step("capture-funds", ({ idempotencyKey, secret }) => ({
      captureId: `cap_${input.orderId}_${input.amountCents}`,
      holdId: hold.holdId,
      amountCents: hold.amountCents,
      authVerified: secret(paymentKey).expose("capture-funds").length > 0,
      idempotencyKey,
      capturedAtMs: Date.now(),
    }));

    return {
      status: "captured" as const,
      txId,
      orderId: input.orderId,
      amountCents: hold.amountCents,
      merchant: hold.merchant,
      holdId: hold.holdId,
      captureId: capture.captureId,
      riskScore: risk.score,
      riskTier: risk.tier,
      approvedBy: decision.approver ?? "demo-reviewer",
    };
  },
);

export const sleepDemo = premier.durable(
  {
    name: "sleep-demo",
  },
  async (ctx, input: SleepDemoInput) => {
    const jobId = `job_${ctx.uuid().slice(0, 8)}`;

    const started = await ctx.step("prepare-alarm-job", ({ idempotencyKey }) => ({
      jobId,
      label: input.label ?? "3s Cloudflare DO Alarm",
      idempotencyKey,
      preparedAtMs: Date.now(),
    }));

    await ctx.sleep("edge-alarm", "3s");

    const finished = await ctx.step("finalize-alarm-job", ({ idempotencyKey }) => {
      const resumedAtMs = Date.now();
      return {
        jobId: started.jobId,
        idempotencyKey,
        resumedAtMs,
        elapsedMs: Math.max(0, resumedAtMs - started.preparedAtMs),
      };
    });

    return {
      status: "completed" as const,
      jobId: started.jobId,
      label: started.label,
      preparedAtMs: started.preparedAtMs,
      resumedAtMs: finished.resumedAtMs,
      elapsedMs: finished.elapsedMs,
    };
  },
);
