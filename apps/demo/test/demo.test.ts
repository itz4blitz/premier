// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end real `workerd` (Miniflare) + `@cloudflare/config` validation tests for apps/demo (demo.premier.dev).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { approvalDemo as originalApproval } from "../src/generated/demo.20466bb.compiled.ts";
import { approvalDemo as releasedApproval } from "../src/generated/demo.20ccad5.compiled.ts";
import { approvalDemo } from "../src/generated/demo.compiled.ts";

const DEMO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function demoOptions(previous?: string) {
  const bundle = await build({
    entryPoints: [path.join(DEMO_DIR, "src", "worker.ts")],
    plugins: previous ? [{
      name: "previous-demo",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/generated\/demo\.compiled\.ts$/ }, () => ({
          path: path.join(DEMO_DIR, "src", "generated", `demo.${previous}.compiled.ts`),
        }));
      },
    }] : [],
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*", "cloudflare:*"],
    write: false,
    logLevel: "silent",
  });
  return convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    durableObjects: { DEMO_CELL: { className: "DemoCell", useSQLite: true } },
    bindings: { DEMO_PAYMENT_KEY: "sk_test_demo_workerd_99" },
  });
}

async function createDemoMiniflare(): Promise<Miniflare> {
  return new Miniflare(await demoOptions());
}

