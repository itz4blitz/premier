// SPDX-License-Identifier: MIT OR Apache-2.0
// Offline only. A plan is data, never a module, and even a local "step" must have a recorded or mocked result.

import { openSync, closeSync, fstatSync, readSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  decodeReplayContainer, diffReplayTapes, encodeReplayContainer, MAX_REPLAY_DECOMPRESSED_BYTES,
  replayObjectKey, ReplayDivergenceError, ReplayEgressDeniedError, ReplayFormatError, ReplayInterceptor,
  type CapabilityCallRequest, type ReplayRecord,
} from "@premierdev/runtime/replay";

const usage = `Usage: premier replay <executionId> --tenant <id> --bundle <hash> [--file <tape>]
       premier replay diff <original> <candidate> --execution <id> --tenant <id> --bundle <hash>
  --kid <key-id>       Key ID (default k1), using the PREMIER_REPLAY_KEY environment variable
  --generation <n>     Generation bound to the container (default 0)
  --calls <plan.json>  Replay an ordered list of capability requests against the tape
  --at-step <n> --mock-file <targets.json> --out <new-tape>   Mock all calls after step n
  --json               Report counts, positions and costs without payloads`;

class UsageError extends Error {}
const invalid = (): never => { throw new UsageError(); };
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
function counter(value: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value) || !integer(Number(value))) invalid();
  return Number(value);
}

function read(file: string, max: number): Buffer {
  // Bound the read itself even if another process appends to the file after stat.
  if (!statSync(file).isFile()) throw new ReplayFormatError("PREMIER_E_REPLAY_FILE", "Expected a regular file");
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    const size = stat.size;
    if (!stat.isFile() || size > max) throw new ReplayFormatError("PREMIER_E_REPLAY_SIZE", "Invalid file size");
    const data = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== size) throw new ReplayFormatError("PREMIER_E_REPLAY_SIZE", "File size changed");
    return data.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function json(file: string): unknown {
  const bytes = read(file, 8 * 1024 * 1024);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ReplayFormatError("PREMIER_E_REPLAY_PLAN", "Invalid JSON input");
  }
}

function isCall(v: unknown): v is CapabilityCallRequest {
  const r = v as Partial<CapabilityCallRequest> | null;
  return !!r && integer(r.step) && typeof r.capability === "string" && !!r.capability &&
    typeof r.target === "string" && !!r.target && (r.host === undefined || typeof r.host === "string");
}

// The decoder authenticates a container and parses NDJSON. Check the protocol before reporting a usable tape.
function summarize(records: readonly ReplayRecord[], executionId: string) {
  const pending = new Map<number, Extract<ReplayRecord, { type: "cap_call" }>>();
  let calls = 0, failures = 0, commits = 0, tokens = 0, cost = 0n;
  function check(valid: boolean): asserts valid {
    if (!valid) throw new ReplayFormatError("PREMIER_E_REPLAY_RECORD", "Invalid replay record");
  }
  for (const r of records) {
    check(!!r && integer(r.step));
    switch (r.type) {
      case "cap_call":
        check(isCall(r) && integer(r.seq) && !pending.has(r.seq) && typeof r.argsHash === "string" && /^[0-9a-f]{64}$/.test(r.argsHash));
        pending.set(r.seq, r);
        calls++;
        break;
      case "cap_result": {
        const call = pending.get(r.seq);
        check(!!call && call.step === r.step && call.capability === r.capability && call.target === r.target && typeof r.ok === "boolean");
        if (!r.ok) {
          check(typeof r.error?.name === "string" && typeof r.error.message === "string");
          failures++;
        }
        pending.delete(r.seq);
        break;
      }
      case "step_commit":
        check(integer(r.generation) && typeof r.label === "string" && (r.status === "FAILED" || r.status === "COMPLETED"));
        commits++;
        break;
      case "llm_meta":
        check(typeof r.model === "string" && typeof r.label === "string" && typeof r.status === "string" &&
          typeof r.costNanos === "string" && /^\d{1,38}$/.test(r.costNanos) && integer(r.inputTokens ?? 0) && integer(r.outputTokens ?? 0));
        cost += BigInt(r.costNanos);
        tokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
        check(integer(tokens));
        break;
      case "event_rx":
        check(typeof r.eventName === "string");
        break;
      case "turn_start":
      case "turn_end":
        check(integer(r.generation) && Number.isFinite(r.tsMs) &&
          (r.type === "turn_start" ? r.executionId === executionId : typeof r.status === "string"));
        break;
      default:
        check(false);
    }
  }
  if (pending.size) throw new ReplayFormatError("PREMIER_E_REPLAY_INCOMPLETE_TAPE", "Unpaired capability request");
  return { records: records.length, calls, failures, commits, tokens, costNanos: String(cost) };
}

