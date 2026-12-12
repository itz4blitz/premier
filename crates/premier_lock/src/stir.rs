// SPDX-License-Identifier: MIT OR Apache-2.0
//! Equi-recursive Structural Type IR (`PremierTypeIR` / STIR), Moore partition refinement +
//! Tarjan SCC canonical hashing (`stir1:`), coinductive `is_subtype` with speculative
//! `AssumptionTrail` backtracking & ground-only global memoization, and `Storable`/`Wire`
//! kind predicates (`ADR-0018`, `ADR-0008`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;

/// Compact arena handle. Cycles are represented natively via placeholder allocation + `patch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct TypeId(pub u32);

/// Canonical 32-byte SHA-256 STIR digest (`premier:stir:v1:` domain-separated).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct StirHash(pub [u8; 32]);

impl StirHash {
    pub fn to_prefixed_hex(&self) -> String {
        let mut s = String::with_capacity(6 + 64);
        s.push_str("stir1:");
        for b in self.0 {
            let _ = write!(&mut s, "{b:02x}");
        }
        s
    }

    pub fn from_bytes(domain_payload: &[u8]) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(b"premier:stir:v1:");
        hasher.update(domain_payload);
        let out = hasher.finalize();
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&out);
        Self(arr)
    }
}

/// Canonical IEEE-754 finite number literal (`-0.0` normalized to `+0.0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct CanonicalF64(u64);

impl CanonicalF64 {
    pub fn new(v: f64) -> Option<Self> {
        if !v.is_finite() {
            return None;
        }
        let normalized = if v == 0.0 { 0.0_f64 } else { v };
        Some(Self(normalized.to_bits()))
    }

    pub fn to_f64(self) -> f64 {
        f64::from_bits(self.0)
    }

