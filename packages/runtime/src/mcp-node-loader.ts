// SPDX-License-Identifier: MIT OR Apache-2.0
// Air-gapped Node child-process (`--permission --disallow-code-generation-from-strings`) + V8 `node:vm`
// CodeModeLoader for local/self-hosted MCP Code Mode execution (ADR-0020 §1.3).
// Enforces OS/Node permission model (zero fs/child/worker/addon), V8 no-codegen (blocks eval/Function/Wasm),
// empty `env: {}`, neutered network modules, isolated V8 vm realm with snapshotted intrinsics & frozen host
// prototypes, parent-enforced UTF-8 console & IPC byte bounds, hard `SIGKILL` timeout, and JSON-only IPC
// to `ExecutionHostStub.invoke` (never exposes `sealedRef` to child).

import { spawn } from "node:child_process";
import { truncateUtf8Console, validateCodeModeSnippet, type CodeModeLoader, type CodeModeRunResult } from "./mcp.ts";

const MAX_IPC_ARGS_JSON_BYTES = 512 * 1024;
const MAX_IPC_RESULT_JSON_BYTES = 4 * 1024 * 1024;

const CHILD_BOOTSTRAP = `
"use strict";
const vm = require("node:vm");

// Snapshot host intrinsics BEFORE any untrusted code runs in this child process.
const _JSON_stringify = JSON.stringify;
const _JSON_parse = JSON.parse;
const _ObjectCreate = Object.create;
const _ObjectFreeze = Object.freeze;
const _ObjectDefineProperty = Object.defineProperty;
const _ObjectKeys = Object.keys;
const _ObjectGetPrototypeOf = Object.getPrototypeOf;
const _arrPush = Function.prototype.call.bind(Array.prototype.push);
const _arrJoin = Function.prototype.call.bind(Array.prototype.join);
const _bufFrom = Buffer.from.bind(Buffer);
const _bufByteLength = Buffer.byteLength.bind(Buffer);
const _bufSubarray = Function.prototype.call.bind(Uint8Array.prototype.subarray);
const _bufToString = Function.prototype.call.bind(Buffer.prototype.toString);
const _processSend = typeof process.send === "function" ? process.send.bind(process) : null;
const _processExit = process.exit.bind(process);
const _setTimeout = setTimeout;
const _String = String;
const _Error = Error;
const _MathMax = Math.max;

// Belt-and-suspenders: neuter outbound Node networking modules (including tls.TLSSocket, http/https.Agent, dns/promises, ClientRequest, Server, dgram.send).
const denyNet = () => {
  const e = new _Error("PREMIER_E_CODEMODE_EGRESS_DENIED: Network egress is disabled inside air-gapped Code Mode isolate (globalOutbound: null)");
  e.code = "PREMIER_E_CODEMODE_EGRESS_DENIED";
  throw e;
};
for (const modName of ["node:net", "node:tls", "node:http", "node:https", "node:http2", "node:dgram", "node:dns", "node:dns/promises"]) {
  try {
    const m = require(modName);
    for (const fn of ["connect", "createConnection", "request", "get", "createSocket", "createServer", "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveTxt", "resolveSrv", "resolveMx", "resolveCname", "reverse"]) {
      if (typeof m[fn] === "function") {
        try { _ObjectDefineProperty(m, fn, { value: denyNet, writable: false, configurable: false }); } catch {}
      }
    }
    for (const ctorName of ["Socket", "TLSSocket", "Agent", "Server", "ClientRequest", "Resolver"]) {
      const C = m[ctorName];
      if (C && C.prototype) {
        for (const meth of ["connect", "createConnection", "addRequest", "send", "listen", "resolve", "resolve4", "resolve6"]) {
          if (typeof C.prototype[meth] === "function") {
            try { _ObjectDefineProperty(C.prototype, meth, { value: denyNet, writable: false, configurable: false }); } catch {}
          }
        }
      }
      if (typeof C === "function" && (ctorName === "TLSSocket" || ctorName === "Agent" || ctorName === "ClientRequest" || ctorName === "Server" || ctorName === "Resolver")) {
        try { _ObjectDefineProperty(m, ctorName, { value: denyNet, writable: false, configurable: false }); } catch {}
      }
    }
  } catch {}
}
for (const k of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) {
  try { _ObjectDefineProperty(globalThis, k, { value: denyNet, writable: false, configurable: false }); } catch {}
}
for (const pk of ["binding", "_linkedBinding", "dlopen", "getBuiltinModule"]) {
  try { _ObjectDefineProperty(process, pk, { value: denyNet, writable: false, configurable: false }); } catch {}
}

function truncateUtf8(str, maxBytes) {
  if (maxBytes <= 0) return "";
  const buf = _bufFrom(str, "utf8");
  if (buf.byteLength <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return _bufToString(_bufSubarray(buf, 0, end), "utf8");
}

function safeSend(msg, andExitCode) {
  try {
    if (_processSend) {
      if (typeof andExitCode === "number") {
        let exited = false;
        const exitNow = () => {
          if (exited) return;
          exited = true;
          _processExit(andExitCode);
        };
        const t = _setTimeout(exitNow, 50);
        if (t && typeof t.unref === "function") t.unref();
        _processSend(msg, exitNow);
        return;
      }
      _processSend(msg);
      return;
    }
  } catch {}
  if (typeof andExitCode === "number") _processExit(andExitCode);
}

function safeHostExtractError(err) {
  const errObj = _ObjectCreate(null);
  let name = "Error";
  let code = undefined;
  let message = "Code Mode execution error";
  try {
    if (typeof err === "string") {
      message = err;
    } else if (err && (typeof err === "object" || typeof err === "function")) {
      try { if (typeof err.name === "string") name = err.name; } catch {}
      try { if (typeof err.code === "string") code = err.code; } catch {}
      let gotMsg = false;
      try {
        if (typeof err.message === "string") {
          message = err.message;
          gotMsg = true;
        }
      } catch {}
      if (!gotMsg) {
        try { message = _String(err); } catch {}
      }
    } else {
      try { message = _String(err); } catch {}
    }
  } catch {}
  errObj.name = name;
  errObj.code = code;
  errObj.message = message;
  return errObj;
}

function makeDoneMsg(ok, extra) {
  const m = _ObjectCreate(null);
  m.kind = "done";
  m.ok = ok;
  const keys = _ObjectKeys(extra);
  for (let i = 0; i < keys.length; i++) m[keys[i]] = extra[keys[i]];
  return m;
}

let activeConsoleChunks = null;
let activeConsoleTruncated = () => false;

process.on("uncaughtException", (err) => {
  const consoleOut = activeConsoleChunks ? _arrJoin(activeConsoleChunks, "") : "";
  safeSend(makeDoneMsg(false, { error: safeHostExtractError(err), console: consoleOut, consoleTruncated: activeConsoleTruncated() }), 1);
});

process.on("unhandledRejection", (reason) => {
  const consoleOut = activeConsoleChunks ? _arrJoin(activeConsoleChunks, "") : "";
  safeSend(makeDoneMsg(false, { error: safeHostExtractError(reason), console: consoleOut, consoleTruncated: activeConsoleTruncated() }), 1);
});

let rpcSeq = 0;
const pending = new Map();
let started = false;

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "rpc_res") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    try {
      if (msg.ok) entry.resolve(typeof msg.valueJson === "string" ? msg.valueJson : "null");
      else entry.reject(typeof msg.errorJson === "string" ? msg.errorJson : '{"name":"Error","message":"Host tool error"}');
    } catch {}
    return;
  }
  if (msg.kind !== "run" || started) return;
  started = true;

  const { code, allowedToolNames, maxConsoleBytes } = msg;
  let consoleBytes = 0;
  let consoleTruncated = false;
  const consoleChunks = [];
  activeConsoleChunks = consoleChunks;
  activeConsoleTruncated = () => consoleTruncated;

  // Host callbacks accept ONLY primitive strings and NEVER throw host-realm objects into the VM!
  const pushLogLine = (line) => {
    try {
      if (consoleTruncated || typeof line !== "string") return;
      const text = line + "\\n";
      const byteLen = _bufByteLength(text, "utf8");
      if (consoleBytes + byteLen > maxConsoleBytes) {
        const remaining = _MathMax(0, maxConsoleBytes - consoleBytes);
        if (remaining > 0) {
          const sliced = truncateUtf8(text, remaining);
          if (sliced.length > 0) {
            _arrPush(consoleChunks, sliced);
            consoleBytes += _bufByteLength(sliced, "utf8");
          }
        }
        consoleTruncated = true;
        return;
      }
      consoleBytes += byteLen;
      _arrPush(consoleChunks, text);
    } catch {}
  };

  const dispatchRpcJson = (toolName, argsJson, onResolve, onReject) => {
    try {
      if (typeof toolName !== "string" || typeof argsJson !== "string") {
        try { onReject('{"name":"TypeError","code":"PREMIER_E_VALIDATION","message":"Invalid RPC arguments"}'); } catch {}
        return;
      }
      const id = ++rpcSeq;
      pending.set(id, { resolve: onResolve, reject: onReject });
      const req = _ObjectCreate(null);
      req.kind = "rpc_req";
      req.id = id;
      req.toolName = toolName;
      req.argsJson = argsJson;
      safeSend(req);
    } catch {}
  };

  // Fresh V8 vm realm with strings & wasm code generation strictly disabled.
  const sandbox = _ObjectCreate(null);
  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  // Install vm-realm globals using ONLY snapshotted vm-realm intrinsics so user prototype poisoning cannot leak host objects!
  const setupScript = new vm.Script(\`
    "use strict";
    (function(__allowed, __dispatch, __logLine) {
      const _Error = Error;
      const _TypeError = TypeError;
      const _String = String;
      const _Promise = Promise;
      const _WeakSet = WeakSet;
      const _Proxy = Proxy;
      const _JSON_stringify = JSON.stringify;
      const _JSON_parse = JSON.parse;
      const _ObjectCreate = Object.create;
      const _ObjectFreeze = Object.freeze;
      const _ObjectDefineProperty = Object.defineProperty;
      const _hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
      const _arrPush = Function.prototype.call.bind(Array.prototype.push);
      const _arrJoin = Function.prototype.call.bind(Array.prototype.join);
      const _wsHas = Function.prototype.call.bind(WeakSet.prototype.has);
      const _wsAdd = Function.prototype.call.bind(WeakSet.prototype.add);

      const egressErr = () => {
        const e = new _Error("PREMIER_E_CODEMODE_EGRESS_DENIED: Network egress is disabled inside air-gapped Code Mode isolate (globalOutbound: null)");
        e.code = "PREMIER_E_CODEMODE_EGRESS_DENIED";
        throw e;
      };
      const importErr = () => {
        const e = new _Error("PREMIER_E_CODEMODE_IMPORT_FORBIDDEN: Module imports are forbidden inside air-gapped Code Mode snippets");
        e.code = "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN";
        throw e;
      };
      for (const k of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) {
        _ObjectDefineProperty(globalThis, k, { value: egressErr, writable: false, configurable: false });
      }
      _ObjectDefineProperty(globalThis, "require", { value: importErr, writable: false, configurable: false });
      _ObjectDefineProperty(globalThis, "process", {
        value: _ObjectFreeze({ env: _ObjectFreeze(_ObjectCreate(null)), versions: _ObjectFreeze(_ObjectCreate(null)) }),
        writable: false,
        configurable: false,
      });

      const formatOne = (v) => {
        if (typeof v === "string") return v;
        const seen = new _WeakSet();
        try {
          const s = _JSON_stringify(v, (_k, val) => {
            if (typeof val === "bigint") return _String(val) + "n";
            if (typeof val === "object" && val !== null) {
              if (_wsHas(seen, val)) return "[Circular]";
              _wsAdd(seen, val);
            }
            return val;
          });
          return typeof s === "string" ? s : _String(v);
        } catch {
          try { return _String(v); } catch { return "[Unprintable]"; }
        }
      };
      const emitLog = (...args) => {
        const parts = [];
        for (let i = 0; i < args.length; i++) _arrPush(parts, formatOne(args[i]));
        const joined = _arrJoin(parts, " ");
        if (typeof joined === "string") __logLine(joined);
      };
      _ObjectDefineProperty(globalThis, "console", {
        value: _ObjectFreeze({ log: emitLog, info: emitLog, warn: emitLog, error: emitLog, debug: emitLog }),
        writable: false,
        configurable: false,
      });

      const invokeTool = (toolName, args) =>
        new _Promise((resolve, reject) => {
          if (typeof toolName !== "string") {
            reject(new _TypeError("Tool name must be a string"));
            return;
          }
          let argsJson = "null";
          try {
            const s = _JSON_stringify(args === undefined ? null : args);
            argsJson = typeof s === "string" ? s : "null";
          } catch (e) {
            reject(new _TypeError("Tool arguments must be JSON-serializable: " + (e && typeof e.message === "string" ? e.message : _String(e))));
            return;
          }
          __dispatch(
            toolName,
            argsJson,
            (valJson) => {
              try {
                resolve(valJson === "undefined" ? undefined : _JSON_parse(valJson));
              } catch (e) {
                reject(e);
              }
            },
            (errJson) => {
              let errObj = null;
              try { errObj = _JSON_parse(errJson); } catch {}
              const err = new _Error(errObj && typeof errObj.message === "string" ? errObj.message : "Host tool error");
              err.name = errObj && typeof errObj.name === "string" ? errObj.name : "Error";
              if (errObj && typeof errObj.code === "string") err.code = errObj.code;
              reject(err);
            }
          );
        });

      const base = _ObjectCreate(null);
      for (let i = 0; i < __allowed.length; i++) {
        const name = _String(__allowed[i]);
        base[name] = (args) => invokeTool(name, args);
      }
      const premierProxy = new _Proxy(_ObjectFreeze(base), {
        get(target, prop) {
          if (typeof prop === "symbol") return undefined;
          if (_hasOwn(target, prop)) return target[prop];
          return (args) => invokeTool(_String(prop), args);
        },
      });
      _ObjectDefineProperty(globalThis, "premier", { value: premierProxy, writable: false, configurable: false });
      const helpers = _ObjectCreate(null);
      helpers.stringify = (val) => _JSON_stringify(val === undefined ? null : val);
      helpers.makeImportError = () => {
        const e = new _Error("PREMIER_E_CODEMODE_IMPORT_FORBIDDEN: Dynamic imports are forbidden inside air-gapped Code Mode snippets");
        e.code = "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN";
        return e;
      };
      helpers.extractErrorJson = (err) => {
        const out = _ObjectCreate(null);
        let name = "Error";
        let code = undefined;
        let message = "Code Mode execution error";
        try {
          if (typeof err === "string") {
            message = err;
          } else if (err && (typeof err === "object" || typeof err === "function")) {
            try { if (typeof err.name === "string") name = err.name; } catch {}
            try { if (typeof err.code === "string") code = err.code; } catch {}
            let gotMsg = false;
            try {
              if (typeof err.message === "string") {
                message = err.message;
                gotMsg = true;
              }
            } catch {}
            if (!gotMsg) {
              try { message = _String(err); } catch {}
            }
          } else {
            try { message = _String(err); } catch {}
          }
        } catch {}
        out.name = name;
        out.code = code;
        out.message = message;
        return _JSON_stringify(out);
      };
      return _ObjectFreeze(helpers);
    })
  \`);
  const installer = setupScript.runInContext(ctx);
  const vmHelpers = installer(allowedToolNames, dispatchRpcJson, pushLogLine);

  // Deep-freeze ALL child host intrinsics (constructors + prototypes, including TypeError, Error, Function, Promise)
  // right before executing untrusted VM code so even a Node-internal host-realm error cannot mutate ANY host primordial!
  const AsyncFn = _ObjectGetPrototypeOf(async function () {}).constructor;
  const GenFn = _ObjectGetPrototypeOf(function* () {}).constructor;
  const TypedArrayProto = _ObjectGetPrototypeOf(Uint8Array.prototype);
  const toFreeze = [
    Object, Object.prototype,
    Function, Function.prototype,
    AsyncFn, AsyncFn.prototype,
    GenFn, GenFn.prototype,
    Array, Array.prototype,
    Error, Error.prototype,
    TypeError, TypeError.prototype,
    RangeError, RangeError.prototype,
    SyntaxError, SyntaxError.prototype,
    ReferenceError, ReferenceError.prototype,
    URIError, URIError.prototype,
    EvalError, EvalError.prototype,
    AggregateError, AggregateError.prototype,
    Promise, Promise.prototype,
    String, String.prototype,
    Number, Number.prototype,
    Boolean, Boolean.prototype,
    Symbol, Symbol.prototype,
    RegExp, RegExp.prototype,
    Map, Map.prototype,
    Set, Set.prototype,
    WeakMap, WeakMap.prototype,
    WeakSet, WeakSet.prototype,
    TypedArrayProto, Uint8Array, Uint8Array.prototype,
    ArrayBuffer, ArrayBuffer.prototype,
    Buffer, Buffer.prototype,
    Date, Date.prototype,
    Reflect, Proxy, JSON, Math,
  ];
  for (let i = 0; i < toFreeze.length; i++) {
    try { if (toFreeze[i]) _ObjectFreeze(toFreeze[i]); } catch {}
  }

  const rejectDynamicImport = () => {
    throw vmHelpers.makeImportError();
  };

  try {
    const userScript = new vm.Script('"use strict";\\n(async () => {\\n' + code + '\\n})()', {
      filename: "codemode-snippet.js",
      importModuleDynamically: rejectDynamicImport,
    });
    const result = await userScript.runInContext(ctx);
    let resultJson = "null";
    try {
      const s = vmHelpers.stringify(result);
      if (typeof s !== "string") {
        const ne = new _Error("PREMIER_E_CODEMODE_NON_JSON: Code Mode return value must be JSON-serializable");
        ne.code = "PREMIER_E_CODEMODE_NON_JSON";
        throw ne;
      }
      resultJson = s;
    } catch (serErr) {
      const info = safeHostExtractError(serErr);
      const ne = new _Error("PREMIER_E_CODEMODE_NON_JSON: Code Mode return value must be JSON-serializable: " + info.message);
      ne.code = "PREMIER_E_CODEMODE_NON_JSON";
      throw ne;
    }
    safeSend(
      makeDoneMsg(true, {
        resultJson,
        console: _arrJoin(consoleChunks, ""),
        consoleTruncated,
      }),
      0,
    );
  } catch (err) {
    let errObj = null;
    try {
      const rawJson = vmHelpers.extractErrorJson(err);
      if (typeof rawJson === "string") errObj = _JSON_parse(rawJson);
    } catch {}
    if (!errObj || typeof errObj !== "object") errObj = safeHostExtractError(err);
    const errName = typeof errObj.name === "string" ? errObj.name : "Error";
    const msgText = typeof errObj.message === "string" ? errObj.message : "Code Mode execution error";
    const errCode = typeof errObj.code === "string" ? errObj.code : undefined;
    const isImportSyntax = errName === "SyntaxError" && /import|export/i.test(msgText);
    const cleanErr = _ObjectCreate(null);
    cleanErr.name = errName;
    cleanErr.code = errCode ?? (isImportSyntax ? "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN" : undefined);
    cleanErr.message = msgText;
    safeSend(
      makeDoneMsg(false, {
        error: cleanErr,
        console: _arrJoin(consoleChunks, ""),
        consoleTruncated,
      }),
      0,
    );
  }
});
`;

