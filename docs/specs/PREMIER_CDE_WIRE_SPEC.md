# `Premier-CDE` Binary Wire & Checkpoint Codec Specification

> **Status: design document, partly implemented.** See the **Implemented today** line below for the sections `@premierdev/cde` implements. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** checkpoint compression and R2 spillover.

- **Document Path:** `docs/specs/PREMIER_CDE_WIRE_SPEC.md`
- **Status:** Normative - Premier v3 Architecture
- **Scope:** Wire format, checkpoint serialization, R2 spillover framing, and security invariants for `@premierdev/cde` (pure TypeScript, about 5 kB gzip, zero `eval`/`new Function`).
- **Implemented today:** §1.1, §1.2, §1.4, §2 and the vectors in §5 are what `@premierdev/cde` does and what `packages/cde/test` executes. The compression and spillover pipeline (§1.3, §4), the RFC 8746 typed-array tags and the AES-GCM `SealedRef` layout are design only: nothing in `packages/` performs them yet. §3 describes the designed `Error.cause` coercion; `@premierdev/core` ships a simpler `coerceErrorCause` (`name`, `message`, `code`, `status`, `cause`, `errors`, depth 5).
- **Normative References:** ADR-0007, ADR-0013, ADR-0015, ADR-0021, RFC 8949 §4.2 (CBOR Core Deterministic Encoding), RFC 8746 (CBOR Typed Arrays), RFC 1951 (Raw DEFLATE), RFC 5869 (HKDF), NIST SP 800-38D (AES-256-GCM).

---

## 0. Architectural Rationale & Parity Contract

1. **Zero-JIT Cloudflare Workers Constraint:** Third-party codecs (`cbor-x`, `msgpackr`) invoke `new Function` for dynamic schema compilation, which throws `EvalError` in Cloudflare Workers isolates, and lack deterministic canonical map ordering and bounded cycle preservation. `@premierdev/cde` MUST be implemented in pure, allocation-bounded TypeScript/JavaScript with zero `eval`, `new Function`, or WASM requirement.
2. **One Reference Implementation:** `@premierdev/cde` is the only implementation. Any second implementation MUST emit the same bytes for the wire profiles and MUST pass the vectors in §5.
3. **Profiles:** `encode(value, profile)` and `decode(bytes, profile)` (called `strictDecode` in the rules below) take the same profile name, and `encode` enforces at write time every limit and gate `decode` enforces, with the same error codes, so the encoder never produces bytes its own decoder refuses.
   - `WIRE_EXTERNAL` and `WIRE_SANDBOX` (untrusted wire): canonical. Map keys and `Set` elements are sorted (§2.1), a value that appears twice is written twice, and a true cycle fails with `PREMIER_E_CDE_CYCLES_FORBIDDEN`.
   - `STORAGE_LOCAL` (trusted storage, the checkpoint profile): object keys, `Map` entries and `Set` elements are written in insertion order and shared values use `Tag 28`/`Tag 29` (§2.3), so a restored value iterates exactly as the saved one did and keeps object identity.
4. **Canonical Bijection (wire profiles):** Every byte sequence a wire-profile `decode` accepts re-encodes to the exact same bytes. In `STORAGE_LOCAL` the decoder accepts any key order, and it does not check that every `Tag 28` is referenced again; apart from that, accepted bytes re-encode to themselves.

---

## 1. Envelope Framing Format

Every Premier-CDE checkpoint, RPC payload, or DO SQLite value blob is wrapped in a fixed **4-byte envelope header** followed immediately by the payload bytes.

### 1.1 Byte Layout

| Byte Offset | Size (bytes) | Field | Encoding / Normative Value |
| :--- | :--- | :--- | :--- |
| `0x00` | `2` | `magic` | `0x50 0x43` (ASCII `"PC"`: Premier-CDE). Any other value MUST fail with `PREMIER_E_CDE_BAD_MAGIC`. |
| `0x02` | `1` | `version` | `0x01` (Wire format v1). Unknown versions MUST fail closed with `PREMIER_E_CDE_BAD_MAGIC`. |
| `0x03` | `1` | `flags` | 8-bit bitmask (see §1.2). |
| `0x04` | `N` | `payload` | Payload bytes interpreted according to `flags` (see §1.3). Minimum total envelope length is `5` bytes (`4`-byte header + at least `1` payload byte). |

### 1.2 `flags` Bitmask (`0x03`)

| Bit | Mask | Constant | Semantics |
| :--- | :--- | :--- | :--- |
| `0` | `0x01` | `FLAG_COMPRESSED_DEFLATE_RAW` | `1` = `payload` is an RFC 1951 `deflate-raw` stream (no zlib/gzip header or trailer) of the canonical Premier-CDE CBOR bytes. `0` = `payload` is raw uncompressed Premier-CDE CBOR bytes. |
| `1` | `0x02` | `FLAG_R2_SPILLOVER` | `1` = `payload` is an uncompressed Premier-CDE CBOR encoding of a single root `Tag 40966` (`R2SpilloverPointer`). `0` = inline value. |
| `2` | `0x04` | `FLAG_HAS_CYCLES` | `1` = the payload contains at least one `Tag 28` shared value. `0` = no `Tag 28`/`Tag 29` anywhere. `STORAGE_LOCAL` only. |
| `3-7` | `0xF8` | `RESERVED` | MUST be `0`. Any non-zero bit in `flags & 0xF8` MUST fail closed with `PREMIER_E_CDE_BAD_FLAGS`. |

The encoder derives every flag from the payload; callers cannot set them.

**Illegal Flag Combinations:**
- `(flags & 0x03) === 0x03` (`FLAG_COMPRESSED_DEFLATE_RAW | FLAG_R2_SPILLOVER`) MUST be rejected with `PREMIER_E_CDE_BAD_FLAGS`: the inline `Tag 40966` spillover pointer is small and is never outer-compressed.
- `FLAG_HAS_CYCLES` MUST be set exactly when the payload contains a `Tag 28`; either mismatch is `PREMIER_E_CDE_FLAG_MISMATCH`.
- `FLAG_R2_SPILLOVER` MUST be set exactly when the root item is `Tag 40966`; either mismatch is `PREMIER_E_CDE_FLAG_MISMATCH`.

### 1.3 Deterministic Threshold & Pipeline Order (ADR-0007 + ADR-0021)

> **Status: design, not implemented.** `@premierdev/cde` `encode` performs step (1) only and always returns an uncompressed inline payload; no shipped code compresses or spills a checkpoint, so the largest checkpoint is the 4 MiB `STORAGE_LOCAL` limit of §2.4. `decode` accepts `FLAG_COMPRESSED_DEFLATE_RAW` when the caller supplies an inflater (§1.4).

The designed pipeline, in exact order:

```
JS/Rust Value
  │
  ▼ (1) Two-pass Premier-CDE CBOR encode → (rawCborBytes, hasCycles)
  │
  ├── if rawCborBytes.byteLength <= 4_096 (4 KiB):
  │       return [0x50, 0x43, 0x01, hasCycles ? 0x04 : 0x00] || rawCborBytes
  │
  ▼ (2) rawCborBytes.byteLength > 4_096:
  │     compressedBytes = deflateRaw(rawCborBytes)   // Web CompressionStream("deflate-raw") / flate2
  │
  ├── if compressedBytes.byteLength <= 524_288 (512 KiB)
  │      AND rawCborBytes.byteLength <= 4_194_304 (4 MiB):
  │       return [0x50, 0x43, 0x01, 0x01 | (hasCycles ? 0x04 : 0x00)] || compressedBytes
  │
  ▼ (3) Spillover triggered (compressedBytes > 512 KiB OR rawCborBytes > 4 MiB):
        - Resolve jurisdictional R2 bucket fail-closed (§4.3)
        - Derive (K_enc, K_cas) via HKDF-SHA256 (§4.1)
        - Generate fresh CSPRNG 96-bit nonce iv (12 bytes)
        - Compute sha256 = SHA-256(rawCborBytes) (32 bytes)
        - Compute blobKey = "${jurisdiction ?? 'global'}/${cellIdHex}/${hmacHex}" (§4.1)
        - Encrypt ciphertext = AES-256-GCM(K_blob, iv, compressedBytes, AAD(jurisdiction, cellIdHex, blobKey, cdeFormatVersion=0x01, kid)) (§4.2)
        - PUT ciphertext to resolved R2 bucket at blobKey (If-None-Match: "*")
        - Encode ptrCbor = encodeCbor(Tag 40966(R2SpilloverPointer))
        - return [0x50, 0x43, 0x01, 0x02 | (hasCycles ? 0x04 : 0x00)] || ptrCbor
```

### 1.4 Versioning & Framing Decode Rules

