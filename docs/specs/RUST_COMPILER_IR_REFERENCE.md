# Premier Rust Compiler IR, STIR Subtyping, `napi-rs` FFI & `types.lock` Reference

> **Status: design document, partly implemented.** `crates/premier_ir` and `crates/premier_lock` exist; their types are simpler than the listings here, which were not compared line by line. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); STIR and the Moore-bisimulation subtype checker; `premier_native` and `napi-rs` bindings; Rolldown integration.

> Companion implementation reference to [ADR-0018](../adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md) (v3 reconciled).

Below is the compile-ready Rust specification across `premier_type_oracle`, `premier_ir`, `premier_lock`, and `premier_native` aligned with ADR-0003, ADR-0005, and ADR-0008.

---

## 1. Exact Rust `PremierTypeIR` & Arena Definitions (`premier_type_oracle`)

### 1.1 Exact 16-Variant `TypeNode`, Nominal Brands & `TypeArena`

```rust
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Compact arena handle. Cycles are represented natively via placeholder allocation.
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
            use std::fmt::Write;
            let _ = write!(&mut s, "{:02x}", b);
        }
        s
    }
}

/// Canonical IEEE-754 finite number literal (-0.0 normalized to +0.0).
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

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum LiteralValue {
    Bool(bool),
    Number(CanonicalF64),
    /// Canonical base-10 integer string without leading '+' or redundant zeros.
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
    /// True for exact/fresh object shapes (forbids excess properties on LHS/RHS checks).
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

/// Nominal brand classification tracked structurally-opaque in `is_subtype`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BrandedType {
    /// `Secret<T>`: Never Storable, never Wire. Covariant in `T` only within `Secret`.
    Secret(TypeId),
    /// Storable key-name handle from `ctx.secret("KEY")` (holds only key name, never raw secret value).
    SecretRef(Box<str>),
    /// `Redacted<T>`: Storable (if `T: Storable`), never Wire.
    Redacted(TypeId),
    /// `InternalDurableRef<T>`: Storable, never Wire (internal DO/workflow ref). Invariant in `T`.
    InternalDurableRef(TypeId),
    /// `SealedRef<T>`: Storable & Wire (cryptographically sealed capability token). Covariant in `T`.
    SealedRef(TypeId),
    /// `DurableDisposable<T>`: Resource managed via `using`/`await using` + `EX_TABLE`. Never Wire.
    DurableDisposable(TypeId),
    /// `RegisteredError<Tag, Payload>`: Nominal error registered in `types.lock.errors`.
    RegisteredError {
        tag: Box<str>,
        payload: TypeId,
    },
    /// User-defined opaque nominal brand (e.g., `Brand<T, "UserId">`).
    Nominal {
        brand_id: Box<str>,
        inner: TypeId,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypeParamInfo {
    pub name: Box<str>,
    pub constraint: Option<TypeId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum PoisonReason {
    UnresolvedSymbol,
    CorsaIpcError,
    UnsupportedConstruct,
    CircularAlias,
    InvalidTypeArgument,
}

/// Exact 16-variant `PremierTypeIR` node (ADR-0003).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TypeNode {
    // 1. Bottom type (`never`)
    Never,
    // 2. Safe top type (`unknown`)
    Unknown,
    // 3. Unsound escape hatch (`any`)
    Any,
    // 4. JS primitives (`null`, `undefined`, `void`, `boolean`, `number`, `bigint`, `string`, `symbol`)
    Primitive(PrimitiveKind),
    // 5. Singleton literal types (`true`, `42`, `42n`, `"ok"`)
    Literal(LiteralValue),
    // 6. Structured JS builtins (`Date`, `Uint8Array`, `Map<K,V>`, `Set<T>`, etc.)
    Builtin(BuiltinType),
    // 7. Homogeneous array (`T[]`, `readonly T[]`)
    Array { elem: TypeId, readonly: bool },
    // 8. Variadic tuple (`[A, ...B[], C]`)
    Tuple(TupleShape),
    // 9. Structural object/record with sorted props & optional index signatures
    Object(ObjectShape),
    // 10. Normalized union (`T1 | T2 | ...`)
    Union(Box<[TypeId]>),
    // 11. Normalized intersection (`T1 & T2 & ...`)
    Intersection(Box<[TypeId]>),
    // 12. Callable / Cap'n Web RPC signature
    Function(FunctionSig),
    // 13. `Promise<T>`
    Promise(TypeId),
    // 14. Premier & user nominal brands
    Brand(BrandedType),
    // 15. Unresolved generic type parameter
    TypeParam(TypeParamInfo),
    // 16. Error-recovery sentinel (absorbing in LSP, hard error in CLI/lock)
    Poison(PoisonReason),
}

/// Arena slot supporting two-phase cyclic graph construction.
#[derive(Debug, Clone)]
enum ArenaSlot {
    Reserved,
    Resolved(TypeNode),
}

#[derive(Debug, Default)]
pub struct TypeArena {
    slots: Vec<ArenaSlot>,
    /// Structural interning table for non-placeholder nodes.
    intern: HashMap<TypeNode, TypeId>,
    /// Cached canonical STIR hashes for resolved roots.
    stir_cache: HashMap<TypeId, StirHash>,
}

impl TypeArena {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reserve a `TypeId` before descending into a potentially recursive Corsa type.
    pub fn alloc_placeholder(&mut self) -> TypeId {
        let id = TypeId(self.slots.len() as u32);
        self.slots.push(ArenaSlot::Reserved);
        id
    }

    /// Finalize a previously reserved placeholder. Must be called before reading/hashing.
    pub fn resolve_placeholder(&mut self, id: TypeId, node: TypeNode) {
        let node = self.normalize_node(node);
        debug_assert!(matches!(self.slots[id.0 as usize], ArenaSlot::Reserved));
        self.slots[id.0 as usize] = ArenaSlot::Resolved(node);
        self.stir_cache.remove(&id);
    }

    /// Intern a non-cyclic (or already-linked) node, applying algebraic normalization.
    pub fn intern(&mut self, node: TypeNode) -> TypeId {
        let node = self.normalize_node(node);
        if let Some(&id) = self.intern.get(&node) {
            return id;
        }
        let id = TypeId(self.slots.len() as u32);
        self.slots.push(ArenaSlot::Resolved(node.clone()));
        self.intern.insert(node, id);
        id
    }

    pub fn get(&self, id: TypeId) -> &TypeNode {
        match &self.slots[id.0 as usize] {
            ArenaSlot::Resolved(n) => n,
            ArenaSlot::Reserved => panic!("unresolved TypeId placeholder {:?}", id),
        }
    }

    /// Local algebraic normalization (flattening, sorting, absorbing identities).
    fn normalize_node(&self, node: TypeNode) -> TypeNode {
        match node {
            TypeNode::Object(mut obj) => {
                let mut props = obj.props.into_vec();
                props.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
                obj.props = props.into_boxed_slice();
                TypeNode::Object(obj)
            }
            TypeNode::Union(members) => self.normalize_union(&members),
            TypeNode::Intersection(members) => self.normalize_intersection(&members),
            other => other,
        }
    }

    fn normalize_union(&self, members: &[TypeId]) -> TypeNode {
        let mut flat: Vec<TypeId> = Vec::with_capacity(members.len());
        let mut stack: Vec<TypeId> = members.iter().rev().copied().collect();
        let mut seen = HashSet::new();
        let mut has_true = false;
        let mut has_false = false;

        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            match &self.slots[id.0 as usize] {
                ArenaSlot::Resolved(TypeNode::Union(inner)) => {
                    for &m in inner.iter().rev() {
                        stack.push(m);
                    }
                }
                ArenaSlot::Resolved(TypeNode::Never) => continue,
                ArenaSlot::Resolved(TypeNode::Any) => return TypeNode::Any,
                ArenaSlot::Resolved(TypeNode::Unknown) => return TypeNode::Unknown,
                ArenaSlot::Resolved(TypeNode::Poison(r)) => return TypeNode::Poison(r.clone()),
                ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::Bool(true))) => {
                    has_true = true;
                    flat.push(id);
                }
                ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::Bool(false))) => {
                    has_false = true;
                    flat.push(id);
                }
                _ => flat.push(id),
            }
        }
        // Collapse `true | false` into `boolean` when no other members remain or fold boolean literals.
        if has_true && has_false {
            flat.retain(|&id| !matches!(
                &self.slots[id.0 as usize],
                ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::Bool(_)))
            ));
            if let Some(&bool_id) = self.intern.get(&TypeNode::Primitive(PrimitiveKind::Boolean)) {
                if !flat.contains(&bool_id) {
                    flat.push(bool_id);
                }
            } else {
                // Keep literals if `boolean` wasn't interned yet; canonicalizer folds this too.
                if flat.is_empty() {
                    return TypeNode::Primitive(PrimitiveKind::Boolean);
                }
            }
        }
        // Drop literals subsumed by their widening primitive in the same union.
        let has_prim = |p: PrimitiveKind| {
            flat.iter().any(|&id| matches!(
                &self.slots[id.0 as usize],
                ArenaSlot::Resolved(TypeNode::Primitive(pk)) if *pk == p
            ))
        };
        let has_str = has_prim(PrimitiveKind::String);
        let has_num = has_prim(PrimitiveKind::Number);
        let has_big = has_prim(PrimitiveKind::BigInt);
        let has_bool = has_prim(PrimitiveKind::Boolean);
        flat.retain(|&id| match &self.slots[id.0 as usize] {
            ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::String(_))) => !has_str,
            ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::Number(_))) => !has_num,
            ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::BigInt(_))) => !has_big,
            ArenaSlot::Resolved(TypeNode::Literal(LiteralValue::Bool(_))) => !has_bool,
            _ => true,
        });

        match flat.len() {
            0 => TypeNode::Never,
            1 => match &self.slots[flat[0].0 as usize] {
                ArenaSlot::Resolved(n) => n.clone(),
                ArenaSlot::Reserved => TypeNode::Union(flat.into_boxed_slice()),
            },
            _ => {
                flat.sort_unstable();
                flat.dedup();
                TypeNode::Union(flat.into_boxed_slice())
            }
        }
    }

    fn normalize_intersection(&self, members: &[TypeId]) -> TypeNode {
        let mut flat: Vec<TypeId> = Vec::with_capacity(members.len());
        let mut stack: Vec<TypeId> = members.iter().rev().copied().collect();
        let mut seen = HashSet::new();

        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            match &self.slots[id.0 as usize] {
                ArenaSlot::Resolved(TypeNode::Intersection(inner)) => {
                    for &m in inner.iter().rev() {
                        stack.push(m);
                    }
                }
                ArenaSlot::Resolved(TypeNode::Unknown) => continue,
                ArenaSlot::Resolved(TypeNode::Never) => return TypeNode::Never,
                ArenaSlot::Resolved(TypeNode::Any) => return TypeNode::Any,
                ArenaSlot::Resolved(TypeNode::Poison(r)) => return TypeNode::Poison(r.clone()),
                _ => flat.push(id),
            }
        }
        match flat.len() {
            0 => TypeNode::Unknown,
            1 => match &self.slots[flat[0].0 as usize] {
                ArenaSlot::Resolved(n) => n.clone(),
                ArenaSlot::Reserved => TypeNode::Intersection(flat.into_boxed_slice()),
            },
            _ => {
                flat.sort_unstable();
                flat.dedup();
                TypeNode::Intersection(flat.into_boxed_slice())
            }
        }
    }
}
```

