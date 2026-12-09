// SPDX-License-Identifier: MIT OR Apache-2.0
use premier_cde::{
    CdeError, CdeValue, DecodeProfile, EncodeOptions, FLAG_CYCLES, FLAG_DEFLATE, FLAG_SPILLOVER,
    SafeCoercedCause, SpilloverScope, TAG_R2_SPILLOVER_POINTER, decode, encode,
};
use proptest::prelude::*;
use std::path::PathBuf;

fn load_spec_tv_vectors() -> Vec<(String, usize, Vec<u8>)> {
    let spec_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("docs")
        .join("specs")
        .join("PREMIER_CDE_WIRE_SPEC.md");
    let text = std::fs::read_to_string(&spec_path).expect("read PREMIER_CDE_WIRE_SPEC.md");
    let mut vectors = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        if let Some(rest) = lines[i].strip_prefix("### TV-") {
            let id_num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            let id = format!("TV-{id_num}");
            let mut expected_len = None;
            let mut hex_acc = String::new();
            let mut in_text_block = false;
            i += 1;
            while i < lines.len() && !lines[i].starts_with("### ") {
                let line = lines[i].trim();
                if let Some(pos) = line.find("**Byte Length:** `") {
                    let after = &line[pos + "**Byte Length:** `".len()..];
                    if let Some(num_part) = after.split('`').next() {
                        expected_len = num_part.parse::<usize>().ok();
                    }
                } else if line == "```text" {
                    in_text_block = true;
                } else if in_text_block && line == "```" {
                    break;
                } else if in_text_block {
                    for ch in line.chars() {
                        if ch.is_ascii_hexdigit() {
                            hex_acc.push(ch);
                        }
                    }
                }
                i += 1;
            }
            let bytes = hex::decode(&hex_acc).unwrap_or_else(|e| panic!("{id} bad hex: {e}"));
            let exp = expected_len.unwrap_or_else(|| panic!("{id} missing Byte Length"));
            assert_eq!(bytes.len(), exp, "{id} length mismatch");
            vectors.push((id, exp, bytes));
        } else {
            i += 1;
        }
    }
    vectors
}

#[test]
fn golden_tv01_to_tv12_bijective_roundtrip() {
    let vectors = load_spec_tv_vectors();
    assert_eq!(vectors.len(), 12, "Expected all 12 normative TV vectors");

    for (id, expected_len, raw) in &vectors {
        let (flags, val) = decode(raw, DecodeProfile::StorageLocal, None)
            .unwrap_or_else(|e| panic!("{id} decode failed: {e}"));

        // Re-encode uncompressed vectors byte-for-byte identically!
        if (flags & FLAG_DEFLATE) == 0 {
            let reencoded = encode(
                &val,
                EncodeOptions {
                    deflate: false,
                    spillover_flag: (flags & FLAG_SPILLOVER) != 0,
                    cycles_flag: (flags & FLAG_CYCLES) != 0,
                },
            )
            .unwrap_or_else(|e| panic!("{id} encode failed: {e}"));
            assert_eq!(
                reencoded, *raw,
                "{id} byte-for-byte roundtrip mismatch (expected {expected_len}B)"
            );
        } else {
            // Compressed vector (TV-12): re-encode and confirm semantic equality on re-decode
            let reencoded = encode(
                &val,
                EncodeOptions {
                    deflate: true,
                    spillover_flag: (flags & FLAG_SPILLOVER) != 0,
                    cycles_flag: (flags & FLAG_CYCLES) != 0,
                },
            )
            .unwrap();
            let (_, val2) = decode(&reencoded, DecodeProfile::StorageLocal, None).unwrap();
            assert_eq!(val, val2, "{id} deflate semantic roundtrip mismatch");
        }
    }
}

