#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import { inspectFile, runCompiler, type CompilerEnvelope } from "./index.ts";

const HELP = `Usage: premier <command> <file> [options]

Commands:
  check <file>                    Report every diagnostic the compiler has for a cell file
  compile <file> [-o <out>]       Compile a cell file to its durable state machine (TypeScript), written to <out> or printed
  inspect <file> [--diff <prev>]  Show checkpoints and hashes. With --diff, exit 1 when <file> cannot resume
                                  executions that were started on <prev>
  lock-verify <file>              Check the integrity hash of a types.lock file

Options:
  --json      Print the result as one JSON object
  -h, --help  Show this help

Exit codes: 0 ok, 1 diagnostics, 2 usage or I/O error.
`;
const COMMANDS = ["check", "compile", "inspect", "lock-verify"];

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}
const usage = (problem: string): never => {
  process.stderr.write(`${problem}\n\n${HELP}`);
  process.exit(2);
};
if (args.length === 0) usage("No command given.");
if (!COMMANDS.includes(args[0])) usage(`Unknown command: ${args[0]}`);
if (args[1] === undefined || args[1].startsWith("-")) usage(`${args[0]} needs a file.`);
// The compiler ignores what it does not know, so `--diff` with no value, `--diff=<prev>` or `--dif <prev>` would print OK having compared nothing.
for (let i = 2; i < args.length; i++) {
  const opt = args[i];
  const takesValue = ["--diff", "-o", "--out"].includes(opt);
  if (!takesValue && opt !== "--json") usage(`Unexpected argument: ${opt}`);
  if (takesValue) {
    const val = args[++i];
    if (!val || val.startsWith("-")) {
      usage(
        opt === "--diff"
          ? "--diff needs the previous file. On a first deploy, with no previous build to compare against, leave --diff out."
          : `${opt} needs an output file.`,
      );
    }
  }
}

interface InspectedFunction {
  exportName: string;
  durableName: string;
  replayPlanHash: string;
  bundleHash: string;
  checkpoints: Array<{ pc: number; kind: string; label: string; resume_pc: number; live_slots: string[] }>;
}

/** What plain `inspect` prints for each workflow. Empty for a file the compiler refuses: its hashes describe code that cannot run. */
function listing(env: CompilerEnvelope): string {
  if (!env.ok) return "";
  return (env.data.functions as InspectedFunction[])
    .map((f) => {
      const rows = f.checkpoints.map((c) => [String(c.pc), c.kind, JSON.stringify(c.label), `resumes at ${c.resume_pc}${c.live_slots.length > 0 ? `, keeps ${c.live_slots.join(", ")}` : ""}`]);
      const width = (col: number) => Math.max(...rows.map((r) => r[col].length));
      const lines = rows.map((r) => `    ${r[0].padStart(width(0))}  ${r[1].padEnd(width(1))}  ${r[2].padEnd(width(2))}  ${r[3]}`);
      return [`${f.exportName} (${JSON.stringify(f.durableName)})`, `  replay hash  ${f.replayPlanHash}`, `  bundle hash  ${f.bundleHash}`, `  checkpoints  ${rows.length}`, ...lines, ""].join("\n");
    })
    .join("\n");
}

let res: ReturnType<typeof runCompiler>;
let inspected = "";
try {
  // The compiler's own plain output for inspect is one status line; the checkpoints and hashes are in its JSON.
  if (args[0] === "inspect" && !args.includes("--json")) inspected = listing(inspectFile(args[1]));
  res = runCompiler(args);
} catch (err) {
  // The compiler is missing or does not run on this machine: say so without a stack trace.
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(2);
}
process.stdout.write(inspected);
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
// Not process.exit: a compiled module of several megabytes written to a pipe would be cut short.
process.exitCode = res.exitCode;
