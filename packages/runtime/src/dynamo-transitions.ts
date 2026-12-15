// SPDX-License-Identifier: MIT OR Apache-2.0
// TransitionStore on Amazon DynamoDB. Takes any client shaped like the AWS SDK v3
// DynamoDBDocument (`@aws-sdk/lib-dynamodb`), so the runtime has no SDK dependency.
//
// Table: partition key `pk` (S), sort key `sk` (S). One item collection per execution:
//   sk "cell"      epoch, version, state (B), alarmAtMs, dueShard
//   sk "e#<event>" recorded event (payload)
//   sk "s#<key>"   step intent, then result
// GSI (default "due"): partition `dueShard` (S), sort `alarmAtMs` (N), projecting at
// least `version` (INCLUDE or ALL). Sparse: only armed executions carry `dueShard`.
// The alarm token is the version that armed it; every commit rewrites the alarm.
import type {
  TransitionAlarm,
  TransitionCommit,
  TransitionState,
  TransitionStep,
  TransitionStore,
} from "./transition.ts";
import { fromBase64Url, toBase64Url } from "./base64url.ts";
import { TransitionConflict, bounds, integer, key, next, remoteCommit } from "./transition-validation.ts";

type Item = Record<string, unknown>;
type Key = { pk: string; sk: string };

/** The subset of DynamoDBDocument this store calls. */
export interface DynamoDocumentClient {
  get(input: { TableName: string; Key: Key; ConsistentRead?: boolean }): Promise<{ Item?: Item }>;
  update(input: {
    TableName: string; Key: Key; UpdateExpression: string;
    ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Item;
    ReturnValues?: "ALL_NEW";
  }): Promise<{ Attributes?: Item }>;
  transactWrite(input: { TransactItems: Item[] }): Promise<unknown>;
  query(input: {
    TableName: string; IndexName: string; KeyConditionExpression: string;
    ExpressionAttributeNames: Record<string, string>; ExpressionAttributeValues: Item;
    Limit: number; ExclusiveStartKey?: Item;
  }): Promise<{ Items?: Item[]; LastEvaluatedKey?: Item }>;
}

export interface DynamoTransitionOptions {
  client: DynamoDocumentClient;
  tableName: string;
  dueIndexName?: string;
  // shortcut: one GSI partition takes every armed execution (~1000 WCU/partition); shard dueShard past that.
  dueShard?: string;
}

const CELL = "cell";
const cellPk = (id: string) => "c#" + key(id);
const utf8 = new TextEncoder();

// DynamoDB caps sort keys at 1024 UTF-8 bytes; 512 BMP characters can reach 1536.
async function child(prefix: string, k: string): Promise<string> {
  key(k);
  if (utf8.encode(k).length <= 1000) return prefix + k;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(k)));
  return "hash#" + prefix + Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

export class DynamoTransitionStore implements TransitionStore {
  readonly supportsAtomicStart = true as const;
  readonly supportsAtomicEnqueue = true as const;
  readonly #c: DynamoDocumentClient;
  readonly #table: string;
  readonly #index: string;
  readonly #shard: string;

  constructor(o: DynamoTransitionOptions) {
    this.#c = o.client;
    this.#table = o.tableName;
    this.#index = o.dueIndexName ?? "due";
    this.#shard = o.dueShard ?? "due";
  }

