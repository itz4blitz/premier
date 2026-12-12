// SPDX-License-Identifier: MIT OR Apache-2.0
//! Canonical `types.lock` v1 generator (`ADR-0008`, `ADR-0018`).
//! Extracts TypeScript type definitions, compiled durable workflows (with semantic suspension
//! fingerprints), cells, schedules, limiters, registered errors, upgrade lenses, and SQLite
//! table schemas directly from TypeScript source files using Oxc + `premier_ir` + `sqlparser`.

use crate::stir::{
    BrandedType, BuiltinType, CanonicalF64, LiteralValue, ObjectShape, ParamSpec, PoisonReason,
    PrimitiveKind, PropSpec, TupleElem, TupleShape, TypeArena, TypeId, TypeNode, canonicalize_stir,
    gc_stir_registry_multi,
};
use crate::{LockError, compute_lock_hash, to_pretty_utf16_json};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ArrowFunctionBody, BindingPattern, CallExpression, Declaration, Expression, FormalParameters,
    FunctionBody, ObjectPropertyKind, PropertyKey, Statement, TSInterfaceDeclaration, TSType,
    TSTypeAliasDeclaration, TSTypeAnnotation, TSTypeName, VariableDeclaration,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use premier_ir::{LabelKind, SuspendKind, build_cfg_module};
use premier_oxc::{OpCtx, durable_call_name, durable_ctx};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use sqlparser::ast::{ColumnOption, DataType, Statement as SqlStatement, TableConstraint};
use sqlparser::dialect::SQLiteDialect;
use sqlparser::parser::Parser as SqlParser;
use std::collections::{BTreeMap, HashMap, HashSet};

/// Source file input for `types.lock` generation (path is normalized to POSIX `/`).
#[derive(Debug, Clone)]
pub struct LockSourceFile {
    pub module_path: String,
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct GeneratedLockfile {
    pub document: Value,
    pub canonical_json: String,
    pub integrity: String,
    pub diagnostics: Vec<Value>,
}

/// Normalize a path into a deterministic relative POSIX `ModuleSpecifier` (`^[A-Za-z0-9@_./-]+$`).
fn normalize_posix_path(p: &str) -> String {
    let mut s = p.replace('\\', "/");
    // Strip Windows drive letter prefix (`C:/...` -> `...`) or UNC prefix so lockfiles never leak `:` or machine paths.
    if s.len() >= 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':' {
        s = s[2..].to_owned();
    }
    let trimmed = s.trim_start_matches("./").trim_start_matches('/');
    let clean: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '@' | '_' | '.' | '/' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "index.ts".to_owned()
    } else {
        clean
    }
}

/// Arbitrary-precision normalization of JS BigInt literals (`0x1F`, `0b1010`, `0o77`, `1_000n`,
/// including values > u128!) into canonical base-10 decimal (`^-?[0-9]+$`).
fn normalize_bigint_literal(raw: &str) -> Option<String> {
    let s = raw.trim().trim_end_matches('n').replace('_', "");
    let (neg, body) = if let Some(rest) = s.strip_prefix('-') {
        (true, rest)
    } else if let Some(rest) = s.strip_prefix('+') {
        (false, rest)
    } else {
        (false, s.as_str())
    };
    let (radix, digits) =
        if let Some(h) = body.strip_prefix("0x").or_else(|| body.strip_prefix("0X")) {
            (16u32, h)
        } else if let Some(b) = body.strip_prefix("0b").or_else(|| body.strip_prefix("0B")) {
            (2u32, b)
        } else if let Some(o) = body.strip_prefix("0o").or_else(|| body.strip_prefix("0O")) {
            (8u32, o)
        } else {
            (10u32, body)
        };
    if digits.is_empty() {
        return None;
    }
    // Base-10 big integer accumulator stored least-significant decimal digit first.
    let mut dec: Vec<u8> = vec![0];
    for ch in digits.chars() {
        let d = ch.to_digit(radix)?;
        let mut carry = d;
        for slot in &mut dec {
            let val = u32::from(*slot) * radix + carry;
            *slot = (val % 10) as u8;
            carry = val / 10;
        }
        while carry > 0 {
            dec.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    while dec.len() > 1 && *dec.last().unwrap() == 0 {
        dec.pop();
    }
    if dec.len() == 1 && dec[0] == 0 {
        return Some("0".to_owned());
    }
    let mut out = String::with_capacity(dec.len() + usize::from(neg));
    if neg {
        out.push('-');
    }
    for &d in dec.iter().rev() {
        out.push(char::from(b'0' + d));
    }
    Some(out)
}

fn is_valid_versioned_contract_hash(s: &str) -> bool {
    let Some((prefix, hex)) = s.split_once(':') else {
        return false;
    };
    matches!(prefix, "stir1" | "frame1" | "fn1" | "rpc1")
        && hex.len() == 64
        && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sanitize_symbol_name(s: &str) -> String {
    let clean: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.' | '#' | '/' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
    {
        clean
    } else {
        format!("_{clean}")
    }
}

fn domain_hash(prefix: &str, payload: &str) -> String {
    let mut h = Sha256::new();
    h.update(prefix.as_bytes());
    h.update(b":");
    h.update(payload.as_bytes());
    format!("{prefix}:{}", hex::encode(h.finalize()))
}

fn str_lit(expr: &Expression<'_>) -> Option<String> {
    match expr.get_inner_expression() {
        Expression::StringLiteral(s) => s.value.as_str().map(str::to_owned),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str())
            .map(str::to_owned),
        _ => None,
    }
}

fn num_lit(expr: &Expression<'_>) -> Option<f64> {
    match expr.get_inner_expression() {
        Expression::NumericLiteral(n) => Some(n.value),
        _ => None,
    }
}

fn bool_lit(expr: &Expression<'_>) -> Option<bool> {
    match expr.get_inner_expression() {
        Expression::BooleanLiteral(b) => Some(b.value),
        _ => None,
    }
}

fn prop_key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.as_str().to_owned()),
        PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => {
            s.value.as_str().map(str::to_owned)
        }
        PropertyKey::StaticNumericLiteral(n) | PropertyKey::NumericLiteral(n) => {
            if n.value.fract() == 0.0
                && n.value.is_finite()
                && n.value.abs() <= ((1u64 << 53) - 1) as f64
            {
                Some((n.value as i64).to_string())
            } else {
                Some(n.value.to_string())
            }
        }
        _ => None,
    }
}

fn obj_prop<'a>(
    obj: &'a oxc_ast::ast::ObjectExpression<'a>,
    name: &str,
) -> Option<&'a Expression<'a>> {
    for p in &obj.properties {
        if let ObjectPropertyKind::ObjectProperty(op) = p
            && prop_key_name(&op.key).as_deref() == Some(name)
        {
            return Some(&op.value);
        }
    }
    None
}

fn premier_call_method(call: &CallExpression<'_>) -> Option<&'static str> {
    if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
        && let Expression::Identifier(id) = m.object.get_inner_expression()
        && id.name == "premier"
    {
        return match m.property.name.as_str() {
            "durable" => Some("durable"),
            "cell" => Some("cell"),
            "worker" => Some("worker"),
            "schedule" => Some("schedule"),
            "limiter" => Some("limiter"),
            "upgrade" => Some("upgrade"),
            "error" => Some("error"),
            _ => None,
        };
    }
    None
}

/// AST type resolver lowering TypeScript type annotations into `TypeArena` with recursive alias support.
struct TypeLowering<'a> {
    arena: &'a mut TypeArena,
    /// Map of top-level named types to their allocated placeholder/resolved `TypeId`.
    named: HashMap<String, TypeId>,
    /// Named type AST texts for lazy or two-pass resolution.
    resolving: HashSet<String>,
}

impl<'a> TypeLowering<'a> {
    fn new(arena: &'a mut TypeArena) -> Self {
        Self {
            arena,
            named: HashMap::new(),
            resolving: HashSet::new(),
        }
    }

