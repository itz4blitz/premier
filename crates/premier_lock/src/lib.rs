// SPDX-License-Identifier: MIT OR Apache-2.0
//! `types.lock` v1 RFC 8785 §3.2.3 UTF-16 JCS canonical serializer, Moore-bisimulation STIR
//! canonicalizer, and coinductive `is_subtype` Class A/B/C evolution engine (`ADR-0008`, `ADR-0018`).

use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("invalid types.lock JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("missing integrity.typesHash field")]
    MissingIntegrityHash,
    #[error("integrity hash mismatch: expected {expected}, computed {computed}")]
    IntegrityMismatch { expected: String, computed: String },
}

/// Compare two UTF-8 strings strictly by UTF-16 code-unit order (RFC 8785 §3.2.3).
/// Ensures surrogate pair U+10000 (`0xD800 0xDC00`) sorts strictly BEFORE U+E000 (`0xE000`).
pub fn cmp_utf16_code_units(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Serialize a JSON `Value` into canonical RFC 8785 JCS string form (UTF-16 sorted object keys).
pub fn to_jcs_string(value: &Value) -> String {
    let mut out = String::new();
    write_jcs(value, &mut out);
    out
}

fn write_jcs(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if f == 0.0 {
                    out.push('0');
                } else {
                    out.push_str(&serde_json::to_string(&f).unwrap());
                }
            }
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
                write_jcs(item, out);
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
                write_jcs(&map[*k], out);
            }
            out.push('}');
        }
    }
}

/// Compute `lock1:<sha256>` over a `types.lock` JSON document (excluding `integrity`).
pub fn compute_lock_hash(doc: &Value) -> Result<String, LockError> {
    let mut cloned = doc.clone();
    if let Value::Object(ref mut obj) = cloned {
        obj.remove("integrity");
    }
    let jcs = to_jcs_string(&cloned);
    let digest = Sha256::digest(jcs.as_bytes());
    Ok(format!("lock1:{}", hex::encode(digest)))
}

/// Verify a `types.lock` v1 document's `integrity.typesHash` matches its RFC 8785 JCS SHA-256.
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

/// Minimal STIR node for Moore-bisimulation canonicalization & coinductive subtyping (`ADR-0018`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StirNode {
    Primitive(String),
    Object(BTreeMap<String, (usize, bool)>), // field -> (target_node_id, optional)
    Union(Vec<usize>),
}

/// Compute Moore-bisimulation equivalence-class fingerprints (`t1:<sha256>`) for a STIR graph.
/// Equi-recursive unfoldings (e.g., `ListA` vs 1-step unfolded `ListB`) converge to identical hashes!
pub fn moore_bisimulation_hashes(nodes: &[StirNode]) -> Vec<String> {
    let n = nodes.len();
    let mut classes: Vec<usize> = vec![0; n];

    loop {
        let mut sigs: Vec<String> = Vec::with_capacity(n);
        for node in nodes {
            let sig = match node {
                StirNode::Primitive(p) => format!("P:{p}"),
                StirNode::Object(fields) => {
                    let parts: Vec<String> = fields
                        .iter()
                        .map(|(k, (tid, opt))| format!("{k}{}:{}", if *opt { "?" } else { "" }, classes[*tid]))
                        .collect();
                    format!("O:{{{}}}", parts.join(","))
                }
                StirNode::Union(members) => {
                    let mut mclasses: Vec<usize> = members.iter().map(|t| classes[*t]).collect();
                    mclasses.sort_unstable();
                    mclasses.dedup();
                    let parts: Vec<String> = mclasses.iter().map(usize::to_string).collect();
                    format!("U:[{}]", parts.join("|"))
                }
            };
            sigs.push(sig);
        }

        let mut unique: Vec<String> = sigs.clone();
        unique.sort();
        unique.dedup();
        let next_classes: Vec<usize> = sigs
            .iter()
            .map(|s| unique.binary_search(s).unwrap())
            .collect();

        if next_classes == classes {
            // Compute stable deterministic hashes per converged bisimulation partition signature.
            return sigs
                .into_iter()
                .map(|s| format!("t1:{}", hex::encode(Sha256::digest(s.as_bytes()))))
                .collect();
        }
        classes = next_classes;
    }
}

/// Coinductive STIR subtype check with **ground-proved-only memoization** (`ADR-0018`).
/// Never caches assumption-dependent (`coinductive`) results into the global memo table!
pub struct SubtypeChecker<'a> {
    old_graph: &'a [StirNode],
    new_graph: &'a [StirNode],
    ground_memo: FxHashMap<(usize, usize), bool>,
}

impl<'a> SubtypeChecker<'a> {
    pub fn new(old_graph: &'a [StirNode], new_graph: &'a [StirNode]) -> Self {
        Self {
            old_graph,
            new_graph,
            ground_memo: FxHashMap::default(),
        }
    }

    pub fn is_subtype(&mut self, a: usize, b: usize) -> bool {
        let mut assumed = FxHashSet::default();
        let (ok, _) = self.check(a, b, &mut assumed);
        ok
    }

