// SPDX-License-Identifier: MIT OR Apache-2.0
//! Read-Only Cross-File `TypeOracle` (`ADR-0003`) & 16-Variant `PremierTypeIR`.
//!
//! Defines the narrow, read-only 3-method [`TypeOracle`] trait (`type_of_span`, `symbol_decl`,
//! `module_exports`) decoupled from any specific checker backend, together with:
//! - [`PremierTypeIR`]: the exact 16-variant canonical type IR with fail-closed normalization
//!   (`any`/`unknown`/unresolved conditional or mapped types -> `WireOpaque(UnknownWire)`,
//!   syntax/recovery errors -> `Poison` which absorbs in `DevLsp` and fails closed in `Strict`).
//! - [`ProjectTypeOracle`]: in-process Rust cross-file TypeScript oracle with virtual-FS overlays
//!   (for unsaved LSP buffers) + disk resolution for relative imports & re-exports, monotonic
//!   snapshot caching, user generic instantiation, class `#private` / `RpcTarget` detection,
//!   and expression/binding type inference.
//! - [`CorsaIpcOracle`]: external `tsgo --api` / `tsc --api` stdio IPC backend (ADR-0003 §2.2),
//!   honestly reporting `OracleError::BackendUnavailable` when no external `tsgo` binary is present.

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ArrowFunctionBody, BindingPattern, ClassElement, Declaration, Expression, FormalParameters,
    Function, FunctionBody, ImportDeclarationSpecifier, ObjectPropertyKind, PropertyKey, Statement,
    TSInterfaceDeclaration, TSPropertySignature, TSSignature, TSType, TSTypeAliasDeclaration,
    TSTypeName, VariableDeclaration,
};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType, Span};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

// ============================================================================
// Narrow Read-Only 3-Method `TypeOracle` Trait (ADR-0003 §2.1)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PremierTypeId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OracleMode {
    /// Hard compile / CI mode: `Poison` fails closed.
    Strict,
    /// Companion LSP mode: `Poison` absorbs mid-keystroke errors to avoid cascading squiggles.
    DevLsp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum OracleError {
    FileNotFound(String),
    ParseError(String),
    BackendUnavailable(String),
    IpcError(String),
}

impl std::fmt::Display for OracleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OracleError::FileNotFound(p) => write!(f, "file not found: {p}"),
            OracleError::ParseError(e) => write!(f, "parse error: {e}"),
            OracleError::BackendUnavailable(e) => write!(f, "type oracle backend unavailable: {e}"),
            OracleError::IpcError(e) => write!(f, "type oracle IPC error: {e}"),
        }
    }
}

impl std::error::Error for OracleError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SymbolKind {
    Variable,
    Function,
    AsyncFunction,
    DurableWorkflow,
    DurableFn,
    Cell,
    Interface,
    TypeAlias,
    Class,
    RpcTargetClass,
    Enum,
    Parameter,
    Import,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolDecl {
    pub file: PathBuf,
    pub span_start: u32,
    pub span_end: u32,
    pub name: String,
    pub kind: SymbolKind,
    pub is_exported: bool,
    pub ty: PremierTypeId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportedSymbol {
    pub name: String,
    pub kind: SymbolKind,
    pub is_type_only: bool,
    pub file: PathBuf,
    pub span_start: u32,
    pub span_end: u32,
    pub ty: PremierTypeId,
}

/// Narrow, read-only 3-method TypeOracle trait (`ADR-0003 §2.1`).
pub trait TypeOracle: Send + Sync {
    /// Resolve canonical `PremierTypeIR` for an expression or binding at an Oxc UTF-8 `Span`.
    fn type_of_span(&self, file: &Path, span: Span) -> Result<PremierTypeId, OracleError>;

    /// Resolve declaration site (file + span + symbol kind) of the identifier at `Span`.
    fn symbol_decl(&self, file: &Path, span: Span) -> Result<Option<SymbolDecl>, OracleError>;

    /// List exported value/type symbols of a resolved module path.
    fn module_exports(&self, file: &Path) -> Result<Vec<ExportedSymbol>, OracleError>;

    /// Inspect a `PremierTypeId` allocated by this oracle.
    fn get_type(&self, id: PremierTypeId) -> PremierTypeIR;
}

// ============================================================================
// Exact 16-Variant `PremierTypeIR` (ADR-0003 §2.1)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum IrLiteral {
    Bool(bool),
    NumberBits(u64),
    BigInt(Box<str>),
    String(Box<str>),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IrProp {
    pub name: Box<str>,
    pub ty: PremierTypeId,
    pub optional: bool,
    pub readonly: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum StorableBuiltinKind {
    Date,
    RegExp,
    Url,
    Map {
        key: PremierTypeId,
        value: PremierTypeId,
    },
    Set(PremierTypeId),
    Uint8Array,
    ArrayBuffer,
    TypedArray(Box<str>),
    Error,
    RegisteredError(Box<str>),
    InternalDurableRef(PremierTypeId),
    SealedRef(PremierTypeId),
    Redacted(PremierTypeId),
    DurableFnRef(Box<str>),
    DurableDisposable(PremierTypeId),
    SecretRef(Box<str>),
    DurablePromise(PremierTypeId),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WireOpaqueKind {
    RpcTarget,
    RpcStub,
    Stream(Box<str>),
    WebHandle(Box<str>),
    Secret(PremierTypeId),
    Function,
    ClassWithPrivate(Box<str>),
    Promise(PremierTypeId),
    Symbol,
    Iterator(Box<str>),
    UnknownWire(Box<str>),
}

/// Exact 16-variant canonical `PremierTypeIR` (`ADR-0003 §2.1`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PremierTypeIR {
    /// 1
    Null,
    /// 2
    Undefined,
    /// 3
    Boolean,
    /// 4
    Number,
    /// 5
    BigInt,
    /// 6
    String,
    /// 7
    Literal(IrLiteral),
    /// 8
    Tuple(Box<[PremierTypeId]>),
    /// 9
    Array { elem: PremierTypeId, readonly: bool },
    /// 10
    Object {
        props: Box<[IrProp]>,
        index_sig: Option<PremierTypeId>,
        nominal_brand: Option<Box<str>>,
    },
    /// 11
    Union(Box<[PremierTypeId]>),
    /// 12
    Intersection(Box<[PremierTypeId]>),
    /// 13
    RecursiveRef(PremierTypeId),
    /// 14
    StorableBuiltin(StorableBuiltinKind),
    /// 15
    WireOpaque(WireOpaqueKind),
    /// 16 — Absorbing in `DevLsp`, hard error in `Strict`
    Poison,
}

/// Interning arena for [`PremierTypeIR`] with placeholder patching for recursive types.
#[derive(Debug, Default)]
pub struct TypeIrArena {
    nodes: Vec<PremierTypeIR>,
    intern_map: HashMap<PremierTypeIR, PremierTypeId>,
    placeholders: HashSet<PremierTypeId>,
}

impl TypeIrArena {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, id: PremierTypeId) -> &PremierTypeIR {
        self.nodes
            .get(id.0 as usize)
            .unwrap_or(&PremierTypeIR::Poison)
    }

    pub fn alloc_placeholder(&mut self) -> PremierTypeId {
        let id = PremierTypeId(self.nodes.len() as u32);
        self.nodes.push(PremierTypeIR::Poison);
        self.placeholders.insert(id);
        id
    }

    pub fn patch(&mut self, id: PremierTypeId, node: PremierTypeIR) {
        self.placeholders.remove(&id);
        if let Some(slot) = self.nodes.get_mut(id.0 as usize) {
            *slot = node;
        }
    }

    pub fn is_placeholder(&self, id: PremierTypeId) -> bool {
        self.placeholders.contains(&id)
    }

    pub fn intern(&mut self, node: PremierTypeIR) -> PremierTypeId {
        if let Some(&id) = self.intern_map.get(&node) {
            return id;
        }
        let id = PremierTypeId(self.nodes.len() as u32);
        self.nodes.push(node.clone());
        self.intern_map.insert(node, id);
        id
    }

    pub fn union(&mut self, members: Vec<PremierTypeId>) -> PremierTypeId {
        let mut flat = Vec::new();
        for m in members {
            if self.placeholders.contains(&m) {
                flat.push(m);
                continue;
            }
            match self.get(m).clone() {
                PremierTypeIR::Union(inner) => flat.extend(inner.iter().copied()),
                _ => flat.push(m),
            }
        }
        flat.sort_by_key(|id| id.0);
        flat.dedup();
        if flat.is_empty() {
            return self.intern(PremierTypeIR::Undefined);
        }
        if flat.len() == 1 {
            return flat[0];
        }
        self.intern(PremierTypeIR::Union(flat.into_boxed_slice()))
    }

    pub fn intersection(&mut self, members: Vec<PremierTypeId>) -> PremierTypeId {
        let mut flat = Vec::new();
        for m in members {
            if self.placeholders.contains(&m) {
                flat.push(m);
                continue;
            }
            match self.get(m).clone() {
                PremierTypeIR::Intersection(inner) => flat.extend(inner.iter().copied()),
                _ => flat.push(m),
            }
        }
        flat.sort_by_key(|id| id.0);
        flat.dedup();
        if flat.is_empty() {
            return self.intern(PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(
                "empty-intersection".into(),
            )));
        }
        if flat.len() == 1 {
            return flat[0];
        }
        self.intern(PremierTypeIR::Intersection(flat.into_boxed_slice()))
    }

    pub fn unknown_wire(&mut self, tag: &str) -> PremierTypeId {
        self.intern(PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(
            tag.into(),
        )))
    }
}

// ============================================================================
// Type-Directed Value-Kind & Effect Classification Helpers (ADR-0004 §2.2)
// ============================================================================

/// Cycle-safe check whether `ty` is `Storable` (allowed across durable suspension points).
/// When `strict_unknown` is true, `WireOpaque(UnknownWire)` (`any`/`unknown`/opaque conditional)
/// and `Poison` fail closed with `Err(reason)`.
pub fn check_storable_ir(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    mode: OracleMode,
    strict_unknown: bool,
) -> Result<(), String> {
    let mut visited = HashSet::new();
    check_storable_rec(ty, arena, mode, strict_unknown, "", &mut visited)
}

fn join_path(base: &str, seg: &str) -> String {
    if base.is_empty() {
        seg.to_owned()
    } else if seg.starts_with('[') {
        format!("{base}{seg}")
    } else {
        format!("{base}.{seg}")
    }
}

fn fmt_violation(path: &str, reason: &str) -> String {
    if path.is_empty() {
        reason.to_owned()
    } else {
        format!("{reason} at `{path}`")
    }
}

fn check_storable_rec(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    mode: OracleMode,
    strict_unknown: bool,
    path: &str,
    visited: &mut HashSet<PremierTypeId>,
) -> Result<(), String> {
    if !visited.insert(ty) {
        return Ok(());
    }
    match arena.get(ty) {
        PremierTypeIR::Null
        | PremierTypeIR::Undefined
        | PremierTypeIR::Boolean
        | PremierTypeIR::Number
        | PremierTypeIR::BigInt
        | PremierTypeIR::String
        | PremierTypeIR::Literal(_) => Ok(()),
        PremierTypeIR::Poison => {
            if mode == OracleMode::DevLsp || !strict_unknown {
                Ok(())
            } else {
                Err(fmt_violation(
                    path,
                    "unresolved/poisoned type cannot be proven Storable",
                ))
            }
        }
        PremierTypeIR::RecursiveRef(target) => {
            check_storable_rec(*target, arena, mode, strict_unknown, path, visited)
        }
        PremierTypeIR::Tuple(elems) => {
            for (i, &e) in elems.iter().enumerate() {
                check_storable_rec(
                    e,
                    arena,
                    mode,
                    strict_unknown,
                    &join_path(path, &format!("[{i}]")),
                    visited,
                )?;
            }
            Ok(())
        }
        PremierTypeIR::Array { elem, .. } => check_storable_rec(
            *elem,
            arena,
            mode,
            strict_unknown,
            &join_path(path, "[0]"),
            visited,
        ),
        PremierTypeIR::Object {
            props, index_sig, ..
        } => {
            for p in props.iter() {
                if p.name.as_ref() == "PREMIER_WIRE" || p.name.as_ref() == "[PREMIER_WIRE]" {
                    return Err(fmt_violation(
                        path,
                        "type carries `[PREMIER_WIRE]` marker (non-Storable)",
                    ));
                }
                check_storable_rec(
                    p.ty,
                    arena,
                    mode,
                    strict_unknown,
                    &join_path(path, &p.name),
                    visited,
                )?;
            }
            if let Some(idx) = index_sig {
                check_storable_rec(
                    *idx,
                    arena,
                    mode,
                    strict_unknown,
                    &join_path(path, "[index]"),
                    visited,
                )?;
            }
            Ok(())
        }
        PremierTypeIR::Union(members) | PremierTypeIR::Intersection(members) => {
            for &m in members.iter() {
                check_storable_rec(m, arena, mode, strict_unknown, path, visited)?;
            }
            Ok(())
        }
        PremierTypeIR::StorableBuiltin(b) => match b {
            StorableBuiltinKind::Map { key, value } => {
                check_storable_rec(
                    *key,
                    arena,
                    mode,
                    strict_unknown,
                    &join_path(path, "<mapKey>"),
                    visited,
                )?;
                check_storable_rec(
                    *value,
                    arena,
                    mode,
                    strict_unknown,
                    &join_path(path, "<mapValue>"),
                    visited,
                )
            }
            StorableBuiltinKind::Set(e) => check_storable_rec(
                *e,
                arena,
                mode,
                strict_unknown,
                &join_path(path, "<setElem>"),
                visited,
            ),
            StorableBuiltinKind::InternalDurableRef(inner)
            | StorableBuiltinKind::SealedRef(inner)
            | StorableBuiltinKind::Redacted(inner) => {
                check_storable_rec(*inner, arena, mode, strict_unknown, path, visited)
            }
            StorableBuiltinKind::DurableDisposable(_) => Err(fmt_violation(
                path,
                "`DurableDisposable<T>` cannot be stored directly in a frame slot across suspension",
            )),
            StorableBuiltinKind::DurablePromise(_) => Err(fmt_violation(
                path,
                "unawaited `DurablePromise<T>` cannot be stored across suspension",
            )),
            _ => Ok(()),
        },
        PremierTypeIR::WireOpaque(w) => match w {
            WireOpaqueKind::Secret(_) => Err(fmt_violation(
                path,
                "`Secret<T>` cannot cross suspension points or leave `ctx.step`",
            )),
            WireOpaqueKind::RpcTarget => Err(fmt_violation(path, "non-Storable `RpcTarget`")),
            WireOpaqueKind::RpcStub => Err(fmt_violation(path, "non-Storable `RpcStub`")),
            WireOpaqueKind::Stream(name) => {
                Err(fmt_violation(path, &format!("non-Storable `{name}`")))
            }
            WireOpaqueKind::WebHandle(name) => {
                Err(fmt_violation(path, &format!("non-Storable `{name}`")))
            }
            WireOpaqueKind::Function => {
                Err(fmt_violation(path, "non-Storable `Function` / closure"))
            }
            WireOpaqueKind::ClassWithPrivate(name) => Err(fmt_violation(
                path,
                &format!(
                    "non-Storable class `{name}` with `#private` fields or unregistered prototype"
                ),
            )),
            WireOpaqueKind::Promise(_) => Err(fmt_violation(path, "non-Storable `Promise<T>`")),
            WireOpaqueKind::Symbol => Err(fmt_violation(path, "non-Storable `symbol`")),
            WireOpaqueKind::Iterator(name) => {
                Err(fmt_violation(path, &format!("non-Storable `{name}`")))
            }
            WireOpaqueKind::UnknownWire(tag) => {
                // Explicit `[PREMIER_WIRE]` or explicit `unknown-wire` always fails closed.
                // General `any`/`unknown`/opaque conditional types fail closed under `strict_unknown`.
                if tag.as_ref() == "PREMIER_WIRE" || strict_unknown {
                    Err(fmt_violation(
                        path,
                        &format!("opaque/non-Storable wire type (`{tag}`)"),
                    ))
                } else {
                    Ok(())
                }
            }
        },
    }
}

/// Cycle-safe check whether `ty` is safe to cross an external RPC wire boundary (`PREMIER_E306`).
pub fn check_wire_safe_ir(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    strict_unknown: bool,
) -> Result<(), String> {
    let mut visited = HashSet::new();
    check_wire_rec(ty, arena, "", strict_unknown, &mut visited)
}

fn check_wire_rec(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    path: &str,
    strict_unknown: bool,
    visited: &mut HashSet<PremierTypeId>,
) -> Result<(), String> {
    if !visited.insert(ty) {
        return Ok(());
    }
    match arena.get(ty) {
        PremierTypeIR::Null
        | PremierTypeIR::Undefined
        | PremierTypeIR::Boolean
        | PremierTypeIR::Number
        | PremierTypeIR::BigInt
        | PremierTypeIR::String
        | PremierTypeIR::Literal(_) => Ok(()),
        PremierTypeIR::Poison => {
            if strict_unknown {
                Err(fmt_violation(
                    path,
                    "unresolved/poisoned type cannot cross external wire boundaries in `--strict` mode",
                ))
            } else {
                Ok(())
            }
        }
        PremierTypeIR::RecursiveRef(t) => check_wire_rec(*t, arena, path, strict_unknown, visited),
        PremierTypeIR::Tuple(elems) => {
            for (i, &e) in elems.iter().enumerate() {
                check_wire_rec(
                    e,
                    arena,
                    &join_path(path, &format!("[{i}]")),
                    strict_unknown,
                    visited,
                )?;
            }
            Ok(())
        }
        PremierTypeIR::Array { elem, .. } => check_wire_rec(
            *elem,
            arena,
            &join_path(path, "[0]"),
            strict_unknown,
            visited,
        ),
        PremierTypeIR::Object {
            props, index_sig, ..
        } => {
            for p in props.iter() {
                check_wire_rec(
                    p.ty,
                    arena,
                    &join_path(path, &p.name),
                    strict_unknown,
                    visited,
                )?;
            }
            if let Some(idx) = index_sig {
                check_wire_rec(
                    *idx,
                    arena,
                    &join_path(path, "[index]"),
                    strict_unknown,
                    visited,
                )?;
            }
            Ok(())
        }
        PremierTypeIR::Union(members) | PremierTypeIR::Intersection(members) => {
            for &m in members.iter() {
                check_wire_rec(m, arena, path, strict_unknown, visited)?;
            }
            Ok(())
        }
        PremierTypeIR::StorableBuiltin(b) => match b {
            StorableBuiltinKind::InternalDurableRef(_) => Err(fmt_violation(
                path,
                "raw `InternalDurableRef<T>` cannot cross external wire boundaries (mint a `SealedRef<T>` instead)",
            )),
            StorableBuiltinKind::Redacted(_) => Err(fmt_violation(
                path,
                "`Redacted<T>` cannot cross external wire boundaries",
            )),
            StorableBuiltinKind::DurableDisposable(_) => Err(fmt_violation(
                path,
                "`DurableDisposable<T>` cannot cross external wire boundaries",
            )),
            StorableBuiltinKind::DurableFnRef(_) => Err(fmt_violation(
                path,
                "internal `DurableFnRef` cannot cross external wire boundaries",
            )),
            StorableBuiltinKind::Map { key, value } => {
                check_wire_rec(
                    *key,
                    arena,
                    &join_path(path, "<mapKey>"),
                    strict_unknown,
                    visited,
                )?;
                check_wire_rec(
                    *value,
                    arena,
                    &join_path(path, "<mapValue>"),
                    strict_unknown,
                    visited,
                )
            }
            StorableBuiltinKind::Set(e) => check_wire_rec(
                *e,
                arena,
                &join_path(path, "<setElem>"),
                strict_unknown,
                visited,
            ),
            StorableBuiltinKind::SealedRef(inner) | StorableBuiltinKind::DurablePromise(inner) => {
                check_wire_rec(*inner, arena, path, strict_unknown, visited)
            }
            _ => Ok(()),
        },
        PremierTypeIR::WireOpaque(w) => match w {
            WireOpaqueKind::Secret(_) => Err(fmt_violation(
                path,
                "`Secret<T>` cannot cross external wire boundaries",
            )),
            WireOpaqueKind::ClassWithPrivate(name) => Err(fmt_violation(
                path,
                &format!("class `{name}` with `#private` fields cannot cross wire boundaries"),
            )),
            WireOpaqueKind::Promise(inner) => {
                check_wire_rec(*inner, arena, path, strict_unknown, visited)
            }
            WireOpaqueKind::UnknownWire(reason) if strict_unknown => Err(fmt_violation(
                path,
                &format!(
                    "opaque/unknown type (`{reason}`) cannot cross external wire boundaries in `--strict` mode"
                ),
            )),
            _ => Ok(()),
        },
    }
}

