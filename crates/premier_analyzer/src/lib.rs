// SPDX-License-Identifier: MIT OR Apache-2.0
//! Effect lattice & Value-Kind lints (`ADR-0004`, `ADR-0013`):
//! `PREMIER_E101` (raw `await` inside `premier.durable`) and `PREMIER_E301` for a `ctx.step` that
//! returns a `Secret<T>` or `Wire` value. Which handler bindings hold such a value is classified
//! here, by symbol and from syntax alone; whether one is live across a suspension is decided by
//! `premier_ir`, on the same liveness the compiled state machine uses.

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrayExpressionElement, ArrowFunctionBody, ArrowFunctionExpression,
    AssignmentExpression, AssignmentPattern, AssignmentTarget, AwaitExpression, BindingPattern,
    CallExpression, Expression, FormalParameters, Function, FunctionBody, IdentifierReference,
    ObjectPropertyKind, PropertyKey, ReturnStatement, SimpleAssignmentTarget, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{ScopeFlags, Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType};
use premier_oxc::{
    DiagnosticSeverity, LineIndex, OpCtx, PremierDiagnostic, check_typescript_source, durable_ctx,
    durable_op_name, is_premier_durable_call,
};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub mod effect_checks;
pub mod oracle;
pub mod repo_checks;

pub use effect_checks::{
    EffectCheckOptions, oracle_non_storable_bindings, run_oracle_effect_checks,
};
pub use oracle::{
    CorsaIpcOracle, ExportedSymbol, OracleError, OracleMode, PremierTypeIR, PremierTypeId,
    ProjectTypeOracle, StorableBuiltinKind, SymbolDecl, SymbolKind, TypeIrArena, TypeOracle,
    WireOpaqueKind,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ValueKind {
    Storable,
    SecretRef,
    Wire { type_name: String },
    Secret { origin: String },
}

impl ValueKind {
    /// Why a value of this kind cannot be checkpointed, if it cannot.
    pub fn non_storable_reason(&self) -> Option<String> {
        match self {
            ValueKind::Storable | ValueKind::SecretRef => None,
            ValueKind::Wire { type_name } => Some(format!("non-Storable `{type_name}`")),
            ValueKind::Secret { origin } => Some(format!("`Secret<T>` ({origin})")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalysisReport {
    pub parse_errors: Vec<String>,
    pub diagnostics: Vec<PremierDiagnostic>,
    pub durable_functions_found: usize,
}

/// Run Tier-1 (`premier_oxc`) + Tier-2 `TypeOracle`-backed value-kind & effect lattice checks
/// (`PREMIER_E101`, `E102`, `E201`–`E243`, `E301`, `E303`–`E306`).
/// `premier_ir::build_cfg_module` adds everything that needs exact CFG liveness.
pub fn analyze_typescript_source(filename: &str, source: &str) -> AnalysisReport {
    analyze_typescript_source_with_options(filename, source, EffectCheckOptions::default())
}

/// Like [`analyze_typescript_source`], with explicit strictness options (e.g., `strict_unknown` for `--strict`).
pub fn analyze_typescript_source_with_options(
    filename: &str,
    source: &str,
    opts: EffectCheckOptions,
) -> AnalysisReport {
    let oracle = ProjectTypeOracle::new(OracleMode::Strict);
    oracle.set_overlay(filename, source);
    analyze_typescript_with_oracle(Path::new(filename), source, &oracle, opts)
}

/// Run Tier-1 + Tier-2 analysis using a caller-owned [`ProjectTypeOracle`] (e.g., persistent LSP
/// oracle holding unsaved editor overlays and cross-file imports).
pub fn analyze_typescript_with_oracle(
    file: &Path,
    source: &str,
    oracle: &ProjectTypeOracle,
    opts: EffectCheckOptions,
) -> AnalysisReport {
    let filename = file.to_string_lossy();
    let base = check_typescript_source(&filename, source);
    let mut diagnostics = base.diagnostics;
    if !base.parse_errors.is_empty() {
        // Unparseable or too deeply nested: there is no sound AST to analyze.
        return AnalysisReport {
            parse_errors: base.parse_errors,
            diagnostics,
            durable_functions_found: 0,
        };
    }

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let semantic_ret = SemanticBuilder::new().build(&ret.program);
    let line_index = LineIndex::new(source);

    let helpers = premier_oxc::durable_helpers(&ret.program, semantic_ret.semantic.scoping());
    let mut finder = DurableBodyFinder {
        helpers: &helpers,
        file: Some(file),
        oracle: Some(oracle),
        source,
        line_index: &line_index,
        scoping: semantic_ret.semantic.scoping(),
        diagnostics: &mut diagnostics,
    };
    finder.visit_program(&ret.program);

    run_oracle_effect_checks(
        file,
        source,
        &line_index,
        semantic_ret.semantic.scoping(),
        &ret.program,
        oracle,
        opts,
        &mut diagnostics,
    );

    repo_checks::run_repo_checks(
        file,
        source,
        &line_index,
        semantic_ret.semantic.scoping(),
        &ret.program,
        &mut diagnostics,
    );

    AnalysisReport {
        parse_errors: base.parse_errors,
        diagnostics,
        durable_functions_found: base.durable_functions_found,
    }
}

/// Why each binding of a durable handler `body` that may hold a value no checkpoint can store
/// cannot be stored, by symbol (combines syntactic + `TypeOracle` cross-file type checks).
pub fn non_storable_bindings(
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    body: &FunctionBody<'_>,
    ctx: OpCtx<'_>,
) -> FxHashMap<SymbolId, String> {
    non_storable_bindings_with_params(source, line_index, scoping, None, Ok(body), ctx)
}

/// Like [`non_storable_bindings`], also inspecting handler parameter default initializers and
/// supporting expression-bodied arrow handlers.
pub fn non_storable_bindings_with_params(
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    params: Option<&FormalParameters<'_>>,
    body: Result<&FunctionBody<'_>, &Expression<'_>>,
    ctx: OpCtx<'_>,
) -> FxHashMap<SymbolId, String> {
    non_storable_bindings_with_oracle(
        None, None, source, line_index, scoping, params, body, ctx, false,
    )
}

/// Type-directed + syntactic non-Storable binding collector backed by [`ProjectTypeOracle`].
#[allow(clippy::too_many_arguments)]
pub fn non_storable_bindings_with_oracle(
    file: Option<&Path>,
    oracle: Option<&ProjectTypeOracle>,
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    params: Option<&FormalParameters<'_>>,
    body: Result<&FunctionBody<'_>, &Expression<'_>>,
    ctx: OpCtx<'_>,
    strict_unknown: bool,
) -> FxHashMap<SymbolId, String> {
    let mut unused = Vec::new();
    let mut collector = BodyCollector {
        file,
        oracle,
        source,
        line_index,
        scoping,
        kinds: FxHashMap::default(),
        diagnostics: &mut unused,
        in_step: false,
        ctx,
        reveal: vec!["secret".into()],
        reveal_objs: Vec::new(),
    };
    if let Some(params) = params {
        collector.visit_formal_parameters(params);
    }
    match body {
        Ok(b) => collector.visit_function_body(b),
        Err(e) => collector.visit_expression(e),
    }
    let mut out: FxHashMap<SymbolId, String> = collector
        .kinds
        .iter()
        .filter_map(|(sym, kind)| Some((*sym, kind.non_storable_reason()?)))
        .collect();
    if let (Some(f), Some(o)) = (file, oracle) {
        let typed = oracle_non_storable_bindings(f, o, params, body, ctx, strict_unknown);
        for (sym, reason) in typed {
            out.entry(sym).or_insert(reason);
        }
    }
    out
}

struct DurableBodyFinder<'a> {
    helpers: &'a [oxc_semantic::SymbolId],
    file: Option<&'a Path>,
    oracle: Option<&'a ProjectTypeOracle>,
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
}

impl<'a> DurableBodyFinder<'a> {
    fn analyze_durable_handler(
        &mut self,
        params: &FormalParameters<'_>,
        body: Result<&FunctionBody<'_>, &Expression<'_>>,
        ctx: OpCtx<'_>,
    ) {
        let mut collector = BodyCollector {
            file: self.file,
            oracle: self.oracle,
            source: self.source,
            line_index: self.line_index,
            scoping: self.scoping,
            kinds: FxHashMap::default(),
            diagnostics: self.diagnostics,
            in_step: false,
            ctx,
            reveal: vec!["secret".into()],
            reveal_objs: Vec::new(),
        };
        collector.visit_formal_parameters(params);
        match body {
            Ok(b) => collector.visit_function_body(b),
            Err(e) => collector.visit_expression(e),
        }
    }
}

impl<'a> Visit<'a> for DurableBodyFinder<'a> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_premier_durable_call(call, Some(self.scoping)) {
            // A destructured context parameter is refused by Tier 1 (E107); without a name there
            // is nothing to tell a durable await from a raw one.
            let Ok(mut ctx) = durable_ctx(call, Some(self.scoping)) else {
                return;
            };
            ctx.helpers = self.helpers;
            for arg in &call.arguments {
                match arg {
                    Argument::ArrowFunctionExpression(arrow) => match &arrow.body {
                        ArrowFunctionBody::FunctionBody(body) => {
                            self.analyze_durable_handler(&arrow.params, Ok(body), ctx);
                        }
                        other => {
                            if let Some(expr) = other.as_expression() {
                                self.analyze_durable_handler(&arrow.params, Err(expr), ctx);
                            }
                        }
                    },
                    Argument::FunctionExpression(func) => {
                        if let Some(ref body) = func.body {
                            self.analyze_durable_handler(&func.params, Ok(body), ctx);
                        }
                    }
                    _ => {}
                }
            }
            return;
        }
        walk::walk_call_expression(self, call);
    }
}

/// Finds a `.expose()` or `secret(...)` call whose result the surrounding expression can carry.
/// A nested function only makes the value when it runs, so it is not entered.
struct ExposureFinder<'r> {
    found: bool,
    /// Names the step callback's reveal function goes by (`secret`, or `({ secret: s })`'s `s`).
    reveal: &'r [String],
    /// Names of a step callback's whole context parameter (`(c) => c.secret(ref)`).
    reveal_objs: &'r [String],
}

