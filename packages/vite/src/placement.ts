// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { createIdResolver, normalizePath, parseAst, transformWithOxc, type ResolvedConfig } from "vite";

export const order = ["cell", "container", "worker", "client"] as const;
export type Role = typeof order[number];
export type Entries = Record<Exclude<Role, "container">, string> & { container?: string };
export const cellFile = /\.(cell|durable)\.ts$/;
export const prefix = "virtual:premier/";
export const registry = prefix + "cell-registry";
export const repos = prefix + "repositories";
export const containers = prefix + "container-manifest";
export const rpc = prefix + "rpc-manifest";
export const clean = (id: string) => normalizePath(id.split(/[?#]/, 1)[0]);

function deny(role: string, id: string, importer?: string): never {
  throw new Error("PREMIER_E401: " + role + " cannot import " + id + (importer ? " from " + importer : ""));
}

// Inspect the erased program. Type-only imports are deliberately not runtime crossings.
function* imports(node: unknown, file: string): Generator<string> {
  if (!node || typeof node !== "object") return;
  const { type, source, callee, arguments: args } = node as {
    type?: string; source?: { value?: unknown }; arguments?: Array<{ value?: string }>;
    callee?: { name?: string; object?: { name?: string }; property?: { name?: string } };
  };
  if (type === "ImportDeclaration" || type === "ExportAllDeclaration" ||
      type === "ExportNamedDeclaration" || type === "ImportExpression") {
    if (typeof source?.value === "string") yield source.value;
  }
  // Vite can inline new URL("./x.cell.ts", import.meta.url) before the loader sees the file.
  if (type === "NewExpression" && callee?.name === "URL" && typeof args?.[0]?.value === "string" && args.length > 1) {
    yield args[0].value + "?url";
  }
  if (type === "CallExpression" && callee?.object?.name === "premier" &&
      callee.property?.name === "durable" && !cellFile.test(file)) {
    throw new Error("PREMIER_E401: move premier.durable to a *.cell.ts module: " + file);
  }
  for (const child of Object.values(node)) yield* imports(child, file);
}

export function placement(config: ResolvedConfig, entries: Entries, repositories: readonly string[], cells?: string[]) {
  const abs = (file: string) => normalizePath(fs.realpathSync.native(path.resolve(config.root, file)));
  const owners = new Map<string, Role>();
  const roles = order.filter(role => entries[role]);
  const owned = (name: string, role: Role) => {
    const file = abs(name);
    if (owners.has(file) && owners.get(file) !== role) deny(role, file);
    owners.set(file, role);
    return file;
  };
  const roots = new Map(roles.map(role => [role, owned(entries[role]!, role)]));
  const repoFiles = repositories.map(file => owned(file, "cell"));
  const cellFiles = [...new Set((cells ?? fs.globSync("**/*.{cell,durable}.ts", {
    cwd: config.root, exclude: ["**/node_modules/**", "**/dist/**", "**/.*/**"],
  })).map(file => owned(file, "cell")))].sort();
  if (!cellFiles.length || cellFiles.some(id => !cellFile.test(id))) {
    throw new Error("Expected at least one *.cell.ts or *.durable.ts workflow module");
  }
  const known = new Set(cellFiles);
  if (config.publicDir && fs.existsSync(config.publicDir)) {
    for (const file of fs.globSync("**/*", { cwd: config.publicDir })) {
      const absolute = abs(path.join(config.publicDir, file));
      if (owners.has(absolute) || /\.(cell|durable|worker|container|repo|server)\.[cm]?[jt]sx?$/.test(file)) {
        deny("publicDir", absolute);
      }
    }
  }

  // Repeat this in the loader. Vite plugins can synthesize edges after the preflight,
  // including glob imports, aliases and assets that do not occur in the Oxc AST.
  function check(role: string, id: string, importer?: string) {
    const file = clean(id).replace(/^\0/, "");
    const declared = /\.(worker|client|container|repo|server)\.[cm]?[jt]sx?$/.exec(file)?.[1];
    const owner = owners.get(file) ?? (declared === "repo" ? "cell" : declared);
    if (file === registry || file === repos) {
      if (role !== "cell") deny(role, id, importer);
    } else if (file === containers) {
      if (role !== "worker" && role !== "cell" && role !== "container") deny(role, id, importer);
    } else if (file.startsWith(prefix) && file !== rpc) deny(role, id, importer);
    if (file.includes("/.premier/")) deny(role, id, importer);
    if (role === "client" && (isBuiltin(file) || /^(cloudflare:|@premierdev\/(?:runtime|cli)(?:\/|$))/.test(file))) deny(role, id, importer);
    if (cellFile.test(file)) {
      if (!known.has(file) || !["client", "cell", "worker"].includes(role)) deny(role, id, importer);
    } else if (owner && (owner === "server" ? role === "client" : owner !== role)) deny(role, id, importer);
    if (owner || cellFile.test(file)) {
      for (const key of new URLSearchParams(id.split("?")[1]).keys()) {
        if (!["v", "t", "import"].includes(key)) deny(role, id, importer);
      }
    }
  }

  const resolve = createIdResolver(config);
  async function scan(environment: Parameters<typeof resolve>[0]) {
    const role = environment.name as Role;
    const files = new Set([roots.get(role)!]);
    if (role === "cell") for (const file of [...cellFiles, ...repoFiles]) files.add(file);
    for (const file of files) {
      if (!/\.[cm]?[jt]sx?$/.test(file) || file.includes("/node_modules/")) continue;
      const source = fs.readFileSync(file, "utf8");
      const { code } = await transformWithOxc(source, file, { sourcemap: false }, undefined, config);
      for (const specifier of imports(parseAst(code), file)) {
        if (specifier.startsWith(prefix) || isBuiltin(specifier) || specifier.startsWith("cloudflare:")) {
          check(role, specifier, file);
          continue;
        }
        if (specifier.startsWith("@premierdev/")) check(role, specifier, file);
        const id = await resolve(environment, specifier, file);
        if (!id) continue; // Custom resolvers run during bundling, guarded again at load.
        check(role, id, file);
        if (role !== "cell" && cellFile.test(clean(id))) continue; // A workflow reference is a leaf.
        if (path.isAbsolute(id) && !id.includes("?")) files.add(clean(id));
      }
    }
    return files;
  }
  return { roles, cellFiles, repoFiles, check, scan };
}
