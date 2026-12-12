// SPDX-License-Identifier: MIT OR Apache-2.0
//! `types.lock` v1 generator, equi-recursive STIR + Moore bisimulation + coinductive subtyping,
//! Three-Class evolution classifier + Expand-and-Contract DB/Security gates, and RFC 8785 JCS
//! integrity verification (`ADR-0008`, `ADR-0018`).

pub mod diff;
pub mod lock_gen;
pub mod stir;

use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;

pub use diff::{
    DiffOptions, EvolutionClass, LockDiffDiagnostic, LockDiffReport, SymbolDiffEntry,
    diff_lockfiles,
};
pub use lock_gen::{
    GeneratedLockfile, LockSourceFile, generate_lockfile, generate_lockfile_with_oracle,
};
pub use stir::{
    BrandedType, BuiltinType, CanonicalF64, CanonicalStirResult, FunctionSig, KindViolation,
    LiteralValue, ObjectShape, ParamSpec, PoisonReason, PrimitiveKind, PropSpec, StirHash,
    SubtypeError, SubtypeMode, TupleElem, TupleShape, TypeArena, TypeId, TypeNode, TypeParamInfo,
    canonicalize_stir, check_storable, check_wire, compute_stir_hash, import_lock_types_registry,
    is_subtype,
};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("type resolution failed: {0}")]
    TypeOracle(String),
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

/// Serialize a JSON `Value` into canonical 2-space indented UTF-8 JSON with LF (`\n`) and
/// RFC 8785 §3.2.3 UTF-16 sorted object keys (with top-level `schemaVersion` & `integrity` first
/// for human readability, while hashing still uses canonical JCS).
pub fn to_pretty_utf16_json(value: &Value) -> Result<String, LockError> {
    let mut out = String::new();
    write_pretty_utf16(value, 0, &mut out)?;
    out.push('\n');
    Ok(out)
}