const options = {
  file: { type: "string" }, execution: { type: "string" }, tenant: { type: "string" }, bundle: { type: "string" },
  generation: { type: "string" }, kid: { type: "string" }, calls: { type: "string" }, json: { type: "boolean" },
  "at-step": { type: "string" }, "mock-file": { type: "string" }, out: { type: "string" },
} as const;

async function execute(args: string[]) {
  const { values: v, positionals, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true });
  const flags = tokens.filter(t => t.kind === "option").map(t => t.name);
  if (new Set(flags).size !== flags.length || Object.values(v).includes("")) invalid();
  const diff = positionals[0] === "diff" && positionals.length > 1;
  const fork = v["at-step"] !== undefined || v["mock-file"] !== undefined || v.out !== undefined;
  if (diff ? positionals.length !== 3 || !v.execution || v.file || v.calls || fork : positionals.length !== 1 || v.execution) invalid();
  if (fork && (!v.calls || !v.out || !v["mock-file"] || v["at-step"] === undefined)) invalid();
  const aad = {
    tenantId: v.tenant || invalid(), executionId: diff ? v.execution! : positionals[0],
    bundleHash: v.bundle || invalid(), generation: counter(v.generation ?? "0"),
  };
  const file = replayObjectKey(aad);
  const atStep = fork ? counter(v["at-step"]!) : Number.MAX_SAFE_INTEGER;
  const key = process.env.PREMIER_REPLAY_KEY;
  if (!key) throw new ReplayFormatError("PREMIER_E_REPLAY_KEY", "Missing replay key");
  const activeKid = v.kid ?? "k1";
  const keyRing = { activeKid, keys: { [activeKid]: key } };
  async function load(path: string) {
    const bytes = read(path, MAX_REPLAY_DECOMPRESSED_BYTES + 1024 * 1024);
    const { records } = await decodeReplayContainer(bytes, { keyRing, aad });
    return { records, summary: summarize(records, aad.executionId) };
  }
  const original = await load(diff ? positionals[1] : v.file ?? file);
  if (diff) {
    const candidate = await load(positionals[2]);
    const { identical, firstDivergentIndex, firstDivergentStep, diffs, llmDelta } = diffReplayTapes(original.records, candidate.records);
    return {
      mode: "diff", identical, firstDivergentIndex, firstDivergentStep, differences: diffs.length,
      deltaTokens: llmDelta.deltaTokens, deltaCostNanos: String(llmDelta.deltaCostNanos),
    };
  }
  if (!v.calls) return { mode: "verify", ...original.summary };

  const plan = json(v.calls);
  if (!Array.isArray(plan) || !plan.every(isCall)) throw new ReplayFormatError("PREMIER_E_REPLAY_PLAN", "Invalid replay plan");
  const overrides = v["mock-file"] ? json(v["mock-file"]) : {};
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) invalid();
  const mocks = overrides as Record<string, unknown>;
  const unused = new Set(Object.keys(mocks));
  const sizes = new Map(Object.entries(mocks).map(([target, value]) => [target, Buffer.byteLength(JSON.stringify(value))]));
  let mockBytes = 0;
  const prefix = original.records.filter(r => r.step <= atStep);
  const interceptor = new ReplayInterceptor({ tape: prefix, atStep, mockOverrides: mocks });
  let replayed = 0, mocked = 0, failures = 0;
  for (const call of plan as CapabilityCallRequest[]) {
    if (call.step > atStep) {
      interceptor.assertPrefixConsumed();
      if (!Object.hasOwn(mocks, call.target)) throw new ReplayEgressDeniedError(call.capability);
      mockBytes += sizes.get(call.target)!;
      if (mockBytes > MAX_REPLAY_DECOMPRESSED_BYTES) throw new ReplayFormatError("PREMIER_E_REPLAY_TOO_LARGE", "Mock results too large");
      unused.delete(call.target);
    }
    const outcome = await interceptor.interceptWithOrigin(call, () => { throw new ReplayEgressDeniedError(call.capability); });
    if (outcome.fromPrefix) replayed++;
    else mocked++;
    if (!outcome.ok) failures++;
  }
  interceptor.assertPrefixConsumed();
  if (!fork) return { mode: "replay", replayed, failures };
  if (!mocked || unused.size) throw new ReplayFormatError("PREMIER_E_REPLAY_MOCKS", "Unused mock overrides or empty fork");
  const suffix = interceptor.forkRecorder.snapshot().filter(r => r.step > atStep);
  const output = await encodeReplayContainer([...prefix, ...suffix], { keyRing, aad });
  writeFileSync(v.out!, output, { flag: "wx", mode: 0o600 });
  return { mode: "mock-fork", replayed, mocked, failures };
}