    pub fn to_bits(self) -> u64 {
        self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(u8)]
pub enum PrimitiveKind {
    Null = 1,
    Undefined = 2,
    Void = 3,
    Boolean = 4,
    Number = 5,
    BigInt = 6,
    String = 7,
    Symbol = 8,
}

impl PrimitiveKind {
    pub fn as_lock_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Undefined => "undefined",
            Self::Void => "void",
            Self::Boolean => "boolean",
            Self::Number => "number",
            Self::BigInt => "bigint",
            Self::String => "string",
            Self::Symbol => "symbol",
        }
    }

    pub fn from_lock_str(s: &str) -> Option<Self> {
        Some(match s {
            "null" => Self::Null,
            "undefined" => Self::Undefined,
            "void" => Self::Void,
            "boolean" => Self::Boolean,
            "number" => Self::Number,
            "bigint" => Self::BigInt,
            "string" => Self::String,
            "symbol" => Self::Symbol,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum LiteralValue {
    Bool(bool),
    Number(CanonicalF64),
    BigInt(Box<str>),
    String(Box<str>),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BuiltinType {
    Date,
    RegExp,
    Uint8Array,
    ArrayBuffer,
    Url,
    Error,
    Map { key: TypeId, value: TypeId },
    Set { elem: TypeId },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TupleElem {
    pub label: Option<Box<str>>,
    pub ty: TypeId,
    pub optional: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TupleShape {
    pub prefix: Box<[TupleElem]>,
    pub rest: Option<TypeId>,
    pub suffix: Box<[TupleElem]>,
    pub readonly: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PropSpec {
    pub name: Box<str>,
    pub ty: TypeId,
    pub required: bool,
    pub readonly: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ObjectShape {
    /// ALWAYS sorted strictly by UTF-8 byte order of `PropSpec::name`.
    pub props: Box<[PropSpec]>,
    pub string_index: Option<TypeId>,
    pub number_index: Option<TypeId>,
    pub exact: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ParamSpec {
    pub name: Option<Box<str>>,
    pub ty: TypeId,
    pub optional: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FunctionSig {
    pub params: Box<[ParamSpec]>,
    pub rest_param: Option<TypeId>,
    pub ret: TypeId,
    pub is_async: bool,
}

/// 8 nominal brand kinds tracked structurally-opaque in `is_subtype` (ADR-0018 §2.1).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BrandedType {
    Secret(TypeId),
    SecretRef(Box<str>),
    Redacted(TypeId),
    InternalDurableRef(TypeId),
    SealedRef(TypeId),
    DurableDisposable(TypeId),
    RegisteredError { tag: Box<str>, payload: TypeId },
    Nominal { brand_id: Box<str>, inner: TypeId },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeParamInfo {
    pub name: Box<str>,
    pub index: u32,
    pub constraint: Option<TypeId>,
    pub default: Option<TypeId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum PoisonReason {
    UnresolvedSymbol,
    CorsaIpcError,
    UnsupportedConstruct,
    CircularAlias,
    InvalidTypeArgument,
}

/// Exact 16-variant `PremierTypeIR` node (ADR-0003 / ADR-0018 §2.1).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TypeNode {
    Never,
    Unknown,
    Any,
    Poison(PoisonReason),
    Primitive(PrimitiveKind),
    Literal(LiteralValue),
    Builtin(BuiltinType),
    Array { elem: TypeId, readonly: bool },
    Tuple(TupleShape),
    Object(ObjectShape),
    Union(Box<[TypeId]>),
    Intersection(Box<[TypeId]>),
    Function(FunctionSig),
    Promise(TypeId),
    Brand(BrandedType),
    TypeParam(TypeParamInfo),
}

/// Interned arena for `PremierTypeIR` graphs, supporting cyclic types via placeholder backpatching.
#[derive(Debug, Default, Clone)]
pub struct TypeArena {
    nodes: Vec<TypeNode>,
    intern: HashMap<TypeNode, TypeId>,
    /// Placeholders allocated via `alloc_placeholder` and not yet patched; unions/intersections
    /// MUST NOT treat active placeholders as absorbing `Poison` or drop siblings like `null`!
    placeholders: HashSet<TypeId>,
}

impl TypeArena {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, id: TypeId) -> &TypeNode {
        &self.nodes[id.0 as usize]
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    /// Allocate a placeholder slot for a recursive type; MUST be patched before hashing/subtyping.
    pub fn alloc_placeholder(&mut self) -> TypeId {
        let id = TypeId(self.nodes.len() as u32);
        self.nodes
            .push(TypeNode::Poison(PoisonReason::CircularAlias));
        self.placeholders.insert(id);
        id
    }

    /// Backpatch a placeholder allocated by `alloc_placeholder`.
    pub fn patch(&mut self, id: TypeId, node: TypeNode) {
        self.placeholders.remove(&id);
        let normalized = self.normalize_node(node);
        self.nodes[id.0 as usize] = normalized;
    }

    pub fn is_placeholder(&self, id: TypeId) -> bool {
        self.placeholders.contains(&id)
    }

    pub fn intern(&mut self, node: TypeNode) -> TypeId {
        let normalized = self.normalize_node(node);
        if let Some(&existing) = self.intern.get(&normalized) {
            return existing;
        }
        let id = TypeId(self.nodes.len() as u32);
        self.nodes.push(normalized.clone());
        self.intern.insert(normalized, id);
        id
    }

    pub fn never(&mut self) -> TypeId {
        self.intern(TypeNode::Never)
    }
    pub fn unknown(&mut self) -> TypeId {
        self.intern(TypeNode::Unknown)
    }
    pub fn any(&mut self) -> TypeId {
        self.intern(TypeNode::Any)
    }
    pub fn prim(&mut self, p: PrimitiveKind) -> TypeId {
        self.intern(TypeNode::Primitive(p))
    }

    pub fn object(&mut self, mut props: Vec<PropSpec>, exact: bool) -> TypeId {
        props.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
        props.dedup_by(|a, b| a.name == b.name);
        self.intern(TypeNode::Object(ObjectShape {
            props: props.into_boxed_slice(),
            string_index: None,
            number_index: None,
            exact,
        }))
    }

    pub fn union(&mut self, members: Vec<TypeId>) -> TypeId {
        let mut flat = Vec::new();
        let mut has_unknown = false;
        let mut poison_id = None;
        for m in members {
            // P1-1: active forward/recursive placeholders are NOT resolved yet — keep them in `flat`
            // alongside siblings like `null` instead of absorbing and dropping siblings!
            if self.placeholders.contains(&m) {
                flat.push(m);
                continue;
            }
            match self.nodes[m.0 as usize].clone() {
                TypeNode::Never => {}
                TypeNode::Poison(_) => {
                    if poison_id.is_none() {
                        poison_id = Some(m);
                    }
                }
                TypeNode::Unknown => has_unknown = true,
                TypeNode::Union(sub) => flat.extend(sub.iter().copied()),
                _ => flat.push(m),
            }
        }
        // Fail closed: Poison is absorbing over Unknown so unresolved types are never hidden by `| unknown`!
        if let Some(p) = poison_id {
            return p;
        }
        if has_unknown {
            return self.unknown();
        }
        flat.sort();
        flat.dedup();
        // `true | false` -> `boolean`
        let has_true = flat.iter().any(|&id| {
            matches!(
                self.nodes[id.0 as usize],
                TypeNode::Literal(LiteralValue::Bool(true))
            )
        });
        let has_false = flat.iter().any(|&id| {
            matches!(
                self.nodes[id.0 as usize],
                TypeNode::Literal(LiteralValue::Bool(false))
            )
        });
        if has_true && has_false {
            flat.retain(|&id| {
                !matches!(
                    self.nodes[id.0 as usize],
                    TypeNode::Literal(LiteralValue::Bool(_))
                )
            });
            let b = self.prim(PrimitiveKind::Boolean);
            if !flat.contains(&b) {
                flat.push(b);
                flat.sort();
            }
        }
        match flat.len() {
            0 => self.never(),
            1 => flat[0],
            _ => self.intern(TypeNode::Union(flat.into_boxed_slice())),
        }
    }

    pub fn intersection(&mut self, members: Vec<TypeId>) -> TypeId {
        let mut flat = Vec::new();
        let mut has_never = false;
        let mut poison_id = None;
        for m in members {
            if self.placeholders.contains(&m) {
                flat.push(m);
                continue;
            }
            match self.nodes[m.0 as usize].clone() {
                TypeNode::Unknown => {}
                TypeNode::Poison(_) => {
                    if poison_id.is_none() {
                        poison_id = Some(m);
                    }
                }
                TypeNode::Never => has_never = true,
                TypeNode::Intersection(sub) => flat.extend(sub.iter().copied()),
                _ => flat.push(m),
            }
        }
        if let Some(p) = poison_id {
            return p;
        }
        if has_never {
            return self.never();
        }
        flat.sort();
        flat.dedup();
        match flat.len() {
            0 => self.unknown(),
            1 => flat[0],
            _ => self.intern(TypeNode::Intersection(flat.into_boxed_slice())),
        }
    }

    fn normalize_node(&self, node: TypeNode) -> TypeNode {
        match node {
            TypeNode::Object(mut obj) => {
                let mut props = obj.props.into_vec();
                props.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
                obj.props = props.into_boxed_slice();
                TypeNode::Object(obj)
            }
            other => other,
        }
    }
}

// ============================================================================
// Equi-Recursive Canonical Hashing: Moore Partition Refinement + Tarjan SCC
// ============================================================================

/// Local structural signature of a `TypeNode` ignoring outgoing `TypeId` targets.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum LocalSig {
    Never,
    Unknown,
    Any,
    Poison(PoisonReason),
    Primitive(PrimitiveKind),
    Literal(LiteralValue),
    BuiltinSimple(u8),
    BuiltinMap,
    BuiltinSet,
    Array(bool),
    Tuple {
        prefix: Vec<(Option<String>, bool)>,
        has_rest: bool,
        suffix: Vec<(Option<String>, bool)>,
        readonly: bool,
    },
    Object {
        props: Vec<(String, bool, bool)>,
        has_str_idx: bool,
        has_num_idx: bool,
        exact: bool,
    },
    Union,
    Intersection,
    Function {
        params: Vec<(Option<String>, bool)>,
        has_rest: bool,
        is_async: bool,
    },
    Promise,
    BrandSimple(u8, String),
    TypeParam {
        name: String,
        index: u32,
        has_constraint: bool,
        has_default: bool,
    },
}

fn local_sig(node: &TypeNode) -> LocalSig {
    match node {
        TypeNode::Never => LocalSig::Never,
        TypeNode::Unknown => LocalSig::Unknown,
        TypeNode::Any => LocalSig::Any,
        TypeNode::Poison(r) => LocalSig::Poison(r.clone()),
        TypeNode::Primitive(p) => LocalSig::Primitive(*p),
        TypeNode::Literal(l) => LocalSig::Literal(l.clone()),
        TypeNode::Builtin(b) => match b {
            BuiltinType::Date => LocalSig::BuiltinSimple(1),
            BuiltinType::RegExp => LocalSig::BuiltinSimple(2),
            BuiltinType::Uint8Array => LocalSig::BuiltinSimple(3),
            BuiltinType::ArrayBuffer => LocalSig::BuiltinSimple(4),
            BuiltinType::Url => LocalSig::BuiltinSimple(5),
            BuiltinType::Error => LocalSig::BuiltinSimple(6),
            BuiltinType::Map { .. } => LocalSig::BuiltinMap,
            BuiltinType::Set { .. } => LocalSig::BuiltinSet,
        },
        TypeNode::Array { readonly, .. } => LocalSig::Array(*readonly),
        TypeNode::Tuple(t) => LocalSig::Tuple {
            prefix: t
                .prefix
                .iter()
                .map(|e| (e.label.as_deref().map(str::to_owned), e.optional))
                .collect(),
            has_rest: t.rest.is_some(),
            suffix: t
                .suffix
                .iter()
                .map(|e| (e.label.as_deref().map(str::to_owned), e.optional))
                .collect(),
            readonly: t.readonly,
        },
        TypeNode::Object(o) => LocalSig::Object {
            props: o
                .props
                .iter()
                .map(|p| (p.name.to_string(), p.required, p.readonly))
                .collect(),
            has_str_idx: o.string_index.is_some(),
            has_num_idx: o.number_index.is_some(),
            exact: o.exact,
        },
        TypeNode::Union(_) => LocalSig::Union,
        TypeNode::Intersection(_) => LocalSig::Intersection,
        TypeNode::Function(f) => LocalSig::Function {
            params: f
                .params
                .iter()
                .map(|p| (p.name.as_deref().map(str::to_owned), p.optional))
                .collect(),
            has_rest: f.rest_param.is_some(),
            is_async: f.is_async,
        },
        TypeNode::Promise(_) => LocalSig::Promise,
        TypeNode::Brand(b) => match b {
            BrandedType::Secret(_) => LocalSig::BrandSimple(1, String::new()),
            BrandedType::SecretRef(k) => LocalSig::BrandSimple(2, k.to_string()),
            BrandedType::Redacted(_) => LocalSig::BrandSimple(3, String::new()),
            BrandedType::InternalDurableRef(_) => LocalSig::BrandSimple(4, String::new()),
            BrandedType::SealedRef(_) => LocalSig::BrandSimple(5, String::new()),
            BrandedType::DurableDisposable(_) => LocalSig::BrandSimple(6, String::new()),
            BrandedType::RegisteredError { tag, .. } => LocalSig::BrandSimple(7, tag.to_string()),
            BrandedType::Nominal { brand_id, .. } => LocalSig::BrandSimple(8, brand_id.to_string()),
        },
        TypeNode::TypeParam(tp) => LocalSig::TypeParam {
            name: tp.name.to_string(),
            index: tp.index,
            has_constraint: tp.constraint.is_some(),
            has_default: tp.default.is_some(),
        },
    }
}

fn outgoing_edges(node: &TypeNode) -> Vec<TypeId> {
    let mut out = Vec::new();
    match node {
        TypeNode::Never
        | TypeNode::Unknown
        | TypeNode::Any
        | TypeNode::Poison(_)
        | TypeNode::Primitive(_)
        | TypeNode::Literal(_) => {}
        TypeNode::Builtin(b) => match b {
            BuiltinType::Map { key, value } => {
                out.push(*key);
                out.push(*value);
            }
            BuiltinType::Set { elem } => out.push(*elem),
            _ => {}
        },
        TypeNode::Array { elem, .. } => out.push(*elem),
        TypeNode::Tuple(t) => {
            for e in t.prefix.iter() {
                out.push(e.ty);
            }
            if let Some(r) = t.rest {
                out.push(r);
            }
            for e in t.suffix.iter() {
                out.push(e.ty);
            }
        }
        TypeNode::Object(o) => {
            for p in o.props.iter() {
                out.push(p.ty);
            }
            if let Some(s) = o.string_index {
                out.push(s);
            }
            if let Some(n) = o.number_index {
                out.push(n);
            }
        }
        TypeNode::Union(m) | TypeNode::Intersection(m) => out.extend(m.iter().copied()),
        TypeNode::Function(f) => {
            for p in f.params.iter() {
                out.push(p.ty);
            }
            if let Some(r) = f.rest_param {
                out.push(r);
            }
            out.push(f.ret);
        }
        TypeNode::Promise(inner) => out.push(*inner),
        TypeNode::Brand(b) => match b {
            BrandedType::Secret(t)
            | BrandedType::Redacted(t)
            | BrandedType::InternalDurableRef(t)
            | BrandedType::SealedRef(t)
            | BrandedType::DurableDisposable(t)
            | BrandedType::RegisteredError { payload: t, .. }
            | BrandedType::Nominal { inner: t, .. } => out.push(*t),
            BrandedType::SecretRef(_) => {}
        },
        TypeNode::TypeParam(tp) => {
            if let Some(c) = tp.constraint {
                out.push(c);
            }
            if let Some(d) = tp.default {
                out.push(d);
            }
        }
    }
    out
}

fn is_unordered_node(node: &TypeNode) -> bool {
    matches!(node, TypeNode::Union(_) | TypeNode::Intersection(_))
}

/// Output of canonical STIR lowering: root hash plus all reachable `LockStirNode` JSON objects.
#[derive(Debug, Clone)]
pub struct CanonicalStirResult {
    pub root_hash: StirHash,
    pub registry: BTreeMap<String, Value>,
}

/// Compute canonical equi-recursive STIR hash + reachable `types.lock` v1 `LockStirNode` entries
/// using Moore Partition Refinement + Tarjan's SCC + De Bruijn μ-binders (`ADR-0018 §2.1`).
pub fn canonicalize_stir(arena: &TypeArena, root: TypeId) -> CanonicalStirResult {
    // 1. Collect reachable subgraph from `root`.
    let mut reachable: Vec<TypeId> = Vec::new();
    let mut seen: HashSet<TypeId> = HashSet::new();
    let mut stack = vec![root];
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        reachable.push(id);
        for child in outgoing_edges(arena.get(id)) {
            if !seen.contains(&child) {
                stack.push(child);
            }
        }
    }

    // 2. Initial partition by `LocalSig`.
    let mut sig_to_class: BTreeMap<LocalSig, usize> = BTreeMap::new();
    let mut class_of: HashMap<TypeId, usize> = HashMap::new();
    for &id in &reachable {
        let sig = local_sig(arena.get(id));
        let next = sig_to_class.len();
        let c = *sig_to_class.entry(sig).or_insert(next);
        class_of.insert(id, c);
    }

    // 3. Moore Partition Refinement until fixpoint.
    // Collapses unrolled cycles (`A = { x: number, next?: A }` and
    // `B = { x: number, next?: { x: number, next?: B } }`) into one equivalence class!
    loop {
        let mut next_keys: BTreeMap<(usize, Vec<usize>), usize> = BTreeMap::new();
        let mut next_class: HashMap<TypeId, usize> = HashMap::new();
        let prev_count = class_of.values().copied().collect::<HashSet<_>>().len();
        for &id in &reachable {
            let cur = class_of[&id];
            let node = arena.get(id);
            let mut child_classes: Vec<usize> = outgoing_edges(node)
                .into_iter()
                .map(|c| class_of[&c])
                .collect();
            if is_unordered_node(node) {
                child_classes.sort_unstable();
                child_classes.dedup();
            }
            let key = (cur, child_classes);
            let nxt_id = next_keys.len();
            let c = *next_keys.entry(key).or_insert(nxt_id);
            next_class.insert(id, c);
        }
        let new_count = next_keys.len();
        class_of = next_class;
        if new_count == prev_count {
            break;
        }
    }

    // Build quotient DFA: one representative `TypeId` per equivalence class.
    let num_classes = class_of.values().copied().max().map_or(0, |m| m + 1);
    let mut rep_of_class: Vec<TypeId> = vec![root; num_classes];
    let mut rep_set = vec![false; num_classes];
    for &id in &reachable {
        let c = class_of[&id];
        if !rep_set[c] {
            rep_of_class[c] = id;
            rep_set[c] = true;
        }
    }

    // 4. Tarjan's SCC on quotient graph (topological post-order: leaves first).
    struct Tarjan<'a> {
        arena: &'a TypeArena,
        class_of: &'a HashMap<TypeId, usize>,
        rep_of_class: &'a [TypeId],
        index: usize,
        indices: Vec<Option<usize>>,
        lowlink: Vec<usize>,
        on_stack: Vec<bool>,
        stack: Vec<usize>,
        sccs: Vec<Vec<usize>>,
    }
    impl Tarjan<'_> {
        fn strongconnect(&mut self, v: usize) {
            self.indices[v] = Some(self.index);
            self.lowlink[v] = self.index;
            self.index += 1;
            self.stack.push(v);
            self.on_stack[v] = true;

            let rep = self.rep_of_class[v];
            let mut succs: Vec<usize> = outgoing_edges(self.arena.get(rep))
                .into_iter()
                .map(|t| self.class_of[&t])
                .collect();
            succs.sort_unstable();
            succs.dedup();
            for w in succs {
                if self.indices[w].is_none() {
                    self.strongconnect(w);
                    self.lowlink[v] = self.lowlink[v].min(self.lowlink[w]);
                } else if self.on_stack[w] {
                    self.lowlink[v] = self.lowlink[v].min(self.indices[w].unwrap());
                }
            }

            if self.lowlink[v] == self.indices[v].unwrap() {
                let mut scc = Vec::new();
                while let Some(w) = self.stack.pop() {
                    self.on_stack[w] = false;
                    scc.push(w);
                    if w == v {
                        break;
                    }
                }
                self.sccs.push(scc);
            }
        }
    }

    let mut tarjan = Tarjan {
        arena,
        class_of: &class_of,
        rep_of_class: &rep_of_class,
        index: 0,
        indices: vec![None; num_classes],
        lowlink: vec![0; num_classes],
        on_stack: vec![false; num_classes],
        stack: Vec::new(),
        sccs: Vec::new(),
    };
    let root_class = class_of[&root];
    tarjan.strongconnect(root_class);

    // 5. Emit canonical `LockStirNode` JSON + `StirHash` bottom-up across SCCs.
    let mut class_hash: HashMap<usize, StirHash> = HashMap::new();
    let mut registry: BTreeMap<String, Value> = BTreeMap::new();

    for scc in &tarjan.sccs {
        let is_cyclic = scc.len() > 1 || {
            let c = scc[0];
            outgoing_edges(arena.get(rep_of_class[c]))
                .iter()
                .any(|t| class_of[t] == c)
        };
        if !is_cyclic {
            let c = scc[0];
            let (h, _) = emit_class_node(
                arena,
                &class_of,
                &rep_of_class,
                c,
                &class_hash,
                &mut Vec::new(),
                &mut registry,
            );
            class_hash.insert(c, h);
        } else if scc.len() == 1 {
            // Single-class self-loop (e.g. `Node = { x: number, next?: Node }`): exact O(1) `mu`/`recVar`.
            let c = scc[0];
            let mut mu_stack = Vec::new();
            let (h, _) = emit_class_node(
                arena,
                &class_of,
                &rep_of_class,
                c,
                &class_hash,
                &mut mu_stack,
                &mut registry,
            );
            class_hash.insert(c, h);
        } else {
            // P1-5: Mutual recursion SCC (`k > 1`, e.g. `Node <-> Edge` or `K_6`/`K_12`):
            // Compute exact canonical Moore-quotient DFA `StirHash` for each class in O(k * (V + E))
            // via deterministic BFS rooted at each class, then emit ONE shared `LockStirNode` per
            // class with intra-SCC edges referencing their canonical `stir1:` hashes directly!
            // Zero exponential blowup, zero `any` truncation, 100% bisimulation-invariant!
            let scc_set: HashSet<usize> = scc.iter().copied().collect();
            let mut scc_hashes: HashMap<usize, StirHash> = HashMap::with_capacity(scc.len());
            for &entry in scc {
                let h = hash_quotient_scc_entry(
                    arena,
                    &class_of,
                    &rep_of_class,
                    entry,
                    &scc_set,
                    &class_hash,
                );
                scc_hashes.insert(entry, h);
            }
            for (&c, &h) in &scc_hashes {
                class_hash.insert(c, h);
            }
            // Now emit the single canonical `LockStirNode` for every class in the SCC under its hash.
            for &c in scc {
                let node_val = build_lock_node_json(
                    arena,
                    &class_of,
                    &rep_of_class,
                    c,
                    &class_hash,
                    &mut registry,
                );
                let h = scc_hashes[&c];
                registry.entry(h.to_prefixed_hex()).or_insert(node_val);
            }
        }
    }

    let root_hash = class_hash[&root_class];
    // Garbage-collect unreachable registry entries (keep only hashes reachable from `root_hash`).
    let gc_registry = gc_stir_registry(&registry, &root_hash.to_prefixed_hex());
    CanonicalStirResult {
        root_hash,
        registry: gc_registry,
    }
}

/// Deterministic `O(V + E)` canonical hash of a minimal Moore-quotient DFA rooted at `entry`
/// within a cyclic SCC (`scc_set`), using already-resolved hashes for all external SCC edges.
fn hash_quotient_scc_entry(
    arena: &TypeArena,
    class_of: &HashMap<TypeId, usize>,
    rep_of_class: &[TypeId],
    entry: usize,
    scc_set: &HashSet<usize>,
    external_resolved: &HashMap<usize, StirHash>,
) -> StirHash {
    let mut local_id: HashMap<usize, usize> = HashMap::new();
    let mut order: Vec<usize> = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    local_id.insert(entry, 0);
    order.push(entry);
    queue.push_back(entry);

    let child_sort_key = |c: usize| -> (LocalSig, Vec<String>) {
        let rep = rep_of_class[c];
        let mut ext: Vec<String> = outgoing_edges(arena.get(rep))
            .into_iter()
            .filter_map(|t| {
                let dc = class_of[&t];
                external_resolved.get(&dc).map(StirHash::to_prefixed_hex)
            })
            .collect();
        ext.sort();
        (local_sig(arena.get(rep)), ext)
    };

    while let Some(c) = queue.pop_front() {
        let node = arena.get(rep_of_class[c]);
        let mut children: Vec<usize> = outgoing_edges(node)
            .into_iter()
            .map(|t| class_of[&t])
            .collect();
        if is_unordered_node(node) {
            children.sort_by_key(|&ch| child_sort_key(ch));
            children.dedup();
        }
        for ch in children {
            if scc_set.contains(&ch) && !local_id.contains_key(&ch) {
                let id = order.len();
                local_id.insert(ch, id);
                order.push(ch);
                queue.push_back(ch);
            }
        }
    }

    let mut enc = String::from("scc:");
    for (idx, &c) in order.iter().enumerate() {
        let node = arena.get(rep_of_class[c]);
        let _ = write!(&mut enc, "#{idx}:{:?}[", local_sig(node));
        let mut edge_tokens: Vec<String> = outgoing_edges(node)
            .into_iter()
            .map(|t| {
                let dc = class_of[&t];
                if let Some(&lid) = local_id.get(&dc) {
                    format!("@{lid}")
                } else if let Some(ext) = external_resolved.get(&dc) {
                    ext.to_prefixed_hex()
                } else {
                    "ext?".to_owned()
                }
            })
            .collect();
        if is_unordered_node(node) {
            edge_tokens.sort();
            edge_tokens.dedup();
        }
        enc.push_str(&edge_tokens.join(","));
        enc.push_str("];");
    }
    StirHash::from_bytes(enc.as_bytes())
}

/// Build a schema-valid `LockStirNode` JSON object for class `c` when ALL outgoing target classes
/// already have entries in `resolved`.
fn build_lock_node_json(
    arena: &TypeArena,
    class_of: &HashMap<TypeId, usize>,
    rep_of_class: &[TypeId],
    class: usize,
    resolved: &HashMap<usize, StirHash>,
    registry: &mut BTreeMap<String, Value>,
) -> Value {
    let rep = rep_of_class[class];
    let node = arena.get(rep);
    let edge_hex = |tid: TypeId| -> String { resolved[&class_of[&tid]].to_prefixed_hex() };
    match node {
        TypeNode::Never => json!({ "kind": "never" }),
        TypeNode::Unknown => json!({ "kind": "unknown" }),
        TypeNode::Any | TypeNode::Poison(_) => json!({ "kind": "any" }),
        TypeNode::Primitive(p) => json!({ "kind": "prim", "name": p.as_lock_str() }),
        TypeNode::Literal(lit) => match lit {
            LiteralValue::Bool(b) => json!({ "kind": "lit", "valueType": "boolean", "value": b }),
            LiteralValue::String(s) => json!({ "kind": "lit", "valueType": "string", "value": s }),
            LiteralValue::BigInt(bi) => {
                json!({ "kind": "lit", "valueType": "bigint", "value": bi })
            }
            LiteralValue::Number(cf) => {
                let f = cf.to_f64();
                if f.fract() == 0.0 && f.abs() <= ((1u64 << 53) - 1) as f64 {
                    json!({ "kind": "lit", "valueType": "number", "value": f as i64 })
                } else {
                    json!({ "kind": "any" })
                }
            }
        },
        TypeNode::Builtin(b) => match b {
            BuiltinType::Date => json!({ "kind": "builtin", "name": "Date" }),
            BuiltinType::RegExp => json!({ "kind": "builtin", "name": "RegExp" }),
            BuiltinType::Uint8Array => json!({ "kind": "builtin", "name": "Uint8Array" }),
            BuiltinType::ArrayBuffer => json!({ "kind": "builtin", "name": "ArrayBuffer" }),
            BuiltinType::Url => json!({ "kind": "builtin", "name": "URL" }),
            BuiltinType::Error => json!({ "kind": "builtin", "name": "Error" }),
            BuiltinType::Map { key, value } => {
                json!({ "kind": "builtin", "name": "Map", "typeArgs": [edge_hex(*key), edge_hex(*value)] })
            }
            BuiltinType::Set { elem } => {
                json!({ "kind": "builtin", "name": "Set", "typeArgs": [edge_hex(*elem)] })
            }
        },
        TypeNode::Array { elem, readonly } => {
            let mut m = Map::new();
            m.insert("kind".into(), json!("array"));
            m.insert("element".into(), json!(edge_hex(*elem)));
            if *readonly {
                m.insert("readonly".into(), json!(true));
            }
            Value::Object(m)
        }
        TypeNode::Tuple(t) => {
            let mut elems = Vec::new();
            for e in t.prefix.iter() {
                let mut em = Map::new();
                if let Some(lbl) = &e.label {
                    em.insert("label".into(), json!(lbl));
                }
                em.insert("typeHash".into(), json!(edge_hex(e.ty)));
                if e.optional {
                    em.insert("optional".into(), json!(true));
                }
                elems.push(Value::Object(em));
            }
            if let Some(rest) = t.rest {
                elems.push(json!({ "typeHash": edge_hex(rest), "rest": true }));
            }
            for e in t.suffix.iter() {
                let mut em = Map::new();
                if let Some(lbl) = &e.label {
                    em.insert("label".into(), json!(lbl));
                }
                em.insert("typeHash".into(), json!(edge_hex(e.ty)));
                if e.optional {
                    em.insert("optional".into(), json!(true));
                }
                elems.push(Value::Object(em));
            }
            let mut m = Map::new();
            m.insert("kind".into(), json!("tuple"));
            m.insert("elements".into(), Value::Array(elems));
            if t.readonly {
                m.insert("readonly".into(), json!(true));
            }
            Value::Object(m)
        }
        TypeNode::Object(o) => {
            let mut props = Map::new();
            for p in o.props.iter() {
                props.insert(
                    p.name.to_string(),
                    json!({
                        "typeHash": edge_hex(p.ty),
                        "optional": !p.required,
                        "readonly": p.readonly
                    }),
                );
            }
            let mut m = Map::new();
            m.insert("kind".into(), json!("obj"));
            m.insert("closed".into(), json!(o.exact));
            m.insert("properties".into(), Value::Object(props));
            if let Some(si) = o.string_index {
                let key_h = emit_node_json(json!({ "kind": "prim", "name": "string" }), registry)
                    .to_prefixed_hex();
                m.insert(
                    "indexSignature".into(),
                    json!({ "keyHash": key_h, "valueHash": edge_hex(si), "readonly": false }),
                );
            } else if let Some(ni) = o.number_index {
                let key_h = emit_node_json(json!({ "kind": "prim", "name": "number" }), registry)
                    .to_prefixed_hex();
                m.insert(
                    "indexSignature".into(),
                    json!({ "keyHash": key_h, "valueHash": edge_hex(ni), "readonly": false }),
                );
            }
            Value::Object(m)
        }
        TypeNode::Union(members) => {
            let mut hashes: Vec<String> = members.iter().map(|&m| edge_hex(m)).collect();
            hashes.sort();
            hashes.dedup();
            if hashes.len() >= 2 {
                json!({ "kind": "union", "members": hashes })
            } else if let Some(only) = hashes.first() {
                registry
                    .get(only)
                    .cloned()
                    .unwrap_or_else(|| json!({ "kind": "never" }))
            } else {
                json!({ "kind": "never" })
            }
        }
        TypeNode::Intersection(members) => {
            let mut hashes: Vec<String> = members.iter().map(|&m| edge_hex(m)).collect();
            hashes.sort();
            hashes.dedup();
            if hashes.len() >= 2 {
                json!({ "kind": "intersection", "members": hashes })
            } else if let Some(only) = hashes.first() {
                registry
                    .get(only)
                    .cloned()
                    .unwrap_or_else(|| json!({ "kind": "unknown" }))
            } else {
                json!({ "kind": "unknown" })
            }
        }
        TypeNode::Function(f) => {
            let mut params = Vec::new();
            for (idx, p) in f.params.iter().enumerate() {
                let name = p
                    .name
                    .as_deref()
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("arg{idx}"));
                params.push(json!({
                    "name": name,
                    "typeHash": edge_hex(p.ty),
                    "optional": p.optional,
                    "rest": false
                }));
            }
            if let Some(rest) = f.rest_param {
                params.push(json!({
                    "name": "rest",
                    "typeHash": edge_hex(rest),
                    "optional": false,
                    "rest": true
                }));
            }
            json!({
                "kind": "fn",
                "params": params,
                "returnType": edge_hex(f.ret)
            })
        }
        TypeNode::Promise(inner) => json!({ "kind": "promise", "value": edge_hex(*inner) }),
        TypeNode::Brand(b) => match b {
            BrandedType::Secret(inner) => {
                json!({ "kind": "brand", "brandKind": "secret", "tag": "Secret", "underlying": edge_hex(*inner), "serializable": false })
            }
            BrandedType::SecretRef(name) => {
                let str_hash =
                    emit_node_json(json!({ "kind": "prim", "name": "string" }), registry)
                        .to_prefixed_hex();
                json!({ "kind": "brand", "brandKind": "secretRef", "tag": name, "underlying": str_hash, "serializable": true })
            }
            BrandedType::Redacted(inner) => {
                json!({ "kind": "brand", "brandKind": "redacted", "tag": "Redacted", "underlying": edge_hex(*inner), "serializable": true })
            }
            BrandedType::InternalDurableRef(inner) => {
                json!({ "kind": "brand", "brandKind": "internalDurableRef", "tag": "InternalDurableRef", "underlying": edge_hex(*inner), "serializable": true })
            }
            BrandedType::SealedRef(inner) => {
                json!({ "kind": "brand", "brandKind": "sealedRef", "tag": "SealedRef", "underlying": edge_hex(*inner), "serializable": true })
            }
            BrandedType::DurableDisposable(inner) => {
                json!({ "kind": "brand", "brandKind": "durableDisposable", "tag": "DurableDisposable", "underlying": edge_hex(*inner), "serializable": false })
            }
            BrandedType::RegisteredError { tag, payload } => {
                json!({ "kind": "brand", "brandKind": "registeredError", "tag": tag, "underlying": edge_hex(*payload), "serializable": true })
            }
            BrandedType::Nominal { brand_id, inner } => {
                json!({ "kind": "brand", "brandKind": "nominal", "tag": brand_id, "underlying": edge_hex(*inner), "serializable": true })
            }
        },
        TypeNode::TypeParam(tp) => {
            let mut m = Map::new();
            m.insert("kind".into(), json!("typeParam"));
            m.insert("name".into(), json!(tp.name));
            m.insert("index".into(), json!(tp.index));
            if let Some(c) = tp.constraint {
                m.insert("constraint".into(), json!(edge_hex(c)));
            }
            if let Some(d) = tp.default {
                m.insert("default".into(), json!(edge_hex(d)));
            }
            Value::Object(m)
        }
    }
}

pub fn compute_stir_hash(arena: &TypeArena, root: TypeId) -> StirHash {
    canonicalize_stir(arena, root).root_hash
}

fn emit_node_json(node_val: Value, registry: &mut BTreeMap<String, Value>) -> StirHash {
    // Domain-separated SHA-256 over RFC 8785 JCS canonical JSON of the LockStirNode.
    let canonical = crate::to_jcs_string(&node_val).unwrap_or_else(|_| node_val.to_string());
    let hash = StirHash::from_bytes(canonical.as_bytes());
    registry.entry(hash.to_prefixed_hex()).or_insert(node_val);
    hash
}

/// Returns `(hash, free_rec_vars_mask)` where bit `k` is set iff `recVar(k)` is free inside `hash`.
/// Used for acyclic classes and `k == 1` self-loops (`mu`/`recVar`).
fn emit_class_node(
    arena: &TypeArena,
    class_of: &HashMap<TypeId, usize>,
    rep_of_class: &[TypeId],
    class: usize,
    resolved: &HashMap<usize, StirHash>,
    mu_stack: &mut Vec<usize>,
    registry: &mut BTreeMap<String, Value>,
) -> (StirHash, u64) {
    if let Some(&h) = resolved.get(&class) {
        return (h, 0);
    }
    if let Some(pos) = mu_stack.iter().position(|&c| c == class) {
        let var_id = pos as u32;
        let bit = if var_id < 64 { 1u64 << var_id } else { 0 };
        return (
            emit_node_json(json!({ "kind": "recVar", "varId": var_id }), registry),
            bit,
        );
    }

    let my_var_id = mu_stack.len() as u32;
    let my_bit = if my_var_id < 64 { 1u64 << my_var_id } else { 0 };
    mu_stack.push(class);

    let mut free_mask = 0u64;
    let mut resolve_child =
        |child_tid: TypeId, reg: &mut BTreeMap<String, Value>, stk: &mut Vec<usize>| -> StirHash {
            let c = class_of[&child_tid];
            let (h, m) = emit_class_node(arena, class_of, rep_of_class, c, resolved, stk, reg);
            free_mask |= m;
            h
        };

    let rep = rep_of_class[class];
    let node = arena.get(rep);
    let body_hash = match node {
        TypeNode::Never => emit_node_json(json!({ "kind": "never" }), registry),
        TypeNode::Unknown => emit_node_json(json!({ "kind": "unknown" }), registry),
        TypeNode::Any | TypeNode::Poison(_) => emit_node_json(json!({ "kind": "any" }), registry),
        TypeNode::Primitive(p) => {
            emit_node_json(json!({ "kind": "prim", "name": p.as_lock_str() }), registry)
        }
        TypeNode::Literal(lit) => match lit {
            LiteralValue::Bool(b) => emit_node_json(
                json!({ "kind": "lit", "valueType": "boolean", "value": b }),
                registry,
            ),
            LiteralValue::String(s) => emit_node_json(
                json!({ "kind": "lit", "valueType": "string", "value": s }),
                registry,
            ),
            LiteralValue::BigInt(bi) => emit_node_json(
                json!({ "kind": "lit", "valueType": "bigint", "value": bi }),
                registry,
            ),
            LiteralValue::Number(cf) => {
                let f = cf.to_f64();
                if f.fract() == 0.0 && f.abs() <= ((1u64 << 53) - 1) as f64 {
                    emit_node_json(
                        json!({ "kind": "lit", "valueType": "number", "value": f as i64 }),
                        registry,
                    )
                } else {
                    // P1-4: fail closed on non-integer / >2^53 numeric literals rather than silently widening to `number`!
                    emit_node_json(json!({ "kind": "any" }), registry)
                }
            }
        },
        TypeNode::Builtin(b) => {
            let val = match b {
                BuiltinType::Date => json!({ "kind": "builtin", "name": "Date" }),
                BuiltinType::RegExp => json!({ "kind": "builtin", "name": "RegExp" }),
                BuiltinType::Uint8Array => json!({ "kind": "builtin", "name": "Uint8Array" }),
                BuiltinType::ArrayBuffer => json!({ "kind": "builtin", "name": "ArrayBuffer" }),
                BuiltinType::Url => json!({ "kind": "builtin", "name": "URL" }),
                BuiltinType::Error => json!({ "kind": "builtin", "name": "Error" }),
                BuiltinType::Map { key, value } => {
                    let kh = resolve_child(*key, registry, mu_stack).to_prefixed_hex();
                    let vh = resolve_child(*value, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "builtin", "name": "Map", "typeArgs": [kh, vh] })
                }
                BuiltinType::Set { elem } => {
                    let eh = resolve_child(*elem, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "builtin", "name": "Set", "typeArgs": [eh] })
                }
            };
            emit_node_json(val, registry)
        }
        TypeNode::Array { elem, readonly } => {
            let eh = resolve_child(*elem, registry, mu_stack).to_prefixed_hex();
            let mut m = Map::new();
            m.insert("kind".into(), json!("array"));
            m.insert("element".into(), json!(eh));
            if *readonly {
                m.insert("readonly".into(), json!(true));
            }
            emit_node_json(Value::Object(m), registry)
        }
        TypeNode::Tuple(t) => {
            let mut elems = Vec::new();
            for e in t.prefix.iter() {
                let h = resolve_child(e.ty, registry, mu_stack).to_prefixed_hex();
                let mut em = Map::new();
                if let Some(lbl) = &e.label {
                    em.insert("label".into(), json!(lbl));
                }
                em.insert("typeHash".into(), json!(h));
                if e.optional {
                    em.insert("optional".into(), json!(true));
                }
                elems.push(Value::Object(em));
            }
            if let Some(rest) = t.rest {
                let h = resolve_child(rest, registry, mu_stack).to_prefixed_hex();
                elems.push(json!({ "typeHash": h, "rest": true }));
            }
            for e in t.suffix.iter() {
                let h = resolve_child(e.ty, registry, mu_stack).to_prefixed_hex();
                let mut em = Map::new();
                if let Some(lbl) = &e.label {
                    em.insert("label".into(), json!(lbl));
                }
                em.insert("typeHash".into(), json!(h));
                if e.optional {
                    em.insert("optional".into(), json!(true));
                }
                elems.push(Value::Object(em));
            }
            let mut m = Map::new();
            m.insert("kind".into(), json!("tuple"));
            m.insert("elements".into(), Value::Array(elems));
            if t.readonly {
                m.insert("readonly".into(), json!(true));
            }
            emit_node_json(Value::Object(m), registry)
        }
        TypeNode::Object(o) => {
            let mut props = Map::new();
            for p in o.props.iter() {
                let h = resolve_child(p.ty, registry, mu_stack).to_prefixed_hex();
                props.insert(
                    p.name.to_string(),
                    json!({
                        "typeHash": h,
                        "optional": !p.required,
                        "readonly": p.readonly
                    }),
                );
            }
            let mut m = Map::new();
            m.insert("kind".into(), json!("obj"));
            m.insert("closed".into(), json!(o.exact));
            m.insert("properties".into(), Value::Object(props));
            if let Some(si) = o.string_index {
                let key_h = emit_node_json(json!({ "kind": "prim", "name": "string" }), registry)
                    .to_prefixed_hex();
                let val_h = resolve_child(si, registry, mu_stack).to_prefixed_hex();
                m.insert(
                    "indexSignature".into(),
                    json!({ "keyHash": key_h, "valueHash": val_h, "readonly": false }),
                );
            } else if let Some(ni) = o.number_index {
                let key_h = emit_node_json(json!({ "kind": "prim", "name": "number" }), registry)
                    .to_prefixed_hex();
                let val_h = resolve_child(ni, registry, mu_stack).to_prefixed_hex();
                m.insert(
                    "indexSignature".into(),
                    json!({ "keyHash": key_h, "valueHash": val_h, "readonly": false }),
                );
            }
            emit_node_json(Value::Object(m), registry)
        }
        TypeNode::Union(members) => {
            let mut member_hashes: Vec<StirHash> = members
                .iter()
                .map(|&m| resolve_child(m, registry, mu_stack))
                .collect();
            member_hashes.sort();
            member_hashes.dedup();
            match member_hashes.len() {
                0 => emit_node_json(json!({ "kind": "never" }), registry),
                1 => member_hashes[0],
                _ => {
                    let hashes: Vec<String> = member_hashes
                        .iter()
                        .map(StirHash::to_prefixed_hex)
                        .collect();
                    emit_node_json(json!({ "kind": "union", "members": hashes }), registry)
                }
            }
        }
        TypeNode::Intersection(members) => {
            let mut member_hashes: Vec<StirHash> = members
                .iter()
                .map(|&m| resolve_child(m, registry, mu_stack))
                .collect();
            member_hashes.sort();
            member_hashes.dedup();
            match member_hashes.len() {
                0 => emit_node_json(json!({ "kind": "unknown" }), registry),
                1 => member_hashes[0],
                _ => {
                    let hashes: Vec<String> = member_hashes
                        .iter()
                        .map(StirHash::to_prefixed_hex)
                        .collect();
                    emit_node_json(
                        json!({ "kind": "intersection", "members": hashes }),
                        registry,
                    )
                }
            }
        }
        TypeNode::Function(f) => {
            let mut params = Vec::new();
            for (idx, p) in f.params.iter().enumerate() {
                let h = resolve_child(p.ty, registry, mu_stack).to_prefixed_hex();
                let name = p
                    .name
                    .as_deref()
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("arg{idx}"));
                params.push(json!({
                    "name": name,
                    "typeHash": h,
                    "optional": p.optional,
                    "rest": false
                }));
            }
            if let Some(rest) = f.rest_param {
                let h = resolve_child(rest, registry, mu_stack).to_prefixed_hex();
                params.push(json!({
                    "name": "rest",
                    "typeHash": h,
                    "optional": false,
                    "rest": true
                }));
            }
            let ret = resolve_child(f.ret, registry, mu_stack).to_prefixed_hex();
            emit_node_json(
                json!({
                    "kind": "fn",
                    "params": params,
                    "returnType": ret
                }),
                registry,
            )
        }
        TypeNode::Promise(inner) => {
            let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
            emit_node_json(json!({ "kind": "promise", "value": h }), registry)
        }
        TypeNode::Brand(b) => {
            let val = match b {
                BrandedType::Secret(inner) => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "secret", "tag": "Secret", "underlying": h, "serializable": false })
                }
                BrandedType::SecretRef(name) => {
                    let str_hash =
                        emit_node_json(json!({ "kind": "prim", "name": "string" }), registry)
                            .to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "secretRef", "tag": name, "underlying": str_hash, "serializable": true })
                }
                BrandedType::Redacted(inner) => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "redacted", "tag": "Redacted", "underlying": h, "serializable": true })
                }
                BrandedType::InternalDurableRef(inner) => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "internalDurableRef", "tag": "InternalDurableRef", "underlying": h, "serializable": true })
                }
                BrandedType::SealedRef(inner) => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "sealedRef", "tag": "SealedRef", "underlying": h, "serializable": true })
                }
                BrandedType::DurableDisposable(inner) => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "durableDisposable", "tag": "DurableDisposable", "underlying": h, "serializable": false })
                }
                BrandedType::RegisteredError { tag, payload } => {
                    let h = resolve_child(*payload, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "registeredError", "tag": tag, "underlying": h, "serializable": true })
                }
                BrandedType::Nominal { brand_id, inner } => {
                    let h = resolve_child(*inner, registry, mu_stack).to_prefixed_hex();
                    json!({ "kind": "brand", "brandKind": "nominal", "tag": brand_id, "underlying": h, "serializable": true })
                }
            };
            emit_node_json(val, registry)
        }
        TypeNode::TypeParam(tp) => {
            let mut m = Map::new();
            m.insert("kind".into(), json!("typeParam"));
            m.insert("name".into(), json!(tp.name));
            m.insert("index".into(), json!(tp.index));
            if let Some(c) = tp.constraint {
                let h = resolve_child(c, registry, mu_stack).to_prefixed_hex();
                m.insert("constraint".into(), json!(h));
            }
            if let Some(d) = tp.default {
                let h = resolve_child(d, registry, mu_stack).to_prefixed_hex();
                m.insert("default".into(), json!(h));
            }
            emit_node_json(Value::Object(m), registry)
        }
    };

    mu_stack.pop();
    let final_hash = if (free_mask & my_bit) != 0 {
        free_mask &= !my_bit;
        emit_node_json(
            json!({
                "kind": "mu",
                "varId": my_var_id,
                "body": body_hash.to_prefixed_hex()
            }),
            registry,
        )
    } else {
        body_hash
    };
    (final_hash, free_mask)
}

