// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the brute-force vector scan of ADR-0029 (10,000 int8 vectors of 768
// dimensions against a float32 query, top 20). Nothing in packages/ implements vector search.

import { performance } from "node:perf_hooks";

const N = 10_000;
const D = 768;
const K = 20;

// Allocate flat int8 corpus (10k * 768 = 7.68 MB)
const corpus = new Int8Array(N * D);
const scales = new Float32Array(N);
const invNorms = new Float32Array(N);

let seed = 1234567;
function rand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return (seed / 0xffffffff) * 2 - 1;
}

for (let i = 0; i < N; i++) {
  let normSq = 0;
  const base = i * D;
  for (let d = 0; d < D; d++) {
    const v = Math.max(-127, Math.min(127, Math.round(rand() * 127)));
    corpus[base + d] = v;
    normSq += v * v;
  }
  scales[i] = 1 / 127;
  invNorms[i] = normSq > 0 ? 1 / Math.sqrt(normSq) : 0; // zero-vector safe!
}

// Query vector: unit-normalized Float32Array (ADR-0029 v5.3 asymmetric int8 x f32 cosine!)
const qUnit = new Float32Array(D);
let qNormSq = 0;
for (let d = 0; d < D; d++) {
  const v = rand();
  qUnit[d] = v;
  qNormSq += v * v;
}
const qInvNorm = qNormSq > 1e-12 ? 1 / Math.sqrt(qNormSq) : 0;
for (let d = 0; d < D; d++) qUnit[d] *= qInvNorm;

// Insert a deliberate zero-vector at index 42 to prove zero NaN heap poisoning!
corpus.fill(0, 42 * D, 43 * D);
invNorms[42] = 0;

function scanTopK() {
  const topIds = new Int32Array(K);
  const topScores = new Float32Array(K).fill(-Infinity);
  let minIdx = 0;
  let minScore = -Infinity;

  for (let i = 0; i < N; i++) {
    const inv = invNorms[i];
    if (inv === 0) continue; // zero-vector guard (no NaN!)
    const base = i * D;
    let dot = 0;
    // 8x unrolled asymmetric int8 x float32 dot product
    for (let d = 0; d < D; d += 8) {
      dot +=
        corpus[base + d] * qUnit[d] +
        corpus[base + d + 1] * qUnit[d + 1] +
        corpus[base + d + 2] * qUnit[d + 2] +
        corpus[base + d + 3] * qUnit[d + 3] +
        corpus[base + d + 4] * qUnit[d + 4] +
        corpus[base + d + 5] * qUnit[d + 5] +
        corpus[base + d + 6] * qUnit[d + 6] +
        corpus[base + d + 7] * qUnit[d + 7];
    }
    const sim = dot * inv; // strictly in [-1, 1] because inv = 1/||q|| and ||qUnit|| = 1!
    if (!Number.isFinite(sim)) continue;
    if (sim < -1.0001 || sim > 1.0001) throw new Error(`Cosine out of bounds: ${sim}`);
    if (sim > minScore) {
      topIds[minIdx] = i;
      topScores[minIdx] = sim;
      let mIdx = 0;
      let mVal = topScores[0];
      for (let j = 1; j < K; j++) {
        if (topScores[j] < mVal) {
          mVal = topScores[j];
          mIdx = j;
        }
      }
      minIdx = mIdx;
      minScore = mVal;
    }
  }
  return { topIds, topScores };
}

// Warmup V8 TurboFan
for (let w = 0; w < 5; w++) scanTopK();

const times = [];
for (let r = 0; r < 20; r++) {
  const t0 = performance.now();
  const res = scanTopK();
  const dt = performance.now() - t0;
  times.push(dt);
  if (Number.isNaN(res.topScores[0])) throw new Error("NaN score detected!");
}
times.sort((a, b) => a - b);
const p50 = times[Math.floor(times.length * 0.5)];
const slowest = times[times.length - 1];
// The design budget is 15 ms. Only a miss by more than 4x fails: a shared CI runner is not a benchmark rig.
if (p50 >= 60) {
  console.error(`FAIL: median ${p50.toFixed(2)} ms is more than four times the 15 ms design budget`);
  process.exit(1);
}
console.log(`PASS [vector scan]: 20 scans of 10,000 x 768, median ${p50.toFixed(2)} ms, slowest ${slowest.toFixed(2)} ms on this machine (design budget 15 ms); scores finite and within [-1, 1]`);
console.log("ALL passed (simulation of a design, no shipped code)");