#[test]
fn adversarial_reject_vectors() {
    // AV-01: Decompression bomb (> 262 KiB / > 4 MiB)
    let bomb = CdeValue::Bytes(vec![0x41; 5_000_000]);
    let compressed = encode(
        &bomb,
        EncodeOptions {
            deflate: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(matches!(
        decode(&compressed, DecodeProfile::StorageLocal, None),
        Err(CdeError::DecompressLimitExceeded(4_194_304))
    ));
    assert!(matches!(
        decode(&compressed, DecodeProfile::WireExternal, None),
        Err(CdeError::DeflateForbidden)
    ));

    // AV-02: Prototype pollution keys rejected
    let bad_proto = hex::decode("50430100a1695f5f70726f746f5f5f01").unwrap();
    assert!(matches!(
        decode(&bad_proto, DecodeProfile::StorageLocal, None),
        Err(CdeError::ForbiddenKey(k)) if k == "__proto__"
    ));

    // AV-03: Internal tags forbidden on WIRE_EXTERNAL / WIRE_SANDBOX
    let secret_ref = encode(
        &CdeValue::Tag(40965, Box::new(CdeValue::Text("STRIPE_KEY".into()))),
        EncodeOptions::default(),
    )
    .unwrap();
    assert!(matches!(
        decode(&secret_ref, DecodeProfile::WireExternal, None),
        Err(CdeError::ForbiddenTag(40965))
    ));
    assert!(matches!(
        decode(&secret_ref, DecodeProfile::WireSandbox, None),
        Err(CdeError::ForbiddenTag(40965))
    ));
    assert!(decode(&secret_ref, DecodeProfile::StorageLocal, None).is_ok());

    // AV-04: Cycles (Tag 28/29) forbidden on WIRE_EXTERNAL
    let cyclic = hex::decode("50430104d81c81d81d00").unwrap();
    assert!(matches!(
        decode(&cyclic, DecodeProfile::WireExternal, None),
        Err(CdeError::CyclesForbidden)
    ));

    // AV-05: Non-canonical integer (u8 holding value 5 < 24)
    let non_canon = hex::decode("504301001805").unwrap();
    assert!(matches!(
        decode(&non_canon, DecodeProfile::StorageLocal, None),
        Err(CdeError::NonCanonicalInt(_))
    ));

    // AV-06: Unsorted map keys ("b" before "a")
    let unsorted = hex::decode("50430100a2616201616102").unwrap();
    assert!(matches!(
        decode(&unsorted, DecodeProfile::StorageLocal, None),
        Err(CdeError::NonCanonicalMapOrder)
    ));

    // AV-07: Indefinite-length array (0x9f .. 0xff)
    let indef = hex::decode("504301009f01ff").unwrap();
    assert!(matches!(
        decode(&indef, DecodeProfile::StorageLocal, None),
        Err(CdeError::IndefiniteLength)
    ));

    // AV-08: Truncated stream
    let trunc = hex::decode("50430100646162").unwrap();
    assert!(matches!(
        decode(&trunc, DecodeProfile::StorageLocal, None),
        Err(CdeError::UnexpectedEof(_))
    ));

    // AV-10: Cross-cell / cross-jurisdiction spillover replay rejected
    let spill = encode(
        &CdeValue::Tag(
            TAG_R2_SPILLOVER_POINTER,
            Box::new(CdeValue::Map(vec![
                (
                    CdeValue::Text("bucket".into()),
                    CdeValue::Text("PREMIER_BLOBS_EU".into()),
                ),
                (
                    CdeValue::Text("key".into()),
                    CdeValue::Text("eu/cell_a/blob_1".into()),
                ),
            ])),
        ),
        EncodeOptions {
            spillover_flag: true,
            ..Default::default()
        },
    )
    .unwrap();
    let ok_scope = SpilloverScope {
        jurisdiction: "eu".into(),
        cell_id_hex: "cell_a".into(),
    };
    let wrong_cell = SpilloverScope {
        jurisdiction: "eu".into(),
        cell_id_hex: "cell_b".into(),
    };
    let wrong_jur = SpilloverScope {
        jurisdiction: "global".into(),
        cell_id_hex: "cell_a".into(),
    };
    assert!(decode(&spill, DecodeProfile::StorageLocal, Some(&ok_scope)).is_ok());
    assert!(matches!(
        decode(&spill, DecodeProfile::StorageLocal, Some(&wrong_cell)),
        Err(CdeError::SpilloverScopeViolation(_))
    ));
    assert!(matches!(
        decode(&spill, DecodeProfile::StorageLocal, Some(&wrong_jur)),
        Err(CdeError::SpilloverScopeViolation(_))
    ));
}

#[test]
fn error_cause_safe_coercion_caps_at_depth_5() {
    let mut current = SafeCoercedCause {
        name: "Error".into(),
        message: "root".into(),
        code: Some("E_DEEP".into()),
        status: Some(502),
        cause: None,
    };
    for i in 1..8 {
        current = SafeCoercedCause {
            name: "Error".into(),
            message: format!("lvl-{i}"),
            code: None,
            status: None,
            cause: Some(Box::new(current)),
        };
    }
    let bytes = encode(&current.to_cde(), EncodeOptions::default()).unwrap();
    let (_, decoded) = decode(&bytes, DecodeProfile::WireExternal, None).unwrap();
    // Walk cause chain: must stop strictly at depth 5 (4 nested `cause` links)
    let mut depth = 1;
    let mut node = &decoded;
    while let CdeValue::Map(entries) = node {
        if let Some((_, next)) = entries
            .iter()
            .find(|(k, _)| matches!(k, CdeValue::Text(s) if s == "cause"))
        {
            depth += 1;
            node = next;
        } else {
            break;
        }
    }
    assert_eq!(depth, SafeCoercedCause::MAX_DEPTH);
}

proptest! {
    #[test]
    fn canonical_map_order_is_permutation_invariant(
        pairs in prop::collection::btree_map("[a-z0-9_]{1,12}", any::<i32>(), 1..12)
    ) {
        let forward: Vec<(CdeValue, CdeValue)> = pairs
            .iter()
            .filter(|(k, _)| !matches!(k.as_str(), "__proto__" | "constructor" | "prototype"))
            .map(|(k, v)| (CdeValue::Text(k.clone()), CdeValue::Float(*v as f64)))
            .collect();
        let mut reversed = forward.clone();
        reversed.reverse();

        let b1 = encode(&CdeValue::Map(forward), EncodeOptions::default()).unwrap();
        let b2 = encode(&CdeValue::Map(reversed), EncodeOptions::default()).unwrap();
        prop_assert_eq!(&b1, &b2);

        let (_, decoded) = decode(&b1, DecodeProfile::WireExternal, None).unwrap();
        let b3 = encode(&decoded, EncodeOptions::default()).unwrap();
        prop_assert_eq!(&b1, &b3);
    }
}