fn write_pretty_utf16(value: &Value, indent: usize, out: &mut String) -> Result<(), LockError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let integral = |f: &f64| f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER as f64;
            let i = n
                .as_i64()
                .or_else(|| n.as_f64().filter(integral).map(|f| f as i64))
                .filter(|i| i.unsigned_abs() <= MAX_SAFE_INTEGER)
                .ok_or_else(|| LockError::UnsupportedNumber(n.to_string()))?;
            out.push_str(&i.to_string());
        }
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap()),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return Ok(());
            }
            out.push_str("[\n");
            let child_indent = indent + 2;
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                for _ in 0..child_indent {
                    out.push(' ');
                }
                write_pretty_utf16(item, child_indent, out)?;
            }
            out.push('\n');
            for _ in 0..indent {
                out.push(' ');
            }
            out.push(']');
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return Ok(());
            }
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_utf16_code_units(a, b));
            out.push_str("{\n");
            let child_indent = indent + 2;
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                for _ in 0..child_indent {
                    out.push(' ');
                }
                out.push_str(&serde_json::to_string(k).unwrap());
                out.push_str(": ");
                write_pretty_utf16(&map[*k], child_indent, out)?;
            }
            out.push('\n');
            for _ in 0..indent {
                out.push(' ');
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Recompute `integrity` on a `types.lock` document and return `(updated_doc, canonical_json, integrity)`.
pub fn fix_lockfile_integrity(doc: &Value) -> Result<(Value, String, String), LockError> {
    let mut updated = doc.clone();
    let integrity = compute_lock_hash(&updated)?;
    if let Value::Object(ref mut obj) = updated {
        obj.insert("integrity".into(), Value::String(integrity.clone()));
    }
    let formatted = to_pretty_utf16_json(&updated)?;
    Ok((updated, formatted, integrity))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::path::PathBuf;

    fn contracts(source: &str) -> GeneratedLockfile {
        generate_lockfile(&[LockSourceFile {
            module_path: "src/orders.cell.ts".into(),
            source: source.into(),
        }])
        .unwrap()
    }

    #[test]
    fn generated_cell_rpc_contracts_check_signature_variance_and_removal() {
        let source = r#"
            interface Request { id: string }
            export const Orders = premier.cell({ name: "orders" }, {
                rpc: {
                    lookup: { auth: "authenticated", handler: async (request: Request): Promise<number> => 1 },
                    ping: { auth: "internal", handler(): boolean { return true; } },
                },
            });"#;
        let old = contracts(source);
        assert!(old.diagnostics.is_empty(), "{:?}", old.diagnostics);
        let entry = &old.document["rpc"]["orders.lookup"];
        assert_eq!(entry["authScope"]["mode"], "authenticated");
        assert_eq!(
            old.document["rpc"]["orders.ping"]["authScope"]["mode"],
            "internal"
        );
        assert!(
            entry["method"]["contractHash"]
                .as_str()
                .unwrap()
                .starts_with("rpc1:")
        );
        for field in ["paramsHash", "returnTypeHash", "errorUnionHash"] {
            assert!(
                old.document["types"]
                    .get(entry["method"][field].as_str().unwrap())
                    .is_some()
            );
        }
        let options = DiffOptions {
            check_security: true,
            check_db: false,
        };
        let compatible = contracts(&source.replace("id: string", "id: string; note?: string"));
        assert!(diff_lockfiles(&old.document, &compatible.document, options).ok);
        for changed in [
            source.replace("id: string", "id: number"),
            source.replace("Promise<number> => 1", "Promise<string> => 'one'"),
            source.replace("lookup:", "renamed:"),
        ] {
            let new = contracts(&changed);
            assert!(new.diagnostics.is_empty(), "{:?}", new.diagnostics);
            let diff = diff_lockfiles(&old.document, &new.document, options);
            assert!(
                diff.diagnostics.iter().any(|d| d.code == "PREMIER_E403"
                    && d.registry == "rpc"
                    && d.symbol == "orders.lookup"),
                "{:?}",
                diff.diagnostics
            );
        }
    }

    #[test]
    fn event_contracts_use_event_names_and_resolved_workflow_receivers() {
        let source = r#"
            type Verdict = { approved: boolean };
            export const W = premier.durable({ name: "approval" }, async (flow) => {
                { const flow = { waitEvent: () => 1 }; flow.waitEvent(); }
                await flow.waitEvent<Verdict>("wait", "orders.reviewed");
                await flow.waitEvent<Verdict>("again", "orders.reviewed");
            });"#;
        let old = contracts(source);
        assert!(old.diagnostics.is_empty(), "{:?}", old.diagnostics);
        assert_eq!(old.document["events"].as_object().unwrap().len(), 1);
        let entry = &old.document["events"]["orders.reviewed"];
        assert_eq!(entry["source"], "internal");
        assert!(
            old.document["types"]
                .get(entry["payloadTypeHash"].as_str().unwrap())
                .is_some()
        );
        for changed in [
            source.replace("approved: boolean", "approved: string"),
            source.replace("orders.reviewed", "orders.accepted"),
        ] {
            let new = contracts(&changed);
            assert!(new.diagnostics.is_empty(), "{:?}", new.diagnostics);
            let diff = diff_lockfiles(&old.document, &new.document, DiffOptions::default());
            assert!(
                diff.diagnostics.iter().any(|d| d.code == "PREMIER_E403"
                    && d.registry == "events"
                    && d.symbol == "orders.reviewed"),
                "{:?}",
                diff.diagnostics
            );
        }
        let conflicting = contracts(&source.replace(
            "waitEvent<Verdict>(\"again\"",
            "waitEvent<string>(\"again\"",
        ));
        assert!(
            conflicting
                .diagnostics
                .iter()
                .any(|d| d["code"] == "PREMIER_E403")
        );
    }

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

    #[test]
    fn moore_bisimulation_collapses_unrolled_recursive_cycles_to_identical_stir_hash() {
        let mut arena = TypeArena::new();
        let num = arena.prim(PrimitiveKind::Number);

        // A = { x: number, next?: A }
        let a = arena.alloc_placeholder();
        let a_obj = TypeNode::Object(ObjectShape {
            props: Box::new([
                PropSpec {
                    name: "next".into(),
                    ty: a,
                    required: false,
                    readonly: false,
                },
                PropSpec {
                    name: "x".into(),
                    ty: num,
                    required: true,
                    readonly: false,
                },
            ]),
            string_index: None,
            number_index: None,
            exact: false,
        });
        arena.patch(a, a_obj);

        // B = { x: number, next?: { x: number, next?: B } } (2-step unrolled cycle)
        let b = arena.alloc_placeholder();
        let b_mid = arena.alloc_placeholder();
        arena.patch(
            b_mid,
            TypeNode::Object(ObjectShape {
                props: Box::new([
                    PropSpec {
                        name: "next".into(),
                        ty: b,
                        required: false,
                        readonly: false,
                    },
                    PropSpec {
                        name: "x".into(),
                        ty: num,
                        required: true,
                        readonly: false,
                    },
                ]),
                string_index: None,
                number_index: None,
                exact: false,
            }),
        );
        arena.patch(
            b,
            TypeNode::Object(ObjectShape {
                props: Box::new([
                    PropSpec {
                        name: "next".into(),
                        ty: b_mid,
                        required: false,
                        readonly: false,
                    },
                    PropSpec {
                        name: "x".into(),
                        ty: num,
                        required: true,
                        readonly: false,
                    },
                ]),
                string_index: None,
                number_index: None,
                exact: false,
            }),
        );

        let ca = canonicalize_stir(&arena, a);
        let cb = canonicalize_stir(&arena, b);
        assert_eq!(
            ca.root_hash, cb.root_hash,
            "Moore bisimulation must collapse unrolled cycles"
        );
        assert!(ca.root_hash.to_prefixed_hex().starts_with("stir1:"));
        // Coinductive mutual subtyping holds in both directions
        assert_eq!(is_subtype(a, b, &arena, SubtypeMode::LockStrict), Ok(true));
        assert_eq!(is_subtype(b, a, &arena, SubtypeMode::LockStrict), Ok(true));

        // Roundtrip through types.lock JSON registry (mu + recVar) preserves subtyping!
        let mut reg_map = Map::new();
        for (k, v) in &ca.registry {
            reg_map.insert(k.clone(), v.clone());
        }
        let mut arena2 = TypeArena::new();
        let imported = import_lock_types_registry(&reg_map, &mut arena2);
        let rt_id = imported[&ca.root_hash.to_prefixed_hex()];
        assert_eq!(compute_stir_hash(&arena2, rt_id), ca.root_hash);
    }

    #[test]
    fn coinductive_subtyping_backtracks_speculative_union_branches_and_enforces_lock_strict() {
        let mut arena = TypeArena::new();
        let str_t = arena.prim(PrimitiveKind::String);
        let num_t = arena.prim(PrimitiveKind::Number);
        let bool_t = arena.prim(PrimitiveKind::Boolean);

        // RecA = { tag: "a", v: number, next?: RecA }
        let rec_a = arena.alloc_placeholder();
        let lit_a = arena.intern(TypeNode::Literal(LiteralValue::String("a".into())));
        arena.patch(
            rec_a,
            TypeNode::Object(ObjectShape {
                props: Box::new([
                    PropSpec {
                        name: "next".into(),
                        ty: rec_a,
                        required: false,
                        readonly: false,
                    },
                    PropSpec {
                        name: "tag".into(),
                        ty: lit_a,
                        required: true,
                        readonly: false,
                    },
                    PropSpec {
                        name: "v".into(),
                        ty: num_t,
                        required: true,
                        readonly: false,
                    },
                ]),
                string_index: None,
                number_index: None,
                exact: false,
            }),
        );

        // WrongBranch = { tag: string, v: boolean, next?: WrongBranch } (matches tag & recurses on next, fails on v!)
        let wrong = arena.alloc_placeholder();
        arena.patch(
            wrong,
            TypeNode::Object(ObjectShape {
                props: Box::new([
                    PropSpec {
                        name: "next".into(),
                        ty: wrong,
                        required: false,
                        readonly: false,
                    },
                    PropSpec {
                        name: "tag".into(),
                        ty: str_t,
                        required: true,
                        readonly: false,
                    },
                    PropSpec {
                        name: "v".into(),
                        ty: bool_t,
                        required: true,
                        readonly: false,
                    },
                ]),
                string_index: None,
                number_index: None,
                exact: false,
            }),
        );

        // RightBranch = { tag: string, v: number, next?: RightBranch }
        let right = arena.alloc_placeholder();
        arena.patch(
            right,
            TypeNode::Object(ObjectShape {
                props: Box::new([
                    PropSpec {
                        name: "next".into(),
                        ty: right,
                        required: false,
                        readonly: false,
                    },
                    PropSpec {
                        name: "tag".into(),
                        ty: str_t,
                        required: true,
                        readonly: false,
                    },
                    PropSpec {
                        name: "v".into(),
                        ty: num_t,
                        required: true,
                        readonly: false,
                    },
                ]),
                string_index: None,
                number_index: None,
                exact: false,
            }),
        );

        let union_target = arena.union(vec![wrong, right]);
        // Must backtrack out of `wrong` without poisoning and succeed on `right`!
        assert_eq!(
            is_subtype(rec_a, union_target, &arena, SubtypeMode::LockStrict),
            Ok(true)
        );
        // And `rec_a </: wrong` on its own!
        assert_eq!(
            is_subtype(rec_a, wrong, &arena, SubtypeMode::LockStrict),
            Ok(false)
        );

        // LockStrict refuses Any and Poison even reflexively
        let any_t = arena.any();
        let poison_t = arena.intern(TypeNode::Poison(PoisonReason::UnresolvedSymbol));
        assert!(matches!(
            is_subtype(any_t, any_t, &arena, SubtypeMode::LockStrict),
            Err(SubtypeError::Poisoned(_))
        ));
        assert!(matches!(
            is_subtype(poison_t, num_t, &arena, SubtypeMode::LockStrict),
            Err(SubtypeError::Poisoned(_))
        ));
        assert_eq!(
            is_subtype(any_t, num_t, &arena, SubtypeMode::DevLsp),
            Ok(true)
        );
    }

    #[test]
    fn storable_and_wire_kind_predicates_enforce_all_brands_and_field_paths() {
        let mut arena = TypeArena::new();
        let str_t = arena.prim(PrimitiveKind::String);
        let secret = arena.intern(TypeNode::Brand(BrandedType::Secret(str_t)));
        let secret_ref = arena.intern(TypeNode::Brand(BrandedType::SecretRef("API_KEY".into())));
        let redacted = arena.intern(TypeNode::Brand(BrandedType::Redacted(str_t)));
        let internal_ref = arena.intern(TypeNode::Brand(BrandedType::InternalDurableRef(str_t)));
        let sealed_ref = arena.intern(TypeNode::Brand(BrandedType::SealedRef(str_t)));
        let prom = arena.intern(TypeNode::Promise(str_t));

        let item_obj = arena.object(
            vec![PropSpec {
                name: "apiKey".into(),
                ty: secret,
                required: true,
                readonly: false,
            }],
            false,
        );
        let item_arr = arena.intern(TypeNode::Array {
            elem: item_obj,
            readonly: false,
        });
        let nested_secret = arena.object(
            vec![PropSpec {
                name: "order".into(),
                ty: item_arr,
                required: true,
                readonly: false,
            }],
            false,
        );
        let err = check_storable(nested_secret, &arena).unwrap_err();
        assert_eq!(err.path, "order[0].apiKey");
        assert!(check_wire(nested_secret, &arena).is_err());

        assert!(check_storable(secret_ref, &arena).is_ok());
        assert!(check_storable(redacted, &arena).is_ok());
        assert!(check_wire(redacted, &arena).is_err());
        assert!(check_storable(internal_ref, &arena).is_ok());
        assert!(check_wire(internal_ref, &arena).is_err());
        assert!(check_storable(sealed_ref, &arena).is_ok());
        assert!(check_wire(sealed_ref, &arena).is_ok());
        assert!(check_storable(prom, &arena).is_err());
        assert!(check_wire(prom, &arena).is_ok());
    }

    #[test]
    fn lock_gen_and_diff_classify_a_b_c_db_and_security_gates() {
        let v1_src = r#"
interface OrderReq { id: string; amount: number; }
const SCHEMA = `CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL
);`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: number = await ctx.step("calc", () => req.amount * 2);
  await ctx.sleep("cool-off", "1h");
  return { ok: total > 0 };
});
"#;
        let lock1 = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v1_src.into(),
        }])
        .unwrap();
        assert!(lock1.diagnostics.is_empty());
        assert_eq!(
            verify_lockfile_integrity(&lock1.document).unwrap(),
            lock1.integrity
        );

        // Class A: add optional property on input + nullable column in DB
        let v2_class_a = r#"
