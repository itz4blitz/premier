// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeReplayContainer, encodeReplayContainer, ReplayRecorder, type ReplayRecord,
} from "@premierdev/runtime/replay";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "premier-replay-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const cli = join(import.meta.dirname, "../src/cli.ts");
const key = crypto.randomUUID();
const keyRing = { activeKid: "k1", keys: { k1: key } };
const aad = { tenantId: "acme", executionId: "order", bundleHash: "build-1", generation: 1 };
const context = ["--tenant", "acme", "--bundle", "build-1", "--generation", "1"];
const original = ["order", ...context, "--file", "original.enc"];
const diff = ["diff", "original.enc", "candidate.enc", "--execution", "order", ...context];
const plan = [
  { step: 1, capability: "step", target: "prepare", args: { order: 4, nonce: "new" } },
  { step: 2, capability: "llm", target: "assess", args: { prompt: "private-prompt" } },
];

function run(args: string[], exitCode: number, secret: string = key) {
  const p = spawnSync(process.execPath, [cli, "replay", ...args, "--json"], {
    encoding: "utf8", windowsHide: true, cwd: dir,
    env: { ...process.env, PREMIER_REPLAY_KEY: secret }, timeout: 20_000,
  });
  for (const sensitive of [key, "private-", "Authorization", "rejected-kid", "production-url"]) {
    assert.equal((p.stderr + p.stdout).includes(sensitive), false, "replay output leaked sensitive data");
  }
  assert.equal(p.status, exitCode, p.stderr || p.stdout);
  const output = JSON.parse(p.stdout);
  assert.equal(output.exitCode, exitCode);
  assert.equal(output.command, "replay");
  assert.equal(output.ok, exitCode === 0);
  return output;
}

function json(name: string, value: unknown) {
  writeFileSync(join(dir, name), JSON.stringify(value));
  return name;
}

async function writeTape(name: string, records: readonly ReplayRecord[]) {
  const bytes = await encodeReplayContainer(records, { aad, keyRing });
  writeFileSync(join(dir, name), bytes);
  return bytes;
}

const recorder = new ReplayRecorder();
recorder.record({ type: "turn_start", step: 0, tsMs: 0, generation: 1, executionId: "order" });
const prepare = recorder.recordCapCall(1, "step", "prepare", { order: 4, nonce: "old" });
recorder.recordCapResult(1, prepare, "step", "prepare", { ok: true, result: "private-response" });
const model = recorder.recordCapCall(2, "llm", "assess", { prompt: "private-prompt" });
recorder.recordCapResult(2, model, "llm", "assess", { ok: false, error: { name: "Error", message: "private-rejection" } });
recorder.record({ type: "llm_meta", step: 2, label: "assess", model: "private-model", costNanos: "9007199254740993", status: "SETTLED", inputTokens: 2, outputTokens: 3 });
const tape = recorder.snapshot();
test.before(async () => { await writeTape("original.enc", tape); });

