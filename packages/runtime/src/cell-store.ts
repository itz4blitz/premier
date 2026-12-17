// SPDX-License-Identifier: MIT OR Apache-2.0

/** What a cell row shows without opening its image. Written in the same statement as the image. */
export interface CellMeta {
  workflow: string;
  /** `name@replayHash`. A worker only claims builds it has registered. */
  build: string;
  /** Runtime schema version of the image. A worker never claims a newer one. */
  engine: number;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  /** Epoch milliseconds from the worker's clock. */
  createdAt: number;
  updatedAt: number;
}

export interface CellRow extends Omit<CellMeta, "engine"> {
  id: string;
  /** When the next durable timer is due. Null while a worker owns the cell or nothing is timed. */
  wakeAt: number | null;
}

/** A stored cell. `base` changes the template, then each length-prefixed frame in `log` changes the result. */
export interface StoredCell {
  id: string;
  epoch: number;
  seq: number;
  baseSeq: number;
  template: string;
  checksum: number;
  base: Uint8Array;
  log: Uint8Array;
  /** Sequence of the newest request another worker left for the owner, and of the newest one applied. */
  mail: number;
  mailDone: number;
}

/** An event, or a cancellation when `name` is null, waiting for the cell's owner. */
export interface CellMail {
  eventId: string;
  name: string | null;
  payload: Uint8Array | null;
}

/** One commit. It applies only while `epoch` and `seq` are still current. */
export interface CellWrite {
  id: string;
  /**
   * Unique to this commit and stored with it. A caller that never got an answer sends the same write again: if the first
   * one was applied, the store finds the token and repeats its answer instead of applying anything.
   */
  token: string;
  /**
   * The epoch this commit follows. For a new row that is the worker's time in milliseconds, not 0: once a finished run
   * has been deleted, its ID can start again, and an image of the old run that some worker still keeps must not fit the
   * new row. Claims add one each, so a later run always starts above every epoch an earlier one reached.
   */
  epoch: number;
  seq: number;
  meta: CellMeta;
  /**
   * Take the lease, with `token` as its owner, and move to the next epoch. False while the cell is already held. Refused
   * while mail is waiting: this commit may hold an event that was sent after it.
   */
  claim: boolean;
  leaseMs: number;
  /** Give the lease back, unless mail newer than `mailDone` is waiting. */
  release: boolean;
  wakeAt: number | null;
  mailDone: number;
  /** Omitted when only ownership changes. Exactly one of `base` and `delta` is set. */
  image?: { template: string; checksum: number; base?: Uint8Array; delta?: Uint8Array };
}

export interface CellWritten {
  released: boolean;
  mail: number;
}

export interface ClaimFilter {
  owner: string;
  leaseMs: number;
  builds: readonly string[];
  engine: number;
}

export interface CellQuery {
  status?: string;
  workflow?: string;
  limit: number;
  /** Return rows older than this one. */
  before?: { createdAt: number; id: string };
}

/**
 * Durable copies of execution images. Every method is one atomic statement or transaction, and
 * leases are measured on the store's own clock. Wake times come from the worker's clock.
 */
export interface CellStore {
  getTemplate(hash: string): Promise<Uint8Array | undefined>;
  putTemplate(hash: string, image: Uint8Array): Promise<void>;
  /** Create the row at the epoch after `write.epoch` and at sequence 1. Null when another write has the ID. */
  insert(write: CellWrite): Promise<CellWritten | null>;
  /** Null when another worker has moved the cell on. */
  write(write: CellWrite): Promise<CellWritten | null>;
  /** Claim the cell for the sender, or leave the mail for its owner. Null when the ID is unknown. */
  send(id: string, mail: CellMail, take: ClaimFilter | null, now: number): Promise<StoredCell | "stored" | "ended" | null>;
  /** Claim cells whose wake time has come or whose owner's lease ran out, oldest first. */
  claimDue(claim: ClaimFilter, now: number, limit: number): Promise<StoredCell[]>;
  /** Extend leases. Returns the IDs still held at these epochs. */
  renew(cells: readonly { id: string; epoch: number }[], leaseMs: number): Promise<string[]>;
  /** Give up one claim and fence its writes. Retries back off when `failed`. */
  abandon(id: string, owner: string, now: number, failed: boolean): Promise<void>;
  mail(ids: readonly string[]): Promise<(CellMail & { id: string; seq: number })[]>;
  get(id: string): Promise<CellRow | undefined>;
  /** Read an image without claiming it. */
  load(id: string): Promise<StoredCell | undefined>;
  /** Newest first. */
  list(query: CellQuery): Promise<CellRow[]>;
  /** Builds with work due before `since` that this worker cannot run. */
  stranded(builds: readonly string[], engine: number, since: number): Promise<{ build: string; count: number }[]>;
}

export const ENDED = ["COMPLETED", "FAILED", "CANCELLED"] as const;

/** Wait before reopening a cell that failed `failures` times in a row. */
export const MAX_BACKOFF_MS = 300_000;
