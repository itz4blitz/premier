// SPDX-License-Identifier: MIT OR Apache-2.0
// Minimal ambient types for Cloudflare Workers runtime built-ins (`cloudflare:workers`).

declare module "cloudflare:workers" {
  export interface DurableObjectId {
    readonly name?: string;
    toString(): string;
    equals(other: DurableObjectId): boolean;
  }

  export interface DurableObjectStub {
    readonly id: DurableObjectId;
    readonly name?: string;
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  }

  export interface DurableObjectNamespace {
    idFromName(name: string): DurableObjectId;
    idFromString(id: string): DurableObjectId;
    newUniqueId(options?: { jurisdiction?: string }): DurableObjectId;
    get(id: DurableObjectId): DurableObjectStub;
  }

  export interface SqlStorageCursor {
    toArray(): Record<string, unknown>[];
    one(): Record<string, unknown>;
  }

  export interface SqlStorage {
    exec(query: string, ...bindings: unknown[]): SqlStorageCursor;
  }

  export interface SyncKvStorage {
    get(key: string): unknown;
    put(key: string, value: unknown): void;
    delete(key: string): void;
  }

  export interface DurableObjectStorage {
    readonly sql: SqlStorage;
    readonly kv?: SyncKvStorage;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    getAlarm(): Promise<number | null>;
    deleteAlarm(): Promise<void>;
    transactionSync<T>(closure: () => T): T;
  }

  export interface DurableObjectState {
    readonly id: DurableObjectId;
    readonly storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
    waitUntil(promise: Promise<unknown>): void;
    abort(reason?: string): never;
  }

  export class DurableObject<Env = Record<string, unknown>> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
    alarm?(): void | Promise<void>;
  }
}