test("a compiled workflow's real recording verifies and replays without invoking the workflow", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({name:"record"}, async (ctx) => await ctx.step("store", () => "private-result"));
  `);
  const actual = new ReplayRecorder();
  const rt = await createTestRuntime({ replayRecorder: actual });
  t.after(() => rt.close());
  const handle = await rt.start(Job, {}, { executionId: "order" });
  assert.equal(await handle.result(), "private-result");
  const records = actual.snapshot();
  await writeTape("actual.enc", records);
  const calls = records.filter(r => r.type === "cap_call").map(r => ({
    capability: r.capability, target: r.target, args: r.scrubbedArgs, step: r.step,
  }));
  const args = ["order", ...context, "--file", "actual.enc"];
  assert.deepEqual(run(args, 0).data, { mode: "verify", records: records.length, calls: 1, failures: 0, commits: 1, tokens: 0, costNanos: "0" });
  assert.equal(run([...args, "--calls", json("actual.json", calls)], 0).data.replayed, 1);
});

test("offline requests replay failures, ignore volatile arguments and stop on changed or omitted calls", () => {
  const replay = (...requests: unknown[]) => [...original, "--calls", json("plan.json", requests)];
  assert.deepEqual(run(replay(...plan), 0).data, { mode: "replay", replayed: 2, failures: 1 });
  for (const args of [replay(plan[0]), replay(plan[0], { ...plan[1], args: { prompt: "private-new-prompt" } })]) {
    const result = run(args, 42);
    assert.equal(result.diagnostics[0].code, "REPLAY_DIVERGENCE_BEFORE_FORK");
    assert.match(result.diagnostics[0].message, /step 2/);
  }
});

test("mock forks require every suffix target, preserve the prefix and never overwrite an output file", async () => {
  const args = [...original, "--calls", json("proposed.json", plan), "--at-step", "1", "--mock-file", "overrides.json", "--out", "candidate.enc"];
  json("overrides.json", {});
  assert.equal(run(args, 2).diagnostics[0].code, "PREMIER_E_REPLAY_EGRESS_DENIED");
  assert.equal(existsSync(join(dir, "candidate.enc")), false);
  json("overrides.json", { assess: "private-mock", typo: "unused" });
  assert.equal(run(args, 2).diagnostics[0].code, "PREMIER_E_REPLAY_MOCKS");
  json("overrides.json", { assess: "private-mock" });
  assert.deepEqual(run(args, 0).data, { mode: "mock-fork", replayed: 1, mocked: 1, failures: 0 });
  const bytes = readFileSync(join(dir, "candidate.enc"));
  assert.equal(bytes.includes("private-mock"), false);
  const result = await decodeReplayContainer(bytes, { keyRing, aad });
  assert.deepEqual(result.records.slice(0, 3), tape.slice(0, 3).map(r => JSON.parse(JSON.stringify(r))));
  assert.equal(result.records.at(-1)?.type, "cap_result");
  assert.equal((result.records.at(-1) as { result: unknown }).result, "private-mock");
  assert.equal(run(args, 2).diagnostics[0].code, "PREMIER_E_REPLAY_IO");
  assert.deepEqual(readFileSync(join(dir, "candidate.enc")), bytes);
  const changed = run(diff, 1).data;
  assert.equal(changed.identical, false);
  assert.equal(changed.firstDivergentStep, 2);
  assert.equal(changed.deltaTokens, -5);
  assert.equal(changed.deltaCostNanos, "-9007199254740993");
  assert.equal(run(["diff", "original.enc", "original.enc", "--execution", "order", ...context], 0).data.identical, true);
});

test("tampering, wrong identity, bad keys and incomplete authenticated records fail closed", async () => {
  const bytes = await writeTape("tamper.enc", tape);
  bytes[bytes.length - 5] ^= 1;
  writeFileSync(join(dir, "tamper.enc"), bytes);
  assert.equal(run(["order", ...context, "--file", "tamper.enc"], 2).diagnostics[0].code, "PREMIER_E_REPLAY_HMAC");
  assert.equal(run(["other", ...original.slice(1)], 2).diagnostics[0].code, "PREMIER_E_REPLAY_AAD_MISMATCH");
  assert.equal(run([...original, "--kid", "rejected-kid"], 2).diagnostics[0].code, "PREMIER_E_REPLAY_UNKNOWN_KID");
  assert.equal(run(original, 2, "").diagnostics[0].code, "PREMIER_E_REPLAY_KEY");
  await writeTape("unpaired.enc", tape.slice(0, 2));
  assert.equal(run(["order", ...context, "--file", "unpaired.enc"], 2).diagnostics[0].code, "PREMIER_E_REPLAY_INCOMPLETE_TAPE");
  await writeTape("mismatch.enc", [tape[1], tape[4]]);
  assert.equal(run(["order", ...context, "--file", "mismatch.enc"], 2).diagnostics[0].code, "PREMIER_E_REPLAY_RECORD");
});

test("invalid combinations and live egress flags are rejected without echoing the supplied values", () => {
  for (const extra of [["--live-fork", "--patch", "production-url"], ["--mock-file", "private-file"], ["--tenant", "private-tenant"]]) {
    assert.equal(run([...original, ...extra], 2).diagnostics[0].code, "PREMIER_E_REPLAY_USAGE");
  }
});