  initialize(id: string): Promise<TransitionState> { return this.#open(id, false); }
  claim(id: string): Promise<TransitionState> { return this.#open(id, true); }

  async #open(id: string, takeover: boolean): Promise<TransitionState> {
    const { Attributes } = await this.#c.update({
      TableName: this.#table, Key: { pk: cellPk(id), sk: CELL },
      UpdateExpression: takeover
        ? "ADD #e :one SET #v = if_not_exists(#v, :zero)"
        : "SET #e = if_not_exists(#e, :one), #v = if_not_exists(#v, :zero)",
      ExpressionAttributeNames: { "#e": "epoch", "#v": "version" },
      ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
      ReturnValues: "ALL_NEW",
    });
    return toState(id, Attributes!);
  }

  async read(id: string): Promise<TransitionState | undefined> {
    const Item = await this.#get(cellPk(id), CELL);
    return Item && toState(id, Item);
  }

  async step(id: string, k: string): Promise<TransitionStep | undefined> {
    const Item = await this.#get(cellPk(id), await child("s#", k));
    return Item && { key: k, result: Item.result == null ? null : bytes(Item.result) };
  }

  async event(id: string, eventId: string): Promise<Uint8Array | null | undefined> {
    const Item = await this.#get(cellPk(id), await child("e#", eventId));
    return Item && (Item.payload == null ? null : bytes(Item.payload));
  }

  async #get(pk: string, sk: string): Promise<Item | undefined> {
    return (await this.#c.get({ TableName: this.#table, Key: { pk, sk }, ConsistentRead: true })).Item;
  }

  async commit(change: TransitionCommit): Promise<TransitionState> {
    const c = remoteCommit(change);
    const pk = cellPk(c.id);
    const items: Item[] = [];
    const kinds: ("cell" | "event" | "step")[] = ["cell"];
    const fresh = { ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } };
    if (c.create) {
      const Item: Item = { pk, sk: CELL, epoch: 1, version: 1, state: c.state };
      if (c.alarmAtMs !== null) { Item.alarmAtMs = c.alarmAtMs; Item.dueShard = this.#shard; }
      items.push({ Put: { TableName: this.#table, Item, ...fresh } });
    } else {
      const names: Record<string, string> = { "#e": "epoch", "#v": "version", "#s": "state", "#a": "alarmAtMs", "#d": "dueShard" };
      const values: Item = { ":e": c.epoch, ":v": c.version, ":nv": c.version + 1, ":s": c.state };
      let cond = "#e = :e AND #v = :v";
      if (c.alarmToken !== undefined) cond += " AND attribute_exists(#a)";
      let update = "SET #v = :nv, #s = :s";
      if (c.alarmAtMs === null) update += " REMOVE #a, #d";
      else { update += ", #a = :at, #d = :due"; values[":at"] = c.alarmAtMs; values[":due"] = this.#shard; }
      items.push({ Update: { TableName: this.#table, Key: { pk, sk: CELL }, UpdateExpression: update, ConditionExpression: cond, ExpressionAttributeNames: names, ExpressionAttributeValues: values } });
    }
    if (c.eventId !== undefined) {
      const Item: Item = { pk, sk: await child("e#", c.eventId) };
      if (c.eventPayload !== undefined) Item.payload = c.eventPayload;
      items.push({ Put: { TableName: this.#table, Item, ...fresh } });
      kinds.push("event");
    }
    // A receipt completes a pending intent; with the same key as the intent it is one
    // calculation recorded at once (DynamoDB also forbids two actions on one item).
    if (c.receipt && c.receipt.key !== c.intent) {
      items.push({ Update: {
        TableName: this.#table, Key: { pk, sk: await child("s#", c.receipt.key) },
        UpdateExpression: "SET #r = :r", ConditionExpression: "attribute_exists(#pk) AND attribute_not_exists(#r)",
        ExpressionAttributeNames: { "#pk": "pk", "#r": "result" }, ExpressionAttributeValues: { ":r": c.receipt.result },
      } });
      kinds.push("step");
    }
    if (c.intent !== undefined) {
      const Item: Item = { pk, sk: await child("s#", c.intent) };
      if (c.receipt?.key === c.intent) Item.result = c.receipt.result;
      items.push({ Put: { TableName: this.#table, Item, ...fresh } });
      kinds.push("step");
    }

    try {
      await this.#c.transactWrite({ TransactItems: items });
    } catch (err) {
      const { name, CancellationReasons: reasons } = err as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (name !== "TransactionCanceledException" || !reasons) throw err;
      const failed = reasons.map((r, i) => r?.Code === "ConditionalCheckFailed" ? kinds[i] : undefined);
      if (failed[0] === "cell") throw new TransitionConflict(c.create ? "stale" : await this.#classify(c));
      if (failed.includes("event")) throw new TransitionConflict("duplicate-event");
      if (failed.includes("step")) throw new TransitionConflict("duplicate-step");
      throw err; // e.g. TransactionConflict with a concurrent writer: retryable, not a domain conflict
    }
    return next(c);
  }

  // The failed condition does not say which clause; a consistent read does. Same order as SQL stores.
  async #classify(c: TransitionCommit): Promise<"stale" | "stale-alarm"> {
    const row = await this.#get(cellPk(c.id), CELL);
    if (!row || Number(row.epoch) !== c.epoch) return "stale";
    if (c.alarmToken !== undefined && (Number(row.version) !== c.alarmToken || row.alarmAtMs == null)) return "stale-alarm";
    return "stale";
  }

  // GSI reads are eventually consistent: a listed alarm may already be gone, so deliveries carry the token.
  async due(nowMs: number, limit = 64): Promise<TransitionAlarm[]> {
    return (await this.duePage(nowMs, limit)).alarms;
  }

  // Preserve both the base-table and index keys. A deadline alone skips alarms
  // when several executions share the same millisecond.
  #cursor(id: string, at: number): string {
    return toBase64Url(utf8.encode(JSON.stringify([this.#table, this.#index, this.#shard, id, at])));
  }

  #startKey(cursor: string): Item {
    try {
      // Enough for both names, the 2048-byte shard and a 512-character id,
      // even with six-byte JSON escapes followed by base64.
      if (typeof cursor !== "string" || cursor.length > 25_000) throw new TypeError();
      const fields = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(cursor)));
      if (!Array.isArray(fields) || fields.length !== 5) throw new TypeError();
      const id = key(fields[3]), at = integer(fields[4]);
      // Canonical re-encoding also binds the cursor to this table, index and shard.
      if (this.#cursor(id, at) !== cursor) throw new TypeError();
      return { pk: cellPk(id), sk: CELL, dueShard: this.#shard, alarmAtMs: at };
    } catch {
      throw new TypeError("Invalid alarm cursor");
    }
  }

  async duePage(nowMs: number, limit: number, cursor?: string): Promise<{ alarms: TransitionAlarm[]; cursor?: string }> {
    bounds(nowMs, limit ?? NaN);
    const out: TransitionAlarm[] = [];
    let start = cursor === undefined ? undefined : this.#startKey(cursor);
    do {
      const page = await this.#c.query({
        TableName: this.#table, IndexName: this.#index,
        KeyConditionExpression: "#d = :d AND #a <= :now",
        ExpressionAttributeNames: { "#d": "dueShard", "#a": "alarmAtMs" },
        ExpressionAttributeValues: { ":d": this.#shard, ":now": nowMs },
        Limit: limit - out.length, ExclusiveStartKey: start,
      });
      for (const it of page.Items ?? []) {
        out.push({ id: String(it.pk).slice(2), atMs: Number(it.alarmAtMs), token: Number(it.version) });
      }
      const last = page.LastEvaluatedKey;
      start = last && Object.keys(last).length ? last : undefined;
    } while (start && out.length < limit);
    if (!start) return { alarms: out };
    return { alarms: out, cursor: this.#cursor(String(start.pk).slice(2), Number(start.alarmAtMs)) };
  }
}

function toState(id: string, it: Item): TransitionState {
  return {
    id, epoch: integer(Number(it.epoch), 1), version: integer(Number(it.version ?? 0)),
    state: it.state == null ? null : bytes(it.state),
    alarmAtMs: it.alarmAtMs == null ? null : Number(it.alarmAtMs),
  };
}

// The SDK may hand back Buffer or Uint8Array subclasses; callers get a plain Uint8Array.
const bytes = (v: unknown) => new Uint8Array(v as Uint8Array);