fn collect_stir_refs(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::String(s) if s.starts_with("stir1:") => out.push(s.clone()),
        Value::Array(items) => {
            for item in items {
                collect_stir_refs(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_stir_refs(v, out);
            }
        }
        _ => {}
    }
}

pub fn gc_stir_registry(registry: &BTreeMap<String, Value>, root: &str) -> BTreeMap<String, Value> {
    gc_stir_registry_multi(registry, &[root.to_owned()])
}

pub fn gc_stir_registry_multi(
    registry: &BTreeMap<String, Value>,
    roots: &[String],
) -> BTreeMap<String, Value> {
    let mut keep = BTreeMap::new();
    let mut stack: Vec<String> = roots.to_vec();
    while let Some(k) = stack.pop() {
        if keep.contains_key(&k) {
            continue;
        }
        let Some(node) = registry.get(&k) else {
            continue;
        };
        keep.insert(k, node.clone());
        let mut refs = Vec::new();
        collect_stir_refs(node, &mut refs);
        for r in refs {
            if !keep.contains_key(&r) {
                stack.push(r);
            }
        }
    }
    keep
}

// ============================================================================
// Import `types.lock` v1 `types` Registry back into `TypeArena` (including `mu`/`recVar`)
// ============================================================================

type ScopedTypeMemo = HashMap<(String, Vec<(u32, TypeId)>), TypeId>;