    fn lower_ts_type(&mut self, ty: &TSType<'_>) -> TypeId {
        match ty {
            TSType::TSNeverKeyword(_) => self.arena.never(),
            TSType::TSUnknownKeyword(_) => self.arena.unknown(),
            TSType::TSAnyKeyword(_) => self.arena.any(),
            TSType::TSNullKeyword(_) => self.arena.prim(PrimitiveKind::Null),
            TSType::TSUndefinedKeyword(_) => self.arena.prim(PrimitiveKind::Undefined),
            TSType::TSVoidKeyword(_) => self.arena.prim(PrimitiveKind::Void),
            TSType::TSBooleanKeyword(_) => self.arena.prim(PrimitiveKind::Boolean),
            TSType::TSNumberKeyword(_) => self.arena.prim(PrimitiveKind::Number),
            TSType::TSBigIntKeyword(_) => self.arena.prim(PrimitiveKind::BigInt),
            TSType::TSStringKeyword(_) => self.arena.prim(PrimitiveKind::String),
            TSType::TSSymbolKeyword(_) => self.arena.prim(PrimitiveKind::Symbol),
            TSType::TSLiteralType(lit) => match &lit.literal {
                oxc_ast::ast::TSLiteral::BooleanLiteral(b) => self
                    .arena
                    .intern(TypeNode::Literal(LiteralValue::Bool(b.value))),
                oxc_ast::ast::TSLiteral::StringLiteral(s) => self.arena.intern(TypeNode::Literal(
                    LiteralValue::String(s.value.as_str().unwrap_or("").into()),
                )),
                oxc_ast::ast::TSLiteral::NumericLiteral(n) => match CanonicalF64::new(n.value) {
                    Some(cf) => self
                        .arena
                        .intern(TypeNode::Literal(LiteralValue::Number(cf))),
                    None => self
                        .arena
                        .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
                },
                oxc_ast::ast::TSLiteral::BigIntLiteral(b) => {
                    let raw = b.raw.as_ref().map_or("", |r| r.as_str());
                    match normalize_bigint_literal(raw) {
                        Some(dec) => self
                            .arena
                            .intern(TypeNode::Literal(LiteralValue::BigInt(dec.into()))),
                        None => self
                            .arena
                            .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
                    }
                }
                oxc_ast::ast::TSLiteral::UnaryExpression(u) => {
                    if let Expression::NumericLiteral(n) = &u.argument {
                        let v = match u.operator {
                            oxc_ast::ast::UnaryOperator::UnaryNegation => -n.value,
                            _ => n.value,
                        };
                        match CanonicalF64::new(v) {
                            Some(cf) => self
                                .arena
                                .intern(TypeNode::Literal(LiteralValue::Number(cf))),
                            None => self
                                .arena
                                .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
                        }
                    } else if let Expression::BigIntLiteral(b) = &u.argument {
                        let raw = b.raw.as_ref().map_or("", |r| r.as_str());
                        let norm = match u.operator {
                            oxc_ast::ast::UnaryOperator::UnaryNegation => {
                                normalize_bigint_literal(&format!("-{raw}"))
                            }
                            _ => normalize_bigint_literal(raw),
                        };
                        match norm {
                            Some(dec) => self
                                .arena
                                .intern(TypeNode::Literal(LiteralValue::BigInt(dec.into()))),
                            None => self
                                .arena
                                .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
                        }
                    } else {
                        self.arena
                            .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct))
                    }
                }
                oxc_ast::ast::TSLiteral::TemplateLiteral(t)
                    if t.expressions.is_empty() && t.quasis.len() == 1 =>
                {
                    let s = t.quasis[0]
                        .value
                        .cooked
                        .as_ref()
                        .and_then(|c| c.as_str())
                        .unwrap_or("");
                    self.arena
                        .intern(TypeNode::Literal(LiteralValue::String(s.into())))
                }
                _ => self
                    .arena
                    .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
            },
            TSType::TSParenthesizedType(p) => self.lower_ts_type(&p.type_annotation),
            TSType::TSArrayType(arr) => {
                let elem = self.lower_ts_type(&arr.element_type);
                self.arena.intern(TypeNode::Array {
                    elem,
                    readonly: false,
                })
            }
            TSType::TSTypeOperatorType(op) => {
                if matches!(op.operator, oxc_ast::ast::TSTypeOperatorOperator::Readonly) {
                    let inner = self.lower_ts_type(&op.type_annotation);
                    match self.arena.get(inner).clone() {
                        TypeNode::Array { elem, .. } => self.arena.intern(TypeNode::Array {
                            elem,
                            readonly: true,
                        }),
                        TypeNode::Tuple(mut t) => {
                            t.readonly = true;
                            self.arena.intern(TypeNode::Tuple(t))
                        }
                        _ => inner,
                    }
                } else {
                    // P1-4: `keyof X` / `unique symbol` MUST fail closed to Poison rather than returning `X`!
                    self.arena
                        .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct))
                }
            }
            TSType::TSTupleType(tup) => {
                let mut prefix = Vec::new();
                let mut rest = None;
                let mut suffix = Vec::new();
                for el in &tup.element_types {
                    match el {
                        oxc_ast::ast::TSTupleElement::TSRestType(r) => {
                            let rty = self.lower_ts_type(&r.type_annotation);
                            rest = Some(rty);
                        }
                        oxc_ast::ast::TSTupleElement::TSOptionalType(o) => {
                            let ty = self.lower_ts_type(&o.type_annotation);
                            let item = TupleElem {
                                label: None,
                                ty,
                                optional: true,
                            };
                            if rest.is_some() {
                                suffix.push(item);
                            } else {
                                prefix.push(item);
                            }
                        }
                        oxc_ast::ast::TSTupleElement::TSNamedTupleMember(nm) => {
                            let ty = self.lower_ts_type(nm.element_type.to_ts_type());
                            let item = TupleElem {
                                label: Some(nm.label.name.as_str().into()),
                                ty,
                                optional: nm.optional,
                            };
                            if rest.is_some() {
                                suffix.push(item);
                            } else {
                                prefix.push(item);
                            }
                        }
                        other => {
                            let ty = self.lower_ts_type(other.to_ts_type());
                            let item = TupleElem {
                                label: None,
                                ty,
                                optional: false,
                            };
                            if rest.is_some() {
                                suffix.push(item);
                            } else {
                                prefix.push(item);
                            }
                        }
                    }
                }
                self.arena.intern(TypeNode::Tuple(TupleShape {
                    prefix: prefix.into_boxed_slice(),
                    rest,
                    suffix: suffix.into_boxed_slice(),
                    readonly: false,
                }))
            }
            TSType::TSUnionType(u) => {
                let members: Vec<TypeId> = u.types.iter().map(|t| self.lower_ts_type(t)).collect();
                self.arena.union(members)
            }
            TSType::TSIntersectionType(i) => {
                let members: Vec<TypeId> = i.types.iter().map(|t| self.lower_ts_type(t)).collect();
                self.arena.intersection(members)
            }
            TSType::TSTypeLiteral(lit) => self.lower_members(&lit.members),
            TSType::TSFunctionType(ft) => {
                let mut params = Vec::new();
                for p in &ft.params.items {
                    let pty = p
                        .type_annotation
                        .as_ref()
                        .map(|a| self.lower_ts_type(&a.type_annotation))
                        .unwrap_or_else(|| self.arena.unknown());
                    let pname = match &p.pattern {
                        BindingPattern::BindingIdentifier(id) => Some(id.name.as_str().into()),
                        _ => None,
                    };
                    params.push(ParamSpec {
                        name: pname,
                        ty: pty,
                        optional: p.optional,
                    });
                }
                let rest_param = ft.params.rest.as_ref().map(|r| {
                    r.type_annotation
                        .as_ref()
                        .map(|a| self.lower_ts_type(&a.type_annotation))
                        .unwrap_or_else(|| self.arena.unknown())
                });
                let ret = self.lower_ts_type(&ft.return_type.type_annotation);
                self.arena
                    .intern(TypeNode::Function(crate::stir::FunctionSig {
                        params: params.into_boxed_slice(),
                        rest_param,
                        ret,
                        is_async: false,
                    }))
            }
            TSType::TSTypeReference(tr) => {
                let name = match &tr.type_name {
                    TSTypeName::IdentifierReference(id) => id.name.as_str(),
                    // Fail closed on namespace-qualified names (`L.Dup`) so we never silently
                    // resolve to an unrelated local `Dup` in the current file!
                    _ => {
                        return self
                            .arena
                            .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct));
                    }
                };
                let args: Vec<&TSType<'_>> = tr
                    .type_arguments
                    .as_ref()
                    .map(|ta| ta.params.iter().collect())
                    .unwrap_or_default();

                match name {
                    "Date" => self.arena.intern(TypeNode::Builtin(BuiltinType::Date)),
                    "RegExp" => self.arena.intern(TypeNode::Builtin(BuiltinType::RegExp)),
                    "Uint8Array" => self
                        .arena
                        .intern(TypeNode::Builtin(BuiltinType::Uint8Array)),
                    "ArrayBuffer" => self
                        .arena
                        .intern(TypeNode::Builtin(BuiltinType::ArrayBuffer)),
                    "URL" => self.arena.intern(TypeNode::Builtin(BuiltinType::Url)),
                    "Error" => self.arena.intern(TypeNode::Builtin(BuiltinType::Error)),
                    "Map" => {
                        let key = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        let value = args
                            .get(1)
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena
                            .intern(TypeNode::Builtin(BuiltinType::Map { key, value }))
                    }
                    "Set" => {
                        let elem = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena
                            .intern(TypeNode::Builtin(BuiltinType::Set { elem }))
                    }
                    "Array" => {
                        let elem = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena.intern(TypeNode::Array {
                            elem,
                            readonly: false,
                        })
                    }
                    "ReadonlyArray" => {
                        let elem = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena.intern(TypeNode::Array {
                            elem,
                            readonly: true,
                        })
                    }
                    "Promise" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena.intern(TypeNode::Promise(inner))
                    }
                    "Record" => {
                        let vty = args
                            .get(1)
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena.intern(TypeNode::Object(ObjectShape {
                            props: Box::new([]),
                            string_index: Some(vty),
                            number_index: None,
                            exact: false,
                        }))
                    }
                    "Secret" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.prim(PrimitiveKind::String));
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::Secret(inner)))
                    }
                    "SecretRef" => {
                        let key = args
                            .first()
                            .and_then(|t| match t {
                                TSType::TSLiteralType(l) => match &l.literal {
                                    oxc_ast::ast::TSLiteral::StringLiteral(s) => {
                                        s.value.as_str().map(str::to_owned)
                                    }
                                    _ => None,
                                },
                                _ => None,
                            })
                            .unwrap_or_else(|| "SecretRef".to_owned());
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::SecretRef(key.into())))
                    }
                    "Redacted" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.prim(PrimitiveKind::String));
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::Redacted(inner)))
                    }
                    "InternalDurableRef" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::InternalDurableRef(inner)))
                    }
                    "SealedRef" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::SealedRef(inner)))
                    }
                    "DurableDisposable" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        self.arena
                            .intern(TypeNode::Brand(BrandedType::DurableDisposable(inner)))
                    }
                    "Brand" => {
                        let inner = args
                            .first()
                            .map(|t| self.lower_ts_type(t))
                            .unwrap_or_else(|| self.arena.unknown());
                        let tag = args.get(1).and_then(|t| match t {
                            TSType::TSLiteralType(l) => match &l.literal {
                                oxc_ast::ast::TSLiteral::StringLiteral(s) => {
                                    s.value.as_str().map(str::to_owned)
                                }
                                _ => None,
                            },
                            _ => None,
                        });
                        match tag {
                            Some(t) if !t.is_empty() => {
                                self.arena.intern(TypeNode::Brand(BrandedType::Nominal {
                                    brand_id: t.into(),
                                    inner,
                                }))
                            }
                            _ => self
                                .arena
                                .intern(TypeNode::Poison(PoisonReason::InvalidTypeArgument)),
                        }
                    }
                    other => {
                        if let Some(&tid) = self.named.get(other) {
                            if !args.is_empty() {
                                // Generic instantiation of user type without TypeOracle fails closed to Poison.
                                self.arena
                                    .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct))
                            } else {
                                tid
                            }
                        } else {
                            // Fail closed (ADR-0003/0018): unresolved symbols, generics like `Partial<T>`,
                            // cross-file unprovided types MUST become Poison, NEVER `unknown`!
                            self.arena
                                .intern(TypeNode::Poison(PoisonReason::UnresolvedSymbol))
                        }
                    }
                }
            }
            _ => self
                .arena
                .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
        }
    }

    fn lower_members(&mut self, members: &[oxc_ast::ast::TSSignature<'_>]) -> TypeId {
        let mut props = Vec::new();
        let mut string_index = None;
        let mut number_index = None;
        for m in members {
            match m {
                oxc_ast::ast::TSSignature::TSPropertySignature(ps) => {
                    if let Some(name) = prop_key_name(&ps.key) {
                        let ty = ps
                            .type_annotation
                            .as_ref()
                            .map(|a| self.lower_ts_type(&a.type_annotation))
                            .unwrap_or_else(|| self.arena.unknown());
                        props.push(PropSpec {
                            name: name.into(),
                            ty,
                            required: !ps.optional,
                            readonly: ps.readonly,
                        });
                    }
                }
                oxc_ast::ast::TSSignature::TSIndexSignature(ix) => {
                    let vty = self.lower_ts_type(&ix.type_annotation.type_annotation);
                    let is_num = matches!(
                        ix.parameter.type_annotation.type_annotation,
                        TSType::TSNumberKeyword(_)
                    );
                    if is_num {
                        number_index = Some(vty);
                    } else {
                        string_index = Some(vty);
                    }
                }
                _ => {}
            }
        }
        props.sort_by(|a, b| a.name.as_bytes().cmp(b.name.as_bytes()));
        props.dedup_by(|a, b| a.name == b.name);
        self.arena.intern(TypeNode::Object(ObjectShape {
            props: props.into_boxed_slice(),
            string_index,
            number_index,
            exact: false,
        }))
    }
}

