// SPDX-License-Identifier: MIT OR Apache-2.0
use premier_cde::{
    Profile::{StorageLocal, WireExternal, WireSandbox},
    Value::{self, *},
    decode, decode_framed, encode, encode_framed,
};

fn hex(input: &str) -> Vec<u8> {
    let bytes: Vec<u8> = input.bytes().filter(u8::is_ascii_hexdigit).collect();
    assert_eq!(bytes.len() % 2, 0);
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

#[test]
fn spec_vectors() {
    let spec = include_str!("../../../docs/specs/PREMIER_CDE_WIRE_SPEC.md").replace("\r\n", "\n");
    let mut count = 0;
    for tv in spec.split("### TV-").skip(1) {
        let body = tv
            .split_once("```text\n")
            .unwrap()
            .1
            .split_once("```")
            .unwrap()
            .0;
        let bytes = hex(body);
        let decoded = decode_framed(&bytes, StorageLocal).unwrap();
        assert_eq!(
            encode(&decoded, StorageLocal).unwrap(),
            bytes,
            "TV-{}",
            &tv[..2]
        );
        if !matches!(&tv[..2], "06" | "10" | "12") {
            assert_eq!(
                encode(&decode(&bytes, WireExternal).unwrap(), WireExternal).unwrap(),
                bytes
            );
        }
        count += 1;
    }
    assert_eq!(count, 12);
}

#[test]
fn forms_are_deterministic_and_storage_preserves_insertion_order() {
    let a = Object(vec![("bb".into(), Number(-1.0)), ("a".into(), Number(1.5))]);
    assert_eq!(
        encode(&a, WireSandbox).unwrap(),
        hex("50 43 01 00 a2 61 61 f9 3e 00 62 62 62 20")
    );
    assert_eq!(
        encode(&a, StorageLocal).unwrap(),
        hex("50 43 01 00 a2 62 62 62 20 61 61 f9 3e 00")
    );
    let set = Set(vec![Text("bb".into()), Text("x".into()), Number(1.0)]);
    assert_eq!(
        encode(&set, WireExternal).unwrap(),
        hex("50 43 01 00 d9 a0 00 83 01 61 78 62 62 62")
    );
    let dup = Set(vec![Array(vec![]), Array(vec![])]);
    assert_eq!(
        encode(&dup, WireExternal).unwrap_err().code,
        "PREMIER_E_CDE_DUPLICATE_KEY"
    );
    assert_eq!(
        decode(&encode(&dup, StorageLocal).unwrap(), StorageLocal).unwrap(),
        dup
    );
    let share = Value::tag(28, Array(vec![Value::tag(29, Number(0.0))]));
    assert_eq!(
        encode(&share, StorageLocal).unwrap(),
        hex("50 43 01 04 d8 1c 81 d8 1d 00")
    );
    assert!(encode(&share, WireSandbox).is_err());
}

#[test]
fn reject_noncanonical_or_unsafe_inputs() {
    for (raw, code) in [
        ("00 18 05", "NON_CANONICAL_INT"),
        ("00 1b 00 20 00 00 00 00 00 00", "UNSAFE_INTEGER"),
        ("00 f9 80 00", "NON_CANONICAL_FLOAT"),
        ("00 fa 3f c0 00 00", "NON_CANONICAL_FLOAT"),
        ("00 f9 7e 01", "NON_CANONICAL_FLOAT"),
        ("00 62 c0 80", "INVALID_UTF8"),
        ("00 a1 69 5f 5f 70 72 6f 74 6f 5f 5f 01", "FORBIDDEN_KEY"),
        ("00 a2 61 61 01 61 61 02", "DUPLICATE_KEY"),
        ("00 a1 01 00", "NON_STRING_OBJECT_KEY"),
        ("00 9f 01 ff", "INDEFINITE_LENGTH"),
        ("00 65 68 65 6c", "UNEXPECTED_EOF"),
        ("00 9b ff ff ff ff ff ff ff ff", "UNEXPECTED_EOF"),
        ("00 c2 41 00", "BAD_TAG_PAYLOAD"),
        ("00 d9 a0 05 a0", "BAD_TAG_PAYLOAD"),
        ("00 81 d9 a0 06 a0", "FORBIDDEN_NESTED_SPILLOVER"),
        ("00 d8 1c 01", "INVALID_SHARED_REF"),
        ("04 82 d8 1d 00 d8 1c a0", "INVALID_SHARED_REF"),
        ("04 00", "FLAG_MISMATCH"),
        ("02 00", "FLAG_MISMATCH"),
        ("03 00", "BAD_FLAGS"),
        ("10 00", "BAD_FLAGS"),
        ("00 f6 00", "TRAILING_BYTES"),
    ] {
        let bytes = hex(&format!("504301{raw}"));
        assert_eq!(
            decode(&bytes, StorageLocal).unwrap_err().code,
            format!("PREMIER_E_CDE_{code}"),
            "{raw}"
        );
    }
    for p in [WireExternal, WireSandbox] {
        for tag in [40963, 40965, 40966, 40967] {
            assert_eq!(
                encode(&Value::tag(tag, Text("k".into())), p)
                    .unwrap_err()
                    .code,
                "PREMIER_E_CDE_FORBIDDEN_TAG"
            );
        }
        assert_eq!(
            decode(&hex("50430100 a2 6162 01 6161 02"), p)
                .unwrap_err()
                .code,
            "PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER"
        );
    }
}

#[test]
fn limits_are_inclusive() {
    for (profile, depth, cap) in [
        (WireExternal, 32, 262144),
        (WireSandbox, 64, 4194304),
        (StorageLocal, 64, 1500000),
    ] {
        let bytes = Bytes(vec![0; cap - 9]);
        assert_eq!(encode(&bytes, profile).unwrap().len(), cap);
        assert!(encode(&Bytes(vec![0; cap - 8]), profile).is_err());
        let mut v = Null;
        for _ in 0..depth {
            v = Array(vec![v]);
        }
        assert_eq!(decode(&encode(&v, profile).unwrap(), profile).unwrap(), v);
        assert_eq!(
            encode(&Array(vec![v]), profile).unwrap_err().code,
            "PREMIER_E_CDE_MAX_DEPTH_EXCEEDED"
        );
        let big = Value::tag(3, Bytes(vec![0xff; 4096]));
        assert_eq!(
            decode(&encode(&big, profile).unwrap(), profile).unwrap(),
            big
        );
        assert!(encode(&Value::tag(2, Bytes(vec![1; 4097])), profile).is_err());
    }
    let many = Array(vec![Undefined; 99_999]);
    assert_eq!(
        decode(&encode(&many, WireExternal).unwrap(), WireExternal).unwrap(),
        many
    );
    assert_eq!(
        encode(&Array(vec![Null; 100_000]), WireExternal)
            .unwrap_err()
            .code,
        "PREMIER_E_CDE_MAX_NODES_EXCEEDED"
    );
}

#[test]
fn bounded_framing() {
    let value = Text("xyz".repeat(20_000));
    let frame = encode_framed(&value, StorageLocal).unwrap();
    assert_eq!(frame[3], 1);
    assert_eq!(decode_framed(&frame, StorageLocal).unwrap(), value);
    assert_eq!(
        decode_framed(&frame, WireExternal).unwrap_err().code,
        "PREMIER_E_CDE_DEFLATE_FORBIDDEN"
    );
    assert_eq!(encode_framed(&value, WireExternal).unwrap()[3], 0);
    assert!(decode_framed(&frame[..frame.len() - 1], StorageLocal).is_err());

    assert!(decode_framed(&[0x50, 0x43, 1, 1, 0x07], StorageLocal).is_err());
}

#[test]
fn larger_checkpoint_caps_never_relax_the_wire() {
    let storage = StorageLocal.with_limits(2_000_000, 2_000_000).unwrap();
    let big = Text("x".repeat(1_600_000));
    let encoded = encode(&big, storage).unwrap();
    assert_eq!(decode(&encoded, storage).unwrap(), big);
    assert!(decode(&encoded, StorageLocal).is_err());
    let compressed = encode_framed(&big, storage).unwrap();
    assert_eq!(decode_framed(&compressed, storage).unwrap(), big);
    let low = StorageLocal.with_limits(2_000_000, 1_000_000).unwrap();
    assert_eq!(
        decode_framed(&compressed, low).unwrap_err().code,
        "PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED"
    );
    assert_eq!(
        WireExternal.with_limits(2_000_000, 2_000_000).unwrap(),
        WireExternal
    );
    assert_eq!(
        StorageLocal.with_limits(3, 4).unwrap_err().code,
        "PREMIER_E_CDE_BAD_MAX_BYTES"
    );
}

#[test]
fn seeded_malformed_frames_are_total_and_accepted_wire_bytes_are_stable() {
    let mut state = 42_u32;
    let mut rng = || {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        (state >> 24) as u8
    };
    for i in 0..4_000 {
        let mut frame = vec![0x50, 0x43, 1, (i % 4 == 0) as u8];
        let n = rng() as usize;
        frame.extend((0..n).map(|_| rng()));
        if let Ok(value) = decode_framed(&frame, WireSandbox)
            && frame[3] == 0
        {
            assert_eq!(encode(&value, WireSandbox).unwrap(), frame);
        }
    }
}