pub fn import_lock_types_registry(
    types_obj: &Map<String, Value>,
    arena: &mut TypeArena,
) -> HashMap<String, TypeId> {
    let mut memo: HashMap<String, TypeId> = HashMap::new();
    let mut scoped_memo = ScopedTypeMemo::new();
    let mut env: HashMap<u32, TypeId> = HashMap::new();
    let mut in_progress: HashSet<String> = HashSet::new();
    for hash in types_obj.keys() {
        import_one(
            hash,
            types_obj,
            arena,
            &mut memo,
            &mut scoped_memo,
            &mut env,
            &mut in_progress,
        );
    }
    memo
}

fn import_one(
    hash: &str,
    types_obj: &Map<String, Value>,
    arena: &mut TypeArena,
    memo: &mut HashMap<String, TypeId>,
    scoped_memo: &mut ScopedTypeMemo,
    env: &mut HashMap<u32, TypeId>,
    in_progress: &mut HashSet<String>,
) -> TypeId {
    if env.is_empty()
        && let Some(&existing) = memo.get(hash)
    {
        return existing;
    }
    let env_key = if !env.is_empty() {
        let mut pairs: Vec<(u32, TypeId)> = env.iter().map(|(&k, &v)| (k, v)).collect();
        pairs.sort_unstable_by_key(|(k, _)| *k);
        if let Some(&existing) = scoped_memo.get(&(hash.to_owned(), pairs.clone())) {
            return existing;
        }
        Some(pairs)
    } else {
        None
    };
    if in_progress.contains(hash) {
        // Direct cycle in `types` registry (e.g., mutual recursion SCC or crafted self-referential `mu`):
        // return already-allocated placeholder when present, else fail closed without stack overflow!
        if let Some(&existing) = memo.get(hash) {
            return existing;
        }
        return arena.intern(TypeNode::Poison(PoisonReason::CircularAlias));
    }
    let Some(val) = types_obj.get(hash) else {
        return arena.intern(TypeNode::Poison(PoisonReason::UnresolvedSymbol));
    };
    let kind = val.get("kind").and_then(Value::as_str).unwrap_or("");
    // Pre-allocate placeholder in `memo` for compound/cyclic nodes when `env.is_empty()` so
    // direct mutual-recursion `stir1:` cycles in `types` reconstruct cleanly in O(V + E)!
    let pre_placeholder = if env.is_empty()
        && matches!(
            kind,
            "obj"
                | "array"
                | "tuple"
                | "union"
                | "intersection"
                | "fn"
                | "promise"
                | "brand"
                | "builtin"
        ) {
        let ph = arena.alloc_placeholder();
        memo.insert(hash.to_owned(), ph);
        Some(ph)
    } else {
        None
    };
    in_progress.insert(hash.to_owned());
    let tid = match kind {
        "never" => arena.never(),
        "unknown" => arena.unknown(),
        "any" => arena.any(),
        "prim" => {
            let p = val
                .get("name")
                .and_then(Value::as_str)
                .and_then(PrimitiveKind::from_lock_str)
                .unwrap_or(PrimitiveKind::Undefined);
            arena.prim(p)
        }
        "lit" => {
            let vt = val.get("valueType").and_then(Value::as_str).unwrap_or("");
            match vt {
                "boolean" => arena.intern(TypeNode::Literal(LiteralValue::Bool(
                    val.get("value").and_then(Value::as_bool).unwrap_or(false),
                ))),
                "number" => {
                    let f = val.get("value").and_then(Value::as_f64).unwrap_or(0.0);
                    arena.intern(TypeNode::Literal(LiteralValue::Number(
                        CanonicalF64::new(f).unwrap_or_else(|| CanonicalF64::new(0.0).unwrap()),
                    )))
                }
                "bigint" => arena.intern(TypeNode::Literal(LiteralValue::BigInt(
                    val.get("value")
                        .and_then(Value::as_str)
                        .unwrap_or("0")
                        .into(),
                ))),
                _ => arena.intern(TypeNode::Literal(LiteralValue::String(
                    val.get("value")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into(),
                ))),
            }
        }
        "builtin" => {
            let name = val.get("name").and_then(Value::as_str).unwrap_or("");
            let args = val.get("typeArgs").and_then(Value::as_array);
            let bt = match name {
                "Date" => BuiltinType::Date,
                "RegExp" => BuiltinType::RegExp,
                "Uint8Array" => BuiltinType::Uint8Array,
                "ArrayBuffer" => BuiltinType::ArrayBuffer,
                "URL" | "Url" => BuiltinType::Url,
                "Error" => BuiltinType::Error,
                "Map" => {
                    let k = args
                        .and_then(|a| a.first())
                        .and_then(Value::as_str)
                        .map(|h| {
                            import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress)
                        })
                        .unwrap_or_else(|| arena.unknown());
                    let v = args
                        .and_then(|a| a.get(1))
                        .and_then(Value::as_str)
                        .map(|h| {
                            import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress)
                        })
                        .unwrap_or_else(|| arena.unknown());
                    BuiltinType::Map { key: k, value: v }
                }
                "Set" => {
                    let e = args
                        .and_then(|a| a.first())
                        .and_then(Value::as_str)
                        .map(|h| {
                            import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress)
                        })
                        .unwrap_or_else(|| arena.unknown());
                    BuiltinType::Set { elem: e }
                }
                _ => BuiltinType::Error,
            };
            arena.intern(TypeNode::Builtin(bt))
        }
        "array" => {
            let elem = val
                .get("element")
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .unwrap_or_else(|| arena.unknown());
            let readonly = val
                .get("readonly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            arena.intern(TypeNode::Array { elem, readonly })
        }
        "tuple" => {
            let readonly = val
                .get("readonly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut prefix = Vec::new();
            let mut rest = None;
            let mut suffix = Vec::new();
            if let Some(arr) = val.get("elements").and_then(Value::as_array) {
                for item in arr {
                    let th = item.get("typeHash").and_then(Value::as_str).unwrap_or("");
                    let ty = import_one(th, types_obj, arena, memo, scoped_memo, env, in_progress);
                    if item.get("rest").and_then(Value::as_bool).unwrap_or(false) && rest.is_none()
                    {
                        rest = Some(ty);
                    } else {
                        let elem = TupleElem {
                            label: item.get("label").and_then(Value::as_str).map(Into::into),
                            ty,
                            optional: item
                                .get("optional")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        };
                        if rest.is_some() {
                            suffix.push(elem);
                        } else {
                            prefix.push(elem);
                        }
                    }
                }
            }
            arena.intern(TypeNode::Tuple(TupleShape {
                prefix: prefix.into_boxed_slice(),
                rest,
                suffix: suffix.into_boxed_slice(),
                readonly,
            }))
        }
        "obj" => {
            let closed = val.get("closed").and_then(Value::as_bool).unwrap_or(false);
            let mut props = Vec::new();
            if let Some(pmap) = val.get("properties").and_then(Value::as_object) {
                for (name, pval) in pmap {
                    let th = pval.get("typeHash").and_then(Value::as_str).unwrap_or("");
                    let ty = import_one(th, types_obj, arena, memo, scoped_memo, env, in_progress);
                    let optional = pval
                        .get("optional")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let readonly = pval
                        .get("readonly")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    props.push(PropSpec {
                        name: name.as_str().into(),
                        ty,
                        required: !optional,
                        readonly,
                    });
                }
            }
            props.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
            let mut string_index = None;
            let mut number_index = None;
            if let Some(idx) = val.get("indexSignature").and_then(Value::as_object) {
                let vh = idx
                    .get("valueHash")
                    .or_else(|| idx.get("valueTypeHash"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let vty = import_one(vh, types_obj, arena, memo, scoped_memo, env, in_progress);
                let is_num = if let Some(kh) = idx.get("keyHash").and_then(Value::as_str) {
                    let kty = import_one(kh, types_obj, arena, memo, scoped_memo, env, in_progress);
                    matches!(arena.get(kty), TypeNode::Primitive(PrimitiveKind::Number))
                } else {
                    idx.get("keyType").and_then(Value::as_str) == Some("number")
                };
                if is_num {
                    number_index = Some(vty);
                } else {
                    string_index = Some(vty);
                }
            }
            arena.intern(TypeNode::Object(ObjectShape {
                props: props.into_boxed_slice(),
                string_index,
                number_index,
                exact: closed,
            }))
        }
        "union" => {
            let members: Vec<TypeId> = val
                .get("members")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .collect();
            arena.union(members)
        }
        "intersection" => {
            let members: Vec<TypeId> = val
                .get("members")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .collect();
            arena.intersection(members)
        }
        "fn" => {
            let mut params = Vec::new();
            let mut rest_param = None;
            if let Some(arr) = val.get("params").and_then(Value::as_array) {
                for item in arr {
                    let th = item.get("typeHash").and_then(Value::as_str).unwrap_or("");
                    let ty = import_one(th, types_obj, arena, memo, scoped_memo, env, in_progress);
                    if item.get("rest").and_then(Value::as_bool).unwrap_or(false) {
                        rest_param = Some(ty);
                    } else {
                        params.push(ParamSpec {
                            name: item.get("name").and_then(Value::as_str).map(Into::into),
                            ty,
                            optional: item
                                .get("optional")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        });
                    }
                }
            }
            let ret = val
                .get("returnType")
                .or_else(|| val.get("returnTypeHash"))
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .unwrap_or_else(|| arena.unknown());
            let is_async = val.get("async").and_then(Value::as_bool).unwrap_or(false);
            arena.intern(TypeNode::Function(FunctionSig {
                params: params.into_boxed_slice(),
                rest_param,
                ret,
                is_async,
            }))
        }
        "promise" => {
            let resolved = val
                .get("value")
                .or_else(|| val.get("resolved"))
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .unwrap_or_else(|| arena.unknown());
            arena.intern(TypeNode::Promise(resolved))
        }
        "brand" => {
            let bk = val
                .get("brandKind")
                .and_then(Value::as_str)
                .unwrap_or("nominal");
            let tag = val.get("tag").and_then(Value::as_str).unwrap_or("Brand");
            let underlying = val
                .get("underlying")
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress))
                .unwrap_or_else(|| arena.unknown());
            let b = match bk {
                "secret" => BrandedType::Secret(underlying),
                "secretRef" => BrandedType::SecretRef(tag.into()),
                "redacted" => BrandedType::Redacted(underlying),
                "internalDurableRef" | "internalRef" => BrandedType::InternalDurableRef(underlying),
                "sealedRef" => BrandedType::SealedRef(underlying),
                "durableDisposable" | "disposable" => BrandedType::DurableDisposable(underlying),
                "registeredError" => BrandedType::RegisteredError {
                    tag: tag.into(),
                    payload: underlying,
                },
                _ => BrandedType::Nominal {
                    brand_id: tag.into(),
                    inner: underlying,
                },
            };
            arena.intern(TypeNode::Brand(b))
        }
        "typeParam" => {
            let name = val.get("name").and_then(Value::as_str).unwrap_or("T");
            let index = val.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
            let constraint = val
                .get("constraint")
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress));
            let default = val
                .get("default")
                .and_then(Value::as_str)
                .map(|h| import_one(h, types_obj, arena, memo, scoped_memo, env, in_progress));
            arena.intern(TypeNode::TypeParam(TypeParamInfo {
                name: name.into(),
                index,
                constraint,
                default,
            }))
        }
        "mu" => {
            let var_id = val.get("varId").and_then(Value::as_u64).unwrap_or(0) as u32;
            let body_h = val.get("body").and_then(Value::as_str).unwrap_or("");
            let placeholder = arena.alloc_placeholder();
            let prev = env.insert(var_id, placeholder);
            let body_tid = import_one(
                body_h,
                types_obj,
                arena,
                memo,
                scoped_memo,
                env,
                in_progress,
            );
            if let Some(p) = prev {
                env.insert(var_id, p);
            } else {
                env.remove(&var_id);
            }
            let body_node = arena.get(body_tid).clone();
            arena.patch(placeholder, body_node);
            placeholder
        }
        "recVar" => {
            let var_id = val.get("varId").and_then(Value::as_u64).unwrap_or(0) as u32;
            env.get(&var_id)
                .copied()
                .unwrap_or_else(|| arena.intern(TypeNode::Poison(PoisonReason::CircularAlias)))
        }
        _ => arena.intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
    };
    in_progress.remove(hash);
    let result = if let Some(ph) = pre_placeholder {
        let node = arena.get(tid).clone();
        arena.patch(ph, node);
        ph
    } else {
        if env.is_empty() {
            memo.insert(hash.to_owned(), tid);
        }
        tid
    };
    if let Some(pairs) = env_key {
        scoped_memo.insert((hash.to_owned(), pairs), result);
    }
    result
}