### 1.2 Equi-Recursive Canonical Hashing (Moore Bisimulation Minimization + Tarjan SCC + Canonical μ-DFS)

**Why naive DFS hashing fails:** Two equi-recursively equivalent TypeScript types - e.g., `type A = { h: number; t: A | null }` vs an unfolded `type B = { h: number; t: { h: number; t: B | null } | null }` or differently ordered union arms `{ a: X } | { b: X }` vs `{ b: Y } | { a: Y }`: have different arena graphs and different `TypeId` orderings.

**Canonical 3-Stage Algorithm (`canonical_stir_hash`):**
1. **Reachable Subgraph Extraction:** Collect all `TypeId`s reachable from `root`.
2. **Greatest-Fixpoint Moore Partition Refinement (`G / ~`) + Singleton Union/Intersection Collapse:**
   - Partition reachable nodes by their **local structural signature** (constructor tag + scalar metadata only - zero `TypeId`s).
   - Iteratively refine partitions by `(local_sig, child_class_ranks)`, sorting & deduplicating `child_class_ranks` for `Union`/`Intersection`.
   - Whenever a `Union` or `Intersection` collapses to a single equivalence class (e.g., `type Z = { a: Z } | { a: { a: Z } }`), redirect it to that class and continue until fixed point.
   - **Invariant:** The resulting quotient automaton `G / ~` is the unique minimal regular tree automaton, and every distinct class `ClassId` carries a deterministic `class_rank` independent of `TypeId`, alias names, source order, and finite unfolding.
3. **Tarjan SCC Condensation + Canonical Serialization to SHA-256 (`premier:stir:v1:`):**
   - Run Tarjan's SCC on `G / ~` (in reverse topological order: leaves first).
   - For **acyclic** SCCs (size 1, no self-loop): compute and memoize `StirHash` bottom-up (`O(1)` per edge, zero DAG blowup; `Union`/`Intersection` children hashed in ascending `StirHash` order).
   - For **cyclic** SCCs: perform a single deterministic DFS from the entry class, emitting `TAG_NODE` + local header, `TAG_SCC_REF(dfs_index)` for intra-SCC back/cross-edges (canonical because children are ordered by `class_rank`), and `TAG_EXT_HASH(32B)` for edges exiting to already-hashed lower SCCs.

```rust
const STIR_DOMAIN: &[u8] = b"premier:stir:v1:";

/// Local structural key independent of child `TypeId`s.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct LocalSig(Vec<u8>);

impl LocalSig {
    fn of(node: &TypeNode) -> Self {
        let mut b = Vec::with_capacity(24);
        match node {
            TypeNode::Never => b.push(0x01),
            TypeNode::Unknown => b.push(0x02),
            TypeNode::Any => b.push(0x03),
            TypeNode::Primitive(p) => { b.push(0x04); b.push(*p as u8); }
            TypeNode::Literal(l) => {
                b.push(0x05);
                match l {
                    LiteralValue::Bool(v) => { b.push(1); b.push(*v as u8); }
                    LiteralValue::Number(n) => { b.push(2); b.extend_from_slice(&n.to_bits().to_be_bytes()); }
                    LiteralValue::BigInt(s) => { b.push(3); write_len_str(&mut b, s); }
                    LiteralValue::String(s) => { b.push(4); write_len_str(&mut b, s); }
                }
            }
            TypeNode::Builtin(bi) => {
                b.push(0x06);
                b.push(match bi {
                    BuiltinType::Date => 1,
                    BuiltinType::RegExp => 2,
                    BuiltinType::Uint8Array => 3,
                    BuiltinType::ArrayBuffer => 4,
                    BuiltinType::Url => 5,
                    BuiltinType::Error => 6,
                    BuiltinType::Map { .. } => 7,
                    BuiltinType::Set { .. } => 8,
                });
            }
            TypeNode::Array { readonly, .. } => { b.push(0x07); b.push(*readonly as u8); }
            TypeNode::Tuple(t) => {
                b.push(0x08);
                b.push(t.readonly as u8);
                b.extend_from_slice(&(t.prefix.len() as u32).to_be_bytes());
                for e in t.prefix.iter() { b.push(e.optional as u8); }
                b.push(t.rest.is_some() as u8);
                b.extend_from_slice(&(t.suffix.len() as u32).to_be_bytes());
                for e in t.suffix.iter() { b.push(e.optional as u8); }
            }
            TypeNode::Object(o) => {
                b.push(0x09);
                b.push(o.exact as u8);
                b.push(o.string_index.is_some() as u8);
                b.push(o.number_index.is_some() as u8);
                b.extend_from_slice(&(o.props.len() as u32).to_be_bytes());
                for p in o.props.iter() {
                    write_len_str(&mut b, &p.name);
                    b.push((p.required as u8) | ((p.readonly as u8) << 1));
                }
            }
            TypeNode::Union(_) => b.push(0x0A),
            TypeNode::Intersection(_) => b.push(0x0B),
            TypeNode::Function(f) => {
                b.push(0x0C);
                b.push(f.is_async as u8);
                b.push(f.rest_param.is_some() as u8);
                b.extend_from_slice(&(f.params.len() as u32).to_be_bytes());
                for p in f.params.iter() { b.push(p.optional as u8); }
            }
            TypeNode::Promise(_) => b.push(0x0D),
            TypeNode::Brand(br) => {
                b.push(0x0E);
                match br {
                    BrandedType::Secret(_) => b.push(1),
                    BrandedType::Redacted(_) => b.push(2),
                    BrandedType::InternalDurableRef(_) => b.push(3),
                    BrandedType::SealedRef(_) => b.push(4),
                    BrandedType::DurableDisposable(_) => b.push(5),
                    BrandedType::RegisteredError { tag, .. } => { b.push(6); write_len_str(&mut b, tag); }
                    BrandedType::Nominal { brand_id, .. } => { b.push(7); write_len_str(&mut b, brand_id); }
                }
            }
            TypeNode::TypeParam(tp) => {
                b.push(0x0F);
                write_len_str(&mut b, &tp.name);
                b.push(tp.constraint.is_some() as u8);
            }
            TypeNode::Poison(r) => {
                b.push(0x10);
                b.push(match r {
                    PoisonReason::UnresolvedSymbol => 1,
                    PoisonReason::CorsaIpcError => 2,
                    PoisonReason::UnsupportedConstruct => 3,
                    PoisonReason::CircularAlias => 4,
                    PoisonReason::InvalidTypeArgument => 5,
                });
            }
        }
        Self(b)
    }
}

fn write_len_str(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(&(s.len() as u32).to_be_bytes());
    buf.extend_from_slice(s.as_bytes());
}

fn children_of(node: &TypeNode, out: &mut Vec<TypeId>) {
    out.clear();
    match node {
        TypeNode::Never | TypeNode::Unknown | TypeNode::Any
        | TypeNode::Primitive(_) | TypeNode::Literal(_) | TypeNode::Poison(_) => {}
        TypeNode::Builtin(bi) => match bi {
            BuiltinType::Map { key, value } => { out.push(*key); out.push(*value); }
            BuiltinType::Set { elem } => out.push(*elem),
            _ => {}
        },
        TypeNode::Array { elem, .. } | TypeNode::Promise(elem) => out.push(*elem),
        TypeNode::Tuple(t) => {
            out.extend(t.prefix.iter().map(|e| e.ty));
            if let Some(r) = t.rest { out.push(r); }
            out.extend(t.suffix.iter().map(|e| e.ty));
        }
        TypeNode::Object(o) => {
            out.extend(o.props.iter().map(|p| p.ty));
            if let Some(s) = o.string_index { out.push(s); }
            if let Some(n) = o.number_index { out.push(n); }
        }
        TypeNode::Union(ms) | TypeNode::Intersection(ms) => out.extend_from_slice(ms),
        TypeNode::Function(f) => {
            out.extend(f.params.iter().map(|p| p.ty));
            if let Some(r) = f.rest_param { out.push(r); }
            out.push(f.ret);
        }
        TypeNode::Brand(br) => match br {
            BrandedType::Secret(t) | BrandedType::Redacted(t)
            | BrandedType::InternalDurableRef(t) | BrandedType::SealedRef(t)
            | BrandedType::DurableDisposable(t)
            | BrandedType::RegisteredError { payload: t, .. }
            | BrandedType::Nominal { inner: t, .. } => out.push(*t),
        },
        TypeNode::TypeParam(tp) => {
            if let Some(c) = tp.constraint { out.push(c); }
        }
    }
}

fn is_unordered_set(node: &TypeNode) -> bool {
    matches!(node, TypeNode::Union(_) | TypeNode::Intersection(_))
}

/// Computes the exact equi-recursive canonical SHA-256 STIR hash for `root`.
pub fn canonical_stir_hash(root: TypeId, arena: &TypeArena) -> StirHash {
    // Stage 1: Collect reachable subgraph
    let mut nodes: Vec<TypeId> = Vec::new();
    let mut idx_map: HashMap<TypeId, usize> = HashMap::new();
    let mut stack = vec![root];
    let mut child_buf = Vec::new();

    while let Some(tid) = stack.pop() {
        if idx_map.contains_key(&tid) { continue; }
        let idx = nodes.len();
        idx_map.insert(tid, idx);
        nodes.push(tid);
        children_of(arena.get(tid), &mut child_buf);
        for &c in child_buf.iter().rev() {
            if !idx_map.contains_key(&c) { stack.push(c); }
        }
    }

    let n = nodes.len();
    let local_sigs: Vec<LocalSig> = nodes.iter().map(|&t| LocalSig::of(arena.get(t))).collect();
    let unordered: Vec<bool> = nodes.iter().map(|&t| is_unordered_set(arena.get(t))).collect();
    let adj: Vec<Vec<usize>> = nodes.iter().map(|&t| {
        children_of(arena.get(t), &mut child_buf);
        child_buf.iter().map(|c| idx_map[c]).collect()
    }).collect();

    // Stage 2: Moore Partition Refinement with singleton Union/Intersection collapse
    let mut class_of: Vec<usize> = vec![0; n];
    let mut num_classes: usize;
    {
        let mut uniq: Vec<&LocalSig> = local_sigs.iter().collect();
        uniq.sort();
        uniq.dedup();
        num_classes = uniq.len();
        for i in 0..n {
            class_of[i] = uniq.binary_search(&&local_sigs[i]).unwrap();
        }
    }

    // Redirect array for collapsed singleton Union/Intersection nodes (initially identity)
    let mut alias_to: Vec<usize> = (0..n).collect();
    let resolve_alias = |mut u: usize, alias: &[usize]| -> usize {
        while alias[u] != u { u = alias[u]; }
        u
    };

    loop {
        let mut collapsed_any = false;
        // Check if any Union/Intersection has all children in the same class
        for i in 0..n {
            let ri = resolve_alias(i, &alias_to);
            if ri == i && unordered[i] && !adj[i].is_empty() {
                let first_c = class_of[resolve_alias(adj[i][0], &alias_to)];
                if adj[i].iter().all(|&v| class_of[resolve_alias(v, &alias_to)] == first_c) {
                    let target = resolve_alias(adj[i][0], &alias_to);
                    if target != i {
                        alias_to[i] = target;
                        collapsed_any = true;
                    }
                }
            }
        }

        let mut keys: Vec<(usize, Vec<usize>)> = Vec::with_capacity(n);
        for i in 0..n {
            let u = resolve_alias(i, &alias_to);
            let mut c_ranks: Vec<usize> = adj[u].iter()
                .map(|&v| class_of[resolve_alias(v, &alias_to)])
                .collect();
            if unordered[u] {
                c_ranks.sort_unstable();
                c_ranks.dedup();
            }
            keys.push((class_of[u], c_ranks));
        }

        let mut uniq = keys.clone();
        uniq.sort();
        uniq.dedup();
        let next_num = uniq.len();
        for i in 0..n {
            class_of[i] = uniq.binary_search(&keys[i]).unwrap();
        }
        if next_num == num_classes && !collapsed_any {
            break;
        }
        num_classes = next_num;
    }

    // Build minimal quotient graph G / ~ (indexed by canonical class_rank 0..num_classes)
    let mut rep_of_class: Vec<usize> = vec![usize::MAX; num_classes];
    for i in 0..n {
        let u = resolve_alias(i, &alias_to);
        let c = class_of[u];
        if rep_of_class[c] == usize::MAX { rep_of_class[c] = u; }
    }
    let q_adj: Vec<Vec<usize>> = (0..num_classes).map(|c| {
        let u = rep_of_class[c];
        let mut cs: Vec<usize> = adj[u].iter()
            .map(|&v| class_of[resolve_alias(v, &alias_to)])
            .collect();
        if unordered[u] {
            cs.sort_unstable();
            cs.dedup();
        }
        cs
    }).collect();

    // Stage 3: Tarjan SCC on quotient graph G / ~
    let sccs = tarjan_scc(num_classes, &q_adj);
    let mut scc_of = vec![0usize; num_classes];
    for (sid, comp) in sccs.iter().enumerate() {
        for &c in comp { scc_of[c] = sid; }
    }

    let mut hash_of: Vec<Option<StirHash>> = vec![None; num_classes];
    let root_class = class_of[resolve_alias(0, &alias_to)];

    // Process SCCs in reverse topological order (Tarjan outputs sinks first!)
    for (sid, comp) in sccs.iter().enumerate() {
        let is_cyclic = comp.len() > 1 || q_adj[comp[0]].contains(&comp[0]);
        if !is_cyclic {
            let c = comp[0];
            let u = rep_of_class[c];
            let mut hasher = Sha256::new();
            hasher.update(STIR_DOMAIN);
            hasher.update([0x01]); // Acyclic node tag
            hasher.update(&local_sigs[u].0);
            let mut child_hashes: Vec<[u8; 32]> = q_adj[c].iter()
                .map(|&ch| hash_of[ch].unwrap().0)
                .collect();
            if unordered[u] { child_hashes.sort_unstable(); }
            hasher.update(&(child_hashes.len() as u32).to_be_bytes());
            for h in child_hashes { hasher.update(h); }
            hash_of[c] = Some(StirHash(hasher.finalize().into()));
        } else {
            // Cyclic SCC: each entry point gets a canonical μ-DFS digest.
            // Only need root_class or classes referenced by parent SCCs; compute per member.
            for &entry in comp {
                let mut hasher = Sha256::new();
                hasher.update(STIR_DOMAIN);
                hasher.update([0x02]); // Cyclic μ-SCC tag
                let mut dfs_num: HashMap<usize, u32> = HashMap::new();
                fn emit_cyclic(
                    c: usize,
                    sid: usize,
                    scc_of: &[usize],
                    rep_of_class: &[usize],
                    local_sigs: &[LocalSig],
                    q_adj: &[Vec<usize>],
                    hash_of: &[Option<StirHash>],
                    dfs_num: &mut HashMap<usize, u32>,
                    hasher: &mut Sha256,
                ) {
                    if scc_of[c] != sid {
                        hasher.update([0xF1]); // External acyclic/lower SCC hash
                        hasher.update(hash_of[c].unwrap().0);
                        return;
                    }
                    if let Some(&id) = dfs_num.get(&c) {
                        hasher.update([0xF2]); // Intra-SCC back/DAG ref (canonical DFS index)
                        hasher.update(id.to_be_bytes());
                        return;
                    }
                    let id = dfs_num.len() as u32;
                    dfs_num.insert(c, id);
                    hasher.update([0xF0]); // New intra-SCC node
                    hasher.update(&local_sigs[rep_of_class[c]].0);
                    hasher.update(&(q_adj[c].len() as u32).to_be_bytes());
                    // q_adj[c] is ALREADY canonically ordered (by field order or canonical class_rank)!
                    for &ch in &q_adj[c] {
                        emit_cyclic(ch, sid, scc_of, rep_of_class, local_sigs, q_adj, hash_of, dfs_num, hasher);
                    }
                }
                emit_cyclic(
                    entry, sid, &scc_of, &rep_of_class, &local_sigs,
                    &q_adj, &hash_of, &mut dfs_num, &mut hasher,
                );
                hash_of[entry] = Some(StirHash(hasher.finalize().into()));
            }
        }
    }

    hash_of[root_class].unwrap()
}

fn tarjan_scc(n: usize, adj: &[Vec<usize>]) -> Vec<Vec<usize>> {
    struct State<'a> {
        adj: &'a [Vec<usize>],
        index: u32,
        indices: Vec<u32>,
        lowlink: Vec<u32>,
        on_stack: Vec<bool>,
        stack: Vec<usize>,
        out: Vec<Vec<usize>>,
    }
    fn strongconnect(v: usize, st: &mut State<'_>) {
        st.indices[v] = st.index;
        st.lowlink[v] = st.index;
        st.index += 1;
        st.stack.push(v);
        st.on_stack[v] = true;
        for &w in &st.adj[v] {
            if st.indices[w] == u32::MAX {
                strongconnect(w, st);
                st.lowlink[v] = st.lowlink[v].min(st.lowlink[w]);
            } else if st.on_stack[w] {
                st.lowlink[v] = st.lowlink[v].min(st.indices[w]);
            }
        }
        if st.lowlink[v] == st.indices[v] {
            let mut comp = Vec::new();
            while let Some(w) = st.stack.pop() {
                st.on_stack[w] = false;
                comp.push(w);
                if w == v { break; }
            }
            comp.sort_unstable();
            st.out.push(comp);
        }
    }
    let mut st = State {
        adj,
        index: 0,
        indices: vec![u32::MAX; n],
        lowlink: vec![0; n],
        on_stack: vec![false; n],
        stack: Vec::new(),
        out: Vec::new(),
    };
    for v in 0..n {
        if st.indices[v] == u32::MAX {
            strongconnect(v, &mut st);
        }
    }
    st.out
}
```

