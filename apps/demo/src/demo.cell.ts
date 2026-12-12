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
        holdId: held?.holdId ?? `hold_${input.orderId}_${input.amountCents}`,
        amountCents: held?.amountCents ?? input.amountCents,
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
        checkId: assessment?.checkId ?? `risk_${input.orderId}`,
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

export interface RetryDemoInput {
  failTimes?: number;
}

/** A carrier API that fails `failTimes` attempts, retried with a durable backoff (a real DO alarm per retry). */
export const retryDemo = premier.durable(
  {
    name: "retry-demo",
  },
  async (ctx, input: RetryDemoInput) => {
    const failTimes = Math.min(3, Math.max(0, input.failTimes ?? 2));

    const labelId = `lbl_${ctx.uuid().slice(0, 8)}`;

    const label = await ctx.step("reserve-label", ({ idempotencyKey }) => ({
      labelId,
      idempotencyKey,
      reservedAtMs: Date.now(),
    }));

    const booking = await ctx.step("call-carrier-api", {
      retry: { maxAttempts: 4, backoffMs: 1500 },
      run: ({ attempt, idempotencyKey }) => {
        if (attempt <= failTimes) {
          throw new Error(`carrier 503 on attempt ${attempt}`);
        }
        return {
          trackingNo: `1Z${label.labelId.slice(4).toUpperCase()}`,
          attempt,
          idempotencyKey,
          bookedAtMs: Date.now(),
        };
      },
    });

    const notified = await ctx.step("notify-customer", ({ idempotencyKey }) => ({
      channel: "email",
      trackingNo: booking.trackingNo,
      idempotencyKey,
      sentAtMs: Date.now(),
    }));

    return {
      status: "shipped" as const,
      labelId: label.labelId,
      trackingNo: booking.trackingNo,
      attempts: booking.attempt,
      notifiedVia: notified.channel,
    };
  },
);

export interface CarrierQuote {
  carrier: string;
  cents: number;
  etaDays: number;
}

export interface FanoutDemoInput {
  weightKg?: number;
}

/** Three carrier quotes run as parallel branches (one fiber each), then the cheapest is picked. */
export const fanoutDemo = premier.durable(
  {
    name: "fanout-demo",
  },
  async (ctx, input: FanoutDemoInput) => {
    const kg = input.weightKg ?? 12;
    const quotes = await ctx.all([
      ctx.step("quote-ups", () => ({ carrier: "UPS", cents: Math.round(900 + kg * 61), etaDays: 2 })),
      ctx.step("quote-fedex", () => ({ carrier: "FedEx", cents: Math.round(780 + kg * 68), etaDays: 3 })),
      ctx.step("quote-dhl", () => ({ carrier: "DHL", cents: Math.round(1150 + kg * 49), etaDays: 4 })),
    ]);

    const best = await ctx.step("pick-cheapest", () => {
      const pick = quotes.reduce((a: CarrierQuote, b: CarrierQuote) => (b.cents < a.cents ? b : a));
      return { carrier: pick.carrier, cents: pick.cents, etaDays: pick.etaDays, compared: quotes.length };
    });

    return { status: "quoted" as const, weightKg: kg, quotes, best };
  },
);

export interface BatchDemoInput {
  count?: number;
}

/** A loop that settles one invoice per iteration with a 1s durable sleep between items; kill the isolate mid-loop and it resumes at the same $loop. */
export const batchDemo = premier.durable(
  {
    name: "batch-demo",
  },
  async (ctx, input: BatchDemoInput) => {
    const count = Math.min(8, Math.max(1, input.count ?? 5));
    let settledCents = 0;
    for (let i = 0; i < count; i++) {
      const invoice = await ctx.step("settle-invoice", ({ idempotencyKey }) => ({
        invoiceNo: `INV-${1040 + i}`,
        cents: 1900 + i * 450,
        idempotencyKey,
        settledAtMs: Date.now(),
      }));
      settledCents += invoice.cents;
      if (i < count - 1) {
        await ctx.sleep("throttle", "1s");
      }
    }
    return { status: "settled" as const, count, settledCents };
  },
);