// ============================================================================
// Coinductive `is_subtype(a, b, arena)` with Speculative AssumptionTrail Backtracking
// & Ground-Only Global Memoization (ADR-0018 §2.2)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubtypeMode {
    /// Fail-closed for `types.lock` CI upgrades: `Any` and `Poison` ALWAYS return `Err(SubtypeError::Poisoned)`.
    LockStrict,
    /// Gradual typing for IDE/LSP feedback.
    DevLsp,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubtypeError {
    Poisoned(String),
}

struct SubtypeCtx<'a> {
    arena: &'a TypeArena,
    mode: SubtypeMode,
    /// Active coinductive assumptions on the current proof branch.
    visited: HashSet<(TypeId, TypeId)>,
    /// Undo trail for speculative union/intersection branch backtracking.
    trail: Vec<(TypeId, TypeId)>,
    /// Ground-only global memo cache: ONLY populated when a verdict used zero active cycle assumptions!
    ground_memo: HashMap<(TypeId, TypeId), bool>,
}

/// Result of a single subtyping probe: `(holds, used_cycle_assumption)`.
type ProbeResult = Result<(bool, bool), SubtypeError>;

impl<'a> SubtypeCtx<'a> {
    fn new(arena: &'a TypeArena, mode: SubtypeMode) -> Self {
        Self {
            arena,
            mode,
            visited: HashSet::new(),
            trail: Vec::new(),
            ground_memo: HashMap::new(),
        }
    }

