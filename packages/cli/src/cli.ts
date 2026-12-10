#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import { runCompiler } from "./index.ts";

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

let res: ReturnType<typeof runCompiler>;
try {
  res = runCompiler(args);
} catch (err) {
  // No compiler binary for this machine: say so without a stack trace.
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(2);
}
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.exitCode);