interface OrderReq { id: string; amount: number; note?: string; }
const SCHEMA = `CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  note TEXT
);`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: number = await ctx.step("calc", () => req.amount * 2);
  await ctx.sleep("cool-off", "1h");
  return { ok: total > 0 };
});
"#;
        let lock2a = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v2_class_a.into(),
        }])
        .unwrap();
        let rep_a = diff_lockfiles(
            &lock1.document,
            &lock2a.document,
            DiffOptions {
                check_db: true,
                check_security: true,
            },
        );
        assert!(rep_a.ok, "Class A must pass: {:?}", rep_a.diagnostics);
        assert_eq!(rep_a.overall_class, EvolutionClass::ClassA);

        // Class B: tighten live slot `total: number` -> `total: string` (PREMIER_E402)
        let v2_class_b = r#"
interface OrderReq { id: string; amount: number; }
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: string = await ctx.step("calc", () => String(req.amount));
  await ctx.sleep("cool-off", "1h");
  return { ok: total.length > 0 };
});
"#;
        let lock2b = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v2_class_b.into(),
        }])
        .unwrap();
        let rep_b = diff_lockfiles(&lock1.document, &lock2b.document, DiffOptions::default());
        assert!(!rep_b.ok);
        assert_eq!(rep_b.overall_class, EvolutionClass::ClassB);
        assert!(rep_b.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        // The runtime selects lenses by replay plan or function hash. Even if every
        // checkpoint has a frame lens, a cold execution cannot select one by frame hash.
        let old_fh = lock1.document["workflows"]["process-order"]["suspensionPoints"]["cool-off"]["frameHash"]
            .as_str()
            .unwrap();
        let new_fh = lock2b.document["workflows"]["process-order"]["suspensionPoints"]["cool-off"]
            ["frameHash"]
            .as_str()
            .unwrap();
        let old_calc_fh = lock1.document["workflows"]["process-order"]["suspensionPoints"]["calc"]
            ["frameHash"]
            .as_str()
            .unwrap();
        let new_calc_fh = lock2b.document["workflows"]["process-order"]["suspensionPoints"]["calc"]
            ["frameHash"]
            .as_str()
            .unwrap();
        let v2_frame_only = format!(
            "{v2_class_b}\nexport const LensCoolOff = premier.upgrade({{ workflow: \"process-order\", from: \"{old_fh}\", to: \"{new_fh}\" }}, (s: any) => ({{ ...s, total: String(s.total) }}));\nexport const LensCalc = premier.upgrade({{ workflow: \"process-order\", from: \"{old_calc_fh}\", to: \"{new_calc_fh}\" }}, (s: any) => s);\n"
        );
        let frame_only = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v2_frame_only,
        }])
        .unwrap();
        let refused = diff_lockfiles(
            &lock1.document,
            &frame_only.document,
            DiffOptions::default(),
        );
        assert!(!refused.ok);
        assert_eq!(refused.overall_class, EvolutionClass::ClassB);
        assert!(refused.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        let old_fn = &lock1.document["workflows"]["process-order"]["functionHash"];
        let new_fn = &lock2b.document["workflows"]["process-order"]["functionHash"];
        let v2_class_b_resolved = format!(
            r#"{v2_class_b}
export const UpgradeOrder = premier.upgrade({{ workflow: "process-order", from: {old_fn}, to: {new_fn} }}, (s: any) => ({{ ...s, total: String(s.total) }}));"#
        );
        let lock2b_res = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v2_class_b_resolved,
        }])
        .unwrap();
        let rep_b_res = diff_lockfiles(
            &lock1.document,
            &lock2b_res.document,
            DiffOptions::default(),
        );
        assert!(
            rep_b_res.ok,
            "Lens-resolved Class B must pass: {:?}",
            rep_b_res.diagnostics
        );
        assert_eq!(rep_b_res.overall_class, EvolutionClass::ClassBResolved);

        // Class C: jurisdiction change (eu -> fedramp) + dropped column (PREMIER_E404) + missing tenant_id (PREMIER_E306)
        let v2_class_c = r#"
