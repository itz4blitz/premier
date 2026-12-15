// SPDX-License-Identifier: MIT OR Apache-2.0
// Bundle size check. For each package this builds what a user's bundler would: the package entry with everything it
// imports (other @premierdev packages included; node: built-ins and peer dependencies left out), as one minified ES
// module, and measures it gzipped at level 9. A limit is the size measured when it was last set plus about 15%
// headroom, so it catches growth nobody decided on. To accept a new size, raise the limit in the same change.
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Gate {
  name: string;
  dir: string;
  /** The entry inside `dir`, for a subpath export (default `src/index.ts`). */
  entry?: string;
  /** "browser" for packages that must run without Node: importing a node: built-in then fails the build. */
  platform: "browser" | "node";
  maxGzipBytes: number;
  /** Text that must not appear in the bundle. */
  forbid?: string[];
  /** Repo paths none of the bundled files may come from. */
  forbidInputs?: string[];
}

const NO_EVAL = ["eval(", "new Function"];
const GATES: Gate[] = [
  // Measured 2026-12-11 after ADR-0017 (Repository layer, sql template, Drizzle adapter, 3-tier migrations, append-only DO migrations):
  // core 8539, core/schema 4224, core/repo, runtime/repo, cli 5483.
  { name: "@premierdev/core", dir: "core", platform: "browser", maxGzipBytes: 10_500, forbid: NO_EVAL },
  { name: "@premierdev/core/schema", dir: "core", entry: "src/schema.ts", platform: "browser", maxGzipBytes: 4_500, forbid: NO_EVAL },
  { name: "@premierdev/core/repo", dir: "core", entry: "src/repo.ts", platform: "browser", maxGzipBytes: 5_200, forbid: NO_EVAL },
  // Measured 2026-12-10 after inline deflate-raw + streaming zip-bomb inflate (ADR-0007): 5590 B.
  { name: "@premierdev/cde", dir: "cde", platform: "browser", maxGzipBytes: 6_500, forbid: NO_EVAL },
  { name: "@premierdev/client", dir: "client", platform: "browser", maxGzipBytes: 3_100, forbid: NO_EVAL, forbidInputs: ["packages/cde/"] },
  { name: "@premierdev/client/capnweb", dir: "client", entry: "src/capnweb.ts", platform: "browser", maxGzipBytes: 1_600, forbid: NO_EVAL, forbidInputs: ["packages/cde/"] },
  { name: "@premierdev/client/capnweb-socket", dir: "client", entry: "src/capnweb-socket.ts", platform: "browser", maxGzipBytes: 2_750, forbid: NO_EVAL, forbidInputs: ["packages/cde/"] },
  { name: "@premierdev/client/channel", dir: "client", entry: "src/channel.ts", platform: "browser", maxGzipBytes: 2_600, forbid: NO_EVAL, forbidInputs: ["packages/cde/"] },
  { name: "@premierdev/client/stream", dir: "client", entry: "src/stream.ts", platform: "browser", maxGzipBytes: 2_600, forbid: NO_EVAL, forbidInputs: ["packages/cde/"] },
  { name: "@premierdev/ai", dir: "ai", platform: "browser", maxGzipBytes: 1_250, forbid: NO_EVAL },
  { name: "@premierdev/ai/agent", dir: "ai", entry: "src/agent.ts", platform: "browser", maxGzipBytes: 2_800, forbid: NO_EVAL },
  // 0.1.4 adds atomic terminal event delivery and the SQLite statement cache (~139.7 kB).
  // 0.1.8 adds schema 17, channel identity and portable alarm delivery.
  { name: "@premierdev/runtime", dir: "runtime", platform: "node", maxGzipBytes: 145_000, forbid: ["PRAGMA user_version", ...NO_EVAL], forbidInputs: ["runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/transition-waits", dir: "runtime", entry: "src/transition-waits.ts", platform: "node", maxGzipBytes: 12_500, forbid: NO_EVAL, forbidInputs: ["runtime/src/index.ts", "runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/transitions", dir: "runtime", entry: "src/transitions.ts", platform: "node", maxGzipBytes: 14_500, forbid: NO_EVAL, forbidInputs: ["runtime/src/index.ts", "runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/transition-scheduler", dir: "runtime", entry: "src/transition-scheduler.ts", platform: "browser", maxGzipBytes: 1_200, forbid: NO_EVAL, forbidInputs: ["runtime/src/index.ts", "runtime/src/transition-driver.ts", "runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/sqlite-group", dir: "runtime", entry: "src/sqlite-group.ts", platform: "node", maxGzipBytes: 4_000, forbid: NO_EVAL, forbidInputs: ["runtime/src/index.ts", "runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/postgres-group", dir: "runtime", entry: "src/postgres-group.ts", platform: "node", maxGzipBytes: 4_700, forbid: NO_EVAL, forbidInputs: ["runtime/src/index.ts", "runtime/src/node-sqlite.ts"] },
  { name: "@premierdev/runtime/node-sqlite", dir: "runtime", entry: "src/node-sqlite.ts", platform: "node", maxGzipBytes: 1_800, forbid: NO_EVAL },
  { name: "@premierdev/runtime/node-host", dir: "runtime", entry: "src/node-host.ts", platform: "node", maxGzipBytes: 150_000, forbid: NO_EVAL },
  // The subpath exports are Web APIs only, so a Worker or a browser can import them without the runtime's node: imports.
  // Measured 2026-12-10/11: crypto 8370, spillover 9234, otel 1560, channel 10766, stream 3853, mcp, replay.
  { name: "@premierdev/runtime/crypto", dir: "runtime", entry: "src/crypto.ts", platform: "browser", maxGzipBytes: 9_900, forbid: NO_EVAL },
  { name: "@premierdev/runtime/spillover", dir: "runtime", entry: "src/spillover.ts", platform: "browser", maxGzipBytes: 10_500, forbid: NO_EVAL },
  { name: "@premierdev/runtime/otel", dir: "runtime", entry: "src/otel.ts", platform: "browser", maxGzipBytes: 4_500, forbid: NO_EVAL },
  { name: "@premierdev/runtime/channel", dir: "runtime", entry: "src/channel.ts", platform: "browser", maxGzipBytes: 12_500, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/stream", dir: "runtime", entry: "src/stream.ts", platform: "browser", maxGzipBytes: 5_400, forbid: NO_EVAL },
  { name: "@premierdev/runtime/repo", dir: "runtime", entry: "src/repo.ts", platform: "browser", maxGzipBytes: 9_800, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/mcp", dir: "runtime", entry: "src/mcp.ts", platform: "browser", maxGzipBytes: 20_000, forbid: NO_EVAL },
  { name: "@premierdev/runtime/replay", dir: "runtime", entry: "src/replay.ts", platform: "browser", maxGzipBytes: 12_000, forbid: NO_EVAL },
  { name: "@premierdev/runtime/dr", dir: "runtime", entry: "src/dr.ts", platform: "browser", maxGzipBytes: 16_000, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/security", dir: "runtime", entry: "src/security.ts", platform: "browser", maxGzipBytes: 14_000, forbid: NO_EVAL },
  { name: "@premierdev/runtime/metering", dir: "runtime", entry: "src/metering.ts", platform: "browser", maxGzipBytes: 10_000, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  // Testing includes the runtime, SQLite adapter and fault-aware dispatch (~102.6 kB).
  { name: "@premierdev/testing", dir: "testing", platform: "node", maxGzipBytes: 103_000, forbid: ["PRAGMA user_version"] },
  { name: "@premierdev/cli", dir: "cli", platform: "node", maxGzipBytes: 15_000, forbid: NO_EVAL },
  { name: "@premierdev/vite", dir: "vite", platform: "node", maxGzipBytes: 2_400, forbid: NO_EVAL },
  { name: "@premierdev/vite/app", dir: "vite", entry: "src/app.ts", platform: "node", maxGzipBytes: 8_000, forbid: NO_EVAL },
  { name: "@premierdev/client/adapters", dir: "client", entry: "src/adapters.ts", platform: "browser", maxGzipBytes: 3_200, forbid: NO_EVAL },
  { name: "@premierdev/client/http", dir: "client", entry: "src/http.ts", platform: "browser", maxGzipBytes: 1_600, forbid: NO_EVAL, forbidInputs: ["packages/runtime/", "packages/cde/"] },
  { name: "@premierdev/runtime/router", dir: "runtime", entry: "src/router.ts", platform: "browser", maxGzipBytes: 1_100, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/auth", dir: "runtime", entry: "src/auth.ts", platform: "browser", maxGzipBytes: 18_000, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/search", dir: "runtime", entry: "src/search.ts", platform: "browser", maxGzipBytes: 9_800, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/versions", dir: "runtime", entry: "src/versions.ts", platform: "browser", maxGzipBytes: 13_000, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/webhooks", dir: "runtime", entry: "src/webhooks.ts", platform: "browser", maxGzipBytes: 20_000, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/uploads", dir: "runtime", entry: "src/uploads.ts", platform: "browser", maxGzipBytes: 13_500, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "@premierdev/runtime/uploads/r2", dir: "runtime", entry: "src/uploads-r2.ts", platform: "browser", maxGzipBytes: 4_500, forbid: ["PRAGMA user_version", ...NO_EVAL] },
  { name: "create-premier", dir: "create-premier", platform: "node", maxGzipBytes: 3_450, forbid: NO_EVAL },
];

let failed = false;
for (const gate of GATES) {
  const result = await build({
    entryPoints: [path.join(ROOT, "packages", gate.dir, gate.entry ?? "src/index.ts")],
    bundle: true,
    minify: true,
    format: "esm",
    platform: gate.platform,
    target: "es2024",
    external: ["vite"],
    write: false,
    metafile: true,
    logLevel: "silent",
  }).catch((err: unknown) => {
    console.error(`FAIL [${gate.name}]: does not bundle for ${gate.platform}: ${(err as Error).message}`);
    failed = true;
    return null;
  });
  if (!result) continue;

  const code = result.outputFiles[0]?.text ?? "";
  const gzip = zlib.gzipSync(code, { level: 9 }).length;
  const inputs = Object.keys(result.metafile.inputs);
  const problems = [
    ...(gate.forbid ?? []).filter((t) => code.includes(t)).map((t) => `contains "${t}"`),
    ...(gate.forbidInputs ?? []).filter((p) => inputs.some((i) => i.includes(p))).map((p) => `bundles files from ${p}`),
    ...(gzip > gate.maxGzipBytes ? [`${gzip} B gzip is over the limit of ${gate.maxGzipBytes} B`] : []),
  ];
  if (problems.length > 0) {
    console.error(`FAIL [${gate.name}]: ${problems.join("; ")}`);
    failed = true;
  } else {
    console.log(`PASS [${gate.name}]: ${gzip} B gzip, ${code.length} B minified, ${inputs.length} source files bundled (limit ${gate.maxGzipBytes} B gzip)`);
  }
}

if (failed) process.exit(1);
console.log("Sizes are of a minified esbuild bundle of each package entry with its imports, gzip level 9.");
