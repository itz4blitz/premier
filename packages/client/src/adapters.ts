// SPDX-License-Identifier: MIT OR Apache-2.0
// Framework adapters over the public JSON client and pooled channels. No framework or server imports.

import { PremierRpcError, validateStandardSchema, type createPremierClient, type StandardSchemaV1 } from "./index.ts";
import type { ActorSocketPool, ChannelEventItem } from "./channel.ts";

export type WorkflowSnapshot<Result = unknown> = {
  executionId: string;
  durableName: string;
  activeGeneration: number;
  wakeCount: number;
  pc: number;
  waitKind: string | null;
  wakeAtMs: number | null;
  error?: { name?: string; code?: string; message?: string; cause?: unknown };
} & (
  | { status: "COMPLETED"; result: Result }
  | { status: "RUNNING" | "FAILED" | "BLOCKED" | "CANCELLED"; result?: undefined }
);

export interface WorkflowContract<Input, Result, Events extends object> {
  name: string;
  input?: StandardSchemaV1<Input>;
  result?: StandardSchemaV1<Result>;
  events?: { [Name in keyof Events]: StandardSchemaV1<Events[Name]> };
}

export interface MutationOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface WorkflowReader<Result> {
  readonly executionId: string;
  readonly workflow: string;
  status(options?: { signal?: AbortSignal }): Promise<WorkflowSnapshot<Result> | null>;
}

export interface WorkflowHandle<Input, Result, Events extends object> extends WorkflowReader<Result> {
  start(input: Input, options?: MutationOptions): Promise<WorkflowSnapshot<Result>>;
  send<Name extends keyof Events & string>(
    eventName: Name, payload: Events[Name], options: MutationOptions & { idempotencyKey: string },
  ): Promise<WorkflowSnapshot<Result>>;
  cancel(options?: MutationOptions): Promise<WorkflowSnapshot<Result>>;
}

/** Bind a durable name and optional validators to a request-scoped client. The host authorizes each operation. */
export function createWorkflowClient<Input = unknown, Result = unknown, Events extends object = {}>(
  client: Pick<ReturnType<typeof createPremierClient>, "call">,
  contract: WorkflowContract<Input, Result, Events>,
) {
  const { name: workflow, input, result, events } = contract;
  if (typeof workflow !== "string" || !workflow) throw new TypeError("A workflow name is required");
  for (const schema of [input, result, ...Object.values(events ?? {}) as StandardSchemaV1[]]) {
    if (schema !== undefined && typeof schema?.["~standard"]?.validate !== "function") throw new TypeError("Invalid workflow schema");
  }
  function get(executionId: string): WorkflowHandle<Input, Result, Events> {
    if (typeof executionId !== "string" || !executionId || /\.\.|[/\\\0]/.test(executionId)) throw new TypeError("Invalid execution ID");

    async function checked(value: WorkflowSnapshot<Result>) {
      if (!value || value.executionId !== executionId || value.durableName !== workflow ||
          !["RUNNING", "FAILED", "BLOCKED", "COMPLETED", "CANCELLED"].includes(value.status)) {
        throw new PremierRpcError("PREMIER_E_SCHEMA_OUTPUT", "Unexpected workflow snapshot", 502);
      }
      if (value.status === "COMPLETED" && result) {
        return { ...value, result: await validateStandardSchema(result, value.result, true) };
      }
      return value;
    }

    async function mutate(method: string, data: object, key: string, signal?: AbortSignal) {
      if (typeof key !== "string" || !key || key.length > 256) throw new TypeError("A stable idempotency key of 1 to 256 characters is required");
      const receipt = await client.call<WorkflowSnapshot<Result>>(
        method, [{ executionId, ...data }], { signal, idempotencyKey: key },
      );
      return checked(receipt);
    }

    return Object.freeze<WorkflowHandle<Input, Result, Events>>({
      workflow, executionId,
      async status({ signal } = {}) {
        const snapshot = await client.call<WorkflowSnapshot<Result> | null>("premier.status", [{ executionId }], { signal });
        return snapshot === null ? null : checked(snapshot);
      },
      async start(value, { signal, idempotencyKey = executionId + ":start" } = {}) {
        const data = input ? await validateStandardSchema(input, value) : value;
        return mutate("premier.start", { workflow, input: data }, idempotencyKey, signal);
      },
      async send(eventName, payload, options) {
        if (!eventName || (events && !Object.hasOwn(events, eventName))) throw new TypeError(`Unknown workflow event "${eventName}"`);
        const value = events ? await validateStandardSchema(events[eventName], payload) : payload;
        return mutate("premier.deliverEvent", { eventName, payload: value }, options?.idempotencyKey, options?.signal);
      },
      cancel({ signal, idempotencyKey = executionId + ":cancel" } = {}) {
        return mutate("premier.cancel", {}, idempotencyKey, signal);
      },
    });
  }
  return Object.freeze({ get });
}

/** TanStack Query-compatible options. Include the origin, cell and viewer in the non-secret cache scope. */
export function premierQueryOptions<Result>(handle: WorkflowReader<Result>, scope: string) {
  if (!scope) throw new TypeError("Provide a query cache scope");
  return {
    queryKey: ["premier", scope, handle.workflow, handle.executionId] as const,
    queryFn: ({ signal }: { signal?: AbortSignal } = {}) => handle.status({ signal }),
  };
}

export interface ChannelSnapshot<State> {
  readonly snapshot: State;
  readonly cursor: string;
}

