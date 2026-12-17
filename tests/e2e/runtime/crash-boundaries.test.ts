// SPDX-License-Identifier: MIT OR Apache-2.0
// Random workflows on the gated store, killed at every flush: once before the flush lands and once right after it, with
// its acknowledgement lost. Time is virtual and a restart takes none, so the outcome has to be that of a run nobody killed.
// A second round sends a cancel while the process is down. Then no outcome is fixed, but nothing may be left behind.
//
// PREMIER_CRASH_CASES=500 PREMIER_CRASH_SEED=7 node --test tests/e2e/runtime/crash-boundaries.test.ts
// PREMIER_CRASH_ONLY=<program> runs one program of the seed and prints its source.
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test, { mock } from "node:test";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

const SEED = Number(process.env.PREMIER_CRASH_SEED ?? 1);
const CASES = Number(process.env.PREMIER_CRASH_CASES ?? 8);
const ONLY = process.env.PREMIER_CRASH_ONLY;

function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `held`: in a group that ends only when each of its branches has. */
interface Effect { ms: number; failures: number; undo: boolean; held: boolean }
/** `releases`: the steps in a `finally` block, by the step in the `try` block they release. */
interface Program { name: string; source: string; effects: Record<string, Effect>; events: Record<string, number>; releases: Record<string, string> }

/** Two nested groups in a row, each in a try block, then a step, and for most programs a failure that rolls back. */
function generate(name: string, r: () => number): Program {
  const effects: Program["effects"] = {};
  const events: Program["events"] = {};
  const releases: Program["releases"] = {};
  const used = new Set<number>();
  let n = 0;
  let holding = 0;
  // No two things are due at the same moment.
  const ms = (max: number): number => {
    const d = 11 + Math.floor(r() * max);
    return used.has(d) ? ms(max) : (used.add(d), d);
  };
  const id = (prefix: string) => prefix + n++;
  const effect = (failures: number, undo: boolean, max = 4000) => {
    const label = id("s");
    effects[label] = { ms: ms(max), failures, undo, held: holding > 0 };
    return label;
  };
  const step = (label: string, options = "") =>
    `ctx.step("${label}", { run: (s) => work("${name}", "${label}", s)${effects[label]!.undo ? `, compensate: (_, c) => undo("${name}", "${label}", c)` : ""}${options} })`;
  const leaf = (): string => {
    const kind = r();
    if (kind < 0.5) return step(effect(r() < 0.25 ? 9 : 0, r() < 0.7));
    if (kind < 0.65) return step(effect(1 + Math.floor(r() * 2), r() < 0.6, 600), `, retry: { maxAttempts: ${2 + Math.floor(r() * 2)}, backoffMs: ${ms(2000)} }`);
    if (kind < 0.85) return `ctx.sleep("${id("z")}", ${ms(6000)})`;
    const event = id("e");
    // Sent so long after the wait began, or never.
    if (r() < 0.7) events[event] = ms(3000);
    return `ctx.waitEvent("${event}", "${event}"${events[event] && r() < 0.5 ? "" : `, { timeout: ${ms(6000)} }`})`;
  };
  const guard = (): string => {
    holding++;
    try {
      const label = effect(r() < 0.2 ? 9 : 0, true);
      releases[label] = effect(0, false, 800);
      const [before, cool] = [r() < 0.3 ? 0 : ms(2000), r() < 0.5 ? 0 : ms(3000)];
      return `guard(ctx, "${name}", "${label}", ${before}, ${ms(2500)}, "${releases[label]}", ${cool})`;
    } finally {
      holding--;
    }
  };
  const group = (depth: number): string => {
    const kind = ["race", "race", "any", "all", "allSettled", "map", "retry", "call"][Math.floor(r() * 8)]!;
    const child = () => (r() < 0.2 ? guard() : depth === 0 || r() < 0.3 ? leaf() : group(depth - 1));
    if (kind === "race" || kind === "any") return `ctx.${kind}([${Array.from({ length: 2 + Math.floor(r() * 2) }, child).join(", ")}])`;
    holding++;
    try {
      return holder(kind, child);
    } finally {
      holding--;
    }
  };
  const holder = (kind: string, child: () => string): string => {
    if (kind === "map") {
      const items = Array.from({ length: 2 + Math.floor(r() * 2) }, () => effect(r() < 0.2 ? 9 : 0, true));
      return `ctx.map(${JSON.stringify(items)}, (x) => ctx.step(x, { run: (s) => work("${name}", x, s), compensate: (_, c) => undo("${name}", x, c) }), { concurrency: ${1 + Math.floor(r() * 3)} })`;
    }
    if (kind === "retry") return `ctx.retry({ maxAttempts: 2, backoffMs: ${ms(1000)} }, () => ctx.all([${child()}, ${leaf()}]))`;
    if (kind === "call") return `call(ctx, "${name}", "${effect(r() < 0.2 ? 9 : 0, true)}", ${ms(2000)}, ${ms(500)})`;
    return `ctx.${kind}([${Array.from({ length: 2 + Math.floor(r() * 2) }, child).join(", ")}])`;
  };
  const attempt = (slot: string) => `try { ${slot} = { ok: await ${group(1)} }; } catch (e) { ${slot} = { error: String(e.message) }; }`;
  const source = `export const ${name} = premier.durable({ name: "${name}" }, async (ctx) => {
  let a = null; let b = null;
  ${attempt("a")}
  ${attempt("b")}
  await ctx.step("note", () => "noted");${r() < 0.6 ? `
  await ctx.step("fail", () => { throw new Error("failed after " + JSON.stringify([a, b])); });` : ""}
  return [a, b];
});`;
  return { name, source, effects, events, releases };
}

