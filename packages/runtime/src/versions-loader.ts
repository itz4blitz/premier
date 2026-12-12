// SPDX-License-Identifier: MIT OR Apache-2.0
import { sha256Hex, verifyManifest, type SignedManifest } from "./crypto.ts";
import type { CloudflareWorkerLoaderBinding } from "./mcp.ts";
import { normalizeJurisdiction, type CheckpointBlobStore, type Jurisdiction } from "./spillover.ts";

export interface BundleManifest {
  abiVersion: 1;
  codeSha256: string;
  compatibilityDate: string;
  requiredRepoMethods?: readonly string[];
}

type Archive = Pick<CheckpointBlobStore, "get">;
type PublicKeys = Record<string, CryptoKey | JsonWebKey>;

function fail(code: string): never {
  const message = "PREMIER_E_VERSION_" + code;
  throw Object.assign(new Error(message), { code: message });
}
function validateAddress(hash: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) fail("HASH");
}

/** The archive address covers the exact .mjs bytes. A compiler IR identity is not an archive digest. */
export async function loadSignedBundle(store: Archive, hash: string, publicKeys: PublicKeys) {
  validateAddress(hash);
  const base = "bundles/" + hash;
  const bytes = await store.get(base + ".manifest.json");
  if (!bytes || bytes.byteLength > 1024 * 1024) fail("MANIFEST");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const signed = JSON.parse(decoder.decode(bytes)) as SignedManifest;
  const manifest = await verifyManifest<BundleManifest>(signed, { publicKeys, expectedDomain: "premier:bundle:v1" });
  if (manifest?.abiVersion !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.compatibilityDate)) fail("ABI");
  if (manifest.codeSha256 !== hash) fail("HASH");
  const stored = await store.get(base + ".mjs");
  if (!stored || !stored.length || stored.byteLength > 16 * 1024 * 1024) fail("MODULE");
  const code = new Uint8Array(stored);
  if ("sha256:" + await sha256Hex(code) !== hash) fail("HASH");
  return { code: decoder.decode(code), manifest };
}

export interface VersionPoolOptions {
  jurisdiction?: Jurisdiction;
  stores: Partial<Record<Jurisdiction, Archive>>;
  publicKeys: PublicKeys;
  loader: CloudflareWorkerLoaderBinding;
  /** Up to two reserved hashes. Native current code consumes no slot. */
  hot?: readonly string[];
  /** Trusted executor in the same jurisdiction. It must independently verify the archive. */
  executors?: Partial<Record<Jurisdiction, { fetch(hash: string, request: Request): Promise<Response> }>>;
}
type Worker = Awaited<ReturnType<CloudflareWorkerLoaderBinding["load"]>>;

/** For pure archived slices. No storage, secrets, or ambient outbound capability enters the worker. */
export class VersionPool {
  readonly #store: Archive;
  readonly #keys: PublicKeys;
  readonly #loader: CloudflareWorkerLoaderBinding;
  readonly #hot: Set<string>;
  readonly #slots = new Map<string, Promise<Worker>>();
  readonly #active = new Map<string, number>();
  readonly #executor?: { fetch(hash: string, request: Request): Promise<Response> };

  constructor(options: VersionPoolOptions) {
    const region = normalizeJurisdiction(options.jurisdiction);
    this.#store = options.stores[region] ?? fail("RESIDENCY");
    this.#executor = options.executors?.[region];
    this.#loader = options.loader;
    this.#keys = { ...options.publicKeys };
    this.#hot = new Set(options.hot);
    if (this.#hot.size > 2) fail("HOT_CAP");
    for (const id of this.#hot) validateAddress(id);
  }

  async #load(hash: string) {
    const { code, manifest } = await loadSignedBundle(this.#store, hash, this.#keys);
    return this.#loader.load({ mainModule: "main.mjs", modules: { "main.mjs": code },
      compatibilityDate: manifest.compatibilityDate, globalOutbound: null, env: {} });
  }

  async fetch(hash: string, request: Request): Promise<Response> {
    validateAddress(hash);
    // One limit spans both local and regional calls, including a transition between them.
    const active = this.#active.get(hash) ?? 0;
    if (active >= 2) fail("BUSY");
    this.#active.set(hash, active + 1);
    const release = () => {
      const remaining = this.#active.get(hash)! - 1;
      if (remaining) this.#active.set(hash, remaining);
      else this.#active.delete(hash);
    };
    try {
      const response = await this.#dispatch(hash, request);
      if (!response.body) {
        release();
        return response;
      }
      // Fetch resolves at headers. Preserve backpressure and keep the worker alive
      // until its body finishes, errors or is cancelled by the caller.
      const reader = response.body.getReader();
      const wrapped = new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        },
        cancel(reason) { return reader.cancel(reason); },
      }, { highWaterMark: 0 }), response);
      void reader.closed.then(release, release);
      return wrapped;
    } catch (err) {
      release();
      throw err;
    }
  }

  async #dispatch(hash: string, request: Request): Promise<Response> {
    let slot = this.#slots.get(hash);
    if (!slot && !this.#hot.has(hash)) {
      const legacy = [...this.#slots].filter(([h]) => !this.#hot.has(h));
      if (legacy.length >= 4) {
        const idle = legacy.find(([h]) => !this.#active.has(h));
        if (idle) this.#slots.delete(idle[0]);
        else if (this.#executor) return this.#executor.fetch(hash, request);
        else fail("BUSY");
      }
    }
    if (!slot) slot = this.#load(hash);
    // The first caller reserves the slot before the first await. Reinsert for LRU ordering.
    this.#slots.delete(hash);
    this.#slots.set(hash, slot);
    const worker = await slot.catch(err => {
      if (this.#slots.get(hash) === slot) this.#slots.delete(hash);
      throw err;
    });
    return worker.getEntrypoint().fetch(request);
  }
}