1. **Exact Trailing-Byte Rejection:** After decoding the single top-level CBOR item from `payload` (or from the inflated buffer), the cursor offset MUST equal the exact byte length. Any remaining trailing bytes MUST fail with `PREMIER_E_CDE_TRAILING_BYTES`.
2. **Bounded Inflate (Zip Bomb Defense):** When `FLAG_COMPRESSED_DEFLATE_RAW` is `1`, `decode` calls the caller-supplied `inflateRaw(buf, maxBytes)` with `maxBytes = limits.maxDecompressedBytes` (`PREMIER_E_CDE_INFLATER_REQUIRED` if none is given, `PREMIER_E_CDE_DEFLATE_FORBIDDEN` in `WIRE_EXTERNAL`). The inflater MUST stop once its output would exceed `maxBytes` and report it by throwing a `CdeError` (`PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED`), which `decode` passes through; output longer than `maxBytes` is rejected with the same code, and any other inflater failure is `PREMIER_E_CDE_DECOMPRESS_FAILED`.
3. **Forward Versioning:** Future wire versions (`version >= 0x02`) are incompatible by default; v1 decoders MUST fail closed with `PREMIER_E_CDE_BAD_MAGIC`.

---

## 2. RFC 8949 §4.2 Core Deterministic Encoding & Tag Registry

### 2.1 Core Canonical Rules (RFC 8949 §4.2)

All CBOR items inside Premier-CDE MUST obey RFC 8949 §4.2 Core Deterministic Encoding (CDE) plus Premier's JS type-preservation rules. The one profile-dependent rule is entry order (rule 4):

1. **Minimal Integer / Argument Encoding:** Every major-type argument (uint, nint, byte/text string length, array/map length, tag number) MUST use the shortest possible representation:
   - `0..23` → inline in low 5 bits (`ai = 0..23`)
   - `24..255` → `ai = 24` (`1` extra byte)
   - `256..65_535` → `ai = 25` (`2` extra bytes, big-endian)
   - `65_536..4_294_967_295` → `ai = 26` (`4` extra bytes, big-endian)
   - `4_294_967_296..2^64-1` → `ai = 27` (`8` extra bytes, big-endian)
   - Any non-minimal encoding (e.g., `0x18 0x05` for `5`) MUST be rejected in `strictDecode` with `PREMIER_E_CDE_NON_CANONICAL_INT`.
2. **No Indefinite-Length Items:** Additional info `31` (`0x1f`, `0x3f`, `0x5f`, `0x7f`, `0x9f`, `0xbf`) and break stop code `0xff` are strictly forbidden (`PREMIER_E_CDE_INDEFINITE_LENGTH`).
3. **Number & Floating-Point Canonicalization:**
   - **Negative Zero (`-0.0`) → `+0.0` (`0x00`):** `-0.0` (`0x8000000000000000`) MUST be normalized to integer `+0` (`0x00`). Encoded float zeros (`0xf9 00 00`, `0xf9 80 00`, `0xfa ...`, `0xfb ...`) MUST be rejected in `strictDecode` (`PREMIER_E_CDE_NON_CANONICAL_FLOAT`).
   - **Canonical `NaN`:** All IEEE-754 `NaN` bit patterns (quiet, signaling, negative, arbitrary payload) MUST encode to IEEE-754 binary16 quiet NaN `0xf9 7e 00`. Any other NaN encoding (e.g., `0xfb 7ff8000000000000` or `0xf9 7e 01`) MUST be rejected in `strictDecode` (`PREMIER_E_CDE_NON_CANONICAL_FLOAT`).
   - **Infinities:** `+Infinity` → `0xf9 7c 00`; `-Infinity` → `0xf9 fc 00`. Float32/64 infinities MUST be rejected in `strictDecode`.
   - **Safe Integer JS `number`s:** Any finite JS `number` with `Math.trunc(x) === x` and `|x| <= 9_007_199_254_740_991` (`2^53 - 1`, `Number.MAX_SAFE_INTEGER`) MUST encode as minimal CBOR major type `0` (`x >= 0`) or major type `1` (`x < 0`). On decode, any untagged major type `0`/`1` integer with `|x| > 2^53 - 1` MUST be rejected with `PREMIER_E_CDE_UNSAFE_INTEGER` (values exceeding 53-bit precision MUST use `BigInt` via `Tag 2`/`Tag 3`).
   - **Non-Integer Finite `number`s (and finite integers with `|x| > 2^53 - 1`):** MUST use the shortest exact IEEE-754 representation (RFC 8949 §4.2.1):
     1. binary16 (`0xf9`, 2 bytes) if round-trip converting `f64 → f16 → f64` is bit-identical (binary16 subnormals included: `2^-24` is `0xf9 00 01`);
     2. else binary32 (`0xfa`, 4 bytes) if round-trip converting `f64 → f32 → f64` is bit-identical;
     3. else binary64 (`0xfb`, 8 bytes).
     Non-minimal float encodings MUST be rejected in `strictDecode` (`PREMIER_E_CDE_NON_CANONICAL_FLOAT`).
4. **Entry Order and Duplicates (RFC 8949 §4.2.1 in the wire profiles):**
   - **Wire profiles:** for plain `Object` (untagged major type `5`), `Map` (`Tag 40961` wrapping major type `5`) and `Set` (`Tag 40960` wrapping major type `4`), keys (for a `Set`, elements) MUST be sorted by their **encoded CBOR bytes**:
     1. Shorter encoded byte length first (`a.byteLength - b.byteLength`);
     2. If lengths are equal, unsigned byte-by-byte lexicographic comparison (`0x00`..`0xff`).
     Out-of-order entries MUST be rejected with `PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER`, and two entries with equal key bytes with `PREMIER_E_CDE_DUPLICATE_KEY`. The encoder fails with `PREMIER_E_CDE_DUPLICATE_KEY` rather than write them: a JS `Map` may hold two distinct key objects with equal contents, the wire cannot.
   - **`STORAGE_LOCAL`:** entries are written in JS insertion order (`Object.keys`, `Map` and `Set` iteration order) and the decoder accepts any order. Duplicates are still rejected with `PREMIER_E_CDE_DUPLICATE_KEY`: a repeated own key in a plain `Object`, or a `Map` key / `Set` element equal to an earlier one under SameValueZero (two distinct objects with equal contents are different keys, as in JS).
   - Note: For text-string keys of length `< 24`, the 1-byte CBOR header `0x60 + len` scales monotonically with UTF-8 byte length, so sorting by encoded bytes is identical to sorting by UTF-8 byte length first, then unsigned UTF-8 bytes.
5. **UTF-8 Strictness:** All CBOR major type `3` (text string) payloads MUST be valid UTF-8 (no lone surrogates, no overlong sequences). Invalid UTF-8 MUST fail with `PREMIER_E_CDE_INVALID_UTF8`; the encoder fails with the same code for a JS string that is not well-formed (a lone surrogate) instead of writing U+FFFD. A leading U+FEFF is data and is preserved.

### 2.2 Complete Type & Tag Registry Table

> **Design Resolution - `undefined` vs `Tag 40960`-`40966`:**
> `undefined` uses RFC 8949 Simple Value 23 (`0xf7`, 1 byte), cleanly distinct from `null` (Simple Value 22, `0xf6`). This avoids 3-byte tag overhead on every `undefined` value and aligns the 9-slot Premier Private Tag range `40960`-`40968` (`0xd9 a0 00`-`0xd9 a0 08`) with zero collisions.