export async function replayCommand(args: string[]): Promise<number> {
  const start = Date.now();
  let exitCode = 0;
  let data: Awaited<ReturnType<typeof execute>> | null = null;
  let code = "", message = "";
  try {
    data = await execute(args);
    if (data.mode === "diff" && !data.identical) exitCode = 1;
  } catch (error) {
    // Never echo raw arguments, paths, rejected keys, payloads, provider errors or ReplayDivergenceError.diff.
    exitCode = 2;
    if (error instanceof ReplayDivergenceError) {
      exitCode = 42;
      code = error.code;
      message = `Capability plan diverged at step ${error.step}.`;
    } else if (error instanceof ReplayEgressDeniedError) {
      code = error.code;
      message = "Missing mock for a fork request. Live execution is disabled.";
    } else if (error instanceof ReplayFormatError) {
      code = error.code;
      message = code === "PREMIER_E_REPLAY_KEY" ? "Set PREMIER_REPLAY_KEY in the environment."
        : code === "PREMIER_E_REPLAY_MOCKS" ? "Every override must match a request after the fork point."
        : "Check the tape, its authentication context and any plan files.";
    } else if (error instanceof UsageError || (error as NodeJS.ErrnoException)?.code?.startsWith("ERR_PARSE_ARGS")) {
      code = "PREMIER_E_REPLAY_USAGE";
      message = usage;
    } else {
      code = "PREMIER_E_REPLAY_IO";
      message = "Could not read a replay input or create a new output file.";
    }
  }
  const jsonMode = args.includes("--json");
  const text = jsonMode
    ? JSON.stringify({ schemaVersion: "2.0", command: "replay", ok: exitCode === 0, exitCode, durationMs: Date.now() - start,
        data, diagnostics: code ? [{ code, severity: "error", message }] : [] })
    : data ? Object.entries(data).map(([name, value]) => `${name}=${value}`).join(" ") : `${code}: ${message}`;
  const stream = jsonMode || data ? process.stdout : process.stderr;
  await new Promise<void>((resolve, reject) => stream.write(text + "\n", err => err ? reject(err) : resolve()));
  return exitCode;
}