// Run the served script with controllable network replies and clocks. A write to
// appBody.innerHTML discards the focused input, even if the markup is identical.
async function openDemoPage(html: string, run: Record<string, any>, editedSource?: string) {
  class Element extends EventTarget {
    disabled = false;
    value = "";
    reportValidity() { return true; }
    writes = 0;
    markup = "";
    style = {};
    textContent = "";
    classList = { toggle() {}, remove() {} };
    set innerHTML(value: string) { this.markup = value; this.writes++; }
  }
  const elements = new Map<string, Element>();
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const modes = ["retry", "fanout"].map(mode => Object.assign(new Element(), { dataset: { mode } }));
  const timers = new Set<() => void | Promise<void>>();
  const timeouts = new Set<() => void>();
  const compiledSources: string[] = [];
  const network = {
    starts: 0,
    lastStart: null as Record<string, unknown> | null,
    inspect: Promise.resolve(run),
    start: Promise.resolve(run),
    event: Promise.resolve(run),
  };
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  runInNewContext(script, {
    location: new URL("https://demo.premier.dev/?s=test&run=" + run.executionId),
    history: { replaceState() {} }, sessionStorage: { setItem() {} }, URLSearchParams, performance,
    localStorage: { getItem: (key: string) => key === "pm_edit_approval" ? editedSource ?? null : null },
    TextEncoder,
    Worker: class {
      postMessage(request: { source: string }) { compiledSources.push(request.source); }
    },
    setTimeout(fn: () => void) { timeouts.add(fn); return fn; },
    clearTimeout(fn: () => void) { timeouts.delete(fn); },
    document: {
      getElementById: byId, querySelectorAll: (s: string) => s === ".seg-btn" ? modes : [],
      createElement: () => new Element(), head: { appendChild() {} },
    },
    setInterval(fn: () => void | Promise<void>) { timers.add(fn); return fn; },
    clearInterval(fn: () => void) { timers.delete(fn); },
    fetch: async (url: string, options?: RequestInit) => {
      const name = url.split("?")[0].slice(5);
      if (name === "start") {
        network.starts++;
        network.lastStart = JSON.parse(String(options?.body));
      }
      const result = name === "executions" ? { executions: [] } : await network[name as "start" | "inspect" | "event"];
      return { ok: !result.error, status: result.error ? 404 : 200, json: () => result };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { body: byId("appBody"), byId, modes, network, timers, timeouts, compiledSources };
}

test("demo controls stay attached during waits and follow the selected execution", async (t) => {
  const mf = await createDemoMiniflare();
  t.after(() => mf.dispose());
  const html = await (await mf.dispatchFetch("https://demo.premier.dev/")).text();
  const post = async (path: string, body: Record<string, unknown>) =>
    (await mf.dispatchFetch("https://demo.premier.dev/api/" + path, {
      method: "POST", body: JSON.stringify({ sessionId: "test", ...body }),
    })).json() as Promise<Record<string, any>>;
  const approval = await post("start", { kind: "approval", amountCents: 2133 });
  const approved = await post("event", { executionId: approval.executionId, approved: true });
  const retry = await post("start", { kind: "retry", failTimes: 3 });

  await t.test("a manager deadline does not run a countdown or interrupt editing", async () => {
    const page = await openDemoPage(html, approval);
    assert.match(page.body.markup, /Approve \$21\.33/);
    assert.equal(page.timers.size, 1);
    const writes = page.body.writes;
    for (const tick of page.timers) await tick();
    assert.equal(page.body.writes, writes);
    page.network.inspect = Promise.resolve(approved);
    for (const tick of page.timers) await tick();
    assert.match(page.body.markup, /Refund captured/);
    assert.equal(page.timers.size, 0);
  });

  await t.test("a stale inspect cannot reopen an approval after a local decision", async () => {
    const page = await openDemoPage(html, approval);
    const old = Promise.withResolvers<typeof approval>();
    page.network.inspect = old.promise;
    const polling = Promise.all([...page.timers].map(tick => tick()));
    page.network.event = Promise.resolve(approved);
    page.byId("btnApprove").dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    old.resolve(approval);
    await polling;
    assert.match(page.body.markup, /Refund captured/);
  });

  await t.test("edited source stays in the compiler Worker and New Run sends only the typed refund and session", async () => {
    const edit = "const localOnly = 'private edit';";
    const page = await openDemoPage(html, approval, edit);
    // Fire the editor debounce, leaving the compiler response outstanding.
    for (const fn of [...page.timeouts]) fn();
    assert.deepEqual(page.compiledSources, [edit]);
    assert.equal(page.network.starts, 0);
    page.byId("amtInput").value = "15.08";
    page.byId("btnNewRun").dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.network.starts, 1);
    assert.deepEqual(page.network.lastStart, { kind: "approval", amountCents: 1508, sessionId: "test" });
  });

  await t.test("a second click during start cannot relabel a retry as a quote", async () => {
    const page = await openDemoPage(html, approval);
    page.network.start = Promise.resolve(retry);
    for (const mode of page.modes) mode.dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(page.body.markup, /Call carrier API/);
  });

  await t.test("reopening a parked retry restores its setting and ticks in place", async () => {
    const page = await openDemoPage(html, retry);
    assert.match(page.body.markup, /tier-btn active" data-opt="failTimes" data-val="3"/);
    const writes = page.body.writes;
    for (const tick of [...page.timers]) await tick();
    assert.equal(page.body.writes, writes);
  });

  await t.test("a missing execution stops the countdown and offers a manual refresh", async () => {
    const page = await openDemoPage(html, retry);
    page.network.inspect = Promise.resolve({ error: "Execution not found" });
    for (const tick of [...page.timers]) await tick();
    assert.equal(page.timers.size, 0);
    assert.match(page.byId("sqlBody").markup, /Execution not found/);
    assert.match(page.byId("sqlBody").markup, /Inspect SQLite/);
    page.network.inspect = Promise.resolve(retry);
    page.byId("btnRefresh").dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(page.timers.size > 0);
  });

  await t.test("a broken link never starts an unrelated refund", async () => {
    const page = await openDemoPage(html, { executionId: "missing", error: "Execution not found" });
    assert.equal(page.network.starts, 0);
    assert.match(page.body.markup, /Execution not found/);
    assert.doesNotMatch(page.body.markup, /Manager Approval Required/);
    assert.equal(page.byId("btnShare").disabled, true);
  });
});

for (const [buildId, previousApproval] of [["20466bb", originalApproval], ["20ccad5", releasedApproval]] as const) {
  test(`workerd: cold upgrade resumes a ${buildId} approval while new starts use the current build`, async () => {
    const mf = new Miniflare(await demoOptions(buildId));
    const post = async (route: string, body: Record<string, unknown>) => {
      const response = await mf.dispatchFetch(`https://demo.premier.dev/api/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "upgrade_approval", ...body }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Record<string, any>;
    };
    try {
      assert.notEqual(previousApproval.replayPlanHash, approvalDemo.replayPlanHash);
      const parked = await post("start", { kind: "approval", amountCents: 19800 });
      assert.equal(parked.snapshot.waitKind, "WaitEvent");
      assert.equal(parked.inspect.tables.executions[0].replay_plan_hash, previousApproval.replayPlanHash);

      await mf.setOptions(await demoOptions());
      const resumed = await post("event", { executionId: parked.executionId, approved: true });
      assert.equal(resumed.inspect.isolate.coldStart, true);
      assert.equal(resumed.snapshot.status, "COMPLETED");
      assert.equal(resumed.snapshot.result.status, "captured");
      assert.equal(resumed.snapshot.result.amountCents, 19800);
      assert.equal(resumed.inspect.tables.executions[0].replay_plan_hash, previousApproval.replayPlanHash);
      assert.equal(resumed.inspect.tables.steps.length, 3);

      const fresh = await post("start", { kind: "approval" });
      assert.equal(fresh.inspect.tables.executions[0].replay_plan_hash, approvalDemo.replayPlanHash);
    } finally {
      await mf.dispose();
    }
  });
}

test("apps/demo/cloudflare.config.ts validates against @cloudflare/config (cf 1.0)", async () => {
  const cfPkgDir = fs.realpathSync(path.join(DEMO_DIR, "node_modules", "cf"));
  const configEntry = pathToFileURL(path.join(cfPkgDir, "..", "@cloudflare", "config", "dist", "index.mjs")).href;
  const { loadAndParseConfig } = (await import(configEntry)) as {
    loadAndParseConfig(file: string, ctx: { mode: string }): Promise<{ config: { worker: Record<string, any> } }>;
  };

  const { worker } = (await loadAndParseConfig(path.join(DEMO_DIR, "cloudflare.config.ts"), { mode: "production" })).config;

  assert.equal(worker.name, "premier-demo");
  assert.deepEqual(worker.domains, ["demo.premier.dev"]);
  assert.equal(worker.compatibilityDate, "2026-12-08");
  assert.ok(worker.compatibilityFlags.includes("nodejs_compat"));
  assert.ok(worker.compatibilityFlags.includes("webcrypto_modern_algorithms"));
  assert.equal(path.resolve(worker.entrypoint), path.join(DEMO_DIR, "src", "worker.ts"));
  assert.equal(worker.exports.DemoCell.storage, "sqlite");
  assert.equal(worker.env.DEMO_CELL.worker, "premier-demo");
  assert.equal(worker.env.DEMO_CELL.exportName, "DemoCell");
  assert.equal(worker.observability.enabled, true);
});

test("workerd: GET /, approvalDemo approve + decline LIFO rollback + cancel, and 3s real DO alarm sleepDemo", { timeout: 120_000 }, async () => {
  const mf = await createDemoMiniflare();

  const postJson = async (pathname: string, body: unknown) => {
    const res = await mf.dispatchFetch(`https://demo.premier.dev${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, any>;
    return { status: res.status, data };
  };

  const getJson = async (pathname: string) => {
    const res = await mf.dispatchFetch(`https://demo.premier.dev${pathname}`);
    const data = (await res.json()) as Record<string, any>;
    return { status: res.status, data };
  };

  try {
    // 1. GET / returns 200 HTML matching premier.dev styling
    const homeRes = await mf.dispatchFetch("https://demo.premier.dev/");
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get("content-type") ?? "", /text\/html/i);
    const html = await homeRes.text();
    assert.ok(html.includes("#09090b"));
    assert.ok(html.includes("#7c6bff"));
    assert.ok(html.includes("Start Approval Workflow"));
    assert.ok(html.includes("Start 3s Real Alarm Workflow"));
    // Playground editor: pinned Monaco build, real workflow source as templates, @premierdev/core types for IntelliSense.
    assert.ok(html.includes("monaco-editor@0.52.2/min/vs"));
    assert.ok(html.includes("export const retryDemo = premier.durable("));
    assert.ok(html.includes("interface DurableContext"));
    assert.ok(!html.includes("</script>\",") && html.split("</script>").length === 2, "inline JSON must not close the script tag");

    // 2. approvalDemo: start -> parks at waitEvent -> inspect SQLite rows + frame bytes -> approve -> COMPLETED
    const approveSession = "test_approve_1";
    const started = await postJson("/api/start", {
      kind: "approval",
      sessionId: approveSession,
      amountCents: 49000,
    });
    assert.equal(started.status, 200);
    assert.equal(typeof started.data.executionId, "string");
    assert.equal(typeof started.data.turnMs, "number");
    assert.ok(started.data.turnMs >= 0);
    assert.equal(started.data.snapshot.status, "RUNNING");
    assert.equal(started.data.snapshot.waitKind, "WaitEvent");
    assert.equal(started.data.inspect.frame.$pc, 3);
    assert.equal(started.data.inspect.frame.$loop, 0);
    assert.ok(started.data.inspect.frame.frameCdeBytes > 0, "frame_cde BLOB must be non-empty");
    assert.ok(started.data.inspect.frame.liveSlotKeys.includes("hold"));
    assert.ok(started.data.inspect.frame.liveSlotKeys.includes("risk"));
    assert.equal(started.data.inspect.tables.steps.length, 2, "hold-funds + risk-check committed");
    assert.equal(started.data.inspect.tables.compensations.length, 2, "2 pending saga compensations registered");
    assert.equal(started.data.inspect.tables.compensations[0].status, "PENDING");

    // Direct GET /api/inspect verifies warm DO inspect latency & real SQLite rows
    const inspected = await getJson(
      `/api/inspect?sessionId=${encodeURIComponent(approveSession)}&executionId=${encodeURIComponent(started.data.executionId)}`,
    );
    assert.equal(inspected.status, 200);
    assert.equal(typeof inspected.data.inspect.inspectMs, "number");
    assert.equal(inspected.data.inspect.isolate.warm, true);
    assert.equal(inspected.data.inspect.tables.executions.length, 1);
    assert.equal(inspected.data.inspect.tables.fibers.length, 1);
    assert.equal(inspected.data.inspect.tables.steps.length, 2);
    assert.equal(inspected.data.inspect.tables.compensations.length, 2);
    assert.ok(Array.isArray(inspected.data.inspect.tables.timers));

    // Deliver approval -> capture-funds -> COMPLETED
    const approved = await postJson("/api/event", {
      sessionId: approveSession,
      executionId: started.data.executionId,
      approved: true,
    });
    assert.equal(approved.status, 200);
    assert.equal(typeof approved.data.resumeMs, "number");
    assert.ok(approved.data.resumeMs >= 0);
    assert.equal(approved.data.snapshot.status, "COMPLETED");
    assert.equal(approved.data.snapshot.wakeCount, 2);
    assert.equal(approved.data.snapshot.result.status, "captured");
    assert.equal(approved.data.snapshot.result.amountCents, 49000);
    assert.equal(approved.data.inspect.tables.steps.length, 3, "hold-funds + risk-check + capture-funds");

    // 3. Second approvalDemo run: decline -> LIFO saga compensation!
    const declineSession = "test_decline_1";
    const started2 = await postJson("/api/start", {
      kind: "approval",
      sessionId: declineSession,
      amountCents: 125000,
    });
    assert.equal(started2.status, 200);
    assert.equal(started2.data.snapshot.waitKind, "WaitEvent");

    const declined = await postJson("/api/event", {
      sessionId: declineSession,
      executionId: started2.data.executionId,
      approved: false,
    });
    assert.equal(declined.status, 200);
    assert.equal(typeof declined.data.resumeMs, "number");
    assert.equal(declined.data.snapshot.status, "FAILED");
    assert.match(declined.data.snapshot.error?.message ?? "", /Manager declined/i);
    const comps = declined.data.inspect.tables.compensations as Array<{ comp_seq: number; label: string; status: string }>;
    assert.equal(comps.length, 2);
    // Ordered DESC by comp_seq (LIFO): risk-check unwound first, then hold-funds
    assert.ok(comps[0].comp_seq > comps[1].comp_seq, "compensations inspected in LIFO comp_seq DESC order");
    assert.equal(comps[0].label, "compensate:risk-check");
    assert.equal(comps[1].label, "compensate:hold-funds");
    assert.ok(comps.every((c) => c.status === "EXECUTED"), "every registered saga compensation must be EXECUTED");

    // 4. Third approvalDemo run: cancel -> CANCELLED + LIFO saga unwind
    const cancelSession = "test_cancel_1";
    const started3 = await postJson("/api/start", {
      kind: "approval",
      sessionId: cancelSession,
      amountCents: 14900,
    });
    assert.equal(started3.status, 200);
    const cancelled = await postJson("/api/cancel", {
      sessionId: cancelSession,
      executionId: started3.data.executionId,
    });
    assert.equal(cancelled.status, 200);
    assert.equal(typeof cancelled.data.resumeMs, "number");
    assert.equal(cancelled.data.snapshot.status, "CANCELLED");
    assert.ok(
      (cancelled.data.inspect.tables.compensations as Array<{ status: string }>).every((c) => c.status === "EXECUTED"),
      "cancel must unwind all pending compensations",
    );

    // 5. sleepDemo: schedules real 3s Cloudflare DO alarm -> wakes on alarm -> COMPLETED
    const sleepSession = "test_sleep_1";
    const sleepStartedAt = Date.now();
    const sleepStarted = await postJson("/api/start", {
      kind: "sleep",
      sessionId: sleepSession,
    });
    assert.equal(sleepStarted.status, 200);
    assert.equal(sleepStarted.data.snapshot.status, "RUNNING");
    assert.equal(sleepStarted.data.snapshot.waitKind, "Sleep");
    assert.ok(sleepStarted.data.snapshot.wakeAtMs >= sleepStartedAt + 2500, "3s alarm must be scheduled ahead");
    assert.equal(sleepStarted.data.inspect.tables.steps.length, 1);

    // Poll /api/inspect only (read-only!) — ONLY the real Cloudflare DO alarm can wake and complete sleepDemo!
    let latest = sleepStarted.data;
    const deadline = Date.now() + 20_000;
    while (latest.snapshot.status === "RUNNING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const poll = await getJson(
        `/api/inspect?sessionId=${encodeURIComponent(sleepSession)}&executionId=${encodeURIComponent(sleepStarted.data.executionId)}`,
      );
      assert.equal(poll.status, 200);
      latest = poll.data;
    }

    assert.equal(latest.snapshot.status, "COMPLETED");
    assert.equal(latest.snapshot.wakeCount, 2, "2 turns: start + real DO alarm wake");
    assert.equal(latest.snapshot.result.status, "completed");
    assert.ok(latest.snapshot.result.elapsedMs >= 2500, `expected >=2500ms sleep elapsed, got ${latest.snapshot.result.elapsedMs}`);
    assert.equal(latest.inspect.tables.steps.length, 2, "prepare-alarm-job + finalize-alarm-job committed");
    assert.equal(typeof latest.inspect.alarmMetrics.lastAlarmResumeMs, "number");
  } finally {
    await mf.dispose();
  }
});

test("workerd: retry backoff, parallel fan-out, batch loop, isolate crash + SQLite resume, executions list", { timeout: 120_000 }, async () => {
  const mf = await createDemoMiniflare();
  const call = async (pathname: string, body?: unknown) => {
    const res = await mf.dispatchFetch(`https://demo.premier.dev${pathname}`, body === undefined
      ? undefined
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as Record<string, any> };
  };
  const waitDone = async (sessionId: string, executionId: string) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { data } = await call(`/api/inspect?sessionId=${sessionId}&executionId=${executionId}`);
      if (data.snapshot.status !== "RUNNING" || Date.now() > deadline) return data;
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  try {
    const sessionId = "test_more_1";
    assert.equal((await call("/api/start", { kind: "nope", sessionId })).status, 400);
    assert.equal((await call("/api/start", { kind: "toString", sessionId })).status, 400);

    // Flaky carrier: 2 failed attempts, each followed by a durable 1.5s backoff alarm, then success on attempt 3.
    const retry = await call("/api/start", { kind: "retry", sessionId, failTimes: 2 });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.snapshot.status, "RUNNING", JSON.stringify(retry.data.snapshot));
    const retried = await waitDone(sessionId, retry.data.executionId);
    assert.equal(retried.snapshot.status, "COMPLETED");
    assert.equal(retried.snapshot.result.attempts, 3);
    const carrier = retried.inspect.tables.steps.find((r: any) => String(r.step_key).endsWith("call-carrier-api"));
    assert.equal(carrier.attempts, 3);

    // Parallel quotes: three branches finish in one turn and the cheapest wins.
    const fan = await call("/api/start", { kind: "fanout", sessionId, weightKg: 12 });
    assert.equal(fan.data.snapshot.status, "COMPLETED");
    assert.equal(fan.data.snapshot.result.quotes.length, 3);
    assert.equal(fan.data.snapshot.result.best.carrier, "FedEx");

    // Batch loop parked on its 1s throttle: crash the isolate, then the alarm resumes it from SQLite in a new isolate.
    const batch = await call("/api/start", { kind: "batch", sessionId, count: 3 });
    assert.equal(batch.data.snapshot.waitKind, "Sleep");
    const isolateBefore = batch.data.inspect.isolate.id;
    const crash = await call("/api/crash", { sessionId });
    assert.equal(crash.status, 200);
    assert.equal(crash.data.crashed, true);
    const settled = await waitDone(sessionId, batch.data.executionId);
    assert.equal(settled.snapshot.status, "COMPLETED");
    assert.deepEqual(settled.snapshot.result, { status: "settled", count: 3, settledCents: 1900 + 2350 + 2800 });
    assert.notEqual(settled.inspect.isolate.id, isolateBefore, "a fresh isolate finished the loop");
    assert.equal(settled.inspect.tables.steps.filter((r: any) => String(r.step_key).endsWith("settle-invoice")).length, 3);

    const list = await call(`/api/executions?sessionId=${sessionId}`);
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.data.executions.map((e: any) => e.workflow).sort(),
      ["batch-demo", "fanout-demo", "retry-demo"],
    );
    assert.equal((await call("/api/executions")).status, 400);
  } finally {
    await mf.dispose();
  }
});
