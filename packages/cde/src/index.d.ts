// SPDX-License-Identifier: MIT OR Apache-2.0
export type DecodeProfileName = "WIRE_EXTERNAL" | "WIRE_SANDBOX" | "STORAGE_LOCAL";

export declare class CdeError extends Error {
  readonly code: string;
  constructor(code: string, msg: string);
}

export declare function compareCdeKeyBytes(a: Uint8Array, b: Uint8Array): number;
export declare function encode(value: unknown, opts?: { spillover?: boolean; cycles?: boolean }): Uint8Array;
export declare function decode(
  rawBytes: Uint8Array,
  profile: DecodeProfileName,
  opts?: { inflateRaw?: (buf: Uint8Array, maxBytes: number) => Uint8Array },
): unknown;
export declare function coerceErrorCause(err: unknown, depth?: number): {
  name: string;
  message: string;
  code?: string;
  status?: number;
  cause?: unknown;
} | undefined;