| JS / Premier Type | CBOR Major Type / Tag | Wire Prefix | Payload & Canonical Rules |
| :--- | :--- | :--- | :--- |
| `false` | MT 7 (Simple 20) | `0xf4` | 1 byte. |
| `true` | MT 7 (Simple 21) | `0xf5` | 1 byte. |
| `null` | MT 7 (Simple 22) | `0xf6` | 1 byte. Distinct from `undefined`. |
| `undefined` | MT 7 (Simple 23) | `0xf7` | 1 byte. Plain `Object` properties whose value is `undefined` are preserved if own enumerable (or omitted only where schema explicitly states optional, e.g., `RegisteredError.stack`/`cause`). |
| `number` (safe int `±(2^53-1)`, `-0.0`→`0`) | MT 0 / MT 1 | `0x00`-`0x1b`, `0x20`-`0x3b` | Minimal CBOR uint/nint. `-0.0` canonicalizes to `0x00`. |
| `number` (float / `NaN` / `±Infinity`) | MT 7 (f16/f32/f64) | `0xf9`, `0xfa`, `0xfb` | Shortest exact IEEE-754 width; `NaN`=`0xf97e00`, `+Inf`=`0xf97c00`, `-Inf`=`0xf9fc00`. |
| `Uint8Array` | MT 2 (bstr) | `0x40`-`0x5b` | Untagged raw byte string. `Tag 64` is NOT emitted and rejected in `strictDecode`. |
| `string` | MT 3 (tstr) | `0x60`-`0x7b` | Valid UTF-8 text string (no lone surrogates). |
| `Array` | MT 4 (array) | `0x80`-`0x9b` | Definite-length array in index order `0..length-1`. Sparse holes encode as `0xf7` (`undefined`). |
| Plain `Object` | MT 5 (map) | `0xa0`-`0xbb` | Definite-length map with **text-string keys only** (non-`tstr` keys rejected with `PREMIER_E_CDE_NON_STRING_OBJECT_KEY`), entry order per §2.1 rule 4, prototype-pollution keys forbidden (§2.4). Only objects whose prototype is `Object.prototype` or `null` and that have no symbol-keyed or accessor properties are encoded; a decoded object always has `Object.prototype`. |
| `Date` | **Tag 1** (`0xc1`) | `0xc1` | **Canonical Premier-CDE Choice:** Exact integer epoch milliseconds (`Date.prototype.getTime()`, always within `±8.64e15`, safe CBOR MT 0 / MT 1 integer) for lossless ms fidelity across JS and Rust without float64 rounding drift. `Invalid Date` (`NaN`) encodes as `0xc1 f9 7e 00`. **`Tag 0` (RFC 3339 string) is NEVER emitted** and is rejected in `strictDecode` (`PREMIER_E_CDE_UNSUPPORTED_TAG`). *(RFC 8949 Deviation Note: RFC 8949 §3.4.2 specifies Tag 1 in seconds; Premier-CDE v1 locks Tag 1 to exact integer epoch ms.)* |
| `BigInt` (`>= 0n`) | **Tag 2** (`0xc2`) | `0xc2` | Minimal big-endian unsigned magnitude byte string (`MT 2`), **zero leading `0x00` bytes**. `0n` → `0xc2 40` (empty `bstr`). ALWAYS tagged (even for small integers) so `BigInt` ≠ `number`. Max magnitude `4_096` bytes. |
| `BigInt` (`< 0n`) | **Tag 3** (`0xc3`) | `0xc3` | Minimal big-endian unsigned magnitude of `(-1n - value)` as `MT 2`, **zero leading `0x00` bytes**. `-1n` → `0xc3 40`. Max magnitude `4_096` bytes. |
| Shareable Reference | **Tag 28** (`0xd8 1c`) | `0xd8 1c` | `STORAGE_LOCAL` only. Wraps the first emission of a plain `Object`, `Array`, `Map` or `Set` that is reachable more than once, in emission order; assigns ID `0, 1, 2, ...`. Never emitted for primitives, tagged leaf values (`Date`, `RegExp`, `URL`, errors, opaque tags) or unshared values. |
| Shared Back-Reference | **Tag 29** (`0xd8 1d`) | `0xd8 1d` | Followed by minimal MT 0 uint `idx` where `0 <= idx < sharedTable.length` (strictly backward/self reference only; forward refs forbidden). |
| `RegExp` | **Tag 35** (`0xd8 23`) | `0xd8 23` | **Canonical Premier-CDE Choice:** 2-element MT 4 array `[source: tstr, flags: tstr]`. `flags` MUST contain only unique, lexicographically sorted valid ECMA-262 flags from `[d, g, i, m, s, u, v, y]` (cannot contain both `u` and `v`). `lastIndex` is not serialized (resets to `0`). Anything else under Tag 35 (bare `tstr`, an invalid pattern, a `source`/`flags` pair that does not read back unchanged from the constructed `RegExp`) is rejected with `PREMIER_E_CDE_BAD_TAG_PAYLOAD`. |
| `ArrayBuffer`, `DataView`, typed arrays other than `Uint8Array` | none | - | **Not representable in v1.** The encoder fails with `PREMIER_E_CDE_UNSUPPORTED_TYPE`; copy the bytes into a `Uint8Array` first. The RFC 8746 tags (`64`-`87`) are reserved for a later version and rejected on decode (`PREMIER_E_CDE_UNSUPPORTED_TAG`). |
| `Set` | **Tag 40960** (`0xd9 a0 00`) | `0xd9 a0 00` | MT 4 definite-length array of the elements, ordered per §2.1 rule 4 (insertion order in `STORAGE_LOCAL`, sorted by encoded bytes in the wire profiles). Duplicate elements rejected (`PREMIER_E_CDE_DUPLICATE_KEY`). |
| `Map` | **Tag 40961** (`0xd9 a0 01`) | `0xd9 a0 01` | MT 5 definite-length map supporting arbitrary Storable keys (string or non-string), ordered per §2.1 rule 4. |
| `RegisteredError` | **Tag 40962** (`0xd9 a0 02`) | `0xd9 a0 02` | MT 5 map (anything else is `PREMIER_E_CDE_BAD_TAG_PAYLOAD`). `@premierdev/cde` writes every JS `Error` as `{ code, name, message, cause?: { name, message } }` (`code` falls back to `name`; own extra fields and `stack` are not written). On decode the map's `code`, `name`, `message` and `cause` go to the caller's `resolveError`; without one the value is an opaque `Tagged`. The richer `{ tag, cause, stack, message, payload }` layout of TV-09 and §3 is the designed shape: it decodes like any map but is not what the encoder writes today. |
| `InternalDurableRef` | **Tag 40963** (`0xd9 a0 03`) | `0xd9 a0 03` | MT 5 map `{ kind: tstr, cellId: tstr, namespace: tstr, jurisdiction?: tstr }` (canonical key order: `kind`, `cellId`, `namespace`, `jurisdiction`). `jurisdiction` omitted when global. |
| `SealedRef` | **Tag 40964** (`0xd9 a0 04`) | `0xd9 a0 04` | Designed payload: MT 5 map `{ v: 1, iv: bstr(12), alg: "AES-256-GCM", keyId: tstr, ciphertext: bstr(>=16) }` (canonical key order: `v`, `iv`, `alg`, `keyId`, `ciphertext`). The codec does not check it. Today `@premierdev/runtime` `sealRef` writes `{ token: tstr }`, where the token is an HMAC-SHA256-signed, **unencrypted** CDE body: integrity-protected, readable by whoever holds the ref. |
| `SecretRef` | **Tag 40965** (`0xd9 a0 05`) | `0xd9 a0 05` | MT 5 map of length **exactly 1**: `{ keyName: tstr }`. **NEVER stores secret values.** Any other payload, including an extra key, MUST fail at encode and decode (`PREMIER_E_CDE_BAD_TAG_PAYLOAD`), with one exception: a bare `tstr` key name, which is what builds before this layout checkpointed, is still accepted so existing checkpoints stay readable. |
| `R2SpilloverPointer` | **Tag 40966** (`0xd9 a0 06`) | `0xd9 a0 06` | MT 5 map of length **exactly 8**: `{ v: 1, iv: bstr(12), alg: "AES-256-GCM", key: tstr, bucket: tstr, sha256: bstr(32), rawBytes: uint(>4096), compressedBytes: uint(>0) }` (canonical key order: `v`, `iv`, `alg`, `key`, `bucket`, `sha256`, `rawBytes`, `compressedBytes`). Valid **ONLY** at envelope root, with `FLAG_R2_SPILLOVER === 1` (`PREMIER_E_CDE_FLAG_MISMATCH` otherwise); nested occurrence rejected (`PREMIER_E_CDE_FORBIDDEN_NESTED_SPILLOVER`). The codec enforces the position and the flag, not the map's fields. |
| `DurableFnRef` | **Tag 40967** (`0xd9 a0 07`) | `0xd9 a0 07` | MT 4 2-element array `[fnId: tstr, fnHash: tstr]`. **`trusted-storage` ONLY**: hard-rejected on `untrusted-wire` (ADR-0007, ADR-0013). |
| `URL` | **Tag 40968** (`0xd9 a0 08`) | `0xd9 a0 08` | Single MT 3 text string containing WHATWG canonical `url.href`. Anything that is not a URL equal to its own `href` is rejected on decode (`PREMIER_E_CDE_BAD_TAG_PAYLOAD`). |

**Trust-Domain Gating (`untrusted-wire` = `WIRE_EXTERNAL` / `WIRE_SANDBOX`, `trusted-storage` = `STORAGE_LOCAL`; ADR-0007 & ADR-0013):**
- Tags `28`/`29` are `trusted-storage` ONLY (`PREMIER_E_CDE_CYCLES_FORBIDDEN` on the wire). Tags `40963` (`InternalDurableRef`), `40965` (`SecretRef`), `40966` (`R2SpilloverPointer`) and `40967` (`DurableFnRef`) are `trusted-storage` ONLY (`PREMIER_E_CDE_FORBIDDEN_TAG` on the wire). Both gates apply to `encode` and `decode` alike.

**Unregistered Tags:**
- Any CBOR tag not listed in §2.2 MUST be rejected in every profile (`PREMIER_E_CDE_UNSUPPORTED_TAG`): `Tag 0`, `Tag 32`, the RFC 8746 typed-array tags `64`-`87`, and every unknown number.

**Tagged Values in JavaScript (the brand):**
- Tags `1`, `2`, `3`, `28`, `29`, `35`, `40960`, `40961` and `40968` are produced and consumed by the codec itself from the built-in types above; `40962` from any `Error`.
- Tags `40962`-`40967` can also be carried as opaque values. The encoder writes an object as one of these tags only if the object has a method under the symbol `Symbol.for("premier.cde.tag")` (`CDE_TAG` in `@premierdev/cde`, `PREMIER_CDE_TAG` in `@premierdev/core`) returning `[tag, payload]`. `SecretRef` and `SealedRef` in `@premierdev/core` have it, and so does `Tagged`, the class `decode` returns for these tags. `tagOf(value)` reads it.
- A symbol key cannot arrive through JSON or through decoded bytes, so data cannot forge a tagged value: a plain object such as `{ "$tag": 40965, "payload": ... }` is an ordinary map and comes back as the same plain object. Class names are never consulted, so minified bundles behave the same.
- The payload under a tag goes through the same checks as any other value (forbidden keys, accessors, proxies, `Secret` instances, limits).