    fn rollback(&mut self, checkpoint: usize) {
        while self.trail.len() > checkpoint {
            if let Some(pair) = self.trail.pop() {
                self.visited.remove(&pair);
            }
        }
    }

    fn check(&mut self, a: TypeId, b: TypeId) -> ProbeResult {
        // Poison / Any checks FIRST (even when a == b under LockStrict, Any/Poison MUST fail closed!).
        match (self.arena.get(a), self.arena.get(b)) {
            (TypeNode::Poison(r), _) | (_, TypeNode::Poison(r)) => {
                if self.mode == SubtypeMode::LockStrict {
                    return Err(SubtypeError::Poisoned(format!("Poison({r:?})")));
                }
                return Ok((false, false));
            }
            (TypeNode::Any, _) | (_, TypeNode::Any) => {
                if self.mode == SubtypeMode::LockStrict {
                    return Err(SubtypeError::Poisoned(
                        "Any is forbidden in LockStrict mode".into(),
                    ));
                }
                return Ok((true, false));
            }
            _ => {}
        }

        if a == b {
            return Ok((true, false));
        }

        if let Some(&cached) = self.ground_memo.get(&(a, b)) {
            return Ok((cached, false));
        }

        // Coinductive hypothesis hit: mark `used_cycle = true` so callers do NOT commit to `ground_memo`!
        if self.visited.contains(&(a, b)) {
            return Ok((true, true));
        }

        // Record coinductive assumption on trail.
        let cp = self.trail.len();
        self.visited.insert((a, b));
        self.trail.push((a, b));

        let res = self.check_inner(a, b);
        match res {
            Ok((true, used_cycle)) => {
                // Brandt-Henglein coinductive discipline: keep proved `(a, b)` on `visited`/`trail`
                // so deterministic conjunctions explore each pair at most once (`O(|V_a| * |V_b|)`).
                // Any enclosing failure or failed speculative branch unwinds `trail` back to its `cp`.
                if !used_cycle {
                    self.ground_memo.insert((a, b), true);
                }
            }
            Ok((false, used_cycle)) => {
                // Disproved: MUST unwind `(a, b)` and every assumption pushed inside this attempt.
                self.rollback(cp);
                if !used_cycle {
                    self.ground_memo.insert((a, b), false);
                }
            }
            Err(_) => {
                self.rollback(cp);
            }
        }
        res
    }