struct EventCollector<'a, 't> {
    ctx: OpCtx<'a>,
    types: &'a mut TypeLowering<'t>,
    events: Vec<(Option<String>, TypeId)>,
}

impl<'a> Visit<'a> for EventCollector<'_, '_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if durable_call_name(call, self.ctx) == Some("waitEvent") {
            // waitEvent<T>(checkpointLabel, eventName, options)
            let name = call
                .arguments
                .get(1)
                .and_then(|a| a.as_expression())
                .and_then(str_lit);
            let payload = call
                .type_arguments
                .as_ref()
                .and_then(|t| t.params.first())
                .map(|ty| self.types.lower_ts_type(ty))
                .unwrap_or_else(|| self.types.arena.unknown());
            self.events.push((name, payload));
        }
        walk::walk_call_expression(self, call);
    }
}

fn rpc_signature<'a>(
    member: &'a ObjectPropertyKind<'a>,
) -> Option<(&'a FormalParameters<'a>, Option<&'a TSTypeAnnotation<'a>>)> {
    match member {
        ObjectPropertyKind::MethodProperty(m) => {
            Some((&m.value.params, m.value.return_type.as_deref()))
        }
        ObjectPropertyKind::ObjectProperty(p) => match p.value.get_inner_expression() {
            Expression::ArrowFunctionExpression(f) => Some((&f.params, f.return_type.as_deref())),
            Expression::FunctionExpression(f) => Some((&f.params, f.return_type.as_deref())),
            _ => None,
        },
        _ => None,
    }
}

#[derive(Default)]
struct WireContracts {
    rpc: Map<String, Value>,
    events: Map<String, Value>,
    types: BTreeMap<String, Value>,
    roots: Vec<String>,
    diagnostics: Vec<Value>,
}

impl WireContracts {
    fn register(&mut self, arena: &TypeArena, ty: TypeId) -> String {
        let canon = canonicalize_stir(arena, ty);
        let hash = canon.root_hash.to_prefixed_hex();
        self.types.extend(canon.registry);
        self.roots.push(hash.clone());
        hash
    }

    fn event(&mut self, module: &str, name: Option<String>, arena: &TypeArena, payload: TypeId) {
        let Some(name) = name.filter(|s| sanitize_symbol_name(s) == *s) else {
            self.diagnostics.push(json!({"code":"PREMIER_E104", "message":format!("{module}: types.lock requires a static waitEvent event name valid as a lockfile symbol")}));
            return;
        };
        let hash = self.register(arena, payload);
        if let Some(previous) = self.events.get(&name) {
            if previous["payloadTypeHash"] != hash {
                self.diagnostics.push(json!({"code":"PREMIER_E403", "message":format!("{module}: event `{name}` has conflicting payload contracts")}));
            }
            return;
        }
        // waitEvent declares an internal delivery contract only. It cannot grant
        // permission to deliver the event from a principal or webhook.
        self.events.insert(
            name,
            json!({"module":module, "payloadTypeHash":hash, "source":"internal"}),
        );
    }

    fn cell(
        &mut self,
        module: &str,
        cell: &str,
        call: &CallExpression<'_>,
        types: &mut TypeLowering<'_>,
    ) {
        let Some(Expression::ObjectExpression(def)) = call
            .arguments
            .get(1)
            .and_then(|a| a.as_expression())
            .map(Expression::get_inner_expression)
        else {
            return;
        };
        let default_auth = call
            .arguments
            .first()
            .and_then(|a| a.as_expression())
            .and_then(|e| match e.get_inner_expression() {
                Expression::ObjectExpression(cfg) => obj_prop(cfg, "auth"),
                _ => None,
            });
        // Same object surfaces as ModuleEffectVisitor::check_premier_cell_call.
        for group in ["rpc", "methods", "public"] {
            let Some(group_expr) = obj_prop(def, group) else {
                continue;
            };
            let Expression::ObjectExpression(methods) = group_expr.get_inner_expression() else {
                self.diagnostics.push(json!({"code":"PREMIER_E104", "message":format!("{module}: types.lock requires inline {cell}.{group} declarations")}));
                continue;
            };
            for member in &methods.properties {
                let (key, desc) = match member {
                    ObjectPropertyKind::ObjectProperty(m) => (
                        &m.key,
                        match m.value.get_inner_expression() {
                            Expression::ObjectExpression(d) => Some(d),
                            _ => None,
                        },
                    ),
                    ObjectPropertyKind::MethodProperty(m) => (&m.key, None),
                    _ => {
                        self.diagnostics.push(json!({"code":"PREMIER_E104", "message":format!("{module}: cannot lock a spread in {cell}.{group}")}));
                        continue;
                    }
                };
                let Some(name) = prop_key_name(key)
                    .map(|n| format!("{cell}.{n}"))
                    .filter(|n| sanitize_symbol_name(n) == *n)
                else {
                    self.diagnostics.push(json!({"code":"PREMIER_E104", "message":format!("{module}: cannot lock a dynamic or invalid RPC name in {cell}.{group}")}));
                    continue;
                };
                let auth = desc
                    .and_then(|d| obj_prop(d, "auth"))
                    .or(default_auth)
                    .and_then(str_lit);
                let Some(mode) = auth.filter(|s| {
                    matches!(
                        s.as_str(),
                        "public"
                            | "authenticated"
                            | "tenant"
                            | "internal"
                            | "service"
                            | "capability"
                    )
                }) else {
                    self.diagnostics.push(json!({"code":"PREMIER_E306", "message":format!("RPC `{name}` requires a static auth mode for types.lock")}));
                    continue;
                };
                let handler = match desc {
                    Some(d) => d.properties.iter().find(|p| match p {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            p.key.is_specific_static_name("handler")
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            m.key.is_specific_static_name("handler")
                        }
                        _ => false,
                    }),
                    None => Some(member),
                };
                let Some((params, ret)) = handler.and_then(rpc_signature) else {
                    self.diagnostics.push(json!({"code":"PREMIER_E104", "message":format!("RPC `{name}` requires an inline handler for types.lock")}));
                    continue;
                };
                let mut lower = |ann: Option<&TSTypeAnnotation<'_>>| {
                    ann.map(|a| types.lower_ts_type(&a.type_annotation))
                        .unwrap_or_else(|| {
                            types
                                .arena
                                .intern(TypeNode::Poison(PoisonReason::UnresolvedSymbol))
                        })
                };
                let prefix = params
                    .items
                    .iter()
                    .map(|p| TupleElem {
                        label: None,
                        ty: lower(p.type_annotation.as_deref()),
                        optional: p.optional || p.initializer.is_some(),
                    })
                    .collect::<Vec<_>>();
                let rest_param = params
                    .rest
                    .as_ref()
                    .map(|r| lower(r.type_annotation.as_deref()));
                let mut result = lower(ret);
                let rest = rest_param.map(|ty| match types.arena.get(ty) {
                    TypeNode::Array { elem, .. } => *elem,
                    _ => types
                        .arena
                        .intern(TypeNode::Poison(PoisonReason::UnsupportedConstruct)),
                });
                if let TypeNode::Promise(inner) = types.arena.get(result) {
                    result = *inner;
                }
                let tuple = types.arena.intern(TypeNode::Tuple(TupleShape {
                    prefix: prefix.into_boxed_slice(),
                    rest,
                    suffix: Box::new([]),
                    readonly: false,
                }));
                let errors = types.arena.never();
                let params_hash = self.register(types.arena, tuple);
                let return_hash = self.register(types.arena, result);
                let error_hash = self.register(types.arena, errors);
                let contract = domain_hash(
                    "rpc1",
                    &serde_json::to_string(&(
                        &name,
                        &mode,
                        &params_hash,
                        &return_hash,
                        &error_hash,
                    ))
                    .unwrap(),
                );
                let entry = json!({
                    "module":module,
                    "authScope":{"mode":mode},
                    "method":{"contractHash":contract,"paramsHash":params_hash,"returnTypeHash":return_hash,"errorUnionHash":error_hash}
                });
                if self.rpc.insert(name.clone(), entry).is_some() {
                    self.diagnostics.push(json!({"code":"PREMIER_E403", "message":format!("Duplicate RPC contract `{name}`")}));
                }
            }
        }
    }
}