### 2.3 Value-Sharing & Cycle Preservation (`Tag 28` / `Tag 29`)

Applies to `STORAGE_LOCAL` only. In the wire profiles the encoder writes a value that appears twice in full each time and fails on a true cycle (`PREMIER_E_CDE_CYCLES_FORBIDDEN`).

1. **Two-Pass Encoder:**
   - **Pass 1 (Checks & Reference Counting):** Traverse the value graph in emission order and count visits to every plain `Object`, `Array`, `Map` and `Set`. The safety checks of §2.4 run in this pass. A cycle through a `Set` element or a `Map` key is as legal as any other.
   - **Pass 2 (Emission):** Maintain `emittedIds: Map<object, number>`.
     - If `obj` is in `emittedIds`: emit `Tag 29` + minimal MT 0 `emittedIds.get(obj)`.
     - Else if `refCount.get(obj) >= 2`: assign the next ID, set `FLAG_HAS_CYCLES`, emit `Tag 28`, then emit `obj`'s body.
     - Else: emit `obj`'s body directly without `Tag 28`.
2. **Single-Pass Decoder Allocation Protocol:**
   - On `Tag 28`, reserve `idx = sharedTable.length` and **register the container shell** (`{}`, `[]`, `new Map()`, `new Set()`) in `sharedTable[idx]` *before* decoding its children, so a self-referential `Tag 29(idx)` resolves immediately (including a `Set` that contains itself or a `Map` keyed by itself).
   - `Tag 28` wrapping anything that is not one of those four containers (a primitive, a tagged leaf value, another `Tag 28`, a `Tag 29`) MUST be rejected (`PREMIER_E_CDE_INVALID_SHARED_REF`).
   - `Tag 29(idx)` with `idx` out of range, not a non-negative integer, or naming a slot whose container has not been registered yet MUST be rejected (`PREMIER_E_CDE_INVALID_SHARED_REF`).
   - The number of shared values is bounded by `maxNodes`; there is no separate limit.

### 2.4 Hard Decode Limits & Prototype-Pollution Defense (ADR-0013 + ADR-0021)

| Profile | `maxBytes` = `maxDecompressedBytes` | `maxDepth` | `maxNodes` | `maxBignumBytes` |
| :--- | :--- | :--- | :--- | :--- |
| `WIRE_EXTERNAL` | `262_144` (256 KiB) | `32` | `100_000` | `4_096` |
| `WIRE_SANDBOX` | `4_194_304` (4 MiB) | `64` | `100_000` | `4_096` |
| `STORAGE_LOCAL` | `4_194_304` (4 MiB) | `64` | `100_000` | `4_096` |

`encode` and `decode` apply the same limits, at the same points, with the same error codes. `maxBytes` counts the whole envelope including the 4-byte header (`PREMIER_E_CDE_MAX_BYTES_EXCEEDED`).

- **Depth Accounting:** The root item is at `depth = 0`. Every item nested in another (an array element, a map key or value, the item under a tag) is one level deeper than its parent. A `Set` or `Map` therefore costs two levels (the tag, then the container) and a shared container one more (`Tag 28`). If `depth > limits.maxDepth`, abort with `PREMIER_E_CDE_MAX_DEPTH_EXCEEDED`. (With `maxDepth = 64`, 64 nested arrays around a leaf primitive is the maximum legal nesting; 65 MUST fail.)
- **Node Accounting:** Every CBOR item (every map key, map value, array element, tag, and primitive) increments `nodeCount` by `1`. If `nodeCount > limits.maxNodes` (`100_000`), abort with `PREMIER_E_CDE_MAX_NODES_EXCEEDED`.
- **Bignum Size:** A `Tag 2`/`Tag 3` magnitude longer than `maxBignumBytes` fails with `PREMIER_E_CDE_MAX_BIGNUM_EXCEEDED`.
- **Fail-Closed Encoding:** `encode` refuses what it cannot restore exactly: any object that is not a plain object, array, `Map`, `Set`, `Uint8Array`, `Date`, `RegExp`, `URL`, `Error` or branded tagged value (`PREMIER_E_CDE_UNSUPPORTED_TYPE`: class instances, `ArrayBuffer`, other typed arrays, `WeakMap`, `Promise`, boxed primitives, functions, symbols, objects with symbol-keyed properties), accessor properties (`PREMIER_E_CDE_ACCESSOR_FORBIDDEN`), proxies when the caller supplies `isProxy` (`PREMIER_E_CDE_PROXY_FORBIDDEN`), `Secret` instances (`PREMIER_E_CDE_SECRET_FORBIDDEN`) and ill-formed strings (`PREMIER_E_CDE_INVALID_UTF8`).
- **Prototype-Pollution Defense (Plain Objects, Untagged MT 5):**
  1. Keys `"__proto__"`, `"constructor"`, and `"prototype"` are **strictly forbidden** in untagged MT 5 maps (`PREMIER_E_CDE_FORBIDDEN_KEY`) at BOTH encode and decode time. Keys of untagged MT 5 maps MUST be text strings (`PREMIER_E_CDE_NON_STRING_OBJECT_KEY`), so a key such as the array `["__proto__"]` cannot be coerced into one.
  2. Even for allowed keys, `@premierdev/cde` MUST define properties on decoded plain objects using `Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })` (never `obj[key] = value` assignment) so prototype setters can never be triggered.
  3. `Map` (`Tag 40961`) stores entries via `Map.prototype.set`, which cannot pollute `Object.prototype`, so string keys like `"constructor"` remain permitted inside `Map` instances.

### 2.5 Normative Error Code Registry

| Error Code | Trigger Condition |
| :--- | :--- |
| `PREMIER_E_CDE_MISSING_PROFILE` | `encode`/`decode` called with a name that is not one of the three profiles. |
| `PREMIER_E_CDE_BAD_MAGIC` | Bytes `0..2` ≠ `0x50 0x43 0x01` (wrong magic or unknown version). |
| `PREMIER_E_CDE_BAD_FLAGS` | Reserved flag bits (`0xF8`) non-zero, or `flags & 0x03 === 0x03`. |
| `PREMIER_E_CDE_FLAG_MISMATCH` | `FLAG_HAS_CYCLES` contradicts presence/absence of `Tag 28`, or `FLAG_R2_SPILLOVER` contradicts a root `Tag 40966`. |
| `PREMIER_E_CDE_DEFLATE_FORBIDDEN` | `FLAG_COMPRESSED_DEFLATE_RAW` in a profile that does not allow it (`WIRE_EXTERNAL`). |
| `PREMIER_E_CDE_INFLATER_REQUIRED` | Compressed payload but the caller gave `decode` no inflater. |
| `PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED` | `deflate-raw` output exceeds `maxDecompressedBytes`. |
| `PREMIER_E_CDE_DECOMPRESS_FAILED` | The inflater threw (corrupt or truncated RFC 1951 stream). |
| `PREMIER_E_CDE_UNEXPECTED_EOF` | Input shorter than 5 bytes, or truncated CBOR header or item payload. |
| `PREMIER_E_CDE_TRAILING_BYTES` | Extra bytes remain after decoding root CBOR item. |
| `PREMIER_E_CDE_MAX_BYTES_EXCEEDED` | Envelope larger than the profile's `maxBytes` (encode and decode). |
| `PREMIER_E_CDE_MAX_DEPTH_EXCEEDED` | Item nesting depth `> maxDepth` (encode and decode). |
| `PREMIER_E_CDE_MAX_NODES_EXCEEDED` | Total CBOR items `> 100_000` (encode and decode). |
| `PREMIER_E_CDE_MAX_BIGNUM_EXCEEDED` | `Tag 2`/`Tag 3` magnitude longer than 4,096 bytes (encode and decode). |
| `PREMIER_E_CDE_CYCLES_FORBIDDEN` | `Tag 28`/`29` or `FLAG_HAS_CYCLES` in a wire profile (decode); a cyclic value in a wire profile (encode). |
| `PREMIER_E_CDE_INVALID_SHARED_REF` | Out-of-bounds/forward `Tag 29`, or `Tag 28` on anything but an object, array, `Map` or `Set`. |
| `PREMIER_E_CDE_FORBIDDEN_KEY` | `"__proto__"`, `"constructor"`, or `"prototype"` in plain `Object` (encode and decode). |
| `PREMIER_E_CDE_NON_STRING_OBJECT_KEY` | Non-`tstr` key in untagged MT 5 map. |
| `PREMIER_E_CDE_DUPLICATE_KEY` | Duplicate key in `Object` or `Map`, or duplicate `Set` element (§2.1 rule 4; encode and decode). |
| `PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER` | Map keys or `Set` elements not sorted per RFC 8949 §4.2.1 (wire profiles). |
| `PREMIER_E_CDE_NON_CANONICAL_INT` | Non-minimal integer/argument width. |
| `PREMIER_E_CDE_NON_CANONICAL_FLOAT` | Non-shortest float, a float holding a safe integer (including `±0.0`), or non-`0xf97e00` NaN. |
| `PREMIER_E_CDE_UNSAFE_INTEGER` | Untagged MT 0/1 integer exceeds `±(2^53 - 1)`. |
| `PREMIER_E_CDE_INDEFINITE_LENGTH` | Any `ai === 31` indefinite item or `0xff` break byte. |
| `PREMIER_E_CDE_INVALID_AI` | Reserved additional info `28`-`30` on major types 0-6. |
| `PREMIER_E_CDE_INVALID_SIMPLE` | Major type 7 value other than `false`, `true`, `null`, `undefined` or a float. |
| `PREMIER_E_CDE_INVALID_UTF8` | Malformed UTF-8 in an MT 3 text string (decode); a JS string with a lone surrogate (encode). |
| `PREMIER_E_CDE_UNSUPPORTED_TAG` | Unregistered CBOR tag (e.g. `Tag 0`, `Tag 32`, `Tag 64`-`87`), on decode or carried by a branded value on encode. |
| `PREMIER_E_CDE_FORBIDDEN_TAG` | `trusted-storage` tag (`40963`, `40965`, `40966`, `40967`) in a wire profile (encode and decode). |
| `PREMIER_E_CDE_BAD_TAG_PAYLOAD` | Tag payload violates §2.2 (e.g. `Date` that is not an integer millisecond count or `NaN`, bignum with a leading zero byte, invalid `RegExp`, non-canonical `URL`, `SecretRef` that is neither `{ keyName }` nor a bare key name). |
| `PREMIER_E_CDE_FORBIDDEN_NESTED_SPILLOVER` | `Tag 40966` anywhere but the envelope root. |
| `PREMIER_E_CDE_UNSUPPORTED_TYPE` | Encode: a value the codec cannot restore exactly (§2.4). |
| `PREMIER_E_CDE_ACCESSOR_FORBIDDEN` | Encode: a getter/setter property on a plain object. |
| `PREMIER_E_CDE_PROXY_FORBIDDEN` | Encode: a `Proxy` (when the caller supplies `isProxy`). |
| `PREMIER_E_CDE_SECRET_FORBIDDEN` | Encode: a `Secret` instance anywhere in the value. |