    fn check_inner(&mut self, a: TypeId, b: TypeId) -> ProbeResult {
        let na = self.arena.get(a);
        let nb = self.arena.get(b);

        // Top / Bottom
        if matches!(na, TypeNode::Never) || matches!(nb, TypeNode::Unknown) {
            return Ok((true, false));
        }
        if matches!(nb, TypeNode::Never) || matches!(na, TypeNode::Unknown) {
            return Ok((false, false));
        }

        // Left Union: `A1 | A2 <: B` iff `∀i. Ai <: B`
        if let TypeNode::Union(members) = na {
            let mut any_cycle = false;
            for &m in members.iter() {
                let (ok, cyc) = self.check(m, b)?;
                any_cycle |= cyc;
                if !ok {
                    return Ok((false, any_cycle));
                }
            }
            return Ok((true, any_cycle));
        }

        // Right Intersection: `A <: B1 & B2` iff `∀j. A <: Bj`
        if let TypeNode::Intersection(members) = nb {
            let mut any_cycle = false;
            for &m in members.iter() {
                let (ok, cyc) = self.check(a, m)?;
                any_cycle |= cyc;
                if !ok {
                    return Ok((false, any_cycle));
                }
            }
            return Ok((true, any_cycle));
        }

        // Right Union (SPECULATIVE BACKTRACKING): `A <: B1 | B2` iff `∃j. A <: Bj`
        if let TypeNode::Union(members) = nb {
            let mut any_cycle = false;
            for &m in members.iter() {
                let cp = self.trail.len();
                match self.check(a, m) {
                    Ok((true, cyc)) => return Ok((true, cyc)),
                    Ok((false, cyc)) => {
                        any_cycle |= cyc;
                        self.rollback(cp);
                    }
                    Err(e) => {
                        self.rollback(cp);
                        return Err(e);
                    }
                }
            }
            return Ok((false, any_cycle));
        }

        // Left Intersection (SPECULATIVE BACKTRACKING): `A1 & A2 <: B` if `∃i. Ai <: B` (or combined object)
        if let TypeNode::Intersection(members) = na {
            let mut any_cycle = false;
            for &m in members.iter() {
                let cp = self.trail.len();
                match self.check(m, b) {
                    Ok((true, cyc)) => return Ok((true, cyc)),
                    Ok((false, cyc)) => {
                        any_cycle |= cyc;
                        self.rollback(cp);
                    }
                    Err(e) => {
                        self.rollback(cp);
                        return Err(e);
                    }
                }
            }
            return Ok((false, any_cycle));
        }

        match (na, nb) {
            (TypeNode::Primitive(pa), TypeNode::Primitive(pb)) => Ok((
                pa == pb || (*pa == PrimitiveKind::Undefined && *pb == PrimitiveKind::Void),
                false,
            )),
            (TypeNode::Literal(la), TypeNode::Literal(lb)) => Ok((la == lb, false)),
            (TypeNode::Literal(l), TypeNode::Primitive(p)) => Ok((
                matches!(
                    (l, p),
                    (LiteralValue::Bool(_), PrimitiveKind::Boolean)
                        | (LiteralValue::Number(_), PrimitiveKind::Number)
                        | (LiteralValue::BigInt(_), PrimitiveKind::BigInt)
                        | (LiteralValue::String(_), PrimitiveKind::String)
                ),
                false,
            )),
            (TypeNode::Builtin(ba), TypeNode::Builtin(bb)) => match (ba, bb) {
                (
                    BuiltinType::Map { key: ka, value: va },
                    BuiltinType::Map { key: kb, value: vb },
                ) => {
                    let (ok1, c1) = self.check(*ka, *kb)?;
                    if !ok1 {
                        return Ok((false, c1));
                    }
                    let (ok2, c2) = self.check(*va, *vb)?;
                    Ok((ok2, c1 || c2))
                }
                (BuiltinType::Set { elem: ea }, BuiltinType::Set { elem: eb }) => {
                    self.check(*ea, *eb)
                }
                _ => Ok((ba == bb, false)),
            },
            (
                TypeNode::Array {
                    elem: ea,
                    readonly: ra,
                },
                TypeNode::Array {
                    elem: eb,
                    readonly: rb,
                },
            ) => {
                // Mutable array cannot widen to readonly? No: mutable T[] <: readonly T[]; readonly T[] </: T[]!
                if *ra && !*rb {
                    return Ok((false, false));
                }
                self.check(*ea, *eb)
            }
            (TypeNode::Tuple(ta), TypeNode::Tuple(tb)) => {
                if ta.readonly && !tb.readonly {
                    return Ok((false, false));
                }
                if ta.rest.is_none()
                    && tb.rest.is_none()
                    && ta.suffix.is_empty()
                    && tb.suffix.is_empty()
                {
                    if ta.prefix.len() > tb.prefix.len() {
                        return Ok((false, false));
                    }
                    let mut any_cycle = false;
                    for (i, eb) in tb.prefix.iter().enumerate() {
                        if let Some(ea) = ta.prefix.get(i) {
                            if ea.optional && !eb.optional {
                                return Ok((false, any_cycle));
                            }
                            let (ok, c) = self.check(ea.ty, eb.ty)?;
                            any_cycle |= c;
                            if !ok {
                                return Ok((false, any_cycle));
                            }
                        } else if !eb.optional {
                            return Ok((false, any_cycle));
                        }
                    }
                    return Ok((true, any_cycle));
                }
                Ok((false, false))
            }
            (TypeNode::Object(oa), TypeNode::Object(ob)) => {
                let mut any_cycle = false;
                // Every property of B must be satisfied by A (width + depth subtyping).
                // An index signature on A does NOT guarantee a required property exists (e.g. `{}` satisfies `Record<string, number>`).
                for pb in ob.props.iter() {
                    if let Some(pa) = oa.props.iter().find(|p| p.name == pb.name) {
                        if !pa.required && pb.required {
                            return Ok((false, false));
                        }
                        if pa.readonly && !pb.readonly {
                            return Ok((false, false));
                        }
                        let (ok, c) = self.check(pa.ty, pb.ty)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    } else if pb.required {
                        return Ok((false, false));
                    } else if let Some(si) = oa.string_index {
                        // Optional property on B: if A has a string index, its value type must still satisfy B's optional property type.
                        let (ok, c) = self.check(si, pb.ty)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    }
                }
                // Closed / exact target object forbids excess properties or undeclared index signatures.
                if ob.exact {
                    for pa in oa.props.iter() {
                        if !ob.props.iter().any(|pb| pb.name == pa.name) {
                            return Ok((false, false));
                        }
                    }
                    if (oa.string_index.is_some() && ob.string_index.is_none())
                        || (oa.number_index.is_some()
                            && ob.number_index.is_none()
                            && ob.string_index.is_none())
                    {
                        return Ok((false, false));
                    }
                }
                // String index signature on target B: all of A's properties & index signatures must satisfy `sbi`.
                if let Some(sbi) = ob.string_index {
                    if let Some(sai) = oa.string_index {
                        let (ok, c) = self.check(sai, sbi)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    }
                    if let Some(nai) = oa.number_index {
                        let (ok, c) = self.check(nai, sbi)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    }
                    for pa in oa.props.iter() {
                        let (ok, c) = self.check(pa.ty, sbi)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    }
                }
                // Number index signature on target B: A's number/string index and numeric-keyed props must satisfy `nbi`.
                if let Some(nbi) = ob.number_index {
                    if let Some(nai) = oa.number_index {
                        let (ok, c) = self.check(nai, nbi)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    } else if let Some(sai) = oa.string_index {
                        let (ok, c) = self.check(sai, nbi)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, c));
                        }
                    }
                    for pa in oa.props.iter() {
                        if pa.name.parse::<f64>().is_ok() {
                            let (ok, c) = self.check(pa.ty, nbi)?;
                            any_cycle |= c;
                            if !ok {
                                return Ok((false, c));
                            }
                        }
                    }
                }
                Ok((true, any_cycle))
            }
            (TypeNode::Function(fa), TypeNode::Function(fb)) => {
                // Contravariant params (`fb.params <: fa.params`), covariant return (`fa.ret <: fb.ret`).
                if fa.is_async != fb.is_async {
                    return Ok((false, false));
                }
                // Unpack rest array element type helper (e.g. `...args: T[]` -> `T`).
                let rest_elem = |rest: TypeId| -> TypeId {
                    match self.arena.get(rest) {
                        TypeNode::Array { elem, .. } => *elem,
                        _ => rest,
                    }
                };
                if fa.params.len() > fb.params.len()
                    && fb.rest_param.is_none()
                    && fa.params[fb.params.len()..].iter().any(|p| !p.optional)
                {
                    return Ok((false, false));
                }
                let mut any_cycle = false;
                let common = fa.params.len().min(fb.params.len());
                for i in 0..common {
                    let (ok, c) = self.check(fb.params[i].ty, fa.params[i].ty)?;
                    any_cycle |= c;
                    if !ok {
                        return Ok((false, any_cycle));
                    }
                }
                // Extra fixed params in `fa` must be satisfied by `fb`'s rest element (or be optional).
                if fa.params.len() > fb.params.len()
                    && let Some(rb) = fb.rest_param
                {
                    let rb_el = rest_elem(rb);
                    for pa in &fa.params[fb.params.len()..] {
                        let (ok, c) = self.check(rb_el, pa.ty)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, any_cycle));
                        }
                    }
                }
                // Extra fixed params in `fb` must be accepted by `fa`'s rest element (if `fa` has a rest param).
                if fb.params.len() > fa.params.len()
                    && let Some(ra) = fa.rest_param
                {
                    let ra_el = rest_elem(ra);
                    for pb in &fb.params[fa.params.len()..] {
                        let (ok, c) = self.check(pb.ty, ra_el)?;
                        any_cycle |= c;
                        if !ok {
                            return Ok((false, any_cycle));
                        }
                    }
                }
                // Contravariant rest parameter check: if `fa` has a rest param and `fb` also does, `fb.rest <: fa.rest`.
                // Note: if `fb` has a rest param and `fa` does NOT, `fa` ignores extra args (JS/TS sound for fewer params).
                if let (Some(ra), Some(rb)) = (fa.rest_param, fb.rest_param) {
                    let (ok, c) = self.check(rest_elem(rb), rest_elem(ra))?;
                    any_cycle |= c;
                    if !ok {
                        return Ok((false, any_cycle));
                    }
                }
                let (ok, c) = self.check(fa.ret, fb.ret)?;
                Ok((ok, any_cycle || c))
            }
            (TypeNode::Promise(pa), TypeNode::Promise(pb)) => self.check(*pa, *pb),
            (TypeNode::Brand(ba), TypeNode::Brand(bb)) => match (ba, bb) {
                (BrandedType::Secret(ia), BrandedType::Secret(ib)) => self.check(*ia, *ib),
                (BrandedType::SecretRef(ka), BrandedType::SecretRef(kb)) => Ok((ka == kb, false)),
                (BrandedType::Redacted(ia), BrandedType::Redacted(ib)) => self.check(*ia, *ib),
                (BrandedType::InternalDurableRef(ia), BrandedType::InternalDurableRef(ib)) => {
                    // Invariant
                    let (ok1, c1) = self.check(*ia, *ib)?;
                    if !ok1 {
                        return Ok((false, c1));
                    }
                    let (ok2, c2) = self.check(*ib, *ia)?;
                    Ok((ok2, c1 || c2))
                }
                (BrandedType::SealedRef(ia), BrandedType::SealedRef(ib)) => self.check(*ia, *ib),
                (BrandedType::DurableDisposable(ia), BrandedType::DurableDisposable(ib)) => {
                    let (ok1, c1) = self.check(*ia, *ib)?;
                    if !ok1 {
                        return Ok((false, c1));
                    }
                    let (ok2, c2) = self.check(*ib, *ia)?;
                    Ok((ok2, c1 || c2))
                }
                (
                    BrandedType::RegisteredError {
                        tag: ta,
                        payload: pa,
                    },
                    BrandedType::RegisteredError {
                        tag: tb,
                        payload: pb,
                    },
                ) => {
                    if ta != tb {
                        return Ok((false, false));
                    }
                    self.check(*pa, *pb)
                }
                (
                    BrandedType::Nominal {
                        brand_id: bia,
                        inner: ia,
                    },
                    BrandedType::Nominal {
                        brand_id: bib,
                        inner: ib,
                    },
                ) => {
                    if bia != bib {
                        return Ok((false, false));
                    }
                    self.check(*ia, *ib)
                }
                _ => Ok((false, false)),
            },
            (TypeNode::TypeParam(ta), TypeNode::TypeParam(tb)) => {
                Ok((ta.name == tb.name && ta.index == tb.index, false))
            }
            _ => Ok((false, false)),
        }
    }
}

