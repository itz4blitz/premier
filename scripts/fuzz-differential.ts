// SPDX-License-Identifier: MIT OR Apache-2.0
// Differential fuzzer for the compiler and the runtime. Each seed makes one random workflow from a small grammar
// (nested if / for / for-of / while / do-while / switch / try-catch-finally, labelled break and continue, early return,
// steps with and without compensation, steps returning BigInt, Date, Map, Set and Uint8Array values, sleeps, events,
// throws inside and outside steps, awaits inside expressions).
// The same source runs twice: as plain JavaScript against a stub ctx, and compiled on the test runtime, once straight
// through and once with a cold start after a random subset of checkpoints. Result or error, the ordered step log and
// the ordered compensation log must be equal.
// Usage: node scripts/fuzz-differential.ts [--count N] [--seed S] [--print]
//   --seed S   first seed (default 1); program i uses seed S + i, so `--seed <n> --count 1` replays one program
//   --print    print each program instead of running it
//   --batch    compile 64 independent programs per process using the fuzz_batch example

import { isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { decode } from "../packages/cde/src/index.ts";
import { compileSource, loadBatchModule, runCompiled, runNative, type Outcome } from "../tests/e2e/compiler/harness.ts";

const arg = (name: string, fallback: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : Number(process.argv[i + 1]);
};
// 200 programs take about 30 s on a laptop, which keeps the CI step near a minute. Locally, run more: --seed 1000 --count 2000.
const COUNT = arg("count", 200);
const FIRST_SEED = arg("seed", 1);
if (!Number.isSafeInteger(COUNT) || COUNT < 1 || !Number.isSafeInteger(FIRST_SEED) || !Number.isSafeInteger(FIRST_SEED + COUNT)) {
  throw new Error("Expected a positive integer count and a safe integer seed range");
}
const MAX_FAILURES = 5;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where a statement sits: how deep, which loops enclose it (label or null), and whether a plain `break` has a target. */
interface Cx {
  depth: number;
  loops: Array<string | null>;
  breakable: boolean;
  /** Inside a `finally`: the compiler refuses a return, break or continue that leaves it (PREMIER_E231), so none is generated. */
  inFinally?: boolean;
}

// Every 20 seeds exercise each ADR-0012 stratum in its specified proportion.
// Keep the random suffix so the generated state is observable in later code.
function stratum(seed: number): { helpers?: string[]; body: string[] } {
  const k = Math.abs(seed - 1) % 20;
  const pattern = Math.floor(Math.abs(seed - 1) / 20);
  if (k < 5) {
    const flags = pattern % 8;
    let body = [k === 0 ? "break outer;" : k === 1 ? "continue outer;" :
      k === 2 ? "return a;" : 'throw new Error("probe");'];
    for (let depth = 0; depth <= pattern % 3; depth++) {
      const at = (bit: number) => flags & bit ? `await ctx.step("exit-${bit}-${depth}", () => ${depth});` : "";
      body = ["try {", at(1), ...body, "} catch (problem) {", at(2),
        k === 3 ? "throw problem;" : "b += 1;", "} finally {", at(4), "a += 1;", "}"];
    }
    return { body: ["outer: for (let turn = 0; turn < 2; turn++) {", ...body, "}"] };
  }
  if (k < 9) return { body: [
    `const values = [${pattern % 7}, ${pattern % 3}];`,
    "outer: for (const number of values) {",
    "if (values.length === 2) values.push(1);",
    "switch (number) {",
    'case await ctx.step("case", () => 0): b++;',
    'default: a += await ctx.step("fallthrough", () => number);',
    'case 1: if (a % 2) continue outer; break;',
    'case 2: break outer;',
    "}", "}",
  ] };
  // Compare the step log as well as the result. A caught conversion error can hide a late effect.
  if (k === 9) return { body: [
    `const key: any = ${["{ toString: 42 }", "[a, b]", "null", '"__proto__"'][pattern % 4]};`,
    "try {",
    '  const record = { [key]: await ctx.step("key-value", () => a) };',
    "  b += Object.keys(record).length;",
    "} catch { c++; }",
  ] };
  if (k < 13) return { body: [
    `let holder = ${pattern % 2 === 0 ? "null" : "b"};`,
    'holder ??= await ctx.step("rhs", () => a);',
    'b += add(a++, add(await ctx.step("left", () => a), await ctx.step("right", () => holder)));',
    'const [value = await ctx.step("default", () => b)] = a % 2 ? [] : [a];',
    'c += value;',
  ] };
  if (k < 17) {
    const depth = 2 + pattern % 3;
    return { helpers: Array.from({ length: depth }, (_, i) => [
      `const sub${i} = premier.durable.fn("sub${i}", async (ctx, x) => {`,
      `  const y = await ctx.step("nested${i}", () => x + ${i});`,
      i < depth - 1 ? `  try { return y + await sub${i + 1}(ctx, y); } finally { await ctx.sleep("finally${i}", 1); }` :
        `  await ctx.waitEvent("park", "go"); if (y % ${k - 11}) throw new Error("cross"); return y;`,
      "});",
    ].join("\n")), body: [
      'try { b = await sub0(ctx, a); } catch (failure) { t += failure.message; }',
      'finally { await ctx.sleep("unwind", 1); }',
    ] };
  }
  return {
    helpers: ['class WireHandle { #token = "MUST_NOT_PERSIST"; value(n: number) { return n + this.#token.length; } }'],
    body: ['const handle = new WireHandle();', 'const saved = handle.value(a);',
      'await ctx.waitEvent("wire-cut", "go");', 'c = saved;'],
  };
}

function genProgram(seed: number): string {
  const rnd = mulberry32(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const chance = (p: number) => rnd() < p;
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T;
  let id = 0;
  let budget = 14 + int(30);
  const VARS = ["a", "b", "c"];
  const indent = (lines: string[]) => lines.map((l) => `  ${l}`);

  // Pure numeric expression over the handler's variables.
  const num = (d = 0): string => {
    if (d >= 2 || chance(0.45)) return chance(0.5) ? String(int(10)) : chance(0.2) ? "input.n" : pick(VARS);
    const op = pick(["+", "-", "*", "%"]);
    return op === "%" ? `(${num(d + 1)} % ${2 + int(5)})` : op === "*" ? `(${num(d + 1)} * ${1 + int(3)})` : `(${num(d + 1)} ${op} ${num(d + 1)})`;
  };
  const pureCond = (): string =>
    pick([() => `${num()} % ${2 + int(3)} === ${int(2)}`, () => `${num()} < ${num()}`, () => `${num()} > ${int(10)}`, () => `${num()} !== ${int(4)}`])();

  // True for a minority of values, so that most programs get past the exits guarded by it.
  const rareCond = (): string => `${num()} % ${4 + int(4)} === ${int(3)}`;

  // One ctx.step call returning `value`. Its body may throw, and it may carry a compensation that logs to the trace.
  const step = (value: string, plain = false): string => {
    const n = ++id;
    const guard = !plain && chance(0.1) ? `if (${rareCond()}) throw new Error("e${n}"); ` : "";
    const body = guard || chance(0.3) ? `${chance(0.3) ? "async " : ""}() => { ${guard}return ${value}; }` : `() => (${value})`;
    if (chance(0.3)) return `ctx.step("s${n}", { run: ${body}, compensate: (r) => { T("c${n}:" + JSON.stringify(r)); } })`;
    return `ctx.step("s${n}", ${body})`;
  };

  // Numeric expression with a durable await in one of the positions the compiler lowers.
  const awaited = (): string =>
    pick([
      () => `(await ${step(num())})`,
      () => `add(await ${step(num())}, await ${step(num())})`,
      () => `add(${num()}, await ${step(num())})`,
      () => `(await ${step(`{ v: ${num()} }`)}).v`,
      () => `sum([await ${step(num())}, ${num()}, await ${step(num())}])`,
      () => `({ k: await ${step(num())}, j: ${num()} }).k`,
      () => "Number(`${await " + step(num()) + "}`)",
      () => `(${pureCond()} ? await ${step(num())} : await ${step(num())})`,
      () => `(${num()} + (await ${step(num())}) * 2)`,
      () => `Number(${pureCond()} && (await ${step(num())}))`,
      () => `Number(${pureCond()} || (await ${step(num())}))`,
      () => `-(await ${step(num())})`,
      () => `(${pick(VARS)} + (await ${step(num())}))`,
    ])();
  const cond = (): string =>
    chance(0.7)
      ? pureCond()
      : pick([
          () => `(await ${step(pureCond())})`,
          () => `(await ${step(num())}) % 2 === 0`,
          () => `${pureCond()} && (await ${step(num())}) > 3`,
          () => `${pureCond()} || (await ${step(pureCond())})`,
        ])();

  const block = (cx: Cx, max: number): string[] => {
    const out: string[] = [];
    for (let n = 1 + int(max); n > 0; n--) out.push(...stmt(cx));
    return out;
  };
  const inner = (cx: Cx, patch: Partial<Cx> = {}): Cx => ({ ...cx, depth: cx.depth + 1, ...patch });
  const bump = (v: string, by: string) => `${v} = (${v} + ${by}) % 1000;`;

  const simple: Array<[number, (cx: Cx) => string[]]> = [
    [
      4,
      () => {
        const v = pick(VARS);
        return [
          pick([
            () => `${v} = (${num()}) % 1000;`,
            () => `${v} = (${awaited()}) % 1000;`,
            () => `${v} += ${awaited()};`,
            () => `t += "x${++id}";`,
            () => `t += String(${awaited()});`,
            () => `${v}++;`,
          ])(),
        ];
      },
    ],
    [
      3,
      () => {
        const n = ++id;
        const v = pick(VARS);
        return pick([
          () => [`await ${step(num())};`],
          () => [`const k${n} = await ${step(num())};`, bump(v, `k${n}`)],
          () => [`const { x: x${n}, y: y${n} } = await ${step(`{ x: ${num()}, y: ${num()} }`)};`, bump(v, `x${n} * y${n}`)],
          () => [`const [p${n}, q${n}] = await ${step(`[${num()}, ${num()}]`)};`, bump(v, `p${n} - q${n}`)],
        ])();
      },
    ],
    // Functions the handler makes itself. They read and write its variables when they are called,
    // which is after the statement that made them; each is done with before the next checkpoint.
    [
      1.5,
      () => {
        const n = ++id;
        const v = pick(VARS);
        const w = pick(VARS);
        return pick([
          () => [`const h${n} = (x: number) => x * 2 + ${w};`, `if (${pureCond()}) ${v} = (${v} + h${n}(${num()})) % 1000;`, bump(v, `h${n}(1)`)],
          () => [
            `const fs${n}: Array<() => number> = [];`,
            `for (let i${n} = 0; i${n} < 3; i${n}++) fs${n}.push(() => i${n} * 10 + ${w});`,
            `${w}++;`,
            bump(v, `fs${n}.reduce((s, f) => s + f(), 0)`),
          ],
          () => [`const inc${n} = (d: number) => { ${v} = (${v} + d) % 1000; };`, `for (const o${n} of [1, ${num()}]) inc${n}(o${n});`, `inc${n}(${w});`],
          () => [
            `const g${n}: Array<() => number> = [];`,
            `for (const o${n} of [${num()}, ${num()}]) { const d${n} = o${n} + 1; g${n}.push(() => d${n} + ${w}); }`,
            bump(v, `g${n}[0]!() - g${n}[1]!()`),
          ],
          () => [`const box${n} = { get: () => ${w}, twice() { return ${w} * 2; } };`, `${w} = (${w} + 1) % 1000;`, bump(v, `box${n}.get() + box${n}.twice()`)],
        ])();
      },
    ],
    // Values JSON cannot carry, through a checkpoint and a cold start. No compensation: its trace line is JSON.stringify.
    [
      1,
      () => {
        const n = ++id;
        const v = pick(VARS);
        const [value, fold] = pick([
          [`BigInt(${num()}) * 3n`, `Number(r${n} % 1000n)`],
          [`new Date(${int(1e9)} + ${num()})`, `r${n}.getTime() % 97`],
          [`new Map([["k", ${num()}], ["j", ${num()}]])`, `r${n}.get("k")! - r${n}.get("j")! + r${n}.size`],
          [`new Set([${num()}, ${num()}, ${int(3)}])`, `[...r${n}].reduce((s, x) => s + x, r${n}.size)`],
          [`Uint8Array.of(${int(256)}, ${int(256)}, ${int(256)})`, `r${n}[0]! + r${n}[2]! * 2 + r${n}.length`],
          [`{ at: new Date(${int(1e6)}), tags: new Set(["${n}"]), big: ${int(100)}n }`, `r${n}.at.getTime() % 10 + r${n}.tags.size + Number(r${n}.big)`],
        ] as const);
        return [`const r${n} = await ctx.step("s${n}", () => (${value}));`, bump(v, `(${fold})`)];
      },
    ],
    [0.8, () => [`await ctx.sleep("z${++id}", "${1 + int(5)}s");`]],
    [0.6, () => [`const w${++id} = await ctx.waitEvent("w${id}", "go");`, bump(pick(VARS), `w${id}.v`)]],
    [0.8, () => [`ctx.onRollback("r${++id}", (x) => { T("r${id}:" + x); }, ${num()});`]],
    [
      1.2,
      () =>
        pick([
          () => [`if (${rareCond()}) throw new Error("t${++id}");`],
          () => [`if (${rareCond()}) throw new Error("t${++id}:" + ${awaited()});`],
        ])(),
    ],
  ];
  const earlyReturn = (): string[] =>
    pick([
      () => [`if (${rareCond()}) return { early: ${++id}, a, b, c, t };`],
      () => [`if (${rareCond()}) return await ${step(`{ early: ${++id}, v: ${num()} }`)};`],
    ])();
  const jump = (word: string, cx: Cx): string[] => {
    const labels = cx.loops.filter((l) => l !== null);
    const target = labels.length > 0 && chance(0.4) ? ` ${pick(labels)}` : "";
    return [chance(0.75) ? `if (${pureCond()}) ${word}${target};` : `${word}${target};`];
  };
  const loop = (cx: Cx, head: (label: string) => string[], tail: string, first: string[] = []): string[] => {
    const label = chance(0.35) ? `L${++id}` : null;
    const lines = head(label ? `${label}: ` : "");
    return [...lines, ...indent([...first, ...block(inner(cx, { loops: [...cx.loops, label], breakable: true }), 3)]), tail];
  };
  const nested: Array<[number, (cx: Cx) => string[]]> = [
    [
      3,
      (cx) => {
        const out = [`if (${cond()}) {`, ...indent(block(inner(cx), 3))];
        if (chance(0.5)) out.push("} else {", ...indent(block(inner(cx), 3)));
        return [...out, "}"];
      },
    ],
    [
      1.2,
      (cx) => {
        const i = `i${++id}`;
        const update = pick([`${i}++`, `${i} = ${i} + 1`, `${i} += 1`]);
        return loop(cx, (l) => [`${l}for (let ${i} = 0; ${i} < ${1 + int(3)}; ${update}) {`], "}", [bump(pick(VARS), i)]);
      },
    ],
    [
      1,
      (cx) => {
        const o = `o${++id}`;
        const items = `[${Array.from({ length: 1 + int(3) }, () => int(5)).join(", ")}]`;
        const src = chance(0.3) ? `await ${step(items)}` : items;
        return loop(cx, (l) => [`${l}for (const ${o} of ${src}) {`], "}", [bump(pick(VARS), o)]);
      },
    ],
    [
      1,
      (cx) => {
        const w = `w${++id}`;
        const test = chance(0.25) ? `(await ${step(w)}) < ${1 + int(3)}` : `${w} < ${1 + int(3)}`;
        return loop(cx, (l) => [`let ${w} = 0;`, `${l}while (${test}) {`], "}", [`${w}++;`]);
      },
    ],
    [
      0.8,
      (cx) => {
        const d = `d${++id}`;
        const test = chance(0.25) ? `(await ${step(d)}) < ${1 + int(3)}` : `${d} < ${1 + int(3)}`;
        return loop(cx, (l) => [`let ${d} = 0;`, `${l}do {`], `} while (${test});`, [`${d}++;`]);
      },
    ],
    [
      1.2,
      (cx) => {
        const out = [`switch (${chance(0.3) ? `(${awaited()})` : num()} % 3) {`];
        const clauses = ["case 0:", "case 1:", "case 2:", "default:"];
        for (let n = 2 + int(3); n > 0; n--) {
          const [clause] = clauses.splice(int(clauses.length), 1);
          out.push(`  ${clause} {`, ...indent(indent(block(inner(cx, { breakable: true }), 2))), "  }");
          if (chance(0.65)) out.push("  break;");
        }
        return [...out, "}"];
      },
    ],
    [
      2.5,
      (cx) => {
        const n = ++id;
        const form = pick(["catch", "finally", "both", "both"]);
        const out = ["try {", ...indent(block(inner(cx), 3))];
        if (chance(0.4)) out.push(`  throw new Error("y${n}");`);
        if (form !== "finally") {
          const [param, msg] = pick([
            [` (e${n})`, `e${n}.message`],
            [` ({ message: m${n} })`, `m${n}`],
            ["", `"?"`],
          ]);
          out.push(`} catch${param} {`, `  t += "!" + ${msg};`, ...indent(block(inner(cx), 2)));
          if (chance(0.15)) out.push(param.startsWith(" (e") ? `  throw e${n};` : `  throw new Error("re${n}");`);
        }
        if (form !== "catch") out.push("} finally {", `  t += "f${n}";`, ...indent(block(inner(cx, { loops: [], breakable: false, inFinally: true }), 2)));
        return [...out, "}"];
      },
    ],
    [
      0.5,
      (cx) => {
        const v = pick(VARS);
        return ["{", `  let ${v} = ${int(10)};`, ...indent(block(inner(cx), 3)), `  t += "h" + ${v};`, "}"];
      },
    ],
    [
      0.5,
      () => {
        const n = ++id;
        const v = pick(VARS);
        return pick([
          () => [`const [f${n}, g${n}] = await ctx.all([${step(num(), true)}, ${step(num(), true)}]);`, bump(v, `f${n} + g${n}`)],
          () => [`const m${n} = await ctx.map([${int(5)}, ${int(5)}], (it, ix) => ctx.step("s${n}", () => (it * 2 + ix)));`, bump(v, `sum(m${n})`)],
        ])();
      },
    ],
  ];

  function stmt(cx: Cx): string[] {
    budget--;
    const choices = [...simple];
    if (!cx.inFinally) choices.push([0.8, earlyReturn]);
    if (cx.breakable) choices.push([1.2, (c) => jump("break", c)]);
    if (cx.loops.length > 0) choices.push([1.2, (c) => jump("continue", c)]);
    if (cx.depth < 4 && budget > 0) choices.push(...nested);
    let roll = rnd() * choices.reduce((s, [w]) => s + w, 0);
    for (const [w, make] of choices) if ((roll -= w) < 0) return make(cx);
    return [];
  }

  const prefix = stratum(seed);
  return [
    ...(prefix.helpers ?? []),
    `export const rollbackTrace: string[] = [];`,
    `function T(s: string) { rollbackTrace.push(s); }`,
    `const add = (x: number, y: number) => x + y;`,
    `const sum = (xs: number[]) => xs.reduce((p, q) => p + q, 0);`,
    `export const Fuzz = premier.durable({ name: "fuzz-${seed}" }, async (ctx, input) => {`,
    `  let a = input.n, b = 1, c = 0;`,
    `  let t = "";`,
    ...indent(prefix.body),
    ...indent(block({ depth: 0, loops: [], breakable: false }, 7)),
    `  return { a, b, c, t };`,
    `});`,
    ``,
  ].join("\n");
}

type Traced = Outcome & { compensations: string[] };
async function traced(run: (observe: (module: Record<string, unknown>) => void) => Promise<Outcome>): Promise<Traced> {
  let trace: string[] | undefined;
  let outcome: Outcome;
  try {
    outcome = await run(module => {
      if (!Array.isArray(module.rollbackTrace)) throw new Error("missing compensation trace");
      trace = module.rollbackTrace;
      trace.length = 0;
    });
  } catch (err) {
    outcome = { ok: false, error: `the run itself threw: ${(err as Error)?.stack ?? String(err)}`, steps: [] };
  }
  if (!trace) throw new Error("No compensation trace was attached to the program");
  return plusZero({ ...outcome, compensations: [...trace] });
}

// The checkpoint codec stores -0 as 0 by design (CDE wire spec, TV-02), so both sides are compared with -0 read as 0.
function plusZero<T>(v: T): T {
  if (typeof v === "number") return (v + 0) as T;
  if (Array.isArray(v)) return v.map(plusZero) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plusZero(x)])) as T;
  return v;
}

