// SPDX-License-Identifier: MIT OR Apache-2.0
import type pg from "pg";

/** What one engine must do. Each adapter uses its SDK the way that SDK's own documentation recommends. */
export interface Engine {
  /** Run `count` sequential steps, from start to the caller's result. */
  run(id: string, count: number): Promise<number>;
  /** Start, do `prior` steps and resolve once the approval receiver is live. */
  park(id: string, prior: number): Promise<void>;
  /** Send the approval and wait for the result of the one step after it. */
  approve(id: string): Promise<number>;
  /** Whether the stored execution says it completed. */
  completed(id: string): Promise<boolean>;
  /** Resolve once this process owns nothing, so killing it only loses a parked execution. */
  released(): Promise<void>;
  close(): Promise<void>;
}
export interface OpenOptions {
  pool: pg.Pool;
  url: string;
  concurrency: number;
  built: { premier: string; workflow: { flow: string; steps: string; approval: string } };
  /** A parked execution a previous process left behind. */
  resume?: string;
}
/** A 1 KB approval. Adding its amount to the running total makes the result depend on it. */
export const approval = { amount: 41, note: "a".repeat(1000) };