Reserved for the spillover design of §4 (raised by no shipped code): `PREMIER_E_CDE_UNKNOWN_JURISDICTION`, `PREMIER_E_CDE_MISSING_BUCKET_BINDING`, `PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION`, `PREMIER_E_CDE_DECRYPT_FAILED`, `PREMIER_E_CDE_SHA256_MISMATCH`.

---

## 3. Exact `Error.cause` Lossy Safe-Coercion Algorithm

> **Status: design.** `@premierdev/core` `coerceErrorCause` is a simpler function with the same goals (never throws, depth 5, cycle-safe): it keeps `name`, `message`, `code`, `status`, `cause` and up to 8 `errors`. `@premierdev/cde` itself writes only `{ name, message }` of an `Error`'s `cause` (§2.2).

When encoding a `RegisteredError` (or any JS `Error` coerced to `Tag 40962`), arbitrary user/runtime values attached to `err.cause` (such as `Response`, `Request`, `AbortSignal`, `ReadableStream`, `WebSocket`, `Function`, `Symbol`, circular error chains, or throwing `Proxy` getters) MUST NEVER cause checkpoint serialization to fail.

### 3.1 Constants & Invariants

- `MAX_CAUSE_DEPTH = 5` (Root `RegisteredError` is depth `0`; its immediate `.cause` is coerced at `depth = 1`, `.cause.cause` at `depth = 2`, ..., up to `depth = 5`; anything at `depth > 5` is truncated).
- `MAX_COERCED_PROPS = 32` (maximum own enumerable properties copied from arbitrary plain objects inside a coerced `cause`).
- `MAX_COERCED_ARRAY_LEN = 32` (maximum elements copied from arrays inside a coerced `cause`).
- `MAX_COERCED_STRING_CHARS = 4_096` (UTF-16 code units, sliced cleanly without splitting surrogate pairs; `stack` capped at `8_192` chars).
- **Zero-Throw Guarantee:** Every property read (`err.cause`, `obj[k]`, `res.status`, `String(x)`) MUST be wrapped in `try { ... } catch` so hostile getters or revoked `Proxy` objects degrade gracefully to `{ $coerced: "Unreadable", error: "..." }`.
- **Forbidden Keys Stripped:** `"__proto__"`, `"constructor"`, and `"prototype"` are skipped during plain-object coercion so coerced causes can never trip `PREMIER_E_CDE_FORBIDDEN_KEY`.

### 3.2 Normative Coercion Algorithm

```ts
const MAX_CAUSE_DEPTH = 5;
const MAX_COERCED_PROPS = 32;
const MAX_COERCED_ARRAY_LEN = 32;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeGet<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

function safeStr(val: unknown, maxChars: number): string {
  const s = safeGet(() => String(val), "[Unstringifiable]");
  if (s.length <= maxChars) return s;
  // Avoid splitting a UTF-16 surrogate pair
  const cut = (s.charCodeAt(maxChars - 1) & 0xfc00) === 0xd800 ? maxChars - 1 : maxChars;
  return s.slice(0, cut);
}

function safeTypeName(val: object): string {
  return safeGet(() => {
    const tag = (val as any)[Symbol.toStringTag];
    if (typeof tag === "string" && tag.length > 0) return safeStr(tag, 64);
    const ctorName = Object.getPrototypeOf(val)?.constructor?.name;
    return typeof ctorName === "string" && ctorName.length > 0 ? safeStr(ctorName, 64) : "Object";
  }, "UnknownObject");
}

/**
 * Coerces an arbitrary JS Error.cause value into a strictly Storable,
 * cycle-free, depth-bounded Premier-CDE value.
 * Never throws.
 */
export function coerceErrorCause(
  value: unknown,
  depth: number = 1,
  ancestors: Set<object> = new Set(),
): unknown {
  // 1. Undefined omits the "cause" field on the parent RegisteredError
  if (value === undefined) return undefined;

  // 2. Primitives (always Storable; clamp giant strings)
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string") {
    return safeStr(value, 4_096);
  }
  if (typeof value === "function") {
    return { $coerced: "Function", name: safeStr(safeGet(() => value.name, ""), 128) };
  }
  if (typeof value === "symbol") {
    return { $coerced: "Symbol", description: safeStr(safeGet(() => value.description ?? "", ""), 128) };
  }

  // From here, typeof value === "object" && value !== null
  const obj = value as object;

  // 3. Depth guard (checked before recursing further)
  if (depth > MAX_CAUSE_DEPTH) {
    return { $coerced: "Truncated", maxDepth: MAX_CAUSE_DEPTH, type: safeTypeName(obj) };
  }

  // 4. Circular .cause / object graph guard
  if (ancestors.has(obj)) {
    return { $coerced: "Circular", type: safeTypeName(obj) };
  }

  // 5. Leaf Storable built-ins (no child recursion needed)
  if (obj instanceof Date || obj instanceof RegExp || obj instanceof URL || ArrayBuffer.isView(obj)) {
    return obj;
  }

  // 6. Special non-Storable Web/Workers platform host objects
  if (typeof Response !== "undefined" && obj instanceof Response) {
    return {
      $coerced: "Response",
      ok: Boolean(safeGet(() => obj.ok, false)),
      status: Number(safeGet(() => obj.status, 0)),
      statusText: safeStr(safeGet(() => obj.statusText, ""), 128),
      url: safeStr(safeGet(() => obj.url, ""), 512),
    };
  }
  if (typeof Request !== "undefined" && obj instanceof Request) {
    return {
      $coerced: "Request",
      method: safeStr(safeGet(() => obj.method, "GET"), 16),
      url: safeStr(safeGet(() => obj.url, ""), 512),
    };
  }
  if (typeof AbortSignal !== "undefined" && obj instanceof AbortSignal) {
    ancestors.add(obj);
    const reason = coerceErrorCause(safeGet(() => obj.reason, undefined), depth + 1, ancestors);
    ancestors.delete(obj);
    const out: Record<string, unknown> = {
      $coerced: "AbortSignal",
      aborted: Boolean(safeGet(() => obj.aborted, false)),
    };
    if (reason !== undefined) out.reason = reason;
    return out;
  }

  // 7. Nested Error / RegisteredError -> coerce into Tag 40962 RegisteredError
  if (obj instanceof Error) {
    ancestors.add(obj);
    const rawCause = safeGet(() => (obj as { cause?: unknown }).cause, undefined);
    const coercedCause = coerceErrorCause(rawCause, depth + 1, ancestors);
    const rawPayload = safeGet(() => (obj as { payload?: unknown }).payload, null);
    const coercedPayload = rawPayload === undefined ? null : coerceErrorCause(rawPayload, depth + 1, ancestors);
    ancestors.delete(obj);

    const tag = safeStr(safeGet(() => (obj as { tag?: string }).tag || obj.name || "Error", "Error"), 128);
    const message = safeStr(safeGet(() => obj.message ?? "", ""), 4_096);
    const rawStack = safeGet(() => obj.stack, undefined);
    return makeRegisteredError({
      tag,
      message,
      payload: coercedPayload,
      stack: typeof rawStack === "string" ? safeStr(rawStack, 8_192) : undefined,
      cause: coercedCause,
    });
  }

  // 8. Arrays (bounded length, recursive coercion)
  if (Array.isArray(obj)) {
    ancestors.add(obj);
    const limit = Math.min(obj.length, MAX_COERCED_ARRAY_LEN);
    const out: unknown[] = new Array(limit);
    for (let i = 0; i < limit; i++) {
      out[i] = coerceErrorCause(safeGet(() => obj[i], undefined), depth + 1, ancestors);
    }
    ancestors.delete(obj);
    return out;
  }

  // 9. Plain Objects only (proto === Object.prototype || proto === null)
  const proto = safeGet(() => Object.getPrototypeOf(obj), undefined);
  if (proto === Object.prototype || proto === null) {
    ancestors.add(obj);
    const out: Record<string, unknown> = {};
    const keys = safeGet(() => Object.keys(obj), []);
    let kept = 0;
    for (const k of keys) {
      if (kept >= MAX_COERCED_PROPS) break;
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = coerceErrorCause(safeGet(() => (obj as Record<string, unknown>)[k], undefined), depth + 1, ancestors);
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
      kept++;
    }
    ancestors.delete(obj);
    return out;
  }

  // 10. All other non-Storable host/class instances (ReadableStream, WebSocket, CryptoKey, etc.)
  return {
    $coerced: safeTypeName(obj),
    summary: safeStr(obj, 256),
  };
}
```