/// Extract slot and parameter TypeScript annotations from a durable handler body.
struct HandlerTypeInfo {
    param_input_type: Option<TypeId>,
    return_type: Option<TypeId>,
    slot_types: HashMap<String, TypeId>,
}

fn extract_handler_types(handler: &Expression<'_>, tl: &mut TypeLowering<'_>) -> HandlerTypeInfo {
    let mut info = HandlerTypeInfo {
        param_input_type: None,
        return_type: None,
        slot_types: HashMap::new(),
    };
    let (params, ret_ann, body): (
        &oxc_ast::ast::FormalParameters<'_>,
        Option<&TSTypeAnnotation<'_>>,
        Option<&FunctionBody<'_>>,
    ) = match handler.get_inner_expression() {
        Expression::ArrowFunctionExpression(af) => (
            &af.params,
            af.return_type.as_deref(),
            match &af.body {
                ArrowFunctionBody::FunctionBody(b) => Some(b.as_ref()),
                _ => None,
            },
        ),
        Expression::FunctionExpression(fe) => {
            (&fe.params, fe.return_type.as_deref(), fe.body.as_deref())
        }
        _ => return info,
    };
    if let Some(p1) = params.items.get(1)
        && let Some(ann) = &p1.type_annotation
    {
        let tid = tl.lower_ts_type(&ann.type_annotation);
        info.param_input_type = Some(tid);
        if let BindingPattern::BindingIdentifier(id) = &p1.pattern {
            info.slot_types.insert(id.name.as_str().to_owned(), tid);
        }
    }
    if let Some(ra) = ret_ann {
        let mut rty = tl.lower_ts_type(&ra.type_annotation);
        // Unwrap `Promise<T>` on async durable handlers so `returnTypeHash` records `T`.
        if let TypeNode::Promise(inner) = tl.arena.get(rty).clone() {
            rty = inner;
        }
        info.return_type = Some(rty);
    }
    if let Some(b) = body {
        collect_var_types_in_stmts(&b.statements, tl, &mut info.slot_types);
    }
    info
}

fn collect_var_types_in_stmts(
    stmts: &[Statement<'_>],
    tl: &mut TypeLowering<'_>,
    out: &mut HashMap<String, TypeId>,
) {
    for stmt in stmts {
        match stmt {
            Statement::VariableDeclaration(vd) => collect_var_decl_types(vd, tl, out),
            Statement::BlockStatement(b) => collect_var_types_in_stmts(&b.body, tl, out),
            Statement::IfStatement(i) => {
                collect_var_types_in_stmts(std::slice::from_ref(&i.consequent), tl, out);
                if let Some(alt) = &i.alternate {
                    collect_var_types_in_stmts(std::slice::from_ref(alt), tl, out);
                }
            }
            Statement::ForStatement(f) => {
                if let Some(oxc_ast::ast::ForStatementInit::VariableDeclaration(vd)) = &f.init {
                    collect_var_decl_types(vd, tl, out);
                }
                collect_var_types_in_stmts(std::slice::from_ref(&f.body), tl, out);
            }
            Statement::ForOfStatement(f) => {
                if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) = &f.left {
                    collect_var_decl_types(vd, tl, out);
                }
                collect_var_types_in_stmts(std::slice::from_ref(&f.body), tl, out);
            }
            Statement::WhileStatement(w) => {
                collect_var_types_in_stmts(std::slice::from_ref(&w.body), tl, out);
            }
            Statement::TryStatement(t) => {
                collect_var_types_in_stmts(&t.block.body, tl, out);
                if let Some(h) = &t.handler {
                    collect_var_types_in_stmts(&h.body.body, tl, out);
                }
                if let Some(fin) = &t.finalizer {
                    collect_var_types_in_stmts(&fin.body, tl, out);
                }
            }
            _ => {}
        }
    }
}

fn collect_var_decl_types(
    vd: &VariableDeclaration<'_>,
    tl: &mut TypeLowering<'_>,
    out: &mut HashMap<String, TypeId>,
) {
    for decl in &vd.declarations {
        if let BindingPattern::BindingIdentifier(id) = &decl.id
            && let Some(ann) = &decl.type_annotation
        {
            let tid = tl.lower_ts_type(&ann.type_annotation);
            out.insert(id.name.as_str().to_owned(), tid);
        }
    }
}

fn map_sqlite_type(dt: &DataType) -> (&'static str, PrimitiveKind) {
    match dt {
        DataType::Int(_)
        | DataType::Integer(_)
        | DataType::BigInt(_)
        | DataType::SmallInt(_)
        | DataType::TinyInt(_)
        | DataType::MediumInt(_)
        | DataType::Boolean => ("INTEGER", PrimitiveKind::Number),
        DataType::Real | DataType::Float(_) | DataType::Double(_) | DataType::DoublePrecision => {
            ("REAL", PrimitiveKind::Number)
        }
        DataType::Blob(_) | DataType::Bytea | DataType::Binary(_) | DataType::Varbinary(_) => {
            ("BLOB", PrimitiveKind::String)
        }
        DataType::Numeric(_) | DataType::Decimal(_) => ("NUMERIC", PrimitiveKind::Number),
        _ => ("TEXT", PrimitiveKind::String),
    }
}

fn extract_tables_from_sql(
    sql_text: &str,
    module_path: &str,
    arena: &mut TypeArena,
    types_reg: &mut BTreeMap<String, Value>,
    roots: &mut Vec<String>,
    tables_out: &mut Map<String, Value>,
) {
    if !sql_text.to_ascii_uppercase().contains("CREATE TABLE") {
        return;
    }
    let dialect = SQLiteDialect {};
    let Ok(stmts) = SqlParser::parse_sql(&dialect, sql_text) else {
        return;
    };
    for stmt in stmts {
        if let SqlStatement::CreateTable(ct) = stmt {
            let table_name = ct
                .name
                .0
                .last()
                .map(|id| {
                    id.to_string()
                        .trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']')
                        .to_owned()
                })
                .unwrap_or_default();
            if table_name.is_empty() || table_name.starts_with("_premier_") {
                continue;
            }
            let mut primary_key: Vec<String> = Vec::new();
            let mut cols_map = Map::new();
            let mut tenant_col: Option<String> = None;

            for col in &ct.columns {
                let col_name = col.name.value.clone();
                if col_name == "tenant_id" || col_name == "tenantId" {
                    tenant_col = Some(col_name.clone());
                }
                let (sqlite_type, prim) = map_sqlite_type(&col.data_type);
                let mut nullable = true;
                let mut has_default = false;
                let mut is_pk = false;
                for opt in &col.options {
                    match &opt.option {
                        ColumnOption::NotNull => nullable = false,
                        ColumnOption::Default(_) => has_default = true,
                        ColumnOption::PrimaryKey(_) => {
                            is_pk = true;
                            nullable = false;
                        }
                        _ => {}
                    }
                }
                if is_pk && !primary_key.contains(&col_name) {
                    primary_key.push(col_name.clone());
                }
                let tid = if sqlite_type == "BLOB" {
                    arena.intern(TypeNode::Builtin(BuiltinType::Uint8Array))
                } else {
                    arena.prim(prim)
                };
                let canon = canonicalize_stir(arena, tid);
                let th = canon.root_hash.to_prefixed_hex();
                types_reg.extend(canon.registry);
                roots.push(th.clone());

                let mut col_obj = Map::new();
                col_obj.insert("typeHash".into(), json!(th));
                col_obj.insert("sqliteType".into(), json!(sqlite_type));
                col_obj.insert("nullable".into(), json!(nullable));
                if has_default {
                    col_obj.insert("hasDefault".into(), json!(true));
                }
                cols_map.insert(col_name, Value::Object(col_obj));
            }
            for constraint in &ct.constraints {
                if let TableConstraint::PrimaryKey(pk) = constraint {
                    for c in &pk.columns {
                        let name = c
                            .column
                            .expr
                            .to_string()
                            .trim_matches(|ch| ch == '"' || ch == '`')
                            .to_owned();
                        if !primary_key.contains(&name) {
                            primary_key.push(name);
                        }
                    }
                }
            }
            if primary_key.is_empty()
                && let Some(first) = cols_map.keys().next()
            {
                primary_key.push(first.clone());
            }
            let mut tbl_obj = Map::new();
            tbl_obj.insert("module".into(), json!(module_path));
            tbl_obj.insert("primaryKey".into(), json!(primary_key));
            tbl_obj.insert("columns".into(), Value::Object(cols_map));
            tbl_obj.insert("tenantBound".into(), json!(tenant_col.is_some()));
            if let Some(tc) = tenant_col {
                tbl_obj.insert("tenantColumn".into(), json!(tc));
            }
            tables_out.insert(table_name, Value::Object(tbl_obj));
        }
    }
}

