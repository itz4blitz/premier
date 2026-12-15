// SPDX-License-Identifier: MIT OR Apache-2.0
import { pathToFileURL } from "node:url";

// The compiler imports this fixture once in the parent. Each fresh child
// supplies its own provider before it executes the unmodified workflow.
export const bindings = { "bindings.ts": `
  export let provider: (key: string, n: number, attempt: number) => Promise<unknown>;
  export function bind(fn: typeof provider) { provider = fn; }
` };

export async function bindProvider(path: string, provider: (key: string, n: number, attempt: number) => Promise<unknown>) {
  const url = pathToFileURL(path);
  (await import(new URL("bindings.ts", url).href)).bind(provider);
  return import(url.href);
}