/**
 * Create an air-gapped Node child-process (`--permission --disallow-code-generation-from-strings`) + `node:vm`
 * `CodeModeLoader` matching Cloudflare's `env.LOADER.load({ globalOutbound: null, env: { HOST } })` contract.
 */
export function createNodeCodeModeLoader(opts: { maxOldGenerationSizeMb?: number } = {}): CodeModeLoader {
  const rawMem = opts.maxOldGenerationSizeMb ?? 64;
  const maxMemMb = Number.isFinite(rawMem) ? Math.max(16, Math.min(256, Math.floor(rawMem))) : 64;

  return {
    async load(spec): Promise<CodeModeRunResult> {
      if (spec.globalOutbound !== null) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_EGRESS: Code Mode requires globalOutbound: null"), {
          code: "PREMIER_E_CODEMODE_EGRESS",
        });
      }

      // ECMA-262 lexer pre-validation rejects static/dynamic imports, exports, require, eval, HTML comments, and brace breakouts.
      validateCodeModeSnippet(spec.code);

      const maxConsoleBytes = Number.isFinite(spec.maxConsoleBytes)
        ? Math.max(256, Math.min(64 * 1024, Math.floor(spec.maxConsoleBytes)))
        : 64 * 1024;
      const timeoutMs = Number.isFinite(spec.timeoutMs)
        ? Math.max(100, Math.min(30_000, Math.floor(spec.timeoutMs)))
        : 10_000;

      return new Promise<CodeModeRunResult>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--permission",
            "--disallow-code-generation-from-strings",
            "--experimental-vm-modules",
            `--max-old-space-size=${maxMemMb}`,
            "-e",
            CHILD_BOOTSTRAP,
          ],
          {
            env: {},
            stdio: ["ignore", "ignore", "ignore", "ipc"],
            windowsHide: true,
          },
        );

        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            child.kill("SIGKILL");
          } catch {}
          fn();
        };

        const sendToChild = (payload: unknown): boolean => {
          if (settled || !child.connected) return false;
          try {
            child.send(payload as never);
            return true;
          } catch {
            return false;
          }
        };

        const timer = setTimeout(() => {
          finish(() =>
            reject(
              Object.assign(
                new Error(`PREMIER_E_CODEMODE_TIMEOUT: Air-gapped Code Mode execution timed out after ${timeoutMs}ms`),
                { code: "PREMIER_E_CODEMODE_TIMEOUT" },
              ),
            ),
          );
        }, timeoutMs);
        timer.unref?.();

        child.on("message", (msg: any) => {
          if (!msg || typeof msg !== "object") return;
          if (msg.kind === "rpc_req") {
            if (typeof msg.argsJson !== "string" || Buffer.byteLength(msg.argsJson, "utf8") > MAX_IPC_ARGS_JSON_BYTES) {
              sendToChild({
                kind: "rpc_res",
                id: msg.id,
                ok: false,
                errorJson: JSON.stringify({
                  name: "RangeError",
                  code: "PREMIER_E_VALIDATION",
                  message: `Tool arguments exceed ${MAX_IPC_ARGS_JSON_BYTES} byte limit`,
                }),
              });
              return;
            }
            let parsedArgs: unknown = null;
            try {
              parsedArgs = JSON.parse(msg.argsJson);
            } catch {
              sendToChild({
                kind: "rpc_res",
                id: msg.id,
                ok: false,
                errorJson: JSON.stringify({ name: "TypeError", code: "PREMIER_E_VALIDATION", message: "Invalid JSON tool arguments" }),
              });
              return;
            }
            void spec.env.HOST.invoke(spec.sealedRef, String(msg.toolName), parsedArgs).then(
              (value) => {
                if (settled) return;
                let valueJson: string;
                try {
                  const s = JSON.stringify(value === undefined ? null : value);
                  if (s === undefined) {
                    throw new TypeError("Host tool returned a non-JSON-serializable value");
                  }
                  valueJson = s;
                } catch (serErr) {
                  const se = serErr instanceof Error ? serErr : new Error(String(serErr));
                  sendToChild({
                    kind: "rpc_res",
                    id: msg.id,
                    ok: false,
                    errorJson: JSON.stringify({ name: se.name, code: "PREMIER_E_MCP_NON_JSON_RETURN", message: se.message }),
                  });
                  return;
                }
                sendToChild({ kind: "rpc_res", id: msg.id, ok: true, valueJson });
              },
              (err: unknown) => {
                if (settled) return;
                const e = err instanceof Error ? err : new Error(String(err));
                sendToChild({
                  kind: "rpc_res",
                  id: msg.id,
                  ok: false,
                  errorJson: JSON.stringify({ name: e.name, code: (e as { code?: string }).code, message: e.message }),
                });
              },
            );
            return;
          }
          if (msg.kind === "done") {
            const clampedConsole = truncateUtf8Console(typeof msg.console === "string" ? msg.console : "", maxConsoleBytes);
            if (msg.ok) {
              if (typeof msg.resultJson === "string" && Buffer.byteLength(msg.resultJson, "utf8") > MAX_IPC_RESULT_JSON_BYTES) {
                finish(() =>
                  reject(
                    Object.assign(
                      new Error(`PREMIER_E_MCP_RETURN_TOO_LARGE: Code Mode result exceeds ${MAX_IPC_RESULT_JSON_BYTES} byte limit`),
                      { code: "PREMIER_E_MCP_RETURN_TOO_LARGE" },
                    ),
                  ),
                );
                return;
              }
              let parsedResult: unknown = null;
              try {
                parsedResult = typeof msg.resultJson === "string" ? JSON.parse(msg.resultJson) : null;
              } catch {
                parsedResult = null;
              }
              finish(() =>
                resolve({
                  result: parsedResult,
                  console: clampedConsole.text,
                  consoleTruncated: Boolean(msg.consoleTruncated || clampedConsole.truncated),
                }),
              );
            } else {
              const err = new Error(String(msg.error?.message ?? "Code Mode execution failed"));
              err.name = String(msg.error?.name ?? "Error");
              if (msg.error?.code) (err as Error & { code?: string }).code = String(msg.error.code);
              finish(() => reject(err));
            }
          }
        });

        child.on("error", (err) => {
          finish(() => reject(err));
        });
        child.on("exit", (code, signal) => {
          if (!settled) {
            finish(() =>
              reject(
                Object.assign(
                  new Error(`PREMIER_E_CODEMODE_CRASH: Air-gapped Code Mode isolate exited unexpectedly (code=${code}, signal=${signal})`),
                  { code: "PREMIER_E_CODEMODE_CRASH" },
                ),
              ),
            );
          }
        });

        sendToChild({
          kind: "run",
          code: spec.code,
          allowedToolNames: [...spec.allowedToolNames],
          maxConsoleBytes,
        });
      });
    },
  };
}
