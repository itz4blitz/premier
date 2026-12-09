// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/core — Zero-dependency decorator-free public API & Secret<T> / DurableOp guards (ADR-0004, ADR-0013, ADR-0016)

export const PREMIER_WIRE = Symbol.for("premier.wire");
export const PREMIER_DURABLE_OP = Symbol.for("premier.durable.op");
const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

export class PremierUncompiledFrameError extends Error {
  constructor(message = "DurableOp awaited outside a compiled Premier durable frame") {
    super(message);
    this.name = "PremierUncompiledFrameError";
    this.code = "PREMIER_E_UNCOMPILED_FRAME";
  }
}

/**
 * Nominal non-serializable capability wrapper holding raw secret material inside
 * a private `#value` field (ADR-0013). Frozen at module load so prototype tampering
 * cannot bypass redaction across JSON.stringify, template literals, or logging.
 */
export class Secret {
  #value;
  constructor(rawValue) {
    if (rawValue === undefined || rawValue === null) {
      throw new TypeError("Secret value must be defined");
    }
    this.#value = rawValue;
    Object.freeze(this);
  }
  expose(_reason) {
    return this.#value;
  }
  toJSON() {
    return "[REDACTED:Secret]";
  }
  toString() {
    return "[REDACTED:Secret]";
  }
  valueOf() {
    return "[REDACTED:Secret]";
  }
  [Symbol.toPrimitive]() {
    return "[REDACTED:Secret]";
  }
  [INSPECT_CUSTOM]() {
    return "[REDACTED:Secret]";
  }
}

Object.defineProperty(Secret.prototype, PREMIER_WIRE, {
  value: true,
  writable: false,
  configurable: false,
  enumerable: false,
});
Object.freeze(Secret.prototype);
Object.freeze(Secret);

/** Storable opaque key-name handle (`Tag 40965` in STORAGE_LOCAL; never holds raw secret bytes). */
export class SecretRef {
  constructor(keyName) {
    if (typeof keyName !== "string" || keyName.length === 0) {
      throw new TypeError("SecretRef requires a non-empty keyName");
    }
    this.keyName = keyName;
    Object.freeze(this);
  }
}
Object.freeze(SecretRef.prototype);

/** Cold branded durable operation descriptor with poisoned `.then()` (ADR-0004 Layer 4). */
export class DurableOp {
  constructor(kind, payload) {
    this[PREMIER_DURABLE_OP] = true;
    this.kind = kind;
    this.payload = payload;
    Object.freeze(this);
  }
  then() {
    throw new PremierUncompiledFrameError(
      `DurableOp(${this.kind}) was passed to native Promise/await outside a compiled Premier state machine`,
    );
  }
}
Object.freeze(DurableOp.prototype);

const REGISTERED_ERRORS = new Map();

export function createRegisteredError(name, code) {
  if (REGISTERED_ERRORS.has(code)) return REGISTERED_ERRORS.get(code);
  class PremierRegisteredError extends Error {
    constructor(message, options) {
      super(message, options);
      this.name = name;
      this.code = code;
    }
  }
  Object.defineProperty(PremierRegisteredError, "premierErrorCode", {
    value: code,
    writable: false,
    configurable: false,
  });
  REGISTERED_ERRORS.set(code, PremierRegisteredError);
  return PremierRegisteredError;
}

export function getRegisteredError(code) {
  return REGISTERED_ERRORS.get(code);
}

function durable(config, handler) {
  return Object.freeze({
    $kind: "premier.durable",
    config,
    handler,
  });
}

durable.fn = function durableFn(name, handler) {
  return Object.freeze({
    $kind: "premier.durable.fn",
    name,
    handler,
  });
};

export const premier = Object.freeze({
  durable,
  cell(config, definition) {
    return Object.freeze({ $kind: "premier.cell", config, definition });
  },
  worker(config, handler) {
    return Object.freeze({ $kind: "premier.worker", config, handler });
  },
  upgrade(config, lens) {
    return Object.freeze({ $kind: "premier.upgrade", config, lens });
  },
  error: createRegisteredError,
});
