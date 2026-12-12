// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { compileFile, createCompilerSession, verifyProjectLock, type PremierConfig } from "@premierdev/cli";
import { normalizePath, type Plugin, type ResolvedConfig, type ViteDevServer } from "vite";
import { bundle, devArchive, snapshot, type DevOptions } from "./dev.ts";
import { cellFile, clean, containers, order, placement, prefix, registry, repos, rpc, type Entries } from "./placement.ts";

export interface PremierAppOptions extends DevOptions {
  /** One JavaScript or TypeScript entry per runtime, relative to Vite's root. */
  entries: Entries;
  /** Cell entries, contract gates and container names from premier.config.ts. */
  project?: PremierConfig;
  /** Server-only modules whose named exports form virtual:premier/repositories. */
  repositories?: readonly string[];
}

interface Workflow {
  export_name: string;
  durable_name: string;
  replay_plan_hash: string;
}

function compile(session: ReturnType<typeof createCompilerSession>, file: string) {
  if (session) return session.compileSource(fs.readFileSync(file), file, { sourceMap: true });
  const { ok, data, diagnostics } = compileFile(file);
  if (!ok) throw Object.assign(new Error(diagnostics.map(d => d.code + ": " + d.message).join("\n")), {
    diagnostics, dependencies: data?.dependencies,
  });
  return { code: data.jsCode!, sourceMap: data.sourceMap, metadata: data };
}

type Graph = ReturnType<typeof placement>;
const literal = (value: unknown) => JSON.stringify(value);
const frozen = (name: string, values: unknown[]) =>
  "export const " + name + " = Object.freeze(" + literal(values) + ".map(Object.freeze));";

function compileProject(graph: Graph, session: ReturnType<typeof createCompilerSession>) {
  const modules = new Map<string, ReturnType<typeof compile>>();
  const names = new Map<string, string>();
  const imports: string[] = [];
  const refs: string[] = [];
  const watched = new Set<string>();
  const workflows: Workflow[] = [];
  for (const file of graph.cellFiles) {
    const mod = compile(session, file);
    modules.set(file, mod);
    watched.add(file);
    for (const dep of mod.metadata.dependencies ?? []) watched.add(normalizePath(dep));
    const functions = (mod.metadata.functions ?? []) as Workflow[];
    if (!functions.length) throw new Error("No compiled workflows in " + file);
    for (const fn of functions) {
      const name = fn.durable_name;
      if (names.has(name)) throw new Error("Duplicate workflow " + name + " in " + names.get(name) + " and " + file);
      names.set(name, file);
      const local = "w" + refs.length;
      imports.push("import { " + fn.export_name + " as " + local + " } from " + literal(file) + ";");
      refs.push(local);
      workflows.push(fn);
    }
  }
  const code = imports.join("\n") + "\nexport const workflows = Object.freeze([" + refs.join(",") + "]);";
  return { modules, watched, workflows, code };
}