/// Convert a `PremierTypeIR` node into a compact static `SchemaNode` JSON descriptor consumed by
/// `@premierdev/core`'s zero-`eval` `createPremierSchema(...)` (`StandardSchemaV1` + `StandardJSONSchemaV1`).
///
/// Uses an O(V + E) reference-counting + cycle-detection pass so recursive types (`Tree`, `LinkedList`,
/// mutually recursive interfaces) and shared DAG sub-types emit a root `defs` map with `{ "k": "ref", "id": "$dN" }`
/// references instead of blowing up exponentially or degrading cycles to `unknown`.
/// Fails closed (`Err`) on unresolvable/unsupported/secret/poison types rather than emitting accept-all `unknown`.
fn ir_to_schema_root(
    root_tid: PremierTypeId,
    arena: &TypeIrArena,
) -> Result<serde_json::Value, String> {
    fn unwrap_rec(mut tid: PremierTypeId, arena: &TypeIrArena) -> PremierTypeId {
        let mut seen = HashSet::new();
        while let PremierTypeIR::RecursiveRef(inner) = arena.get(tid) {
            if !seen.insert(tid) {
                break;
            }
            tid = *inner;
        }
        tid
    }

    fn is_composite(ir: &PremierTypeIR) -> bool {
        matches!(
            ir,
            PremierTypeIR::Array { .. }
                | PremierTypeIR::Tuple(_)
                | PremierTypeIR::Object { .. }
                | PremierTypeIR::Union(_)
                | PremierTypeIR::Intersection(_)
                | PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::Map { .. } | StorableBuiltinKind::Set(_)
                )
        )
    }

    // Pass 1: O(V + E) count references & detect cycles across reachable composite nodes.
    let mut ref_counts: HashMap<PremierTypeId, usize> = HashMap::new();
    let mut cyclic: HashSet<PremierTypeId> = HashSet::new();
    let mut visited: HashSet<PremierTypeId> = HashSet::new();
    let mut in_stack: HashSet<PremierTypeId> = HashSet::new();

    fn count_dfs(
        raw_tid: PremierTypeId,
        arena: &TypeIrArena,
        ref_counts: &mut HashMap<PremierTypeId, usize>,
        cyclic: &mut HashSet<PremierTypeId>,
        visited: &mut HashSet<PremierTypeId>,
        in_stack: &mut HashSet<PremierTypeId>,
    ) {
        let tid = unwrap_rec(raw_tid, arena);
        if is_composite(arena.get(tid)) {
            *ref_counts.entry(tid).or_insert(0) += 1;
        }
        if in_stack.contains(&tid) {
            cyclic.insert(tid);
            return;
        }
        if !visited.insert(tid) {
            return;
        }
        in_stack.insert(tid);
        match arena.get(tid) {
            PremierTypeIR::Array { elem, .. } => {
                count_dfs(*elem, arena, ref_counts, cyclic, visited, in_stack);
            }
            PremierTypeIR::Tuple(elems) => {
                for &e in elems.iter() {
                    count_dfs(e, arena, ref_counts, cyclic, visited, in_stack);
                }
            }
            PremierTypeIR::Object {
                props, index_sig, ..
            } => {
                for p in props.iter() {
                    count_dfs(p.ty, arena, ref_counts, cyclic, visited, in_stack);
                }
                if let Some(idx) = index_sig {
                    count_dfs(*idx, arena, ref_counts, cyclic, visited, in_stack);
                }
            }
            PremierTypeIR::Union(ms) | PremierTypeIR::Intersection(ms) => {
                for &m in ms.iter() {
                    count_dfs(m, arena, ref_counts, cyclic, visited, in_stack);
                }
            }
            PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Map { key, value }) => {
                count_dfs(*key, arena, ref_counts, cyclic, visited, in_stack);
                count_dfs(*value, arena, ref_counts, cyclic, visited, in_stack);
            }
            PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Set(e)) => {
                count_dfs(*e, arena, ref_counts, cyclic, visited, in_stack);
            }
            _ => {}
        }
        in_stack.remove(&tid);
    }

    count_dfs(
        root_tid,
        arena,
        &mut ref_counts,
        &mut cyclic,
        &mut visited,
        &mut in_stack,
    );

    // Pass 2: Emit DAG with shared/cyclic nodes hoisted into `defs` and referenced by `{ k: "ref", id }`.
    struct EmitState {
        defs: serde_json::Map<String, serde_json::Value>,
        tid_to_id: HashMap<PremierTypeId, String>,
        next_id: usize,
    }

    fn emit_body(
        tid: PremierTypeId,
        arena: &TypeIrArena,
        ref_counts: &HashMap<PremierTypeId, usize>,
        cyclic: &HashSet<PremierTypeId>,
        st: &mut EmitState,
    ) -> Result<serde_json::Value, String> {
        match arena.get(tid) {
            PremierTypeIR::Null => Ok(serde_json::json!({ "k": "null" })),
            PremierTypeIR::Undefined => Ok(serde_json::json!({ "k": "undefined" })),
            PremierTypeIR::Boolean => Ok(serde_json::json!({ "k": "boolean" })),
            PremierTypeIR::Number => Ok(serde_json::json!({ "k": "number" })),
            PremierTypeIR::String => Ok(serde_json::json!({ "k": "string" })),
            PremierTypeIR::BigInt => Ok(serde_json::json!({ "k": "bigint" })),
            PremierTypeIR::Literal(lit) => match lit {
                IrLiteral::Bool(b) => Ok(serde_json::json!({ "k": "literal", "v": b })),
                IrLiteral::String(s) => Ok(serde_json::json!({ "k": "literal", "v": s.as_ref() })),
                IrLiteral::NumberBits(bits) => {
                    let n = f64::from_bits(*bits);
                    if n.is_finite() {
                        Ok(serde_json::json!({ "k": "literal", "v": n }))
                    } else {
                        Ok(serde_json::json!({ "k": "number" }))
                    }
                }
                IrLiteral::BigInt(s) => Ok(serde_json::json!({ "k": "bigintLiteral", "v": s.as_ref() })),
            },
            PremierTypeIR::RecursiveRef(t) => emit_ref_or_inline(*t, arena, ref_counts, cyclic, st),
            PremierTypeIR::Array { elem, .. } => Ok(serde_json::json!({
                "k": "array",
                "e": emit_ref_or_inline(*elem, arena, ref_counts, cyclic, st)?,
            })),
            PremierTypeIR::Tuple(elems) => {
                let mut out_elems = Vec::with_capacity(elems.len());
                for &e in elems.iter() {
                    out_elems.push(emit_ref_or_inline(e, arena, ref_counts, cyclic, st)?);
                }
                Ok(serde_json::json!({ "k": "tuple", "e": out_elems }))
            }
            PremierTypeIR::Object { props, index_sig, .. } => {
                let mut p = Vec::with_capacity(props.len());
                for prop in props.iter() {
                    let mut m = serde_json::Map::new();
                    m.insert("n".into(), serde_json::Value::String(prop.name.to_string()));
                    if prop.optional {
                        m.insert("o".into(), serde_json::Value::Bool(true));
                    }
                    m.insert("s".into(), emit_ref_or_inline(prop.ty, arena, ref_counts, cyclic, st)?);
                    p.push(serde_json::Value::Object(m));
                }
                let mut obj = serde_json::Map::new();
                obj.insert("k".into(), serde_json::Value::String("object".into()));
                obj.insert("p".into(), serde_json::Value::Array(p));
                if let Some(idx) = index_sig {
                    obj.insert("a".into(), emit_ref_or_inline(*idx, arena, ref_counts, cyclic, st)?);
                }
                Ok(serde_json::Value::Object(obj))
            }
            PremierTypeIR::Union(members) => {
                let mut out_ms = Vec::with_capacity(members.len());
                for &m in members.iter() {
                    out_ms.push(emit_ref_or_inline(m, arena, ref_counts, cyclic, st)?);
                }
                Ok(serde_json::json!({ "k": "union", "m": out_ms }))
            }
            PremierTypeIR::Intersection(members) => {
                let mut out_ms = Vec::with_capacity(members.len());
                for &m in members.iter() {
                    out_ms.push(emit_ref_or_inline(m, arena, ref_counts, cyclic, st)?);
                }
                Ok(serde_json::json!({ "k": "intersection", "m": out_ms }))
            }
            PremierTypeIR::StorableBuiltin(b) => match b {
                StorableBuiltinKind::Date => Ok(serde_json::json!({ "k": "date" })),
                StorableBuiltinKind::Url => Ok(serde_json::json!({ "k": "url" })),
                StorableBuiltinKind::Uint8Array | StorableBuiltinKind::ArrayBuffer => {
                    Ok(serde_json::json!({ "k": "bytes" }))
                }
                StorableBuiltinKind::RegExp => Ok(serde_json::json!({ "k": "regexp" })),
                StorableBuiltinKind::Map { key, value } => Ok(serde_json::json!({
                    "k": "map",
                    "key": emit_ref_or_inline(*key, arena, ref_counts, cyclic, st)?,
                    "val": emit_ref_or_inline(*value, arena, ref_counts, cyclic, st)?,
                })),
                StorableBuiltinKind::Set(e) => Ok(serde_json::json!({
                    "k": "set",
                    "e": emit_ref_or_inline(*e, arena, ref_counts, cyclic, st)?,
                })),
                StorableBuiltinKind::SecretRef(_)
                | StorableBuiltinKind::SealedRef(_)
                | StorableBuiltinKind::InternalDurableRef(_) => Ok(serde_json::json!({ "k": "string" })),
                other => Err(format!(
                    "builtin type `{other:?}` cannot be lowered into a static Premier schema"
                )),
            },
            PremierTypeIR::WireOpaque(w) => match w {
                WireOpaqueKind::RpcStub | WireOpaqueKind::RpcTarget => Ok(serde_json::json!({ "k": "rpcStub" })),
                WireOpaqueKind::Function => Ok(serde_json::json!({ "k": "function" })),
                WireOpaqueKind::UnknownWire(tag) if matches!(tag.as_ref(), "unknown" | "any") => {
                    Ok(serde_json::json!({ "k": "unknown" }))
                }
                WireOpaqueKind::Secret(_) => Err(
                    "`Secret<T>` cannot be lowered into a static wire schema (`premier.schema<T>()`)".into(),
                ),
                WireOpaqueKind::ClassWithPrivate(name) => Err(format!(
                    "class `{name}` cannot be lowered into a static Premier schema"
                )),
                WireOpaqueKind::UnknownWire(reason) => Err(format!(
                    "unresolved or unsupported type `{reason}` cannot be lowered into a static Premier schema"
                )),
                other => Err(format!(
                    "wire-opaque type `{other:?}` cannot be lowered into a static Premier schema"
                )),
            },
            PremierTypeIR::Poison => Err(
                "unresolved or invalid type cannot be lowered into a static Premier schema".into(),
            ),
        }
    }

    fn emit_ref_or_inline(
        raw_tid: PremierTypeId,
        arena: &TypeIrArena,
        ref_counts: &HashMap<PremierTypeId, usize>,
        cyclic: &HashSet<PremierTypeId>,
        st: &mut EmitState,
    ) -> Result<serde_json::Value, String> {
        let tid = unwrap_rec(raw_tid, arena);
        let hoist = is_composite(arena.get(tid))
            && (cyclic.contains(&tid) || ref_counts.get(&tid).copied().unwrap_or(0) > 1);
        if !hoist {
            return emit_body(tid, arena, ref_counts, cyclic, st);
        }
        if let Some(id) = st.tid_to_id.get(&tid) {
            return Ok(serde_json::json!({ "k": "ref", "id": id }));
        }
        let id = format!("$d{}", st.next_id);
        st.next_id += 1;
        st.tid_to_id.insert(tid, id.clone());
        let body = emit_body(tid, arena, ref_counts, cyclic, st)?;
        st.defs.insert(id.clone(), body);
        Ok(serde_json::json!({ "k": "ref", "id": id }))
    }

    let mut st = EmitState {
        defs: serde_json::Map::new(),
        tid_to_id: HashMap::new(),
        next_id: 0,
    };
    let mut root = emit_ref_or_inline(root_tid, arena, &ref_counts, &cyclic, &mut st)?;
    if !st.defs.is_empty()
        && let serde_json::Value::Object(ref mut map) = root
    {
        map.insert("defs".into(), serde_json::Value::Object(st.defs));
    }
    Ok(root)
}

/// Returns `true` iff `ty` is definitively a `DurablePromise<T>`.
pub fn is_durable_promise_ir(ty: PremierTypeId, arena: &TypeIrArena) -> bool {
    match arena.get(ty) {
        PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(_)) => true,
        PremierTypeIR::RecursiveRef(t) => is_durable_promise_ir(*t, arena),
        _ => false,
    }
}

/// Checks if `ty` is known to NOT be a plain Array/Tuple for suspending `for..of` (`PREMIER_E210`).
/// Returns `Some(reason)` when the iterable is a non-Array (`Set`, `Map`, `String`, `Iterator`,
/// `Object`, or union with non-Array, or `UnknownWire` under `strict_unknown`).
pub fn non_array_iterable_reason(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    strict_unknown: bool,
) -> Option<String> {
    let mut visited = HashSet::new();
    non_array_rec(ty, arena, strict_unknown, &mut visited)
}

fn non_array_rec(
    ty: PremierTypeId,
    arena: &TypeIrArena,
    strict_unknown: bool,
    visited: &mut HashSet<PremierTypeId>,
) -> Option<String> {
    if !visited.insert(ty) {
        return None;
    }
    match arena.get(ty) {
        PremierTypeIR::Array { .. } | PremierTypeIR::Tuple(_) => None,
        PremierTypeIR::RecursiveRef(t) => non_array_rec(*t, arena, strict_unknown, visited),
        PremierTypeIR::Union(members) => {
            for &m in members.iter() {
                if let Some(r) = non_array_rec(m, arena, strict_unknown, visited) {
                    return Some(r);
                }
            }
            None
        }
        PremierTypeIR::String | PremierTypeIR::Literal(IrLiteral::String(_)) => {
            Some("`string` (materialize with `Array.from(...)`)".into())
        }
        PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Set(_)) => {
            Some("`Set<T>` (materialize with `Array.from(...)`)".into())
        }
        PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Map { .. }) => {
            Some("`Map<K, V>` (materialize with `Array.from(...)`)".into())
        }
        PremierTypeIR::WireOpaque(WireOpaqueKind::Iterator(name)) => {
            Some(format!("`{name}` (materialize with `Array.from(...)`)"))
        }
        PremierTypeIR::WireOpaque(WireOpaqueKind::Stream(name)) => Some(format!(
            "`{name}` (consume inside `ctx.step` or materialize)"
        )),
        PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(tag)) => {
            if strict_unknown {
                Some(format!("opaque `{tag}` is not proven `readonly unknown[]`"))
            } else {
                None
            }
        }
        PremierTypeIR::Object { .. } => {
            Some("non-Array object iterable (materialize with `Array.from(...)`)".into())
        }
        _ => None,
    }
}

// ============================================================================
// In-Process Cross-File Rust `ProjectTypeOracle` (ADR-0003 §2.2)
// ============================================================================

#[derive(Debug, Clone)]
struct GenericTemplate {
    /// `(param_name, optional default type text)`
    params: Vec<(String, Option<String>)>,
    /// Source text of the generic type body so instantiations lower cleanly in defining file scope.
    body_text: String,
    /// For `interface Foo<T> extends Bar<T>, Baz`, the raw heritage type expressions.
    extends_texts: Vec<String>,
    /// Canonical path of the file where this generic was declared (for lexical scope resolution).
    defining_file: PathBuf,
}

fn is_premier_brand_name(name: &str) -> bool {
    matches!(
        name,
        "DurablePromise"
            | "Secret"
            | "SecretRef"
            | "Redacted"
            | "InternalDurableRef"
            | "SealedRef"
            | "DurableDisposable"
            | "DurableFnRef"
            | "RpcTarget"
            | "RpcStub"
            | "RpcPromise"
    )
}

#[derive(Debug, Clone, Default)]
struct ModuleScope {
    type_decls: HashMap<String, PremierTypeId>,
    ns_type_maps: HashMap<String, HashMap<String, PremierTypeId>>,
    generic_templates: HashMap<String, GenericTemplate>,
    val_decls: HashMap<String, SymbolDecl>,
    ns_val_maps: HashMap<String, HashMap<String, SymbolDecl>>,
    /// Local alias -> canonical Premier brand name (e.g. `import type { Secret as S } from "@premierdev/core"`).
    brand_aliases: HashMap<String, String>,
    /// Namespace aliases imported from `@premierdev/*` (e.g. `import type * as P from "@premierdev/core"`).
    brand_namespaces: HashSet<String>,
}

/// Per-root lowering budget guarding against exponential non-regular recursive generics
/// and preventing truncated instantiations from poisoning the shared `GenericInstCache`.
struct LowerBudget {
    remaining_insts: u32,
    active_generics: HashMap<(PathBuf, String), u32>,
    hit_limit: bool,
}

impl LowerBudget {
    fn new() -> Self {
        Self {
            remaining_insts: 256,
            active_generics: HashMap::new(),
            hit_limit: false,
        }
    }
}

#[derive(Debug, Clone)]
struct ParsedModuleInfo {
    decls: HashMap<String, SymbolDecl>,
    type_decls: HashMap<String, PremierTypeId>,
    generic_templates: HashMap<String, GenericTemplate>,
    brand_aliases: HashMap<String, String>,
    exports: Vec<ExportedSymbol>,
    /// Span -> resolved PremierTypeId for bindings, annotations, and expressions in this module.
    span_types: HashMap<(u32, u32), PremierTypeId>,
    /// Span -> resolved SymbolDecl for identifier references in this module.
    span_decls: HashMap<(u32, u32), SymbolDecl>,
    /// Namespace imports `(local_ns, target_file)`
    ns_imports: Vec<(String, PathBuf)>,
}

type GenericInstCache = HashMap<(PathBuf, String, Vec<PremierTypeId>), PremierTypeId>;

struct OracleInner {
    mode: OracleMode,
    semantic: Option<CorsaIpcOracle>,
    overlays: HashMap<PathBuf, String>,
    arena: TypeIrArena,
    modules: HashMap<PathBuf, ParsedModuleInfo>,
    module_scopes: HashMap<PathBuf, ModuleScope>,
    generic_inst_cache: GenericInstCache,
    cached_snapshot: u64,
}

/// In-process cross-file Rust TypeScript oracle (`ADR-0003 §2.2`).
/// Supports in-memory virtual-FS overlays (`set_overlay`) + disk fallback for relative imports.
pub struct ProjectTypeOracle {
    snapshot_id: AtomicU64,
    inner: Mutex<OracleInner>,
}

impl ProjectTypeOracle {
    pub fn new(mode: OracleMode) -> Self {
        Self {
            snapshot_id: AtomicU64::new(1),
            inner: Mutex::new(OracleInner {
                mode,
                semantic: None,
                overlays: HashMap::new(),
                arena: TypeIrArena::new(),
                modules: HashMap::new(),
                module_scopes: HashMap::new(),
                generic_inst_cache: HashMap::new(),
                cached_snapshot: 0,
            }),
        }
    }

    fn lock_inner(&self) -> MutexGuard<'_, OracleInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn mode(&self) -> OracleMode {
        self.lock_inner().mode
    }

    /// Disk-backed command-line builds may opt in to the project's native TypeScript checker.
    /// Editor overlays and WebAssembly deliberately remain independent of child processes.
    pub fn for_compiler() -> Self {
        let mut oracle = Self::new(OracleMode::Strict);
        if std::env::var_os("PREMIER_TSGO_PROJECT").is_some() {
            oracle.inner.get_mut().unwrap().semantic = Some(CorsaIpcOracle::from_env());
        }
        oracle
    }

    /// Resolve an imported binding through TypeScript aliases and re-export barrels.
    pub fn semantic_import(
        &self,
        file: &Path,
        span: Span,
    ) -> Result<Option<SymbolDecl>, OracleError> {
        let inner = self.lock_inner();
        match inner.semantic.as_ref() {
            Some(semantic) => semantic.symbol_decl(file, span),
            None => Ok(None),
        }
    }

    /// Surface errors even for queries made by speculative or best-effort analysis passes.
    pub fn semantic_diagnostics(&self, file: &Path) -> Result<Vec<serde_json::Value>, OracleError> {
        let inner = self.lock_inner();
        let Some(oracle) = &inner.semantic else {
            return Ok(Vec::new());
        };
        let response = oracle.send_request("diagnostics", serde_json::json!({"file": file}))?;
        response[3]
            .as_array()
            .cloned()
            .ok_or_else(|| OracleError::IpcError("missing diagnostics".into()))
    }

    /// Update or insert an in-memory file buffer (e.g. unsaved LSP editor document or test VFS).
    /// Bumps the monotonic `snapshot_id` and invalidates stale cached modules.
    pub fn set_overlay(&self, path: impl AsRef<Path>, source: impl Into<String>) -> u64 {
        let key = normalize_path(path.as_ref());
        let mut inner = self.lock_inner();
        inner.overlays.insert(key, source.into());
        inner.modules.clear();
        inner.module_scopes.clear();
        inner.generic_inst_cache.clear();
        let next = self.snapshot_id.fetch_add(1, Ordering::SeqCst) + 1;
        inner.cached_snapshot = next;
        next
    }

    pub fn remove_overlay(&self, path: impl AsRef<Path>) -> u64 {
        let key = normalize_path(path.as_ref());
        let mut inner = self.lock_inner();
        inner.overlays.remove(&key);
        inner.modules.clear();
        inner.module_scopes.clear();
        inner.generic_inst_cache.clear();
        let next = self.snapshot_id.fetch_add(1, Ordering::SeqCst) + 1;
        inner.cached_snapshot = next;
        next
    }

    pub fn snapshot_id(&self) -> u64 {
        self.snapshot_id.load(Ordering::SeqCst)
    }

    /// Files indexed by this snapshot, excluding the entry module. The CLI owns one
    /// oracle per compilation. Index even if no durable expression needed a type query.
    pub fn indexed_dependencies(&self, file: &Path) -> Result<Vec<PathBuf>, OracleError> {
        let entry = normalize_path(file);
        let mut inner = self.lock_inner();
        ensure_module_loaded(&mut inner, &entry, &mut HashSet::new())?;
        let mut paths: Vec<_> = inner
            .modules
            .keys()
            .filter(|p| **p != entry)
            .cloned()
            .collect();
        paths.sort_unstable();
        Ok(paths)
    }

    /// Execute a closure with read access to the underlying `TypeIrArena` after ensuring `file` is indexed.
    pub fn with_arena<R>(&self, f: impl FnOnce(&TypeIrArena) -> R) -> R {
        let inner = self.lock_inner();
        f(&inner.arena)
    }

    /// Convenience helper: classify whether a `ctx.step` return expression is `Storable`
    /// after unwrapping at most one outer `Promise<T>` (since `ctx.step` accepts `T | Promise<T>`).
    pub fn check_step_return_storable(
        &self,
        file: &Path,
        span: Span,
        strict_unknown: bool,
    ) -> Result<Result<(), String>, OracleError> {
        let tid = self.type_of_span(file, span)?;
        let inner = self.lock_inner();
        let target = match inner.arena.get(tid) {
            PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(inner_tid)) => *inner_tid,
            _ => tid,
        };
        Ok(check_storable_ir(
            target,
            &inner.arena,
            inner.mode,
            strict_unknown,
        ))
    }

    /// Convenience helper: classify whether the expression/binding at `(file, span)` is `Storable`.
    pub fn check_span_storable(
        &self,
        file: &Path,
        span: Span,
        strict_unknown: bool,
    ) -> Result<Result<(), String>, OracleError> {
        let tid = self.type_of_span(file, span)?;
        let inner = self.lock_inner();
        Ok(check_storable_ir(
            tid,
            &inner.arena,
            inner.mode,
            strict_unknown,
        ))
    }

    /// Convenience helper: classify whether `(file, span)` is safe to cross an external wire boundary.
    pub fn check_span_wire(
        &self,
        file: &Path,
        span: Span,
        strict_unknown: bool,
    ) -> Result<Result<(), String>, OracleError> {
        let tid = self.type_of_span(file, span)?;
        let inner = self.lock_inner();
        Ok(check_wire_safe_ir(tid, &inner.arena, strict_unknown))
    }

    /// Convenience helper: return `Some(reason)` if `(file, span)` is a non-Array iterable.
    pub fn check_span_non_array_iterable(
        &self,
        file: &Path,
        span: Span,
        strict_unknown: bool,
    ) -> Result<Option<String>, OracleError> {
        let tid = self.type_of_span(file, span)?;
        let inner = self.lock_inner();
        Ok(non_array_iterable_reason(tid, &inner.arena, strict_unknown))
    }

    /// Convenience helper: return `true` if `(file, span)` resolves to `DurablePromise<T>`.
    pub fn is_span_durable_promise(&self, file: &Path, span: Span) -> Result<bool, OracleError> {
        let tid = self.type_of_span(file, span)?;
        let inner = self.lock_inner();
        Ok(is_durable_promise_ir(tid, &inner.arena))
    }

    /// Lower an arbitrary type annotation text in `file`'s module scope and check `Wire` boundary safety.
    pub fn check_type_text_wire(
        &self,
        file: &Path,
        type_text: &str,
        strict_unknown: bool,
    ) -> Result<Result<(), String>, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        let snippet = format!("type __WireCheck = {type_text};");
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &snippet, SourceType::ts()).parse();
        let Some(Statement::TSTypeAliasDeclaration(a)) = parsed.program.body.first() else {
            return Ok(Ok(()));
        };
        let scope = inner.module_scopes.get(&key).cloned().unwrap_or_default();
        let OracleInner {
            arena,
            module_scopes,
            generic_inst_cache,
            ..
        } = &mut *inner;
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena,
            type_decls: &scope.type_decls,
            ns_type_maps: &scope.ns_type_maps,
            generic_templates: &scope.generic_templates,
            val_decls: &scope.val_decls,
            ns_val_maps: &scope.ns_val_maps,
            brand_aliases: &scope.brand_aliases,
            brand_namespaces: &scope.brand_namespaces,
            all_scopes: module_scopes,
            inst_cache: generic_inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        let tid = ctx.lower_ts_type(&a.type_annotation);
        Ok(check_wire_safe_ir(tid, arena, strict_unknown))
    }

    /// Lower a TypeScript type text in `file`'s module scope into a static zero-`eval`
    /// `SchemaNode` JSON descriptor for `premier.schema<T>()` (`ADR-0006 §2.3`).
    pub fn lower_type_text_to_schema_json(
        &self,
        file: &Path,
        type_text: &str,
    ) -> Result<serde_json::Value, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        let snippet = format!("type __SchemaTarget = {type_text};");
        let alloc = Allocator::default();
        let parsed = Parser::new(&alloc, &snippet, SourceType::ts()).parse();
        if !parsed.diagnostics.is_empty() {
            return Err(OracleError::ParseError(format!(
                "invalid schema type `{type_text}`"
            )));
        }
        let Some(Statement::TSTypeAliasDeclaration(a)) = parsed.program.body.first() else {
            return Err(OracleError::ParseError(format!(
                "failed to parse schema type `{type_text}`"
            )));
        };
        let scope = inner.module_scopes.get(&key).cloned().unwrap_or_default();
        let OracleInner {
            arena,
            module_scopes,
            generic_inst_cache,
            ..
        } = &mut *inner;
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena,
            type_decls: &scope.type_decls,
            ns_type_maps: &scope.ns_type_maps,
            generic_templates: &scope.generic_templates,
            val_decls: &scope.val_decls,
            ns_val_maps: &scope.ns_val_maps,
            brand_aliases: &scope.brand_aliases,
            brand_namespaces: &scope.brand_namespaces,
            all_scopes: module_scopes,
            inst_cache: generic_inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        let tid = ctx.lower_ts_type(&a.type_annotation);
        ir_to_schema_root(tid, arena).map_err(OracleError::ParseError)
    }

    /// Resolve a top-level or imported binding name in `file` to its `SymbolDecl`.
    pub fn resolve_name(&self, file: &Path, name: &str) -> Result<Option<SymbolDecl>, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        Ok(inner
            .modules
            .get(&key)
            .and_then(|m| m.decls.get(name))
            .cloned())
    }

    /// Resolve a namespace-qualified symbol `ns.member` (from `import * as ns from "./..."`).
    pub fn resolve_namespace_member(
        &self,
        file: &Path,
        ns: &str,
        member: &str,
    ) -> Result<Option<SymbolDecl>, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        let target = inner.modules.get(&key).and_then(|m| {
            m.ns_imports
                .iter()
                .find(|(n, _)| n == ns)
                .map(|(_, p)| p.clone())
        });
        let Some(target_path) = target else {
            return Ok(None);
        };
        if ensure_module_loaded(&mut inner, &target_path, &mut loading).is_err() {
            return Ok(None);
        }
        Ok(inner
            .modules
            .get(&target_path)
            .and_then(|m| m.decls.get(member))
            .filter(|d| d.is_exported)
            .cloned())
    }
}