export interface ChannelStoreOptions<State, Patch> {
  pool: Pick<ActorSocketPool, "subscribe">;
  target: { origin: string; actorKind: string; actorId: string; authPartition: string };
  channel: string;
  params?: unknown;
  initial: ChannelSnapshot<State>;
  reduce: (state: State, event: ChannelEventItem<Patch>) => State;
  /** A fresh, consistent snapshot and replay cursor for the same actor, channel and viewer. */
  reload: (signal: AbortSignal) => Promise<ChannelSnapshot<State>>;
  onError: (error: unknown) => void;
}

function sequence(cursor: string): number {
  const seq = Number(cursor.slice(9));
  if (!/^[0-9a-z]{8}:[0-9]+$/.test(cursor) || !Number.isSafeInteger(seq)) throw new TypeError("Invalid channel cursor");
  return seq;
}

/** React useSyncExternalStore-compatible. No sockets open until a subscriber mounts. */
export function createChannelStore<State, Patch>(options: ChannelStoreOptions<State, Patch>) {
  const { initial, pool, target, channel, params, reduce, reload, onError } = options;
  sequence(initial.cursor);
  if (!target.authPartition) throw new TypeError("Provide a channel auth partition");
  let current = initial;
  const listeners = new Set<() => void>();
  let detach: (() => void) | undefined;
  let pending: AbortController | undefined;

  function update(next: ChannelSnapshot<State>) {
    current = next;
    for (const notify of listeners) notify();
  }
  function connect() {
    if (detach || pending || !listeners.size) return;
    detach = pool.subscribe<Patch>(target, {
      channel, params, sinceCursor: current.cursor, independentCursor: true,
      onError,
      onEvent(event) {
        try {
          const seq = sequence(event.cursor);
          if (event.cursor.slice(0, 8) !== current.cursor.slice(0, 8)) {
            void refresh();
            return;
          }
          // Sequence numbers are actor-wide. Other channels can occupy intermediate numbers.
          if (seq <= sequence(current.cursor)) return;
          update({ snapshot: reduce(current.snapshot, event), cursor: event.cursor });
        } catch (error) {
          void refresh();
          onError(error);
        }
      },
      onGapResync: gap => { void refresh(gap.latestCursor); },
    });
  }
  async function refresh(minimumCursor?: string): Promise<void> {
    if (!listeners.size) return;
    // Start a new logical subscription from the fresh cursor. Changes during reload replay there.
    detach?.();
    detach = undefined;
    pending?.abort();
    const request = pending = new AbortController();
    try {
      const next = await reload(request.signal);
      if (request.signal.aborted) return;
      const seq = sequence(next.cursor);
      if (minimumCursor && (minimumCursor.slice(0, 8) !== next.cursor.slice(0, 8) || seq < sequence(minimumCursor)) ||
          next.cursor.slice(0, 8) === current.cursor.slice(0, 8) && seq < sequence(current.cursor)) {
        throw new Error("Channel reload returned a stale snapshot. Retry refresh with a fresh read.");
      }
      pending = undefined;
      update(next);
      connect();
    } catch (error) {
      if (request.signal.aborted) return;
      pending = undefined;
      onError(error);
    }
  }
  function subscribe(notify: () => void, signal?: AbortSignal) {
    if (signal?.aborted) return () => {};
    const listener = () => notify();
    listeners.add(listener);
    const unsubscribe = () => {
      signal?.removeEventListener("abort", unsubscribe);
      if (!listeners.delete(listener) || listeners.size > 0) return;
      detach?.();
      detach = undefined;
      pending?.abort();
      pending = undefined;
    };
    signal?.addEventListener("abort", unsubscribe, { once: true });
    connect();
    return unsubscribe;
  }
  return Object.freeze({ subscribe, getSnapshot: () => current, getServerSnapshot: () => initial, refresh: () => refresh() });
}

/** A single application-owned POST action. The caller supplies both the schema and the access check. */
export function createActionHandler<Input, Output>(options: {
  schema: StandardSchemaV1<Input>;
  authorize: (request: Request, input: Input) => boolean | Promise<boolean>;
  run: (input: Input, request: Request) => Output | Promise<Output>;
  maxBodyBytes?: number;
}) {
  const { schema, authorize, run, maxBodyBytes = 64 * 1024 } = options;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError("maxBodyBytes must be a positive integer");
  if (typeof schema?.["~standard"]?.validate !== "function" || typeof authorize !== "function") {
    throw new TypeError("An action requires a schema and an authorization check");
  }
  const reply = (status: number, data: unknown) => Response.json(data, {
    status, headers: { "cache-control": "no-store", ...(status === 405 ? { allow: "POST" } : {}) },
  });
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "Method not allowed" });
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply(415, { error: "Expected application/json" });
    }
    const reader = request.body?.getReader();
    if (!reader) return reply(400, { error: "Missing request body" });
    let input: Input;
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let bytes = 0;
      let text = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((bytes += value.byteLength) > maxBodyBytes) {
          void reader.cancel().catch(() => {});
          return reply(413, { error: "Request too large" });
        }
        text += decoder.decode(value, { stream: true });
      }
      input = await validateStandardSchema(schema, JSON.parse(text + decoder.decode()));
    } catch {
      return reply(400, { error: "Invalid request" });
    } finally {
      reader.releaseLock();
    }
    try {
      if (await authorize(request, input) !== true) return reply(403, { error: "Forbidden" });
      request.signal.throwIfAborted();
      return reply(200, await run(input, request));
    } catch {
      return reply(500, { error: "Action failed" });
    }
  };
}