/** `cancel`: the first thing the next process hears is that the run is cancelled. */
interface Kill { at: number; landed: boolean; cancel?: boolean }
type Step = { idempotencyKey: string; attempt: number; signal: AbortSignal };
interface World {
  work(label: string, s: Step): Promise<string>;
  undo(label: string, c: { idempotencyKey: string }): void;
  /** A `try` block came to its end. `cool`: its `finally` waits that long before it releases. */
  leaving(release: string, cool: number): void;
}
const worlds = new Map<string, World>();

/** Run `p` to its end and return what a caller can see of it. Each kill is at the n-th flush. */
async function run(p: Program, wf: Parameters<Awaited<ReturnType<typeof createTestRuntime>>["start"]>[0], gated: boolean, kills: Kill[]) {
  // The 50 ms that a race gives its losers pass when nothing else is left to happen.
  mock.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  const rt = await createTestRuntime({ gated, clockStartMs: 0 });
  const problems: string[] = [];
  const job = { executionId: p.name };
  const row = (sql: string, ...params: unknown[]) => rt.storage.get(sql, params as never);

  // ---- virtual time
  let now = 0;
  type Timer = { at: number; fire(): void };
  const process_ = new Set<Timer>(); // dies with the process
  const outside = new Set<Timer>();
  const after = (timers: Set<Timer>, at: number, fire: () => void) => {
    const timer = { at, fire };
    timers.add(timer);
    return () => void timers.delete(timer);
  };
  rt.clock.now = () => now;
  rt.clock.schedule = (at, wake) => after(process_, at, wake);

  // ---- the provider: it keys calls, and goes on with one whose caller is gone
  let life = 0;
  const calls = new Map<string, { label: string; due: number; fails: boolean; stopped: boolean }>();
  const undone = new Set<string>();
  const receipts = new Set<string>();
  const left = new Map<string, number>();
  const hash = (key: string) => key.slice(key.lastIndexOf(":") + 1);
  worlds.set(p.name, {
    work(label, { idempotencyKey, attempt, signal }) {
      const { ms, failures } = p.effects[label]!;
      if (receipts.has(idempotencyKey)) problems.push(`${label} was called again after its receipt was stored`);
      const id = `${attempt}:${idempotencyKey}`;
      const call = calls.get(id) ?? { label, due: now + ms, fails: attempt <= failures, stopped: false };
      call.stopped = false;
      calls.set(id, call);
      const born = life;
      return new Promise((resolve, reject) => {
        const cancel = after(process_, call.due, () => (call.fails ? reject(new Error(`${label} failed`)) : resolve(`${label} done`)));
        const stop = () => {
          if (dying || born !== life || call.due <= now) return;
          call.stopped = true;
          cancel();
          reject(signal.reason);
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop);
      });
    },
    undo: (_label, { idempotencyKey }) => void undone.add(hash(idempotencyKey)),
    leaving: (release, cool) => void left.set(release, cool),
  });

  // ---- the process
  const pending: Promise<unknown>[] = [];
  const background = (work: Promise<unknown>) =>
    void pending.push(work.catch((err) => void (isCrash(err) || problems.push(`rejected: ${(err as Error).stack}`))));
  let ringing = false;
  let dying = false;
  let flushes = 0;
  const sent = new Set<string>();
  const send = (event: string) => {
    sent.add(event);
    if (rt.runtime.getExecutionState(p.name)?.status === "RUNNING") background(rt.runtime.dispatchAndDrive(p.name, event, `${event} sent`));
  };
  const begin = () => background(rt.start(wf, {}, job));
  const cancelFirst = () => {
    const entries = (["alarm", "driveTurn"] as const).map((entry) => {
      const enter = PremierCellRuntime.prototype[entry] as (...args: unknown[]) => Promise<unknown>;
      return mock.method(PremierCellRuntime.prototype, entry, function (this: PremierCellRuntime, ...args: unknown[]) {
        for (const replaced of entries) replaced.mock.restore();
        this.requestCancel(p.name);
        return enter.apply(this, args);
      });
    });
  };
  const restart = (cancel = false) => {
    life++;
    process_.clear();
    pending.length = 0; // a dead process waits for its provider forever
    ringing = dying = false;
    if (cancel) cancelFirst();
    background(rt.simulateEviction());
    for (const { k } of rt.storage.all("SELECT idempotency_key AS k FROM _premier_steps WHERE status = 'COMPLETED'")) receipts.add(String(k));
    // Whoever got no answer asks again.
    if (!row("SELECT 1 FROM _premier_executions")) begin();
    else for (const event of sent) if (!row("SELECT 1 FROM _premier_events WHERE event_key = ?", event)) send(event);
  };
  if (gated) {
    const flush = rt.storage.flush!;
    const landing = new WeakMap<Promise<unknown>, Promise<undefined>>();
    const die = (kill: Kill) => {
      dying = true;
      setImmediate(restart, kill.cancel);
    };
    rt.storage.flush = () => {
      if (dying) return Promise.reject(Object.assign(new Error("dying"), { code: "INJECTED_CRASH" }));
      const wait = flush() as Promise<undefined> | undefined;
      if (!wait) return wait;
      const known = landing.get(wait);
      if (known) return known;
      flushes++;
      const kill = kills.find((k) => k.at === flushes);
      if (kill && !kill.landed) die(kill); // before the flush: its own turn of the event loop comes later
      const result = kill ? wait.then(() => (die(kill), crash())) : wait;
      result.catch(() => {});
      landing.set(wait, result);
      return kill && !kill.landed ? Promise.reject(Object.assign(new Error("dying"), { code: "INJECTED_CRASH" })) : result;
    };
  }
  const quiet = async () => {
    for (let idle = 0; idle < 5; ) {
      const before = rt.storage.sqlLog.length + flushes + life;
      await tick();
      idle = !dying && rt.storage.sqlLog.length + flushes + life === before ? idle + 1 : 0;
    }
  };

  begin();
  for (let turn = 0; ; turn++) {
    assert.ok(turn < 2000, `${p.name} does not end`);
    await quiet();
    mock.timers.tick(50);
    await quiet();
    for (const { wait_event: event } of rt.storage.all("SELECT wait_event FROM _premier_fibers WHERE wait_kind = 'WaitEvent' AND status = 'WAITING'")) {
      const delay = p.events[String(event)];
      if (delay === undefined) continue;
      delete p.events[String(event)];
      after(outside, now + delay, () => send(String(event)));
    }
    const alarm = ringing ? null : rt.storage.alarmAtMs;
    let first: Timer | undefined;
    for (const timer of [...process_, ...outside]) if (!first || timer.at < first.at) first = timer;
    if (first && (alarm === null || first.at <= alarm)) {
      now = Math.max(now, first.at);
      process_.delete(first);
      outside.delete(first);
      first.fire();
    } else if (alarm !== null) {
      now = Math.max(now, alarm);
      rt.storage.alarmAtMs = null;
      ringing = true;
      const born = life;
      background(rt.runtime.alarm().finally(() => void (born === life && (ringing = false))));
    } else break;
  }
  await Promise.all(pending);

  // ---- what is left behind
  const state = rt.runtime.getExecutionState(p.name);
  const ended = state?.status === "COMPLETED";
  const cancelled = kills.some((k) => k.cancel) && state?.status === "CANCELLED";
  if (!ended && !cancelled && state?.status !== "FAILED") problems.push(`ended ${state?.status}`);
  const compensations = new Map(rt.storage.all("SELECT comp_key, status FROM _premier_compensations").map((c) => [String(c.comp_key), String(c.status)]));
  for (const [key, status] of compensations) if (status !== "EXECUTED" && !(ended && status === "PENDING")) problems.push(`undo ${key} left ${status}`);
  const steps = new Map(rt.storage.all("SELECT idempotency_key, step_key, status FROM _premier_steps").map((s) => [String(s.idempotency_key), s]));
  for (const [id, { label, fails, stopped }] of calls) {
    if (!p.effects[label]!.undo || fails || stopped) continue;
    const key = id.slice(id.indexOf(":") + 1);
    const step = steps.get(key);
    // It took effect, so it is undone, or the workflow has its receipt and it lost no race.
    if (!undone.has(hash(key)) && !(ended && step?.status === "COMPLETED" && compensations.get(String(step.step_key)) === "PENDING")) problems.push(`${label} took effect and was not undone`);
  }
  // A label runs again in the next attempt of a retry, so its receipts are counted.
  const count = (label: string, status: string) => [...steps.values()].filter((s) => s.status === status && String(s.step_key).endsWith(`:${label}`)).length;
  for (const [label, release] of Object.entries(p.releases)) {
    // A cancel, or the end of the group, stops what it finds running, and that includes a `finally` that runs on its own.
    const stoppedThere = left.get(release) || (left.has(release) && count(release, "FAILED"));
    if (!stoppedThere && count(release, "COMPLETED") < count(label, "COMPLETED")) problems.push(`${label} was not released by ${release}`);
  }
  const consumed = rt.storage.all("SELECT event_key FROM _premier_events WHERE consumed = 1 ORDER BY event_key").map((e) => String(e.event_key));
  rt.close();
  mock.reset();
  const plain = (value: unknown) => JSON.stringify(value, (_, v) => (v instanceof Error ? v.message : v));
  const labels = (stopped: boolean) => new Set([...calls.values()].filter((c) => c.stopped === stopped).map((c) => c.label));
  return { flushes, problems, stopped: labels(true), finished: labels(false), outcome: { status: state?.status, result: plain(state?.result), error: state?.error?.message, consumed } };
}