impl TypeOracle for ProjectTypeOracle {
    fn type_of_span(&self, file: &Path, span: Span) -> Result<PremierTypeId, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        let inferred = if let Some(m) = inner.modules.get(&key) {
            if let Some(&tid) = m.span_types.get(&(span.start, span.end)) {
                Some(tid)
            } else {
                // Fallback: tightest enclosing span within 4 bytes (handles parenthesized/TS-as wrappers)
                m.span_types
                    .iter()
                    .filter(|((s, e), _)| {
                        *s <= span.start
                            && *e >= span.end
                            && (*e - *s) <= (span.end - span.start) + 4
                    })
                    .min_by_key(|((s, e), _)| *e - *s)
                    .map(|(_, tid)| *tid)
            }
        } else {
            None
        };
        if let Some(tid) = inferred
            && !matches!(
                inner.arena.get(tid),
                PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(_))
            )
        {
            return Ok(tid);
        }
        // Preserve resolved structural graphs and Premier-specific brands. Query TypeScript
        // for unresolved boundary expressions (including imported overloads and mapped types).
        if let Some(semantic) = &inner.semantic {
            let kind = semantic.type_string(file, span)?;
            return Ok(normalize_tsgo_type_string(&kind, &mut inner.arena));
        }
        Ok(inferred.unwrap_or_else(|| inner.arena.unknown_wire("unresolved-span")))
    }

    fn symbol_decl(&self, file: &Path, span: Span) -> Result<Option<SymbolDecl>, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        Ok(inner
            .modules
            .get(&key)
            .and_then(|m| m.span_decls.get(&(span.start, span.end)))
            .cloned())
    }

    fn module_exports(&self, file: &Path) -> Result<Vec<ExportedSymbol>, OracleError> {
        let key = normalize_path(file);
        let mut inner = self.lock_inner();
        let mut loading = HashSet::new();
        ensure_module_loaded(&mut inner, &key, &mut loading)?;
        Ok(inner
            .modules
            .get(&key)
            .map(|m| m.exports.clone())
            .unwrap_or_default())
    }

    fn get_type(&self, id: PremierTypeId) -> PremierTypeIR {
        let inner = self.lock_inner();
        inner.arena.get(id).clone()
    }
}