/** Build the application with Vite 8's Environment API and one compiler session. */
export function premierApp({ entries, repositories = [], project, ...dev }: PremierAppOptions): Plugin {
  let config: ResolvedConfig;
  let graph: Graph;
  const session = createCompilerSession();
  let compiled: ReturnType<typeof compileProject>;
  let archive: ReturnType<typeof devArchive> | undefined;
  let refresh = Promise.resolve();
  const selected = project?.cells?.flatMap(cell => cell.entry ? [cell.entry] : []);

  async function update(server: ViteDevServer, file?: string) {
    if (file) session?.invalidate([file]);
    const watched = await graph.scan(server.environments.cell);
    const candidate = compileProject(graph, session);
    const code = await snapshot(config, candidate.code, candidate.modules, candidate.watched);
    for (const dep of watched) candidate.watched.add(dep);
    await archive!.replace(code, candidate.workflows.map(fn => ({
      name: fn.durable_name, replayPlanHash: fn.replay_plan_hash,
    })));
    compiled = candidate;
    server.watcher.add([...compiled.watched]);
  }

  function check(role: string, id: string, importer?: string) {
    if (archive && role === "cell" && id.replace(/^\0/, "").startsWith(bundle)) return;
    graph.check(role, id, importer);
  }
  return {
    name: "premier-app",
    enforce: "pre",
    sharedDuringBuild: true,
    config(user) {
      const environments = Object.fromEntries(order.filter(role => entries[role]).map(role => [role, {
        consumer: role === "client" ? "client" : "server",
        ...((role === "worker" || role === "cell") && { resolve: {
          conditions: ["workerd", "worker", "module", "development|production"] as string[],
          noExternal: true as const, builtins: [/^cloudflare:/, /^node:/] as RegExp[],
        } }),
        build: {
          outDir: path.join(user.build?.outDir ?? "dist", role),
          ssr: role !== "client",
          copyPublicDir: role === "client",
          rolldownOptions: {
            input: path.resolve(user.root ?? ".", entries[role]!),
            preserveEntrySignatures: "strict",
            output: { format: "es", entryFileNames: "index.mjs" },
          },
        },
      } as const]));
      return { builder: { sharedConfigBuild: true }, environments };
    },
    configResolved(resolved) {
      config = resolved;
      graph = placement(config, entries, repositories, selected?.length ? selected : undefined);
      config.server.fs.deny.push("**/.premier/**");
    },
    async configureServer(server) {
      archive = devArchive(config.root, dev);
      await update(server);
    },
    async hotUpdate({ file, modules, server, read, type }) {
      file = normalizePath(file);
      if (!compiled.watched.has(file)) return;
      // Vite invokes client first, then all server environments for the same change.
      if (this.environment.name === "client") {
        refresh = refresh.catch(() => {}).then(async () => {
          if (type === "update") await read();
          await update(server, file);
        });
      }
      await refresh;
      const affected = new Set(modules);
      const graph = this.environment.moduleGraph;
      for (const cell of compiled.modules.keys()) {
        for (const mod of graph.getModulesByFile(cell) ?? []) affected.add(mod);
      }
      for (const id of [registry, rpc]) {
        const mod = graph.getModuleById("\0" + id);
        if (mod) affected.add(mod);
      }
      return [...affected];
    },
    async buildApp(builder) {
      for (const role of graph.roles) await graph.scan(builder.environments[role]);
      compiled = compileProject(graph, session);
      if (project?.typeOracle?.strictLocks || project?.typeOracle?.previousLock || fs.existsSync(path.join(config.root, "types.lock"))) {
        verifyProjectLock(config.root, {
          ...project, appId: project?.appId ?? "vite",
          cells: graph.cellFiles.map(entry => ({ className: "", binding: "", entry })),
          typeOracle: { ...project?.typeOracle, strictLocks: true },
        });
      }
      for (const role of graph.roles) await builder.build(builder.environments[role]);
    },
    resolveId: {
      filter: { id: /^(virtual:premier\/|node:|cloudflare:|@premierdev\/)/ },
      handler(id, importer) {
        check(this.environment.name, id, importer);
        if (id.startsWith(prefix)) return "\0" + id;
      },
    },
    load: {
      filter: { id: /(\.[cm]?[jt]sx?([?#]|$)|virtual:premier\/|\/\.premier\/)/ },
      handler(id) {
        check(this.environment.name, id);
        if (cellFile.test(clean(id))) return ""; // Keep raw source out of sourcesContent.
        if (id.startsWith("\0" + bundle)) return archive!.module(id.slice(bundle.length + 1));
        if (id === "\0" + registry) return archive?.registry ?? compiled.code;
        if (id === "\0" + rpc) return frozen("workflows", compiled.workflows.map(fn => ({ name: fn.durable_name })));
        if (id === "\0" + containers) return frozen("containers", (project?.containers ?? []).map(({ name }) => ({ name })));
        if (id === "\0" + repos) return graph.repoFiles.map(file => "export * from " + literal(file) + ";").join("\n");
      },
    },
    transform: {
      filter: { id: /\.(cell|durable)\.ts([?#]|$)/ },
      handler(_code, id) {
        const file = clean(id);
        const mod = compiled.modules.get(file);
        if (!mod) throw new Error("Unexpected cell module " + id);
        for (const dep of mod.metadata.dependencies ?? []) this.addWatchFile(dep);
        if (this.environment.name === "cell") return { code: mod.code, map: mod.sourceMap };
        const stubs = (mod.metadata.functions as Workflow[]).map(fn =>
          "export const " + fn.export_name + " = Object.freeze({ name: " + literal(fn.durable_name) + " });");
        return { code: stubs.join("\n"), map: null };
      },
    },
  };
}