---

## 4. R2 Spillover Encryption, Decoupled `blob_id` & Immutable AAD Specification (v4)

> **Status: design, not implemented.** No shipped code writes or reads R2 spillover blobs. The codec's part is limited to the `FLAG_R2_SPILLOVER` / root `Tag 40966` rules of §1.2 and §2.2.

Spillover triggers deterministically when `rawCborBytes.byteLength > 4_096` AND (`compressedBytes.byteLength > 524_288` OR `rawCborBytes.byteLength > 4_194_304`).

### 4.1 Key Derivation, Per-Blob Subkey & Decoupled Immutable R2 Key (v4 - ABA-Free & Dedup-Compatible)

Let:
- `k_dek(tenantId)[kid]`: 32-byte per-tenant DEK derived via `k_tenant_kek(tenantId)` using revocable per-tenant `tenant_salt` (ADR-0013, ADR-0025).
- `cellIdBytes`: 16-byte (or 32-byte) raw binary Cell ID; `cellIdHex` is its lowercase hex string (`32` or `64` ASCII chars, regex `/^[0-9a-f]{32}([0-9a-f]{32})?$/`).
- `jurisdictionLabel`: `"global"` when `jurisdiction` is `undefined`/`null`, `"eu"`, or `"fedramp"` (see §4.3).
- `blob_id`: Unique UUIDv7 allocated per physical R2 upload - **NEVER reused or overwritten!**

Compute content dedup index key and per-blob encryption subkey via **HKDF-SHA256 (RFC 5869)**:

```text
sha256Raw    = SHA-256(rawCborBytes)                                    // 32 bytes
content_hmac = HMAC-SHA256(k_do_cas(cellId), sha256Raw)                 // 32 bytes (NO iv! Indexed in _premier_blob_refs WHERE state='ACTIVE')

// On dedup miss (allocate fresh UUIDv7 blob_id, never reuse an R2 key):
blobKey      = "${jurisdictionLabel}/${cellIdHex}/${blob_id}"
K_blob       = HKDF-SHA256(
                 ikm  = k_dek(tenantId)[kid],
                 salt = cellIdBytes,
                 info = utf8("premier-cde:v1:r2-blob:") || utf8(jurisdictionLabel) || utf8(":") || utf8(blob_id),
                 L    = 32
               )
iv           = CSPRNG(12)                                               // fresh random 96-bit nonce
```

> **Why `blob_id` is decoupled from `content_hmac` (ADR-0007 v4):**
> Indexing `content_hmac` (without `iv`) inside SQLite's monotonic `PENDING → ACTIVE → DELETING` `_premier_blob_refs` table unlocks real intra-Cell deduplication (0 R2 PUTs on cache hit!), while allocating a brand-new immutable UUIDv7 `blob_id` on every miss guarantees (1) delayed `DELETING` GC sweeps can NEVER ABA-delete a live upload, (2) per-blob HKDF `K_blob` eliminates the $2^{32}$ random-nonce birthday bound across long-lived Cells, and (3) every R2 object is strictly write-once (`If-None-Match: "*"`).

### 4.2 Immutable AES-256-GCM AAD Binary Layout & Ciphertext Format (v4)

The **Additional Authenticated Data (`AAD`)** binds **ONLY immutable envelope identity** `(jurisdictionLabel, cellIdHex, blobKey, cdeFormatVersion = 0x01, kid)`: **NEVER mutable Cell `schemaVer`** (so Cell schema migrations NEVER brick decryption of pre-existing R2 spillover blobs!):

| Field | Size (bytes) | Encoding |
| :--- | :--- | :--- |
| `domain_sep` | `11` | ASCII `"PCDE-AAD-v1"` (`50 43 44 45 2d 41 41 44 2d 76 31`) |
| `cell_id_len` | `2` | `uint16_be(utf8(cellIdHex).byteLength)` |
| `cell_id` | `cell_id_len` | `utf8(cellIdHex)` |
| `blob_key_len` | `2` | `uint16_be(utf8(blobKey).byteLength)` |
| `blob_key` | `blob_key_len` | `utf8(blobKey)` |
| `cde_format_ver` | `2` | `uint16_be(0x0001)` (immutable Premier-CDE wire version, NEVER mutable Cell schema watermark!) |
| `kid` | `2` | `uint16_be(kid)` (key-rotation ID matching `k_dek(tenantId)[kid]`) |

- **Encryption:** `ciphertext = AES-256-GCM-Encrypt(key = K_blob, iv = iv, plaintext = compressedBytes, aad = AAD)`. Output length is `compressedBytes.byteLength + 16` (ciphertext concatenated with the 128-bit GCM authentication tag).
- **Storage:** Upload `ciphertext` to the resolved R2 bucket at `blobKey` with precondition `onlyIf: { etagDoesNotMatch: "*" }`.

### 4.3 Fail-Closed Jurisdictional Bucket Resolution

| Cell `jurisdiction` | Resolved `jurisdictionLabel` | Required Worker R2 Binding | Allowed `pointer.key` Prefix |
| :--- | :--- | :--- | :--- |
| `undefined` / `null` / `"global"` | `"global"` | `env.PREMIER_BLOBS` | `"global/${cellIdHex}/"` |
| `"eu"` | `"eu"` | `env.PREMIER_BLOBS_EU` | `"eu/${cellIdHex}/"` |
| `"fedramp"` | `"fedramp"` | `env.PREMIER_BLOBS_FEDRAMP` | `"fedramp/${cellIdHex}/"` |
| Any other value | **REJECT** | - | Throws `PREMIER_E_CDE_UNKNOWN_JURISDICTION` |

**Fail-Closed Invariants (MUST NOT fall back to `PREMIER_BLOBS` under any circumstance):**
1. If `jurisdiction` is not in `{ undefined, null, "global", "eu", "fedramp" }`, throw `PREMIER_E_CDE_UNKNOWN_JURISDICTION`.
2. If the required binding (`PREMIER_BLOBS_EU` for `"eu"`, `PREMIER_BLOBS_FEDRAMP` for `"fedramp"`, `PREMIER_BLOBS` for `"global"`) is absent from `env`, throw `PREMIER_E_CDE_MISSING_BUCKET_BINDING`.
3. **Read-Path Verification Sequence (strict order):**
   1. Decode outer envelope (`flags & 0x02 === 0x02`, `flags & 0x01 === 0x00`) and validate root `Tag 40966` schema (`v === 1`, `alg === "AES-256-GCM"`, `iv.length === 12`, `sha256.length === 32`, `rawBytes > 4096`).
   2. **Scope Check (BEFORE any R2 `GET`):** Assert `pointer.bucket === expectedBucketName` AND `pointer.key.startsWith("${expectedJurisdictionLabel}/${currentCellIdHex}/")`. On mismatch, throw `PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION`.
   3. Fetch `ciphertext` from the resolved R2 bucket at `pointer.key`. Assert `ciphertext.byteLength === pointer.compressedBytes + 16`.
   4. Derive `K_enc` for `(currentCellIdBytes, expectedJurisdictionLabel)`, build `AAD(currentCellIdHex, pointer.key, expectedSchemaVer)`, and decrypt with AES-256-GCM. On tag failure, throw `PREMIER_E_CDE_DECRYPT_FAILED`.
   5. Stream-inflate `deflate-raw` with hard output cap `min(pointer.rawBytes, callerMaxSpilloverBytes)`. Assert exact decompressed length `=== pointer.rawBytes`.
   6. Compute `SHA-256(rawCborBytes)` and assert constant-time equality with `pointer.sha256` (`PREMIER_E_CDE_SHA256_MISMATCH`).
   7. Decode `rawCborBytes` with `strictDecode`, verifying `hasCycles === Boolean(outerFlags & 0x04)`.