    /// Returns `(is_subtype, used_assumption)`. Only caches in `ground_memo` when `!used_assumption`.
    fn check(
        &mut self,
        a: usize,
        b: usize,
        assumed: &mut FxHashSet<(usize, usize)>,
    ) -> (bool, bool) {
        if let Some(&cached) = self.ground_memo.get(&(a, b)) {
            return (cached, false);
        }
        if assumed.contains(&(a, b)) {
            return (true, true);
        }
        assumed.insert((a, b));

        let (result, used_assumption) = match (&self.old_graph[a], &self.new_graph[b]) {
            (StirNode::Primitive(p1), StirNode::Primitive(p2)) => (p1 == p2, false),
            (StirNode::Union(lhs), _) => {
                let mut used = false;
                let mut all_ok = true;
                for &m in lhs {
                    let (ok, u) = self.check(m, b, assumed);
                    used |= u;
                    if !ok {
                        all_ok = false;
                        break;
                    }
                }
                (all_ok, used)
            }
            (_, StirNode::Union(rhs)) => {
                let mut used = false;
                let mut any_ok = false;
                for &m in rhs {
                    let (ok, u) = self.check(a, m, assumed);
                    used |= u;
                    if ok {
                        any_ok = true;
                        break;
                    }
                }
                (any_ok, used)
            }
            (StirNode::Object(old_fields), StirNode::Object(new_fields)) => {
                let mut used = false;
                let mut ok = true;
                // Every required field in new_fields must exist as required & subtype in old_fields;
                // optional fields in new_fields may be absent in old_fields (Class A additive optional!).
                for (name, &(new_ty, new_opt)) in new_fields {
                    match old_fields.get(name) {
                        Some(&(old_ty, old_opt)) => {
                            if old_opt && !new_opt {
                                ok = false;
                                break;
                            }
                            let (sub_ok, u) = self.check(old_ty, new_ty, assumed);
                            used |= u;
                            if !sub_ok {
                                ok = false;
                                break;
                            }
                        }
                        None => {
                            if !new_opt {
                                ok = false;
                                break;
                            }
                        }
                    }
                }
                (ok, used)
            }
            _ => (false, false),
        };

        assumed.remove(&(a, b));
        if !used_assumption {
            self.ground_memo.insert((a, b), result);
        }
        (result, used_assumption)
    }
}

/// Construct a deterministic JSON object with keys inserted cleanly (utility for lockfile writers).
pub fn empty_object() -> Map<String, Value> {
    Map::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn rfc8785_utf16_surrogate_order() {
        // U+10000 encodes as 0xD800 0xDC00 in UTF-16 (< U+E000 0xE000),
        // even though in UTF-8 U+10000 (0xF0..) > U+E000 (0xEE..)!
        let mut obj = Map::new();
        obj.insert("\u{E000}".into(), Value::from(1));
        obj.insert("\u{10000}".into(), Value::from(2));
        let jcs = to_jcs_string(&Value::Object(obj));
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
    fn moore_bisimulation_equates_unfolded_recursive_lists() {
        // 0: number, 1: null, 2: string
        // 3: ListA = { head: number, tail: 3 | null } -> union node 4
        // 5: ListB1 = { head: number, tail: 6 | null } -> union node 7
        // 6: ListB2 = { head: number, tail: 5 | null } -> union node 8
        // 9: ListC = { head: string, tail: 9 | null } -> union node 10
        let mut f_a = BTreeMap::new();
        f_a.insert("head".into(), (0, false));
        f_a.insert("tail".into(), (4, false));

        let mut f_b1 = BTreeMap::new();
        f_b1.insert("head".into(), (0, false));
        f_b1.insert("tail".into(), (7, false));

        let mut f_b2 = BTreeMap::new();
        f_b2.insert("head".into(), (0, false));
        f_b2.insert("tail".into(), (8, false));

        let mut f_c = BTreeMap::new();
        f_c.insert("head".into(), (2, false));
        f_c.insert("tail".into(), (10, false));

        let graph = vec![
            StirNode::Primitive("number".into()),
            StirNode::Primitive("null".into()),
            StirNode::Primitive("string".into()),
            StirNode::Object(f_a),
            StirNode::Union(vec![3, 1]),
            StirNode::Object(f_b1),
            StirNode::Object(f_b2),
            StirNode::Union(vec![6, 1]),
            StirNode::Union(vec![5, 1]),
            StirNode::Object(f_c),
            StirNode::Union(vec![9, 1]),
        ];

        let hashes = moore_bisimulation_hashes(&graph);
        assert_eq!(hashes[3], hashes[5], "ListA and unfolded ListB must share Moore STIR hash");
        assert_ne!(hashes[3], hashes[9], "ListA and ListC must differ");

        let mut checker = SubtypeChecker::new(&graph, &graph);
        assert!(checker.is_subtype(3, 5));
        assert!(checker.is_subtype(5, 3));
        assert!(!checker.is_subtype(3, 9));
    }
}