test("a workflow killed at any flush ends as if it had not been, and leaves no effect behind", { timeout: 3_600_000 }, async () => {
  const programs = Array.from({ length: CASES }, (_, i) => generate(`P${i}`, random(SEED * 100_003 + i))).filter((p) => ONLY === undefined || p.name === `P${ONLY}`);
  const mod = await load(`const call = premier.durable.fn("call", async (ctx, job, label, before, later) => {
  await ctx.sleep("before", before);
  const value = await ctx.step(label, { run: (s) => work(job, label, s), compensate: (_, c) => undo(job, label, c) });
  await ctx.sleep("later", later);
  return value;
});
const guard = premier.durable.fn("guard", async (ctx, job, label, before, later, release, cool) => {
  try {
    if (before) await ctx.sleep("before", before);
    const value = await ctx.step(label, { run: (s) => work(job, label, s), compensate: (_, c) => undo(job, label, c) });
    await ctx.sleep("later", later);
    leaving(job, release, cool);
    return value;
  } finally {
    if (cool) await ctx.sleep("cool", cool);
    await ctx.step(release, (s) => work(job, release, s));
  }
});
export const fns = [call, guard];
${programs.map((p) => p.source).join("\n")}`, {
    work: (job: string, label: string, s: Step) => worlds.get(job)!.work(label, s),
    undo: (job: string, label: string, c: { idempotencyKey: string }) => worlds.get(job)!.undo(label, c),
    leaving: (job: string, release: string, cool: number) => worlds.get(job)!.leaving(release, cool),
  });
  let runs = 0;
  let late = 0;
  const failures: string[] = [];
  for (const p of programs) {
    if (ONLY !== undefined) console.log(p.source);
    const once = (gated: boolean, ...kills: Kill[]) => (runs++, run({ ...p, events: { ...p.events } }, mod[p.name]!, gated, kills));
    const golden = await once(false);
    const r = random(SEED * 7919 + runs);
    const { flushes } = await once(true);
    const plans: Kill[][] = [[]];
    for (let at = 1; at <= flushes; at++) {
      for (const landed of [false, true]) {
        plans.push([{ at, landed }]);
        if (r() < 0.3) plans.push([{ at, landed }, { at: at + 1 + Math.floor(r() * 4), landed: r() < 0.5 }]); // and again soon after
      }
      plans.push([{ at, landed: r() < 0.5, cancel: true }]);
    }
    for (const kills of plans) {
      const { problems, outcome, finished } = await once(true, ...kills);
      // An `all` that is over waits for a call that the kill cut off and that it would have stopped otherwise. What comes
      // after the group is later then, and may meet another event or deadline.
      const waited = [...golden.stopped].some((label) => p.effects[label]!.undo && p.effects[label]!.held && finished.has(label));
      if (kills.some((k) => k.cancel) || JSON.stringify(outcome) === JSON.stringify(golden.outcome)) {}
      else if (waited) late++;
      else problems.push(`ended as ${JSON.stringify(outcome)}\n      and not as ${JSON.stringify(golden.outcome)}`);
      problems.push(...(kills.length ? [] : golden.problems));
      if (problems.length) failures.push(`${p.name} killed at ${JSON.stringify(kills)}:\n    ${problems.join("\n    ")}`);
    }
  }
  console.log(`${programs.length} programs, ${runs} runs, seed ${SEED}, ${late} with another outcome after a wait for a cut-off call`);
  assert.equal(failures.length, 0, `seed ${SEED}, ${failures.length} of ${runs} runs:\n${failures.slice(0, ONLY === undefined ? 12 : 60).join("\n")}`);
});