fn normalize_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Prefix(pref) => {
                // Canonicalize Windows drive letters to uppercase (`c:` -> `C:`) so VS Code
                // `file:///c%3A/...` URIs always match disk paths and overlays!
                let s = pref.as_os_str().to_string_lossy();
                if s.len() == 2 && s.as_bytes()[1] == b':' {
                    out.push(s.to_ascii_uppercase());
                } else {
                    out.push(pref.as_os_str());
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn read_source(inner: &OracleInner, path: &Path) -> Option<(PathBuf, String)> {
    let norm = normalize_path(path);
    if let Some(s) = inner.overlays.get(&norm) {
        return Some((norm, s.clone()));
    }
    if norm.is_file()
        && let Ok(s) = std::fs::read_to_string(&norm)
    {
        return Some((norm, s));
    }
    None
}

fn append_ext(p: &Path, ext: &str) -> PathBuf {
    let mut os = p.as_os_str().to_os_string();
    os.push(ext);
    PathBuf::from(os)
}

fn resolve_relative_module(inner: &OracleInner, from_file: &Path, spec: &str) -> Option<PathBuf> {
    if let Some(semantic) = &inner.semantic
        && !spec.starts_with("@premierdev/")
    {
        // TS handles paths, package exports, declaration subpaths and project references.
        // Preserve explicit Premier brands below instead of traversing the runtime itself.
        if let Ok(frame) = semantic.send_request(
            "resolveModule",
            serde_json::json!({
                "file": from_file, "specifier": spec
            }),
        ) && let Some(target) = frame[3].as_str()
        {
            return Some(normalize_path(Path::new(target)));
        }
    }
    if !spec.starts_with('.') {
        return None;
    }
    let dir = from_file.parent().unwrap_or_else(|| Path::new("."));
    let raw = normalize_path(&dir.join(spec));
    let mut candidates = vec![raw.clone()];
    // Map `.js`/`.mjs`/`.cjs` import specifiers to `.ts`/`.mts`/`.cts` (standard TypeScript ESM convention)
    if let Some(ext) = raw.extension().and_then(|e| e.to_str())
        && matches!(ext, "js" | "mjs" | "cjs")
    {
        candidates.push(raw.with_extension("ts"));
        candidates.push(raw.with_extension("tsx"));
        candidates.push(raw.with_extension("mts"));
    }
    // Always try appending `.ts`/`.tsx`/`.mts` and `/index.ts` so dotted module names like
    // `./order.types` resolve to `./order.types.ts`!
    candidates.push(append_ext(&raw, ".ts"));
    candidates.push(append_ext(&raw, ".tsx"));
    candidates.push(append_ext(&raw, ".mts"));
    candidates.push(raw.join("index.ts"));
    candidates.push(raw.join("index.tsx"));
    for cand in candidates {
        let norm = normalize_path(&cand);
        if inner.overlays.contains_key(&norm) || norm.is_file() {
            return Some(norm);
        }
    }
    None
}

fn ensure_module_loaded(
    inner: &mut OracleInner,
    path: &Path,
    loading: &mut HashSet<PathBuf>,
) -> Result<(), OracleError> {
    let mut cycle_dirty: Vec<PathBuf> = Vec::new();
    let is_root = loading.is_empty();
    let res = load_module_pass(inner, path, loading, &mut cycle_dirty, false);
    if is_root && !cycle_dirty.is_empty() {
        // Re-resolve any modules that encountered an in-progress cyclic import so mutual
        // cross-file type references (`a.ts <-> b.ts`) resolve with zero opaque fallbacks!
        let mut to_reload: Vec<PathBuf> = Vec::new();
        let root_norm = normalize_path(path);
        for p in cycle_dirty {
            if !to_reload.contains(&p) {
                to_reload.push(p);
            }
        }
        if !to_reload.contains(&root_norm) {
            to_reload.push(root_norm);
        }
        inner.generic_inst_cache.clear();
        for _ in 0..2 {
            for p in &to_reload {
                let mut dummy_loading = HashSet::new();
                let mut dummy_dirty = Vec::new();
                let _ = load_module_pass(inner, p, &mut dummy_loading, &mut dummy_dirty, true);
            }
        }
    }
    res
}

fn load_module_pass(
    inner: &mut OracleInner,
    path: &Path,
    loading: &mut HashSet<PathBuf>,
    cycle_dirty: &mut Vec<PathBuf>,
    force_reload: bool,
) -> Result<(), OracleError> {
    let norm = normalize_path(path);
    if !force_reload && inner.modules.contains_key(&norm) {
        return Ok(());
    }
    if !loading.insert(norm.clone()) {
        // Hit a cyclic import edge: schedule both ends for the post-cycle resolution pass.
        if !cycle_dirty.contains(&norm) {
            cycle_dirty.push(norm);
        }
        return Ok(());
    }
    let Some((canonical, source)) = read_source(inner, &norm) else {
        loading.remove(&norm);
        return Err(OracleError::FileNotFound(norm.display().to_string()));
    };
    inner.module_scopes.remove(&canonical);

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(&canonical).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, &source, source_type).parse();
    let has_parse_errors = !ret.diagnostics.is_empty();

    // Step 1: Collect relative imports, re-exports, and local named exports (`export type { I as O }`).
    let mut imports: Vec<(String, PathBuf, String)> = Vec::new();
    let mut ns_imports: Vec<(String, PathBuf)> = Vec::new();
    let mut reexport_all: Vec<PathBuf> = Vec::new();
    let mut reexport_named: Vec<(String, PathBuf, String, bool)> = Vec::new();
    let mut local_named_exports: Vec<(String, String, bool)> = Vec::new();
    let mut external_rpc_reexports: Vec<String> = Vec::new();
    let mut brand_aliases: HashMap<String, String> = HashMap::new();
    let mut brand_namespaces: HashSet<String> = HashSet::new();
    let mut saw_cycle_edge = false;

    for stmt in &ret.program.body {
        match stmt {
            Statement::ImportDeclaration(imp) => {
                if let Some(spec) = imp.source.value.as_str() {
                    if let Some(target) = resolve_relative_module(inner, &canonical, spec) {
                        if loading.contains(&target) {
                            saw_cycle_edge = true;
                        }
                        let _ = load_module_pass(inner, &target, loading, cycle_dirty, false);
                        if let Some(specifiers) = &imp.specifiers {
                            for s in specifiers {
                                match s {
                                    ImportDeclarationSpecifier::ImportSpecifier(is) => {
                                        let imported = is.imported.name().as_str().to_owned();
                                        let local = is.local.name.as_str().to_owned();
                                        imports.push((local, target.clone(), imported));
                                    }
                                    ImportDeclarationSpecifier::ImportDefaultSpecifier(ds) => {
                                        imports.push((
                                            ds.local.name.as_str().to_owned(),
                                            target.clone(),
                                            "default".to_owned(),
                                        ));
                                    }
                                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(ns) => {
                                        ns_imports.push((
                                            ns.local.name.as_str().to_owned(),
                                            target.clone(),
                                        ));
                                    }
                                }
                            }
                        }
                    } else if let Some(specifiers) = &imp.specifiers {
                        // External package import (e.g. `import type { Secret as S } from "@premierdev/core"`
                        // or `import type * as P from "@premierdev/core"`): track Premier brand aliases & namespaces!
                        let is_premier_pkg = spec.starts_with("@premierdev/") || spec == "premier";
                        if is_premier_pkg {
                            for s in specifiers {
                                match s {
                                    ImportDeclarationSpecifier::ImportSpecifier(is) => {
                                        let imported = is.imported.name().as_str();
                                        let local = is.local.name.as_str();
                                        if is_premier_brand_name(imported) {
                                            brand_aliases
                                                .insert(local.to_owned(), imported.to_owned());
                                        }
                                    }
                                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(ns) => {
                                        brand_namespaces.insert(ns.local.name.as_str().to_owned());
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
            Statement::ExportAllDeclaration(ea) => {
                if let Some(spec) = ea.source.value.as_str()
                    && let Some(target) = resolve_relative_module(inner, &canonical, spec)
                {
                    if loading.contains(&target) {
                        saw_cycle_edge = true;
                    }
                    let _ = load_module_pass(inner, &target, loading, cycle_dirty, false);
                    reexport_all.push(target);
                }
            }
            Statement::ExportFromDeclaration(ef) => {
                if let Some(spec) = ef.source.value.as_str() {
                    if let Some(target) = resolve_relative_module(inner, &canonical, spec) {
                        if loading.contains(&target) {
                            saw_cycle_edge = true;
                        }
                        let _ = load_module_pass(inner, &target, loading, cycle_dirty, false);
                        for s in &ef.specifiers {
                            reexport_named.push((
                                s.exported.name().as_str().to_owned(),
                                target.clone(),
                                s.local.name().as_str().to_owned(),
                                ef.export_kind.is_type() || s.export_kind.is_type(),
                            ));
                        }
                    } else {
                        for s in &ef.specifiers {
                            let local = s.local.name().as_str();
                            let exported = s.exported.name().as_str();
                            if (spec.starts_with("@premierdev/") || spec == "premier")
                                && is_premier_brand_name(local)
                            {
                                brand_aliases.insert(exported.to_owned(), local.to_owned());
                            }
                            if local == "RpcTarget" {
                                external_rpc_reexports.push(exported.to_owned());
                            }
                        }
                    }
                }
            }
            Statement::ExportNamedDeclaration(en) => {
                for s in &en.specifiers {
                    local_named_exports.push((
                        s.exported.name().as_str().to_owned(),
                        s.local.name().as_str().to_owned(),
                        en.export_kind.is_type() || s.export_kind.is_type(),
                    ));
                }
            }
            _ => {}
        }
    }
    if saw_cycle_edge && !cycle_dirty.contains(&canonical) {
        cycle_dirty.push(canonical.clone());
    }

    // Step 2: Seed type & value scope with imported symbols from dependency modules.
    let mut type_decls: HashMap<String, PremierTypeId> = HashMap::new();
    let mut generic_templates: HashMap<String, GenericTemplate> = HashMap::new();
    let mut decls: HashMap<String, SymbolDecl> = HashMap::new();
    let mut ns_type_maps: HashMap<String, HashMap<String, PremierTypeId>> = HashMap::new();
    let mut ns_val_maps: HashMap<String, HashMap<String, SymbolDecl>> = HashMap::new();

    for (local, target, imported) in &imports {
        if let Some(dep) = inner.modules.get(target) {
            if let Some(&tid) = dep.type_decls.get(imported) {
                type_decls.insert(local.clone(), tid);
            }
            if let Some(gt) = dep.generic_templates.get(imported) {
                generic_templates.insert(local.clone(), gt.clone());
            }
            if let Some(brand) = dep.brand_aliases.get(imported) {
                brand_aliases.insert(local.clone(), brand.clone());
            }
            if let Some(sd) = dep.decls.get(imported) {
                let mut imported_decl = sd.clone();
                imported_decl.is_exported = false;
                decls.insert(local.clone(), imported_decl);
            }
        }
    }
    for (ns, target) in &ns_imports {
        if let Some(dep) = inner.modules.get(target) {
            ns_type_maps.insert(ns.clone(), dep.type_decls.clone());
            ns_val_maps.insert(ns.clone(), dep.decls.clone());
        }
    }

    // Step 3: Pre-allocate placeholders for all local interfaces, type aliases, and classes.
    // On `force_reload` (cyclic import resolution pass), reuse existing `PremierTypeId`s so
    // back-edges tie in place cleanly without leaving stale `UnknownWire` placeholders!
    let prev_type_decls: HashMap<String, PremierTypeId> = if force_reload {
        inner
            .modules
            .get(&canonical)
            .map(|m| m.type_decls.clone())
            .unwrap_or_default()
    } else {
        HashMap::new()
    };
    let mut local_interfaces: Vec<(&TSInterfaceDeclaration<'_>, bool)> = Vec::new();
    let mut local_aliases: Vec<(&TSTypeAliasDeclaration<'_>, bool)> = Vec::new();
    let mut local_classes: Vec<(&oxc_ast::ast::Class<'_>, bool)> = Vec::new();
    let mut local_fns: Vec<(&Function<'_>, bool)> = Vec::new();
    let mut local_vars: Vec<(&VariableDeclaration<'_>, bool)> = Vec::new();

    for stmt in &ret.program.body {
        match stmt {
            Statement::TSInterfaceDeclaration(i) => local_interfaces.push((i.as_ref(), false)),
            Statement::TSTypeAliasDeclaration(a) => local_aliases.push((a.as_ref(), false)),
            Statement::ClassDeclaration(c) => local_classes.push((c.as_ref(), false)),
            Statement::FunctionDeclaration(f) => local_fns.push((f.as_ref(), false)),
            Statement::VariableDeclaration(v) => local_vars.push((v.as_ref(), false)),
            Statement::ExportDeclaration(ed) => match &ed.declaration {
                Declaration::TSInterfaceDeclaration(i) => local_interfaces.push((i.as_ref(), true)),
                Declaration::TSTypeAliasDeclaration(a) => local_aliases.push((a.as_ref(), true)),
                Declaration::ClassDeclaration(c) => local_classes.push((c.as_ref(), true)),
                Declaration::FunctionDeclaration(f) => local_fns.push((f.as_ref(), true)),
                Declaration::VariableDeclaration(v) => local_vars.push((v.as_ref(), true)),
                _ => {}
            },
            Statement::ExportDefaultDeclaration(ed) => {
                if let oxc_ast::ast::ExportDefaultDeclarationKind::ClassDeclaration(c) =
                    &ed.declaration
                {
                    local_classes.push((c.as_ref(), true));
                }
            }
            _ => {}
        }
    }

    for (iface, _) in &local_interfaces {
        let name = iface.id.name.as_str().to_owned();
        if let Some(tp) = &iface.type_parameters
            && !tp.params.is_empty()
        {
            generic_templates.insert(
                name.clone(),
                GenericTemplate {
                    params: tp
                        .params
                        .iter()
                        .map(|p| {
                            (
                                p.name.name.as_str().to_owned(),
                                p.default
                                    .as_ref()
                                    .map(|d| d.span().source_text(&source).to_owned()),
                            )
                        })
                        .collect(),
                    body_text: iface.body.span().source_text(&source).to_owned(),
                    extends_texts: iface
                        .extends
                        .iter()
                        .map(|e| e.span.source_text(&source).to_owned())
                        .collect(),
                    defining_file: canonical.clone(),
                },
            );
        } else {
            let ph = prev_type_decls
                .get(&name)
                .copied()
                .unwrap_or_else(|| inner.arena.alloc_placeholder());
            type_decls.entry(name).or_insert(ph);
        }
    }
    for (alias, _) in &local_aliases {
        let name = alias.id.name.as_str().to_owned();
        if let Some(tp) = &alias.type_parameters
            && !tp.params.is_empty()
        {
            generic_templates.insert(
                name.clone(),
                GenericTemplate {
                    params: tp
                        .params
                        .iter()
                        .map(|p| {
                            (
                                p.name.name.as_str().to_owned(),
                                p.default
                                    .as_ref()
                                    .map(|d| d.span().source_text(&source).to_owned()),
                            )
                        })
                        .collect(),
                    body_text: alias.type_annotation.span().source_text(&source).to_owned(),
                    extends_texts: Vec::new(),
                    defining_file: canonical.clone(),
                },
            );
        } else {
            let ph = prev_type_decls
                .get(&name)
                .copied()
                .unwrap_or_else(|| inner.arena.alloc_placeholder());
            type_decls.insert(name, ph);
        }
    }
    for (cls, _) in &local_classes {
        if let Some(id) = &cls.id {
            let name = id.name.as_str().to_owned();
            let ph = prev_type_decls
                .get(&name)
                .copied()
                .unwrap_or_else(|| inner.arena.alloc_placeholder());
            type_decls.insert(name, ph);
        }
    }

    // Step 4: Patch classes (detecting `#private` fields and direct/transitive/aliased/mixin/default/const `extends RpcTarget`!),
    // interfaces, and aliases.
    let mut rpc_target_names: HashSet<String> = HashSet::from(["RpcTarget".to_owned()]);
    let rpc_target_ty = inner
        .arena
        .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::RpcTarget));
    for exp_name in &external_rpc_reexports {
        rpc_target_names.insert(exp_name.clone());
        decls.insert(
            exp_name.clone(),
            SymbolDecl {
                file: canonical.clone(),
                span_start: 0,
                span_end: 0,
                name: exp_name.clone(),
                kind: SymbolKind::RpcTargetClass,
                is_exported: true,
                ty: rpc_target_ty,
            },
        );
    }
    for stmt in &ret.program.body {
        if let Statement::ImportDeclaration(imp) = stmt
            && let Some(specs) = &imp.specifiers
        {
            for spec in specs {
                if let oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(s) = spec
                    && s.imported.name() == "RpcTarget"
                {
                    rpc_target_names.insert(s.local.name.as_str().to_owned());
                }
            }
        }
    }
    for (name, decl) in &decls {
        if decl.kind == SymbolKind::RpcTargetClass {
            rpc_target_names.insert(name.clone());
        }
    }
    let mut ns_rpc_target_members: HashMap<String, HashSet<String>> = HashMap::new();
    for (ns, members) in &ns_val_maps {
        for (mname, mdecl) in members {
            if mdecl.kind == SymbolKind::RpcTargetClass
                || matches!(
                    inner.arena.get(mdecl.ty),
                    PremierTypeIR::WireOpaque(WireOpaqueKind::RpcTarget)
                )
            {
                ns_rpc_target_members
                    .entry(ns.clone())
                    .or_default()
                    .insert(mname.clone());
            }
        }
    }
    fn expr_extends_rpc_target_local(
        expr: &Expression<'_>,
        rpc_names: &HashSet<String>,
        ns_rpc: &HashMap<String, HashSet<String>>,
    ) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(sid) => rpc_names.contains(sid.name.as_str()),
            Expression::StaticMemberExpression(m) => {
                if m.property.name == "RpcTarget" {
                    return true;
                }
                if let Expression::Identifier(obj) = m.object.get_inner_expression() {
                    return ns_rpc
                        .get(obj.name.as_str())
                        .is_some_and(|set| set.contains(m.property.name.as_str()));
                }
                false
            }
            Expression::ClassExpression(ce) => ce
                .heritage
                .as_ref()
                .is_some_and(|h| expr_extends_rpc_target_local(&h.expression, rpc_names, ns_rpc)),
            Expression::CallExpression(call) => {
                expr_extends_rpc_target_local(&call.callee, rpc_names, ns_rpc)
                    || call.arguments.iter().any(|arg| {
                        arg.as_expression()
                            .is_some_and(|e| expr_extends_rpc_target_local(e, rpc_names, ns_rpc))
                    })
            }
            _ => false,
        }
    }
    loop {
        let mut changed = false;
        for (cls, _) in &local_classes {
            let Some(id) = &cls.id else { continue };
            let cname = id.name.as_str();
            if !rpc_target_names.contains(cname)
                && cls.heritage.as_ref().is_some_and(|h| {
                    expr_extends_rpc_target_local(
                        &h.expression,
                        &rpc_target_names,
                        &ns_rpc_target_members,
                    )
                })
            {
                rpc_target_names.insert(cname.to_owned());
                changed = true;
            }
        }
        for (vd, _) in &local_vars {
            for d in &vd.declarations {
                if let BindingPattern::BindingIdentifier(id) = &d.id
                    && let Some(init) = &d.init
                    && !rpc_target_names.contains(id.name.as_str())
                    && expr_extends_rpc_target_local(
                        init,
                        &rpc_target_names,
                        &ns_rpc_target_members,
                    )
                {
                    rpc_target_names.insert(id.name.as_str().to_owned());
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    // Record exported `const A = class extends RpcTarget {}` / `export const R = RpcTarget` in `decls` for cross-file imports!
    for (vd, is_exp) in &local_vars {
        if !*is_exp {
            continue;
        }
        for d in &vd.declarations {
            if let BindingPattern::BindingIdentifier(id) = &d.id {
                let name = id.name.as_str().to_owned();
                if rpc_target_names.contains(&name) {
                    decls.insert(
                        name.clone(),
                        SymbolDecl {
                            file: canonical.clone(),
                            span_start: d.span.start,
                            span_end: d.span.end,
                            name,
                            kind: SymbolKind::RpcTargetClass,
                            is_exported: true,
                            ty: rpc_target_ty,
                        },
                    );
                }
            }
        }
    }
    // Record `export default class ... extends RpcTarget {}` / `export default RpcBase` under `"default"`!
    for stmt in &ret.program.body {
        if let Statement::ExportDefaultDeclaration(ed) = stmt {
            let default_is_rpc = match &ed.declaration {
                oxc_ast::ast::ExportDefaultDeclarationKind::ClassDeclaration(c) => {
                    c.heritage.as_ref().is_some_and(|h| {
                        expr_extends_rpc_target_local(
                            &h.expression,
                            &rpc_target_names,
                            &ns_rpc_target_members,
                        )
                    })
                }
                other => other.as_expression().is_some_and(|e| {
                    expr_extends_rpc_target_local(e, &rpc_target_names, &ns_rpc_target_members)
                }),
            };
            if default_is_rpc {
                decls.insert(
                    "default".to_owned(),
                    SymbolDecl {
                        file: canonical.clone(),
                        span_start: ed.span.start,
                        span_end: ed.span.end,
                        name: "default".to_owned(),
                        kind: SymbolKind::RpcTargetClass,
                        is_exported: true,
                        ty: rpc_target_ty,
                    },
                );
            }
        }
    }
    for (cls, is_exp) in &local_classes {
        let Some(id) = &cls.id else { continue };
        let name = id.name.as_str().to_owned();
        let has_private = cls.body.body.iter().any(|el| match el {
            ClassElement::PropertyDefinition(p) => {
                matches!(p.key, PropertyKey::PrivateIdentifier(_))
            }
            ClassElement::MethodDefinition(m) => matches!(m.key, PropertyKey::PrivateIdentifier(_)),
            ClassElement::AccessorProperty(a) => matches!(a.key, PropertyKey::PrivateIdentifier(_)),
            _ => false,
        });
        let extends_rpc_target = rpc_target_names.contains(&name);
        let node = if extends_rpc_target {
            PremierTypeIR::WireOpaque(WireOpaqueKind::RpcTarget)
        } else if has_private {
            PremierTypeIR::WireOpaque(WireOpaqueKind::ClassWithPrivate(name.clone().into()))
        } else {
            // Unregistered user class instances are non-Storable per ADR-0004 §2.2
            PremierTypeIR::WireOpaque(WireOpaqueKind::ClassWithPrivate(name.clone().into()))
        };
        if let Some(&ph) = type_decls.get(&name) {
            inner.arena.patch(ph, node);
            decls.insert(
                name.clone(),
                SymbolDecl {
                    file: canonical.clone(),
                    span_start: cls.span.start,
                    span_end: cls.span.end,
                    name,
                    kind: if extends_rpc_target {
                        SymbolKind::RpcTargetClass
                    } else {
                        SymbolKind::Class
                    },
                    is_exported: *is_exp,
                    ty: ph,
                },
            );
        }
    }

    // Lower non-generic interfaces (including merging same-name declarations).
    // Generic interfaces are lowered on demand via `generic_templates` with `inst_cache`.
    let mut iface_props: HashMap<String, (Vec<IrProp>, Option<PremierTypeId>, bool)> =
        HashMap::new();
    for (iface, _) in &local_interfaces {
        if iface
            .type_parameters
            .as_ref()
            .is_some_and(|tp| !tp.params.is_empty())
        {
            continue;
        }
        let name = iface.id.name.as_str().to_owned();
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena: &mut inner.arena,
            type_decls: &type_decls,
            ns_type_maps: &ns_type_maps,
            generic_templates: &generic_templates,
            val_decls: &decls,
            ns_val_maps: &ns_val_maps,
            brand_aliases: &brand_aliases,
            brand_namespaces: &brand_namespaces,
            all_scopes: &inner.module_scopes,
            inst_cache: &mut inner.generic_inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        let (props, idx, has_wire_marker) = ctx.lower_interface_body(&iface.body.body);
        let entry = iface_props
            .entry(name)
            .or_insert_with(|| (Vec::new(), None, false));
        entry.0.extend(props);
        if idx.is_some() {
            entry.1 = idx;
        }
        entry.2 |= has_wire_marker;
    }
    // Patch initial interface bodies before joint fixpoint
    for (name, (props, idx, has_wire)) in &iface_props {
        if let Some(&ph) = type_decls.get(name) {
            let node = if *has_wire {
                PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire("PREMIER_WIRE".into()))
            } else {
                let mut sorted = props.clone();
                sorted.sort_by(|a, b| a.name.cmp(&b.name));
                PremierTypeIR::Object {
                    props: sorted.into_boxed_slice(),
                    index_sig: *idx,
                    nominal_brand: None,
                }
            };
            inner.arena.patch(ph, node);
        }
    }

    // Joint fixpoint over type aliases (forward chains `type A = B`, `Readonly<B>`) AND
    // `interface A extends B` (including extending later type aliases or generic bases!).
    for _ in 0..8 {
        let mut changed = false;
        // 1. Patch non-generic type aliases (generic aliases instantiate via `generic_templates`)
        for (alias, _) in &local_aliases {
            if alias
                .type_parameters
                .as_ref()
                .is_some_and(|tp| !tp.params.is_empty())
            {
                continue;
            }
            let name = alias.id.name.as_str();
            let Some(&ph) = type_decls.get(name) else {
                continue;
            };
            let mut budget = LowerBudget::new();
            let mut ctx = LowerCtx {
                arena: &mut inner.arena,
                type_decls: &type_decls,
                ns_type_maps: &ns_type_maps,
                generic_templates: &generic_templates,
                val_decls: &decls,
                ns_val_maps: &ns_val_maps,
                brand_aliases: &brand_aliases,
                brand_namespaces: &brand_namespaces,
                all_scopes: &inner.module_scopes,
                inst_cache: &mut inner.generic_inst_cache,
                budget: &mut budget,
                type_param_bindings: HashMap::new(),
                depth: 0,
            };
            let tid = ctx.lower_ts_type(&alias.type_annotation);
            if tid == ph {
                continue;
            }
            if inner.arena.is_placeholder(tid) {
                continue;
            }
            let node = inner.arena.get(tid).clone();
            if inner.arena.is_placeholder(ph) || *inner.arena.get(ph) != node {
                inner.arena.patch(ph, node);
                changed = true;
            }
        }
        // 2. Resolve `interface A extends B` (plain, namespace-qualified, or generic base!)
        for (iface, _) in &local_interfaces {
            if iface.extends.is_empty()
                || iface
                    .type_parameters
                    .as_ref()
                    .is_some_and(|tp| !tp.params.is_empty())
            {
                continue;
            }
            let name = iface.id.name.as_str();
            let Some(&ph) = type_decls.get(name) else {
                continue;
            };
            let mut merged_props: Vec<IrProp> = match inner.arena.get(ph).clone() {
                PremierTypeIR::Object { props, .. } => props.into_vec(),
                PremierTypeIR::WireOpaque(_) => continue,
                _ => Vec::new(),
            };
            let mut merged_idx = match inner.arena.get(ph) {
                PremierTypeIR::Object { index_sig, .. } => *index_sig,
                _ => None,
            };
            let mut became_wire: Option<WireOpaqueKind> = None;
            let mut iface_changed = false;
            for ext in &iface.extends {
                let is_defaulted_generic = matches!(
                    &ext.type_name,
                    TSTypeName::IdentifierReference(id) if generic_templates.contains_key(id.name.as_str())
                );
                let base_tid = if ext.type_arguments.is_some() || is_defaulted_generic {
                    // Generic heritage `interface A extends Box<ReadableStream>`
                    let snippet = format!("type __Ext = {};", ext.span.source_text(&source));
                    let alloc_e = Allocator::default();
                    let parsed_e = Parser::new(&alloc_e, &snippet, SourceType::ts()).parse();
                    if let Some(Statement::TSTypeAliasDeclaration(a)) =
                        parsed_e.program.body.first()
                    {
                        let mut budget = LowerBudget::new();
                        let mut ctx = LowerCtx {
                            arena: &mut inner.arena,
                            type_decls: &type_decls,
                            ns_type_maps: &ns_type_maps,
                            generic_templates: &generic_templates,
                            val_decls: &decls,
                            ns_val_maps: &ns_val_maps,
                            brand_aliases: &brand_aliases,
                            brand_namespaces: &brand_namespaces,
                            all_scopes: &inner.module_scopes,
                            inst_cache: &mut inner.generic_inst_cache,
                            budget: &mut budget,
                            type_param_bindings: HashMap::new(),
                            depth: 0,
                        };
                        Some(ctx.lower_ts_type(&a.type_annotation))
                    } else {
                        None
                    }
                } else {
                    match &ext.type_name {
                        TSTypeName::IdentifierReference(id) => {
                            if id.name == "RpcTarget" && !type_decls.contains_key("RpcTarget") {
                                became_wire = Some(WireOpaqueKind::RpcTarget);
                                None
                            } else {
                                type_decls.get(id.name.as_str()).copied()
                            }
                        }
                        TSTypeName::QualifiedName(qn) => {
                            if let TSTypeName::IdentifierReference(left) = &qn.left {
                                ns_type_maps
                                    .get(left.name.as_str())
                                    .and_then(|m| m.get(qn.right.name.as_str()).copied())
                            } else {
                                None
                            }
                        }
                        _ => None,
                    }
                };
                if let Some(btid) = base_tid
                    && !inner.arena.is_placeholder(btid)
                {
                    match inner.arena.get(btid).clone() {
                        PremierTypeIR::Object {
                            props, index_sig, ..
                        } => {
                            for bp in props.iter() {
                                if !merged_props.iter().any(|p| p.name == bp.name) {
                                    merged_props.push(bp.clone());
                                    iface_changed = true;
                                }
                            }
                            if merged_idx.is_none() && index_sig.is_some() {
                                merged_idx = index_sig;
                                iface_changed = true;
                            }
                        }
                        PremierTypeIR::WireOpaque(w) => {
                            became_wire = Some(w);
                        }
                        _ => {}
                    }
                }
            }
            if let Some(w) = became_wire {
                inner.arena.patch(ph, PremierTypeIR::WireOpaque(w));
                changed = true;
            } else if iface_changed {
                merged_props.sort_by(|a, b| a.name.cmp(&b.name));
                inner.arena.patch(
                    ph,
                    PremierTypeIR::Object {
                        props: merged_props.into_boxed_slice(),
                        index_sig: merged_idx,
                        nominal_brand: None,
                    },
                );
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    // Record alias & interface SymbolDecls (any unpatched circular alias stays Poison)
    for (alias, is_exp) in &local_aliases {
        let name = alias.id.name.as_str().to_owned();
        if let Some(&ph) = type_decls.get(&name) {
            decls.insert(
                name.clone(),
                SymbolDecl {
                    file: canonical.clone(),
                    span_start: alias.span.start,
                    span_end: alias.span.end,
                    name,
                    kind: SymbolKind::TypeAlias,
                    is_exported: *is_exp,
                    ty: ph,
                },
            );
        }
    }
    for (iface, is_exp) in &local_interfaces {
        let name = iface.id.name.as_str().to_owned();
        if let Some(&ph) = type_decls.get(&name) {
            decls.insert(
                name.clone(),
                SymbolDecl {
                    file: canonical.clone(),
                    span_start: iface.span.start,
                    span_end: iface.span.end,
                    name,
                    kind: SymbolKind::Interface,
                    is_exported: *is_exp,
                    ty: ph,
                },
            );
        }
    }

    // Step 5: Record top-level functions and variable declarations (including premier.durable / durable.fn / cell / error).
    for (func, is_exp) in &local_fns {
        let Some(id) = &func.id else { continue };
        let name = id.name.as_str().to_owned();
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena: &mut inner.arena,
            type_decls: &type_decls,
            ns_type_maps: &ns_type_maps,
            generic_templates: &generic_templates,
            val_decls: &decls,
            ns_val_maps: &ns_val_maps,
            brand_aliases: &brand_aliases,
            brand_namespaces: &brand_namespaces,
            all_scopes: &inner.module_scopes,
            inst_cache: &mut inner.generic_inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        let ret_ty = if let Some(rt) = &func.return_type {
            ctx.lower_ts_type(&rt.type_annotation)
        } else if func.r#async {
            let u = ctx.arena.unknown_wire("inferred-async-return");
            ctx.arena
                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(u)))
        } else {
            ctx.arena.unknown_wire("inferred-return")
        };
        // If `async function` has non-Promise return annotation (rare), ensure wrapped in Promise
        let call_ret = if func.r#async
            && !matches!(
                inner.arena.get(ret_ty),
                PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(_))
            ) {
            inner
                .arena
                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(ret_ty)))
        } else {
            ret_ty
        };
        decls.insert(
            name.clone(),
            SymbolDecl {
                file: canonical.clone(),
                span_start: func.span.start,
                span_end: func.span.end,
                name,
                kind: if func.r#async {
                    SymbolKind::AsyncFunction
                } else {
                    SymbolKind::Function
                },
                is_exported: *is_exp,
                ty: call_ret,
            },
        );
    }

    let mut span_types: HashMap<(u32, u32), PremierTypeId> = HashMap::new();
    let mut span_decls: HashMap<(u32, u32), SymbolDecl> = HashMap::new();

    for (vd, is_exp) in &local_vars {
        for d in &vd.declarations {
            if let BindingPattern::BindingIdentifier(bid) = &d.id {
                let name = bid.name.as_str().to_owned();
                let (kind, ty) = infer_top_level_var(
                    d,
                    &mut inner.arena,
                    &type_decls,
                    &ns_type_maps,
                    &generic_templates,
                    &brand_aliases,
                    &brand_namespaces,
                    &inner.module_scopes,
                    &mut inner.generic_inst_cache,
                    &decls,
                    &ns_val_maps,
                );
                span_types.insert((bid.span.start, bid.span.end), ty);
                if let Some(init) = &d.init {
                    span_types.insert((init.span().start, init.span().end), ty);
                }
                let (final_kind, final_ty) = if rpc_target_names.contains(&name) {
                    (SymbolKind::RpcTargetClass, rpc_target_ty)
                } else {
                    (kind, ty)
                };
                decls.insert(
                    name.clone(),
                    SymbolDecl {
                        file: canonical.clone(),
                        span_start: d.span.start,
                        span_end: d.span.end,
                        name,
                        kind: final_kind,
                        is_exported: *is_exp,
                        ty: final_ty,
                    },
                );
            }
        }
    }

    // Re-lower any non-generic type aliases that referenced `typeof x` now that top-level `decls` are populated!
    for (alias, _) in &local_aliases {
        if alias
            .type_parameters
            .as_ref()
            .is_some_and(|tp| !tp.params.is_empty())
        {
            continue;
        }
        let name = alias.id.name.as_str();
        let Some(&ph) = type_decls.get(name) else {
            continue;
        };
        if matches!(
            inner.arena.get(ph),
            PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(r)) if r.as_ref() == "typeof"
        ) {
            let mut budget = LowerBudget::new();
            let mut ctx = LowerCtx {
                arena: &mut inner.arena,
                type_decls: &type_decls,
                ns_type_maps: &ns_type_maps,
                generic_templates: &generic_templates,
                val_decls: &decls,
                ns_val_maps: &ns_val_maps,
                brand_aliases: &brand_aliases,
                brand_namespaces: &brand_namespaces,
                all_scopes: &inner.module_scopes,
                inst_cache: &mut inner.generic_inst_cache,
                budget: &mut budget,
                type_param_bindings: HashMap::new(),
                depth: 0,
            };
            let tid = ctx.lower_ts_type(&alias.type_annotation);
            if tid != ph && !inner.arena.is_placeholder(tid) {
                let node = inner.arena.get(tid).clone();
                inner.arena.patch(ph, node);
            }
        }
    }

    // Snapshot current module scope before indexing bodies so self-referencing generics resolve cleanly
    inner.module_scopes.insert(
        canonical.clone(),
        ModuleScope {
            type_decls: type_decls.clone(),
            ns_type_maps: ns_type_maps.clone(),
            generic_templates: generic_templates.clone(),
            val_decls: decls.clone(),
            ns_val_maps: ns_val_maps.clone(),
            brand_aliases: brand_aliases.clone(),
            brand_namespaces: brand_namespaces.clone(),
        },
    );

    // Step 6: Walk function & handler bodies to index EVERY binding & expression span in the module!
    let mut indexer = BodySpanIndexer {
        arena: &mut inner.arena,
        type_decls: &type_decls,
        ns_type_maps: &ns_type_maps,
        generic_templates: &generic_templates,
        brand_aliases: &brand_aliases,
        brand_namespaces: &brand_namespaces,
        all_scopes: &inner.module_scopes,
        inst_cache: &mut inner.generic_inst_cache,
        module_decls: &decls,
        ns_val_maps: &ns_val_maps,
        scopes: vec![HashMap::new()],
        ctx_names: vec![None],
        span_types: &mut span_types,
        span_decls: &mut span_decls,
        has_parse_errors,
    };
    for stmt in &ret.program.body {
        indexer.index_stmt(stmt);
    }

    // Step 7: Build module exports list (including local `export type { I as O }` & re-exports).
    let mut exports = Vec::new();
    let mut exported_names = HashSet::new();
    for decl in decls.values() {
        if decl.is_exported {
            exported_names.insert(decl.name.clone());
            exports.push(ExportedSymbol {
                name: decl.name.clone(),
                kind: decl.kind.clone(),
                is_type_only: matches!(decl.kind, SymbolKind::Interface | SymbolKind::TypeAlias),
                file: decl.file.clone(),
                span_start: decl.span_start,
                span_end: decl.span_end,
                ty: decl.ty,
            });
        }
    }
    // Local `export { A as B }` / `export type { I as O }`
    for (exp_name, local_name, is_type_only) in local_named_exports {
        if let Some(sd) = decls.get(&local_name).cloned() {
            if exported_names.insert(exp_name.clone()) {
                exports.push(ExportedSymbol {
                    name: exp_name.clone(),
                    kind: sd.kind.clone(),
                    is_type_only: is_type_only
                        || matches!(sd.kind, SymbolKind::Interface | SymbolKind::TypeAlias),
                    file: sd.file.clone(),
                    span_start: sd.span_start,
                    span_end: sd.span_end,
                    ty: sd.ty,
                });
            }
            let mut re = sd;
            re.name = exp_name.clone();
            re.is_exported = true;
            decls.insert(exp_name.clone(), re);
        } else if rpc_target_names.contains(&local_name) {
            // Re-export of a local alias of `RpcTarget` (e.g. `import { RpcTarget as R } from 'cloudflare:workers'; export { R as LBase }`)
            if exported_names.insert(exp_name.clone()) {
                exports.push(ExportedSymbol {
                    name: exp_name.clone(),
                    kind: SymbolKind::RpcTargetClass,
                    is_type_only,
                    file: canonical.clone(),
                    span_start: 0,
                    span_end: 0,
                    ty: rpc_target_ty,
                });
            }
            decls.insert(
                exp_name.clone(),
                SymbolDecl {
                    file: canonical.clone(),
                    span_start: 0,
                    span_end: 0,
                    name: exp_name.clone(),
                    kind: SymbolKind::RpcTargetClass,
                    is_exported: true,
                    ty: rpc_target_ty,
                },
            );
        }
        if let Some(&tid) = type_decls.get(&local_name) {
            type_decls.insert(exp_name.clone(), tid);
        }
        if let Some(gt) = generic_templates.get(&local_name).cloned() {
            generic_templates.insert(exp_name.clone(), gt);
        }
        if let Some(brand) = brand_aliases.get(&local_name).cloned() {
            brand_aliases.insert(exp_name, brand);
        }
    }
    for (exp_name, target, local_name, is_type_only) in reexport_named {
        if let Some(dep) = inner.modules.get(&target) {
            if let Some(sd) = dep.decls.get(&local_name) {
                exported_names.insert(exp_name.clone());
                exports.push(ExportedSymbol {
                    name: exp_name.clone(),
                    kind: sd.kind.clone(),
                    is_type_only: is_type_only
                        || matches!(sd.kind, SymbolKind::Interface | SymbolKind::TypeAlias),
                    file: sd.file.clone(),
                    span_start: sd.span_start,
                    span_end: sd.span_end,
                    ty: sd.ty,
                });
                let mut re = sd.clone();
                re.name = exp_name.clone();
                re.is_exported = true;
                decls.insert(exp_name.clone(), re);
            }
            if let Some(&tid) = dep.type_decls.get(&local_name) {
                type_decls.insert(exp_name.clone(), tid);
            }
            if let Some(gt) = dep.generic_templates.get(&local_name) {
                generic_templates.insert(exp_name.clone(), gt.clone());
            }
            if let Some(brand) = dep.brand_aliases.get(&local_name) {
                brand_aliases.insert(exp_name, brand.clone());
            }
        }
    }
    for target in reexport_all {
        if let Some(dep) = inner.modules.get(&target) {
            for e in &dep.exports {
                if exported_names.insert(e.name.clone()) {
                    exports.push(e.clone());
                }
            }
            for (k, v) in &dep.type_decls {
                type_decls.entry(k.clone()).or_insert(*v);
            }
            for (k, gt) in &dep.generic_templates {
                generic_templates
                    .entry(k.clone())
                    .or_insert_with(|| gt.clone());
            }
            for (k, b) in &dep.brand_aliases {
                brand_aliases.entry(k.clone()).or_insert_with(|| b.clone());
            }
            for (k, v) in &dep.decls {
                if v.is_exported {
                    decls.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
    }

    inner.module_scopes.insert(
        canonical.clone(),
        ModuleScope {
            type_decls: type_decls.clone(),
            ns_type_maps,
            generic_templates: generic_templates.clone(),
            val_decls: decls.clone(),
            ns_val_maps,
            brand_aliases: brand_aliases.clone(),
            brand_namespaces,
        },
    );
    inner.modules.insert(
        canonical,
        ParsedModuleInfo {
            decls,
            type_decls,
            generic_templates,
            brand_aliases,
            exports,
            span_types,
            span_decls,
            ns_imports,
        },
    );
    loading.remove(&norm);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn infer_top_level_var(
    d: &oxc_ast::ast::VariableDeclarator<'_>,
    arena: &mut TypeIrArena,
    type_decls: &HashMap<String, PremierTypeId>,
    ns_type_maps: &HashMap<String, HashMap<String, PremierTypeId>>,
    generic_templates: &HashMap<String, GenericTemplate>,
    brand_aliases: &HashMap<String, String>,
    brand_namespaces: &HashSet<String>,
    all_scopes: &HashMap<PathBuf, ModuleScope>,
    inst_cache: &mut GenericInstCache,
    decls: &HashMap<String, SymbolDecl>,
    ns_val_maps: &HashMap<String, HashMap<String, SymbolDecl>>,
) -> (SymbolKind, PremierTypeId) {
    // Check `premier.durable(...)`, `premier.durable.fn(...)`, `premier.cell(...)`
    if let Some(init) = &d.init
        && let Expression::CallExpression(call) = init.get_inner_expression()
        && let Some(pk) = detect_premier_factory(call)
    {
        match pk {
            "durable" => {
                let ret = infer_durable_handler_return(
                    call,
                    arena,
                    type_decls,
                    ns_type_maps,
                    generic_templates,
                    decls,
                    ns_val_maps,
                    brand_aliases,
                    brand_namespaces,
                    all_scopes,
                    inst_cache,
                );
                return (
                    SymbolKind::DurableWorkflow,
                    arena.intern(PremierTypeIR::StorableBuiltin(
                        StorableBuiltinKind::DurablePromise(ret),
                    )),
                );
            }
            "durable.fn" => {
                let ret = infer_durable_handler_return(
                    call,
                    arena,
                    type_decls,
                    ns_type_maps,
                    generic_templates,
                    decls,
                    ns_val_maps,
                    brand_aliases,
                    brand_namespaces,
                    all_scopes,
                    inst_cache,
                );
                return (
                    SymbolKind::DurableFn,
                    arena.intern(PremierTypeIR::StorableBuiltin(
                        StorableBuiltinKind::DurablePromise(ret),
                    )),
                );
            }
            "cell" => {
                return (
                    SymbolKind::Cell,
                    arena.intern(PremierTypeIR::WireOpaque(WireOpaqueKind::RpcTarget)),
                );
            }
            _ => {}
        }
    }
    if let Some(ann) = &d.type_annotation {
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena,
            type_decls,
            ns_type_maps,
            generic_templates,
            val_decls: decls,
            ns_val_maps,
            brand_aliases,
            brand_namespaces,
            all_scopes,
            inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        let ty = ctx.lower_ts_type(&ann.type_annotation);
        return (SymbolKind::Variable, ty);
    }
    if let Some(init) = &d.init {
        match init.get_inner_expression() {
            Expression::ArrowFunctionExpression(a) => {
                let mut budget = LowerBudget::new();
                let mut ctx = LowerCtx {
                    arena,
                    type_decls,
                    ns_type_maps,
                    generic_templates,
                    val_decls: decls,
                    ns_val_maps,
                    brand_aliases,
                    brand_namespaces,
                    all_scopes,
                    inst_cache,
                    budget: &mut budget,
                    type_param_bindings: HashMap::new(),
                    depth: 0,
                };
                if a.r#async {
                    let ret = a
                        .return_type
                        .as_ref()
                        .map(|rt| ctx.lower_ts_type(&rt.type_annotation))
                        .unwrap_or_else(|| {
                            let u = ctx.arena.unknown_wire("inferred-async");
                            ctx.arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(u)))
                        });
                    let wrapped = if matches!(
                        arena.get(ret),
                        PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(_))
                    ) {
                        ret
                    } else {
                        arena.intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(ret)))
                    };
                    return (SymbolKind::AsyncFunction, wrapped);
                }
                let ret = a
                    .return_type
                    .as_ref()
                    .map(|rt| ctx.lower_ts_type(&rt.type_annotation))
                    .unwrap_or_else(|| ctx.arena.unknown_wire("inferred-fn-return"));
                return (SymbolKind::Function, ret);
            }
            Expression::FunctionExpression(f) => {
                let mut budget = LowerBudget::new();
                let mut ctx = LowerCtx {
                    arena,
                    type_decls,
                    ns_type_maps,
                    generic_templates,
                    val_decls: decls,
                    ns_val_maps,
                    brand_aliases,
                    brand_namespaces,
                    all_scopes,
                    inst_cache,
                    budget: &mut budget,
                    type_param_bindings: HashMap::new(),
                    depth: 0,
                };
                if f.r#async {
                    let ret = f
                        .return_type
                        .as_ref()
                        .map(|rt| ctx.lower_ts_type(&rt.type_annotation))
                        .unwrap_or_else(|| {
                            let u = ctx.arena.unknown_wire("inferred-async");
                            ctx.arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(u)))
                        });
                    let wrapped = if matches!(
                        arena.get(ret),
                        PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(_))
                    ) {
                        ret
                    } else {
                        arena.intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(ret)))
                    };
                    return (SymbolKind::AsyncFunction, wrapped);
                }
                let ret = f
                    .return_type
                    .as_ref()
                    .map(|rt| ctx.lower_ts_type(&rt.type_annotation))
                    .unwrap_or_else(|| ctx.arena.unknown_wire("inferred-fn-return"));
                return (SymbolKind::Function, ret);
            }
            _ => {
                let mut dummy_types = HashMap::new();
                let mut dummy_decls = HashMap::new();
                let mut idx = BodySpanIndexer {
                    arena,
                    type_decls,
                    ns_type_maps,
                    generic_templates,
                    brand_aliases,
                    brand_namespaces,
                    all_scopes,
                    inst_cache,
                    module_decls: decls,
                    ns_val_maps,
                    scopes: vec![HashMap::new()],
                    ctx_names: vec![None],
                    span_types: &mut dummy_types,
                    span_decls: &mut dummy_decls,
                    has_parse_errors: false,
                };
                let ty = idx.infer_expr(init);
                return (SymbolKind::Variable, ty);
            }
        }
    }
    (SymbolKind::Variable, arena.unknown_wire("uninitialized"))
}