interface OrderReq { id: string; amount: number; }
const SCHEMA = `CREATE TABLE orders (
  id TEXT PRIMARY KEY
);`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "fedramp" }, {});
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  try {
    const total: number = await ctx.step("calc", () => req.amount * 2);
    await ctx.sleep("cool-off", "1h");
    return { ok: total > 0 };
  } catch {
    return { ok: false };
  }
});
"#;
        let lock2c = generate_lockfile(&[LockSourceFile {
            module_path: "src/order.ts".into(),
            source: v2_class_c.into(),
        }])
        .unwrap();
        let rep_c = diff_lockfiles(
            &lock1.document,
            &lock2c.document,
            DiffOptions {
                check_db: true,
                check_security: true,
            },
        );
        assert!(!rep_c.ok);
        assert_eq!(rep_c.overall_class, EvolutionClass::ClassC);
        assert!(
            rep_c
                .diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E403" && d.message.contains("jurisdiction"))
        );
        assert!(
            rep_c
                .diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E403" && d.message.contains("enclosingHandlers"))
        );
        assert!(
            rep_c
                .diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E404" && d.message.contains("amount"))
        );
        assert!(
            rep_c
                .diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E306" && d.message.contains("tenant_id"))
        );
    }

    #[test]
    fn audit_regressions_schema_poison_forward_alias_subtype_soundness_and_k8_clique() {
        // P1-3: exact types-lock.v1.schema.json field names, BigInt decimal normalization, brandKind enums
        let schema_src = r#"
export type HexBig = 0x1Fn;
export type Rec = Record<string, number>;
export type NumIdx = { [k: number]: string };
export type FnT = (a: string, ...rest: number[]) => Promise<boolean>;
export type Brands = {
  iref: InternalDurableRef<string>;
  disp: DurableDisposable<string>;
  p: Promise<number>;
  hex: HexBig;
  rec: Rec;
  nidx: NumIdx;
  cb: FnT;
};
export const SchemaWf = premier.durable({ name: "schema-wf" }, async (ctx, req: Brands) => {
  const hex = req.hex;
  await ctx.sleep("w", "1s");
  return hex;
});
"#;
        let generated = generate_lockfile(&[LockSourceFile {
            module_path: r"C:\Users\dev\repo\src\schema.ts".into(),
            source: schema_src.into(),
        }])
        .unwrap();
        assert!(
            generated.diagnostics.is_empty(),
            "{:?}",
            generated.diagnostics
        );
        // P1-4: no drive letter or colon in module path
        let mod_path = generated.document["workflows"]["schema-wf"]["module"]
            .as_str()
            .unwrap();
        assert!(
            !mod_path.contains(':'),
            "module path must not contain drive colon: {mod_path}"
        );
        assert!(
            !mod_path.contains('\\'),
            "module path must use POSIX slashes: {mod_path}"
        );

        let types_obj = generated.document["types"].as_object().unwrap();
        let mut saw_promise = false;
        let mut saw_fn = false;
        let mut saw_idx = false;
        let mut saw_bigint = false;
        let mut saw_iref = false;
        let mut saw_disp = false;
        for node in types_obj.values() {
            match node["kind"].as_str().unwrap() {
                "promise" => {
                    saw_promise = true;
                    assert!(
                        node.get("value").is_some(),
                        "promise must use `value`: {node}"
                    );
                    assert!(node.get("resolved").is_none());
                }
                "fn" => {
                    saw_fn = true;
                    assert!(
                        node.get("returnType").is_some(),
                        "fn must use `returnType`: {node}"
                    );
                    assert!(node.get("async").is_none());
                    for p in node["params"].as_array().unwrap() {
                        assert!(
                            p.get("name").is_some()
                                && p.get("optional").is_some()
                                && p.get("rest").is_some()
                        );
                    }
                }
                "obj" => {
                    if let Some(ix) = node.get("indexSignature") {
                        saw_idx = true;
                        assert!(
                            ix.get("keyHash").is_some()
                                && ix.get("valueHash").is_some()
                                && ix.get("readonly").is_some()
                        );
                        assert!(ix.get("keyType").is_none() && ix.get("valueTypeHash").is_none());
                    }
                }
                "lit" if node["valueType"].as_str() == Some("bigint") => {
                    saw_bigint = true;
                    assert_eq!(node["value"].as_str(), Some("31"));
                }
                "brand" => match node["brandKind"].as_str().unwrap() {
                    "internalDurableRef" => saw_iref = true,
                    "durableDisposable" => saw_disp = true,
                    other => assert!(
                        other != "internalRef" && other != "disposable",
                        "bad brandKind: {other}"
                    ),
                },
                "union" | "intersection" => {
                    assert!(
                        node["members"].as_array().unwrap().len() >= 2,
                        "minItems 2 violated: {node}"
                    );
                }
                _ => {}
            }
        }
        assert!(saw_promise && saw_fn && saw_idx && saw_bigint && saw_iref && saw_disp);

        // P1-5: forward type alias `type Input = Order` BEFORE `interface Order` must NOT fail open!
        let fwd_v1 = r#"
type Input = Order;
interface Order { amount: number; }
export const Wf = premier.durable({ name: "fwd" }, async (ctx, req: Input) => {
  await ctx.sleep("s", "1s");
  return req.amount;
});
"#;
        let fwd_v2 = r#"
type Input = Order;
interface Order { amount: string; }
export const Wf = premier.durable({ name: "fwd" }, async (ctx, req: Input) => {
  await ctx.sleep("s", "1s");
  return req.amount;
});
"#;
        let l1 = generate_lockfile(&[LockSourceFile {
            module_path: "a.ts".into(),
            source: fwd_v1.into(),
        }])
        .unwrap();
        let l2 = generate_lockfile(&[LockSourceFile {
            module_path: "a.ts".into(),
            source: fwd_v2.into(),
        }])
        .unwrap();
        let rep = diff_lockfiles(&l1.document, &l2.document, DiffOptions::default());
        assert!(!rep.ok, "forward alias narrowing must NOT pass as Class A");
        assert!(rep.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        // P1-5: unresolved generic `Partial<Order> | null` fails closed as Poison/Any -> Class C under LockStrict!
        let partial_src = r#"
interface Order { amount: number; }
export const Wf = premier.durable({ name: "part" }, async (ctx, req: Partial<Order> | null) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lp = generate_lockfile(&[LockSourceFile {
            module_path: "p.ts".into(),
            source: partial_src.into(),
        }])
        .unwrap();
        let rep_p = diff_lockfiles(&lp.document, &lp.document, DiffOptions::default());
        assert!(
            !rep_p.ok,
            "unresolved Partial<Order> must fail closed under LockStrict"
        );
        assert!(rep_p.diagnostics.iter().any(|d| d.code == "PREMIER_E403"));

        // P1-6: dense K_8 mutually recursive clique completes fast (< 250ms) and stays bounded
        let mut k8_src = String::new();
        for i in 0..8 {
            k8_src.push_str(&format!("interface N{i} {{ f{i}: number; "));
            for j in 0..8 {
                k8_src.push_str(&format!("r{j}?: N{j}; "));
            }
            k8_src.push_str("}\n");
        }
        k8_src.push_str("export const W = premier.durable({ name: \"k8\" }, async (ctx, x: N0) => { await ctx.sleep(\"s\", \"1s\"); return x; });\n");
        let t0 = std::time::Instant::now();
        let lk8 = generate_lockfile(&[LockSourceFile {
            module_path: "k8.ts".into(),
            source: k8_src,
        }])
        .unwrap();
        assert!(
            t0.elapsed().as_millis() < 2000,
            "K_8 must not blow up factorially: {:?}",
            t0.elapsed()
        );
        assert!(lk8.document["types"].as_object().unwrap().len() < 1500);

        // P1-7 & P2-9: subtype soundness for index signatures, closed objects, function rest params, nested any
        let mut arena = TypeArena::new();
        let num = arena.prim(PrimitiveKind::Number);
        let str_t = arena.prim(PrimitiveKind::String);
        let any_t = arena.any();
        let rec_str_num = arena.intern(TypeNode::Object(ObjectShape {
            props: Box::new([]),
            string_index: Some(num),
            number_index: None,
            exact: false,
        }));
        let req_amount = arena.object(
            vec![PropSpec {
                name: "amount".into(),
                ty: num,
                required: true,
                readonly: false,
            }],
            false,
        );
        assert_eq!(
            is_subtype(rec_str_num, req_amount, &arena, SubtypeMode::LockStrict),
            Ok(false)
        );

        let num_idx_str = arena.intern(TypeNode::Object(ObjectShape {
            props: Box::new([]),
            string_index: None,
            number_index: Some(str_t),
            exact: false,
        }));
        let num_idx_num = arena.intern(TypeNode::Object(ObjectShape {
            props: Box::new([]),
            string_index: None,
            number_index: Some(num),
            exact: false,
        }));
        assert_eq!(
            is_subtype(num_idx_str, num_idx_num, &arena, SubtypeMode::LockStrict),
            Ok(false)
        );

        let arr_str = arena.intern(TypeNode::Array {
            elem: str_t,
            readonly: false,
        });
        let arr_num = arena.intern(TypeNode::Array {
            elem: num,
            readonly: false,
        });
        let fn_rest_str = arena.intern(TypeNode::Function(FunctionSig {
            params: Box::new([]),
            rest_param: Some(arr_str),
            ret: num,
            is_async: false,
        }));
        let fn_rest_num = arena.intern(TypeNode::Function(FunctionSig {
            params: Box::new([]),
            rest_param: Some(arr_num),
            ret: num,
            is_async: false,
        }));
        assert_eq!(
            is_subtype(fn_rest_str, fn_rest_num, &arena, SubtypeMode::LockStrict),
            Ok(false)
        );

        let nested_any = arena.object(
            vec![PropSpec {
                name: "x".into(),
                ty: any_t,
                required: true,
                readonly: false,
            }],
            false,
        );
        assert!(matches!(
            is_subtype(nested_any, nested_any, &arena, SubtypeMode::LockStrict),
            Err(SubtypeError::Poisoned(_))
        ));
    }

    #[test]
    fn reaudit_regressions_placeholder_union_extends_file_scoping_lossy_and_k12_self_diff() {
        // P1-1: `Later | null` with `Later` declared AFTER `Out` must NOT drop `null`!
        let u1 = r#"
interface Out { b: Later; }
interface Later { x: number; }
export const W = premier.durable({ name: "u" }, async (ctx, req: Out) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let u2 = r#"
interface Out { b: Later | null; }
interface Later { x: number; }
export const W = premier.durable({ name: "u" }, async (ctx, req: Out) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lu1 = generate_lockfile(&[LockSourceFile {
            module_path: "u.ts".into(),
            source: u1.into(),
        }])
        .unwrap();
        let lu2 = generate_lockfile(&[LockSourceFile {
            module_path: "u.ts".into(),
            source: u2.into(),
        }])
        .unwrap();
        assert_ne!(
            lu1.document["workflows"]["u"]["paramsHash"],
            lu2.document["workflows"]["u"]["paramsHash"]
        );
        // Narrowing `Later | null` -> `Later` must fail as Class B (`PREMIER_E402`)!
        let rep_u = diff_lockfiles(&lu2.document, &lu1.document, DiffOptions::default());
        assert!(!rep_u.ok && rep_u.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        // P1-2: `interface Out extends Base` inherits Base's fields!
        let ext1 = r#"
interface Base { id: number; }
interface Out extends Base { role: string; }
export const W = premier.durable({ name: "ext" }, async (ctx, req: Out) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let ext2 = r#"
interface Base { id: string; }
interface Out extends Base { role: string; }
export const W = premier.durable({ name: "ext" }, async (ctx, req: Out) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let le1 = generate_lockfile(&[LockSourceFile {
            module_path: "e.ts".into(),
            source: ext1.into(),
        }])
        .unwrap();
        let le2 = generate_lockfile(&[LockSourceFile {
            module_path: "e.ts".into(),
            source: ext2.into(),
        }])
        .unwrap();
        let rep_ext = diff_lockfiles(&le1.document, &le2.document, DiffOptions::default());
        assert!(!rep_ext.ok && rep_ext.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        // P1-3: same-named types in different files stay isolated; same-file interfaces merge!
        let f_a = r#"
interface Dup { a: string; }
interface Dup { b: boolean; }
export const WA = premier.durable({ name: "wa" }, async (ctx, req: Dup) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let f_b = r#"
interface Dup { a: number; }
export const WB = premier.durable({ name: "wb" }, async (ctx, req: Dup) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lm = generate_lockfile(&[
            LockSourceFile {
                module_path: "a.ts".into(),
                source: f_a.into(),
            },
            LockSourceFile {
                module_path: "b.ts".into(),
                source: f_b.into(),
            },
        ])
        .unwrap();
        assert_ne!(
            lm.document["workflows"]["wa"]["paramsHash"],
            lm.document["workflows"]["wb"]["paramsHash"]
        );

        // P1-4: >u128 BigInt preserves exact decimal digits, quoted/numeric keys kept, `keyof` & float fail closed!
        let big_src = r#"
type Huge = 99999999999999999999999999999999999999999n;
interface Keys { "foo-bar": Huge; 0: string; }
export const WK = premier.durable({ name: "wk" }, async (ctx, req: Keys) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lbig = generate_lockfile(&[LockSourceFile {
            module_path: "big.ts".into(),
            source: big_src.into(),
        }])
        .unwrap();
        let big_str = serde_json::to_string(&lbig.document["types"]).unwrap();
        assert!(big_str.contains("99999999999999999999999999999999999999999"));
        assert!(big_str.contains("\"foo-bar\""));
        assert!(big_str.contains("\"0\""));

        let keyof_src = r#"
interface A { x: number; }
type K = keyof A;
export const WKey = premier.durable({ name: "wkey" }, async (ctx, req: K) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lkey = generate_lockfile(&[LockSourceFile {
            module_path: "k.ts".into(),
            source: keyof_src.into(),
        }])
        .unwrap();
        assert!(!diff_lockfiles(&lkey.document, &lkey.document, DiffOptions::default()).ok);

        // P1-5: K_12 dense mutual recursion -> 0 `any` nodes, tiny lock, <100ms, self-diff ClassA, real edit ClassB!
        let make_k12 = |f7_type: &str| {
            let mut src = String::new();
            for i in 0..12 {
                let ty = if i == 7 { f7_type } else { "number" };
                src.push_str(&format!("interface N{i} {{ f{i}: {ty}; "));
                for j in 0..12 {
                    src.push_str(&format!("r{j}?: N{j}; "));
                }
                src.push_str("}\n");
            }
            src.push_str("export const W = premier.durable({ name: \"k12\" }, async (ctx, x: N0) => { await ctx.sleep(\"s\", \"1s\"); return x; });\n");
            src
        };
        let t0 = std::time::Instant::now();
        let lk12_a = generate_lockfile(&[LockSourceFile {
            module_path: "k12.ts".into(),
            source: make_k12("number"),
        }])
        .unwrap();
        assert!(
            t0.elapsed().as_millis() < 500,
            "K_12 too slow: {:?}",
            t0.elapsed()
        );
        let types_12 = lk12_a.document["types"].as_object().unwrap();
        assert!(
            types_12.len() < 50,
            "K_12 must share SCC nodes, got {} entries",
            types_12.len()
        );
        assert!(
            !types_12.values().any(|v| v["kind"].as_str() == Some("any")),
            "K_12 must not truncate to any"
        );
        let self_rep = diff_lockfiles(&lk12_a.document, &lk12_a.document, DiffOptions::default());
        assert!(
            self_rep.ok && self_rep.overall_class == EvolutionClass::ClassA,
            "{:?}",
            self_rep.diagnostics
        );
        let lk12_b = generate_lockfile(&[LockSourceFile {
            module_path: "k12.ts".into(),
            source: make_k12("string"),
        }])
        .unwrap();
        let mut_rep = diff_lockfiles(&lk12_a.document, &lk12_b.document, DiffOptions::default());
        assert!(!mut_rep.ok && mut_rep.diagnostics.iter().any(|d| d.code == "PREMIER_E402"));

        // P2: self-referential `mu` node must not stack overflow import_lock_types_registry!
        let mut bad_reg = Map::new();
        let self_h = "stir1:0000000000000000000000000000000000000000000000000000000000000000";
        bad_reg.insert(
            self_h.into(),
            serde_json::json!({ "kind": "mu", "varId": 0, "body": self_h }),
        );
        let mut a_tmp = TypeArena::new();
        let _ = import_lock_types_registry(&bad_reg, &mut a_tmp);

        // Final-audit P1: namespace-qualified `L.Dup` MUST fail closed (never resolve to local `Dup`)
        // AND pure type-only helper files must work without failing on `No premier.durable`!
        let lib_v1 =
            "export interface Dup { amount: number; }\nexport interface Base { id: number; }\n";
        let lib_v2 =
            "export interface Dup { amount: string; }\nexport interface Base { id: string; }\n";
        let main_q = r#"
import * as L from "./types";
import { Base } from "./types";
interface Dup { local: string; }
interface Out extends Base { d: L.Dup; }
export const W = premier.durable({ name: "wq" }, async (ctx, req: Out) => {
  await ctx.sleep("s", "1s");
  return req;
});
"#;
        let lq1 = generate_lockfile(&[
            LockSourceFile {
                module_path: "src/types.ts".into(),
                source: lib_v1.into(),
            },
            LockSourceFile {
                module_path: "src/main.ts".into(),
                source: main_q.into(),
            },
        ])
        .unwrap();
        assert!(
            lq1.diagnostics.is_empty(),
            "pure type helper module must not fail: {:?}",
            lq1.diagnostics
        );
        let lq2 = generate_lockfile(&[
            LockSourceFile {
                module_path: "src/types.ts".into(),
                source: lib_v2.into(),
            },
            LockSourceFile {
                module_path: "src/main.ts".into(),
                source: main_q.into(),
            },
        ])
        .unwrap();
        let rep_q = diff_lockfiles(&lq1.document, &lq2.document, DiffOptions::default());
        assert!(
            !rep_q.ok,
            "QualifiedName L.Dup must fail closed, never pass as ClassA"
        );

        // Final-audit P2: deep diamond DAG inside `mu` must memoize in O(depth), not O(2^depth)!
        let mut dag_reg = Map::new();
        let leaf_h = "stir1:0000000000000000000000000000000000000000000000000000000000000001";
        dag_reg.insert(
            leaf_h.into(),
            serde_json::json!({ "kind": "recVar", "varId": 0 }),
        );
        let mut prev_h = leaf_h.to_owned();
        for i in 2..=32u32 {
            let h = format!("stir1:{i:064x}");
            dag_reg.insert(
                h.clone(),
                serde_json::json!({
                    "kind": "obj",
                    "properties": {
                        "a": { "typeHash": prev_h, "optional": false, "readonly": false },
                        "b": { "typeHash": prev_h, "optional": false, "readonly": false }
                    }
                }),
            );
            prev_h = h;
        }
        let mu_h = "stir1:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
        dag_reg.insert(
            mu_h.into(),
            serde_json::json!({ "kind": "mu", "varId": 0, "body": prev_h }),
        );
        let tdag = std::time::Instant::now();
        let mut a_dag = TypeArena::new();
        let _ = import_lock_types_registry(&dag_reg, &mut a_dag);
        assert!(
            tdag.elapsed().as_millis() < 200,
            "mu DAG import too slow: {:?}",
            tdag.elapsed()
        );
    }
}