fn collect_sql_strings_in_expr(
    expr: &Expression<'_>,
    module_path: &str,
    arena: &mut TypeArena,
    types_reg: &mut BTreeMap<String, Value>,
    roots: &mut Vec<String>,
    tables_out: &mut Map<String, Value>,
) {
    match expr {
        Expression::StringLiteral(s) => {
            if let Some(txt) = s.value.as_str() {
                extract_tables_from_sql(txt, module_path, arena, types_reg, roots, tables_out);
            }
        }
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
            if let Some(txt) = t.quasis[0].value.cooked.as_ref().and_then(|c| c.as_str()) {
                extract_tables_from_sql(txt, module_path, arena, types_reg, roots, tables_out);
            }
        }
        Expression::ArrayExpression(arr) => {
            for el in &arr.elements {
                if let Some(e) = el.as_expression() {
                    collect_sql_strings_in_expr(
                        e,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
        }
        Expression::ObjectExpression(obj) => {
            for p in &obj.properties {
                if let ObjectPropertyKind::ObjectProperty(op) = p {
                    collect_sql_strings_in_expr(
                        &op.value,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
        }
        Expression::CallExpression(call) => {
            for a in &call.arguments {
                if let Some(e) = a.as_expression() {
                    collect_sql_strings_in_expr(
                        e,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
        }
        Expression::ArrowFunctionExpression(af) => match &af.body {
            ArrowFunctionBody::FunctionBody(b) => {
                collect_sql_strings_in_stmts(
                    &b.statements,
                    module_path,
                    arena,
                    types_reg,
                    roots,
                    tables_out,
                );
            }
            other => {
                if let Some(e) = other.as_expression() {
                    collect_sql_strings_in_expr(
                        e,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
        },
        Expression::FunctionExpression(fe) => {
            if let Some(b) = &fe.body {
                collect_sql_strings_in_stmts(
                    &b.statements,
                    module_path,
                    arena,
                    types_reg,
                    roots,
                    tables_out,
                );
            }
        }
        _ => {}
    }
}

fn collect_sql_strings_in_stmts(
    stmts: &[Statement<'_>],
    module_path: &str,
    arena: &mut TypeArena,
    types_reg: &mut BTreeMap<String, Value>,
    roots: &mut Vec<String>,
    tables_out: &mut Map<String, Value>,
) {
    for stmt in stmts {
        match stmt {
            Statement::VariableDeclaration(vd) => {
                for decl in &vd.declarations {
                    if let Some(init) = &decl.init {
                        collect_sql_strings_in_expr(
                            init,
                            module_path,
                            arena,
                            types_reg,
                            roots,
                            tables_out,
                        );
                    }
                }
            }
            Statement::ExpressionStatement(es) => {
                collect_sql_strings_in_expr(
                    &es.expression,
                    module_path,
                    arena,
                    types_reg,
                    roots,
                    tables_out,
                );
            }
            Statement::ReturnStatement(rs) => {
                if let Some(arg) = &rs.argument {
                    collect_sql_strings_in_expr(
                        arg,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
            Statement::BlockStatement(b) => {
                collect_sql_strings_in_stmts(
                    &b.body,
                    module_path,
                    arena,
                    types_reg,
                    roots,
                    tables_out,
                );
            }
            Statement::FunctionDeclaration(fd) => {
                if let Some(b) = &fd.body {
                    collect_sql_strings_in_stmts(
                        &b.statements,
                        module_path,
                        arena,
                        types_reg,
                        roots,
                        tables_out,
                    );
                }
            }
            _ => {}
        }
    }
}

/// Generate a strictly canonical, schema-valid `types.lock` v1 document from TypeScript source files.
pub fn generate_lockfile(files: &[LockSourceFile]) -> Result<GeneratedLockfile, LockError> {
    generate_lockfile_with_oracle(files, None)
}

/// For project builds, consume the same module graph and semantic snapshot as check/compile.
/// Imported declaration files participate in type resolution, never as application entrypoints.
pub fn generate_lockfile_with_oracle(
    files: &[LockSourceFile],
    oracle: Option<&premier_analyzer::ProjectTypeOracle>,
) -> Result<GeneratedLockfile, LockError> {
    let mut arena = TypeArena::new();
    let mut types_reg: BTreeMap<String, Value> = BTreeMap::new();
    let mut reachable_roots: Vec<String> = Vec::new();
    let mut workflows_out = Map::new();
    let mut cells_out = Map::new();
    let mut contracts = WireContracts::default();
    let mut tables_out = Map::new();
    let mut errors_out = Map::new();
    let mut migrations_out: Vec<Value> = Vec::new();
    let mut schedules_out = Map::new();
    let mut limiters_out = Map::new();
    let mut diagnostics: Vec<Value> = Vec::new();

    // Sort files by normalized POSIX path for 100% deterministic output.
    let mut entries: Vec<_> = files.iter().collect();
    entries.sort_by_cached_key(|entry| normalize_posix_path(&entry.module_path));
    let mut sorted_files: Vec<LockSourceFile> = entries
        .iter()
        .map(|f| LockSourceFile {
            module_path: normalize_posix_path(&f.module_path),
            source: f.source.clone(),
        })
        .collect();
    let entry_count = sorted_files.len();
    let mut disk_files = Vec::new();
    let mut positions = HashMap::new();
    if let Some(oracle) = oracle {
        for (index, entry) in entries.iter().enumerate() {
            let absolute = std::path::absolute(&entry.module_path)
                .map_err(|err| LockError::TypeOracle(err.to_string()))?;
            positions.insert(absolute.clone(), index);
            disk_files.push(absolute);
        }
        let mut dependencies = std::collections::BTreeSet::new();
        for path in &disk_files {
            dependencies.extend(
                oracle
                    .indexed_dependencies(path)
                    .map_err(|err| LockError::TypeOracle(err.to_string()))?,
            );
        }
        for path in dependencies {
            if positions.contains_key(&path) {
                continue;
            }
            let source = std::fs::read_to_string(&path)
                .map_err(|err| LockError::TypeOracle(err.to_string()))?;
            positions.insert(path.clone(), sorted_files.len());
            sorted_files.push(LockSourceFile {
                module_path: path.to_string_lossy().into_owned(),
                source,
            });
            disk_files.push(path);
        }
    }

    let register_type = |arena: &TypeArena,
                         tid: TypeId,
                         types_reg: &mut BTreeMap<String, Value>,
                         roots: &mut Vec<String>|
     -> String {
        let canon = canonicalize_stir(arena, tid);
        let h = canon.root_hash.to_prefixed_hex();
        types_reg.extend(canon.registry);
        roots.push(h.clone());
        h
    };

    // Parse all source files into one shared arena so cross-file imports & forward references resolve cleanly!
    let shared_allocator = Allocator::default();
    let mut parsed_files = Vec::with_capacity(sorted_files.len());
    for file in &sorted_files {
        let source_type = SourceType::ts().with_jsx(file.module_path.ends_with(".tsx"));
        let parsed = Parser::new(&shared_allocator, &file.source, source_type).parse();
        parsed_files.push(parsed);
    }

    // P1-3: Scope top-level `interface` / `type` declarations PER FILE (never colliding across files!),
    // merge same-file interface declarations, and resolve explicit `import { T } from "./..."` links!
    let mut file_named: Vec<HashMap<String, TypeId>> = vec![HashMap::new(); sorted_files.len()];
    let mut file_exports: Vec<HashMap<String, TypeId>> = vec![HashMap::new(); sorted_files.len()];
    let mut file_interfaces: Vec<Vec<&TSInterfaceDeclaration<'_>>> =
        vec![Vec::new(); sorted_files.len()];
    let mut file_aliases: Vec<Vec<&TSTypeAliasDeclaration<'_>>> =
        vec![Vec::new(); sorted_files.len()];

    for (idx, parsed) in parsed_files.iter().enumerate() {
        for stmt in &parsed.program.body {
            match stmt {
                Statement::TSTypeAliasDeclaration(ta) => {
                    let name = ta.id.name.as_str().to_owned();
                    file_named[idx]
                        .entry(name)
                        .or_insert_with(|| arena.alloc_placeholder());
                    file_aliases[idx].push(ta.as_ref());
                }
                Statement::TSInterfaceDeclaration(iface) => {
                    let name = iface.id.name.as_str().to_owned();
                    file_named[idx]
                        .entry(name)
                        .or_insert_with(|| arena.alloc_placeholder());
                    file_interfaces[idx].push(iface.as_ref());
                }
                Statement::ExportDeclaration(exp) => match &exp.declaration {
                    Declaration::TSTypeAliasDeclaration(ta) => {
                        let name = ta.id.name.as_str().to_owned();
                        let ph = *file_named[idx]
                            .entry(name.clone())
                            .or_insert_with(|| arena.alloc_placeholder());
                        file_exports[idx].insert(name, ph);
                        file_aliases[idx].push(ta.as_ref());
                    }
                    Declaration::TSInterfaceDeclaration(iface) => {
                        let name = iface.id.name.as_str().to_owned();
                        let ph = *file_named[idx]
                            .entry(name.clone())
                            .or_insert_with(|| arena.alloc_placeholder());
                        file_exports[idx].insert(name, ph);
                        file_interfaces[idx].push(iface.as_ref());
                    }
                    _ => {}
                },
                _ => {}
            }
        }
    }

    // Resolve relative cross-file `import { Foo, Bar as Baz } from "./types.ts"` into each file's `file_named`.
    let resolve_import_target = |from_mod: &str, spec: &str| -> Option<usize> {
        if !spec.starts_with('.') {
            return None;
        }
        let base_dir = match from_mod.rfind('/') {
            Some(pos) => &from_mod[..pos],
            None => "",
        };
        let mut parts: Vec<&str> = if base_dir.is_empty() {
            Vec::new()
        } else {
            base_dir.split('/').collect()
        };
        for seg in spec.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                other => parts.push(other),
            }
        }
        let joined = parts.join("/");
        let candidates = [
            joined.clone(),
            format!("{joined}.ts"),
            format!("{joined}.tsx"),
            format!("{joined}/index.ts"),
        ];
        sorted_files
            .iter()
            .position(|f| candidates.contains(&f.module_path))
    };

    for (idx, parsed) in parsed_files.iter().enumerate() {
        for stmt in &parsed.program.body {
            if let Statement::ImportDeclaration(imp) = stmt
                && let Some(src) = imp.source.value.as_str()
                && let Some(specifiers) = &imp.specifiers
            {
                let target_idx = resolve_import_target(&sorted_files[idx].module_path, src);
                for sp in specifiers {
                    if let oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(named_sp) = sp
                    {
                        let imported = named_sp.imported.name().as_str();
                        let local = named_sp.local.name.as_str().to_owned();
                        if let Some(oracle) = oracle
                            && !src.starts_with("@premierdev/")
                            && let Some(decl) = oracle
                                .semantic_import(&disk_files[idx], named_sp.local.span)
                                .map_err(|err| LockError::TypeOracle(err.to_string()))?
                            && let Some(&origin) = positions.get(&decl.file)
                            && let Some(&tid) = file_named[origin].get(&decl.name)
                        {
                            file_named[idx].entry(local).or_insert(tid);
                        } else if let Some(target_idx) = target_idx
                            && let Some(&tid) = file_exports[target_idx].get(imported)
                        {
                            file_named[idx].entry(local).or_insert(tid);
                        }
                    }
                }
            }
        }
    }

    // Pass 2a: Lower & merge all same-file interface bodies + track `extends` heritage clauses (P1-2 & P1-3).
    // Own members are lowered first; then `extends` clauses are resolved to fixpoint so `A extends B extends C`
    // works in any declaration order and across imported files!
    type InterfaceShape = (usize, String, TypeId, ObjectShape, Vec<Option<TypeId>>);
    let mut iface_own_shapes: Vec<InterfaceShape> = Vec::new();
    for idx in 0..sorted_files.len() {
        let mut grouped: BTreeMap<String, Vec<&TSInterfaceDeclaration<'_>>> = BTreeMap::new();
        for &iface in &file_interfaces[idx] {
            grouped
                .entry(iface.id.name.as_str().to_owned())
                .or_default()
                .push(iface);
        }
        let mut tl = TypeLowering::new(&mut arena);
        tl.named = file_named[idx].clone();
        for (name, decls) in grouped {
            let mut merged_props: BTreeMap<String, PropSpec> = BTreeMap::new();
            let mut string_index = None;
            let mut number_index = None;
            let mut bases: Vec<Option<TypeId>> = Vec::new();
            for iface in decls {
                for ext in &iface.extends {
                    if ext.type_arguments.is_some() {
                        bases.push(None); // Generic heritage fails closed to Poison
                    } else if let TSTypeName::IdentifierReference(id) = &ext.type_name {
                        bases.push(tl.named.get(id.name.as_str()).copied());
                    } else {
                        bases.push(None);
                    }
                }
                let part_tid = tl.lower_members(&iface.body.body);
                if let TypeNode::Object(obj) = tl.arena.get(part_tid).clone() {
                    for p in obj.props.into_vec() {
                        merged_props.insert(p.name.to_string(), p);
                    }
                    if obj.string_index.is_some() {
                        string_index = obj.string_index;
                    }
                    if obj.number_index.is_some() {
                        number_index = obj.number_index;
                    }
                }
            }
            let own_shape = ObjectShape {
                props: merged_props
                    .into_values()
                    .collect::<Vec<_>>()
                    .into_boxed_slice(),
                string_index,
                number_index,
                exact: false,
            };
            let ph = tl.named[&name];
            if bases.is_empty() {
                tl.arena.patch(ph, TypeNode::Object(own_shape));
            } else {
                iface_own_shapes.push((idx, name, ph, own_shape, bases));
            }
        }
    }

    // Fixpoint over `interface X extends Base` chains: merge inherited properties/index signatures!
    let max_rounds = iface_own_shapes.len() + 1;
    let mut resolved_iface = vec![false; iface_own_shapes.len()];
    for _ in 0..max_rounds {
        let mut progressed = false;
        for (i, (_, _, ph, own_shape, bases)) in iface_own_shapes.iter().enumerate() {
            if resolved_iface[i] {
                continue;
            }
            let mut any_poison = false;
            let mut any_pending = false;
            let mut merged_props: BTreeMap<String, PropSpec> = BTreeMap::new();
            let mut string_index = None;
            let mut number_index = None;
            for base_opt in bases {
                let Some(base_tid) = *base_opt else {
                    any_poison = true;
                    break;
                };
                if arena.is_placeholder(base_tid) {
                    any_pending = true;
                    break;
                }
                match arena.get(base_tid).clone() {
                    TypeNode::Object(base_obj) => {
                        for p in base_obj.props.into_vec() {
                            merged_props.insert(p.name.to_string(), p);
                        }
                        if base_obj.string_index.is_some() {
                            string_index = base_obj.string_index;
                        }
                        if base_obj.number_index.is_some() {
                            number_index = base_obj.number_index;
                        }
                    }
                    _ => {
                        any_poison = true;
                        break;
                    }
                }
            }
            if any_poison {
                arena.patch(*ph, TypeNode::Poison(PoisonReason::UnresolvedSymbol));
                resolved_iface[i] = true;
                progressed = true;
            } else if !any_pending {
                for p in own_shape.props.iter() {
                    merged_props.insert(p.name.to_string(), p.clone());
                }
                if own_shape.string_index.is_some() {
                    string_index = own_shape.string_index;
                }
                if own_shape.number_index.is_some() {
                    number_index = own_shape.number_index;
                }
                arena.patch(
                    *ph,
                    TypeNode::Object(ObjectShape {
                        props: merged_props
                            .into_values()
                            .collect::<Vec<_>>()
                            .into_boxed_slice(),
                        string_index,
                        number_index,
                        exact: false,
                    }),
                );
                resolved_iface[i] = true;
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }
    // Any remaining unresolved heritage cycle stays Poison(CircularAlias) and fails closed.
    for (i, (_, _, ph, _, _)) in iface_own_shapes.iter().enumerate() {
        if !resolved_iface[i] {
            arena.patch(*ph, TypeNode::Poison(PoisonReason::CircularAlias));
        }
    }

    // Pass 2b: Lower non-direct `type` aliases per file, then resolve direct alias chains (`type A = B`) to fixpoint.
    let mut direct_aliases: Vec<(TypeId, TypeId)> = Vec::new();
    for idx in 0..sorted_files.len() {
        let mut tl = TypeLowering::new(&mut arena);
        tl.named = file_named[idx].clone();
        for &ta in &file_aliases[idx] {
            let name = ta.id.name.as_str().to_owned();
            if let TSType::TSTypeReference(tr) = &ta.type_annotation
                && tr.type_arguments.is_none()
                && let TSTypeName::IdentifierReference(id) = &tr.type_name
                && let Some(&target_tid) = tl.named.get(id.name.as_str())
            {
                direct_aliases.push((tl.named[&name], target_tid));
                continue;
            }
            tl.resolving.insert(name.clone());
            let body_tid = tl.lower_ts_type(&ta.type_annotation);
            tl.resolving.remove(&name);
            let ph = tl.named[&name];
            let node = tl.arena.get(body_tid).clone();
            tl.arena.patch(ph, node);
        }
    }
    for _ in 0..=direct_aliases.len() {
        let mut changed = false;
        for &(alias_ph, target_tid) in &direct_aliases {
            if !arena.is_placeholder(target_tid) {
                let target_node = arena.get(target_tid).clone();
                if arena.is_placeholder(alias_ph) || *arena.get(alias_ph) != target_node {
                    arena.patch(alias_ph, target_node);
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    for &(alias_ph, _) in &direct_aliases {
        if arena.is_placeholder(alias_ph) {
            arena.patch(alias_ph, TypeNode::Poison(PoisonReason::CircularAlias));
        }
    }

    let mut tl = TypeLowering::new(&mut arena);

    for (file_idx, (file, parsed)) in sorted_files
        .iter()
        .zip(parsed_files.iter())
        .take(entry_count)
        .enumerate()
    {
        tl.named = file_named[file_idx].clone();
        let cfg = if let Some(oracle) = oracle {
            let cfg = premier_ir::build_cfg_module_with_oracle(
                &disk_files[file_idx].to_string_lossy(),
                &file.source,
                oracle,
                premier_analyzer::EffectCheckOptions {
                    strict_unknown: true,
                },
            );
            diagnostics.extend(
                oracle
                    .semantic_diagnostics(&disk_files[file_idx])
                    .map_err(|err| LockError::TypeOracle(err.to_string()))?,
            );
            diagnostics.extend(cfg.diagnostics.iter().map(|d| json!(d)));
            cfg
        } else {
            build_cfg_module(&file.module_path, &file.source)
        };
        let mut has_cell = false;
        let semantic = SemanticBuilder::new().build(&parsed.program);

        // Pass 3: Collect premier.* declarations + handler type annotations + SQLite CREATE TABLE DDL.
        let mut durable_handler_types: HashMap<String, HandlerTypeInfo> = HashMap::new();
        let mut durable_jurisdictions: HashMap<String, String> = HashMap::new();
        let mut var_decls: Vec<&VariableDeclaration<'_>> = Vec::new();
        for stmt in &parsed.program.body {
            match stmt {
                Statement::VariableDeclaration(vd) => var_decls.push(vd.as_ref()),
                Statement::ExportDeclaration(e) => match &e.declaration {
                    Declaration::VariableDeclaration(vd) => var_decls.push(vd.as_ref()),
                    Declaration::FunctionDeclaration(fd) => {
                        if let Some(b) = &fd.body {
                            collect_sql_strings_in_stmts(
                                &b.statements,
                                &file.module_path,
                                tl.arena,
                                &mut types_reg,
                                &mut reachable_roots,
                                &mut tables_out,
                            );
                        }
                    }
                    _ => {}
                },
                Statement::FunctionDeclaration(fd) => {
                    if let Some(b) = &fd.body {
                        collect_sql_strings_in_stmts(
                            &b.statements,
                            &file.module_path,
                            tl.arena,
                            &mut types_reg,
                            &mut reachable_roots,
                            &mut tables_out,
                        );
                    }
                }
                Statement::ExpressionStatement(es) => {
                    collect_sql_strings_in_expr(
                        &es.expression,
                        &file.module_path,
                        tl.arena,
                        &mut types_reg,
                        &mut reachable_roots,
                        &mut tables_out,
                    );
                }
                _ => {}
            }
        }

        for vd in var_decls {
            for decl in &vd.declarations {
                let sym_name = match &decl.id {
                    BindingPattern::BindingIdentifier(id) => id.name.as_str().to_owned(),
                    _ => continue,
                };
                let Some(init) = &decl.init else {
                    continue;
                };
                collect_sql_strings_in_expr(
                    init,
                    &file.module_path,
                    tl.arena,
                    &mut types_reg,
                    &mut reachable_roots,
                    &mut tables_out,
                );
                let Expression::CallExpression(call) = init.get_inner_expression() else {
                    continue;
                };
                let Some(method) = premier_call_method(call) else {
                    continue;
                };

                match method {
                    "durable" => {
                        let durable_name = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .and_then(|e| match e.get_inner_expression() {
                                Expression::ObjectExpression(obj) => {
                                    if let Some(j) = obj_prop(obj, "jurisdiction").and_then(str_lit)
                                        && (j == "eu" || j == "fedramp")
                                        && let Some(n) = obj_prop(obj, "name").and_then(str_lit)
                                    {
                                        durable_jurisdictions.insert(n, j);
                                    }
                                    obj_prop(obj, "name").and_then(str_lit)
                                }
                                _ => None,
                            })
                            .unwrap_or_else(|| sym_name.clone());
                        if let Some(handler_expr) =
                            call.arguments.get(1).and_then(|a| a.as_expression())
                        {
                            let hinfo = extract_handler_types(handler_expr, &mut tl);
                            durable_handler_types.insert(durable_name, hinfo);
                            if let Ok(ctx) = durable_ctx(call, Some(semantic.semantic.scoping())) {
                                let mut collector = EventCollector {
                                    ctx,
                                    types: &mut tl,
                                    events: Vec::new(),
                                };
                                collector.visit_expression(handler_expr);
                                for (name, payload) in collector.events {
                                    contracts.event(&file.module_path, name, tl.arena, payload);
                                }
                            }
                        }
                    }
                    "cell" => {
                        if let Some(Expression::ObjectExpression(cfg_obj)) = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .map(Expression::get_inner_expression)
                        {
                            let cell_name = obj_prop(cfg_obj, "name")
                                .and_then(str_lit)
                                .unwrap_or_else(|| sym_name.clone());
                            has_cell = true;
                            contracts.cell(&file.module_path, &cell_name, call, &mut tl);
                            let jur = obj_prop(cfg_obj, "jurisdiction")
                                .and_then(str_lit)
                                .filter(|j| j == "eu" || j == "fedramp");
                            let state_tid = tl.arena.unknown();
                            let state_hash = register_type(
                                tl.arena,
                                state_tid,
                                &mut types_reg,
                                &mut reachable_roots,
                            );
                            let mut cell_entry = Map::new();
                            cell_entry.insert("module".into(), json!(file.module_path));
                            cell_entry.insert("stateTypeHash".into(), json!(state_hash));
                            if let Some(j) = jur {
                                cell_entry.insert("jurisdiction".into(), json!(j));
                            }
                            cell_entry.insert("methods".into(), json!({}));
                            cells_out.insert(cell_name, Value::Object(cell_entry));
                        }
                    }
                    "schedule" => {
                        if let Some(Expression::ObjectExpression(cfg_obj)) = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .map(Expression::get_inner_expression)
                        {
                            let sched_name = obj_prop(cfg_obj, "name")
                                .and_then(str_lit)
                                .unwrap_or_else(|| sym_name.clone());
                            let target = obj_prop(cfg_obj, "target")
                                .and_then(str_lit)
                                .unwrap_or_else(|| "unknown".to_owned());
                            let overlap = obj_prop(cfg_obj, "overlap")
                                .and_then(str_lit)
                                .unwrap_or_else(|| "skip".to_owned());
                            let scope = obj_prop(cfg_obj, "placement")
                                .and_then(str_lit)
                                .unwrap_or_else(|| "perTenant".to_owned());
                            let cron = obj_prop(cfg_obj, "cron").and_then(str_lit);
                            let timezone = obj_prop(cfg_obj, "timezone").and_then(str_lit);
                            let unk_tid = tl.arena.unknown();
                            let payload_hash = register_type(
                                tl.arena,
                                unk_tid,
                                &mut types_reg,
                                &mut reachable_roots,
                            );
                            let mut entry = Map::new();
                            entry.insert("module".into(), json!(file.module_path));
                            entry.insert("targetWorkflow".into(), json!(target));
                            entry.insert("payloadTypeHash".into(), json!(payload_hash));
                            entry.insert("defaultOverlapPolicy".into(), json!(overlap));
                            entry.insert("placement".into(), json!({ "scope": scope }));
                            entry.insert("authScope".into(), json!({ "mode": "internal" }));
                            if let Some(c) = cron {
                                entry.insert("cron".into(), json!(c));
                            }
                            if let Some(tz) = timezone {
                                entry.insert("timezone".into(), json!(tz));
                            }
                            schedules_out.insert(sched_name, Value::Object(entry));
                        }
                    }
                    "limiter" => {
                        if let Some(Expression::ObjectExpression(cfg_obj)) = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .map(Expression::get_inner_expression)
                        {
                            let lim_name = obj_prop(cfg_obj, "name")
                                .and_then(str_lit)
                                .unwrap_or_else(|| sym_name.clone());
                            let strategy = obj_prop(cfg_obj, "strategy")
                                .and_then(str_lit)
                                .unwrap_or_else(|| "rateLimit".to_owned());
                            let scope = obj_prop(cfg_obj, "scope")
                                .and_then(str_lit)
                                .unwrap_or_else(|| "entity".to_owned());
                            let shards = obj_prop(cfg_obj, "shards")
                                .and_then(num_lit)
                                .map(|n| n as i64);
                            let mut entry = Map::new();
                            entry.insert("module".into(), json!(file.module_path));
                            entry.insert("strategy".into(), json!(strategy));
                            entry.insert("scope".into(), json!(scope));
                            if scope == "sharded" {
                                entry.insert(
                                    "shards".into(),
                                    json!(shards.unwrap_or(8).clamp(2, 1024)),
                                );
                            }
                            entry.insert("authScope".into(), json!({ "mode": "internal" }));
                            limiters_out.insert(lim_name, Value::Object(entry));
                        }
                    }
                    "error" => {
                        if let Some(tag) = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .and_then(str_lit)
                        {
                            let retryable = call
                                .arguments
                                .get(1)
                                .and_then(|a| a.as_expression())
                                .and_then(|e| match e.get_inner_expression() {
                                    Expression::ObjectExpression(o) => {
                                        obj_prop(o, "retryable").and_then(bool_lit)
                                    }
                                    _ => None,
                                })
                                .unwrap_or(false);
                            let http_status = call
                                .arguments
                                .get(1)
                                .and_then(|a| a.as_expression())
                                .and_then(|e| match e.get_inner_expression() {
                                    Expression::ObjectExpression(o) => obj_prop(o, "httpStatus")
                                        .and_then(num_lit)
                                        .map(|n| n as i64),
                                    _ => None,
                                });
                            let unk_tid = tl.arena.unknown();
                            let payload_hash = register_type(
                                tl.arena,
                                unk_tid,
                                &mut types_reg,
                                &mut reachable_roots,
                            );
                            let mut entry = Map::new();
                            entry.insert("module".into(), json!(file.module_path));
                            entry.insert("payloadTypeHash".into(), json!(payload_hash));
                            entry.insert("retryable".into(), json!(retryable));
                            if let Some(st) = http_status
                                && (400..=599).contains(&st)
                            {
                                entry.insert("httpStatus".into(), json!(st));
                            }
                            errors_out.insert(tag, Value::Object(entry));
                        }
                    }
                    "upgrade" => {
                        if let Some(Expression::ObjectExpression(cfg_obj)) = call
                            .arguments
                            .first()
                            .and_then(|a| a.as_expression())
                            .map(Expression::get_inner_expression)
                        {
                            let from = obj_prop(cfg_obj, "from").and_then(str_lit);
                            let to = obj_prop(cfg_obj, "to").and_then(str_lit);
                            if let (Some(from_h), Some(to_h)) = (from, to) {
                                let target_sym = obj_prop(cfg_obj, "workflow")
                                    .and_then(str_lit)
                                    .unwrap_or_else(|| sym_name.clone());
                                let raw_registry = obj_prop(cfg_obj, "registry")
                                    .and_then(str_lit)
                                    .unwrap_or_else(|| "workflows".to_owned());
                                let registry = if matches!(
                                    raw_registry.as_str(),
                                    "types"
                                        | "workflows"
                                        | "cells"
                                        | "rpc"
                                        | "events"
                                        | "tables"
                                        | "errors"
                                        | "schedules"
                                        | "limiters"
                                ) {
                                    raw_registry
                                } else {
                                    diagnostics.push(json!({
                                        "code": "PREMIER_E_INVALID_UPGRADE_LENS",
                                        "message": format!("upgrade `{sym_name}` has invalid registry `{raw_registry}`")
                                    }));
                                    continue;
                                };
                                let raw_phase = obj_prop(cfg_obj, "phase")
                                    .and_then(str_lit)
                                    .unwrap_or_else(|| "expand".to_owned());
                                let phase = if matches!(
                                    raw_phase.as_str(),
                                    "expand" | "dual" | "contract"
                                ) {
                                    raw_phase
                                } else {
                                    diagnostics.push(json!({
                                        "code": "PREMIER_E_INVALID_UPGRADE_LENS",
                                        "message": format!("upgrade `{sym_name}` has invalid phase `{raw_phase}` (expected expand | dual | contract)")
                                    }));
                                    continue;
                                };
                                let lens_src = call
                                    .arguments
                                    .get(1)
                                    .and_then(|a| a.as_expression())
                                    .map(|e| {
                                        let sp = oxc_span::GetSpan::span(e);
                                        file.source
                                            .get(sp.start as usize..sp.end as usize)
                                            .unwrap_or("")
                                    })
                                    .unwrap_or("");
                                let mig_hash = domain_hash(
                                    "mig1",
                                    &format!("{target_sym}:{from_h}->{to_h}:{lens_src}"),
                                );
                                let norm_from = if is_valid_versioned_contract_hash(&from_h) {
                                    from_h
                                } else {
                                    domain_hash("fn1", &from_h)
                                };
                                let norm_to = if is_valid_versioned_contract_hash(&to_h) {
                                    to_h
                                } else {
                                    domain_hash("fn1", &to_h)
                                };
                                migrations_out.push(json!({
                                    "registry": registry,
                                    "targetSymbol": sanitize_symbol_name(&target_sym),
                                    "fromHash": norm_from,
                                    "toHash": norm_to,
                                    "migratorSymbol": sanitize_symbol_name(&format!("{}#{}", file.module_path, sym_name)),
                                    "migratorHash": mig_hash,
                                    "phase": phase
                                }));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        for d in &cfg.diagnostics {
            // A standalone cell can declare RPC contracts without any durable handler.
            if (sorted_files.len() > 1 || has_cell)
                && d.code == "PREMIER_E104"
                && d.message.contains("No `premier.durable")
            {
                continue;
            }
            diagnostics.push(serde_json::to_value(d).unwrap());
        }

        // Pass 4: Emit every compiled workflow's `WorkflowEntry` and semantic suspension fingerprints.
        let unk_tid = tl.arena.unknown();
        let unk_hash = register_type(tl.arena, unk_tid, &mut types_reg, &mut reachable_roots);
        let never_tid = tl.arena.never();
        let never_hash = register_type(tl.arena, never_tid, &mut types_reg, &mut reachable_roots);

        for func in &cfg.functions {
            let hinfo = durable_handler_types.get(&func.durable_name);
            let params_tid = match hinfo.and_then(|h| h.param_input_type) {
                Some(t) => tl.arena.intern(TypeNode::Tuple(TupleShape {
                    prefix: Box::new([TupleElem {
                        label: func.param_input.as_deref().map(Into::into),
                        ty: t,
                        optional: false,
                    }]),
                    rest: None,
                    suffix: Box::new([]),
                    readonly: false,
                })),
                None => tl.arena.intern(TypeNode::Tuple(TupleShape {
                    prefix: Box::new([]),
                    rest: None,
                    suffix: Box::new([]),
                    readonly: false,
                })),
            };
            let params_hash =
                register_type(tl.arena, params_tid, &mut types_reg, &mut reachable_roots);
            let ret_hash = match hinfo.and_then(|h| h.return_type) {
                Some(t) => register_type(tl.arena, t, &mut types_reg, &mut reachable_roots),
                None => unk_hash.clone(),
            };
            let fn_hash = func.function_hash();
            // Reuse primitive results inferred at the binding's actual Oxc symbol
            // when no explicit STIR annotation was available in this module.
            let slot_type = |slot: &str, arena: &mut TypeArena| {
                hinfo
                    .and_then(|h| h.slot_types.get(slot).copied())
                    .or_else(|| {
                        let primitive = PrimitiveKind::from_lock_str(func.slot_types.get(slot)?)?;
                        Some(arena.prim(primitive))
                    })
            };

            let mut susp_points = Map::new();
            for (idx, cp) in func.checkpoints.iter().enumerate() {
                let kind_str = match cp.kind {
                    SuspendKind::Step | SuspendKind::Now | SuspendKind::DurableGenerate => "step",
                    SuspendKind::Query | SuspendKind::QueryLive | SuspendKind::Call => "call",
                    SuspendKind::Mutate | SuspendKind::MutateBatch => "mutate",
                    SuspendKind::Sleep => "sleep",
                    SuspendKind::WaitEvent => "event",
                    SuspendKind::All
                    | SuspendKind::AllSettled
                    | SuspendKind::Race
                    | SuspendKind::Any
                    | SuspendKind::Map
                    | SuspendKind::Retry => "join",
                    SuspendKind::ContinueAsNew => "continueAsNew",
                };
                let label_kind_str = match cp.label_kind {
                    LabelKind::Explicit => "explicit",
                    LabelKind::Auto => "auto",
                };
                let mut live_slots_obj = Map::new();
                for slot in &cp.live_slots {
                    let st_hash = slot_type(slot, tl.arena)
                        .map(|t| register_type(tl.arena, t, &mut types_reg, &mut reachable_roots))
                        .unwrap_or_else(|| unk_hash.clone());
                    live_slots_obj.insert(
                        slot.clone(),
                        json!({
                            "typeHash": st_hash,
                            "required": true
                        }),
                    );
                }
                let await_hash = cp
                    .result_slot
                    .as_ref()
                    .and_then(|rs| slot_type(rs, tl.arena))
                    .map(|t| register_type(tl.arena, t, &mut types_reg, &mut reachable_roots))
                    .unwrap_or_else(|| unk_hash.clone());

                let frame_sig = serde_json::to_string(&(
                    kind_str,
                    label_kind_str,
                    &cp.enclosing_loops,
                    &cp.enclosing_handlers,
                    &live_slots_obj,
                    &await_hash,
                ))
                .unwrap();
                let frame_hash = domain_hash("frame1", &frame_sig);

                // Auto-labeled checkpoints encode their ordinal index (`auto#<idx>:<label>`) so
                // inserting or reordering suspension points above an auto-labeled checkpoint is
                // deterministically caught as Class C (ADR-0008 §2.1 & ADR-0018 §2.2), whereas
                // explicit labels remain stable by name.
                let base_key = match cp.label_kind {
                    LabelKind::Auto => format!("auto#{idx}:{}", cp.label),
                    LabelKind::Explicit => cp.label.clone(),
                };
                let key = if susp_points.contains_key(&base_key) {
                    format!("{base_key}#{idx}")
                } else {
                    base_key
                };
                susp_points.insert(
                    key,
                    json!({
                        "labelKind": label_kind_str,
                        "kind": kind_str,
                        "frameHash": frame_hash,
                        "awaitResultHash": await_hash,
                        "enclosingLoops": cp.enclosing_loops,
                        "enclosingHandlers": cp.enclosing_handlers,
                        "liveSlots": Value::Object(live_slots_obj)
                    }),
                );
            }

            let wf_entry = json!({
                "module": file.module_path,
                "paramsHash": params_hash,
                "returnTypeHash": ret_hash,
                "functionHash": fn_hash,
                "errorUnionHash": never_hash,
                "suspensionPoints": Value::Object(susp_points)
            });
            if workflows_out.contains_key(&func.durable_name) {
                diagnostics.push(json!({
                    "code": "PREMIER_E_DUPLICATE_WORKFLOW",
                    "message": format!("duplicate durable workflow name `{}` in `{}`", func.durable_name, file.module_path)
                }));
                continue;
            }
            workflows_out.insert(func.durable_name.clone(), wf_entry);

            // If a durable workflow declared a jurisdiction, also anchor it in `cells` if not already present.
            if let Some(jur) = durable_jurisdictions.get(&func.durable_name)
                && !cells_out.contains_key(&func.durable_name)
            {
                cells_out.insert(
                    func.durable_name.clone(),
                    json!({
                        "module": file.module_path,
                        "stateTypeHash": unk_hash,
                        "jurisdiction": jur,
                        "methods": {}
                    }),
                );
            }
        }
    }

    // Canonically sort migrations by (registry, targetSymbol, fromHash, toHash).
    migrations_out.sort_by(|a, b| {
        let k = |v: &Value| {
            (
                v["registry"].as_str().unwrap_or("").to_owned(),
                v["targetSymbol"].as_str().unwrap_or("").to_owned(),
                v["fromHash"].as_str().unwrap_or("").to_owned(),
                v["toHash"].as_str().unwrap_or("").to_owned(),
            )
        };
        k(a).cmp(&k(b))
    });

    // Dead-type GC: retain ONLY STIR entries reachable from registries.
    diagnostics.extend(contracts.diagnostics);
    types_reg.extend(contracts.types);
    reachable_roots.extend(contracts.roots);
    let gc_types = gc_stir_registry_multi(&types_reg, &reachable_roots);
    let mut types_map = Map::new();
    for (k, v) in gc_types {
        types_map.insert(k, v);
    }

    let mut root = Map::new();
    root.insert("schemaVersion".into(), json!(1));
    root.insert("types".into(), Value::Object(types_map));
    root.insert("workflows".into(), Value::Object(workflows_out));
    root.insert("cells".into(), Value::Object(cells_out));
    root.insert("rpc".into(), Value::Object(contracts.rpc));
    root.insert("events".into(), Value::Object(contracts.events));
    root.insert("tables".into(), Value::Object(tables_out));
    root.insert("errors".into(), Value::Object(errors_out));
    root.insert("migrations".into(), Value::Array(migrations_out));
    if !schedules_out.is_empty() {
        root.insert("schedules".into(), Value::Object(schedules_out));
    }
    if !limiters_out.is_empty() {
        root.insert("limiters".into(), Value::Object(limiters_out));
    }

    let mut doc = Value::Object(root);
    let integrity = compute_lock_hash(&doc)?;
    if let Value::Object(ref mut m) = doc {
        m.insert("integrity".into(), Value::String(integrity.clone()));
    }
    let canonical_json = to_pretty_utf16_json(&doc)?;
    Ok(GeneratedLockfile {
        document: doc,
        canonical_json,
        integrity,
        diagnostics,
    })
}