fn contains_any_or_poison(root: TypeId, arena: &TypeArena) -> Option<String> {
    let mut visited = HashSet::new();
    let mut stack = vec![root];
    while let Some(id) = stack.pop() {
        if !visited.insert(id) {
            continue;
        }
        match arena.get(id) {
            TypeNode::Any => return Some("Any is forbidden in LockStrict mode".into()),
            TypeNode::Poison(r) => return Some(format!("Poison({r:?})")),
            node => {
                for child in outgoing_edges(node) {
                    if !visited.contains(&child) {
                        stack.push(child);
                    }
                }
            }
        }
    }
    None
}

/// Coinductive structural subtyping check `a <: b` (`ADR-0018 §2.2`).
pub fn is_subtype(
    a: TypeId,
    b: TypeId,
    arena: &TypeArena,
    mode: SubtypeMode,
) -> Result<bool, SubtypeError> {
    if mode == SubtypeMode::LockStrict
        && let Some(why) =
            contains_any_or_poison(a, arena).or_else(|| contains_any_or_poison(b, arena))
    {
        return Err(SubtypeError::Poisoned(why));
    }
    let mut ctx = SubtypeCtx::new(arena, mode);
    let (holds, _) = ctx.check(a, b)?;
    Ok(holds)
}

// ============================================================================
// Coinductive `Storable` & `Wire` Kind Predicates (ADR-0018 §2.2)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KindViolation {
    pub path: String,
    pub reason: String,
}

pub fn check_storable(ty: TypeId, arena: &TypeArena) -> Result<(), KindViolation> {
    let mut visited = HashSet::new();
    check_kind_rec(ty, arena, false, "", &mut visited)
}

pub fn check_wire(ty: TypeId, arena: &TypeArena) -> Result<(), KindViolation> {
    let mut visited = HashSet::new();
    check_kind_rec(ty, arena, true, "", &mut visited)
}

fn check_kind_rec(
    ty: TypeId,
    arena: &TypeArena,
    wire: bool,
    path: &str,
    visited: &mut HashSet<TypeId>,
) -> Result<(), KindViolation> {
    if !visited.insert(ty) {
        return Ok(());
    }
    let at = |suffix: &str| {
        if path.is_empty() {
            suffix.to_owned()
        } else if suffix.starts_with('[') {
            format!("{path}{suffix}")
        } else {
            format!("{path}.{suffix}")
        }
    };
    let fail = |reason: &str| {
        Err(KindViolation {
            path: if path.is_empty() {
                "<root>".into()
            } else {
                path.to_owned()
            },
            reason: reason.to_owned(),
        })
    };

    match arena.get(ty) {
        TypeNode::Never | TypeNode::Unknown | TypeNode::Any | TypeNode::Literal(_) => Ok(()),
        TypeNode::Poison(r) => fail(&format!("unresolved/poisoned type ({r:?})")),
        TypeNode::Primitive(PrimitiveKind::Symbol) => fail("symbol is not serializable"),
        TypeNode::Primitive(_) => Ok(()),
        TypeNode::Builtin(b) => match b {
            BuiltinType::Map { key, value } => {
                check_kind_rec(*key, arena, wire, &at("<mapKey>"), visited)?;
                check_kind_rec(*value, arena, wire, &at("<mapValue>"), visited)
            }
            BuiltinType::Set { elem } => {
                check_kind_rec(*elem, arena, wire, &at("<setElem>"), visited)
            }
            _ => Ok(()),
        },
        TypeNode::Array { elem, .. } => check_kind_rec(*elem, arena, wire, &at("[0]"), visited),
        TypeNode::Tuple(t) => {
            for (i, e) in t.prefix.iter().enumerate() {
                check_kind_rec(e.ty, arena, wire, &at(&format!("[{i}]")), visited)?;
            }
            if let Some(r) = t.rest {
                check_kind_rec(r, arena, wire, &at("[...rest]"), visited)?;
            }
            for (i, e) in t.suffix.iter().enumerate() {
                check_kind_rec(e.ty, arena, wire, &at(&format!("[tail:{i}]")), visited)?;
            }
            Ok(())
        }
        TypeNode::Object(o) => {
            for p in o.props.iter() {
                check_kind_rec(p.ty, arena, wire, &at(&p.name), visited)?;
            }
            if let Some(si) = o.string_index {
                check_kind_rec(si, arena, wire, &at("[string]"), visited)?;
            }
            if let Some(ni) = o.number_index {
                check_kind_rec(ni, arena, wire, &at("[number]"), visited)?;
            }
            Ok(())
        }
        TypeNode::Union(m) | TypeNode::Intersection(m) => {
            for &sub in m.iter() {
                check_kind_rec(sub, arena, wire, path, visited)?;
            }
            Ok(())
        }
        TypeNode::Function(_) => fail("functions/closures are neither Storable nor Wire"),
        TypeNode::Promise(inner) => {
            if wire {
                // Cap'n Web pipelined promise passes Wire (ADR-0018 §2.2)
                check_kind_rec(*inner, arena, wire, &at("<awaited>"), visited)
            } else {
                fail("Promise<T> is not Storable across suspension points")
            }
        }
        TypeNode::Brand(b) => match b {
            BrandedType::Secret(_) => {
                fail("Secret<T> cannot cross suspension points or wire boundaries")
            }
            BrandedType::SecretRef(_) => Ok(()),
            BrandedType::Redacted(inner) => {
                if wire {
                    fail("Redacted<T> cannot cross external wire boundaries")
                } else {
                    check_kind_rec(*inner, arena, wire, path, visited)
                }
            }
            BrandedType::InternalDurableRef(inner) => {
                if wire {
                    fail("InternalDurableRef<T> cannot cross external wire boundaries")
                } else {
                    check_kind_rec(*inner, arena, wire, path, visited)
                }
            }
            BrandedType::SealedRef(inner) => check_kind_rec(*inner, arena, wire, path, visited),
            BrandedType::DurableDisposable(_) => {
                if wire {
                    fail("DurableDisposable<T> cannot cross external wire boundaries")
                } else {
                    fail("DurableDisposable<T> cannot be stored directly in a frame slot")
                }
            }
            BrandedType::RegisteredError { payload, .. } => {
                check_kind_rec(*payload, arena, wire, path, visited)
            }
            BrandedType::Nominal { inner, .. } => {
                check_kind_rec(*inner, arena, wire, path, visited)
            }
        },
        TypeNode::TypeParam(tp) => {
            if let Some(c) = tp.constraint {
                check_kind_rec(c, arena, wire, path, visited)
            } else {
                Ok(())
            }
        }
    }
}