fn detect_premier_factory(call: &oxc_ast::ast::CallExpression<'_>) -> Option<&'static str> {
    if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression() {
        if let Expression::Identifier(id) = m.object.get_inner_expression()
            && id.name == "premier"
        {
            return match m.property.name.as_str() {
                "durable" => Some("durable"),
                "cell" => Some("cell"),
                "worker" => Some("worker"),
                _ => None,
            };
        }
        if m.property.name == "fn"
            && let Expression::StaticMemberExpression(inner) = m.object.get_inner_expression()
            && inner.property.name == "durable"
            && let Expression::Identifier(id) = inner.object.get_inner_expression()
            && id.name == "premier"
        {
            return Some("durable.fn");
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn infer_durable_handler_return(
    call: &oxc_ast::ast::CallExpression<'_>,
    arena: &mut TypeIrArena,
    type_decls: &HashMap<String, PremierTypeId>,
    ns_type_maps: &HashMap<String, HashMap<String, PremierTypeId>>,
    generic_templates: &HashMap<String, GenericTemplate>,
    val_decls: &HashMap<String, SymbolDecl>,
    ns_val_maps: &HashMap<String, HashMap<String, SymbolDecl>>,
    brand_aliases: &HashMap<String, String>,
    brand_namespaces: &HashSet<String>,
    all_scopes: &HashMap<PathBuf, ModuleScope>,
    inst_cache: &mut GenericInstCache,
) -> PremierTypeId {
    for arg in &call.arguments {
        let rt = match arg {
            oxc_ast::ast::Argument::ArrowFunctionExpression(a) => a.return_type.as_deref(),
            oxc_ast::ast::Argument::FunctionExpression(f) => f.return_type.as_deref(),
            _ => None,
        };
        if let Some(rt) = rt {
            let mut budget = LowerBudget::new();
            let mut ctx = LowerCtx {
                arena,
                type_decls,
                ns_type_maps,
                generic_templates,
                val_decls,
                ns_val_maps,
                brand_aliases,
                brand_namespaces,
                all_scopes,
                inst_cache,
                budget: &mut budget,
                type_param_bindings: HashMap::new(),
                depth: 0,
            };
            let t = ctx.lower_ts_type(&rt.type_annotation);
            return match arena.get(t).clone() {
                PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(inner))
                | PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(inner)) => {
                    inner
                }
                _ => t,
            };
        }
    }
    arena.unknown_wire("durable-return")
}

struct LowerCtx<'a> {
    arena: &'a mut TypeIrArena,
    type_decls: &'a HashMap<String, PremierTypeId>,
    ns_type_maps: &'a HashMap<String, HashMap<String, PremierTypeId>>,
    generic_templates: &'a HashMap<String, GenericTemplate>,
    val_decls: &'a HashMap<String, SymbolDecl>,
    ns_val_maps: &'a HashMap<String, HashMap<String, SymbolDecl>>,
    brand_aliases: &'a HashMap<String, String>,
    brand_namespaces: &'a HashSet<String>,
    all_scopes: &'a HashMap<PathBuf, ModuleScope>,
    inst_cache: &'a mut GenericInstCache,
    budget: &'a mut LowerBudget,
    type_param_bindings: HashMap<String, PremierTypeId>,
    depth: u32,
}

impl<'a> LowerCtx<'a> {
    fn lower_interface_body(
        &mut self,
        sigs: &[TSSignature<'_>],
    ) -> (Vec<IrProp>, Option<PremierTypeId>, bool) {
        let mut props = Vec::new();
        let mut index_sig = None;
        let mut has_wire_marker = false;
        for sig in sigs {
            match sig {
                TSSignature::TSPropertySignature(p) => {
                    if let Some(name) = prop_sig_key_name(p) {
                        if name == "PREMIER_WIRE" || name == "[PREMIER_WIRE]" {
                            has_wire_marker = true;
                        }
                        let ty = p
                            .type_annotation
                            .as_ref()
                            .map(|ta| self.lower_ts_type(&ta.type_annotation))
                            .unwrap_or_else(|| self.arena.unknown_wire("untyped-prop"));
                        props.push(IrProp {
                            name: name.into(),
                            ty,
                            optional: p.optional,
                            readonly: p.readonly,
                        });
                    }
                }
                TSSignature::TSMethodSignature(m) => {
                    if let Some(name) = key_name(&m.key) {
                        let ty = self
                            .arena
                            .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function));
                        props.push(IrProp {
                            name: name.into(),
                            ty,
                            optional: m.optional,
                            readonly: false,
                        });
                    }
                }
                TSSignature::TSIndexSignature(idx) => {
                    index_sig = Some(self.lower_ts_type(&idx.type_annotation.type_annotation));
                }
                _ => {}
            }
        }
        (props, index_sig, has_wire_marker)
    }

    fn lower_ts_type(&mut self, ty: &TSType<'_>) -> PremierTypeId {
        if self.depth > 32 {
            self.budget.hit_limit = true;
            return self.arena.unknown_wire("recursion-depth");
        }
        self.depth += 1;
        let res = self.lower_ts_type_inner(ty);
        self.depth -= 1;
        res
    }

    fn lower_ts_type_inner(&mut self, ty: &TSType<'_>) -> PremierTypeId {
        match ty {
            TSType::TSNullKeyword(_) => self.arena.intern(PremierTypeIR::Null),
            TSType::TSUndefinedKeyword(_) | TSType::TSVoidKeyword(_) => {
                self.arena.intern(PremierTypeIR::Undefined)
            }
            TSType::TSBooleanKeyword(_) => self.arena.intern(PremierTypeIR::Boolean),
            TSType::TSNumberKeyword(_) => self.arena.intern(PremierTypeIR::Number),
            TSType::TSBigIntKeyword(_) => self.arena.intern(PremierTypeIR::BigInt),
            TSType::TSStringKeyword(_) => self.arena.intern(PremierTypeIR::String),
            TSType::TSSymbolKeyword(_) => self
                .arena
                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Symbol)),
            TSType::TSAnyKeyword(_) => self.arena.unknown_wire("any"),
            TSType::TSUnknownKeyword(_) => self.arena.unknown_wire("unknown"),
            TSType::TSNeverKeyword(_) => self.arena.intern(PremierTypeIR::Undefined),
            TSType::TSObjectKeyword(_) => self.arena.unknown_wire("object"),
            TSType::TSLiteralType(lit) => match &lit.literal {
                oxc_ast::ast::TSLiteral::BooleanLiteral(b) => self
                    .arena
                    .intern(PremierTypeIR::Literal(IrLiteral::Bool(b.value))),
                oxc_ast::ast::TSLiteral::StringLiteral(s) => {
                    self.arena.intern(PremierTypeIR::Literal(IrLiteral::String(
                        s.value.as_str().unwrap_or("").into(),
                    )))
                }
                oxc_ast::ast::TSLiteral::NumericLiteral(n) => {
                    self.arena
                        .intern(PremierTypeIR::Literal(IrLiteral::NumberBits(
                            n.value.to_bits(),
                        )))
                }
                oxc_ast::ast::TSLiteral::BigIntLiteral(b) => {
                    self.arena.intern(PremierTypeIR::Literal(IrLiteral::BigInt(
                        b.raw.as_ref().map_or("0", |r| r.as_str()).into(),
                    )))
                }
                _ => self.arena.unknown_wire("literal"),
            },
            TSType::TSParenthesizedType(p) => self.lower_ts_type(&p.type_annotation),
            TSType::TSArrayType(a) => {
                let elem = self.lower_ts_type(&a.element_type);
                self.arena.intern(PremierTypeIR::Array {
                    elem,
                    readonly: false,
                })
            }
            TSType::TSTupleType(t) => {
                let elems: Vec<PremierTypeId> = t
                    .element_types
                    .iter()
                    .map(|el| match el {
                        oxc_ast::ast::TSTupleElement::TSOptionalType(o) => {
                            let inner = self.lower_ts_type(&o.type_annotation);
                            let u = self.arena.intern(PremierTypeIR::Undefined);
                            self.arena.union(vec![inner, u])
                        }
                        oxc_ast::ast::TSTupleElement::TSRestType(r) => {
                            self.lower_ts_type(&r.type_annotation)
                        }
                        oxc_ast::ast::TSTupleElement::TSNamedTupleMember(nm) => {
                            match &nm.element_type {
                                oxc_ast::ast::TSTupleElement::TSOptionalType(o) => {
                                    let inner = self.lower_ts_type(&o.type_annotation);
                                    let u = self.arena.intern(PremierTypeIR::Undefined);
                                    self.arena.union(vec![inner, u])
                                }
                                other => other
                                    .as_ts_type()
                                    .map(|tt| self.lower_ts_type(tt))
                                    .unwrap_or_else(|| self.arena.unknown_wire("tuple-member")),
                            }
                        }
                        other => other
                            .as_ts_type()
                            .map(|tt| self.lower_ts_type(tt))
                            .unwrap_or_else(|| self.arena.unknown_wire("tuple-elem")),
                    })
                    .collect();
                self.arena
                    .intern(PremierTypeIR::Tuple(elems.into_boxed_slice()))
            }
            TSType::TSTypeLiteral(tl) => {
                let (mut props, index_sig, has_wire_marker) =
                    self.lower_interface_body(&tl.members);
                if has_wire_marker {
                    return self.arena.unknown_wire("PREMIER_WIRE");
                }
                props.sort_by(|a, b| a.name.cmp(&b.name));
                self.arena.intern(PremierTypeIR::Object {
                    props: props.into_boxed_slice(),
                    index_sig,
                    nominal_brand: None,
                })
            }
            TSType::TSUnionType(u) => {
                let members = u.types.iter().map(|t| self.lower_ts_type(t)).collect();
                self.arena.union(members)
            }
            TSType::TSIntersectionType(i) => {
                let members = i.types.iter().map(|t| self.lower_ts_type(t)).collect();
                self.arena.intersection(members)
            }
            TSType::TSFunctionType(_) | TSType::TSConstructorType(_) => self
                .arena
                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function)),
            TSType::TSTypeOperatorType(op) => match op.operator {
                oxc_ast::ast::TSTypeOperatorOperator::Readonly => {
                    let inner = self.lower_ts_type(&op.type_annotation);
                    match self.arena.get(inner).clone() {
                        PremierTypeIR::Array { elem, .. } => {
                            self.arena.intern(PremierTypeIR::Array {
                                elem,
                                readonly: true,
                            })
                        }
                        _ => inner,
                    }
                }
                oxc_ast::ast::TSTypeOperatorOperator::Unique => self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Symbol)),
                oxc_ast::ast::TSTypeOperatorOperator::Keyof => self.arena.unknown_wire("keyof"),
            },
            TSType::TSIndexedAccessType(ia) => {
                self.lower_indexed_access(&ia.object_type, &ia.index_type)
            }
            TSType::TSTypeQuery(tq) => self.lower_type_query(&tq.expr_name),
            TSType::TSConditionalType(_) | TSType::TSMappedType(_) => {
                self.arena.unknown_wire("conditional-or-mapped")
            }
            TSType::TSTypeReference(tr) => self.lower_type_reference(tr),
            _ => self.arena.unknown_wire("unsupported-type"),
        }
    }

    fn lower_indexed_access(&mut self, obj_ty: &TSType<'_>, idx_ty: &TSType<'_>) -> PremierTypeId {
        let obj = self.lower_ts_type(obj_ty);
        if matches!(idx_ty, TSType::TSNumberKeyword(_)) {
            return match self.arena.get(obj).clone() {
                PremierTypeIR::Array { elem, .. } => elem,
                PremierTypeIR::Tuple(elems) => self.arena.union(elems.into_vec()),
                _ => self.arena.unknown_wire("indexed-access"),
            };
        }
        let keys = extract_string_literal_keys(idx_ty);
        if keys.is_empty() {
            return self.arena.unknown_wire("indexed-access");
        }
        self.project_object_keys(obj, &keys)
    }

    fn project_object_keys(&mut self, obj: PremierTypeId, keys: &HashSet<String>) -> PremierTypeId {
        match self.arena.get(obj).clone() {
            PremierTypeIR::RecursiveRef(inner) => self.project_object_keys(inner, keys),
            PremierTypeIR::Object {
                props, index_sig, ..
            } => {
                let mut results = Vec::new();
                for k in keys {
                    if let Some(p) = props.iter().find(|p| p.name.as_ref() == k.as_str()) {
                        let ty = if p.optional {
                            let u = self.arena.intern(PremierTypeIR::Undefined);
                            self.arena.union(vec![p.ty, u])
                        } else {
                            p.ty
                        };
                        results.push(ty);
                    } else if let Some(idx) = index_sig {
                        results.push(idx);
                    }
                }
                if results.is_empty() {
                    self.arena.unknown_wire("indexed-access")
                } else {
                    self.arena.union(results)
                }
            }
            PremierTypeIR::Union(members) => {
                let mapped: Vec<PremierTypeId> = members
                    .iter()
                    .map(|&m| self.project_object_keys(m, keys))
                    .collect();
                self.arena.union(mapped)
            }
            _ => self.arena.unknown_wire("indexed-access"),
        }
    }

    fn lower_type_query(
        &mut self,
        expr_name: &oxc_ast::ast::TSTypeQueryExprName<'_>,
    ) -> PremierTypeId {
        match expr_name {
            oxc_ast::ast::TSTypeQueryExprName::IdentifierReference(id) => {
                if let Some(decl) = self.val_decls.get(id.name.as_str()) {
                    return decl.ty;
                }
                self.arena.unknown_wire("typeof")
            }
            oxc_ast::ast::TSTypeQueryExprName::QualifiedName(qn) => {
                if let TSTypeName::IdentifierReference(left) = &qn.left
                    && let Some(ns_map) = self.ns_val_maps.get(left.name.as_str())
                    && let Some(decl) = ns_map.get(qn.right.name.as_str())
                {
                    return decl.ty;
                }
                self.arena.unknown_wire("typeof")
            }
            _ => self.arena.unknown_wire("typeof"),
        }
    }

    fn lower_premier_brand(
        &mut self,
        brand_name: &str,
        args: &[&TSType<'_>],
    ) -> Option<PremierTypeId> {
        match brand_name {
            "DurablePromise" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::Undefined));
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::DurablePromise(inner),
                )))
            }
            "Secret" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::String));
                Some(
                    self.arena
                        .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Secret(inner))),
                )
            }
            "SecretRef" => {
                let key = args
                    .first()
                    .and_then(|t| match t {
                        TSType::TSLiteralType(l) => match &l.literal {
                            oxc_ast::ast::TSLiteral::StringLiteral(s) => s.value.as_str(),
                            _ => None,
                        },
                        _ => None,
                    })
                    .unwrap_or("SECRET");
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::SecretRef(key.into()),
                )))
            }
            "Redacted" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::String));
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::Redacted(inner),
                )))
            }
            "InternalDurableRef" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::String));
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::InternalDurableRef(inner),
                )))
            }
            "SealedRef" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::String));
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::SealedRef(inner),
                )))
            }
            "DurableDisposable" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::Undefined));
                Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::DurableDisposable(inner),
                )))
            }
            "DurableFnRef" => Some(self.arena.intern(PremierTypeIR::StorableBuiltin(
                StorableBuiltinKind::DurableFnRef("fn".into()),
            ))),
            "RpcTarget" => Some(
                self.arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::RpcTarget)),
            ),
            "RpcStub" | "RpcPromise" => Some(
                self.arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::RpcStub)),
            ),
            _ => None,
        }
    }

    fn lower_type_reference(&mut self, tr: &oxc_ast::ast::TSTypeReference<'_>) -> PremierTypeId {
        let args: Vec<&TSType<'_>> = tr
            .type_arguments
            .as_ref()
            .map(|ta| ta.params.iter().collect())
            .unwrap_or_default();

        // Support namespace-qualified references `L.MyType` AND `P.Secret<T>` when `P` is a `@premierdev/*` namespace!
        if let TSTypeName::QualifiedName(qn) = &tr.type_name {
            if let TSTypeName::IdentifierReference(left) = &qn.left {
                let ns = left.name.as_str();
                let right = qn.right.name.as_str();
                if self.brand_namespaces.contains(ns)
                    && let Some(tid) = self.lower_premier_brand(right, &args)
                {
                    return tid;
                }
                if let Some(ns_map) = self.ns_type_maps.get(ns)
                    && let Some(&tid) = ns_map.get(right)
                {
                    return tid;
                }
            }
            return self.arena.unknown_wire("qualified-type");
        }

        let TSTypeName::IdentifierReference(id) = &tr.type_name else {
            return self.arena.unknown_wire("non-ident-type");
        };
        let name = id.name.as_str();

        // 1. Check bound generic type parameter first (innermost lexical scope)
        if let Some(&bound) = self.type_param_bindings.get(name) {
            return bound;
        }

        // 2. Explicit Premier brand import alias (e.g. `import type { Secret as S } from "@premierdev/core"`)
        if let Some(canonical_brand) = self.brand_aliases.get(name).cloned()
            && let Some(tid) = self.lower_premier_brand(&canonical_brand, &args)
        {
            return tid;
        }

        // 3. User-defined generic instantiation (checked BEFORE ambient DOM/Web/Premier globals so
        // user `interface Node<T>`, `type Document<T>`, or `type Secret<T> = { v: T }` shadow globals!).
        // Uses `inst_cache` with placeholder cycle-tying + per-root `budget` + anti-poison eviction!
        if let Some(tmpl) = self.generic_templates.get(name).cloned()
            && (!args.is_empty() || tmpl.params.iter().any(|(_, d)| d.is_some()))
        {
            // Determine defining file's lexical scope (falls back to current scope while loading)
            let (
                def_type_decls,
                def_ns_type_maps,
                def_generic_templates,
                def_val_decls,
                def_ns_val_maps,
                def_brand_aliases,
                def_brand_namespaces,
            ) = if let Some(scope) = self.all_scopes.get(&tmpl.defining_file) {
                (
                    &scope.type_decls,
                    &scope.ns_type_maps,
                    &scope.generic_templates,
                    &scope.val_decls,
                    &scope.ns_val_maps,
                    &scope.brand_aliases,
                    &scope.brand_namespaces,
                )
            } else {
                (
                    self.type_decls,
                    self.ns_type_maps,
                    self.generic_templates,
                    self.val_decls,
                    self.ns_val_maps,
                    self.brand_aliases,
                    self.brand_namespaces,
                )
            };

            // Lower explicit args in caller scope, and defaults in defining-file scope.
            let mut lowered_args: Vec<PremierTypeId> = Vec::with_capacity(tmpl.params.len());
            let mut bindings: HashMap<String, PremierTypeId> = HashMap::new();
            for (idx, (param_name, default_text)) in tmpl.params.iter().enumerate() {
                let val = if let Some(arg_ty) = args.get(idx) {
                    self.lower_ts_type(arg_ty)
                } else if let Some(def_txt) = default_text {
                    let def_snippet = format!("type __Def = {def_txt};");
                    let alloc_d = Allocator::default();
                    let parsed_d = Parser::new(&alloc_d, &def_snippet, SourceType::ts()).parse();
                    if let Some(Statement::TSTypeAliasDeclaration(a)) =
                        parsed_d.program.body.first()
                    {
                        let mut def_ctx = LowerCtx {
                            arena: self.arena,
                            type_decls: def_type_decls,
                            ns_type_maps: def_ns_type_maps,
                            generic_templates: def_generic_templates,
                            val_decls: def_val_decls,
                            ns_val_maps: def_ns_val_maps,
                            brand_aliases: def_brand_aliases,
                            brand_namespaces: def_brand_namespaces,
                            all_scopes: self.all_scopes,
                            inst_cache: self.inst_cache,
                            budget: self.budget,
                            type_param_bindings: bindings.clone(),
                            depth: self.depth + 1,
                        };
                        def_ctx.lower_ts_type(&a.type_annotation)
                    } else {
                        self.arena.unknown_wire("generic-default")
                    }
                } else {
                    self.arena.unknown_wire("missing-type-arg")
                };
                bindings.insert(param_name.clone(), val);
                lowered_args.push(val);
            }

            let cache_key = (tmpl.defining_file.clone(), name.to_owned(), lowered_args);
            if let Some(&cached) = self.inst_cache.get(&cache_key) {
                return cached;
            }

            // Guard against exponential non-regular polymorphic recursion (e.g. 7-branch `N<[T]>`/`N<T[]>`)!
            let tmpl_key = (tmpl.defining_file.clone(), name.to_owned());
            let active_cnt = *self.budget.active_generics.get(&tmpl_key).unwrap_or(&0);
            if self.budget.remaining_insts == 0 || active_cnt >= 4 {
                self.budget.hit_limit = true;
                return self.arena.unknown_wire("generic-recursion-limit");
            }
            self.budget.remaining_insts -= 1;
            *self
                .budget
                .active_generics
                .entry(tmpl_key.clone())
                .or_insert(0) += 1;

            // Track whether THIS instantiation (or anything beneath it) hits a depth/budget limit so we
            // NEVER leave a truncated/cut-down result in the shared `inst_cache`!
            let outer_hit_limit = self.budget.hit_limit;
            self.budget.hit_limit = false;

            // Allocate placeholder & insert BEFORE recursing to tie regular recursive generic cycles!
            let ph = self.arena.alloc_placeholder();
            self.inst_cache.insert(cache_key.clone(), ph);

            let snippet = format!("type __Inst = {};", tmpl.body_text);
            let alloc = Allocator::default();
            let parsed = Parser::new(&alloc, &snippet, SourceType::ts()).parse();
            let mut body_id =
                if let Some(Statement::TSTypeAliasDeclaration(a)) = parsed.program.body.first() {
                    let mut sub = LowerCtx {
                        arena: self.arena,
                        type_decls: def_type_decls,
                        ns_type_maps: def_ns_type_maps,
                        generic_templates: def_generic_templates,
                        val_decls: def_val_decls,
                        ns_val_maps: def_ns_val_maps,
                        brand_aliases: def_brand_aliases,
                        brand_namespaces: def_brand_namespaces,
                        all_scopes: self.all_scopes,
                        inst_cache: self.inst_cache,
                        budget: self.budget,
                        type_param_bindings: bindings.clone(),
                        depth: self.depth + 1,
                    };
                    sub.lower_ts_type(&a.type_annotation)
                } else {
                    self.arena.unknown_wire(name)
                };

            // Merge `extends` heritage clauses for generic interfaces (`interface Sub<T> extends Base<T>`)
            if !tmpl.extends_texts.is_empty() {
                for ext_txt in &tmpl.extends_texts {
                    let ext_snippet = format!("type __Ext = {ext_txt};");
                    let alloc_e = Allocator::default();
                    let parsed_e = Parser::new(&alloc_e, &ext_snippet, SourceType::ts()).parse();
                    if let Some(Statement::TSTypeAliasDeclaration(a)) =
                        parsed_e.program.body.first()
                    {
                        let mut sub = LowerCtx {
                            arena: self.arena,
                            type_decls: def_type_decls,
                            ns_type_maps: def_ns_type_maps,
                            generic_templates: def_generic_templates,
                            val_decls: def_val_decls,
                            ns_val_maps: def_ns_val_maps,
                            brand_aliases: def_brand_aliases,
                            brand_namespaces: def_brand_namespaces,
                            all_scopes: self.all_scopes,
                            inst_cache: self.inst_cache,
                            budget: self.budget,
                            type_param_bindings: bindings.clone(),
                            depth: self.depth + 1,
                        };
                        let base_id = sub.lower_ts_type(&a.type_annotation);
                        let base_node = self.arena.get(base_id).clone();
                        match base_node {
                            PremierTypeIR::WireOpaque(w) => {
                                body_id = self.arena.intern(PremierTypeIR::WireOpaque(w));
                                break;
                            }
                            PremierTypeIR::Object {
                                props: bprops,
                                index_sig: bidx,
                                ..
                            } => {
                                if let PremierTypeIR::Object {
                                    props,
                                    index_sig,
                                    nominal_brand,
                                } = self.arena.get(body_id).clone()
                                {
                                    let mut merged = props.into_vec();
                                    for bp in bprops.iter() {
                                        if !merged.iter().any(|p| p.name == bp.name) {
                                            merged.push(bp.clone());
                                        }
                                    }
                                    merged.sort_by(|a, b| a.name.cmp(&b.name));
                                    body_id = self.arena.intern(PremierTypeIR::Object {
                                        props: merged.into_boxed_slice(),
                                        index_sig: index_sig.or(bidx),
                                        nominal_brand,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }

            if let Some(cnt) = self.budget.active_generics.get_mut(&tmpl_key) {
                *cnt = cnt.saturating_sub(1);
            }
            let sub_hit_limit = self.budget.hit_limit;
            self.budget.hit_limit = outer_hit_limit || sub_hit_limit;
            if sub_hit_limit {
                // Evict truncated result from shared cache so normal shallow callers are never poisoned!
                self.inst_cache.remove(&cache_key);
            }

            let final_node = if body_id == ph {
                PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire("cyclic-generic".into()))
            } else {
                self.arena.get(body_id).clone()
            };
            self.arena.patch(ph, final_node);
            return ph;
        }

        // 4. Direct lookup in local & imported user type declarations BEFORE ambient Web/DOM/Premier globals
        // so user `interface Document`, `type Node`, `type Request`, `type Secret`, etc. never false-positive!
        if let Some(&tid) = self.type_decls.get(name) {
            return tid;
        }

        // 5. Ambient Premier branded Storable & capability types (when not shadowed by a user declaration)
        if let Some(tid) = self.lower_premier_brand(name, &args) {
            return tid;
        }

        // Builtin JS/TS Storable, Utility, and Non-Storable ambient types (ADR-0004 §2.2)
        match name {
            "Date" => {
                return self
                    .arena
                    .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Date));
            }
            "RegExp" => {
                return self
                    .arena
                    .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::RegExp));
            }
            "URL" => {
                return self
                    .arena
                    .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Url));
            }
            "Uint8Array" => {
                return self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::Uint8Array,
                ));
            }
            "ArrayBuffer" => {
                return self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::ArrayBuffer,
                ));
            }
            "Int8Array" | "Uint8ClampedArray" | "Int16Array" | "Uint16Array" | "Int32Array"
            | "Uint32Array" | "Float32Array" | "Float64Array" | "BigInt64Array"
            | "BigUint64Array" => {
                return self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::TypedArray(name.into()),
                ));
            }
            "Error" | "TypeError" | "RangeError" | "SyntaxError" | "ReferenceError"
            | "URIError" => {
                return self
                    .arena
                    .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Error));
            }
            "Map" | "ReadonlyMap" => {
                let key = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("map-key"));
                let value = args
                    .get(1)
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("map-val"));
                return self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::Map { key, value },
                ));
            }
            "Set" | "ReadonlySet" => {
                let elem = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("set-elem"));
                return self.arena.intern(PremierTypeIR::StorableBuiltin(
                    StorableBuiltinKind::Set(elem),
                ));
            }
            "Array" => {
                let elem = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("array-elem"));
                return self.arena.intern(PremierTypeIR::Array {
                    elem,
                    readonly: false,
                });
            }
            "ReadonlyArray" => {
                let elem = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("array-elem"));
                return self.arena.intern(PremierTypeIR::Array {
                    elem,
                    readonly: true,
                });
            }
            "Record" => {
                let v = args
                    .get(1)
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("record-val"));
                return self.arena.intern(PremierTypeIR::Object {
                    props: Box::new([]),
                    index_sig: Some(v),
                    nominal_brand: None,
                });
            }
            // Non-Storable Wire / Host / Ephemeral ambient types (ADR-0004 §2.2)
            "Promise" | "PromiseLike" => {
                let inner = args
                    .first()
                    .map(|t| self.lower_ts_type(t))
                    .unwrap_or_else(|| self.arena.unknown_wire("promise-inner"));
                return self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(inner)));
            }
            "ReadableStream" | "WritableStream" | "TransformStream" => {
                return self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Stream(
                        name.into(),
                    )));
            }
            "Request" | "Response" | "Headers" | "WebSocket" | "AbortController"
            | "AbortSignal" | "EventTarget" | "Node" | "Element" | "HTMLElement" | "Window"
            | "Document" | "MessagePort" | "WeakMap" | "WeakSet" | "File" | "Blob" => {
                return self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::WebHandle(
                        name.into(),
                    )));
            }
            "Iterator"
            | "AsyncIterator"
            | "Iterable"
            | "IterableIterator"
            | "AsyncIterable"
            | "AsyncIterableIterator"
            | "Generator"
            | "AsyncGenerator" => {
                return self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Iterator(
                        name.into(),
                    )));
            }
            "Function" => {
                return self
                    .arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function));
            }
            // Standard TypeScript utility types (preserve Storable/Wire precision!)
            "Readonly" | "Required" | "Partial" => {
                if let Some(first) = args.first() {
                    let inner = self.lower_ts_type(first);
                    if name == "Partial"
                        && let PremierTypeIR::Object {
                            props,
                            index_sig,
                            nominal_brand,
                        } = self.arena.get(inner).clone()
                    {
                        let new_props: Vec<IrProp> = props
                            .iter()
                            .map(|p| IrProp {
                                optional: true,
                                ..p.clone()
                            })
                            .collect();
                        return self.arena.intern(PremierTypeIR::Object {
                            props: new_props.into_boxed_slice(),
                            index_sig,
                            nominal_brand,
                        });
                    }
                    return inner;
                }
            }
            "NonNullable" => {
                if let Some(first) = args.first() {
                    let inner = self.lower_ts_type(first);
                    if let PremierTypeIR::Union(members) = self.arena.get(inner).clone() {
                        let kept: Vec<PremierTypeId> = members
                            .iter()
                            .copied()
                            .filter(|&m| {
                                !matches!(
                                    self.arena.get(m),
                                    PremierTypeIR::Null | PremierTypeIR::Undefined
                                )
                            })
                            .collect();
                        return self.arena.union(kept);
                    }
                    return inner;
                }
            }
            "Awaited" => {
                if let Some(first) = args.first() {
                    let inner = self.lower_ts_type(first);
                    return match self.arena.get(inner).clone() {
                        PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(v))
                        | PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(v)) => {
                            v
                        }
                        _ => inner,
                    };
                }
            }
            "Pick" | "Omit" => {
                if let (Some(base_t), Some(keys_t)) = (args.first(), args.get(1)) {
                    let base = self.lower_ts_type(base_t);
                    let keys = extract_string_literal_keys(keys_t);
                    if !keys.is_empty()
                        && let PremierTypeIR::Object {
                            props,
                            index_sig,
                            nominal_brand,
                        } = self.arena.get(base).clone()
                    {
                        let filtered: Vec<IrProp> = props
                            .iter()
                            .filter(|p| {
                                let has = keys.contains(p.name.as_ref());
                                if name == "Pick" { has } else { !has }
                            })
                            .cloned()
                            .collect();
                        return self.arena.intern(PremierTypeIR::Object {
                            props: filtered.into_boxed_slice(),
                            index_sig,
                            nominal_brand,
                        });
                    }
                }
                return self.arena.unknown_wire(name);
            }
            _ => {}
        }

        self.arena.unknown_wire(name)
    }
}

