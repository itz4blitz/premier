// SPDX-License-Identifier: MIT OR Apache-2.0
//! `types.lock` v1 integrity check: RFC 8785 JCS canonical form (UTF-16 key order, integers only)
//! hashed with SHA-256 (`ADR-0008`).

use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("invalid types.lock JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("missing top-level `integrity` string")]
    MissingIntegrityHash,
    #[error("unsupported number {0}: types.lock numbers must be integers within ±(2^53-1)")]
    UnsupportedNumber(String),
    #[error("integrity hash mismatch: expected {expected}, computed {computed}")]
    IntegrityMismatch { expected: String, computed: String },
}

/// Compare two UTF-8 strings strictly by UTF-16 code-unit order (RFC 8785 §3.2.3).
/// Ensures surrogate pair U+10000 (`0xD800 0xDC00`) sorts strictly BEFORE U+E000 (`0xE000`).
pub fn cmp_utf16_code_units(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Serialize a JSON `Value` into canonical RFC 8785 JCS string form (UTF-16 sorted object keys).
pub fn to_jcs_string(value: &Value) -> Result<String, LockError> {
    let mut out = String::new();
    write_jcs(value, &mut out)?;
    Ok(out)
}

fn write_jcs(value: &Value, out: &mut String) -> Result<(), LockError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            // shortcut: integers within ±(2^53-1) only, upgrade to an ECMAScript Number-to-string routine (RFC 8785 §3.2.2.3) when a lockfile needs fractions or larger values
            let integral = |f: &f64| f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER as f64;
            let i = n
                .as_i64()
                .or_else(|| n.as_f64().filter(integral).map(|f| f as i64)) // 1.0 and -0.0 are the integers 1 and 0
                .filter(|i| i.unsigned_abs() <= MAX_SAFE_INTEGER)
                .ok_or_else(|| LockError::UnsupportedNumber(n.to_string()))?;
            out.push_str(&i.to_string());
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap());
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_jcs(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_utf16_code_units(a, b));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap());
                out.push(':');
                write_jcs(&map[*k], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Compute `lock1:<sha256>` over a `types.lock` JSON document (excluding `integrity`).
pub fn compute_lock_hash(doc: &Value) -> Result<String, LockError> {
    let mut cloned = doc.clone();
    if let Value::Object(ref mut obj) = cloned {
        obj.remove("integrity");
    }
    let jcs = to_jcs_string(&cloned)?;
    let digest = Sha256::digest(jcs.as_bytes());
    Ok(format!("lock1:{}", hex::encode(digest)))
}

/// Verify a `types.lock` v1 document's top-level `integrity` string matches its JCS SHA-256.
pub fn verify_lockfile_integrity(doc: &Value) -> Result<String, LockError> {
    let expected = doc
        .get("integrity")
        .and_then(Value::as_str)
        .ok_or(LockError::MissingIntegrityHash)?
        .to_owned();
    let computed = compute_lock_hash(doc)?;
    if expected != computed {
        return Err(LockError::IntegrityMismatch { expected, computed });
    }
    Ok(computed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::path::PathBuf;

    #[test]
    fn rfc8785_utf16_surrogate_order() {
        // U+10000 encodes as 0xD800 0xDC00 in UTF-16 (< U+E000 0xE000),
        // even though in UTF-8 U+10000 (0xF0..) > U+E000 (0xEE..)!
        let mut obj = Map::new();
        obj.insert("\u{E000}".into(), Value::from(1));
        obj.insert("\u{10000}".into(), Value::from(2));
        let jcs = to_jcs_string(&Value::Object(obj)).unwrap();
        let idx_10000 = jcs.find('\u{10000}').unwrap();
        let idx_e000 = jcs.find('\u{E000}').unwrap();
        assert!(idx_10000 < idx_e000, "RFC 8785 UTF-16 sort violated: {jcs}");
    }

    #[test]
    fn verifies_spec_types_lock_example_hash() {
        let lock_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("docs")
            .join("specs")
            .join("types-lock.v1.example.json");
        let raw = std::fs::read_to_string(&lock_path).expect("read types-lock.v1.example.json");
        let doc: Value = serde_json::from_str(&raw).expect("parse lockfile");
        let hash = verify_lockfile_integrity(&doc).expect("integrity hash must verify");
        assert_eq!(
            hash,
            "lock1:b148e444676cd6e4f2f8030581ea4d9f5cdd57207eedd299bc83d7b4c5afe170"
        );
    }

    #[test]
    fn safe_integers_are_written_the_way_ecmascript_writes_them() {
        for (raw, jcs) in [
            ("0", "0"),
            ("42", "42"),
            ("-7", "-7"),
            ("9007199254740991", "9007199254740991"),
            ("-9007199254740991", "-9007199254740991"),
            ("1.0", "1"),
            ("-0.0", "0"),
            ("2E3", "2000"),
        ] {
            let doc: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(to_jcs_string(&doc).unwrap(), jcs, "{raw}");
        }
    }

    #[test]
    fn numbers_outside_the_safe_integer_range_are_rejected() {
        // The first four were hashed in a form that differs from ECMAScript's (RFC 8785 section 3.2.2.3).
        for raw in [
            "1E16",
            "100000000000000000000",
            "0.000001",
            "333333333.33333329",
            "1.5",
            "9007199254740992",
            "-9007199254740992",
            "18446744073709551615",
        ] {
            let doc: Value = serde_json::from_str(&format!("{{\"n\":{raw}}}")).unwrap();
            assert!(
                matches!(
                    compute_lock_hash(&doc),
                    Err(LockError::UnsupportedNumber(_))
                ),
                "{raw} must be refused"
            );
            let nested = serde_json::json!({ "integrity": "lock1:00", "nested": [doc] });
            assert!(
                matches!(
                    verify_lockfile_integrity(&nested),
                    Err(LockError::UnsupportedNumber(_))
                ),
                "{raw} nested"
            );
        }
    }
}