// What the native runs did, so the summary shows the programs were not all trivial.
const tally = { returned: 0, threw: 0, rolledBack: 0, steps: 0 };

type BatchResult = { code?: string; diagnostics: unknown[]; wireSlots?: string[] };

function compileBatch(start: number, count: number): BatchResult[] {
  // In the release job the CLI comes from a platform artifact and the batch driver is built locally.
  const driver = process.env.PREMIER_FUZZ_BATCH_BIN ?? join(dirname(resolveCompilerBinary()), "examples", process.platform === "win32" ? "fuzz_batch.exe" : "fuzz_batch");
  const input = Array.from({ length: count }, (_, i) => JSON.stringify(genProgram(start + i))).join("\n");
  const output = execFileSync(driver, [], { input, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const results = output.trim().split(/\r?\n/).map(line => JSON.parse(line) as BatchResult);
  if (results.length !== count) throw new Error(`Compiler produced ${results.length} of ${count} results`);
  return results;
}

/** Null when native and compiled agree, otherwise what differed. */
async function check(seed: number, source: string, batch?: BatchResult): Promise<string | null> {
  const input = { n: seed % 10 };
  const events = { go: { v: 3 } };
  let mod: Awaited<ReturnType<typeof compileSource>>["mod"];
  let expected = batch?.wireSlots;
  if (batch) {
    if (batch.diagnostics.length || !batch.code) return `batch compiler refused it: ${JSON.stringify(batch.diagnostics)}`;
    if ((seed - FIRST_SEED) % 64 === 0) {
      const cli = await compileSource(source);
      if (!cli.envelope.ok || readFileSync(cli.outPath, "utf8") !== batch.code) return "batch output differs from the CLI";
    }
    mod = await loadBatchModule(batch.code);
  } else {
    const cli = await compileSource(source);
    if (!cli.envelope.ok) return `the compiler refused it: ${JSON.stringify(cli.envelope.diagnostics, null, 2)}`;
    mod = cli.mod;
    const report = cli.envelope.data as { functions: { checkpoints: { label: string; live_slots: string[] }[] }[] };
    expected = report.functions.flatMap(f => f.checkpoints).find(p => p.label === "wire-cut")?.live_slots;
  }
  if (!mod?.Fuzz) return "compiler did not emit Fuzz";
  const native = await traced(onNativeLoad => runNative(source, input, { events, onNativeLoad, exportName: "Fuzz", standalone: !!batch }));
  tally[native.ok ? "returned" : "threw"]++;
  tally.steps += native.steps.length;
  if (native.compensations.length > 0) tally.rolledBack++;
  const runs: Array<[string, boolean | (() => boolean)]> = [
    ["no eviction", false],
    ["cold start at each step and wait", true],
  ];
  for (const [name, evict] of runs) {
    const wire = Math.abs(seed - 1) % 20 >= 17;
    let inspected = false;
    const compiled = await traced(observe => {
      observe(mod);
      const onWait = (label: string, bytes: Uint8Array) => {
        if (label !== "wire-cut") return;
        const slots = decode(bytes, "STORAGE_LOCAL") as Record<string, unknown>;
        // The IR also names pending-return temporaries from reachable finally
        // blocks. Only these bindings have been initialized at this first wait.
        const defined = ["input", "a", "b", "c", "t", "handle", "saved"];
        const live = expected?.filter(name => defined.includes(name));
        if (!expected || Buffer.from(bytes).includes("MUST_NOT_PERSIST") || "handle" in slots ||
            !isDeepStrictEqual(Object.keys(slots).sort(), live?.sort())) {
          throw new Error(`Frame mismatch: ${Object.keys(slots)} vs ${live}`);
        }
        inspected = true;
      };
      return runCompiled(mod.Fuzz!, input, { events, evict, onWait: wire ? onWait : undefined });
    });
    if (!isDeepStrictEqual(compiled, native)) {
      return `compiled (${name}) differs from native\n  native:   ${JSON.stringify(native)}\n  compiled: ${JSON.stringify(compiled)}`;
    }
    if (wire && !inspected) return "wire checkpoint was not inspected";
  }
  return null;
}

if (process.argv.includes("--print")) {
  for (let i = 0; i < COUNT; i++) console.log(`// seed ${FIRST_SEED + i}\n${genProgram(FIRST_SEED + i)}`);
} else {
  // One lookup of the compiler for the whole run instead of one per program.
  process.env.PREMIER_COMPILE_BIN ??= resolveCompilerBinary();
  const start = performance.now();
  const failures: number[] = [];
  const batched = process.argv.includes("--batch");
  let results: BatchResult[] = [];
  let ran = 0;
  for (; ran < COUNT && failures.length < MAX_FAILURES; ran++) {
    const seed = FIRST_SEED + ran;
    const source = genProgram(seed);
    if (batched && ran % 64 === 0) results = compileBatch(seed, Math.min(64, COUNT - ran));
    const failure = await check(seed, source, results[ran % 64]);
    if (!failure) continue;
    failures.push(seed);
    console.error(`\nFAIL seed ${seed}: ${failure}\n--- program (replay: node scripts/fuzz-differential.ts --seed ${seed} --count 1) ---\n${source}`);
  }
  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  if (failures.length > 0) {
    console.error(`FAIL [differential fuzz]: seeds ${failures.join(", ")} diverged (${ran} programs run from seed ${FIRST_SEED}, ${seconds} s)`);
    process.exit(1);
  }
  console.log(
    `PASS [differential fuzz]: ${ran} random programs from seed ${FIRST_SEED}: native and compiled agree, with and without cold starts ` +
      `(${tally.returned} returned, ${tally.threw} threw, ${tally.rolledBack} ran compensations, ${tally.steps} step runs, ${seconds} s)`,
  );
}
