// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { build, normalizePath, type ResolvedConfig } from "vite";
import { clean, prefix, registry } from "./placement.ts";

export const bundle = prefix + "bundle/";
interface Plan { name: string; replayPlanHash: string }
interface Revision { hash: string; plans: Plan[] }
interface State { version: 1; active: Revision; retained: Revision[] }

export interface DevOptions {
  /** Refuse further breaking edits rather than drop a live version. Defaults to eight. */
  maxPinnedDevRevisions?: number;
  /** Only return false when no live execution on any host can still need this plan. */
  isVersionActive?: (name: string, replayPlanHash: string) => boolean | Promise<boolean>;
}

// Snapshot a *bundle*, not just the output of the compiler. A relative helper import
// must keep referring to the helper that was present when the execution parked.
export async function snapshot(config: ResolvedConfig, entry: string, modules: Map<string, { code: string }>, watch: Set<string>) {
  const result = await build({
    root: config.root, configFile: false, logLevel: "silent", envDir: false, publicDir: false,
    resolve: { alias: config.resolve.alias }, define: config.define,
    plugins: [{
      name: "premier-dev-snapshot",
      enforce: "pre",
      resolveId(id) { if (id === registry) return "\0" + id; },
      load(id) {
        if (id === "\0" + registry) return entry;
        return modules.get(clean(id))?.code;
      },
      buildEnd() {
        for (const file of this.getModuleIds()) if (path.isAbsolute(file)) watch.add(normalizePath(file));
      },
    }],
    build: {
      ssr: true, write: false, minify: false, target: "esnext",
      rolldownOptions: {
        input: registry, preserveEntrySignatures: "strict", external: [/^cloudflare:/],
        output: { format: "es", codeSplitting: false },
      },
    },
  });
  if (!("output" in result) || result.output.length !== 1 || result.output[0].type !== "chunk") {
    throw new Error("Expected one self-contained cell module for dev pinning");
  }
  return result.output[0].code;
}

function atomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const digest = (plans: Plan[], code: string) =>
  createHash("sha256").update(JSON.stringify(plans)).update("\0").update(code).digest("hex");
const key = (plan: Plan) => JSON.stringify([plan.name, plan.replayPlanHash]);

export function devArchive(root: string, { maxPinnedDevRevisions: limit = 8, isVersionActive }: DevOptions) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid maxPinnedDevRevisions");
  const dir = path.join(root, ".premier", "state", "v3");
  const lock = path.join(dir, "dev-lock.json");
  const file = (rev: Revision) => path.join(dir, "bundles", rev.hash, "cell.mjs");
  function read(rev: Revision) {
    if (!/^[a-f0-9]{64}$/.test(rev.hash)) throw new Error("Invalid Premier dev revision");
    const source = fs.readFileSync(file(rev), "utf8");
    if (digest(rev.plans, source) !== rev.hash) throw new Error("Corrupt Premier dev revision " + rev.hash);
    return source;
  }

  // Serialize updates per server. Refuse a stale write if another server has moved the lock.
  let prior = fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : undefined;
  let state: State | undefined = prior === undefined ? undefined : JSON.parse(prior);
  if (prior !== undefined && state?.version !== 1) throw new Error("Unsupported Premier dev-lock.json");
  let registryCode = "";
  return {
    get registry() { return registryCode; },
    module(hash: string) {
      const rev = state && [state.active, ...state.retained].find(item => item.hash === hash);
      if (!rev) throw new Error("Unknown Premier dev revision");
      return read(rev);
    },
    async replace(code: string, plans: Plan[]) {
      const active = { hash: digest(plans, code), plans };
      const previous = state ? [state.active, ...state.retained.slice().reverse()] : [];
      const seen = new Set(plans.map(key));
      const retained: Revision[] = [];
      const refs: string[] = [];
      const imports: string[] = [];
      for (const rev of previous) {
        read(rev); // Verify before publishing or deleting anything.
        const id = "v" + retained.length;
        const referenced = [];
        for (const [i, plan] of rev.plans.entries()) {
          if (seen.has(key(plan))) continue;
          seen.add(key(plan));
          if (isVersionActive && !(await isVersionActive(plan.name, plan.replayPlanHash))) continue;
          if (!plans.some(current => current.name === plan.name)) {
            throw new Error("Cannot remove a potentially live workflow: " + plan.name);
          }
          referenced.push(id + "[" + i + "]");
        }
        if (!referenced.length) continue;
        refs.push(...referenced);
        imports.push("import { workflows as " + id + " } from " + JSON.stringify(bundle + rev.hash) + ";");
        retained.unshift(rev);
      }
      if (retained.length > limit) throw new Error("Pinned Premier revisions exceed maxPinnedDevRevisions; no state was removed");
      const next: State = { version: 1, active, retained };
      const content = JSON.stringify(next, null, 2) + "\n";
      if ((fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : undefined) !== prior) {
        throw new Error("Premier dev-lock.json changed in another process");
      }
      if (content !== prior) {
        if (fs.existsSync(file(active))) read(active);
        else atomic(file(active), code);
        atomic(lock, content);
      }
      prior = content;
      state = next;
      registryCode = [
        ...imports,
        "import { workflows as current } from " + JSON.stringify(bundle + active.hash) + ";",
        "export const workflows = Object.freeze([" + refs.join(",") + (refs.length ? "," : "") + "...current]);",
      ].join("\n");
      for (const rev of previous) {
        if (rev.hash !== active.hash && !retained.includes(rev)) fs.rmSync(file(rev), { force: true });
      }
    },
  };
}
