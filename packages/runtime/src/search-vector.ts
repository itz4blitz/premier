// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";
import { invalid, type VectorIndex } from "./search-schema.ts";

export interface Rank {
  docId: number;
  score: number;
}

export function normalize(vec: VectorIndex, input: Float32Array, modelId?: string): Float32Array {
  if (!(input instanceof Float32Array) || input.length !== vec.dimensions ||
      modelId !== undefined && modelId !== vec.modelId) invalid("Wrong embedding dimensions or model");
  let norm = 0;
  for (let i = 0; i < input.length; i++) norm += input[i] * input[i];
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm <= 1e-12) invalid("Expected a finite, nonzero embedding");
  const unit = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) unit[i] = input[i] / norm;
  return unit;
}

function pack(unit: Float32Array) {
  const bits = new Uint8Array(Math.ceil(unit.length / 8));
  for (let i = 0; i < unit.length; i++) if (unit[i] >= 0) bits[i >> 3] |= 1 << (i & 7);
  return bits;
}

export function quantize(vec: VectorIndex, unit: Float32Array) {
  if (vec.quantization === "binary") return { bytes: pack(unit), inverse: 1 / Math.sqrt(unit.length) };
  let peak = 0, norm = 0;
  for (let i = 0; i < unit.length; i++) peak = Math.max(peak, Math.abs(unit[i]));
  const bytes = new Int8Array(unit.length);
  for (let i = 0; i < unit.length; i++) {
    const value = Math.round(unit[i] * 127 / peak);
    bytes[i] = value;
    norm += value * value;
  }
  return { bytes, inverse: 1 / Math.sqrt(norm) };
}

function view(blob: unknown) {
  if (blob instanceof ArrayBuffer) return new Int8Array(blob);
  if (ArrayBuffer.isView(blob)) return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  return null;
}

export function unpack(vec: VectorIndex, row: Record<string, unknown>): Float32Array {
  const bytes = view(row.q_vec);
  const binary = vec.quantization === "binary";
  const inverse = Number(row.inv_q_norm);
  if (bytes?.length !== (binary ? Math.ceil(vec.dimensions / 8) : vec.dimensions) ||
      !Number.isFinite(inverse) || inverse <= 0) invalid("Corrupt stored embedding");
  const result = new Float32Array(vec.dimensions);
  for (let i = 0; i < result.length; i++) {
    result[i] = (binary ? (bytes[i >> 3] & (1 << (i & 7)) ? 1 : -1) : bytes[i]) * inverse;
  }
  return result;
}

export function order(a: Rank, b: Rank) {
  return b.score - a.score || a.docId - b.docId;
}

// Keep the worst accepted hit at the root. No per-row heap allocations for rejected candidates.
function offer(heap: Rank[], limit: number, docId: number, score: number) {
  if (heap.length < limit) {
    let i = heap.length;
    const item = { docId, score };
    while (i) {
      const p = (i - 1) >> 1;
      if (order(heap[p], item) >= 0) break;
      heap[i] = heap[p];
      i = p;
    }
    heap[i] = item;
    return;
  }
  const worst = heap[0];
  if (score < worst.score || (score === worst.score && docId >= worst.docId)) return;
  worst.docId = docId;
  worst.score = score;
  let i = 0;
  for (;;) {
    let child = i * 2 + 1;
    if (child >= limit) break;
    if (child + 1 < limit && order(heap[child + 1], heap[child]) > 0) child++;
    if (order(heap[child], worst) <= 0) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = worst;
}

export function scan(db: DoStorageAdapter, vec: VectorIndex, tenant: string | undefined, unit: Float32Array, limit: number) {
  const bits = vec.quantization === "binary" ? pack(unit) : undefined;
  const heap: Rank[] = [];
  const sql = `SELECT doc_id,q_vec,inv_q_norm FROM "${vec.name}" WHERE ${tenant ? "tenant_id=? AND " : ""}doc_id > ? ORDER BY doc_id LIMIT 512`;
  let after = -Infinity;
  for (;;) {
    const rows = db.all(sql, tenant ? [tenant, after] : [after]);
    for (const row of rows) {
      const q = view(row.q_vec);
      if (!q || q.length !== (bits ?? unit).length || !Number.isSafeInteger(row.doc_id)) continue;
      let score = 0;
      if (bits) {
        let distance = 0;
        for (let i = 0; i < q.length; i++) {
          let x = (q[i] ^ bits[i]) & 255;
          x -= (x >>> 1) & 0x55;
          x = (x & 0x33) + ((x >>> 2) & 0x33);
          distance += (x + (x >>> 4)) & 0x0f;
        }
        score = 1 - 2 * distance / unit.length;
      } else {
        const inverse = Number(row.inv_q_norm);
        if (!(inverse > 0)) continue;
        for (let i = 0; i < q.length; i++) score += q[i] * unit[i];
        score *= inverse;
      }
      if (!Number.isFinite(score)) continue;
      offer(heap, limit, Number(row.doc_id), Math.max(-1, Math.min(1, score)));
    }
    if (rows.length < 512) return heap.sort(order);
    const last = Number(rows[511].doc_id);
    if (!Number.isSafeInteger(last) || last <= after) invalid("Unsafe search cursor");
    after = last;
  }
}

export function fuse(text: Rank[], vectors: Rank[], k: number) {
  const scores = new Map<number, number>();
  for (const leg of [text, vectors]) {
    leg.forEach(({ docId }, i) => scores.set(docId, (scores.get(docId) ?? 0) + 1 / (k + i + 1)));
  }
  return Array.from(scores, ([docId, score]) => ({ docId, score })).sort(order);
}
