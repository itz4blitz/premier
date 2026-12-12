// SPDX-License-Identifier: MIT OR Apache-2.0
// Private transport adapter. Microsoft owns the native MessagePack protocol. Only
// normalized boundary queries pass through Premier's newline-delimited JSON pipe.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

interface Declaration {
  path: string;
  resolve(): { pos: number; end: number } | undefined;
}
interface SymbolInfo { name: string; flags: number; declarations: Declaration[] }
interface SyntaxNode {
  pos: number;
  end: number;
  getStart(source: Source): number;
  forEachChild(visitor: (child: SyntaxNode) => SyntaxNode | undefined): SyntaxNode | undefined;
}
interface Source extends SyntaxNode {
  text: string;
  fileName: string;
  statements: Array<{ moduleSpecifier?: { text: string; pos: number; end: number } }>;
}
interface Diagnostic { pos: number; end: number; category: number; code: number; text: string }
interface Project {
  program: {
    getSourceFile(file: string): Source | undefined;
    getSyntacticDiagnostics(file: string): Diagnostic[];
    getSemanticDiagnostics(file: string): Diagnostic[];
  };
  checker: {
    getTypeAtLocation(node: SyntaxNode): object | undefined;
    typeToString(type: object, enclosing?: object, flags?: number): string;
    getSymbolAtPosition(file: string, pos: number): SymbolInfo | undefined;
    getAliasedSymbol(symbol: SymbolInfo): SymbolInfo;
    getSymbolAtLocation(node: Source): SymbolInfo | undefined;
    getExportsOfModule(symbol: SymbolInfo): SymbolInfo[];
    getTypeOfSymbol(symbol: SymbolInfo): object | undefined;
    getDeclaredTypeOfSymbol(symbol: SymbolInfo): object;
  };
}
interface Snapshot { getProject(file: string): Project | undefined; dispose(): void }
interface NativeApi {
  API: new (options: { cwd: string; tsserverPath?: string }) => {
    updateSnapshot(options: { openProjects: string[] }): Snapshot;
    close(): void;
  };
  SymbolFlags: { Alias: number; Value: number };
  DiagnosticCategory: { Error: number };
}
interface Request { file: string; start?: number; end?: number; specifier?: string }

function atSpan(source: Source, start: number, end: number): SyntaxNode | undefined {
  // Query the whole expression. The first token of an overloaded call names the
  // function, while the value that reaches a checkpoint is its inferred result.
  let node: SyntaxNode = source;
  for (;;) {
    const child = node.forEachChild(candidate => candidate.pos <= start && candidate.end >= end ? candidate : undefined);
    if (!child) return undefined;
    if (child.end === end && child.getStart(source) === start) return child;
    node = child;
  }
}

function connect() {
  const config = path.resolve(process.argv[2]);
  if (!fs.statSync(config, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing tsconfig: " + config);
  let native: NativeApi;
  try {
    native = createRequire(config)("typescript/unstable/sync") as NativeApi;
  } catch (err) {
    throw new Error("tsgo-ipc requires TypeScript 7 in the project. " + (err as Error).message);
  }
  const binary = process.env.PREMIER_TSGO_BIN;
  const api = new native.API({ cwd: path.dirname(config), ...(binary ? { tsserverPath: binary } : {}) });
  let snapshot: Snapshot;
  let project: Project;
  try {
    snapshot = api.updateSnapshot({ openProjects: [config] });
    const result = snapshot.getProject(config);
    if (!result) throw new Error("Cannot open TypeScript project " + config);
    project = result;
  } catch (err) {
    api.close();
    throw err;
  }
  const { program, checker } = project;
  function describe(symbol: SymbolInfo) {
    const decl = symbol.declarations[0];
    const node = decl?.resolve();
    const source = decl && program.getSourceFile(decl.path);
    const bytes = (at: number) => Buffer.byteLength(source?.text.slice(0, at) ?? "");
    const isTypeOnly = !(symbol.flags & native.SymbolFlags.Value);
    const type = isTypeOnly ? checker.getDeclaredTypeOfSymbol(symbol) : checker.getTypeOfSymbol(symbol);
    return {
      name: symbol.name, file: source?.fileName, isTypeOnly,
      start: bytes(node?.pos ?? 0), end: bytes(node?.end ?? 0),
      typeString: type ? checker.typeToString(type, undefined, 1) : "unknown",
    };
  }
  return {
    query(method: string, input: Request): unknown {
      const file = path.resolve(input.file);
      const source = program.getSourceFile(file);
      if (!source) throw new Error(file + " is not part of " + config);
      if (method === "diagnostics") {
        const point = (index: number) => {
          const lines = source.text.slice(0, index).split("\n");
          return { line: lines.length - 1, col_utf16: lines.at(-1)!.length };
        };
        return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
          .filter(d => d.category === native.DiagnosticCategory.Error)
          .map(d => ({ code: "TS" + d.code, message: d.text, severity: "Error", start: point(d.pos), end: point(d.end) }));
      }
      if (method === "resolveModule") {
        const module = source.statements.find(s => s.moduleSpecifier?.text === input.specifier)?.moduleSpecifier;
        if (!module) return null;
        const name = checker.getSymbolAtPosition(file, module.end - 1);
        const declaration = name?.declarations[0];
        return declaration ? program.getSourceFile(declaration.path)?.fileName ?? null : null;
      }
      // Oxc uses UTF-8 byte offsets, whereas Microsoft's Node client uses UTF-16.
      const bytes = Buffer.from(source.text);
      const pos = bytes.toString("utf8", 0, input.start ?? 0).length;
      if (method === "getTypeAtPosition") {
        const node = atSpan(source, pos, bytes.toString("utf8", 0, input.end).length);
        const type = node && checker.getTypeAtLocation(node);
        return { typeString: type ? checker.typeToString(type, undefined, 1) : "unknown" };
      }
      if (method === "getSymbolAtPosition") {
        const symbol = checker.getSymbolAtPosition(file, pos);
        if (!symbol) return null;
        return describe(symbol.flags & native.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
      }
      if (method === "getModuleExports") {
        const symbol = checker.getSymbolAtLocation(source);
        return symbol ? checker.getExportsOfModule(symbol).map(describe) : [];
      }
      throw new Error("Unknown type query " + method);
    },
    close() { try { snapshot.dispose(); } finally { api.close(); } },
  };
}

let session: ReturnType<typeof connect> | undefined;
try {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    const [, id, method, params] = JSON.parse(line) as [number, number, string, Request];
    try {
      session ??= connect();
      process.stdout.write(JSON.stringify([1, id, method, session.query(method, params)]) + "\n");
    } catch (err) {
      process.stdout.write(JSON.stringify([2, id, (err as Error).message]) + "\n");
    }
  }
} finally {
  session?.close();
}
