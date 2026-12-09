// SPDX-License-Identifier: MIT OR Apache-2.0
//! Narrow, read-only 3-method `TypeOracle` trait and 16-variant `PremierTypeIR` (`ADR-0003`).
//!
//! Enforces the v5.4 **Fail-Closed Normalization Invariant**: any unresolvable, opaque,
//! `any`/`unknown`, or recursion-depth-exceeded conditional/mapped type maps to
//! `WireOpaque(WireKind::UnknownWire)` (or `Poison` on checker errors) and is NEVER
//! silently promoted to `Storable`.

use oxc_span::Span;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PremierTypeId(pub u32);

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum LiteralValue {
    Bool(bool),
    NumberBits(u64),
    BigInt(String),
    String(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum StorableBuiltinKind {
    Date,
    RegExp,
    Url,
    Map,
    Set,
    Uint8Array,
    ArrayBuffer,
    TypedArray,
    Error,
    RegisteredError,
    InternalDurableRef,
    SealedRef,
    SecretRef,
    DurableFnRef,
    DurableDisposable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WireKind {
    RpcTarget,
    RpcStub,
    Stream,
    WebHandle,
    Secret,
    Function,
    ClassWithPrivate,
    /// Fail-closed catch-all for unresolved/opaque/any/unknown/depth-exceeded types (ADR-0003 v5.4).
    UnknownWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ObjectProp {
    pub name: String,
    pub ty: PremierTypeId,
    pub optional: bool,
    pub readonly: bool,
}

/// Exact 16-variant canonical `PremierTypeIR` (ADR-0003 §2.1).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PremierTypeIR {
    Null,
    Undefined,
    Boolean,
    Number,
    BigInt,
    String,
    Literal(LiteralValue),
    Tuple(Vec<PremierTypeId>),
    Array { elem: PremierTypeId, readonly: bool },
    Object { props: Vec<ObjectProp>, nominal_brand: Option<String> },
    Union(Vec<PremierTypeId>),
    Intersection(Vec<PremierTypeId>),
    RecursiveRef(u32),
    StorableBuiltin(StorableBuiltinKind),
    WireOpaque(WireKind),
    Poison,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolDecl {
    pub file: PathBuf,
    pub span: (u32, u32),
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportedSymbol {
    pub name: String,
    pub ty: PremierTypeId,
}

#[derive(Debug, Error)]
pub enum OracleError {
    #[error("type oracle query failed: {0}")]
    QueryFailed(String),
}

/// Narrow, zero-fork 3-method read-only `TypeOracle` boundary (`ADR-0003`).
pub trait TypeOracle: Send + Sync {
    fn type_of_span(&self, file: &Path, span: Span) -> Result<PremierTypeId, OracleError>;
    fn symbol_decl(&self, file: &Path, span: Span) -> Result<Option<SymbolDecl>, OracleError>;
    fn module_exports(&self, file: &Path) -> Result<Vec<ExportedSymbol>, OracleError>;
}

/// Interned arena for `PremierTypeIR` with transitive fail-closed `is_storable` checking.
#[derive(Debug, Default)]
pub struct TypeArena {
    nodes: Vec<PremierTypeIR>,
    intern: FxHashMap<PremierTypeIR, PremierTypeId>,
}

impl TypeArena {
    pub fn intern(&mut self, ir: PremierTypeIR) -> PremierTypeId {
        if let Some(&id) = self.intern.get(&ir) {
            return id;
        }
        let id = PremierTypeId(self.nodes.len() as u32);
        self.nodes.push(ir.clone());
        self.intern.insert(ir, id);
        id
    }

    pub fn get(&self, id: PremierTypeId) -> Option<&PremierTypeIR> {
        self.nodes.get(id.0 as usize)
    }

    /// Transitive fail-closed Storability check (`ADR-0004` / `ADR-0003` v5.4):
    /// `WireOpaque(_)` (including `UnknownWire` and `Secret`) and `Poison` ALWAYS return `false`.
    pub fn is_storable(&self, id: PremierTypeId) -> bool {
        let mut visiting = vec![false; self.nodes.len()];
        self.is_storable_inner(id, &mut visiting)
    }

    fn is_storable_inner(&self, id: PremierTypeId, visiting: &mut [bool]) -> bool {
        let idx = id.0 as usize;
        let Some(ir) = self.nodes.get(idx) else {
            return false; // fail closed on invalid ID
        };
        if visiting[idx] {
            return true; // coinductive assumption for equi-recursive Storable graphs
        }
        visiting[idx] = true;
        let ok = match ir {
            PremierTypeIR::Null
            | PremierTypeIR::Undefined
            | PremierTypeIR::Boolean
            | PremierTypeIR::Number
            | PremierTypeIR::BigInt
            | PremierTypeIR::String
            | PremierTypeIR::Literal(_)
            | PremierTypeIR::StorableBuiltin(_)
            | PremierTypeIR::RecursiveRef(_) => true,
            PremierTypeIR::Tuple(elems) => elems.iter().all(|&e| self.is_storable_inner(e, visiting)),
            PremierTypeIR::Array { elem, .. } => self.is_storable_inner(*elem, visiting),
            PremierTypeIR::Object { props, .. } => {
                props.iter().all(|p| self.is_storable_inner(p.ty, visiting))
            }
            PremierTypeIR::Union(members) | PremierTypeIR::Intersection(members) => {
                !members.is_empty() && members.iter().all(|&m| self.is_storable_inner(m, visiting))
            }
            PremierTypeIR::WireOpaque(_) | PremierTypeIR::Poison => false,
        };
        visiting[idx] = false;
        ok
    }

    /// Normalize raw type-checker name into canonical `PremierTypeIR`, failing closed to `UnknownWire`.
    pub fn normalize_type_name(&mut self, name: &str) -> PremierTypeId {
        match name.trim() {
            "null" => self.intern(PremierTypeIR::Null),
            "undefined" | "void" => self.intern(PremierTypeIR::Undefined),
            "boolean" => self.intern(PremierTypeIR::Boolean),
            "number" => self.intern(PremierTypeIR::Number),
            "bigint" => self.intern(PremierTypeIR::BigInt),
            "string" => self.intern(PremierTypeIR::String),
            "Date" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Date)),
            "RegExp" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::RegExp)),
            "URL" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Url)),
            "Uint8Array" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Uint8Array)),
            "SecretRef" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::SecretRef)),
            "SealedRef" => self.intern(PremierTypeIR::StorableBuiltin(StorableBuiltinKind::SealedRef)),
            "Secret" => self.intern(PremierTypeIR::WireOpaque(WireKind::Secret)),
            "ReadableStream" | "WritableStream" | "TransformStream" => {
                self.intern(PremierTypeIR::WireOpaque(WireKind::Stream))
            }
            "Request" | "Response" | "WebSocket" | "AbortSignal" => {
                self.intern(PremierTypeIR::WireOpaque(WireKind::WebHandle))
            }
            "RpcTarget" => self.intern(PremierTypeIR::WireOpaque(WireKind::RpcTarget)),
            "RpcStub" => self.intern(PremierTypeIR::WireOpaque(WireKind::RpcStub)),
            "Function" => self.intern(PremierTypeIR::WireOpaque(WireKind::Function)),
            // Fail-closed: `any`, `unknown`, unresolved conditional/mapped types -> UnknownWire!
            _ => self.intern(PremierTypeIR::WireOpaque(WireKind::UnknownWire)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fail_closed_normalization_and_structural_propagation() {
        let mut arena = TypeArena::default();
        let str_ty = arena.normalize_type_name("string");
        let secret_ref_ty = arena.normalize_type_name("SecretRef");
        let secret_ty = arena.normalize_type_name("Secret");
        let unknown_ty = arena.normalize_type_name("ComplexUnresolvedConditional<T>");
        let any_ty = arena.normalize_type_name("any");
        let poison_ty = arena.intern(PremierTypeIR::Poison);

        assert!(arena.is_storable(str_ty));
        assert!(arena.is_storable(secret_ref_ty));
        assert!(!arena.is_storable(secret_ty));
        assert!(!arena.is_storable(unknown_ty), "unresolved types MUST fail closed!");
        assert!(!arena.is_storable(any_ty), "`any` MUST fail closed!");
        assert!(!arena.is_storable(poison_ty), "`Poison` MUST fail closed in builds!");

        // Object transitively containing a Secret or UnknownWire becomes non-Storable
        let obj_tainted = arena.intern(PremierTypeIR::Object {
            props: vec![
                ObjectProp { name: "ok".into(), ty: str_ty, optional: false, readonly: true },
                ObjectProp { name: "bad".into(), ty: unknown_ty, optional: false, readonly: true },
            ],
            nominal_brand: None,
        });
        assert!(!arena.is_storable(obj_tainted));

        // Union `Storable | Wire` defaults to non-Storable
        let union_tainted = arena.intern(PremierTypeIR::Union(vec![str_ty, secret_ty]));
        assert!(!arena.is_storable(union_tainted));
    }
}