---

## 5. Normative Hex Test Vectors

`@premierdev/cde` MUST decode all 12 vectors below and re-encode each to the same bytes: all of them in `STORAGE_LOCAL`, and all but the storage-only ones (the cycle vector, `SecretRef`, `R2SpilloverPointer`) in the wire profiles too. `packages/cde/test/cde.test.ts` parses them out of this file. All hex bytes are shown in exact wire order including the 4-byte `"PC"` envelope header.

### TV-01: Primitives Tuple
- **Input:** `[null, undefined, true, false, 0, -1, 42, "ok"]`
- **Byte Length:** `16` bytes (`4` header + `12` CBOR)
- **Hex:**
  ```text
  50 43 01 00 88 f6 f7 f5 f4 00 20 18 2a 62 6f 6b
  ```
- **Breakdown:** `50 43 01 00` (hdr, flags=0x00) | `88` (arr[8]) | `f6` (`null`) | `f7` (`undefined`) | `f5` (`true`) | `f4` (`false`) | `00` (`0`) | `20` (`-1`) | `18 2a` (`42`) | `62 6f 6b` (`"ok"`).

### TV-02: Negative Zero Canonicalization (`-0.0` → `+0.0`)
- **Input:** `-0.0` (IEEE-754 `0x8000000000000000`)
- **Byte Length:** `5` bytes (`4` header + `1` CBOR)
- **Hex:**
  ```text
  50 43 01 00 00
  ```
- **Breakdown:** `50 43 01 00` (hdr) | `00` (MT 0 uint `0`; decoded value is `+0`, `Object.is(decoded, +0) === true`).

### TV-03: Canonical `NaN`, Infinities, and Preferred IEEE-754 Floats
- **Input:** `[NaN, Infinity, -Infinity, 0.5, 0.1]`
- **Byte Length:** `26` bytes (`4` header + `22` CBOR)
- **Hex:**
  ```text
  50 43 01 00 85 f9 7e 00 f9 7c 00 f9 fc 00 f9 38
  00 fb 3f b9 99 99 99 99 99 9a
  ```
- **Breakdown:** `85` (arr[5]) | `f9 7e 00` (`NaN` f16) | `f9 7c 00` (`+Inf` f16) | `f9 fc 00` (`-Inf` f16) | `f9 38 00` (`0.5` f16) | `fb 3f b9 99 99 99 99 99 9a` (`0.1` f64).

### TV-04: `BigInt` (`Tag 2` / `Tag 3`) Zero, `-1n`, and 65-bit Magnitudes
- **Input:** `[0n, -1n, 18446744073709551616n, -18446744073709551617n]`
- **Byte Length:** `31` bytes (`4` header + `27` CBOR)
- **Hex:**
  ```text
  50 43 01 00 84 c2 40 c3 40 c2 49 01 00 00 00 00
  00 00 00 00 c3 49 01 00 00 00 00 00 00 00 00
  ```
- **Breakdown:** `84` (arr[4]) | `c2 40` (`0n`, Tag 2 + empty bstr) | `c3 40` (`-1n`, Tag 3 + empty bstr) | `c2 49 01 00..00` (`2^64`) | `c3 49 01 00..00` (`-1 - 2^64`).

### TV-05: `Map` (`Tag 40961`) RFC 8949 §4.2.1 Length-First Key Sorting
- **Input:** `new Map([["aa", 1], ["b", 2], [100, 3], [10, 4], [-1, 5], [true, 6]])`
- **Sorted Key Order:** `10` (`0a`, 1B) < `-1` (`20`, 1B) < `true` (`f5`, 1B) < `100` (`18 64`, 2B) < `"b"` (`61 62`, 2B) < `"aa"` (`62 61 61`, 3B).
- **Byte Length:** `24` bytes (`4` header + `20` CBOR)
- **Hex:**
  ```text
  50 43 01 00 d9 a0 01 a6 0a 04 20 05 f5 06 18 64
  03 61 62 02 62 61 61 01
  ```
- **Breakdown:** `d9 a0 01` (Tag 40961) | `a6` (map[6]) | `0a 04` | `20 05` | `f5 06` | `18 64 03` | `61 62 02` | `62 61 61 01`.

### TV-06: Self-Referential Object Cycle (`Tag 28` / `Tag 29` + `FLAG_HAS_CYCLES`)
- **Input:** `const node: any = { id: 1 }; node.self = node;`
- **Byte Length:** `19` bytes (`4` header + `15` CBOR)
- **Hex:**
  ```text
  50 43 01 04 d8 1c a2 62 69 64 01 64 73 65 6c 66
  d8 1d 00
  ```
- **Breakdown:** `50 43 01 04` (hdr, flags=`0x04` `HAS_CYCLES`) | `d8 1c` (Tag 28, ID `0`) | `a2` (map[2]) | `62 69 64` (`"id"`) `01` (`1`) | `64 73 65 6c 66` (`"self"`) `d8 1d 00` (Tag 29 → ref `0`).

### TV-07: `Date` (`Tag 1`, Exact Integer Epoch Milliseconds)
- **Input:** `new Date("2026-01-01T00:00:00.123Z")` (`getTime() === 1767225600123 === 0x0000019b76daa87b`)
- **Byte Length:** `14` bytes (`4` header + `10` CBOR)
- **Hex:**
  ```text
  50 43 01 00 c1 1b 00 00 01 9b 76 da a8 7b
  ```
- **Breakdown:** `c1` (Tag 1) | `1b 00 00 01 9b 76 da a8 7b` (MT 0 uint64 `1767225600123`).

### TV-08: `RegExp` (`Tag 35` `[source, flags]`)
- **Input:** `/^cell-[a-f0-9]+$/gi`
- **Byte Length:** `27` bytes (`4` header + `23` CBOR)
- **Hex:**
  ```text
  50 43 01 00 d8 23 82 70 5e 63 65 6c 6c 2d 5b 61
  2d 66 30 2d 39 5d 2b 24 62 67 69
  ```
- **Breakdown:** `d8 23` (Tag 35) | `82` (arr[2]) | `70 5e 63 65 6c 6c 2d 5b 61 2d 66 30 2d 39 5d 2b 24` (`"^cell-[a-f0-9]+$"`, 16B) | `62 67 69` (`"gi"`, 2B).

### TV-09: `RegisteredError` (`Tag 40962`) with Coerced `Response` `cause`
- **Input:**
  ```ts
  RegisteredError({
    tag: "UpstreamError",
    message: "bad gateway",
    payload: { retry: true },
    stack: undefined,
    cause: new Response(null, { status: 502, statusText: "Bad Gateway" }), // coerced per §3
  })
  ```
- **Byte Length:** `129` bytes (`4` header + `125` CBOR)
- **Hex:**
  ```text
  50 43 01 00 d9 a0 02 a4 63 74 61 67 6d 55 70 73
  74 72 65 61 6d 45 72 72 6f 72 65 63 61 75 73 65
  a5 62 6f 6b f4 63 75 72 6c 60 66 73 74 61 74 75
  73 19 01 f6 68 24 63 6f 65 72 63 65 64 68 52 65
  73 70 6f 6e 73 65 6a 73 74 61 74 75 73 54 65 78
  74 6b 42 61 64 20 47 61 74 65 77 61 79 67 6d 65
  73 73 61 67 65 6b 62 61 64 20 67 61 74 65 77 61
  79 67 70 61 79 6c 6f 61 64 a1 65 72 65 74 72 79
  f5
  ```
- **Breakdown:** `d9 a0 02` (Tag 40962) | `a4` (map[4]: `tag`, `cause`, `message`, `payload`) | `cause` = `a5` (`ok`: `false`, `url`: `""`, `status`: `502` [`19 01 f6`], `$coerced`: `"Response"`, `statusText`: `"Bad Gateway"`) | `message`: `"bad gateway"` | `payload`: `{"retry": true}`.

### TV-10: `SecretRef` (`Tag 40965`) - Key Name Only
- **Input:** `SecretRef({ keyName: "STRIPE_API_KEY" })`
- **Byte Length:** `31` bytes (`4` header + `27` CBOR)
- **Hex:**
  ```text
  50 43 01 00 d9 a0 05 a1 67 6b 65 79 4e 61 6d 65
  6e 53 54 52 49 50 45 5f 41 50 49 5f 4b 45 59
  ```
- **Breakdown:** `d9 a0 05` (Tag 40965) | `a1` (map[1]) | `67 6b 65 79 4e 61 6d 65` (`"keyName"`) | `6e 53 54 52 49 50 45 5f 41 50 49 5f 4b 45 59` (`"STRIPE_API_KEY"`).

