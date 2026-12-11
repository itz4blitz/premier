// SPDX-License-Identifier: MIT OR Apache-2.0
// Internal one-shot capability bridge between @premierdev/core and @premierdev/runtime for repository handlers.

export interface RegisteredRepoHandler {
  readonly fn: (ctx: unknown, ...args: unknown[]) => unknown;
  readonly repo: string;
  readonly method: string;
  readonly kind: "query" | "mutation";
}

const REPO_HANDLERS = /* @__PURE__ */ new WeakMap<Function, RegisteredRepoHandler>();
const fnCall = Function.prototype.call;
const wmHas = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.has) as <K extends WeakKey>(m: WeakMap<K, any>, k: K) => boolean;
const wmGet = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.get) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K) => V | undefined;
const wmSet = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.set) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K, v: V) => WeakMap<K, V>;
const bridgeReflectApply = Reflect.apply;
const bridgeDefineProp = Object.defineProperty;
function bridgeDefineElem(arr: unknown[], idx: number, value: unknown): void {
  bridgeDefineProp(arr, idx, { value, writable: true, enumerable: true, configurable: true });
}
let registrarClaimed = false;
let executorClaimed = false;

function isThenable(v: unknown): boolean {
  return v !== null && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";
}

/**
 * One-shot capability claim executed once by `@premierdev/core/src/repo.ts` at module initialization.
 * Any subsequent call fails closed with `PREMIER_E303`. Existing registrations cannot be overwritten.
 */
export function claimRepoRegistrar(): (bound: Function, entry: RegisteredRepoHandler) => void {
  if (registrarClaimed) {
    throw Object.assign(
      new Error("PREMIER_E303: Repository registrar bridge has already been claimed"),
      { code: "PREMIER_E303" },
    );
  }
  registrarClaimed = true;
  return function registerRepoHandler(bound: Function, entry: RegisteredRepoHandler): void {
    if (wmHas(REPO_HANDLERS, bound)) {
      throw Object.assign(
        new Error("PREMIER_E303: Repository handler registration is immutable and cannot be overwritten"),
        { code: "PREMIER_E303" },
      );
    }
    wmSet(REPO_HANDLERS, bound, entry);
  };
}

/**
 * One-shot capability claim executed once by `@premierdev/runtime` at module initialization.
 * Any subsequent call fails closed with `PREMIER_E303`.
 */
export function claimRepoExecutor(): (bound: Function, ctx: unknown, args: readonly unknown[]) => unknown {
  if (executorClaimed) {
    throw Object.assign(
      new Error("PREMIER_E303: Repository runtime execution bridge has already been claimed"),
      { code: "PREMIER_E303" },
    );
  }
  executorClaimed = true;
  return function invokeRegisteredRepoHandler(bound: Function, ctx: unknown, args: readonly unknown[]): unknown {
    const entry = wmGet(REPO_HANDLERS, bound);
    if (!entry) {
      throw Object.assign(
        new Error("PREMIER_E517: Expected a premier.repo query or mutation method"),
        { code: "PREMIER_E517" },
      );
    }
    const argv: unknown[] = [];
    bridgeDefineElem(argv, 0, ctx);
    for (let i = 0; i < args.length; i++) bridgeDefineElem(argv, i + 1, args[i]);
    const out = bridgeReflectApply(entry.fn, undefined, argv);
    if (isThenable(out)) {
      throw Object.assign(
        new Error(
          `PREMIER_E504: Repository ${entry.kind} "${entry.repo}.${entry.method}" returned a Promise/thenable; repository handlers MUST be strictly synchronous`,
        ),
        { code: "PREMIER_E504" },
      );
    }
    return out;
  };
}