fn extract_string_literal_keys(ty: &TSType<'_>) -> HashSet<String> {
    let mut out = HashSet::new();
    match ty {
        TSType::TSLiteralType(l) => {
            if let oxc_ast::ast::TSLiteral::StringLiteral(s) = &l.literal
                && let Some(v) = s.value.as_str()
            {
                out.insert(v.to_owned());
            }
        }
        TSType::TSUnionType(u) => {
            for t in &u.types {
                out.extend(extract_string_literal_keys(t));
            }
        }
        TSType::TSParenthesizedType(p) => return extract_string_literal_keys(&p.type_annotation),
        _ => {}
    }
    out
}

fn key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.as_str().to_owned()),
        PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => {
            s.value.as_str().map(str::to_owned)
        }
        PropertyKey::StaticNumericLiteral(n) | PropertyKey::NumericLiteral(n) => {
            Some(n.value.to_string())
        }
        PropertyKey::Identifier(id) => Some(id.name.as_str().to_owned()),
        _ => None,
    }
}

fn prop_sig_key_name(p: &TSPropertySignature<'_>) -> Option<String> {
    if p.key.is_computed() {
        if let PropertyKey::Identifier(id) = &p.key
            && id.name == "PREMIER_WIRE"
        {
            return Some("[PREMIER_WIRE]".to_owned());
        }
        if let PropertyKey::StaticMemberExpression(m) = &p.key
            && m.property.name == "PREMIER_WIRE"
        {
            return Some("[PREMIER_WIRE]".to_owned());
        }
    }
    key_name(&p.key)
}

/// Walks AST statements & expressions in a module, maintaining a lexical scope stack of
/// `(binding_name -> PremierTypeId)` and recording resolved types & declarations per `Span`.
struct BodySpanIndexer<'a> {
    arena: &'a mut TypeIrArena,
    type_decls: &'a HashMap<String, PremierTypeId>,
    ns_type_maps: &'a HashMap<String, HashMap<String, PremierTypeId>>,
    generic_templates: &'a HashMap<String, GenericTemplate>,
    brand_aliases: &'a HashMap<String, String>,
    brand_namespaces: &'a HashSet<String>,
    all_scopes: &'a HashMap<PathBuf, ModuleScope>,
    inst_cache: &'a mut GenericInstCache,
    module_decls: &'a HashMap<String, SymbolDecl>,
    ns_val_maps: &'a HashMap<String, HashMap<String, SymbolDecl>>,
    scopes: Vec<HashMap<String, PremierTypeId>>,
    ctx_names: Vec<Option<String>>,
    span_types: &'a mut HashMap<(u32, u32), PremierTypeId>,
    span_decls: &'a mut HashMap<(u32, u32), SymbolDecl>,
    has_parse_errors: bool,
}

impl<'a> BodySpanIndexer<'a> {
    fn push_scope(&mut self) {
        self.scopes.push(HashMap::new());
        let cur_ctx = self.ctx_names.last().cloned().flatten();
        self.ctx_names.push(cur_ctx);
    }
    fn pop_scope(&mut self) {
        self.scopes.pop();
        self.ctx_names.pop();
    }
    fn bind(&mut self, name: String, ty: PremierTypeId) {
        if let Some(Some(active)) = self.ctx_names.last()
            && active == &name
            && let Some(slot) = self.ctx_names.last_mut()
        {
            *slot = None;
        }
        if let Some(top) = self.scopes.last_mut() {
            top.insert(name, ty);
        }
    }
    fn is_active_ctx(&self, expr: &Expression<'_>) -> bool {
        matches!(
            (expr.get_inner_expression(), self.ctx_names.last().and_then(|o| o.as_deref())),
            (Expression::Identifier(id), Some(active)) if id.name.as_str() == active
        )
    }
    fn lookup(&self, name: &str) -> Option<PremierTypeId> {
        for s in self.scopes.iter().rev() {
            if let Some(&ty) = s.get(name) {
                return Some(ty);
            }
        }
        self.module_decls.get(name).map(|d| d.ty)
    }

    fn lower_ts(&mut self, ty: &TSType<'_>) -> PremierTypeId {
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena: self.arena,
            type_decls: self.type_decls,
            ns_type_maps: self.ns_type_maps,
            generic_templates: self.generic_templates,
            val_decls: self.module_decls,
            ns_val_maps: self.ns_val_maps,
            brand_aliases: self.brand_aliases,
            brand_namespaces: self.brand_namespaces,
            all_scopes: self.all_scopes,
            inst_cache: self.inst_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        ctx.lower_ts_type(ty)
    }

