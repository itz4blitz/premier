// SPDX-License-Identifier: MIT OR Apache-2.0
// Bundled into the self-host Worker. Only workerd grants a lease, using the bucket's
// conditional writes. Mirror each owner change into Premier's existing callback fence.
type Sql = { exec(query: string, ...args: unknown[]): { toArray(): Record<string, unknown>[] } };
type Storage = { sql: Sql; transactionSync<T>(fn: () => T): T; kv?: object };
type State = { storage: Storage };

function stale(): never {
  throw Object.assign(new Error("A newer workerd host owns this cell"), { code: "PREMIER_E_STALE_HOST" });
}

export function fenceState<T extends State>(state: T, instance: string): T {
  const { storage } = state;
  const { sql } = storage;
  const exists = (name: string) => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
  const get = (key: string) => sql.exec("SELECT value FROM _premier_meta WHERE key=?", key).toArray()[0]?.value;
  let lease: string | undefined;
  function activate(boot: boolean) {
    // Do not create a database for an unauthenticated request. On a fresh cell the
    // first access after Premier creates its schema will bind the new lease.
    if (!exists("_premier_meta")) return;
    const prior = get("cluster_owner");
    if (typeof prior === "string" && prior.startsWith(instance + ":")) {
      lease = prior;
      return;
    }
    if (!boot && prior !== undefined) stale();
    const epoch = Number(get("boot_epoch") ?? 0) + 1;
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Invalid Premier boot epoch");
    }
    const token = instance + ":" + epoch;
    sql.exec("INSERT INTO _premier_meta(key,value) VALUES ('boot_epoch',?),('cluster_owner',?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(epoch), token);
    if (exists("_premier_fibers")) {
      sql.exec("UPDATE _premier_fibers SET fencing_token=MAX(fencing_token+1,?) " +
        "WHERE status NOT IN ('COMPLETED','FAILED','CANCELLED','FORCE_CANCELLED')", epoch + 1);
    }
    lease = token;
  }
  storage.transactionSync(() => activate(true));
  let inTransaction = false;
  function assertOwner() {
    if (lease === undefined) {
      if (inTransaction) activate(false);
      else if (exists("_premier_meta")) storage.transactionSync(() => activate(false));
    } else if (get("cluster_owner") !== lease) stale();
  }
  // Preserve workerd's native receiver brand. Always check at invocation time,
  // including SQL/kv method references captured before an await or a handoff.
  function guarded<S extends object>(target: S, properties: Record<string, unknown> = {}): S {
    return new Proxy(target, {
      get(obj, key) {
        if (typeof key === "string" && Object.hasOwn(properties, key)) return properties[key];
        const method = Reflect.get(obj, key, obj);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          assertOwner();
          return Reflect.apply(method, obj, args);
        };
      },
    });
  }
  function transactionSync<R>(fn: () => R): R {
    const before = lease;
    const previous = inTransaction;
    try {
      return storage.transactionSync(() => {
        inTransaction = true;
        assertOwner();
        return fn();
      });
    } catch (error) {
      // The very first schema transaction may also have written the owner token.
      lease = before;
      throw error;
    } finally {
      inTransaction = previous;
    }
  }
  const fenced = guarded(storage, { transactionSync, sql: guarded(sql), kv: storage.kv && guarded(storage.kv) });
  // DurableObjectBase checks the native brand of its first constructor argument.
  // Install the guard on this activation only, leaving the state and prototype intact.
  Object.defineProperty(state, "storage", { value: fenced });
  return state;
}

type Cell = new (state: State, env: Record<string, unknown>) => object;

/** Self-host bindings are generated only for classes registered in premier.config.ts. */
export function fenceCell(Base: Cell) {
  return class extends Base {
    constructor(state: State, env: Record<string, unknown>) {
      const instance = env.PREMIER_HOST_INSTANCE;
      super(typeof instance === "string" ? fenceState(state, instance) : state, env);
    }
  };
}