### TV-11: `SealedRef` (`Tag 40964`)
- **Input:**
  ```ts
  SealedRef({
    v: 1,
    iv: hex("0102030405060708090a0b0c"),
    alg: "AES-256-GCM",
    keyId: "kek-v1",
    ciphertext: hex("aabbccdd112233445566778899aabbccddeeff00"),
  })
  ```
- **Byte Length:** `88` bytes (`4` header + `84` CBOR)
- **Hex:**
  ```text
  50 43 01 00 d9 a0 04 a5 61 76 01 62 69 76 4c 01
  02 03 04 05 06 07 08 09 0a 0b 0c 63 61 6c 67 6b
  41 45 53 2d 32 35 36 2d 47 43 4d 65 6b 65 79 49
  64 66 6b 65 6b 2d 76 31 6a 63 69 70 68 65 72 74
  65 78 74 54 aa bb cc dd 11 22 33 44 55 66 77 88
  99 aa bb cc dd ee ff 00
  ```
- **Breakdown:** `d9 a0 04` (Tag 40964) | `a5` (map[5]: `v`, `iv`, `alg`, `keyId`, `ciphertext`).

### TV-12: `R2SpilloverPointer` (`Tag 40966` + `FLAG_R2_SPILLOVER`)
- **Input:**
  ```ts
  R2SpilloverPointer({
    v: 1,
    iv: hex("a1a2a3a4a5a6a7a8a9aaabac"),
    alg: "AES-256-GCM",
    key: "eu/00112233445566778899aabbccddeeff/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    bucket: "PREMIER_BLOBS_EU",
    sha256: hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
    rawBytes: 5_242_880,       // 5 MiB (0x00500000)
    compressedBytes: 655_360,  // 640 KiB (0x000a0000)
  })
  ```
- **Byte Length:** `249` bytes (`4` header + `245` CBOR)
- **Hex:**
  ```text
  50 43 01 02 d9 a0 06 a8 61 76 01 62 69 76 4c a1
  a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac 63 61 6c 67 6b
  41 45 53 2d 32 35 36 2d 47 43 4d 63 6b 65 79 78
  64 65 75 2f 30 30 31 31 32 32 33 33 34 34 35 35
  36 36 37 37 38 38 39 39 61 61 62 62 63 63 64 64
  65 65 66 66 2f 30 31 32 33 34 35 36 37 38 39 61
  62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61
  62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61
  62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61
  62 63 64 65 66 66 62 75 63 6b 65 74 70 50 52 45
  4d 49 45 52 5f 42 4c 4f 42 53 5f 45 55 66 73 68
  61 32 35 36 58 20 00 01 02 03 04 05 06 07 08 09
  0a 0b 0c 0d 0e 0f 10 11 12 13 14 15 16 17 18 19
  1a 1b 1c 1d 1e 1f 68 72 61 77 42 79 74 65 73 1a
  00 50 00 00 6f 63 6f 6d 70 72 65 73 73 65 64 42
  79 74 65 73 1a 00 0a 00 00
  ```
- **Breakdown:** `50 43 01 02` (hdr, flags=`0x02` `R2_SPILLOVER`) | `d9 a0 06` (Tag 40966) | `a8` (map[8]: `v`, `iv`, `alg`, `key` [100B, `78 64`], `bucket` [16B, `70`], `sha256` [32B, `58 20`], `rawBytes` [`1a 00 50 00 00`], `compressedBytes` [`1a 00 0a 00 00`]).

---

## 6. Adversarial Fuzz & Security Test Corpus (10 Mandatory Reject Vectors)

CI MUST execute the reject vectors below and assert the exact error code and zero side effects (no prototype mutation, no OOM, no R2 fetch on scope violation). AV-01 to AV-08 run against `@premierdev/cde` in `packages/cde/test/hardening.test.ts`, together with the further reject cases of §2 (non-string keys, non-canonical floats, unsafe integers, bad tag payloads, unknown tags, inconsistent flags). AV-09 and AV-10 belong to the spillover design of §4 and have no shipped code to run against.

| ID | Attack Vector | Wire Input / Deterministic Construction | Expected Error Code |
| :--- | :--- | :--- | :--- |
| **AV-01** | **Zip Bomb (`> 4 MiB` Inflated)** | Envelope `50 43 01 01` + `deflateRaw(concat([0x5a, 0x00, 0x40, 0x00, 0x00], new Uint8Array(4_194_304)))` (~4.1 KiB compressed, `4_194_309` bytes raw). The caller's inflater MUST abort mid-stream once decompressed output exceeds `4_194_304` bytes without allocating `> 4 MiB` (§1.4). | `PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED` |
| **AV-02** | **Nesting Depth 65 (`> maxDepth: 64`)** | `50 43 01 00` + `81` repeated `65` times + `00` (`70` bytes total). Control check: `81` × `64` + `00` (`69` bytes) MUST succeed. | `PREMIER_E_CDE_MAX_DEPTH_EXCEEDED` |
| **AV-03** | **`Tag 29` Forward / Out-of-Bounds Ref** | **AV-03a (empty table):** `50 43 01 04 d8 1d 00` (`7`B).<br>**AV-03b (forward ref `[Tag29(0), Tag28({})]`):** `50 43 01 04 82 d8 1d 00 d8 1c a0` (`11`B). | `PREMIER_E_CDE_INVALID_SHARED_REF` |
| **AV-04** | **Prototype-Pollution Key Injection** | **AV-04a (`__proto__`):** `50 43 01 00 a1 69 5f 5f 70 72 6f 74 6f 5f 5f a1 67 69 73 41 64 6d 69 6e f5` (`25`B).<br>**AV-04b (`constructor`):** `50 43 01 00 a1 6b 63 6f 6e 73 74 72 75 63 74 6f 72 01` (`18`B).<br>**AV-04c (`prototype`):** `50 43 01 00 a1 69 70 72 6f 74 6f 74 79 70 65 01` (`16`B).<br>Assert `({}).isAdmin === undefined`. | `PREMIER_E_CDE_FORBIDDEN_KEY` |
| **AV-05** | **Non-Minimal Integer Encoding** | `50 43 01 00 18 05` (`6`B; integer `5` encoded with 1-byte argument instead of `0x05`). | `PREMIER_E_CDE_NON_CANONICAL_INT` |
| **AV-06** | **Duplicate Map Keys (and Non-Canonical Order)** | **AV-06a (duplicate `{"a":1,"a":2}`):** `50 43 01 00 a2 61 61 01 61 61 02` (`11`B).<br>**AV-06b (unsorted `{"bb":1,"a":2}`):** `50 43 01 00 a2 62 62 62 01 61 61 02` (`12`B) → `PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER` in the wire profiles (accepted in `STORAGE_LOCAL`, which keeps insertion order). | `PREMIER_E_CDE_DUPLICATE_KEY` |
| **AV-07** | **Indefinite-Length Array (`0x9f ... 0xff`)** | `50 43 01 00 9f 01 02 ff` (`8`B; indefinite-length `[1, 2]`). | `PREMIER_E_CDE_INDEFINITE_LENGTH` |
| **AV-08** | **Truncated CBOR Stream** | `50 43 01 00 65 68 65 6c` (`8`B; declares 5-byte `tstr`, provides only 3 bytes `"hel"`). | `PREMIER_E_CDE_UNEXPECTED_EOF` |
| **AV-09** | **Tampered AES-256-GCM AAD** | Encrypt valid `compressedBytes` with `K_blob` (`32`B), `iv` (`a1..ac`), and immutable `AAD_valid` (`jurisdiction`, `cellIdHex`, `blobKey`, `cdeFormatVersion=0x01`, `kid = 1`: trailing `00 00 00 01`). Attempt decrypt with `AAD_tampered` (`kid = 2`: trailing `00 00 00 02`, or 1-bit flip in `blobKey`). | `PREMIER_E_CDE_DECRYPT_FAILED` |
| **AV-10** | **Cross-Cell Spillover Pointer Replay** | **AV-10a (Cell mismatch):** Cell B (`cellIdHex = "ffeeddccbbaa99887766554433221100"`, `jurisdiction = "eu"`) decodes **TV-12** (whose pointer belongs to Cell A `0011..ff`).<br>**AV-10b (Jurisdiction mismatch):** Cell A (`jurisdiction = "fedramp"`) decodes **TV-12** (`bucket = "PREMIER_BLOBS_EU"`, prefix `"eu/"`).<br>Assert **0 R2 `GET` calls** issued before rejection. | `PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION` |

### 6.1 Property Tests

`packages/cde/test/hardening.test.ts` runs two seeded property tests on every CI run:

1. **Encoder/decoder agreement:** for random `Storable` graphs (cycles and shared values, `Map`s with mixed keys, `BigInt`, tagged values, values at the depth and node limits) in every profile, whatever `encode` accepts `decode` accepts, and the decoded value re-encodes to the same bytes.
2. **Hostile bytes:** mutated and random byte strings fed to `decode` raise nothing but `CdeError`, and every buffer a wire profile accepts re-encodes identically.