---

## 2. Exact Structural Subtyping (`is_subtype`), `Storable`/`Wire` Kinds & Class A/B/C Proof

### 2.1 Coinductive `is_subtype(a, b, arena)` with Speculative Rollback

**Critical Soundness Detail:** When backtracking across RHS unions (`a <: b1 | b2`) or LHS intersections (`a1 & a2 <: b`), a failed branch MUST roll back any coinductive pairs `(x, y)` inserted into `visited` during that failed branch, otherwise they could falsely validate a subsequent branch. `AssumptionTrail` provides O(1) checkpoint/rollback.

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubtypeMode {
    /// LSP diagnostics: `Poison` is absorbing (`Ok(true)`), TS assignability for `any`.
    LspAbsorbing,
    /// `premier_lock` / CLI strict compatibility: `Poison` is a hard error; `any` on LHS is
    /// treated as `unknown` (cannot narrow `any -> T` silently on a sleeping frame!).
    LockStrict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubtypeError {
    Poisoned(PoisonReason),
}

struct AssumptionTrail {
    set: HashSet<(TypeId, TypeId)>,
    trail: Vec<(TypeId, TypeId)>,
}

impl AssumptionTrail {
    fn new() -> Self {
        Self { set: HashSet::new(), trail: Vec::new() }
    }
    fn checkpoint(&self) -> usize {
        self.trail.len()
    }
    fn rollback(&mut self, mark: usize) {
        while self.trail.len() > mark {
            if let Some(pair) = self.trail.pop() {
                self.set.remove(&pair);
            }
        }
    }
    fn assume(&mut self, pair: (TypeId, TypeId)) {
        if self.set.insert(pair) {
            self.trail.push(pair);
        }
    }
    fn contains(&self, pair: &(TypeId, TypeId)) -> bool {
        self.set.contains(pair)
    }
}

pub fn is_subtype(
    a: TypeId,
    b: TypeId,
    arena: &TypeArena,
    mode: SubtypeMode,
) -> Result<bool, SubtypeError> {
    let mut trail = AssumptionTrail::new();
    is_subtype_coinductive(a, b, arena, mode, &mut trail)
}

fn is_subtype_coinductive(
    a: TypeId,
    b: TypeId,
    arena: &TypeArena,
    mode: SubtypeMode,
    trail: &mut AssumptionTrail,
) -> Result<bool, SubtypeError> {
    if a == b { return Ok(true); }
    if trail.contains(&(a, b)) { return Ok(true); }

    let na = arena.get(a);
    let nb = arena.get(b);

    // 1. Poison handling (ADR-0003)
    match (na, nb) {
        (TypeNode::Poison(r), _) | (_, TypeNode::Poison(r)) => {
            return match mode {
                SubtypeMode::LspAbsorbing => Ok(true),
                SubtypeMode::LockStrict => Err(SubtypeError::Poisoned(r.clone())),
            };
        }
        _ => {}
    }

    // 2. Bottom / Top / Any
    if matches!(na, TypeNode::Never) || matches!(nb, TypeNode::Unknown) {
        return Ok(true);
    }
    if matches!(nb, TypeNode::Any) {
        return Ok(true);
    }
    if matches!(na, TypeNode::Any) {
        return Ok(matches!(mode, SubtypeMode::LspAbsorbing));
    }

    // 3. Structural Union / Intersection distribution (BEFORE inserting assumption)
    if let TypeNode::Union(as_) = na {
        for &ai in as_.iter() {
            if !is_subtype_coinductive(ai, b, arena, mode, trail)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    if let TypeNode::Intersection(bs) = nb {
        for &bi in bs.iter() {
            if !is_subtype_coinductive(a, bi, arena, mode, trail)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    if let TypeNode::Union(bs) = nb {
        // Completeness rule: `boolean <: (true | false | ...)`
        if matches!(na, TypeNode::Primitive(PrimitiveKind::Boolean)) {
            let has_t = bs.iter().any(|&x| matches!(arena.get(x), TypeNode::Literal(LiteralValue::Bool(true))));
            let has_f = bs.iter().any(|&x| matches!(arena.get(x), TypeNode::Literal(LiteralValue::Bool(false))));
            if has_t && has_f { return Ok(true); }
        }
        for &bi in bs.iter() {
            let mark = trail.checkpoint();
            if is_subtype_coinductive(a, bi, arena, mode, trail)? {
                return Ok(true);
            }
            trail.rollback(mark);
        }
        return Ok(false);
    }
    if let TypeNode::Intersection(as_) = na {
        // Fast path: any single conjunct satisfies `b`
        for &ai in as_.iter() {
            let mark = trail.checkpoint();
            if is_subtype_coinductive(ai, b, arena, mode, trail)? {
                return Ok(true);
            }
            trail.rollback(mark);
        }
        // Merged-object rule: `{ a: string } & { b: number } <: { a: string; b: number }`
        if let TypeNode::Object(ob) = nb {
            let obj_conjuncts: Vec<&ObjectShape> = as_.iter()
                .filter_map(|&ai| match arena.get(ai) {
                    TypeNode::Object(oa) => Some(oa),
                    _ => None,
                })
                .collect();
            if !obj_conjuncts.is_empty() {
                trail.assume((a, b));
                return is_merged_objects_subtype(&obj_conjuncts, ob, arena, mode, trail);
            }
        }
        return Ok(false);
    }

    // 4. Coinductive hypothesis for structural recursion
    trail.assume((a, b));

    // 5. Constructor-directed rules
    match (na, nb) {
        (TypeNode::Primitive(p1), TypeNode::Primitive(p2)) => {
            Ok(p1 == p2 || (*p1 == PrimitiveKind::Undefined && *p2 == PrimitiveKind::Void))
        }
        (TypeNode::Literal(l1), TypeNode::Literal(l2)) => Ok(l1 == l2),
        (TypeNode::Literal(l), TypeNode::Primitive(p)) => Ok(matches!(
            (l, p),
            (LiteralValue::Bool(_), PrimitiveKind::Boolean)
                | (LiteralValue::Number(_), PrimitiveKind::Number)
                | (LiteralValue::BigInt(_), PrimitiveKind::BigInt)
                | (LiteralValue::String(_), PrimitiveKind::String)
        )),

        // Nominal Brands: NEVER strip or forge across branded/unbranded boundary
        (TypeNode::Brand(b1), TypeNode::Brand(b2)) => match (b1, b2) {
            (BrandedType::Secret(t1), BrandedType::Secret(t2))
            | (BrandedType::Redacted(t1), BrandedType::Redacted(t2))
            | (BrandedType::SealedRef(t1), BrandedType::SealedRef(t2))
            | (BrandedType::DurableDisposable(t1), BrandedType::DurableDisposable(t2)) => {
                is_subtype_coinductive(*t1, *t2, arena, mode, trail)
            }
            (BrandedType::InternalDurableRef(t1), BrandedType::InternalDurableRef(t2)) => {
                // Invariant: internal durable refs support both read & write
                Ok(is_subtype_coinductive(*t1, *t2, arena, mode, trail)?
                    && is_subtype_coinductive(*t2, *t1, arena, mode, trail)?)
            }
            (
                BrandedType::RegisteredError { tag: t1, payload: p1 },
                BrandedType::RegisteredError { tag: t2, payload: p2 },
            ) => Ok(t1 == t2 && is_subtype_coinductive(*p1, *p2, arena, mode, trail)?),
            (
                BrandedType::Nominal { brand_id: id1, inner: i1 },
                BrandedType::Nominal { brand_id: id2, inner: i2 },
            ) => Ok(id1 == id2 && is_subtype_coinductive(*i1, *i2, arena, mode, trail)?),
            _ => Ok(false),
        },

        (TypeNode::Builtin(bi1), TypeNode::Builtin(bi2)) => match (bi1, bi2) {
            (BuiltinType::Date, BuiltinType::Date)
            | (BuiltinType::RegExp, BuiltinType::RegExp)
            | (BuiltinType::Uint8Array, BuiltinType::Uint8Array)
            | (BuiltinType::ArrayBuffer, BuiltinType::ArrayBuffer)
            | (BuiltinType::Url, BuiltinType::Url)
            | (BuiltinType::Error, BuiltinType::Error) => Ok(true),
            (BuiltinType::Map { key: k1, value: v1 }, BuiltinType::Map { key: k2, value: v2 }) => {
                Ok(is_subtype_coinductive(*k1, *k2, arena, mode, trail)?
                    && is_subtype_coinductive(*v1, *v2, arena, mode, trail)?)
            }
            (BuiltinType::Set { elem: e1 }, BuiltinType::Set { elem: e2 }) => {
                is_subtype_coinductive(*e1, *e2, arena, mode, trail)
            }
            _ => Ok(false),
        },

        (TypeNode::Array { elem: e1, readonly: ro1 }, TypeNode::Array { elem: e2, readonly: ro2 }) => {
            if *ro1 && !*ro2 && matches!(mode, SubtypeMode::LspAbsorbing) {
                return Ok(false);
            }
            is_subtype_coinductive(*e1, *e2, arena, mode, trail)
        }

        (TypeNode::Tuple(t1), TypeNode::Array { elem: e2, readonly: ro2 }) => {
            if t1.readonly && !*ro2 && matches!(mode, SubtypeMode::LspAbsorbing) {
                return Ok(false);
            }
            for el in t1.prefix.iter().chain(t1.suffix.iter()) {
                if !is_subtype_coinductive(el.ty, *e2, arena, mode, trail)? {
                    return Ok(false);
                }
                if el.optional && !accepts_undefined(*e2, arena) {
                    return Ok(false);
                }
            }
            if let Some(rest) = t1.rest {
                if !is_subtype_coinductive(rest, *e2, arena, mode, trail)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }

        (TypeNode::Tuple(t1), TypeNode::Tuple(t2)) => {
            is_tuple_subtype(t1, t2, arena, mode, trail)
        }

        (TypeNode::Object(oa), TypeNode::Object(ob)) => {
            is_object_subtype(oa, ob, arena, mode, trail)
        }

        (TypeNode::Promise(t1), TypeNode::Promise(t2)) => {
            is_subtype_coinductive(*t1, *t2, arena, mode, trail)
        }

        // Functions: CONTRAVARIANT in params, COVARIANT in return (ADR-0008)
        (TypeNode::Function(f1), TypeNode::Function(f2)) => {
            is_function_subtype(f1, f2, arena, mode, trail)
        }

        (TypeNode::TypeParam(tp1), TypeNode::TypeParam(tp2)) if tp1.name == tp2.name => Ok(true),
        (TypeNode::TypeParam(tp1), _) => match tp1.constraint {
            Some(c) => is_subtype_coinductive(c, b, arena, mode, trail),
            None => Ok(false),
        },

        _ => Ok(false),
    }
}

fn accepts_undefined(ty: TypeId, arena: &TypeArena) -> bool {
    match arena.get(ty) {
        TypeNode::Unknown | TypeNode::Any | TypeNode::Primitive(PrimitiveKind::Undefined)
        | TypeNode::Primitive(PrimitiveKind::Void) => true,
        TypeNode::Union(ms) => ms.iter().any(|&m| accepts_undefined(m, arena)),
        _ => false,
    }
}

fn is_object_subtype(
    oa: &ObjectShape,
    ob: &ObjectShape,
    arena: &TypeArena,
    mode: SubtypeMode,
    trail: &mut AssumptionTrail,
) -> Result<bool, SubtypeError> {
    // 1. Exactness / excess property guard
    if ob.exact && ob.string_index.is_none() {
        for pa in oa.props.iter() {
            if ob.props.binary_search_by(|p| p.name.as_bytes().cmp(pa.name.as_bytes())).is_err() {
                return Ok(false);
            }
        }
        if oa.string_index.is_some() || oa.number_index.is_some() {
            return Ok(false);
        }
    }

    // 2. Check every property required/declared by `ob`
    for pb in ob.props.iter() {
        match oa.props.binary_search_by(|p| p.name.as_bytes().cmp(pb.name.as_bytes())) {
            Ok(idx) => {
                let pa = &oa.props[idx];
                // Optional on LHS CANNOT satisfy required on RHS
                if pb.required && !pa.required {
                    return Ok(false);
                }
                if !is_subtype_coinductive(pa.ty, pb.ty, arena, mode, trail)? {
                    return Ok(false);
                }
            }
            Err(_) => {
                // Missing on LHS: fails if required on RHS (index sig does NOT prove key existence)
                if pb.required {
                    return Ok(false);
                }
                // Optional on RHS: if LHS has a matching index sig, its value must be compatible
                let idx_ty = if pb.name.parse::<u32>().is_ok() {
                    oa.number_index.or(oa.string_index)
                } else {
                    oa.string_index
                };
                if let Some(va) = idx_ty {
                    if !is_subtype_coinductive(va, pb.ty, arena, mode, trail)? {
                        return Ok(false);
                    }
                }
            }
        }
    }

    // 3. String index signature on RHS
    if let Some(vb_str) = ob.string_index {
        // Open LHS without index sig may carry arbitrary excess props unless exact
        if oa.string_index.is_none() && !oa.exact {
            return Ok(false);
        }
        if let Some(va_str) = oa.string_index {
            if !is_subtype_coinductive(va_str, vb_str, arena, mode, trail)? {
                return Ok(false);
            }
        }
        if let Some(va_num) = oa.number_index {
            if !is_subtype_coinductive(va_num, vb_str, arena, mode, trail)? {
                return Ok(false);
            }
        }
        for pa in oa.props.iter() {
            if !is_subtype_coinductive(pa.ty, vb_str, arena, mode, trail)? {
                return Ok(false);
            }
            if !pa.required && !accepts_undefined(vb_str, arena) {
                return Ok(false);
            }
        }
    }

    // 4. Number index signature on RHS
    if let Some(vb_num) = ob.number_index {
        if oa.number_index.is_none() && oa.string_index.is_none() && !oa.exact {
            return Ok(false);
        }
        if let Some(va_num) = oa.number_index {
            if !is_subtype_coinductive(va_num, vb_num, arena, mode, trail)? {
                return Ok(false);
            }
        } else if let Some(va_str) = oa.string_index {
            if !is_subtype_coinductive(va_str, vb_num, arena, mode, trail)? {
                return Ok(false);
            }
        }
        for pa in oa.props.iter().filter(|p| p.name.parse::<u32>().is_ok()) {
            if !is_subtype_coinductive(pa.ty, vb_num, arena, mode, trail)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn is_merged_objects_subtype(
    conjuncts: &[&ObjectShape],
    ob: &ObjectShape,
    arena: &TypeArena,
    mode: SubtypeMode,
    trail: &mut AssumptionTrail,
) -> Result<bool, SubtypeError> {
    for pb in ob.props.iter() {
        let mut found_req = false;
        let mut satisfied = false;
        for oa in conjuncts {
            if let Ok(idx) = oa.props.binary_search_by(|p| p.name.as_bytes().cmp(pb.name.as_bytes())) {
                let pa = &oa.props[idx];
                if pa.required { found_req = true; }
                let mark = trail.checkpoint();
                if is_subtype_coinductive(pa.ty, pb.ty, arena, mode, trail)? {
                    satisfied = true;
                } else {
                    trail.rollback(mark);
                }
            }
        }
        if pb.required && !found_req { return Ok(false); }
        if !satisfied && (pb.required || found_req) { return Ok(false); }
    }
    Ok(true)
}

fn is_tuple_subtype(
    t1: &TupleShape,
    t2: &TupleShape,
    arena: &TypeArena,
    mode: SubtypeMode,
    trail: &mut AssumptionTrail,
) -> Result<bool, SubtypeError> {
    let min1 = t1.prefix.iter().filter(|e| !e.optional).count() + t1.suffix.len();
    let min2 = t2.prefix.iter().filter(|e| !e.optional).count() + t2.suffix.len();
    if min1 < min2 { return Ok(false); }
    let max1 = if t1.rest.is_some() { usize::MAX } else { t1.prefix.len() + t1.suffix.len() };
    let max2 = if t2.rest.is_some() { usize::MAX } else { t2.prefix.len() + t2.suffix.len() };
    if max1 > max2 { return Ok(false); }

    // Compare fixed prefix/suffix + rest element-wise
    let prefix_check = t1.prefix.len().max(t2.prefix.len());
    for i in 0..prefix_check {
        let e1 = t1.prefix.get(i).map(|e| (e.ty, e.optional)).or_else(|| t1.rest.map(|r| (r, false)));
        let e2 = t2.prefix.get(i).map(|e| (e.ty, e.optional)).or_else(|| t2.rest.map(|r| (r, false)));
        if let (Some((ty1, opt1)), Some((ty2, opt2))) = (e1, e2) {
            if opt1 && !opt2 && !accepts_undefined(ty2, arena) { return Ok(false); }
            if !is_subtype_coinductive(ty1, ty2, arena, mode, trail)? { return Ok(false); }
        }
    }
    if let (Some(r1), Some(r2)) = (t1.rest, t2.rest) {
        if !is_subtype_coinductive(r1, r2, arena, mode, trail)? { return Ok(false); }
    }
    for (s1, s2) in t1.suffix.iter().rev().zip(t2.suffix.iter().rev()) {
        if !is_subtype_coinductive(s1.ty, s2.ty, arena, mode, trail)? { return Ok(false); }
    }
    Ok(true)
}

fn is_function_subtype(
    f1: &FunctionSig,
    f2: &FunctionSig,
    arena: &TypeArena,
    mode: SubtypeMode,
    trail: &mut AssumptionTrail,
) -> Result<bool, SubtypeError> {
    // Covariant return: f1.ret <: f2.ret
    if !is_subtype_coinductive(f1.ret, f2.ret, arena, mode, trail)? {
        return Ok(false);
    }
    // Contravariant params: f1 must accept every call valid for f2.
    // f1 cannot require MORE args than f2 provides.
    let f1_req = f1.params.iter().filter(|p| !p.optional).count();
    let f2_req = f2.params.iter().filter(|p| !p.optional).count();
    if f1_req > f2_req {
        return Ok(false);
    }
    let max_pos = f1.params.len().max(f2.params.len());
    for i in 0..max_pos {
        let p2 = f2.params.get(i).map(|p| (p.ty, p.optional)).or_else(|| f2.rest_param.map(|r| (r, true)));
        let p1 = f1.params.get(i).map(|p| (p.ty, p.optional)).or_else(|| f1.rest_param.map(|r| (r, true)));
        match (p2, p1) {
            // f2 supplies arg, f1 accepts it: f2_arg <: f1_param (contravariant!)
            (Some((ty2, opt2)), Some((ty1, opt1))) => {
                if opt2 && !opt1 && !accepts_undefined(ty1, arena) {
                    return Ok(false);
                }
                if !is_subtype_coinductive(ty2, ty1, arena, mode, trail)? {
                    return Ok(false);
                }
            }
            // f2 supplies extra arg that f1 ignores: valid in JS/TS & RPC!
            (Some(_), None) => {}
            // f1 declares optional param beyond f2's arity: valid!
            (None, Some((_, true))) | (None, None) => {}
            // f1 requires param beyond f2's arity: invalid!
            (None, Some((_, false))) => return Ok(false),
        }
    }
    if let (Some(r2), Some(r1)) = (f2.rest_param, f1.rest_param) {
        if !is_subtype_coinductive(r2, r1, arena, mode, trail)? {
            return Ok(false);
        }
    }
    Ok(true)
}
```

### 2.2 Coinductive `Storable` & `Wire` Kind Predicates

| `TypeNode` / Brand | `Storable` (DO SQLite / Frame) | `Wire` (Cap'n Web RPC / HTTP) | Notes |
|---|---|---|---|
| `Never`, `Literal`, `Primitive` (≠ `Symbol`) | Yes | Yes | `Symbol` forbidden in both |
| `Unknown`, `Any` | **No** | **No** | Must be validated via Standard Schema v1.1 |
| `Array`, `Tuple`, `Object`, `Union`, `Intersection` | Recursive (all children) | Recursive (all children) | Coinductive `visited: HashSet<TypeId>` |
| `Builtin` (`Date`, `Uint8Array`, `ArrayBuffer`, `URL`, `Map`, `Set`, `RegExp`, `Error`) | Yes (recursive for `Map`/`Set`) | Yes (except `RegExp` optional; `Error` via `RegisteredError`) | Structured-clone safe |
| `Function` | **No** | **Yes** iff Cap'n Web stub (params & ret `Wire`/`Promise<Wire>`) | Callables cannot sleep in SQLite |
| `Promise<T>` | **No** | **Yes** iff `T: Wire` (RPC return only) | Unwrapped at `await` |
| `Brand::Secret<T>` | **No** | **No** | Taint-blocked from disk & wire |
| `Brand::Redacted<T>` | Yes (if `T: Storable`) | **No** | May persist internally, never leaves boundary |
| `Brand::InternalDurableRef<T>` | Yes | **No** | Internal DO/workflow handle |
| `Brand::SealedRef<T>` | Yes | Yes | Sealed capability token |
| `Brand::DurableDisposable<T>` | **No** (tracked by `using`/`EX_TABLE`) | **No** | Must dispose or re-acquire on resume |
| `Brand::RegisteredError` | Yes (if payload `Storable`) | Yes (if payload `Wire`) | Tagged error registry |
| `Brand::Nominal` | Recursive (`inner`) | Recursive (`inner`) | Preserves brand tag |
| `Poison` | `Err(Poisoned)` | `Err(Poisoned)` | Absorbing in LSP, hard error in CLI |

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundaryKind {
    Storable,
    Wire,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KindViolation {
    pub offender: TypeId,
    pub path: Vec<Box<str>>,
    pub reason: &'static str,
}

pub fn check_boundary_kind(
    root: TypeId,
    kind: BoundaryKind,
    arena: &TypeArena,
) -> Result<(), KindViolation> {
    let mut visited = HashSet::new();
    let mut path = Vec::new();
    check_kind_rec(root, kind, arena, &mut visited, &mut path)
}

fn check_kind_rec(
    ty: TypeId,
    kind: BoundaryKind,
    arena: &TypeArena,
    visited: &mut HashSet<TypeId>,
    path: &mut Vec<Box<str>>,
) -> Result<(), KindViolation> {
    if !visited.insert(ty) { return Ok(()); }
    let fail = |reason: &'static str, path: &[Box<str>]| Err(KindViolation {
        offender: ty,
        path: path.to_vec(),
        reason,
    });

    match arena.get(ty) {
        TypeNode::Never | TypeNode::Literal(_) => Ok(()),
        TypeNode::Primitive(PrimitiveKind::Symbol) => fail("symbol is neither Storable nor Wire", path),
        TypeNode::Primitive(_) => Ok(()),
        TypeNode::Unknown | TypeNode::Any => fail("untyped unknown/any requires explicit Standard Schema", path),
        TypeNode::Poison(_) => fail("poisoned unresolved type", path),
        TypeNode::Builtin(bi) => match bi {
            BuiltinType::Map { key, value } => {
                check_kind_rec(*key, kind, arena, visited, path)?;
                check_kind_rec(*value, kind, arena, visited, path)
            }
            BuiltinType::Set { elem } => check_kind_rec(*elem, kind, arena, visited, path),
            BuiltinType::RegExp if kind == BoundaryKind::Wire => fail("RegExp is not Wire-safe", path),
            _ => Ok(()),
        },
        TypeNode::Array { elem, .. } => check_kind_rec(*elem, kind, arena, visited, path),
        TypeNode::Tuple(t) => {
            for e in t.prefix.iter().chain(t.suffix.iter()) {
                check_kind_rec(e.ty, kind, arena, visited, path)?;
            }
            if let Some(r) = t.rest { check_kind_rec(r, kind, arena, visited, path)?; }
            Ok(())
        }
        TypeNode::Object(o) => {
            for p in o.props.iter() {
                path.push(p.name.clone());
                check_kind_rec(p.ty, kind, arena, visited, path)?;
                path.pop();
            }
            if let Some(s) = o.string_index { check_kind_rec(s, kind, arena, visited, path)?; }
            if let Some(n) = o.number_index { check_kind_rec(n, kind, arena, visited, path)?; }
            Ok(())
        }
        TypeNode::Union(ms) | TypeNode::Intersection(ms) => {
            for &m in ms.iter() { check_kind_rec(m, kind, arena, visited, path)?; }
            Ok(())
        }
        TypeNode::Function(f) => match kind {
            BoundaryKind::Storable => fail("functions cannot be persisted in durable frames", path),
            BoundaryKind::Wire => {
                for p in f.params.iter() { check_kind_rec(p.ty, BoundaryKind::Wire, arena, visited, path)?; }
                if let Some(r) = f.rest_param { check_kind_rec(r, BoundaryKind::Wire, arena, visited, path)?; }
                check_kind_rec(f.ret, BoundaryKind::Wire, arena, visited, path)
            }
        },
        TypeNode::Promise(inner) => match kind {
            BoundaryKind::Storable => fail("Promise cannot be stored across suspension; await it first", path),
            BoundaryKind::Wire => check_kind_rec(*inner, BoundaryKind::Wire, arena, visited, path),
        },
        TypeNode::Brand(br) => match (br, kind) {
            (BrandedType::Secret(_), _) => fail("Secret<T> cannot cross Storable or Wire boundaries", path),
            (BrandedType::SecretRef(_), BoundaryKind::Storable) => Ok(()),
            (BrandedType::SecretRef(_), BoundaryKind::Wire) => fail("SecretRef cannot cross Wire boundary", path),
            (BrandedType::Redacted(t), BoundaryKind::Storable) => check_kind_rec(*t, kind, arena, visited, path),
            (BrandedType::Redacted(_), BoundaryKind::Wire) => fail("Redacted<T> cannot cross Wire boundary", path),
            (BrandedType::InternalDurableRef(_), BoundaryKind::Storable) => Ok(()),
            (BrandedType::InternalDurableRef(_), BoundaryKind::Wire) => fail("InternalDurableRef<T> cannot leak over Wire", path),
            (BrandedType::SealedRef(_), _) => Ok(()),
            (BrandedType::DurableDisposable(_), _) => fail("DurableDisposable must be closed or re-acquired; not Storable/Wire", path),
            (BrandedType::RegisteredError { payload, .. }, _) => check_kind_rec(*payload, kind, arena, visited, path),
            (BrandedType::Nominal { inner, .. }, _) => check_kind_rec(*inner, kind, arena, visited, path),
        },
        TypeNode::TypeParam(tp) => match tp.constraint {
            Some(c) => check_kind_rec(c, kind, arena, visited, path),
            None => fail("unconstrained generic type parameter violates boundary kind", path),
        },
    }
}
```

### 2.3 Exact Proof of Class A vs Class B vs Class C Classification (`premier_lock`)

Let a running deployment $V_1$ be upgraded in-place to $V_2$ while frames are suspended in SQLite and external $V_1$ RPC clients remain live.

**Theorem (Operational Soundness of In-Place Upgrade $V_1 \to V_2$):**
A sleeping frame $\sigma_1 = (L, \rho_1, \ell_1, \chi_1)$ suspended at label $L$ with slot map $\rho_1$, loop stack $\ell_1$, and handler stack $\chi_1$, receiving resolved await value $v_1 : R_1(L)$, executes without type-tag confusion or control-flow corruption under $V_2$ **if and only if**:
1. **Label Preservation:** $L \in \text{Labels}(V_2)$ (or $L$ maps via `META.labelToPc` alias).
2. **Control-Flow Stack Identity:** $\text{enclosingLoops}(V_1, L) = \text{enclosingLoops}(V_2, L)$ and $\text{enclosingHandlers}(V_1, L) = \text{enclosingHandlers}(V_2, L)$. *(Proof: `CompRecord` `{t:3, targetLabel}` jumps and `EX_TABLE` exception unwinding depend on exact lexical nesting; mutating either causes orphaned `finally` cleanup or mismatched `$f.$loop` cursor structures.)*
3. **Covariant Frame Subtyping:** Let $\text{Frame}(V, L)$ be the `ObjectShape` whose properties are the live slots at $L$ (required iff slot cannot safely default to `undefined`). Because $V_1$ code no longer executes after resume, every live reference in $\rho_1$ is consumed exclusively at $V_2$'s types; therefore **covariant** $\text{Frame}(V_1, L) <: \text{Frame}(V_2, L)$ guarantees every read in $V_2$ observes a valid member of its static type, and dropping dead $V_1$ slots is sound by object width subtyping.
4. **Covariant Await Result:** $R_1(L) <: R_2(L)$ (the effect dispatched by $V_1$ resolves to $v_1 : R_1(L)$, consumed by $V_2$ at $R_2(L)$).
5. **Covariant Function Return:** $\text{Return}(V_2, f) <: \text{Return}(V_1, f)$ (parent workflows from $V_1$ awaiting $f$ expect $\text{Return}(V_1, f)$).
6. **RPC Contravariant Params / Covariant Returns:** For every RPC endpoint $m$, $\text{Fn}(V_2, m) <: \text{Fn}(V_1, m)$ $\iff$ $\text{Params}(V_1, m) <: \text{Params}(V_2, m)$ and $\text{Return}(V_2, m) <: \text{Return}(V_1, m)$ and $\text{Errors}(V_2, m) <: \text{Errors}(V_1, m)$.

**Classification Decision Table (Exhaustive & Disjoint):**
- **Class A (`SafeAutoUpgrade`):** All 6 invariants hold directly with `SubtypeMode::LockStrict` returning `Ok(true)`, AND all additions are purely additive (new workflows, new labels, new RPC methods, new tables, new nullable columns, new error tags not added to existing RPC return unions).
- **Class B (`ExpandAndContractRequired`):** At least one invariant fails directly, **AND** every failing transition is covered by a verified Expand-and-Contract record in `types.lock.migrations` (e.g., registered `migrateFrame` whose `fromHash == oldFrameHash && toHash == newFrameHash`, `labelAlias` keeping `L_old` routable in `META.labelToPc`, version-pinned handler routing during drain, or `@deprecated` dual-schema RPC shim). Build succeeds with structured warnings and emits migration plan.
- **Class C (`HardBreaking`):** Any invariant fails **without** a covering Expand-and-Contract record, **OR** any `SubtypeError::Poisoned(_)` occurs in `LockStrict` mode, **OR** a persisted table/column is dropped or narrowed (`!(OldCol <: NewCol)`). **Hard failure in CI/deploy.**

---

## 3. Exact Rust `CfgIr` Definitions (`premier_ir`)

```rust
use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct BlockId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct SlotId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct Pc(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct LoopId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(transparent)]
pub struct HandlerId(pub u32);

/// Byte span in original source file (matches `oxc_span::Span`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct SourceSpan {
    pub start: u32,
    pub end: u32,
}

/// Opaque handle into per-function lowered JS ANF-Lite expression pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(transparent)]
pub struct JsExprId(pub u32);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SlotKind {
    Param { index: u32, name: Box<str> },
    Local { name: Box<str>, mutable: bool },
    /// ANF-Lite hoisted temporary live across a suspension boundary.
    Temp,
    CatchBinding { handler: HandlerId, name: Box<str> },
    UsingResource { handler: HandlerId, name: Box<str>, is_async: bool },
    /// `$f.$loop[loop_id]` cursor/iterator state.
    LoopIter { loop_id: LoopId },
    /// Holds ADR-0005 `CompRecord` (`0 | {t:1,v} | {t:2,v} | {t:3,targetLabel} | {t:4,reason}`).
    CompRecord { handler: HandlerId },
    /// Receives `$r` on resume from a `Suspend` terminator.
    ResumeResult { suspend_label: Box<str> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotMeta {
    pub id: SlotId,
    pub kind: SlotKind,
    pub ty: TypeId,
    /// Stable serialized frame field name (e.g., `"userId"` or `"$t3"`).
    pub frame_key: Box<str>,
    /// True iff liveness analysis proves this slot is live across >= 1 `Suspend`.
    /// Non-promoted slots remain ordinary JS `let` variables inside a single switch case.
    pub promoted_to_frame: bool,
    pub span: SourceSpan,
}

/// Exact ADR-0005 completion record representation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CompRecordIr {
    /// `0`: normal completion
    Normal,
    /// `{ t: 1, v }`: abrupt return
    Return(Option<SlotId>),
    /// `{ t: 2, v }`: abrupt throw
    Throw(SlotId),
    /// `{ t: 3, targetLabel }`: labeled break/continue across `finally`
    TargetJump { target_label: Box<str> },
    /// `{ t: 4, reason }`: workflow cancel / abort
    Cancel { reason: SlotId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum FrameEffectIr {
    AwaitPromise { expr: JsExprId },
    Step { step_name: Box<str>, fn_expr: JsExprId, options: Option<JsExprId> },
    Sleep { duration_expr: JsExprId },
    WaitForEvent { event_name: Box<str>, options: Option<JsExprId> },
    RpcCall { target: Box<str>, args: Box<[SlotId]> },
    AsyncDispose { resource_slot: SlotId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Instr {
    Assign { dst: SlotId, expr: JsExprId, span: SourceSpan },
    Copy { dst: SlotId, src: SlotId, span: SourceSpan },
    Eval { expr: JsExprId, span: SourceSpan },
    /// Clears dead frame slot (`$f.s = undefined`) immediately after last use.
    DropSlot { slot: SlotId },
    EnterLoop { loop_id: LoopId, init_iter: Option<SlotId>, span: SourceSpan },
    ExitLoop { loop_id: LoopId, span: SourceSpan },
    EnterUsing { slot: SlotId, handler: HandlerId, is_async: bool, span: SourceSpan },
    SetComp { comp_slot: SlotId, record: CompRecordIr, span: SourceSpan },
    ClearComp { comp_slot: SlotId },
    LoadResumeValue { dst: SlotId, span: SourceSpan },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AbruptKind {
    Break,
    Continue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Terminator {
    Goto { target: BlockId },
    Branch { cond: SlotId, then_bb: BlockId, else_bb: BlockId, span: SourceSpan },
    Switch { discr: SlotId, cases: Box<[(JsExprId, BlockId)]>, default: BlockId, span: SourceSpan },
    /// Durable suspension point: yields `FrameEffect` and resumes at `resume_bb` (`META.labelToPc`).
    Suspend {
        label: Box<str>,
        effect: FrameEffectIr,
        resume_bb: BlockId,
        resume_slot: Option<SlotId>,
        result_ty: TypeId,
        span: SourceSpan,
    },
    Return { value: Option<SlotId>, span: SourceSpan },
    Throw { value: SlotId, span: SourceSpan },
    /// End of `finally`: dispatches ADR-0005 `CompRecord` (`0`, `t:1`, `t:2`, `t:3`, `t:4`).
    ResumeComp { comp_slot: SlotId, fallthrough_bb: BlockId, span: SourceSpan },
    /// `break`/`continue` to a labeled loop/block (lowers to `SetComp(t:3)` if crossing `finally`).
    AbruptTarget { target_label: Box<str>, target_bb: BlockId, kind: AbruptKind, span: SourceSpan },
    Unreachable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoopKind {
    While,
    DoWhile,
    For,
    ForOf,
    ForAwaitOf,
    ForIn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoopInfo {
    pub id: LoopId,
    /// Deterministic structural or user label (recorded in `types.lock.enclosingLoops`).
    pub label: Box<str>,
    pub kind: LoopKind,
    pub parent: Option<LoopId>,
    pub header_bb: BlockId,
    pub body_bb: BlockId,
    pub continue_bb: BlockId,
    pub exit_bb: BlockId,
    pub iter_slot: Option<SlotId>,
    pub contains_suspend: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExHandlerKind {
    Catch,
    Finally,
    UsingSyncDispose,
    UsingAsyncDispose,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandlerInfo {
    pub id: HandlerId,
    /// Deterministic structural label (recorded in `types.lock.enclosingHandlers`).
    pub label: Box<str>,
    pub kind: ExHandlerKind,
    pub parent: Option<HandlerId>,
    pub handler_bb: BlockId,
    /// `None` for binding-less `catch { ... }` (lowers to `ExEntry.slot_or_depth = -1`).
    pub binding_slot: Option<SlotId>,
    pub comp_slot: Option<SlotId>,
}

/// Runtime `EX_TABLE` row (ADR-0005). Sorted innermost-first by `[try_start_pc, try_end_pc)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExEntry {
    pub try_start_pc: u32,
    pub try_end_pc: u32,
    pub handler_pc: u32,
    pub kind: ExHandlerKind,
    /// Slot index in `$f`, OR `-1` for binding-less `catch { ... }` (ADR-0005).
    pub slot_or_depth: i32,
}

#[derive(Debug, Clone)]
pub struct BasicBlock {
    pub id: BlockId,
    pub instrs: Vec<Instr>,
    pub term: Terminator,
    pub enclosing_loop: Option<LoopId>,
    pub enclosing_handler: Option<HandlerId>,
    /// Assigned PC after linearization (populated by `premier_lower`).
    pub assigned_pc: Option<Pc>,
}

#[derive(Debug, Clone)]
pub struct FunctionIr {
    pub symbol_id: Box<str>,
    pub name: Box<str>,
    pub module_path: Box<str>,
    pub is_workflow: bool,
    pub is_async: bool,
    pub return_ty: TypeId,
    pub params: Box<[SlotId]>,
    pub slots: Vec<SlotMeta>,
    pub blocks: Vec<BasicBlock>,
    pub entry_bb: BlockId,
    pub loops: Vec<LoopInfo>,
    pub handlers: Vec<HandlerInfo>,
    pub expr_pool: Vec<Box<str>>, // Lowered JS ANF-Lite expression snippets referencing slot tokens
}

/// Compact bitset for backward liveness dataflow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivenessBitset {
    words: Box<[u64]>,
    num_bits: u32,
}

impl LivenessBitset {
    pub fn empty(num_bits: u32) -> Self {
        let len = (num_bits as usize).div_ceil(64);
        Self { words: vec![0u64; len].into_boxed_slice(), num_bits }
    }
    #[inline]
    pub fn set(&mut self, slot: SlotId) {
        let i = slot.0 as usize;
        self.words[i / 64] |= 1u64 << (i % 64);
    }
    #[inline]
    pub fn clear(&mut self, slot: SlotId) {
        let i = slot.0 as usize;
        self.words[i / 64] &= !(1u64 << (i % 64));
    }
    #[inline]
    pub fn contains(&self, slot: SlotId) -> bool {
        let i = slot.0 as usize;
        (self.words[i / 64] & (1u64 << (i % 64))) != 0
    }
    /// `self |= other`; returns `true` iff any bit changed.
    pub fn union_with(&mut self, other: &Self) -> bool {
        let mut changed = false;
        for (a, &b) in self.words.iter_mut().zip(other.words.iter()) {
            let next = *a | b;
            if next != *a { *a = next; changed = true; }
        }
        changed
    }
    pub fn iter_ones(&self) -> impl Iterator<Item = SlotId> + '_ {
        self.words.iter().enumerate().flat_map(|(wi, &w)| {
            let mut cur = w;
            std::iter::from_fn(move || {
                if cur == 0 { return None; }
                let tz = cur.trailing_zeros();
                cur &= cur - 1;
                Some(SlotId((wi as u32) * 64 + tz))
            })
        })
    }
}

/// Backward liveness fixpoint INCLUDING implicit `EX_TABLE` exception edges!
/// Without exception edges, slots read inside `catch`/`finally` would be prematurely dropped.
pub struct LivenessResult {
    pub live_in: Vec<LivenessBitset>,
    pub live_out: Vec<LivenessBitset>,
    /// Exact set of slots live at each `Suspend` point (keyed by suspend block ID).
    pub live_at_suspend: BTreeMap<BlockId, LivenessBitset>,
}

pub fn compute_liveness(func: &FunctionIr, block_uses: &[LivenessBitset], block_defs: &[LivenessBitset]) -> LivenessResult {
    let n_blocks = func.blocks.len();
    let n_slots = func.slots.len() as u32;
    let mut live_in: Vec<LivenessBitset> = (0..n_blocks).map(|_| LivenessBitset::empty(n_slots)).collect();
    let mut live_out: Vec<LivenessBitset> = (0..n_blocks).map(|_| LivenessBitset::empty(n_slots)).collect();

    let mut changed = true;
    while changed {
        changed = false;
        for b in (0..n_blocks).rev() {
            let bb = &func.blocks[b];
            let mut out = LivenessBitset::empty(n_slots);

            // 1. Normal control-flow successors
            for succ in block_successors(&bb.term) {
                out.union_with(&live_in[succ.0 as usize]);
            }
            // 2. Implicit exception edge to enclosing catch/finally/using handler
            if let Some(hid) = bb.enclosing_handler {
                let h = &func.handlers[hid.0 as usize];
                let mut h_in = live_in[h.handler_bb.0 as usize].clone();
                if let Some(bind) = h.binding_slot {
                    h_in.clear(bind); // Defined on handler entry
                }
                out.union_with(&h_in);
            }

            // live_in[b] = use[b] U (out[b] \ def[b])
            let mut inp = out.clone();
            for (w, &d) in inp.words.iter_mut().zip(block_defs[b].words.iter()) {
                *w &= !d;
            }
            inp.union_with(&block_uses[b]);

            if out != live_out[b] || inp != live_in[b] {
                live_out[b] = out;
                live_in[b] = inp;
                changed = true;
            }
        }
    }

    let mut live_at_suspend = BTreeMap::new();
    for bb in &func.blocks {
        if let Terminator::Suspend { resume_bb, resume_slot, .. } = &bb.term {
            let mut live = live_in[resume_bb.0 as usize].clone();
            if let Some(rs) = resume_slot {
                live.clear(*rs); // Written on resume, not needed before suspension
            }
            live_at_suspend.insert(bb.id, live);
        }
    }

    LivenessResult { live_in, live_out, live_at_suspend }
}

fn block_successors(term: &Terminator) -> Vec<BlockId> {
    match term {
        Terminator::Goto { target } => vec![*target],
        Terminator::Branch { then_bb, else_bb, .. } => vec![*then_bb, *else_bb],
        Terminator::Switch { cases, default, .. } => {
            let mut v: Vec<BlockId> = cases.iter().map(|(_, b)| *b).collect();
            v.push(*default);
            v
        }
        Terminator::Suspend { resume_bb, .. } => vec![*resume_bb],
        Terminator::ResumeComp { fallthrough_bb, .. } => vec![*fallthrough_bb],
        Terminator::AbruptTarget { target_bb, .. } => vec![*target_bb],
        Terminator::Return { .. } | Terminator::Throw { .. } | Terminator::Unreachable => vec![],
    }
}

/// Runtime `META` object emitted alongside every lowered durable state machine (ADR-0005).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoweredMeta {
    pub function_id: Box<str>,
    pub function_hash: Box<str>,
    /// Suspension label -> resume PC (`META.labelToPc`).
    pub label_to_pc: BTreeMap<Box<str>, u32>,
    /// Labeled `break`/`continue` target -> PC for `CompRecord { t: 3, targetLabel }` (`META.targetLabelToPc`).
    pub target_label_to_pc: BTreeMap<Box<str>, u32>,
    /// Resume PC -> ordered UTF-8-sorted live frame slot names (`META.liveSlotNames`).
    pub live_slot_names: BTreeMap<u32, Box<[Box<str>]>>,
    /// Runtime `EX_TABLE` sorted innermost-first.
    pub ex_table: Box<[ExEntry]>,
    /// Base64-VLQ delta-encoded `(pcDelta, lineDelta, colDelta, lenDelta)` tuples separated by `;` (`META.pcMap`).
    pub pc_map: Box<str>,
}
```

**`META.pcMap` VLQ Encoding Spec:**
- Each PC entry `0..N` is separated by `;` and encodes 4 signed Base64-VLQ integers (standard Source Map v3 alphabet `A-Za-z0-9+/`): `[pc_delta, line_delta, col_delta, span_len]`, where `line` and `col` are 0-indexed UTF-16 offsets matching V8 stack frames. Runtime decodes a single PC in `O(pc)` with zero heap allocations for durable stack-trace reconstruction.

---

## 4. Exact `napi-rs` FFI Contract (`premier_native` ↔ `@premierdev/vite`)

### 4.1 Zero-Copy Multi-Environment Session Architecture (`sharedDuringBuild: true`)

Vite 8's Environment API invokes plugin hooks across 4 environments (`client`, `worker`, `cell`, `container`) against the same source modules. Marshaling `TypeArena`, Oxc ASTs, or `CfgIr` across N-API on every `transform()` call would copy megabytes 4× per module.

**Design:**
- Expose a single opaque `#[napi] pub struct PremierCompilerSession` holding `Arc<SessionInner>`.
- `@premierdev/vite` creates ONE `PremierCompilerSession` per Vite server/build (`sharedDuringBuild: true`) and shares it across all 4 environments.
- Inside `SessionInner`:
  - `phase0: ArcSwap<Phase0State>`: immutable `Arc<TypeArena>`, Corsa type map, RPC/workflow/error registries, computed once in `buildStart` and incrementally invalidated on HMR `file_changed`.
  - `ir_cache: DashMap<(Box<str>, [u8; 32]), Arc<OnceCell<Arc<ModuleIr>>>>`: **single-flight cache** keyed by `(posix_module_id, blake3_source_hash)`. When all 4 Vite environments call `transformModule` concurrently via `Promise.all`, Oxc parsing + semantic analysis + `CfgIr` + liveness runs **EXACTLY ONCE**; each environment then runs only its fast target-specific lowering (`ClientStub` / `WorkerBridge` / `CellStateMachine` / `ContainerEntry`).
- Large binary outputs (`sourceMapBytes`, `lockfileBytes`) cross FFI as `napi::bindgen_prelude::Buffer` (zero-copy Rust `Vec<u8>` ownership handoff to V8 `ArrayBuffer` external memory).

### 4.2 Exact `#[napi(object)]` & `#[napi]` Definitions (`premier_native`)

```rust
use napi::bindgen_prelude::{Buffer, Result as NapiResult};
use napi_derive::napi;

#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ViteEnvironmentKind {
    Client,
    Worker,
    Cell,
    Container,
}

#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagnosticSeverity {
    Error,
    Warning,
    Info,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct PremierDiagnostic {
    /// E.g., `"E101"`..`"E517"`, `"W301"`
    pub code: String,
    pub severity: DiagnosticSeverity,
    pub message: String,
    pub file: String,
    pub start: u32,
    pub end: u32,
    pub line: u32,
    pub column: u32,
    pub help: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct SessionConfig {
    pub workspace_root: String,
    pub tsconfig_path: String,
    pub lockfile_path: String,
    /// `true` in `vite build` / CI (strict `Poison` = hard error); `false` in dev HMR.
    pub strict_mode: bool,
    pub corsa_socket_path: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct Phase0AnalyzeRequest {
    /// POSIX repo-relative entry files (or empty to scan tsconfig project).
    pub entry_files: Vec<String>,
    /// Optional dirty files for incremental HMR re-analysis.
    pub changed_files: Option<Vec<String>>,
    /// Whether to emit updated `types.lock` bytes in the response.
    pub emit_lockfile: bool,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct Phase0AnalyzeResponse {
    /// Monotonic generation counter for cache coherence across Vite's 4 environments.
    pub generation: u32,
    pub analyzed_modules: u32,
    pub workflow_count: u32,
    pub rpc_count: u32,
    pub diagnostics: Vec<PremierDiagnostic>,
    pub has_errors: bool,
    /// Zero-copy UTF-8 JSON bytes of canonical `types.lock` v1 (when `emit_lockfile == true`).
    pub lockfile_bytes: Option<Buffer>,
    pub lockfile_integrity: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct TransformModuleRequest {
    /// POSIX repo-relative module ID (matches Vite `id` normalized to workspace root).
    pub module_id: String,
    /// UTF-8 source bytes (passed as zero-copy Buffer or String; Buffer avoids V8->UTF-8 copy on disk reads).
    pub source_utf8: Buffer,
    pub environment: ViteEnvironmentKind,
    pub source_map: bool,
    /// Expected Phase 0 generation (guards against stale HMR races).
    pub expected_generation: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct TransformModuleResponse {
    /// True if module required no Premier lowering (Vite can skip replacement).
    pub unchanged: bool,
    /// Transformed JS/ESM code (returned as String directly for Rollup/Rolldown `TransformResult.code`).
    pub code: String,
    /// Zero-copy JSON SourceMap v3 bytes when `source_map == true`.
    pub source_map_bytes: Option<Buffer>,
    /// Virtual modules or side-effect imports synthesized (e.g., Standard Schema validators).
    pub extra_deps: Vec<String>,
    pub diagnostics: Vec<PremierDiagnostic>,
    /// True if this call hit the shared single-flight `ModuleIr` cache across Vite environments.
    pub ir_cache_hit: bool,
}

#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffClass {
    /// Safe auto-upgrade (zero downtime).
    ClassA,
    /// Requires Expand-and-Contract (covered by registered migrator / alias / version pin).
    ClassB,
    /// Hard breaking change (blocked unless explicit force/drain).
    ClassC,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct LockDiffItem {
    pub class: DiffClass,
    pub registry: String,
    pub symbol_path: String,
    pub summary: String,
    pub old_hash: Option<String>,
    pub new_hash: Option<String>,
    pub migration_hint: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct LockDiffRequest {
    /// Existing `types.lock` UTF-8 bytes (e.g., from git HEAD or production deployment).
    pub baseline_lock_bytes: Buffer,
    /// Candidate `types.lock` UTF-8 bytes (omit to diff against current session's Phase 0 state).
    pub candidate_lock_bytes: Option<Buffer>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct LockDiffResponse {
    pub highest_class: DiffClass,
    pub class_a_count: u32,
    pub class_b_count: u32,
    pub class_c_count: u32,
    pub items: Vec<LockDiffItem>,
    pub baseline_integrity_valid: bool,
    pub candidate_integrity: String,
}

#[napi]
pub struct PremierCompilerSession {
    // inner: Arc<SessionInner>,
}

#[napi]
impl PremierCompilerSession {
    #[napi(constructor)]
    pub fn new(_config: SessionConfig) -> NapiResult<Self> {
        todo!("initialize Oxc allocator pool, Corsa IPC handle, DashMap caches")
    }

    #[napi]
    pub async fn phase0_analyze(&self, _req: Phase0AnalyzeRequest) -> NapiResult<Phase0AnalyzeResponse> {
        todo!("run Phase 0 graph + Corsa type extraction on Tokio/Rayon pool")
    }

    #[napi]
    pub async fn transform_module(&self, _req: TransformModuleRequest) -> NapiResult<TransformModuleResponse> {
        todo!("single-flight ModuleIr lookup + environment-specific lowering")
    }

    #[napi]
    pub async fn diff_lockfile(&self, _req: LockDiffRequest) -> NapiResult<LockDiffResponse> {
        todo!("reconstruct TypeArena from both lockfiles + run LockStrict is_subtype classifier")
    }

    #[napi]
    pub fn invalidate_files(&self, _module_ids: Vec<String>) -> u32 {
        todo!("evict dirty entries from ir_cache and bump generation")
    }
}
```

---

## 5. Canonical `types.lock` v1 Formal JSON Schema & Determinism Rules (`premier_lock`)

### 5.1 Eight-Registry Formal Rust Schema

```rust
use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};

/// Canonical `types.lock` v1 document (ADR-0008).
/// All maps are `BTreeMap` -> guaranteed UTF-8 lexicographic key order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypesLockV1 {
    pub schema_version: u32, // ALWAYS `1`
    /// `lock1:<64-hex>` (`premier:lock:v1:` SHA-256) over minified RFC 8785 JCS JSON of this document with `integrity` omitted.
    pub integrity: Box<str>,
    /// Registry 1: Content-addressed STIR type pool (`stir1:<64-hex>` -> canonical STIR JSON).
    pub types: BTreeMap<Box<str>, LockStirNode>,
    /// Registry 2: Durable workflows & durable functions.
    pub workflows: BTreeMap<Box<str>, LockWorkflow>,
    /// Registry 3: Stateful Durable Cells (`premier.cell`).
    pub cells: BTreeMap<Box<str>, LockCell>,
    /// Registry 4: Cap'n Web RPC endpoints.
    pub rpc: BTreeMap<Box<str>, LockRpcEndpoint>,
    /// Registry 5: Typed workflow signals / pub-sub events.
    pub events: BTreeMap<Box<str>, LockEvent>,
    /// Registry 6: Persisted SQLite / KV storage tables.
    pub tables: BTreeMap<Box<str>, LockTable>,
    /// Registry 7: `RegisteredError` catalog.
    pub errors: BTreeMap<Box<str>, LockRegisteredError>,
    /// Registry 8: Active Expand-and-Contract migration records.
    pub migrations: BTreeMap<Box<str>, LockMigration>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockWorkflow {
    pub module: Box<str>, // POSIX repo-relative path, e.g. "src/workflows/order.ts"
    pub params_hash: Box<str>,
    pub return_type_hash: Box<str>,
    pub function_hash: Box<str>,
    pub suspension_points: BTreeMap<Box<str>, LockSuspensionPoint>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LabelKind {
    Explicit,
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Jurisdiction {
    Eu,
    Fedramp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockSuspensionPoint {
    pub label_kind: LabelKind,
    pub frame_hash: Box<str>,
    pub await_result_hash: Box<str>,
    /// Ordered outermost -> innermost enclosing loop descriptors (`"<kind>:<label>"`).
    pub enclosing_loops: Box<[Box<str>]>,
    /// Ordered outermost -> innermost enclosing handler descriptors (`"<kind>:<label>"`).
    pub enclosing_handlers: Box<[Box<str>]>,
    /// Sorted map: frame slot key -> `stir1:<64-hex>` hash.
    pub live_slots: BTreeMap<Box<str>, LockSlotEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_of: Option<Box<str>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockSlotEntry {
    pub type_hash: Box<str>,
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockCell {
    pub module: Box<str>,
    pub state_type_hash: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jurisdiction: Option<Jurisdiction>,
    pub methods: BTreeMap<Box<str>, LockRpcMethod>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alarm_handler: Option<LockWorkflow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRpcEndpoint {
    pub module: Box<str>,
    pub method: LockRpcMethod,
    pub auth_scope: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deprecated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRpcMethod {
    pub contract_hash: Box<str>,
    pub params_hash: Box<str>,
    pub return_type_hash: Box<str>,
    pub error_union_hash: Box<str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockEvent {
    pub module: Box<str>,
    pub payload_type_hash: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_type_hash: Option<Box<str>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockTable {
    pub module: Box<str>,
    pub primary_key: Box<[Box<str>]>,
    pub columns: BTreeMap<Box<str>, LockColumn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockColumn {
    pub type_hash: Box<str>,
    pub nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_default: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRegisteredError {
    pub module: Box<str>,
    pub payload_type_hash: Box<str>,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MigrationPhase {
    Expand,
    Dual,
    Contract,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockMigration {
    pub registry: Box<str>,
    pub target_symbol: Box<str>,
    pub from_hash: Box<str>,
    pub to_hash: Box<str>,
    pub migrator_symbol: Box<str>,
    pub migrator_hash: Box<str>,
    pub phase: MigrationPhase,
}

/// Self-contained serialized STIR node in `types.lock.types` (cyclic references point to `stir1:` keys or local μ-vars).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum LockStirNode {
    Never,
    Unknown,
    Any,
    Prim { p: PrimitiveKind },
    Lit { v: LiteralValue },
    Builtin { b: Box<str>, #[serde(skip_serializing_if = "Option::is_none")] args: Option<Box<[Box<str>]>> },
    Array { elem: Box<str>, #[serde(skip_serializing_if = "Option::is_none")] readonly: Option<bool> },
    Tuple {
        prefix: Box<[LockTupleElem]>,
        #[serde(skip_serializing_if = "Option::is_none")] rest: Option<Box<str>>,
        #[serde(skip_serializing_if = "Option::is_none")] suffix: Option<Box<[LockTupleElem]>>,
        #[serde(skip_serializing_if = "Option::is_none")] readonly: Option<bool>,
    },
    Obj {
        props: BTreeMap<Box<str>, LockPropSpec>,
        #[serde(skip_serializing_if = "Option::is_none")] string_index: Option<Box<str>>,
        #[serde(skip_serializing_if = "Option::is_none")] number_index: Option<Box<str>>,
        #[serde(skip_serializing_if = "Option::is_none")] exact: Option<bool>,
    },
    /// Sorted strictly by UTF-8 byte order of member `stir1:` hashes.
    Union { members: Box<[Box<str>]> },
    /// Sorted strictly by UTF-8 byte order of member `stir1:` hashes.
    Intersection { members: Box<[Box<str>]> },
    Fn {
        params: Box<[LockParamSpec]>,
        #[serde(skip_serializing_if = "Option::is_none")] rest: Option<Box<str>>,
        ret: Box<str>,
        #[serde(skip_serializing_if = "Option::is_none")] is_async: Option<bool>,
    },
    Promise { inner: Box<str> },
    Brand { brand: Box<str>, #[serde(skip_serializing_if = "Option::is_none")] tag: Option<Box<str>>, inner: Box<str> },
    TypeParam { name: Box<str>, #[serde(skip_serializing_if = "Option::is_none")] constraint: Option<Box<str>> },
    /// Equi-recursive binder for cyclic SCCs (`recVar` uses 0-based De Bruijn index).
    Mu { body: Box<LockStirNode> },
    RecVar { depth: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockTupleElem {
    pub ty: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockPropSpec {
    pub ty: Box<str>,
    pub req: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ro: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockParamSpec {
    pub ty: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
}
```

### 5.2 Exact Hash Domain Prefixes & Serialization Determinism Rules

1. **Domain-Separated SHA-256 Prefixes (64 lowercase hex chars):**
   - `premier:stir:v1:` → `stir1:<64-hex>` (individual STIR type in `types`)
   - `premier:frame:v1:` → `frame1:<64-hex>` (suspension point: `label` + `enclosingLoops` + `enclosingHandlers` + `liveSlots` + `awaitResultHash`)
   - `premier:fn:v1:` → `fn1:<64-hex>` (workflow/durable function: `paramsHash` + `returnTypeHash` + sorted `suspensionPoints`)
   - `premier:rpc:v1:` → `rpc1:<64-hex>` (RPC contract: `paramsHash` + `returnTypeHash` + `errorUnionHash`)
   - `premier:migrator:v1:` → `mig1:<64-hex>` (migrator AST/signature fingerprint)
   - `premier:lock:v1:` → `lock1:<64-hex>` (top-level `integrity` computed over **minified RFC 8785 JCS JSON** of `TypesLockV1` with the `"integrity"` field omitted)
2. **Canonical Formatting Guarantees (Minimal, Merge-Friendly Git Diffs):**
   - **Encoding:** UTF-8 without BOM, LF (`\n`) line endings only, trailing `\n`, 2-space indentation.
   - **Key Order:** Strictly UTF-8 byte-lexicographic (`BTreeMap<Box<str>, _>`), enforced by serialization tests.
   - **Set Arrays vs Sequence Arrays:** Unordered sets (`Union.members`, `Intersection.members`) are strictly UTF-8-sorted & deduplicated; ordered sequences (`enclosingLoops`, `enclosingHandlers`, `Tuple.prefix`, `Fn.params`, `Table.primaryKey`) preserve exact semantic order.
   - **Zero Environmental Entropy:** No timestamps, no OS-specific separators (`\` normalized to `/`), no absolute paths, no compiler version noise, no `Poison` nodes (refused before emission).
   - **Dead-Type GC:** `types` registry is garbage-collected on every write to contain **only** `stir1:` hashes reachable from registries 2-8, keeping `types.lock` minimal and preventing dead-hash churn.
   - **Merge-Conflict Resilience:** Content-addressed `types` + sorted per-symbol registry keys ensure concurrent PRs adding independent workflows/RPCs modify disjoint hunks; only the top-level `"integrity"` line conflicts and is deterministically recomputed via `premier lock --fix`.