# premier_cde

This dependency-free Rust crate reads and writes Premier-CDE v1 frames. It follows the [TypeScript codec](../../packages/cde/src/index.ts) and the [wire specification](../../docs/specs/PREMIER_CDE_WIRE_SPEC.md).

```rust
use premier_cde::{Profile, Value, encode, decode};

let record = Value::Object(vec![
    ("id".into(), Value::Number(42.0)),
    ("name".into(), Value::Text("Demo".into())),
]);
let bytes = encode(&record, Profile::WireExternal)?;
assert_eq!(decode(&bytes, Profile::WireExternal)?, record);
# Ok::<(), premier_cde::CdeError>(())
```

| TypeScript profile | Rust profile | Frame limit in bytes | Depth | Map and set order | Raw DEFLATE |
| --- | --- | ---: | ---: | --- | --- |
| `WIRE_EXTERNAL` | `WireExternal` | 262,144 | 32 | Encoded key length, then bytes | Forbidden |
| `WIRE_SANDBOX` | `WireSandbox` | 4,194,304 | 64 | Encoded key length, then bytes | Allowed |
| `STORAGE_LOCAL` | `StorageLocal` | 1,500,000 | 64 | Insertion order | Allowed |

All profiles limit an item to 100,000 nodes and a bignum to 4,096 magnitude bytes. Only trusted storage permits internal tags and graph references. For storage, `Profile::StorageLocal.with_limits(frame_bytes, inflated_bytes)` overrides the byte limits for larger checkpoints. Wire profiles retain their fixed limits.

## Values and references

Use `Object` for text-keyed records and `Map` for arbitrary keys. `Set` and `Map` carry their own tags. `Value::tag(number, payload)` preserves the exact payload of other registry tags. In tags 2 and 3 the payload is a minimal unsigned big-endian byte string. Tag 3 represents minus one minus the unsigned value.

Express sharing explicitly. Wrap the first occurrence of a shared container in tag 28. Number those containers from zero as they first appear. A tag 29 containing `Value::Number(index)` refers to one of those slots. A self-reference may point to the container currently being decoded. Rust keeps these references in the value tree without allocating a cyclic object graph. Repeated Rust values without these tags are independent.

The codec checks registry payload shapes and preserves signed references, URLs and regular expressions as data. It does not execute JavaScript, fully implement ECMAScript regular-expression validation, canonicalize every WHATWG URL, verify capability signatures or fetch spillover blobs. Validate application semantics at the consuming boundary.

## Framing and tests

`encode` and `decode` handle uncompressed frames. `encode_framed` tries fixed-Huffman DEFLATE above 4,096 payload bytes and keeps the compressed form only below 90 percent of the original size. `decode_framed` accepts stored, fixed and dynamic DEFLATE blocks and caps output at 4 MiB by default. Compression implementations can produce different streams for the same canonical bytes.

Run `cargo test --locked -p premier_cde` for the 12 specification vectors, rejection cases, half-precision numbers and boundary tests. Run `node --test tests/e2e/runtime/cde-rust.test.ts` from the workspace root for cross-language comparisons against TypeScript and bidirectional compressed interoperability.