    fn bind_pattern(&mut self, pat: &BindingPattern<'_>, ty: PremierTypeId) {
        self.span_types
            .insert((pat.span().start, pat.span().end), ty);
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                self.span_types.insert((id.span.start, id.span.end), ty);
                self.bind(id.name.as_str().to_owned(), ty);
            }
            BindingPattern::AssignmentPattern(ap) => {
                let val_ty = self.infer_expr(&ap.right);
                let final_ty = if matches!(
                    self.arena.get(ty),
                    PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(_))
                ) {
                    val_ty
                } else {
                    ty
                };
                self.bind_pattern(&ap.left, final_ty);
            }
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    let key = key_name(&prop.key);
                    let prop_ty = key
                        .as_deref()
                        .and_then(|k| self.property_type(ty, k))
                        .unwrap_or_else(|| self.arena.unknown_wire("destructured-prop"));
                    self.bind_pattern(&prop.value, prop_ty);
                }
                if let Some(rest) = &obj.rest {
                    self.bind_pattern(&rest.argument, ty);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for (i, el) in arr.elements.iter().enumerate() {
                    let Some(p) = el.as_binding_pattern() else {
                        continue;
                    };
                    let elem_ty = self
                        .index_type(ty, i)
                        .unwrap_or_else(|| self.arena.unknown_wire("destructured-elem"));
                    self.bind_pattern(p, elem_ty);
                }
                if let Some(rest) = &arr.rest {
                    self.bind_pattern(&rest.argument, ty);
                }
            }
        }
    }

    fn property_type(&mut self, obj_ty: PremierTypeId, prop: &str) -> Option<PremierTypeId> {
        match self.arena.get(obj_ty).clone() {
            PremierTypeIR::Object {
                props, index_sig, ..
            } => {
                if let Some(p) = props.iter().find(|p| p.name.as_ref() == prop) {
                    return Some(p.ty);
                }
                index_sig
            }
            PremierTypeIR::Union(members) => {
                let mut found = Vec::new();
                for m in members.iter() {
                    if let Some(pt) = self.property_type(*m, prop) {
                        found.push(pt);
                    }
                }
                if found.is_empty() {
                    None
                } else {
                    Some(self.arena.union(found))
                }
            }
            PremierTypeIR::Intersection(members) => {
                for m in members.iter() {
                    if let Some(pt) = self.property_type(*m, prop) {
                        return Some(pt);
                    }
                }
                None
            }
            PremierTypeIR::RecursiveRef(t) => self.property_type(t, prop),
            PremierTypeIR::Array { .. } if prop == "length" => {
                Some(self.arena.intern(PremierTypeIR::Number))
            }
            PremierTypeIR::String if prop == "length" => {
                Some(self.arena.intern(PremierTypeIR::Number))
            }
            _ => None,
        }
    }

    fn index_type(&mut self, arr_ty: PremierTypeId, idx: usize) -> Option<PremierTypeId> {
        match self.arena.get(arr_ty).clone() {
            PremierTypeIR::Array { elem, .. } => Some(elem),
            PremierTypeIR::Tuple(elems) => elems.get(idx).copied(),
            PremierTypeIR::RecursiveRef(t) => self.index_type(t, idx),
            _ => None,
        }
    }

    fn index_params(&mut self, params: &FormalParameters<'_>) {
        for p in &params.items {
            let ty = if let Some(ann) = &p.type_annotation {
                self.lower_ts(&ann.type_annotation)
            } else if let Some(init) = &p.initializer {
                self.infer_expr(init)
            } else {
                self.arena.unknown_wire("untyped-param")
            };
            self.bind_pattern(&p.pattern, ty);
        }
        if let Some(rest) = &params.rest {
            let ty = if let Some(ann) = &rest.type_annotation {
                self.lower_ts(&ann.type_annotation)
            } else {
                let elem = self.arena.unknown_wire("rest-elem");
                self.arena.intern(PremierTypeIR::Array {
                    elem,
                    readonly: false,
                })
            };
            self.bind_pattern(&rest.rest.argument, ty);
        }
    }

    fn index_body(&mut self, body: &FunctionBody<'_>) {
        for s in &body.statements {
            self.index_stmt(s);
        }
    }

    fn index_stmt(&mut self, stmt: &Statement<'_>) {
        match stmt {
            Statement::VariableDeclaration(vd) => {
                for d in &vd.declarations {
                    let init_ty = d.init.as_ref().map(|e| self.infer_expr(e));
                    let ty = if let Some(ann) = &d.type_annotation {
                        self.lower_ts(&ann.type_annotation)
                    } else if let Some(it) = init_ty {
                        it
                    } else {
                        self.arena.intern(PremierTypeIR::Undefined)
                    };
                    self.bind_pattern(&d.id, ty);
                }
            }
            Statement::ExpressionStatement(es) => {
                self.infer_expr(&es.expression);
            }
            Statement::ReturnStatement(rs) => {
                if let Some(arg) = &rs.argument {
                    self.infer_expr(arg);
                }
            }
            Statement::ThrowStatement(ts) => {
                self.infer_expr(&ts.argument);
            }
            Statement::BlockStatement(bs) => {
                self.push_scope();
                for s in &bs.body {
                    self.index_stmt(s);
                }
                self.pop_scope();
            }
            Statement::IfStatement(ifs) => {
                self.infer_expr(&ifs.test);
                self.index_stmt(&ifs.consequent);
                if let Some(alt) = &ifs.alternate {
                    self.index_stmt(alt);
                }
            }
            Statement::WhileStatement(ws) => {
                self.infer_expr(&ws.test);
                self.index_stmt(&ws.body);
            }
            Statement::DoWhileStatement(dw) => {
                self.index_stmt(&dw.body);
                self.infer_expr(&dw.test);
            }
            Statement::ForStatement(fs) => {
                self.push_scope();
                if let Some(init) = &fs.init {
                    match init {
                        oxc_ast::ast::ForStatementInit::VariableDeclaration(vd) => {
                            for d in &vd.declarations {
                                let ty = d
                                    .type_annotation
                                    .as_ref()
                                    .map(|a| self.lower_ts(&a.type_annotation))
                                    .or_else(|| d.init.as_ref().map(|e| self.infer_expr(e)))
                                    .unwrap_or_else(|| self.arena.intern(PremierTypeIR::Number));
                                self.bind_pattern(&d.id, ty);
                            }
                        }
                        other => {
                            if let Some(e) = other.as_expression() {
                                self.infer_expr(e);
                            }
                        }
                    }
                }
                if let Some(t) = &fs.test {
                    self.infer_expr(t);
                }
                if let Some(u) = &fs.update {
                    self.infer_expr(u);
                }
                self.index_stmt(&fs.body);
                self.pop_scope();
            }
            Statement::ForOfStatement(fo) => {
                let iter_ty = self.infer_expr(&fo.right);
                self.push_scope();
                let elem_ty = match self.arena.get(iter_ty).clone() {
                    PremierTypeIR::Array { elem, .. } => elem,
                    PremierTypeIR::Tuple(elems) => self.arena.union(elems.into_vec()),
                    PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Set(e)) => e,
                    PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Map { key, value }) => self
                        .arena
                        .intern(PremierTypeIR::Tuple(Box::new([key, value]))),
                    PremierTypeIR::String => self.arena.intern(PremierTypeIR::String),
                    _ => self.arena.unknown_wire("for-of-elem"),
                };
                if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) = &fo.left {
                    for d in &vd.declarations {
                        let ty = d
                            .type_annotation
                            .as_ref()
                            .map(|a| self.lower_ts(&a.type_annotation))
                            .unwrap_or(elem_ty);
                        self.bind_pattern(&d.id, ty);
                    }
                }
                self.index_stmt(&fo.body);
                self.pop_scope();
            }
            Statement::ForInStatement(fi) => {
                self.infer_expr(&fi.right);
                self.push_scope();
                if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) = &fi.left {
                    let s = self.arena.intern(PremierTypeIR::String);
                    for d in &vd.declarations {
                        self.bind_pattern(&d.id, s);
                    }
                }
                self.index_stmt(&fi.body);
                self.pop_scope();
            }
            Statement::TryStatement(ts) => {
                self.push_scope();
                for s in &ts.block.body {
                    self.index_stmt(s);
                }
                self.pop_scope();
                if let Some(h) = &ts.handler {
                    self.push_scope();
                    if let Some(p) = &h.param {
                        let ty = p
                            .type_annotation
                            .as_ref()
                            .map(|a| self.lower_ts(&a.type_annotation))
                            .unwrap_or_else(|| self.arena.unknown_wire("catch-error"));
                        self.bind_pattern(&p.pattern, ty);
                    }
                    for s in &h.body.body {
                        self.index_stmt(s);
                    }
                    self.pop_scope();
                }
                if let Some(fin) = &ts.finalizer {
                    self.push_scope();
                    for s in &fin.body {
                        self.index_stmt(s);
                    }
                    self.pop_scope();
                }
            }
            Statement::SwitchStatement(sw) => {
                self.infer_expr(&sw.discriminant);
                for c in &sw.cases {
                    if let Some(t) = &c.test {
                        self.infer_expr(t);
                    }
                    for s in &c.consequent {
                        self.index_stmt(s);
                    }
                }
            }
            Statement::LabeledStatement(ls) => self.index_stmt(&ls.body),
            Statement::FunctionDeclaration(f) => {
                self.push_scope();
                self.index_params(&f.params);
                if let Some(b) = &f.body {
                    self.index_body(b);
                }
                self.pop_scope();
            }
            Statement::ClassDeclaration(cls) => {
                for el in &cls.body.body {
                    if let ClassElement::MethodDefinition(m) = el {
                        self.push_scope();
                        self.index_params(&m.value.params);
                        if let Some(b) = &m.value.body {
                            self.index_body(b);
                        }
                        self.pop_scope();
                    }
                }
            }
            Statement::ExportDeclaration(ed) => match &ed.declaration {
                Declaration::ClassDeclaration(cls) => {
                    for el in &cls.body.body {
                        if let ClassElement::MethodDefinition(m) = el {
                            self.push_scope();
                            self.index_params(&m.value.params);
                            if let Some(b) = &m.value.body {
                                self.index_body(b);
                            }
                            self.pop_scope();
                        }
                    }
                }
                Declaration::VariableDeclaration(vd) => {
                    for d in &vd.declarations {
                        let init_ty = d.init.as_ref().map(|e| self.infer_expr(e));
                        let ty = d
                            .type_annotation
                            .as_ref()
                            .map(|a| self.lower_ts(&a.type_annotation))
                            .or(init_ty)
                            .unwrap_or_else(|| self.arena.intern(PremierTypeIR::Undefined));
                        self.bind_pattern(&d.id, ty);
                    }
                }
                Declaration::FunctionDeclaration(f) => {
                    self.push_scope();
                    self.index_params(&f.params);
                    if let Some(b) = &f.body {
                        self.index_body(b);
                    }
                    self.pop_scope();
                }
                _ => {}
            },
            Statement::ExportDefaultDeclaration(ed) => {
                if let Some(expr) = ed.declaration.as_expression() {
                    self.infer_expr(expr);
                }
            }
            _ => {}
        }
    }

    fn infer_expr(&mut self, expr: &Expression<'_>) -> PremierTypeId {
        let span = expr.span();
        let ty = match expr {
            Expression::NullLiteral(_) => self.arena.intern(PremierTypeIR::Null),
            Expression::BooleanLiteral(b) => self
                .arena
                .intern(PremierTypeIR::Literal(IrLiteral::Bool(b.value))),
            Expression::NumericLiteral(n) => {
                self.arena
                    .intern(PremierTypeIR::Literal(IrLiteral::NumberBits(
                        n.value.to_bits(),
                    )))
            }
            Expression::BigIntLiteral(b) => self.arena.intern(PremierTypeIR::Literal(
                IrLiteral::BigInt(b.raw.as_ref().map_or("0", |r| r.as_str()).into()),
            )),
            Expression::StringLiteral(s) => self.arena.intern(PremierTypeIR::Literal(
                IrLiteral::String(s.value.as_str().unwrap_or("").into()),
            )),
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.infer_expr(e);
                }
                self.arena.intern(PremierTypeIR::String)
            }
            Expression::RegExpLiteral(_) => self
                .arena
                .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::RegExp)),
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                if let Some(sd) = self.module_decls.get(name) {
                    self.span_decls
                        .insert((id.span.start, id.span.end), sd.clone());
                }
                if name == "undefined" {
                    self.arena.intern(PremierTypeIR::Undefined)
                } else if let Some(t) = self.lookup(name) {
                    t
                } else {
                    self.arena.unknown_wire(name)
                }
            }
            Expression::ParenthesizedExpression(p) => self.infer_expr(&p.expression),
            Expression::TSAsExpression(a) => {
                self.infer_expr(&a.expression);
                self.lower_ts(&a.type_annotation)
            }
            Expression::TSSatisfiesExpression(s) => {
                self.infer_expr(&s.expression);
                self.lower_ts(&s.type_annotation)
            }
            Expression::TSNonNullExpression(n) => {
                let inner = self.infer_expr(&n.expression);
                if let PremierTypeIR::Union(members) = self.arena.get(inner).clone() {
                    let kept: Vec<PremierTypeId> = members
                        .iter()
                        .copied()
                        .filter(|&m| {
                            !matches!(
                                self.arena.get(m),
                                PremierTypeIR::Null | PremierTypeIR::Undefined
                            )
                        })
                        .collect();
                    self.arena.union(kept)
                } else {
                    inner
                }
            }
            Expression::TSTypeAssertion(a) => {
                self.infer_expr(&a.expression);
                self.lower_ts(&a.type_annotation)
            }
            Expression::ArrayExpression(arr) => {
                let mut elem_tys = Vec::new();
                for el in &arr.elements {
                    match el {
                        oxc_ast::ast::ArrayExpressionElement::SpreadElement(sp) => {
                            let st = self.infer_expr(&sp.argument);
                            match self.arena.get(st).clone() {
                                PremierTypeIR::Array { elem, .. } => elem_tys.push(elem),
                                PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Set(e)) => {
                                    elem_tys.push(e)
                                }
                                _ => elem_tys.push(self.arena.unknown_wire("spread-elem")),
                            }
                        }
                        oxc_ast::ast::ArrayExpressionElement::Elision(_) => {
                            elem_tys.push(self.arena.intern(PremierTypeIR::Undefined));
                        }
                        other => {
                            if let Some(e) = other.as_expression() {
                                elem_tys.push(self.infer_expr(e));
                            }
                        }
                    }
                }
                let elem = if elem_tys.is_empty() {
                    self.arena.unknown_wire("empty-array")
                } else {
                    self.arena.union(elem_tys)
                };
                self.arena.intern(PremierTypeIR::Array {
                    elem,
                    readonly: false,
                })
            }
            Expression::ObjectExpression(obj) => {
                let mut props = Vec::new();
                let mut has_wire_marker = false;
                for p in &obj.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(op) => {
                            let val_ty = self.infer_expr(&op.value);
                            if op.key.is_computed()
                                && let PropertyKey::Identifier(id) = &op.key
                                && id.name == "PREMIER_WIRE"
                            {
                                has_wire_marker = true;
                            }
                            if let Some(name) = key_name(&op.key) {
                                props.push(IrProp {
                                    name: name.into(),
                                    ty: val_ty,
                                    optional: false,
                                    readonly: false,
                                });
                            }
                        }
                        ObjectPropertyKind::MethodProperty(mp) => {
                            if let Some(name) = key_name(&mp.key) {
                                let prop_ty = if mp.kind == oxc_ast::ast::ObjectMethodKind::Method {
                                    self.arena
                                        .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function))
                                } else {
                                    // Getter/setter property evaluates to its value, not a closure!
                                    self.arena.unknown_wire("accessor")
                                };
                                props.push(IrProp {
                                    name: name.into(),
                                    ty: prop_ty,
                                    optional: false,
                                    readonly: false,
                                });
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(sp) => {
                            let st = self.infer_expr(&sp.argument);
                            if let PremierTypeIR::Object {
                                props: sp_props, ..
                            } = self.arena.get(st).clone()
                            {
                                props.extend(sp_props.iter().cloned());
                            }
                        }
                    }
                }
                if has_wire_marker {
                    self.arena.unknown_wire("PREMIER_WIRE")
                } else {
                    props.sort_by(|a, b| a.name.cmp(&b.name));
                    self.arena.intern(PremierTypeIR::Object {
                        props: props.into_boxed_slice(),
                        index_sig: None,
                        nominal_brand: None,
                    })
                }
            }
            Expression::StaticMemberExpression(m) => {
                let obj_ty = self.infer_expr(&m.object);
                // Namespace member lookup: `L.helper`
                if let Expression::Identifier(id) = m.object.get_inner_expression()
                    && let Some(ns_vals) = self.ns_val_maps.get(id.name.as_str())
                    && let Some(sd) = ns_vals.get(m.property.name.as_str())
                {
                    self.span_decls.insert((span.start, span.end), sd.clone());
                    sd.ty
                } else {
                    self.property_type(obj_ty, m.property.name.as_str())
                        .unwrap_or_else(|| self.arena.unknown_wire("member"))
                }
            }
            Expression::ComputedMemberExpression(m) => {
                let obj_ty = self.infer_expr(&m.object);
                self.infer_expr(&m.expression);
                if let Expression::StringLiteral(s) = m.expression.get_inner_expression()
                    && let Some(k) = s.value.as_str()
                    && let Some(pt) = self.property_type(obj_ty, k)
                {
                    pt
                } else if let PremierTypeIR::Array { elem, .. } = self.arena.get(obj_ty).clone() {
                    elem
                } else {
                    self.arena.unknown_wire("computed-member")
                }
            }
            Expression::AwaitExpression(aw) => {
                let arg_ty = self.infer_expr(&aw.argument);
                match self.arena.get(arg_ty).clone() {
                    PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(inner))
                    | PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(inner)) => inner,
                    _ => arg_ty,
                }
            }
            Expression::NewExpression(ne) => {
                for a in &ne.arguments {
                    if let Some(e) = a.as_expression() {
                        self.infer_expr(e);
                    }
                }
                if let Expression::Identifier(id) = ne.callee.get_inner_expression() {
                    match id.name.as_str() {
                        "Date" => self
                            .arena
                            .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Date)),
                        "RegExp" => self
                            .arena
                            .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::RegExp)),
                        "URL" => self
                            .arena
                            .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Url)),
                        "Uint8Array" => self.arena.intern(PremierTypeIR::StorableBuiltin(
                            StorableBuiltinKind::Uint8Array,
                        )),
                        "ArrayBuffer" => self.arena.intern(PremierTypeIR::StorableBuiltin(
                            StorableBuiltinKind::ArrayBuffer,
                        )),
                        "Error" | "TypeError" | "RangeError" => self
                            .arena
                            .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Error)),
                        "Map" => {
                            let k = self.arena.unknown_wire("map-k");
                            let v = self.arena.unknown_wire("map-v");
                            self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::Map { key: k, value: v },
                            ))
                        }
                        "Set" => {
                            let e = self.arena.unknown_wire("set-e");
                            self.arena
                                .intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Set(e)))
                        }
                        "Secret" => {
                            let inner = ne
                                .arguments
                                .first()
                                .and_then(|a| a.as_expression())
                                .map(|e| self.infer_expr(e))
                                .unwrap_or_else(|| self.arena.intern(PremierTypeIR::String));
                            self.arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Secret(inner)))
                        }
                        "SecretRef" => self.arena.intern(PremierTypeIR::StorableBuiltin(
                            StorableBuiltinKind::SecretRef("SECRET".into()),
                        )),
                        "ReadableStream" | "WritableStream" | "TransformStream" => self
                            .arena
                            .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Stream(
                                id.name.as_str().into(),
                            ))),
                        "Request" | "Response" | "Headers" | "WebSocket" | "AbortController"
                        | "AbortSignal" | "EventTarget" | "WeakMap" | "WeakSet" | "MessagePort"
                        | "File" | "Blob" => {
                            self.arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::WebHandle(
                                    id.name.as_str().into(),
                                )))
                        }
                        "Promise" => {
                            let u = self.arena.unknown_wire("promise");
                            self.arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(u)))
                        }
                        other => self
                            .type_decls
                            .get(other)
                            .copied()
                            .unwrap_or_else(|| self.arena.unknown_wire(other)),
                    }
                } else {
                    self.arena.unknown_wire("new-expr")
                }
            }
            Expression::CallExpression(call) => self.infer_call(call),
            Expression::ArrowFunctionExpression(arrow) => {
                self.push_scope();
                self.index_params(&arrow.params);
                match &arrow.body {
                    ArrowFunctionBody::FunctionBody(b) => self.index_body(b),
                    other => {
                        if let Some(e) = other.as_expression() {
                            self.infer_expr(e);
                        }
                    }
                }
                self.pop_scope();
                self.arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function))
            }
            Expression::FunctionExpression(f) => {
                self.push_scope();
                self.index_params(&f.params);
                if let Some(b) = &f.body {
                    self.index_body(b);
                }
                self.pop_scope();
                self.arena
                    .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Function))
            }
            Expression::ConditionalExpression(c) => {
                self.infer_expr(&c.test);
                let t = self.infer_expr(&c.consequent);
                let f = self.infer_expr(&c.alternate);
                self.arena.union(vec![t, f])
            }
            Expression::LogicalExpression(l) => {
                let a = self.infer_expr(&l.left);
                let b = self.infer_expr(&l.right);
                self.arena.union(vec![a, b])
            }
            Expression::BinaryExpression(b) => {
                self.infer_expr(&b.left);
                self.infer_expr(&b.right);
                match b.operator {
                    oxc_ast::ast::BinaryOperator::Equality
                    | oxc_ast::ast::BinaryOperator::Inequality
                    | oxc_ast::ast::BinaryOperator::StrictEquality
                    | oxc_ast::ast::BinaryOperator::StrictInequality
                    | oxc_ast::ast::BinaryOperator::LessThan
                    | oxc_ast::ast::BinaryOperator::LessEqualThan
                    | oxc_ast::ast::BinaryOperator::GreaterThan
                    | oxc_ast::ast::BinaryOperator::GreaterEqualThan
                    | oxc_ast::ast::BinaryOperator::In
                    | oxc_ast::ast::BinaryOperator::Instanceof => {
                        self.arena.intern(PremierTypeIR::Boolean)
                    }
                    oxc_ast::ast::BinaryOperator::Addition => self.arena.unknown_wire("add"),
                    _ => self.arena.intern(PremierTypeIR::Number),
                }
            }
            Expression::UnaryExpression(u) => {
                self.infer_expr(&u.argument);
                match u.operator {
                    oxc_ast::ast::UnaryOperator::LogicalNot
                    | oxc_ast::ast::UnaryOperator::Delete => {
                        self.arena.intern(PremierTypeIR::Boolean)
                    }
                    oxc_ast::ast::UnaryOperator::Typeof => self.arena.intern(PremierTypeIR::String),
                    oxc_ast::ast::UnaryOperator::Void => {
                        self.arena.intern(PremierTypeIR::Undefined)
                    }
                    _ => self.arena.intern(PremierTypeIR::Number),
                }
            }
            Expression::AssignmentExpression(a) => self.infer_expr(&a.right),
            Expression::SequenceExpression(seq) => {
                let mut last = self.arena.intern(PremierTypeIR::Undefined);
                for e in &seq.expressions {
                    last = self.infer_expr(e);
                }
                last
            }
            Expression::ChainExpression(ch) => match &ch.expression {
                oxc_ast::ast::ChainElement::CallExpression(c) => self.infer_call(c),
                oxc_ast::ast::ChainElement::StaticMemberExpression(m) => {
                    let obj_ty = self.infer_expr(&m.object);
                    let pt = self
                        .property_type(obj_ty, m.property.name.as_str())
                        .unwrap_or_else(|| self.arena.unknown_wire("opt-member"));
                    let u = self.arena.intern(PremierTypeIR::Undefined);
                    self.arena.union(vec![pt, u])
                }
                _ => self.arena.unknown_wire("chain"),
            },
            _ => {
                if self.has_parse_errors {
                    self.arena.intern(PremierTypeIR::Poison)
                } else {
                    self.arena.unknown_wire("expr")
                }
            }
        };
        self.span_types.insert((span.start, span.end), ty);
        ty
    }

    /// The argument walk already indexed callback bodies in their own scope. Use
    /// those spans instead of re-evaluating expressions in the outer workflow.
    /// Leave branches, dynamic options and repository handles opaque.
    fn operation_result(&mut self, callback: &Expression<'_>) -> Option<PremierTypeId> {
        fn returned(body: &FunctionBody<'_>) -> Option<Span> {
            let (last, prefix) = body.statements.split_last()?;
            if !prefix.iter().all(|s| {
                matches!(
                    s,
                    Statement::ExpressionStatement(_) | Statement::VariableDeclaration(_)
                )
            }) {
                return None;
            }
            let Statement::ReturnStatement(ret) = last else {
                return None;
            };
            Some(ret.argument.as_ref()?.span())
        }
        let callback = match callback.get_inner_expression() {
            Expression::ObjectExpression(obj) => {
                let mut run = None;
                for prop in &obj.properties {
                    let ObjectPropertyKind::ObjectProperty(p) = prop else {
                        return None;
                    };
                    if p.key.is_computed() {
                        return None;
                    }
                    if p.key.is_specific_static_name("run") {
                        run = Some(&p.value);
                    }
                }
                run?.get_inner_expression()
            }
            other => other,
        };
        let (ann, result) = match callback {
            Expression::ArrowFunctionExpression(f) => (
                f.return_type.as_deref(),
                match &f.body {
                    ArrowFunctionBody::FunctionBody(body) => returned(body),
                    expr => expr.as_expression().map(GetSpan::span),
                },
            ),
            Expression::FunctionExpression(f) => (
                f.return_type.as_deref(),
                f.body.as_deref().and_then(returned),
            ),
            _ => return None,
        };
        let ty = if let Some(ann) = ann {
            self.lower_ts(&ann.type_annotation)
        } else {
            let span = result?;
            *self.span_types.get(&(span.start, span.end))?
        };
        // Generic callback returns widen primitive literals. Changing a price
        // from 1 to 2 alone must not invalidate a parked number.
        Some(match self.arena.get(ty) {
            PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(inner)) => *inner,
            PremierTypeIR::Literal(lit) if ann.is_none() => self.arena.intern(match lit {
                IrLiteral::NumberBits(_) => PremierTypeIR::Number,
                IrLiteral::String(_) => PremierTypeIR::String,
                IrLiteral::Bool(_) => PremierTypeIR::Boolean,
                IrLiteral::BigInt(_) => PremierTypeIR::BigInt,
            }),
            _ => ty,
        })
    }

    fn infer_call(&mut self, call: &oxc_ast::ast::CallExpression<'_>) -> PremierTypeId {
        if matches!(detect_premier_factory(call), Some("durable" | "durable.fn")) {
            for arg in &call.arguments {
                if let Some(e) = arg.as_expression() {
                    match e.get_inner_expression() {
                        Expression::ArrowFunctionExpression(arrow) => {
                            let ctx_p = arrow.params.items.first().and_then(|p| match &p.pattern {
                                BindingPattern::BindingIdentifier(id) => {
                                    Some(id.name.as_str().to_owned())
                                }
                                _ => None,
                            });
                            self.push_scope();
                            self.index_params(&arrow.params);
                            if let Some(slot) = self.ctx_names.last_mut() {
                                *slot = ctx_p;
                            }
                            match &arrow.body {
                                ArrowFunctionBody::FunctionBody(b) => self.index_body(b),
                                other => {
                                    if let Some(expr) = other.as_expression() {
                                        self.infer_expr(expr);
                                    }
                                }
                            }
                            self.pop_scope();
                        }
                        Expression::FunctionExpression(f) => {
                            let ctx_p = f.params.items.first().and_then(|p| match &p.pattern {
                                BindingPattern::BindingIdentifier(id) => {
                                    Some(id.name.as_str().to_owned())
                                }
                                _ => None,
                            });
                            self.push_scope();
                            self.index_params(&f.params);
                            if let Some(slot) = self.ctx_names.last_mut() {
                                *slot = ctx_p;
                            }
                            if let Some(b) = &f.body {
                                self.index_body(b);
                            }
                            self.pop_scope();
                        }
                        _ => {
                            self.infer_expr(e);
                        }
                    }
                }
            }
            let u = self.arena.unknown_wire("durable-factory");
            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                StorableBuiltinKind::DurablePromise(u),
            ));
        }

        for arg in &call.arguments {
            if let Some(e) = arg.as_expression() {
                self.infer_expr(e);
            }
        }
        match call.callee.get_inner_expression() {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                if self.lookup(name).is_none() {
                    match name {
                        "Number" => return self.arena.intern(PremierTypeIR::Number),
                        "String" => return self.arena.intern(PremierTypeIR::String),
                        "Boolean" => return self.arena.intern(PremierTypeIR::Boolean),
                        "BigInt" => return self.arena.intern(PremierTypeIR::BigInt),
                        _ => {}
                    }
                }
                if name == "fetch" && !self.scopes.iter().any(|s| s.contains_key("fetch")) {
                    let resp =
                        self.arena
                            .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::WebHandle(
                                "Response".into(),
                            )));
                    return self
                        .arena
                        .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(resp)));
                }
                if name == "durableGenerate"
                    && !self
                        .scopes
                        .iter()
                        .any(|s| s.contains_key("durableGenerate"))
                {
                    let u = self.arena.unknown_wire("ai-result");
                    return self.arena.intern(PremierTypeIR::StorableBuiltin(
                        StorableBuiltinKind::DurablePromise(u),
                    ));
                }
                if let Some(sd) = self.module_decls.get(name) {
                    self.span_decls
                        .insert((id.span.start, id.span.end), sd.clone());
                    // Calling a function value returns its return type, never `WireOpaque(Function)`.
                    if matches!(
                        self.arena.get(sd.ty),
                        PremierTypeIR::WireOpaque(WireOpaqueKind::Function)
                    ) {
                        return self.arena.unknown_wire(name);
                    }
                    return sd.ty;
                }
                self.arena.unknown_wire(name)
            }
            Expression::StaticMemberExpression(m) => {
                let method = m.property.name.as_str();
                // Static builtins: `Array.from(...)`, `Object.keys(...)`, `Promise.*`
                if let Expression::Identifier(obj) = m.object.get_inner_expression() {
                    match (obj.name.as_str(), method) {
                        ("Date", "now") => return self.arena.intern(PremierTypeIR::Number),
                        ("Math", "random") => return self.arena.intern(PremierTypeIR::Number),
                        ("Array", "from") => {
                            let elem = self.arena.unknown_wire("array-from-elem");
                            return self.arena.intern(PremierTypeIR::Array {
                                elem,
                                readonly: false,
                            });
                        }
                        ("Object", "keys") => {
                            let elem = self.arena.intern(PremierTypeIR::String);
                            return self.arena.intern(PremierTypeIR::Array {
                                elem,
                                readonly: false,
                            });
                        }
                        ("Object", "values" | "entries") => {
                            let elem = self.arena.unknown_wire("object-entry");
                            return self.arena.intern(PremierTypeIR::Array {
                                elem,
                                readonly: false,
                            });
                        }
                        (
                            "Promise",
                            "resolve" | "reject" | "all" | "race" | "allSettled" | "any",
                        ) => {
                            let u = self.arena.unknown_wire("promise-static");
                            return self
                                .arena
                                .intern(PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(u)));
                        }
                        _ => {}
                    }
                    // Namespace call: `L.fetchUser()`
                    if let Some(ns_vals) = self.ns_val_maps.get(obj.name.as_str())
                        && let Some(sd) = ns_vals.get(method)
                    {
                        self.span_decls
                            .insert((m.span.start, m.span.end), sd.clone());
                        return sd.ty;
                    }
                }
                // `ctx.*` durable methods ONLY when called on the unshadowed durable `ctx` parameter!
                if self.is_active_ctx(&m.object) {
                    match method {
                        "sleep" | "sleepUntil" | "continueAsNew" => {
                            let u = self.arena.intern(PremierTypeIR::Undefined);
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::DurablePromise(u),
                            ));
                        }
                        "now" => {
                            let n = self.arena.intern(PremierTypeIR::Number);
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::DurablePromise(n),
                            ));
                        }
                        "uuid" => return self.arena.intern(PremierTypeIR::String),
                        "random" => return self.arena.intern(PremierTypeIR::Number),
                        "secret" => {
                            let key = call
                                .arguments
                                .first()
                                .and_then(|a| a.as_expression())
                                .and_then(|e| match e.get_inner_expression() {
                                    Expression::StringLiteral(s) => s.value.as_str(),
                                    _ => None,
                                })
                                .unwrap_or("SECRET");
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::SecretRef(key.into()),
                            ));
                        }
                        "waitEvent" => {
                            let inner = call
                                .type_arguments
                                .as_ref()
                                .and_then(|ta| ta.params.first())
                                .map(|t| self.lower_ts(t))
                                .unwrap_or_else(|| self.arena.unknown_wire("wait-event"));
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::DurablePromise(inner),
                            ));
                        }
                        "query" | "queryLive" => {
                            // BoundRepoQuery<A, T> returns T. The first generic is the args tuple.
                            let inner = call
                                .type_arguments
                                .as_ref()
                                .and_then(|ta| ta.params.get(1))
                                .map(|t| self.lower_ts(t))
                                .unwrap_or_else(|| self.arena.unknown_wire("repo-query"));
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::DurablePromise(inner),
                            ));
                        }
                        "step" | "mutate" | "all" | "allSettled" | "race" | "any" | "map"
                        | "retry" => {
                            let inner = call
                                .type_arguments
                                .as_ref()
                                .and_then(|ta| ta.params.first())
                                .map(|t| self.lower_ts(t))
                                .or_else(|| {
                                    if !matches!(method, "step" | "mutate") {
                                        return None;
                                    }
                                    self.operation_result(call.arguments.get(1)?.as_expression()?)
                                })
                                .unwrap_or_else(|| self.arena.unknown_wire("durable-op"));
                            return self.arena.intern(PremierTypeIR::StorableBuiltin(
                                StorableBuiltinKind::DurablePromise(inner),
                            ));
                        }
                        _ => {}
                    }
                }
                if matches!(method, "values" | "keys" | "entries") {
                    let obj_ty = self.infer_expr(&m.object);
                    if matches!(
                        self.arena.get(obj_ty),
                        PremierTypeIR::StorableBuiltin(
                            StorableBuiltinKind::Map { .. } | StorableBuiltinKind::Set(_)
                        )
                    ) {
                        return self.arena.intern(PremierTypeIR::WireOpaque(
                            WireOpaqueKind::Iterator("IterableIterator".into()),
                        ));
                    }
                }
                self.infer_expr(&m.object);
                self.arena.unknown_wire(method)
            }
            other => {
                self.infer_expr(other);
                self.arena.unknown_wire("call")
            }
        }
    }
}

