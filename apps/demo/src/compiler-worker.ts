// SPDX-License-Identifier: MIT OR Apache-2.0
// No JS host imports. The compiler can inspect source, never evaluate it.
type Compiler = {
  memory: WebAssembly.Memory;
  request(size: number): number;
  compile(): number;
  response_len(): number;
};

async function load(): Promise<Compiler> {
  const response = await fetch("./premier.wasm", { credentials: "omit", mode: "same-origin" });
  if (!response.ok) throw new Error("Could not download the Premier compiler.");
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  return instance.exports as unknown as Compiler;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let modulePromise: Promise<Compiler> | undefined;

function compile(wasm: Compiler, request: unknown) {
  const bytes = encoder.encode(JSON.stringify(request));
  const ptr = wasm.request(bytes.length);
  if (!ptr) throw new Error("Compiler request exceeds 384 KiB.");
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  const start = wasm.compile();
  // The compiler can grow memory, invalidating the input view.
  return JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, start, wasm.response_len())));
}

self.onmessage = async ({ data }) => {
  const { id, source, baseline, input } = data;
  try {
    const wasm = await (modulePromise ??= load());
    const syntax = compile(wasm, { source, syntax_only: true });
    self.postMessage({ id, phase: "syntax", result: syntax });
    const result = compile(wasm, { source, baseline, input });
    self.postMessage({ id, phase: "full", result });
  } catch (error) {
    // Discard a trapped instance. A subsequent edit gets a fresh one.
    modulePromise = undefined;
    self.postMessage({ id, phase: "error", message: String(error) });
  }
};