impl<'a> Visit<'a> for ExposureFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.found |= match &call.callee {
            Expression::StaticMemberExpression(m) => {
                m.property.name == "expose"
                    || (m.property.name == "secret"
                        && matches!(&m.object, Expression::Identifier(o) if self.reveal_objs.iter().any(|n| o.name == n.as_str())))
            }
            Expression::Identifier(id) => self.reveal.iter().any(|n| id.name == n.as_str()),
            _ => false,
        };
        // A call returns its own value: only its receiver (`s.expose().trim()`) can still be
        // the secret, never an argument (`charge(secret(ref))`).
        self.visit_expression(&call.callee);
    }

    // A constructed object keeps what it is given (`new Wrapper(s.expose())`).
    fn visit_new_expression(&mut self, expr: &oxc_ast::ast::NewExpression<'a>) {
        for arg in &expr.arguments {
            self.visit_argument(arg);
        }
    }

    // The length of a secret is not the secret.
    fn visit_static_member_expression(&mut self, m: &oxc_ast::ast::StaticMemberExpression<'a>) {
        if m.property.name != "length" {
            self.visit_expression(&m.object);
        }
    }

    fn visit_function_body(&mut self, _body: &FunctionBody<'a>) {}

    fn visit_arrow_function_expression(
        &mut self,
        _arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
    }
}

struct BodyCollector<'a> {
    file: Option<&'a Path>,
    oracle: Option<&'a ProjectTypeOracle>,
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    kinds: FxHashMap<SymbolId, ValueKind>,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    in_step: bool,
    ctx: OpCtx<'a>,
    reveal: Vec<String>,
    reveal_objs: Vec<String>,
}

impl<'a> BodyCollector<'a> {
    fn symbol_of(&self, id: &IdentifierReference<'_>) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
    }

    /// Note what `value` makes of the binding `sym`. Not flow-sensitive: once a binding has held
    /// a non-Storable value it stays suspect.
    fn record(&mut self, sym: SymbolId, value: &Expression<'_>) {
        let kind = self.classify_expr(value);
        if kind.non_storable_reason().is_some() || !self.kinds.contains_key(&sym) {
            self.kinds.insert(sym, kind);
        }
    }