// ============================================================================
// External `CorsaIpcOracle` (`tsgo --api` / `tsc --api` Escape Hatch, ADR-0003 §2.2)
// ============================================================================

struct CorsaSession {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

/// Microsoft TypeScript 7's synchronous Node client handles the native MessagePack protocol.
/// A persistent adapter returns normalized queries to Rust against one project snapshot.
pub struct CorsaIpcOracle {
    binary: PathBuf,
    session: Mutex<Option<CorsaSession>>,
    arena: Mutex<TypeIrArena>,
    failure: Mutex<Option<OracleError>>,
}

impl CorsaIpcOracle {
    pub fn new(binary: impl Into<PathBuf>) -> Self {
        Self {
            binary: binary.into(),
            session: Mutex::new(None),
            arena: Mutex::new(TypeIrArena::new()),
            failure: Mutex::new(None),
        }
    }

    pub fn from_env() -> Self {
        Self::new(std::env::var_os("PREMIER_TSGO_BIN").unwrap_or_default())
    }

    fn lock_failure(&self) -> MutexGuard<'_, Option<OracleError>> {
        self.failure.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_session(&self) -> MutexGuard<'_, Option<CorsaSession>> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_arena(&self) -> MutexGuard<'_, TypeIrArena> {
        self.arena.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn send_request(
        &self,
        method: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, OracleError> {
        let mut failure = self.lock_failure();
        if let Some(error) = failure.as_ref() {
            return Err(error.clone());
        }
        let result = self.exchange(method, payload);
        if let Err(error) = &result {
            *failure = Some(error.clone());
        }
        result
    }

    fn exchange(
        &self,
        method: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, OracleError> {
        let mut guard = self.lock_session();
        if guard.is_none() {
            let config = std::env::var_os("PREMIER_TSGO_PROJECT").ok_or_else(|| {
                OracleError::BackendUnavailable("missing TypeScript project".into())
            })?;
            let script = std::env::var_os("PREMIER_TSGO_SCRIPT").ok_or_else(|| {
                OracleError::BackendUnavailable("missing Premier TypeScript adapter".into())
            })?;
            let mut command = Command::new(
                std::env::var_os("PREMIER_TSGO_NODE").unwrap_or_else(|| "node".into()),
            );
            if !self.binary.as_os_str().is_empty() {
                command.env("PREMIER_TSGO_BIN", &self.binary);
            }
            let mut child = command
                .arg(script)
                .arg(config)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| {
                    OracleError::BackendUnavailable(format!(
                        "failed to spawn the Premier TypeScript adapter: {e}"
                    ))
                })?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| OracleError::IpcError("missing child stdin".into()))?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| OracleError::IpcError("missing child stdout".into()))?;
            *guard = Some(CorsaSession {
                child,
                stdin,
                stdout: BufReader::new(stdout),
                next_id: 1,
            });
        }
        let sess = guard.as_mut().unwrap();
        let req_id = sess.next_id;
        sess.next_id += 1;
        // Private adapter frame: [request, id, method, payload].
        let frame = serde_json::json!([0, req_id, method, payload]);
        let mut line =
            serde_json::to_string(&frame).map_err(|e| OracleError::IpcError(e.to_string()))?;
        line.push('\n');
        let io_res = sess
            .stdin
            .write_all(line.as_bytes())
            .and_then(|_| sess.stdin.flush());
        if let Err(e) = io_res {
            let _ = sess.child.kill();
            let _ = sess.child.wait();
            *guard = None;
            return Err(OracleError::IpcError(e.to_string()));
        }
        let val: serde_json::Value = loop {
            let mut resp_line = String::new();
            let read_res = sess.stdout.read_line(&mut resp_line);
            let n = match read_res {
                Ok(n) => n,
                Err(e) => {
                    let _ = sess.child.kill();
                    let _ = sess.child.wait();
                    *guard = None;
                    return Err(OracleError::IpcError(e.to_string()));
                }
            };
            if n == 0 {
                let _ = sess.child.kill();
                let _ = sess.child.wait();
                *guard = None;
                return Err(OracleError::IpcError(
                    "tsgo --api closed stdout unexpectedly".into(),
                ));
            }
            let parsed: serde_json::Value = match serde_json::from_str(&resp_line) {
                Ok(v) => v,
                Err(e) => {
                    let _ = sess.child.kill();
                    let _ = sess.child.wait();
                    *guard = None;
                    return Err(OracleError::IpcError(format!(
                        "invalid tsgo --api JSON frame: {e}"
                    )));
                }
            };
            // Skip asynchronous server notifications ([1, ...]) while awaiting our request reply
            if parsed.get(0).and_then(serde_json::Value::as_u64) == Some(1)
                && parsed.get(1).and_then(serde_json::Value::as_u64).is_none()
            {
                continue;
            }
            break parsed;
        };
        let resp_type = val.get(0).and_then(serde_json::Value::as_u64);
        let resp_id = val.get(1).and_then(serde_json::Value::as_u64);
        if resp_id != Some(req_id) {
            let _ = sess.child.kill();
            let _ = sess.child.wait();
            *guard = None;
            return Err(OracleError::IpcError(format!(
                "tsgo --api response id mismatch: expected {req_id}, got {resp_id:?}"
            )));
        }
        if resp_type == Some(2) {
            let msg = val
                .get(2)
                .map(|v| v.to_string())
                .unwrap_or_else(|| "unknown error".into());
            return Err(OracleError::IpcError(format!(
                "tsgo --api error response: {msg}"
            )));
        }
        if resp_type != Some(1) || val[2].as_str() != Some(method) {
            return Err(OracleError::IpcError(
                "unexpected TypeScript adapter response".into(),
            ));
        }
        Ok(val)
    }

    fn type_string(&self, file: &Path, span: Span) -> Result<String, OracleError> {
        let response = self.send_request(
            "getTypeAtPosition",
            serde_json::json!({
                "file": file, "start": span.start, "end": span.end
            }),
        )?;
        response[3]["typeString"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| OracleError::IpcError("missing typeString".into()))
    }
}

impl Drop for CorsaIpcOracle {
    fn drop(&mut self) {
        let mut guard = self.session.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut sess) = guard.take() {
            // EOF releases the native snapshot and shuts down tsgo before exiting Node.
            drop(sess.stdin);
            let _ = sess.child.wait();
        }
    }
}

impl TypeOracle for CorsaIpcOracle {
    fn type_of_span(&self, file: &Path, span: Span) -> Result<PremierTypeId, OracleError> {
        let kind = self.type_string(file, span)?;
        let mut arena = self.lock_arena();
        Ok(normalize_tsgo_type_string(&kind, &mut arena))
    }

    fn symbol_decl(&self, file: &Path, span: Span) -> Result<Option<SymbolDecl>, OracleError> {
        let resp = self.send_request(
            "getSymbolAtPosition",
            serde_json::json!({ "file": file.to_string_lossy(), "start": span.start, "end": span.end }),
        )?;
        let Some(obj) = resp.get(3).and_then(serde_json::Value::as_object) else {
            return Ok(None);
        };
        let name = obj
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_owned();
        let decl_file = obj
            .get("file")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let start = obj
            .get("start")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0) as u32;
        let end = obj
            .get("end")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0) as u32;
        let ty_str = obj
            .get("typeString")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        let mut arena = self.lock_arena();
        let ty = normalize_tsgo_type_string(ty_str, &mut arena);
        Ok(Some(SymbolDecl {
            file: PathBuf::from(decl_file),
            span_start: start,
            span_end: end,
            name,
            kind: SymbolKind::Variable,
            is_exported: obj
                .get("exported")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            ty,
        }))
    }

    fn module_exports(&self, file: &Path) -> Result<Vec<ExportedSymbol>, OracleError> {
        let resp = self.send_request(
            "getModuleExports",
            serde_json::json!({ "file": file.to_string_lossy() }),
        )?;
        let Some(arr) = resp.get(3).and_then(serde_json::Value::as_array) else {
            return Ok(Vec::new());
        };
        let mut arena = self.lock_arena();
        let mut out = Vec::new();
        for item in arr {
            let name = item
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            let ty_str = item
                .get("typeString")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            out.push(ExportedSymbol {
                name,
                kind: SymbolKind::Variable,
                is_type_only: item
                    .get("isTypeOnly")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false),
                file: file.to_path_buf(),
                span_start: item
                    .get("start")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0) as u32,
                span_end: item
                    .get("end")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0) as u32,
                ty: normalize_tsgo_type_string(ty_str, &mut arena),
            });
        }
        Ok(out)
    }

    fn get_type(&self, id: PremierTypeId) -> PremierTypeIR {
        self.lock_arena().get(id).clone()
    }
}

/// Parses a TypeScript type string returned by `tsgo --api` into `PremierTypeIR` (fail-closed!).
fn normalize_tsgo_type_string(ts_type_str: &str, arena: &mut TypeIrArena) -> PremierTypeId {
    let snippet = format!("type __T = {ts_type_str};");
    let alloc = Allocator::default();
    let parsed = Parser::new(&alloc, &snippet, SourceType::ts()).parse();
    if !parsed.diagnostics.is_empty() {
        return arena.intern(PremierTypeIR::Poison);
    }
    if let Some(Statement::TSTypeAliasDeclaration(a)) = parsed.program.body.first() {
        let empty_decls = HashMap::new();
        let empty_ns = HashMap::new();
        let empty_gen = HashMap::new();
        let empty_vals = HashMap::new();
        let empty_ns_vals = HashMap::new();
        let empty_brands = HashMap::new();
        let empty_brand_ns = HashSet::new();
        let empty_scopes = HashMap::new();
        let mut empty_cache = HashMap::new();
        let mut budget = LowerBudget::new();
        let mut ctx = LowerCtx {
            arena,
            type_decls: &empty_decls,
            ns_type_maps: &empty_ns,
            generic_templates: &empty_gen,
            val_decls: &empty_vals,
            ns_val_maps: &empty_ns_vals,
            brand_aliases: &empty_brands,
            brand_namespaces: &empty_brand_ns,
            all_scopes: &empty_scopes,
            inst_cache: &mut empty_cache,
            budget: &mut budget,
            type_param_bindings: HashMap::new(),
            depth: 0,
        };
        return ctx.lower_ts_type(&a.type_annotation);
    }
    arena.unknown_wire("tsgo-parse-fallback")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn span_of(source: &str, needle: &str) -> Span {
        let start = source
            .find(needle)
            .unwrap_or_else(|| panic!("needle `{needle}` not found in source"));
        Span::new(start as u32, (start + needle.len()) as u32)
    }

    #[test]
    fn resolves_local_and_imported_types_via_overlays() {
        let oracle = ProjectTypeOracle::new(OracleMode::Strict);
        let shared = Path::new("/virtual/shared.ts");
        let entry = Path::new("/virtual/entry.ts");

        oracle.set_overlay(
            shared,
            r#"
            export type UserId = string;
            export interface Order { id: UserId; total: number; }
            export const defaultOrder: Order = { id: "o1", total: 42 };
            export type ApiSecret = Secret<string>;
            "#,
        );
        let entry_src = r#"
            import { defaultOrder, type Order, type ApiSecret } from "./shared";
            import * as Shared from "./shared";
            export const current: Order = defaultOrder;
            export const token: ApiSecret = undefined as unknown as ApiSecret;
            export const handler: () => void = () => {};
        "#;
        oracle.set_overlay(entry, entry_src);

        // Cross-file binding and namespace resolution
        let resolved = oracle
            .resolve_name(entry, "defaultOrder")
            .unwrap()
            .expect("imported value must resolve");
        assert_eq!(resolved.name, "defaultOrder");

        let ns_member = oracle
            .resolve_namespace_member(entry, "Shared", "defaultOrder")
            .unwrap()
            .expect("namespace member must resolve");
        assert_eq!(ns_member.name, "defaultOrder");
        assert!(ns_member.is_exported);

        // Indexed dependency tracking excludes entry and includes imported overlay
        let deps = oracle.indexed_dependencies(entry).unwrap();
        assert_eq!(deps, vec![normalize_path(shared)]);

        // Module exports
        let exports = oracle.module_exports(shared).unwrap();
        assert!(exports.iter().any(|e| e.name == "defaultOrder"));

        // Storable vs non-Storable and Wire checks
        let current_span = span_of(entry_src, "current");
        assert!(
            oracle
                .check_span_storable(entry, current_span, true)
                .unwrap()
                .is_ok()
        );
        assert!(
            oracle
                .check_span_wire(entry, current_span, true)
                .unwrap()
                .is_ok()
        );

        let token_span = span_of(entry_src, "token");
        assert!(
            oracle
                .check_span_storable(entry, token_span, true)
                .unwrap()
                .is_err()
        );
        assert!(
            oracle
                .check_span_wire(entry, token_span, true)
                .unwrap()
                .is_err()
        );

        let handler_span = span_of(entry_src, "handler");
        assert!(
            oracle
                .check_span_storable(entry, handler_span, true)
                .unwrap()
                .is_err()
        );
    }

    #[test]
    fn overlay_updates_and_removal_bump_snapshot_and_refresh_types() {
        let oracle = ProjectTypeOracle::new(OracleMode::Strict);
        let file = Path::new("/virtual/bump.ts");

        let v1 = "export const greeting: string = 'ok';";
        let s1 = oracle.set_overlay(file, v1);
        assert_eq!(oracle.snapshot_id(), s1);
        let g1 = span_of(v1, "greeting");
        assert!(oracle.check_span_storable(file, g1, true).unwrap().is_ok());

        let v2 = "export const greeting: Secret<string> = undefined as any;";
        let s2 = oracle.set_overlay(file, v2);
        assert!(s2 > s1);
        let g2 = span_of(v2, "greeting");
        assert!(oracle.check_span_storable(file, g2, true).unwrap().is_err());

        let s3 = oracle.remove_overlay(file);
        assert!(s3 > s2);
    }

    #[test]
    fn type_text_wire_and_schema_lowering_work_in_module_scope() {
        let oracle = ProjectTypeOracle::new(OracleMode::Strict);
        let file = Path::new("/virtual/schema.ts");
        oracle.set_overlay(
            file,
            "export interface Payload { id: string; count: number; }",
        );

        assert!(
            oracle
                .check_type_text_wire(file, "Payload", true)
                .unwrap()
                .is_ok()
        );
        assert!(
            oracle
                .check_type_text_wire(file, "Secret<string>", true)
                .unwrap()
                .is_err()
        );

        let schema = oracle
            .lower_type_text_to_schema_json(file, "Payload")
            .expect("valid interface should lower to schema JSON");
        assert_eq!(schema["k"], "object");

        assert!(
            oracle
                .lower_type_text_to_schema_json(file, "not a valid <<< type")
                .is_err()
        );
    }

    #[test]
    fn recovers_from_poisoned_mutex_and_supports_concurrent_queries() {
        let oracle = Arc::new(ProjectTypeOracle::new(OracleMode::Strict));
        let file = Path::new("/virtual/concurrent.ts");
        let src = "export const value: number = 123;";
        oracle.set_overlay(file, src);

        // Intentionally poison `inner` from a panicking thread
        let poisoned = Arc::clone(&oracle);
        let handle = std::thread::spawn(move || {
            let _guard = poisoned.inner.lock().unwrap();
            panic!("simulated crash while holding oracle lock");
        });
        assert!(handle.join().is_err());
        assert!(oracle.inner.is_poisoned());

        // Subsequent queries across multiple threads must recover cleanly without panicking
        let barrier = Arc::new(Barrier::new(4));
        let value_span = span_of(src, "value");
        std::thread::scope(|scope| {
            let workers: Vec<_> = (0..4)
                .map(|_| {
                    let o = Arc::clone(&oracle);
                    let b = Arc::clone(&barrier);
                    scope.spawn(move || {
                        b.wait();
                        assert_eq!(o.mode(), OracleMode::Strict);
                        assert!(
                            o.check_span_storable(file, value_span, true)
                                .unwrap()
                                .is_ok()
                        );
                        let tid = o.type_of_span(file, value_span).unwrap();
                        assert_eq!(o.get_type(tid), PremierTypeIR::Number);
                    })
                })
                .collect();
            for w in workers {
                w.join().expect("worker should not panic on poisoned lock");
            }
        });
    }
}