    /// The first non-Storable kind among the values `parts` evaluate to.
    fn first_non_storable<'e, 'x: 'e>(
        &self,
        parts: impl Iterator<Item = &'e Expression<'x>>,
        local_kinds: Option<&FxHashMap<SymbolId, ValueKind>>,
    ) -> ValueKind {
        parts
            .map(|part| self.classify_expr_with_locals(part, local_kinds))
            .find(|kind| kind.non_storable_reason().is_some())
            .unwrap_or(ValueKind::Storable)
    }

    /// A `Secret` among `parts`, which the value made from them carries (any other kind is
    /// turned into plain data by the operation).
    fn carried_secret<'e, 'x: 'e>(
        &self,
        parts: impl Iterator<Item = &'e Expression<'x>>,
        local_kinds: Option<&FxHashMap<SymbolId, ValueKind>>,
    ) -> ValueKind {
        parts
            .map(|part| self.classify_inner(part, local_kinds, false))
            .find(|kind| matches!(kind, ValueKind::Secret { .. }))
            .unwrap_or(ValueKind::Storable)
    }

    fn classify_expr(&self, expr: &Expression<'_>) -> ValueKind {
        self.classify_expr_with_locals(expr, None)
    }

    fn classify_expr_with_locals(
        &self,
        expr: &Expression<'_>,
        local_kinds: Option<&FxHashMap<SymbolId, ValueKind>>,
    ) -> ValueKind {
        self.classify_inner(expr, local_kinds, true)
    }

    /// `exposure: false` skips the `.expose()` scan, which the caller runs over the whole
    /// expression once (so a deep `a + b + ...` is not scanned again at every level).
    fn classify_inner(
        &self,
        expr: &Expression<'_>,
        local_kinds: Option<&FxHashMap<SymbolId, ValueKind>>,
        exposure: bool,
    ) -> ValueKind {
        let kind = match expr {
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                ValueKind::Wire {
                    type_name: "Function (closure)".into(),
                }
            }
            Expression::NewExpression(ne) => {
                // `new Secret(...)` and `new lib.Secret(...)` alike.
                let name = match &ne.callee {
                    Expression::Identifier(id) => id.name.as_str(),
                    Expression::StaticMemberExpression(m) => m.property.name.as_str(),
                    _ => "",
                };
                if name == "Secret" {
                    ValueKind::Secret {
                        origin: "new Secret(...)".into(),
                    }
                } else if matches!(
                    name,
                    "ReadableStream"
                        | "WritableStream"
                        | "TransformStream"
                        | "Response"
                        | "Request"
                        | "Headers"
                        | "WebSocket"
                        | "AbortController"
                        | "AbortSignal"
                        | "WeakMap"
                        | "WeakSet"
                        | "MessagePort"
                ) {
                    ValueKind::Wire {
                        type_name: name.into(),
                    }
                } else if name == "Promise" {
                    // `ctx.step` awaits a returned Promise; its executor callback is not checkpointed.
                    ValueKind::Storable
                } else {
                    // `new Wrapper(secret)` holds what it is given.
                    self.first_non_storable(
                        ne.arguments.iter().map(|arg| match arg {
                            Argument::SpreadElement(s) => &s.argument,
                            other => other.to_expression(),
                        }),
                        local_kinds,
                    )
                }
            }
            Expression::CallExpression(call) => {
                // ctx.secret("KEY") -> Storable SecretRef!
                if let Expression::StaticMemberExpression(m) = &call.callee
                    && m.property.name == "secret"
                    && self.ctx.is_ctx_expr(&m.object)
                {
                    return ValueKind::SecretRef;
                }
                // `String(s)`, `JSON.stringify(s)`, `s.toString()`: the result still carries s.
                let wraps = match &call.callee {
                    Expression::Identifier(id) => SECRET_WRAPPERS.contains(&id.name.as_str()),
                    Expression::StaticMemberExpression(m) => {
                        matches!(&m.object, Expression::Identifier(o)
                            if SECRET_WRAPPERS.contains(&format!("{}.{}", o.name, m.property.name).as_str()))
                    }
                    _ => false,
                };
                let receiver = call.callee.as_member_expression().map(|m| m.object());
                self.carried_secret(
                    receiver
                        .into_iter()
                        .chain(
                            call.arguments
                                .iter()
                                .filter(|_| wraps)
                                .map(|arg| match arg {
                                    Argument::SpreadElement(s) => &s.argument,
                                    other => other.to_expression(),
                                }),
                        ),
                    local_kinds,
                )
            }
            // Text and values derived from a secret carry it.
            Expression::TemplateLiteral(t) => {
                self.carried_secret(t.expressions.iter(), local_kinds)
            }
            Expression::TaggedTemplateExpression(t) => {
                self.carried_secret(t.quasi.expressions.iter(), local_kinds)
            }
            Expression::BinaryExpression(b) => {
                self.carried_secret([&b.left, &b.right].into_iter(), local_kinds)
            }
            Expression::UnaryExpression(u) => {
                self.carried_secret(std::iter::once(&u.argument), local_kinds)
            }
            // The length of a secret is not the secret (as `ExposureFinder` has it).
            Expression::StaticMemberExpression(m) if m.property.name == "length" => {
                ValueKind::Storable
            }
            Expression::StaticMemberExpression(m) => {
                self.carried_secret(std::iter::once(&m.object), local_kinds)
            }
            Expression::ComputedMemberExpression(m) => {
                self.carried_secret(std::iter::once(&m.object), local_kinds)
            }
            Expression::ChainExpression(c) => match c.expression.as_member_expression() {
                Some(m) if m.static_property_name().is_none_or(|p| p != "length") => {
                    self.carried_secret(std::iter::once(m.object()), local_kinds)
                }
                _ => ValueKind::Storable,
            },
            Expression::Identifier(id) => self
                .symbol_of(id)
                .and_then(|sym| {
                    local_kinds
                        .and_then(|m| m.get(&sym))
                        .or_else(|| self.kinds.get(&sym))
                        .cloned()
                })
                .unwrap_or(ValueKind::Storable),
            Expression::AwaitExpression(aw) => {
                self.classify_inner(&aw.argument, local_kinds, exposure)
            }
            // Wrappers that hand the value on, and literals that hold it.
            Expression::ParenthesizedExpression(e) => {
                self.classify_inner(&e.expression, local_kinds, exposure)
            }
            Expression::TSAsExpression(e) => {
                self.classify_inner(&e.expression, local_kinds, exposure)
            }
            Expression::TSSatisfiesExpression(e) => {
                self.classify_inner(&e.expression, local_kinds, exposure)
            }
            Expression::TSNonNullExpression(e) => {
                self.classify_inner(&e.expression, local_kinds, exposure)
            }
            Expression::TSTypeAssertion(e) => {
                self.classify_inner(&e.expression, local_kinds, exposure)
            }
            Expression::ConditionalExpression(e) => {
                self.first_non_storable([&e.consequent, &e.alternate].into_iter(), local_kinds)
            }
            Expression::LogicalExpression(e) => {
                self.first_non_storable([&e.left, &e.right].into_iter(), local_kinds)
            }
            Expression::SequenceExpression(e) => {
                self.first_non_storable(e.expressions.last().into_iter(), local_kinds)
            }
            Expression::ArrayExpression(e) => self.first_non_storable(
                e.elements.iter().filter_map(|el| match el {
                    ArrayExpressionElement::SpreadElement(s) => Some(&s.argument),
                    ArrayExpressionElement::Elision(_) => None,
                    other => Some(other.to_expression()),
                }),
                local_kinds,
            ),
            // A method, getter or setter is a function like an arrow-valued property: the
            // object cannot be stored, and a getter can hand out whatever it closes over.
            Expression::ObjectExpression(e)
                if e.properties
                    .iter()
                    .any(|p| matches!(p, ObjectPropertyKind::MethodProperty(_))) =>
            {
                ValueKind::Wire {
                    type_name: "Object with methods or accessors".into(),
                }
            }
            Expression::ObjectExpression(e) => self.first_non_storable(
                e.properties.iter().filter_map(|prop| match prop {
                    ObjectPropertyKind::ObjectProperty(p) => Some(&p.value),
                    ObjectPropertyKind::SpreadProperty(s) => Some(&s.argument),
                    ObjectPropertyKind::MethodProperty(_) => None,
                }),
                local_kinds,
            ),
            _ => ValueKind::Storable,
        };
        if kind != ValueKind::Storable || !exposure {
            return kind;
        }
        // `"" + s.expose()`, `` `Bearer ${s.expose()}` ``, `s.expose().trim()`: an operator or
        // method wrapped around an exposed secret still carries it.
        let mut exposure = ExposureFinder {
            found: false,
            reveal: &self.reveal,
            reveal_objs: &self.reveal_objs,
        };
        exposure.visit_expression(expr);
        if exposure.found {
            return ValueKind::Secret {
                origin: "exposed with `.expose()` or `secret(...)`".into(),
            };
        }
        ValueKind::Storable
    }

    /// Upgrade `sym` to the first non-Storable kind among `values` (a store into an object it holds).
    fn record_store(&mut self, sym: SymbolId, values: &[&Expression<'_>]) {
        let kind = self.first_non_storable(values.iter().copied(), None);
        if kind.non_storable_reason().is_some() {
            self.kinds.insert(sym, kind);
        }
    }

    /// What a step callback reveals secrets through, besides `secret`: `({ secret: s })` binds
    /// `s`, and a whole parameter `(c)` reads `c.secret`.
    fn reveal_names(call: &CallExpression<'_>) -> (Vec<String>, Vec<String>) {
        let (mut names, mut objs) = (vec!["secret".to_owned()], Vec::new());
        let mut take =
            |params: &FormalParameters<'_>| match params.items.first().map(|p| &p.pattern) {
                Some(BindingPattern::BindingIdentifier(id)) => objs.push(id.name.to_string()),
                Some(BindingPattern::ObjectPattern(o)) => {
                    for prop in &o.properties {
                        if prop.key.static_name().is_some_and(|k| k == "secret") {
                            let bound = match &prop.value {
                                BindingPattern::AssignmentPattern(ap) => &ap.left,
                                other => other,
                            };
                            if let BindingPattern::BindingIdentifier(id) = bound {
                                names.push(id.name.to_string());
                            }
                        }
                    }
                }
                _ => {}
            };
        for arg in &call.arguments {
            match arg {
                Argument::ArrowFunctionExpression(a) => take(&a.params),
                Argument::FunctionExpression(f) => take(&f.params),
                Argument::ObjectExpression(obj) => {
                    for prop in &obj.properties {
                        match prop {
                            ObjectPropertyKind::ObjectProperty(p) if Self::is_run_key(&p.key) => {
                                match &p.value {
                                    Expression::ArrowFunctionExpression(a) => take(&a.params),
                                    Expression::FunctionExpression(f) => take(&f.params),
                                    _ => {}
                                }
                            }
                            ObjectPropertyKind::MethodProperty(m) if Self::is_run_key(&m.key) => {
                                take(&m.value.params)
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        (names, objs)
    }

    fn is_run_key(key: &PropertyKey<'_>) -> bool {
        match key {
            PropertyKey::StaticIdentifier(id) => id.name == "run",
            PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => s.value == "run",
            _ => false,
        }
    }

    fn check_step_body_for_secret_return(&mut self, call: &CallExpression<'_>) {
        // Inspect callback passed to ctx.step("label", fn) or ctx.step("label", { run: fn })
        let mut step_fns: Vec<&FunctionBody<'_>> = Vec::new();
        let mut step_exprs: Vec<&Expression<'_>> = Vec::new();

        for arg in &call.arguments {
            match arg {
                Argument::ArrowFunctionExpression(a) => match &a.body {
                    ArrowFunctionBody::FunctionBody(b) => step_fns.push(b),
                    other => {
                        if let Some(expr) = other.as_expression() {
                            step_exprs.push(expr);
                        }
                    }
                },
                Argument::FunctionExpression(f) => {
                    if let Some(ref b) = f.body {
                        step_fns.push(b);
                    }
                }
                Argument::ObjectExpression(obj) => {
                    for prop in &obj.properties {
                        match prop {
                            ObjectPropertyKind::ObjectProperty(p) if Self::is_run_key(&p.key) => {
                                match &p.value {
                                    Expression::ArrowFunctionExpression(a) => match &a.body {
                                        ArrowFunctionBody::FunctionBody(b) => step_fns.push(b),
                                        other => {
                                            if let Some(expr) = other.as_expression() {
                                                step_exprs.push(expr);
                                            }
                                        }
                                    },
                                    Expression::FunctionExpression(f) => {
                                        if let Some(ref b) = f.body {
                                            step_fns.push(b);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            ObjectPropertyKind::MethodProperty(m) if Self::is_run_key(&m.key) => {
                                if let Some(ref b) = m.value.body {
                                    step_fns.push(b);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }

        for expr in step_exprs {
            if matches!(
                self.classify_expr(expr),
                ValueKind::Secret { .. } | ValueKind::Wire { .. }
            ) {
                self.diagnostics.push(PremierDiagnostic {
                    code: "PREMIER_E301".into(),
                    severity: DiagnosticSeverity::Error,
                    message: "ctx.step cannot return a `Secret<T>` or non-Storable `Wire` value"
                        .into(),
                    start: self.line_index.line_col(self.source, expr.span().start),
                    end: self.line_index.line_col(self.source, expr.span().end),
                    suggested_fix: Some(
                        "Consume secrets strictly inside `ctx.step` and return only Storable data"
                            .into(),
                    ),
                });
            }
        }

        let mut bad_spans: Vec<oxc_span::Span> = Vec::new();
        for body in step_fns {
            let mut checker = StepReturnChecker {
                collector: self,
                local_kinds: FxHashMap::default(),
                bad_spans: &mut bad_spans,
            };
            checker.visit_function_body(body);
        }
        for span in bad_spans {
            self.diagnostics.push(PremierDiagnostic {
                code: "PREMIER_E301".into(),
                severity: DiagnosticSeverity::Error,
                message: "ctx.step cannot return a `Secret<T>` or non-Storable `Wire` value".into(),
                start: self.line_index.line_col(self.source, span.start),
                end: self.line_index.line_col(self.source, span.end),
                suggested_fix: Some(
                    "Consume secrets strictly inside `ctx.step` and return only Storable data"
                        .into(),
                ),
            });
        }
    }
}

/// Walks a single `ctx.step` callback body (descending into `if`/`try`/blocks/loops, but NOT into
/// nested functions) to catch any returned `Secret<T>` or non-Storable `Wire` value, including
/// local aliases and wrapped `{ s }` / `[s]` returns.
/// Every binding a destructuring pattern declares.
fn pattern_symbols(pat: &BindingPattern<'_>) -> Vec<SymbolId> {
    struct Ids(Vec<SymbolId>);
    impl<'a> Visit<'a> for Ids {
        fn visit_binding_identifier(&mut self, id: &oxc_ast::ast::BindingIdentifier<'a>) {
            self.0.extend(id.symbol_id.get());
        }
    }
    let mut ids = Ids(Vec::new());
    ids.visit_binding_pattern(pat);
    ids.0
}

/// The plain bindings a destructuring assignment (`[s] = ..`, `({ s, t: u } = ..)`) writes.
/// `None` for a target that is not a destructuring pattern.
fn destructured_symbols(target: &AssignmentTarget<'_>, scoping: &Scoping) -> Option<Vec<SymbolId>> {
    struct Ids<'s> {
        scoping: &'s Scoping,
        found: Vec<SymbolId>,
    }
    impl Ids<'_> {
        fn add(&mut self, id: &IdentifierReference<'_>) {
            self.found.extend(
                id.reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id()),
            );
        }
    }
    impl<'a> Visit<'a> for Ids<'_> {
        fn visit_simple_assignment_target(&mut self, t: &SimpleAssignmentTarget<'a>) {
            if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = t {
                self.add(id);
            }
        }
        fn visit_assignment_target_property_identifier(
            &mut self,
            p: &oxc_ast::ast::AssignmentTargetPropertyIdentifier<'a>,
        ) {
            self.add(&p.binding);
        }
    }
    if !matches!(
        target,
        AssignmentTarget::ArrayAssignmentTarget(_) | AssignmentTarget::ObjectAssignmentTarget(_)
    ) {
        return None;
    }
    let mut ids = Ids {
        scoping,
        found: Vec::new(),
    };
    ids.visit_assignment_target(target);
    Some(ids.found)
}

/// The binding at the root of `a.b[c]`, if it is one.
fn root_ident<'e, 'x>(mut expr: &'e Expression<'x>) -> Option<&'e IdentifierReference<'x>> {
    loop {
        expr = match expr {
            Expression::Identifier(id) => return Some(id),
            Expression::StaticMemberExpression(m) => &m.object,
            Expression::ComputedMemberExpression(m) => &m.object,
            Expression::ParenthesizedExpression(p) => &p.expression,
            Expression::TSAsExpression(e) => &e.expression,
            Expression::TSNonNullExpression(e) => &e.expression,
            _ => return None,
        };
    }
}

/// Methods that store their arguments in the object they are called on.
const STORING_METHODS: &[&str] = &["push", "unshift", "splice", "set", "add", "fill"];

/// What a statement stores into an existing object: `o.k = v`, `a[i] = v`, `a.push(v)`.
/// Gives the object's root identifier and the stored values.
fn stored_into<'e, 'x>(
    assign: Option<&'e AssignmentExpression<'x>>,
    call: Option<&'e CallExpression<'x>>,
) -> Option<(&'e IdentifierReference<'x>, Vec<&'e Expression<'x>>)> {
    if let Some(assign) = assign {
        let member = assign.left.as_member_expression()?;
        return Some((root_ident(member.object())?, vec![&assign.right]));
    }
    let call = call?;
    let Expression::StaticMemberExpression(m) = &call.callee else {
        return None;
    };
    if !STORING_METHODS.contains(&m.property.name.as_str()) {
        return None;
    }
    let values = call
        .arguments
        .iter()
        .map(|a| match a {
            Argument::SpreadElement(s) => &s.argument,
            other => other.to_expression(),
        })
        .collect();
    Some((root_ident(&m.object)?, values))
}

/// Calls whose result carries what they are given (`String(s)` is the secret as text).
const SECRET_WRAPPERS: &[&str] = &[
    "String",
    "btoa",
    "atob",
    "encodeURI",
    "encodeURIComponent",
    "escape",
    "structuredClone",
    "JSON.stringify",
    "Buffer.from",
    "Promise.resolve",
    "Array.from",
    "Array.of",
    "Object.assign",
    "Object.freeze",
    "Object.values",
    "Object.entries",
    "Uint8Array.from",
];

struct StepReturnChecker<'a, 'b> {
    collector: &'b BodyCollector<'a>,
    local_kinds: FxHashMap<SymbolId, ValueKind>,
    bad_spans: &'b mut Vec<oxc_span::Span>,
}

impl<'a> StepReturnChecker<'a, '_> {
    /// `o.k = s`, `a.push(s)`: the object now holds what was stored.
    fn record_store(
        &mut self,
        assign: Option<&AssignmentExpression<'_>>,
        call: Option<&CallExpression<'_>>,
    ) {
        if let Some((root, values)) = stored_into(assign, call)
            && let Some(sym) = self.collector.symbol_of(root)
        {
            let kind = self
                .collector
                .first_non_storable(values.into_iter(), Some(&self.local_kinds));
            if kind.non_storable_reason().is_some() {
                self.local_kinds.insert(sym, kind);
            }
        }
    }

    fn record_local(&mut self, sym: SymbolId, value: &Expression<'_>) {
        let kind = self
            .collector
            .classify_expr_with_locals(value, Some(&self.local_kinds));
        if kind.non_storable_reason().is_some() || !self.local_kinds.contains_key(&sym) {
            self.local_kinds.insert(sym, kind);
        }
    }
}

impl<'a> Visit<'a> for StepReturnChecker<'a, '_> {
    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if let (BindingPattern::BindingIdentifier(id), Some(init)) = (&decl.id, &decl.init)
            && let Some(sym) = id.symbol_id.get()
        {
            self.record_local(sym, init);
        } else if let Some(init) = &decl.init {
            // `const [s] = [new Secret(..)]`: every binding may hold the value.
            let kind = self
                .collector
                .classify_expr_with_locals(init, Some(&self.local_kinds));
            if kind.non_storable_reason().is_some() {
                for sym in pattern_symbols(&decl.id) {
                    self.local_kinds.insert(sym, kind.clone());
                }
            }
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
            && let Some(sym) = self.collector.symbol_of(id)
        {
            self.record_local(sym, &assign.right);
        } else if let Some(syms) = destructured_symbols(&assign.left, self.collector.scoping) {
            // `[s] = [new Secret(..)]`: every target may hold the value.
            let kind = self
                .collector
                .classify_expr_with_locals(&assign.right, Some(&self.local_kinds));
            if kind.non_storable_reason().is_some() {
                for sym in syms {
                    self.local_kinds.insert(sym, kind.clone());
                }
            }
        }
        self.record_store(Some(assign), None);
        walk::walk_assignment_expression(self, assign);
    }

    fn visit_assignment_pattern(&mut self, ap: &AssignmentPattern<'a>) {
        if let BindingPattern::BindingIdentifier(id) = &ap.left
            && let Some(sym) = id.symbol_id.get()
        {
            self.record_local(sym, &ap.right);
        }
        walk::walk_assignment_pattern(self, ap);
    }

    fn visit_return_statement(&mut self, ret: &ReturnStatement<'a>) {
        if let Some(ref arg) = ret.argument {
            let kind = self
                .collector
                .classify_expr_with_locals(arg, Some(&self.local_kinds));
            if matches!(kind, ValueKind::Secret { .. } | ValueKind::Wire { .. }) {
                self.bad_spans.push(arg.span());
            }
        }
        walk::walk_return_statement(self, ret);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.record_store(None, Some(call));
        walk::walk_call_expression(self, call);
    }

    // Do not confuse a nested function's `return` with the step callback's `return`.
    fn visit_arrow_function_expression(&mut self, _arrow: &ArrowFunctionExpression<'a>) {}
    fn visit_function(&mut self, _func: &Function<'a>, _flags: ScopeFlags) {}
}

impl<'a> Visit<'a> for BodyCollector<'a> {
    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if !self.in_step
            && let (BindingPattern::BindingIdentifier(id), Some(init)) = (&decl.id, &decl.init)
            && let Some(sym) = id.symbol_id.get()
        {
            self.record(sym, init);
        } else if !self.in_step
            && let Some(init) = &decl.init
            && !matches!(decl.id, BindingPattern::BindingIdentifier(_))
        {
            for sym in pattern_symbols(&decl.id) {
                self.record_store(sym, &[init]);
            }
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        if !self.in_step
            && let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
            && let Some(sym) = self.symbol_of(id)
        {
            self.record(sym, &assign.right);
        } else if !self.in_step
            && let Some(syms) = destructured_symbols(&assign.left, self.scoping)
        {
            for sym in syms {
                self.record_store(sym, &[&assign.right]);
            }
        }
        if !self.in_step
            && let Some((root, values)) = stored_into(Some(assign), None)
            && let Some(sym) = self.symbol_of(root)
        {
            self.record_store(sym, &values);
        }
        walk::walk_assignment_expression(self, assign);
    }

    fn visit_assignment_pattern(&mut self, ap: &AssignmentPattern<'a>) {
        if !self.in_step
            && let BindingPattern::BindingIdentifier(id) = &ap.left
            && let Some(sym) = id.symbol_id.get()
        {
            self.record(sym, &ap.right);
        }
        walk::walk_assignment_pattern(self, ap);
    }

    fn visit_await_expression(&mut self, aw: &AwaitExpression<'a>) {
        if !self.in_step && durable_op_name(&aw.argument, self.ctx).is_none() {
            let is_durable_promise = self
                .file
                .zip(self.oracle)
                .and_then(|(f, o)| o.is_span_durable_promise(f, aw.argument.span()).ok())
                .unwrap_or(false);
            // Unknown `ctx.*` calls look durable but are not in DURABLE_CTX_OPS.
            let unknown_ctx_op = match &aw.argument {
                Expression::CallExpression(call) => match &call.callee {
                    Expression::StaticMemberExpression(m) if self.ctx.is_ctx_expr(&m.object) => {
                        Some(m.property.name.as_str())
                    }
                    _ => None,
                },
                _ => None,
            };
            self.diagnostics.push(PremierDiagnostic {
                code: "PREMIER_E101".into(),
                severity: DiagnosticSeverity::Error,
                message: match (unknown_ctx_op, is_durable_promise) {
                    (Some(op), _) => format!(
                        "`{}.{op}` is not a durable operation (supported: {})",
                        self.ctx,
                        premier_oxc::DURABLE_CTX_OPS.join(", ")
                    ),
                    (None, true) => {
                        "Direct `await` on a `DurablePromise` variable/helper is not supported; await a `ctx.*` durable operation directly"
                            .into()
                    }
                    (None, false) => {
                        "Raw `await` on non-durable Promise is forbidden inside `premier.durable`"
                            .into()
                    }
                },
                start: self.line_index.line_col(self.source, aw.span.start),
                end: self.line_index.line_col(self.source, aw.span.end),
                suggested_fix: Some("Wrap in `await ctx.step(\"label\", async () => ...)`".into()),
            });
        }
        walk::walk_await_expression(self, aw);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let ctx_op = match &call.callee {
            Expression::StaticMemberExpression(m) if self.ctx.is_ctx_expr(&m.object) => {
                Some(m.property.name.as_str())
            }
            _ => None,
        };
        if !self.in_step && matches!(ctx_op, Some("step" | "onRollback")) {
            let (names, objs) = Self::reveal_names(call);
            let saved = (
                std::mem::replace(&mut self.reveal, names),
                std::mem::replace(&mut self.reveal_objs, objs),
            );
            if ctx_op == Some("step") {
                self.check_step_body_for_secret_return(call);
            }
            for (part, body) in premier_oxc::step_call_parts(call) {
                self.in_step = body;
                match part {
                    premier_oxc::StepPart::Arg(arg) => self.visit_argument(arg),
                    premier_oxc::StepPart::Prop(prop) => self.visit_object_property_kind(prop),
                }
            }
            self.in_step = false;
            (self.reveal, self.reveal_objs) = saved;
            return;
        }
        if !self.in_step
            && let Some((root, values)) = stored_into(None, Some(call))
            && let Some(sym) = self.symbol_of(root)
        {
            self.record_store(sym, &values);
        }
        walk::walk_call_expression(self, call);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_returning_a_secret_is_e301_and_a_secret_ref_is_fine() {
        let bad_step = r#"
        export const wf2 = premier.durable({ name: "leak2" }, async (ctx) => {
            const s = await ctx.step("get", () => new Secret("sk_live_456"));
            return s;
        });
        "#;
        let r2 = analyze_typescript_source("leak2.ts", bad_step);
        assert!(r2.diagnostics.iter().any(|d| d.code == "PREMIER_E301"));

        // A step-local of the same name as a handler Secret is its own binding.
        let shadow = r#"
        export const wf = premier.durable({ name: "shadow" }, async (ctx) => {
            const raw = new Secret("sk_live");
            return await ctx.step("get", () => { const raw = 1; return raw; });
        });
        "#;
        let r = analyze_typescript_source("shadow.ts", shadow);
        assert!(r.diagnostics.is_empty(), "{:?}", r.diagnostics);

        let good = r#"
        export const wf3 = premier.durable({ name: "ok" }, async (ctx) => {
            const stripeKey = ctx.secret("STRIPE_KEY");
            await ctx.sleep("wait", "1m");
            const res = await ctx.step("charge", ({ secret }) => chargeApi(secret(stripeKey)));
            return res;
        });
        "#;
        let r3 = analyze_typescript_source("ok.ts", good);
        assert!(
            r3.diagnostics.is_empty(),
            "valid SecretRef produced diagnostics: {:?}",
            r3.diagnostics
        );
    }

    #[test]
    fn catches_raw_await_e101() {
        let bad = r#"
        export const wf = premier.durable({ name: "raw-await" }, async (ctx) => {
            const r = await fetch("https://example.com");
            return r;
        });
        "#;
        let res = analyze_typescript_source("raw.ts", bad);
        assert!(res.diagnostics.iter().any(|d| d.code == "PREMIER_E101"));
    }

    #[test]
    fn catches_e301_in_nested_step_returns_wrapped_aliases_and_method_shorthand() {
        for (name, src) in [
            (
                "nested_if",
                r#"export const wf = premier.durable({ name: "a" }, async (ctx) => {
                    return await ctx.step("s", () => { if (true) { const s = new Secret("k"); return s; } return null; });
                });"#,
            ),
            (
                "wrapped_obj",
                r#"export const wf = premier.durable({ name: "b" }, async (ctx) => {
                    return await ctx.step("s", () => { const s = new Secret("k"); const alias = s; return { alias }; });
                });"#,
            ),
            (
                "wrapped_arr",
                r#"export const wf = premier.durable({ name: "c" }, async (ctx) => {
                    return await ctx.step("s", () => { try { const s = new Secret("k"); return [s]; } catch { return []; } });
                });"#,
            ),
            (
                "method_shorthand",
                r#"export const wf = premier.durable({ name: "d" }, async (ctx) => {
                    return await ctx.step("s", { run() { return new Secret("k"); } });
                });"#,
            ),
        ] {
            let r = analyze_typescript_source(name, src);
            assert!(
                r.diagnostics.iter().any(|d| d.code == "PREMIER_E301"),
                "case `{name}` must report PREMIER_E301, got: {:?}",
                r.diagnostics
            );
        }
    }

    #[test]
    fn on_rollback_is_in_step_and_expr_body_and_params_are_analyzed() {
        let ok_rb = r#"
        export const wf = premier.durable({ name: "rb" }, async (ctx) => {
            ctx.onRollback("undo", async () => {
                await fetch("https://example.com/undo");
            });
            return 1;
        });
        "#;
        let r_rb = analyze_typescript_source("rb.ts", ok_rb);
        assert!(
            r_rb.diagnostics.is_empty(),
            "ctx.onRollback must not trigger E101/E221: {:?}",
            r_rb.diagnostics
        );

        let bad_expr = r#"
        export const wf = premier.durable({ name: "eb" }, async (ctx) => await fetch("https://x"));
        "#;
        let r_eb = analyze_typescript_source("eb.ts", bad_expr);
        assert!(
            r_eb.diagnostics.iter().any(|d| d.code == "PREMIER_E101"),
            "expression-bodied durable handler must trigger E101: {:?}",
            r_eb.diagnostics
        );

        let bad_param = r#"
        export const wf = premier.durable({ name: "dp" }, async (ctx, x = await fetch("https://x")) => x);
        "#;
        let r_dp = analyze_typescript_source("dp.ts", bad_param);
        assert!(
            r_dp.diagnostics.iter().any(|d| d.code == "PREMIER_E101"),
            "default parameter await must trigger E101: {:?}",
            r_dp.diagnostics
        );
    }

    #[test]
    fn destructured_stored_constructed_and_renamed_secrets_are_tracked() {
        let leaks = |body: &str| -> bool {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
            );
            premier_ir_free_non_storable(&src)
        };
        for body in [
            r#"const [s] = [new Secret("k")]; await ctx.sleep("w", "1m"); return s;"#,
            r#"const { s } = { s: new Secret("k") }; await ctx.sleep("w", "1m"); return s;"#,
            r#"const box: any = {}; box.k = new Secret("k"); await ctx.sleep("w", "1m"); return box;"#,
            r#"const xs: any[] = []; xs.push(new Secret("k")); await ctx.sleep("w", "1m"); return xs;"#,
        ] {
            assert!(leaks(body), "{body}");
        }
        assert!(!leaks(
            r#"const [s] = [1]; await ctx.sleep("w", "1m"); return s;"#
        ));

        let e301 = |step: &str| -> bool {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx) => {{\n const r = ctx.secret(\"K\");\n return await ctx.step(\"s\", {step});\n}});"
            );
            analyze_typescript_source("w.ts", &src)
                .diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E301")
        };
        assert!(e301(r#"({ secret: reveal }) => reveal(r)"#));
        assert!(e301(r#"(c) => c.secret(r)"#));
        assert!(e301(r#"({ secret }) => new Wrapper(secret(r))"#));
        assert!(e301(
            r#"() => { const xs: any[] = []; xs.push(new Secret("k")); return xs; }"#
        ));
        assert!(!e301(r#"({ secret: reveal }) => charge(reveal(r))"#));

        // A constructor holds the secret it is handed, through a local too.
        assert!(e301(
            r#"({ secret }) => { const k = secret(r); return new Wrapper(k); }"#
        ));
        assert!(e301(
            r#"() => { const s = new Secret("k"); return new Wrapper(s); }"#
        ));
        assert!(!e301(r#"() => { const n = 1; return new Wrapper(n); }"#));
        // Destructuring assignment, not only declaration.
        assert!(e301(
            r#"() => { let s: any; [s] = [new Secret("k")]; return s; }"#
        ));
        assert!(e301(
            r#"() => { let s: any; ({ s } = { s: new Secret("k") }); return s; }"#
        ));
        assert!(e301(
            r#"() => { let t: any; ({ a: t } = { a: new Secret("k") }); return t; }"#
        ));
        assert!(!e301(r#"() => { let s: any; [s] = [1]; return s; }"#));
        for body in [
            r#"let s: any; [s] = [new Secret("k")]; await ctx.sleep("w", "1m"); return s;"#,
            r#"let s: any; ({ s } = { s: new Secret("k") }); await ctx.sleep("w", "1m"); return s;"#,
            r#"const s = new Secret("k"); const w = new Wrapper(s); await ctx.sleep("w", "1m"); return w;"#,
        ] {
            assert!(leaks(body), "{body}");
        }
    }

    /// Whether any handler binding is classified as non-Storable.
    fn premier_ir_free_non_storable(src: &str) -> bool {
        let allocator = Allocator::default();
        let ret = Parser::new(&allocator, src, SourceType::ts()).parse();
        let semantic = SemanticBuilder::new().build(&ret.program);
        let scoping = semantic.semantic.scoping();
        let line_index = LineIndex::new(src);
        struct Find<'s, 'a> {
            src: &'s str,
            line_index: &'s LineIndex,
            scoping: &'s Scoping,
            found: bool,
            _p: std::marker::PhantomData<&'a ()>,
        }
        impl<'a> Visit<'a> for Find<'_, 'a> {
            fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
                if is_premier_durable_call(call, Some(self.scoping))
                    && let Some(Argument::ArrowFunctionExpression(arrow)) = call.arguments.get(1)
                    && let ArrowFunctionBody::FunctionBody(body) = &arrow.body
                {
                    let ctx = durable_ctx(call, Some(self.scoping)).unwrap();
                    self.found = !non_storable_bindings_with_params(
                        self.src,
                        self.line_index,
                        self.scoping,
                        Some(&arrow.params),
                        Ok(body),
                        ctx,
                    )
                    .is_empty();
                }
            }
        }
        let mut find = Find {
            src,
            line_index: &line_index,
            scoping,
            found: false,
            _p: std::marker::PhantomData,
        };
        find.visit_program(&ret.program);
        find.found
    }

    #[test]
    fn a_secret_carried_by_text_members_or_wrappers_is_e301_and_passing_it_on_is_fine() {
        let codes = |step_body: &str| -> Vec<String> {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n  const k = ctx.secret(\"K\");\n  return await ctx.step(\"s\", async ({{ secret }}) => {{ const s = secret(k); {step_body} }});\n}});"
            );
            analyze_typescript_source("w.ts", &src)
                .diagnostics
                .into_iter()
                .map(|d| d.code)
                .collect()
        };
        for leak in [
            "return `Bearer ${s}`;",
            r#"return "a" + s;"#,
            "return String(s);",
            "return JSON.stringify(s);",
            "return btoa(s.expose());",
            "return Buffer.from(s.expose());",
            "return Promise.resolve(s);",
            "return s.toString();",
            "const o = { raw: s }; return o.raw;",
            "const t = `${s}`; return { t };",
            "const out: any = {}; out.k = String(s); return out;",
            "return [encodeURIComponent(s)];",
        ] {
            assert_eq!(codes(leak), ["PREMIER_E301"], "{leak}");
        }
        for fine in [
            "return await stripe.hold(s, 5);",
            "const r = await stripe.hold(s, 5); return r.id;",
            "return s.expose().length;",
            "return `${(await stripe.hold(s, 5)).id}`;",
        ] {
            assert!(codes(fine).is_empty(), "{fine}: {:?}", codes(fine));
        }
    }

    #[test]
    fn type_oracle_resolves_cross_file_exports_decls_spans_and_corsa_fails_honestly() {
        let oracle = ProjectTypeOracle::new(OracleMode::Strict);
        let types_path = Path::new("/virtual/types.ts");
        let main_path = Path::new("/virtual/main.ts");
        oracle.set_overlay(
            types_path,
            r#"
export interface Order { id: string; stream: ReadableStream; }
export async function remote(): Promise<number> { return 1; }
export const Helper = premier.durable.fn("helper", async (ctx, x: number): Promise<string> => String(x));
"#,
        );
        let main_src = r#"
import { Order, remote, Helper } from "./types";
export const W = premier.durable({ name: "w" }, async (ctx, o: Order) => {
  const x = await remote();
  const y = await Helper(ctx, 1);
  return [o.id, x, y];
});
"#;
        oracle.set_overlay(main_path, main_src);

        // 1. module_exports lists exported types & values from `types.ts`
        let exports = oracle.module_exports(types_path).unwrap();
        assert!(exports.iter().any(|e| e.name == "Order" && e.is_type_only));
        assert!(
            exports
                .iter()
                .any(|e| e.name == "remote" && e.kind == SymbolKind::AsyncFunction)
        );
        assert!(
            exports
                .iter()
                .any(|e| e.name == "Helper" && e.kind == SymbolKind::DurableFn)
        );

        // 2. symbol_decl resolves imported `remote` back to `/virtual/types.ts`
        let remote_offset = main_src.find("remote()").unwrap() as u32;
        let decl = oracle
            .symbol_decl(
                main_path,
                oxc_span::Span::new(remote_offset, remote_offset + 6),
            )
            .unwrap()
            .expect("symbol_decl for imported remote");
        assert_eq!(decl.name, "remote");
        assert_eq!(decl.file, types_path);

        // 3. type_of_span classifies `Helper(ctx, 1)` as `DurablePromise<string>` and `remote()` as `Promise<number>`
        let helper_call_start = main_src.find("Helper(ctx, 1)").unwrap() as u32;
        let helper_ty = oracle
            .type_of_span(
                main_path,
                oxc_span::Span::new(helper_call_start, helper_call_start + 14),
            )
            .unwrap();
        assert!(matches!(
            oracle.get_type(helper_ty),
            PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(_))
        ));

        let remote_call_ty = oracle
            .type_of_span(
                main_path,
                oxc_span::Span::new(remote_offset, remote_offset + 8),
            )
            .unwrap();
        assert!(matches!(
            oracle.get_type(remote_call_ty),
            PremierTypeIR::WireOpaque(WireOpaqueKind::Promise(_))
        ));

        // 4. CorsaIpcOracle honestly reports BackendUnavailable when binary is missing (never fakes!)
        let corsa = CorsaIpcOracle::new("/definitely/nonexistent/tsgo-binary");
        let err = corsa
            .type_of_span(main_path, oxc_span::Span::new(0, 1))
            .unwrap_err();
        assert!(matches!(err, OracleError::BackendUnavailable(_)), "{err:?}");
    }

    #[test]
    fn e304_catches_aliased_transitive_mixin_param_prop_and_accessor_on_rpc_target() {
        let dir = std::env::temp_dir().join(format!("premier-e304-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let base_path = dir.join("base.ts");
        let main_path = dir.join("main.ts");
        std::fs::write(
            &base_path,
            "export class RpcBase extends RpcTarget { ok() { return 1; } }\n",
        )
        .unwrap();
        let dflt_path = dir.join("dflt.ts");
        std::fs::write(
            &dflt_path,
            "export default class D extends RpcTarget { ok() { return 1; } }\n",
        )
        .unwrap();
        let reexp_path = dir.join("reexp.ts");
        std::fs::write(
            &reexp_path,
            "export { RpcTarget as Base } from 'cloudflare:workers';\n",
        )
        .unwrap();
        let constexp_path = dir.join("constexp.ts");
        std::fs::write(
            &constexp_path,
            "import { RpcTarget as R } from 'cloudflare:workers';\nexport const CE = class extends RpcTarget {};\nexport const CA = RpcTarget;\nexport { R as LBase };\n",
        )
        .unwrap();

        let cases = [
            (
                "aliased",
                "import { RpcTarget as R } from 'cloudflare:workers'; export class A extends R { private secret() { return 1; } }",
            ),
            (
                "transitive-local",
                "class Base extends RpcTarget {} export class Sub extends Base { protected leak() { return 1; } }",
            ),
            (
                "transitive-crossfile",
                "import { RpcBase } from './base'; export class Sub2 extends RpcBase { private badField = 1; }",
            ),
            (
                "default-import",
                "import D from './dflt'; export class SubD extends D { private leak() { return 1; } }",
            ),
            (
                "reexport-alias",
                "import { Base } from './reexp'; export class SubR extends Base { private leak() { return 1; } }",
            ),
            (
                "crossfile-class-expr",
                "import { CE } from './constexp'; export class X1 extends CE { private a = 1; }",
            ),
            (
                "crossfile-const-alias",
                "import { CA } from './constexp'; export class X2 extends CA { protected b() {} }",
            ),
            (
                "crossfile-local-reexport",
                "import { LBase } from './constexp'; export class X3 extends LBase { private c = 1; }",
            ),
            (
                "class-expr",
                "const A = class extends RpcTarget {}; export class B extends A { private leak() { return 1; } }",
            ),
            (
                "const-alias",
                "const R = RpcTarget; export class B2 extends R { private leak() { return 1; } }",
            ),
            (
                "mixin",
                "declare function Mix<T>(c: T): T; export class M extends Mix(RpcTarget) { private m() {} }",
            ),
            (
                "param-prop",
                "export class P extends RpcTarget { constructor(private apiKey: string) { super(); } }",
            ),
            (
                "getter",
                "export class G extends RpcTarget { private get hidden() { return 1; } }",
            ),
            (
                "accessor",
                "export class Ac extends RpcTarget { private accessor token = 'x'; }",
            ),
        ];
        for (label, src) in cases {
            std::fs::write(&main_path, src).unwrap();
            let res = analyze_typescript_source(&main_path.to_string_lossy(), src);
            assert!(
                res.diagnostics.iter().any(|d| d.code == "PREMIER_E304"),
                "expected PREMIER_E304 for {label}, got {:?}",
                res.diagnostics
            );
        }

        // ECMAScript #private members must pass cleanly with 0 E304 diagnostics.
        let ok_src = "export class Good extends RpcTarget { #k = 'x'; #internal() { return this.#k; } pub() { return this.#internal(); } }";
        std::fs::write(&main_path, ok_src).unwrap();
        let ok_res = analyze_typescript_source(&main_path.to_string_lossy(), ok_src);
        assert!(
            !ok_res.diagnostics.iter().any(|d| d.code == "PREMIER_E304"),
            "unexpected E304 on #private: {:?}",
            ok_res.diagnostics
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
