// SPDX-License-Identifier: MIT OR Apache-2.0
//! Type-Directed Effect Lattice & Value-Kind Checks (`ADR-0003`, `ADR-0004`).
//!
//! Runs on top of [`crate::oracle::ProjectTypeOracle`] to enforce:
//! - `PREMIER_E101`: Type-directed `await expr` inside `Durable` (allows `DurablePromise<T>`, rejects `Promise<T>` / `any` / `unknown`).
//! - `PREMIER_E102`: Calling a `premier.durable.fn` inside `Async`/`Sync` or `ctx.step` scope.
//! - `PREMIER_E201`: Widening a `premier.durable` / `premier.durable.fn` / durable closure to `Function` / `Promise` / `any` / `unknown`.
//! - `PREMIER_E203`: `DurableContext` (`ctx`) escaping to an uncompiled function, object/array literal, assignment, return, or non-combinator closure.
//! - `PREMIER_E210`: Suspending `for..of` over a non-Array iterable (`Set`, `Map`, `Iterable`, `Generator`, `string`, or opaque under `--strict`).
//! - `PREMIER_E220`: Shared mutable `let`/`var` captured across concurrent combinator branches (`ctx.all`/`map`/`race`/`any`/`allSettled`).
//! - `PREMIER_E301`: Type-directed `Storable` enforcement on live bindings & `ctx.step` return values (including cross-file imported types).
//! - `PREMIER_E305`: Incoming `RpcStub` / callback escaping an RPC method without `.dup()`.
//! - `PREMIER_E306`: Exposed RPC missing explicit `auth` policy or exposing `InternalDurableRef<T>` / `Secret<T>` / `Redacted<T>` on wire.

use crate::oracle::{PremierTypeIR, ProjectTypeOracle, SymbolKind, TypeOracle, WireOpaqueKind};
use oxc_ast::ast::{
    Argument, ArrowFunctionBody, ArrowFunctionExpression, AssignmentExpression, AssignmentTarget,
    AwaitExpression, BindingPattern, CallExpression, ClassElement, Expression, ForOfStatement,
    FormalParameters, Function, FunctionBody, IdentifierReference, ObjectPropertyKind, PropertyKey,
    ReturnStatement, SimpleAssignmentTarget, Statement, TSAsExpression, TSSatisfiesExpression,
    TSType, TSTypeName, UpdateExpression, VariableDeclaration, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_semantic::{ScopeFlags, Scoping, SymbolId};
use oxc_span::{GetSpan, Span};
use premier_oxc::{
    DiagnosticSeverity, LineIndex, OpCtx, PremierDiagnostic, StepPart, durable_ctx,
    durable_op_name, is_premier_durable_call, step_call_parts,
};
use rustc_hash::{FxHashMap, FxHashSet};
use std::path::Path;

const COMBINATOR_OPS: &[&str] = &["all", "allSettled", "race", "any", "map", "retry"];
const MUTATOR_METHODS: &[&str] = &[
    "push",
    "pop",
    "shift",
    "unshift",
    "splice",
    "sort",
    "reverse",
    "fill",
    "copyWithin",
    "set",
    "add",
    "delete",
    "clear",
];

#[derive(Debug, Clone, Copy, Default)]
pub struct EffectCheckOptions {
    pub strict_unknown: bool,
}

/// Collect type-directed non-Storable bindings inside a durable handler using [`ProjectTypeOracle`].
/// Merged with syntactic [`crate::non_storable_bindings_with_params`] so `premier_ir`'s exact
/// backward bitset liveness emits `PREMIER_E301` iff a non-Storable binding is live at a suspension!
pub fn oracle_non_storable_bindings(
    file: &Path,
    oracle: &ProjectTypeOracle,
    params: Option<&FormalParameters<'_>>,
    body: Result<&FunctionBody<'_>, &Expression<'_>>,
    ctx: OpCtx<'_>,
    strict_unknown: bool,
) -> FxHashMap<SymbolId, String> {
    struct Collector<'a> {
        file: &'a Path,
        oracle: &'a ProjectTypeOracle,
        ctx: OpCtx<'a>,
        strict_unknown: bool,
        in_step: bool,
        non_storable: FxHashMap<SymbolId, String>,
    }

    impl<'a> Collector<'a> {
        fn check_binding_ident(&mut self, id: &oxc_ast::ast::BindingIdentifier<'_>) {
            let Some(sym) = id.symbol_id.get() else {
                return;
            };
            // Skip the `ctx` parameter itself (never serialized as a slot)
            if self.ctx.sym == Some(sym) {
                return;
            }
            if let Ok(Err(reason)) =
                self.oracle
                    .check_span_storable(self.file, id.span, self.strict_unknown)
            {
                self.non_storable.entry(sym).or_insert(reason);
            }
        }

        fn check_pattern(&mut self, pat: &BindingPattern<'_>) {
            match pat {
                BindingPattern::BindingIdentifier(id) => self.check_binding_ident(id),
                BindingPattern::AssignmentPattern(ap) => self.check_pattern(&ap.left),
                BindingPattern::ObjectPattern(obj) => {
                    for p in &obj.properties {
                        self.check_pattern(&p.value);
                    }
                    if let Some(rest) = &obj.rest {
                        self.check_pattern(&rest.argument);
                    }
                }
                BindingPattern::ArrayPattern(arr) => {
                    for el in &arr.elements {
                        if let Some(p) = el.as_binding_pattern() {
                            self.check_pattern(p);
                        }
                    }
                    if let Some(rest) = &arr.rest {
                        self.check_pattern(&rest.argument);
                    }
                }
            }
        }
    }

    impl<'v> Visit<'v> for Collector<'_> {
        fn visit_formal_parameters(&mut self, params: &FormalParameters<'v>) {
            for (idx, p) in params.items.iter().enumerate() {
                if idx == 0 {
                    // Skip `ctx` parameter
                    continue;
                }
                self.check_pattern(&p.pattern);
            }
        }

        fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'v>) {
            if !self.in_step {
                self.check_pattern(&decl.id);
            }
            walk::walk_variable_declarator(self, decl);
        }

        fn visit_call_expression(&mut self, call: &CallExpression<'v>) {
            if !self.in_step
                && let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
                && self.ctx.is_ctx_expr(&m.object)
                && matches!(m.property.name.as_str(), "step" | "onRollback")
            {
                for (part, is_body) in step_call_parts(call) {
                    let prev = self.in_step;
                    self.in_step = is_body;
                    match part {
                        StepPart::Arg(a) => self.visit_argument(a),
                        StepPart::Prop(p) => self.visit_object_property_kind(p),
                    }
                    self.in_step = prev;
                }
                return;
            }
            walk::walk_call_expression(self, call);
        }

        fn visit_arrow_function_expression(&mut self, _arrow: &ArrowFunctionExpression<'v>) {
            // Do not record inner closure-local bindings as outer durable frame bindings
        }

        fn visit_function(&mut self, _f: &Function<'v>, _flags: ScopeFlags) {}
    }

    let mut c = Collector {
        file,
        oracle,
        ctx,
        strict_unknown,
        in_step: false,
        non_storable: FxHashMap::default(),
    };
    if let Some(p) = params {
        c.visit_formal_parameters(p);
    }
    match body {
        Ok(b) => c.visit_function_body(b),
        Err(e) => c.visit_expression(e),
    }
    c.non_storable
}

/// Run all `TypeOracle`-backed effect lattice & value-kind diagnostics on a parsed program.
#[expect(
    clippy::too_many_arguments,
    reason = "retain the public analyzer entry point shared by compiler and editor integrations"
)]
pub fn run_oracle_effect_checks(
    file: &Path,
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    program: &oxc_ast::ast::Program<'_>,
    oracle: &ProjectTypeOracle,
    opts: EffectCheckOptions,
    diagnostics: &mut Vec<PremierDiagnostic>,
) {
    // Pre-pass: collect direct, aliased, imported, mixin, and transitive `RpcTarget` subclasses (ADR-0006 §2.2).
    let mut rpc_target_names: FxHashSet<String> = FxHashSet::default();
    rpc_target_names.insert("RpcTarget".to_owned());
    let mut rpc_ns_names: FxHashSet<String> = FxHashSet::default();
    for stmt in &program.body {
        if let Statement::ImportDeclaration(imp) = stmt
            && let Some(specs) = &imp.specifiers
        {
            for spec in specs {
                match spec {
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(s) => {
                        let local = s.local.name.as_str();
                        if s.imported.name() == "RpcTarget"
                            || matches!(
                                oracle.resolve_name(file, local),
                                Ok(Some(d)) if d.kind == SymbolKind::RpcTargetClass
                            )
                        {
                            rpc_target_names.insert(local.to_owned());
                        }
                    }
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                        let local = s.local.name.as_str();
                        if matches!(
                            oracle.resolve_name(file, local),
                            Ok(Some(d)) if d.kind == SymbolKind::RpcTargetClass
                        ) {
                            rpc_target_names.insert(local.to_owned());
                        }
                    }
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => {
                        rpc_ns_names.insert(s.local.name.as_str().to_owned());
                    }
                }
            }
        }
    }
    // Propagate local `RpcTarget` subclasses to a fixed point via AST walk (covers `export class`,
    // `export default class`, nested classes, mixins, and `B extends A extends RpcTarget`).
    struct ClassRpcPropagator<'p> {
        rpc_target_names: &'p mut FxHashSet<String>,
        rpc_ns_names: &'p FxHashSet<String>,
        file: &'p Path,
        oracle: &'p ProjectTypeOracle,
        changed: bool,
    }
    impl<'v> Visit<'v> for ClassRpcPropagator<'_> {
        fn visit_class(&mut self, c: &oxc_ast::ast::Class<'v>) {
            if let (Some(id), Some(h)) = (&c.id, &c.heritage) {
                let cname = id.name.as_str();
                if !self.rpc_target_names.contains(cname)
                    && expr_inherits_rpc_target(
                        &h.expression,
                        self.rpc_target_names,
                        self.rpc_ns_names,
                        self.file,
                        self.oracle,
                    )
                {
                    self.rpc_target_names.insert(cname.to_owned());
                    self.changed = true;
                }
            }
            walk::walk_class(self, c);
        }

        fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'v>) {
            if let BindingPattern::BindingIdentifier(id) = &decl.id
                && let Some(init) = &decl.init
            {
                let vname = id.name.as_str();
                if !self.rpc_target_names.contains(vname)
                    && expr_inherits_rpc_target(
                        init,
                        self.rpc_target_names,
                        self.rpc_ns_names,
                        self.file,
                        self.oracle,
                    )
                {
                    self.rpc_target_names.insert(vname.to_owned());
                    self.changed = true;
                }
            }
            walk::walk_variable_declarator(self, decl);
        }
    }
    loop {
        let mut prop = ClassRpcPropagator {
            rpc_target_names: &mut rpc_target_names,
            rpc_ns_names: &rpc_ns_names,
            file,
            oracle,
            changed: false,
        };
        prop.visit_program(program);
        if !prop.changed {
            break;
        }
    }

    let mut durable_generate_syms: FxHashSet<SymbolId> = FxHashSet::default();
    let workspace_ai_canon = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|root| std::fs::canonicalize(root.join("packages/ai/src/index.ts")).ok());
    for stmt in &program.body {
        if let Statement::ImportDeclaration(imp) = stmt
            && let Some(src) = imp.source.value.as_str()
            && let Some(specs) = &imp.specifiers
        {
            let is_genuine_ai_pkg =
                matches!(src, "@premierdev/ai" | "@premierdev/core" | "premier")
                    || workspace_ai_canon.as_ref().is_some_and(|ai_c| {
                        file.parent()
                            .and_then(|d| std::fs::canonicalize(d.join(src)).ok())
                            .is_some_and(|c| c == *ai_c)
                    });
            if is_genuine_ai_pkg {
                for spec in specs {
                    if let oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(s) = spec
                        && s.imported.name() == "durableGenerate"
                        && let Some(sym) = s.local.symbol_id.get()
                    {
                        durable_generate_syms.insert(sym);
                    }
                }
            }
        }
    }

    let mut visitor = ModuleEffectVisitor {
        file,
        source,
        line_index,
        scoping,
        oracle,
        opts,
        diagnostics,
        durable_depth: 0,
        step_depth: 0,
        ctx: OpCtx::named(""),
        in_combinator_callback: false,
        durable_outer_syms: FxHashSet::default(),
        widened_var_syms: FxHashSet::default(),
        seen_e203_spans: FxHashSet::default(),
        rpc_target_names,
        rpc_ns_names,
        durable_generate_syms,
    };
    visitor.visit_program(program);
}

fn expr_inherits_rpc_target(
    expr: &Expression<'_>,
    rpc_names: &FxHashSet<String>,
    rpc_ns: &FxHashSet<String>,
    file: &Path,
    oracle: &ProjectTypeOracle,
) -> bool {
    match expr.get_inner_expression() {
        Expression::Identifier(id) => {
            rpc_names.contains(id.name.as_str())
                || matches!(
                    oracle.resolve_name(file, id.name.as_str()),
                    Ok(Some(d)) if d.kind == SymbolKind::RpcTargetClass
                )
        }
        Expression::StaticMemberExpression(m) => {
            if m.property.name == "RpcTarget" {
                return true;
            }
            if let Expression::Identifier(obj) = m.object.get_inner_expression()
                && rpc_ns.contains(obj.name.as_str())
                && matches!(
                    oracle.resolve_namespace_member(file, obj.name.as_str(), m.property.name.as_str()),
                    Ok(Some(d)) if d.kind == SymbolKind::RpcTargetClass
                )
            {
                return true;
            }
            false
        }
        Expression::ClassExpression(ce) => ce.heritage.as_ref().is_some_and(|h| {
            expr_inherits_rpc_target(&h.expression, rpc_names, rpc_ns, file, oracle)
        }),
        Expression::CallExpression(call) => {
            expr_inherits_rpc_target(&call.callee, rpc_names, rpc_ns, file, oracle)
                || call.arguments.iter().any(|arg| {
                    arg.as_expression().is_some_and(|e| {
                        expr_inherits_rpc_target(e, rpc_names, rpc_ns, file, oracle)
                    })
                })
        }
        _ => false,
    }
}

struct ModuleEffectVisitor<'a> {
    file: &'a Path,
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    oracle: &'a ProjectTypeOracle,
    opts: EffectCheckOptions,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    durable_depth: usize,
    step_depth: usize,
    ctx: OpCtx<'a>,
    in_combinator_callback: bool,
    /// All `let`/`var`/`const` bindings declared directly in the enclosing durable handler body.
    durable_outer_syms: FxHashSet<SymbolId>,
    /// Variables declared with a widened function/any/unknown type (`let f: any; f = Wf`).
    widened_var_syms: FxHashSet<SymbolId>,
    seen_e203_spans: FxHashSet<(u32, u32)>,
    rpc_target_names: FxHashSet<String>,
    rpc_ns_names: FxHashSet<String>,
    durable_generate_syms: FxHashSet<SymbolId>,
}

impl<'a> ModuleEffectVisitor<'a> {
    fn push_err(&mut self, code: &str, span: Span, msg: impl Into<String>, fix: Option<&str>) {
        let start = self.line_index.line_col(self.source, span.start);
        let end = self.line_index.line_col(self.source, span.end);
        // Avoid duplicate diagnostics at the same code & span
        if self.diagnostics.iter().any(|d| {
            d.code == code && d.start.line == start.line && d.start.col_utf16 == start.col_utf16
        }) {
            return;
        }
        self.diagnostics.push(PremierDiagnostic {
            code: code.to_owned(),
            severity: DiagnosticSeverity::Error,
            message: msg.into(),
            start,
            end,
            suggested_fix: fix.map(str::to_owned),
        });
    }

    fn is_durable_value_expr(&self, expr: &Expression<'_>) -> bool {
        let inner = expr.get_inner_expression();
        match inner {
            Expression::CallExpression(c) if is_premier_durable_call(c, Some(self.scoping)) => true,
            Expression::Identifier(id) => {
                // Respect lexical shadowing: if `id` resolves to a non-root local symbol,
                // it is NOT the top-level durable workflow/function!
                if let Some(ref_id) = id.reference_id.get()
                    && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                    && self.scoping.symbol_scope_id(sym) != self.scoping.root_scope_id()
                {
                    return false;
                }
                self.oracle
                    .resolve_name(self.file, id.name.as_str())
                    .ok()
                    .flatten()
                    .is_some_and(|d| {
                        matches!(d.kind, SymbolKind::DurableFn | SymbolKind::DurableWorkflow)
                    })
            }
            Expression::StaticMemberExpression(m) => {
                if let Expression::Identifier(ns) = m.object.get_inner_expression() {
                    self.oracle
                        .resolve_namespace_member(
                            self.file,
                            ns.name.as_str(),
                            m.property.name.as_str(),
                        )
                        .ok()
                        .flatten()
                        .is_some_and(|d| {
                            matches!(d.kind, SymbolKind::DurableFn | SymbolKind::DurableWorkflow)
                        })
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn is_widened_function_type(ty: &TSType<'_>) -> bool {
        match ty {
            TSType::TSAnyKeyword(_) | TSType::TSUnknownKeyword(_) => true,
            TSType::TSParenthesizedType(p) => Self::is_widened_function_type(&p.type_annotation),
            TSType::TSUnionType(u) => u.types.iter().any(Self::is_widened_function_type),
            TSType::TSFunctionType(ft) => {
                // Widening to `(...args) => Promise<T>` or `(...args) => any` (NOT `DurablePromise<T>`)
                !matches!(
                    &ft.return_type.type_annotation,
                    TSType::TSTypeReference(tr)
                        if matches!(&tr.type_name, TSTypeName::IdentifierReference(id) if id.name == "DurablePromise")
                )
            }
            TSType::TSTypeReference(tr) => matches!(
                &tr.type_name,
                TSTypeName::IdentifierReference(id) if id.name == "Function"
            ),
            _ => false,
        }
    }

    fn is_verified_durable_generate_ident(&self, id: &IdentifierReference<'_>) -> bool {
        if id.name != "durableGenerate" {
            return false;
        }
        let Some(sym) = id
            .reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
        else {
            // Unbound ambient `durableGenerate` (only in legacy snippets without imports)
            return true;
        };
        self.durable_generate_syms.contains(&sym)
    }

    fn is_known_durable_callee(&self, callee: &Expression<'_>) -> bool {
        let inner = callee.get_inner_expression();
        match inner {
            Expression::Identifier(id) => {
                if id.name == "durableGenerate" {
                    return self.is_verified_durable_generate_ident(id);
                }
                self.oracle
                    .resolve_name(self.file, id.name.as_str())
                    .ok()
                    .flatten()
                    .is_some_and(|d| matches!(d.kind, SymbolKind::DurableFn))
            }
            Expression::StaticMemberExpression(m) => {
                if let Expression::Identifier(ns) = m.object.get_inner_expression() {
                    self.oracle
                        .resolve_namespace_member(
                            self.file,
                            ns.name.as_str(),
                            m.property.name.as_str(),
                        )
                        .ok()
                        .flatten()
                        .is_some_and(|d| matches!(d.kind, SymbolKind::DurableFn))
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn expr_is_ctx(&self, expr: &Expression<'_>) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => self.ctx.is_ctx(id),
            Expression::SequenceExpression(seq) => seq
                .expressions
                .last()
                .is_some_and(|last| self.expr_is_ctx(last)),
            Expression::ConditionalExpression(cond) => {
                self.expr_is_ctx(&cond.consequent) || self.expr_is_ctx(&cond.alternate)
            }
            Expression::LogicalExpression(log) => {
                self.expr_is_ctx(&log.left) || self.expr_is_ctx(&log.right)
            }
            _ => false,
        }
    }

    fn expr_is_ctx_member_extract(&self, expr: &Expression<'_>) -> bool {
        match expr.get_inner_expression() {
            Expression::StaticMemberExpression(m) => self.ctx.is_ctx_expr(&m.object),
            Expression::ComputedMemberExpression(m) => self.ctx.is_ctx_expr(&m.object),
            Expression::ChainExpression(ch) => match &ch.expression {
                oxc_ast::ast::ChainElement::StaticMemberExpression(m) => {
                    self.ctx.is_ctx_expr(&m.object)
                }
                oxc_ast::ast::ChainElement::ComputedMemberExpression(m) => {
                    self.ctx.is_ctx_expr(&m.object)
                }
                _ => false,
            },
            _ => false,
        }
    }

    fn check_ctx_escape(&mut self, expr: &Expression<'_>, why: &str) {
        if self.durable_depth > 0
            && (self.expr_is_ctx(expr) || self.expr_is_ctx_member_extract(expr))
        {
            let sp = expr.span();
            if self.seen_e203_spans.insert((sp.start, sp.end)) {
                self.push_err(
                    "PREMIER_E203",
                    sp,
                    format!("`DurableContext` (`{}`) cannot escape ({why})", self.ctx),
                    Some("Pass `ctx` only directly to a statically known `premier.durable.fn`"),
                );
            }
        }
    }

    fn check_step_return_types_e301(&mut self, call: &CallExpression<'_>) {
        // Check return expressions of `ctx.step` callback bodies using `ProjectTypeOracle`!
        let mut bodies: Vec<&FunctionBody<'_>> = Vec::new();
        let mut exprs: Vec<&Expression<'_>> = Vec::new();
        for arg in &call.arguments {
            match arg {
                Argument::ArrowFunctionExpression(a) => match &a.body {
                    ArrowFunctionBody::FunctionBody(b) => bodies.push(b),
                    other => {
                        if let Some(e) = other.as_expression() {
                            exprs.push(e);
                        }
                    }
                },
                Argument::FunctionExpression(f) => {
                    if let Some(b) = &f.body {
                        bodies.push(b);
                    }
                }
                Argument::ObjectExpression(obj) => {
                    for p in &obj.properties {
                        match p {
                            ObjectPropertyKind::ObjectProperty(op)
                                if op.key.is_specific_static_name("run") =>
                            {
                                match op.value.get_inner_expression() {
                                    Expression::ArrowFunctionExpression(a) => match &a.body {
                                        ArrowFunctionBody::FunctionBody(b) => bodies.push(b),
                                        other => {
                                            if let Some(e) = other.as_expression() {
                                                exprs.push(e);
                                            }
                                        }
                                    },
                                    Expression::FunctionExpression(f) => {
                                        if let Some(b) = &f.body {
                                            bodies.push(b);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            ObjectPropertyKind::MethodProperty(m)
                                if m.key.is_specific_static_name("run") =>
                            {
                                if let Some(b) = &m.value.body {
                                    bodies.push(b);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }

        let mut ret_spans: Vec<(Span, String)> = Vec::new();
        for e in exprs {
            if let Ok(Err(reason)) = self.oracle.check_step_return_storable(
                self.file,
                e.span(),
                self.opts.strict_unknown,
            ) {
                ret_spans.push((e.span(), reason));
            }
        }

        struct RetCollector<'o> {
            file: &'o Path,
            oracle: &'o ProjectTypeOracle,
            strict_unknown: bool,
            out: &'o mut Vec<(Span, String)>,
        }
        impl<'v> Visit<'v> for RetCollector<'_> {
            fn visit_return_statement(&mut self, r: &ReturnStatement<'v>) {
                if let Some(arg) = &r.argument
                    && let Ok(Err(reason)) = self.oracle.check_step_return_storable(
                        self.file,
                        arg.span(),
                        self.strict_unknown,
                    )
                {
                    self.out.push((arg.span(), reason));
                }
            }
            fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'v>) {}
            fn visit_function(&mut self, _: &Function<'v>, _: ScopeFlags) {}
        }
        for b in bodies {
            let mut rc = RetCollector {
                file: self.file,
                oracle: self.oracle,
                strict_unknown: self.opts.strict_unknown,
                out: &mut ret_spans,
            };
            rc.visit_function_body(b);
        }
        for (sp, reason) in ret_spans {
            self.push_err(
                "PREMIER_E301",
                sp,
                format!("ctx.step cannot return non-Storable value: {reason}"),
                Some("Extract and return only Storable data from `ctx.step`"),
            );
        }
    }

    fn check_cell_or_rpc_class(
        &mut self,
        params: &FormalParameters<'_>,
        return_type: Option<&oxc_ast::ast::TSTypeAnnotation<'_>>,
        body: Option<&FunctionBody<'_>>,
        method_span: Span,
    ) {
        // E306: Check parameter and return types against `check_wire_safe_ir` (rejects `InternalDurableRef`, `Secret`, `Redacted`, `DurableDisposable`)
        let mut stub_param_syms: FxHashMap<SymbolId, String> = FxHashMap::default();
        for p in &params.items {
            if let Some(ann) = &p.type_annotation
                && let Ok(Err(reason)) = self.oracle.check_span_wire(
                    self.file,
                    p.pattern.span(),
                    self.opts.strict_unknown,
                )
            {
                self.push_err(
                        "PREMIER_E306",
                        ann.span,
                        format!("Exposed RPC parameter violates wire boundary safety: {reason}"),
                        Some("Use `SealedRef<T>` instead of `InternalDurableRef<T>` and never expose `Secret<T>`/`Redacted<T>`"),
                    );
            }
            if let BindingPattern::BindingIdentifier(id) = &p.pattern
                && let Some(sym) = id.symbol_id.get()
                && let Ok(tid) = self.oracle.type_of_span(self.file, id.span)
            {
                let ir = self.oracle.get_type(tid);
                if matches!(
                    ir,
                    PremierTypeIR::WireOpaque(WireOpaqueKind::RpcStub | WireOpaqueKind::Function)
                ) {
                    stub_param_syms.insert(sym, id.name.as_str().to_owned());
                }
            }
        }
        if let Some(rt) = return_type {
            // Evaluate the return type annotation through ProjectTypeOracle (real IR, resolves aliases
            // like `type S = Secret<string>` and avoids substring false positives like `NotSecret<T>`!)
            let rt_text = rt.type_annotation.span().source_text(self.source);
            if let Ok(Err(reason)) =
                self.oracle
                    .check_type_text_wire(self.file, rt_text, self.opts.strict_unknown)
            {
                self.push_err(
                    "PREMIER_E306",
                    rt.span,
                    format!("Exposed RPC return type violates wire boundary safety: {reason}"),
                    Some("Mint a `SealedRef<T>` or return plain `Storable` data instead"),
                );
            }
        }
        let _ = method_span;

        // E305: Check if any incoming `RpcStub`/callback parameter escapes without `.dup()`
        if !stub_param_syms.is_empty()
            && let Some(b) = body
        {
            struct StubEscapeFinder<'s> {
                scoping: &'s Scoping,
                stubs: FxHashMap<SymbolId, String>,
                escapes: Vec<(Span, String)>,
            }
            impl StubEscapeFinder<'_> {
                fn expr_contains_undupped_stub(
                    &self,
                    expr: &Expression<'_>,
                ) -> Option<(Span, String)> {
                    match expr.get_inner_expression() {
                        Expression::Identifier(id) => {
                            let ref_id = id.reference_id.get()?;
                            let sym = self.scoping.get_reference(ref_id).symbol_id()?;
                            let name = self.stubs.get(&sym)?;
                            Some((id.span, name.clone()))
                        }
                        Expression::ObjectExpression(obj) => {
                            for p in &obj.properties {
                                if let ObjectPropertyKind::ObjectProperty(op) = p
                                    && let Some(hit) = self.expr_contains_undupped_stub(&op.value)
                                {
                                    return Some(hit);
                                }
                            }
                            None
                        }
                        Expression::ArrayExpression(arr) => {
                            for el in &arr.elements {
                                if let Some(e) = el.as_expression()
                                    && let Some(hit) = self.expr_contains_undupped_stub(e)
                                {
                                    return Some(hit);
                                }
                            }
                            None
                        }
                        _ => None,
                    }
                }
                fn find_stub_refs_in_closure(&mut self, expr: &Expression<'_>) {
                    struct RefFinder<'a> {
                        scoping: &'a Scoping,
                        stubs: &'a FxHashMap<SymbolId, String>,
                        hits: Vec<(Span, String)>,
                    }
                    impl<'v> Visit<'v> for RefFinder<'_> {
                        fn visit_call_expression(&mut self, c: &CallExpression<'v>) {
                            // Calling `stub.dup()` is safe!
                            if let Expression::StaticMemberExpression(m) =
                                c.callee.get_inner_expression()
                                && m.property.name == "dup"
                            {
                                return;
                            }
                            walk::walk_call_expression(self, c);
                        }
                        fn visit_identifier_reference(&mut self, id: &IdentifierReference<'v>) {
                            if let Some(ref_id) = id.reference_id.get()
                                && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                                && let Some(name) = self.stubs.get(&sym)
                            {
                                self.hits.push((id.span, name.clone()));
                            }
                        }
                    }
                    let mut rf = RefFinder {
                        scoping: self.scoping,
                        stubs: &self.stubs,
                        hits: Vec::new(),
                    };
                    rf.visit_expression(expr);
                    self.escapes.extend(rf.hits);
                }
            }
            impl<'v> Visit<'v> for StubEscapeFinder<'_> {
                fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'v>) {
                    // Track local alias `const c2 = stub;` (without `.dup()`)
                    if let Some(init) = &d.init
                        && let Expression::Identifier(id) = init.get_inner_expression()
                        && let Some(ref_id) = id.reference_id.get()
                        && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                        && let Some(orig_name) = self.stubs.get(&sym).cloned()
                        && let BindingPattern::BindingIdentifier(lhs) = &d.id
                        && let Some(lhs_sym) = lhs.symbol_id.get()
                    {
                        self.stubs.insert(lhs_sym, orig_name);
                    }
                    walk::walk_variable_declarator(self, d);
                }
                fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'v>) {
                    // `this.saved = stub` or `this.saved = { stub }` without `.dup()`
                    if let Some((sp, name)) = self.expr_contains_undupped_stub(&a.right) {
                        self.escapes.push((sp, name));
                    }
                    walk::walk_assignment_expression(self, a);
                }
                fn visit_call_expression(&mut self, c: &CallExpression<'v>) {
                    // `this.listeners.push(stub)`, `setTimeout(() => stub(), ...)`, `Promise.resolve().then(() => stub())`
                    let is_timer_call = match c.callee.get_inner_expression() {
                        Expression::Identifier(id) => {
                            matches!(
                                id.name.as_str(),
                                "setTimeout" | "setInterval" | "queueMicrotask"
                            )
                        }
                        Expression::StaticMemberExpression(m) => {
                            matches!(m.property.name.as_str(), "then" | "catch" | "finally")
                        }
                        _ => false,
                    };
                    let is_collection_call = matches!(
                        c.callee.get_inner_expression(),
                        Expression::StaticMemberExpression(m) if matches!(m.property.name.as_str(), "push" | "set" | "add")
                    );
                    if is_timer_call {
                        for arg in &c.arguments {
                            if let Some(e) = arg.as_expression() {
                                if let Some(hit) = self.expr_contains_undupped_stub(e) {
                                    self.escapes.push(hit);
                                } else if matches!(
                                    e.get_inner_expression(),
                                    Expression::ArrowFunctionExpression(_)
                                        | Expression::FunctionExpression(_)
                                ) {
                                    self.find_stub_refs_in_closure(e);
                                }
                            }
                        }
                    } else if is_collection_call {
                        for arg in &c.arguments {
                            if let Some(e) = arg.as_expression()
                                && let Some(hit) = self.expr_contains_undupped_stub(e)
                            {
                                self.escapes.push(hit);
                            }
                        }
                    }
                    walk::walk_call_expression(self, c);
                }
                fn visit_return_statement(&mut self, r: &ReturnStatement<'v>) {
                    if let Some(arg) = &r.argument
                        && let Some(hit) = self.expr_contains_undupped_stub(arg)
                    {
                        self.escapes.push(hit);
                    }
                }
            }
            let mut finder = StubEscapeFinder {
                scoping: self.scoping,
                stubs: stub_param_syms,
                escapes: Vec::new(),
            };
            finder.visit_function_body(b);
            for (sp, name) in finder.escapes {
                self.push_err(
                    "PREMIER_E305",
                    sp,
                    format!("Incoming `RpcStub`/callback `{name}` escapes RPC method without calling `.dup()`"),
                    Some(&format!("Call `{name}.dup()` before storing or returning the stub")),
                );
            }
        }
    }

    fn check_premier_cell_call(&mut self, call: &CallExpression<'_>) {
        // Check `premier.cell(config, { rpc: { ... }, ... })` for E305 + E306!
        let mut cell_has_default_auth = false;
        if let Some(Argument::ObjectExpression(cfg)) = call.arguments.first() {
            for p in &cfg.properties {
                if let ObjectPropertyKind::ObjectProperty(op) = p
                    && op.key.is_specific_static_name("auth")
                {
                    cell_has_default_auth = true;
                }
            }
        }
        let Some(Argument::ObjectExpression(def)) = call.arguments.get(1) else {
            return;
        };
        for prop in &def.properties {
            let ObjectPropertyKind::ObjectProperty(op) = prop else {
                continue;
            };
            if !(op.key.is_specific_static_name("rpc")
                || op.key.is_specific_static_name("methods")
                || op.key.is_specific_static_name("public"))
            {
                continue;
            }
            let Expression::ObjectExpression(rpc_obj) = op.value.get_inner_expression() else {
                continue;
            };
            for mprop in &rpc_obj.properties {
                match mprop {
                    ObjectPropertyKind::ObjectProperty(mp) => {
                        let mname = prop_key_str(&mp.key);
                        match mp.value.get_inner_expression() {
                            Expression::ObjectExpression(desc) => {
                                let has_auth = cell_has_default_auth
                                    || desc.properties.iter().any(|dp| match dp {
                                        ObjectPropertyKind::ObjectProperty(dop) => {
                                            dop.key.is_specific_static_name("auth")
                                        }
                                        ObjectPropertyKind::MethodProperty(dm) => {
                                            dm.key.is_specific_static_name("auth")
                                        }
                                        _ => false,
                                    });
                                if !has_auth {
                                    self.push_err(
                                        "PREMIER_E306",
                                        mp.span,
                                        format!("Exposed RPC method `{mname}` is missing an explicit `auth` policy"),
                                        Some("Add an explicit `auth` policy (e.g., `auth: \"authenticated\"`, `auth: \"internal\"`, or `auth: \"public\"`)"),
                                    );
                                }
                                for dp in &desc.properties {
                                    if let ObjectPropertyKind::ObjectProperty(dop) = dp
                                        && dop.key.is_specific_static_name("handler")
                                    {
                                        match dop.value.get_inner_expression() {
                                            Expression::ArrowFunctionExpression(a) => {
                                                let body = match &a.body {
                                                    ArrowFunctionBody::FunctionBody(b) => {
                                                        Some(b.as_ref())
                                                    }
                                                    _ => None,
                                                };
                                                self.check_cell_or_rpc_class(
                                                    &a.params,
                                                    a.return_type.as_deref(),
                                                    body,
                                                    a.span,
                                                );
                                            }
                                            Expression::FunctionExpression(f) => {
                                                self.check_cell_or_rpc_class(
                                                    &f.params,
                                                    f.return_type.as_deref(),
                                                    f.body.as_deref(),
                                                    f.span,
                                                );
                                            }
                                            _ => {}
                                        }
                                    } else if let ObjectPropertyKind::MethodProperty(dm) = dp
                                        && dm.key.is_specific_static_name("handler")
                                    {
                                        self.check_cell_or_rpc_class(
                                            &dm.value.params,
                                            dm.value.return_type.as_deref(),
                                            dm.value.body.as_deref(),
                                            dm.span,
                                        );
                                    }
                                }
                            }
                            Expression::ArrowFunctionExpression(a) => {
                                if !cell_has_default_auth {
                                    self.push_err(
                                        "PREMIER_E306",
                                        mp.span,
                                        format!("Exposed RPC method `{mname}` is missing an explicit `auth` policy"),
                                        Some("Specify `auth` on the cell config or wrap the RPC with `{ auth: ..., handler: ... }`"),
                                    );
                                }
                                let body = match &a.body {
                                    ArrowFunctionBody::FunctionBody(b) => Some(b.as_ref()),
                                    _ => None,
                                };
                                self.check_cell_or_rpc_class(
                                    &a.params,
                                    a.return_type.as_deref(),
                                    body,
                                    a.span,
                                );
                            }
                            Expression::FunctionExpression(f) => {
                                if !cell_has_default_auth {
                                    self.push_err(
                                        "PREMIER_E306",
                                        mp.span,
                                        format!("Exposed RPC method `{mname}` is missing an explicit `auth` policy"),
                                        Some("Specify `auth` on the cell config or wrap the RPC with `{ auth: ..., handler: ... }`"),
                                    );
                                }
                                self.check_cell_or_rpc_class(
                                    &f.params,
                                    f.return_type.as_deref(),
                                    f.body.as_deref(),
                                    f.span,
                                );
                            }
                            _ => {}
                        }
                    }
                    ObjectPropertyKind::MethodProperty(mm) => {
                        let mname = prop_key_str(&mm.key);
                        if !cell_has_default_auth {
                            self.push_err(
                                "PREMIER_E306",
                                mm.span,
                                format!("Exposed RPC method `{mname}` is missing an explicit `auth` policy"),
                                Some("Specify `auth` on the cell config or wrap the RPC with `{ auth: ..., handler: ... }`"),
                            );
                        }
                        self.check_cell_or_rpc_class(
                            &mm.value.params,
                            mm.value.return_type.as_deref(),
                            mm.value.body.as_deref(),
                            mm.span,
                        );
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Collect bindings declared directly in a durable handler body (not inside nested closures).
fn collect_durable_outer_syms(body: &FunctionBody<'_>) -> FxHashSet<SymbolId> {
    struct Collector {
        syms: FxHashSet<SymbolId>,
    }
    impl Collector {
        fn collect_pat(&mut self, pat: &BindingPattern<'_>) {
            match pat {
                BindingPattern::BindingIdentifier(id) => {
                    self.syms.extend(id.symbol_id.get());
                }
                BindingPattern::AssignmentPattern(ap) => self.collect_pat(&ap.left),
                BindingPattern::ObjectPattern(o) => {
                    for p in &o.properties {
                        self.collect_pat(&p.value);
                    }
                }
                BindingPattern::ArrayPattern(a) => {
                    for el in &a.elements {
                        if let Some(p) = el.as_binding_pattern() {
                            self.collect_pat(p);
                        }
                    }
                }
            }
        }
    }
    impl<'v> Visit<'v> for Collector {
        fn visit_variable_declaration(&mut self, vd: &VariableDeclaration<'v>) {
            for d in &vd.declarations {
                self.collect_pat(&d.id);
            }
            walk::walk_variable_declaration(self, vd);
        }
        // Do NOT descend into nested closures — those bindings are local to the branch!
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'v>) {}
        fn visit_function(&mut self, _: &Function<'v>, _: ScopeFlags) {}
    }
    let mut c = Collector {
        syms: FxHashSet::default(),
    };
    c.visit_function_body(body);
    c.syms
}

/// Find mutations to any `outer_syms` binding inside concurrent combinator branch closures (E220).
/// Unlike naive reads of pre-combinator reassigned `let`s, this ONLY flags actual concurrent
/// writes/mutations inside branch closures (`() => { count++; }` / `() => { arr.push(1); }`),
/// avoiding false positives on `let ids = ...; ids = ids.slice(1); await ctx.all(ids.map(...))`!
fn find_concurrent_branch_mutations(
    scoping: &Scoping,
    outer_syms: &FxHashSet<SymbolId>,
    call: &CallExpression<'_>,
    op: &str,
) -> Vec<(Span, String)> {
    struct BranchMutFinder<'s> {
        scoping: &'s Scoping,
        outer_syms: &'s FxHashSet<SymbolId>,
        hits: Vec<(Span, String)>,
    }
    impl BranchMutFinder<'_> {
        fn check_ident(&mut self, id: &IdentifierReference<'_>) {
            if let Some(ref_id) = id.reference_id.get()
                && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                && self.outer_syms.contains(&sym)
            {
                self.hits.push((id.span, id.name.as_str().to_owned()));
            }
        }
    }
    impl<'v> Visit<'v> for BranchMutFinder<'_> {
        fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'v>) {
            match &a.left {
                AssignmentTarget::AssignmentTargetIdentifier(id) => self.check_ident(id),
                AssignmentTarget::StaticMemberExpression(m) => {
                    if let Expression::Identifier(id) = m.object.get_inner_expression() {
                        self.check_ident(id);
                    }
                }
                AssignmentTarget::ComputedMemberExpression(m) => {
                    if let Expression::Identifier(id) = m.object.get_inner_expression() {
                        self.check_ident(id);
                    }
                }
                _ => {}
            }
            walk::walk_assignment_expression(self, a);
        }
        fn visit_update_expression(&mut self, u: &UpdateExpression<'v>) {
            if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = &u.argument {
                self.check_ident(id);
            }
            walk::walk_update_expression(self, u);
        }
        fn visit_call_expression(&mut self, c: &CallExpression<'v>) {
            if let Expression::StaticMemberExpression(m) = c.callee.get_inner_expression()
                && MUTATOR_METHODS.contains(&m.property.name.as_str())
                && let Expression::Identifier(id) = m.object.get_inner_expression()
            {
                self.check_ident(id);
            }
            walk::walk_call_expression(self, c);
        }
    }

    let mut finder = BranchMutFinder {
        scoping,
        outer_syms,
        hits: Vec::new(),
    };

    if op == "map" {
        // `ctx.map(items, async (item) => { ... })` — only the mapper callback (arg 1) is concurrent!
        if let Some(arg1) = call.arguments.get(1)
            && let Some(e) = arg1.as_expression()
        {
            match e.get_inner_expression() {
                Expression::ArrowFunctionExpression(a) => finder.visit_arrow_function_expression(a),
                Expression::FunctionExpression(f) => finder.visit_function(f, ScopeFlags::Function),
                _ => {}
            }
        }
    } else if let Some(arg0) = call.arguments.first()
        && let Some(e) = arg0.as_expression()
    {
        match e.get_inner_expression() {
            // `ctx.all([async () => ..., async () => ...])`
            Expression::ArrayExpression(arr) => {
                for el in &arr.elements {
                    if let Some(ex) = el.as_expression() {
                        match ex.get_inner_expression() {
                            Expression::ArrowFunctionExpression(a) => {
                                finder.visit_arrow_function_expression(a)
                            }
                            Expression::FunctionExpression(f) => {
                                finder.visit_function(f, ScopeFlags::Function)
                            }
                            _ => {}
                        }
                    }
                }
            }
            // `ctx.all(ids.map((id) => async () => { ... }))` — inspect the mapper's closure body only
            Expression::CallExpression(inner_call) => {
                for a in &inner_call.arguments {
                    if let Some(ex) = a.as_expression() {
                        match ex.get_inner_expression() {
                            Expression::ArrowFunctionExpression(af) => {
                                finder.visit_arrow_function_expression(af)
                            }
                            Expression::FunctionExpression(f) => {
                                finder.visit_function(f, ScopeFlags::Function)
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    finder.hits
}

fn stmt_has_durable_await(
    stmt: &Statement<'_>,
    ctx: OpCtx<'_>,
    file: &Path,
    oracle: &ProjectTypeOracle,
) -> bool {
    struct AwaitFinder<'a> {
        ctx: OpCtx<'a>,
        file: &'a Path,
        oracle: &'a ProjectTypeOracle,
        found: bool,
    }
    impl<'v> Visit<'v> for AwaitFinder<'_> {
        fn visit_await_expression(&mut self, aw: &AwaitExpression<'v>) {
            if durable_op_name(&aw.argument, self.ctx).is_some()
                || self
                    .oracle
                    .is_span_durable_promise(self.file, aw.argument.span())
                    .unwrap_or(false)
            {
                self.found = true;
                return;
            }
            walk::walk_await_expression(self, aw);
        }
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'v>) {}
        fn visit_function(&mut self, _: &Function<'v>, _: ScopeFlags) {}
    }
    let mut f = AwaitFinder {
        ctx,
        file,
        oracle,
        found: false,
    };
    f.visit_statement(stmt);
    f.found
}

fn prop_key_str(key: &PropertyKey<'_>) -> String {
    match key {
        PropertyKey::StaticIdentifier(id) => id.name.as_str().to_owned(),
        PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => {
            s.value.as_str().unwrap_or("method").to_owned()
        }
        _ => "method".to_owned(),
    }
}

impl<'a> Visit<'a> for ModuleEffectVisitor<'a> {
    fn visit_class(&mut self, cls: &oxc_ast::ast::Class<'a>) {
        let is_rpc_target = cls.heritage.as_ref().is_some_and(|h| {
            expr_inherits_rpc_target(
                &h.expression,
                &self.rpc_target_names,
                &self.rpc_ns_names,
                self.file,
                self.oracle,
            )
        });
        if is_rpc_target {
            for el in &cls.body.body {
                match el {
                    ClassElement::MethodDefinition(m) => {
                        if m.kind == oxc_ast::ast::MethodDefinitionKind::Constructor {
                            // ADR-0006 §2.2: TS parameter properties (`constructor(private x: string)`)
                            // emit plain enumerable `this.x = x` properties accessible on the wire!
                            for p in &m.value.params.items {
                                if matches!(
                                    p.accessibility,
                                    Some(
                                        oxc_ast::ast::TSAccessibility::Private
                                            | oxc_ast::ast::TSAccessibility::Protected
                                    )
                                ) {
                                    let pname = match &p.pattern {
                                        BindingPattern::BindingIdentifier(id) => id.name.as_str(),
                                        _ => "param",
                                    };
                                    self.push_err(
                                        "PREMIER_E304",
                                        p.span,
                                        format!(
                                            "TypeScript `private`/`protected` constructor parameter property `{pname}` on `RpcTarget` is erased at runtime and remains accessible on the wire"
                                        ),
                                        Some(&format!("Assign to an ECMAScript private field `#{pname}` inside the constructor")),
                                    );
                                }
                            }
                        } else if !matches!(m.key, PropertyKey::PrivateIdentifier(_)) {
                            // ADR-0006 §2.2: TS `private`/`protected` methods, getters, and setters compile
                            // to remotely callable prototype members on `RpcTarget`! Must use `#private`.
                            if matches!(
                                m.accessibility,
                                Some(
                                    oxc_ast::ast::TSAccessibility::Private
                                        | oxc_ast::ast::TSAccessibility::Protected
                                )
                            ) {
                                let mname = prop_key_str(&m.key);
                                self.push_err(
                                    "PREMIER_E304",
                                    m.span,
                                    format!(
                                        "TypeScript `private`/`protected` method `{mname}` on `RpcTarget` compiles to a remotely callable prototype member"
                                    ),
                                    Some(&format!("Rename to ECMAScript private member `#{mname}`")),
                                );
                            }
                            if m.kind == oxc_ast::ast::MethodDefinitionKind::Method {
                                self.check_cell_or_rpc_class(
                                    &m.value.params,
                                    m.value.return_type.as_deref(),
                                    m.value.body.as_deref(),
                                    m.span,
                                );
                            }
                        }
                    }
                    ClassElement::PropertyDefinition(p)
                        if !matches!(p.key, PropertyKey::PrivateIdentifier(_))
                            && matches!(
                                p.accessibility,
                                Some(
                                    oxc_ast::ast::TSAccessibility::Private
                                        | oxc_ast::ast::TSAccessibility::Protected
                                )
                            ) =>
                    {
                        let pname = prop_key_str(&p.key);
                        self.push_err(
                            "PREMIER_E304",
                            p.span,
                            format!(
                                "TypeScript `private`/`protected` field `{pname}` on `RpcTarget` is erased at runtime and remains accessible on the wire"
                            ),
                            Some(&format!("Rename to ECMAScript private field `#{pname}`")),
                        );
                    }
                    ClassElement::AccessorProperty(a)
                        if !matches!(a.key, PropertyKey::PrivateIdentifier(_))
                            && matches!(
                                a.accessibility,
                                Some(
                                    oxc_ast::ast::TSAccessibility::Private
                                        | oxc_ast::ast::TSAccessibility::Protected
                                )
                            ) =>
                    {
                        let aname = prop_key_str(&a.key);
                        self.push_err(
                            "PREMIER_E304",
                            a.span,
                            format!(
                                "TypeScript `private`/`protected` accessor `{aname}` on `RpcTarget` is erased at runtime and remains accessible on the wire"
                            ),
                            Some(&format!("Rename to ECMAScript private accessor `accessor #{aname}`")),
                        );
                    }
                    _ => {}
                }
            }
        }
        walk::walk_class(self, cls);
    }

    fn visit_ts_as_expression(&mut self, expr: &TSAsExpression<'a>) {
        // E201: Widening a durable function/closure via `as Function` / `as any` / `as unknown` / `as (...) => Promise<T>`
        if self.is_durable_value_expr(&expr.expression)
            && Self::is_widened_function_type(&expr.type_annotation)
        {
            self.push_err(
                "PREMIER_E201",
                expr.span,
                "Cannot widen a durable function to `Function`, `Promise`-returning callback, `any`, or `unknown`",
                Some("Keep the durable function strongly typed or pass it only to `@premierdev/core` combinators"),
            );
        }
        walk::walk_ts_as_expression(self, expr);
    }

    fn visit_ts_satisfies_expression(&mut self, expr: &TSSatisfiesExpression<'a>) {
        if self.is_durable_value_expr(&expr.expression)
            && Self::is_widened_function_type(&expr.type_annotation)
        {
            self.push_err(
                "PREMIER_E201",
                expr.span,
                "Cannot widen a durable function to `Function`, `Promise`-returning callback, `any`, or `unknown`",
                Some("Keep the durable function strongly typed or pass it only to `@premierdev/core` combinators"),
            );
        }
        walk::walk_ts_satisfies_expression(self, expr);
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        // Track variables declared with a widened type (`let f: any; f = Wf`)
        if let Some(ann) = &decl.type_annotation
            && Self::is_widened_function_type(&ann.type_annotation)
            && let BindingPattern::BindingIdentifier(id) = &decl.id
            && let Some(sym) = id.symbol_id.get()
        {
            self.widened_var_syms.insert(sym);
        }
        if let Some(init) = &decl.init {
            // E201: `const f: Function = MyDurableFn` / `const f: any = MyDurableFn`
            if let Some(ann) = &decl.type_annotation
                && self.is_durable_value_expr(init)
                && Self::is_widened_function_type(&ann.type_annotation)
            {
                self.push_err(
                    "PREMIER_E201",
                    decl.span,
                    "Cannot widen a durable function binding to `Function`, `Promise`-returning callback, `any`, or `unknown`",
                    Some("Remove the widening type annotation and keep the durable function typed"),
                );
            }
            // E203: `const c = ctx;` or `const s = ctx.step;`
            self.check_ctx_escape(init, "assigned to another binding");
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        // E201: `let f: any; f = MyDurableFn`
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
            && let Some(ref_id) = id.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
            && self.widened_var_syms.contains(&sym)
            && self.is_durable_value_expr(&assign.right)
        {
            self.push_err(
                "PREMIER_E201",
                assign.span,
                "Cannot assign a durable function to a widened `Function`, `any`, or `unknown` binding",
                Some("Keep the durable function strongly typed instead of assigning to a widened variable"),
            );
        }
        self.check_ctx_escape(&assign.right, "assigned to a variable or property");
        walk::walk_assignment_expression(self, assign);
    }

    fn visit_return_statement(&mut self, ret: &ReturnStatement<'a>) {
        if let Some(arg) = &ret.argument {
            self.check_ctx_escape(arg, "returned from durable scope");
        }
        walk::walk_return_statement(self, ret);
    }

    fn visit_throw_statement(&mut self, stmt: &oxc_ast::ast::ThrowStatement<'a>) {
        self.check_ctx_escape(&stmt.argument, "thrown out of durable scope");
        walk::walk_throw_statement(self, stmt);
    }

    fn visit_assignment_pattern(&mut self, pat: &oxc_ast::ast::AssignmentPattern<'a>) {
        self.check_ctx_escape(&pat.right, "used as a destructuring/parameter default");
        walk::walk_assignment_pattern(self, pat);
    }

    fn visit_assignment_target_with_default(
        &mut self,
        pat: &oxc_ast::ast::AssignmentTargetWithDefault<'a>,
    ) {
        self.check_ctx_escape(&pat.init, "used as an assignment destructuring default");
        walk::walk_assignment_target_with_default(self, pat);
    }

    fn visit_object_property(&mut self, prop: &oxc_ast::ast::ObjectProperty<'a>) {
        self.check_ctx_escape(&prop.value, "stored in an object literal");
        walk::walk_object_property(self, prop);
    }

    fn visit_object_expression(&mut self, obj: &oxc_ast::ast::ObjectExpression<'a>) {
        for prop in &obj.properties {
            if let ObjectPropertyKind::SpreadProperty(sp) = prop {
                self.check_ctx_escape(&sp.argument, "spread into an object literal");
            }
        }
        walk::walk_object_expression(self, obj);
    }

    fn visit_array_expression(&mut self, arr: &oxc_ast::ast::ArrayExpression<'a>) {
        for el in &arr.elements {
            if let Some(e) = el.as_expression() {
                self.check_ctx_escape(e, "stored in an array literal");
            }
        }
        walk::walk_array_expression(self, arr);
    }

    fn visit_new_expression(&mut self, ne: &oxc_ast::ast::NewExpression<'a>) {
        for arg in &ne.arguments {
            if let Some(e) = arg.as_expression() {
                self.check_ctx_escape(e, "passed to a constructor");
            }
        }
        walk::walk_new_expression(self, ne);
    }

    fn visit_tagged_template_expression(
        &mut self,
        tt: &oxc_ast::ast::TaggedTemplateExpression<'a>,
    ) {
        for expr in &tt.quasi.expressions {
            self.check_ctx_escape(expr, "passed to a tagged template");
        }
        walk::walk_tagged_template_expression(self, tt);
    }

    fn visit_for_of_statement(&mut self, stmt: &ForOfStatement<'a>) {
        // E210: Suspending `for..of` over a non-Array iterable (type-directed via `ProjectTypeOracle`!)
        if self.durable_depth > 0
            && self.step_depth == 0
            && !stmt.r#await
            && stmt_has_durable_await(&stmt.body, self.ctx, self.file, self.oracle)
            && let Ok(Some(reason)) = self.oracle.check_span_non_array_iterable(
                self.file,
                stmt.right.span(),
                self.opts.strict_unknown,
            )
        {
            self.push_err(
                "PREMIER_E210",
                stmt.right.span(),
                format!("Suspending `for..of` requires a `readonly unknown[]` Array, got {reason}"),
                Some("Materialize first: `for (const x of Array.from(iter))`"),
            );
        }
        walk::walk_for_of_statement(self, stmt);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // Check `premier.cell(...)` for E305 + E306
        if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
            && let Expression::Identifier(id) = m.object.get_inner_expression()
            && id.name == "premier"
            && m.property.name == "cell"
        {
            self.check_premier_cell_call(call);
        }

        // Entering `premier.durable(...)` or `premier.durable.fn(...)`
        if is_premier_durable_call(call, Some(self.scoping)) {
            let saved_ctx = match durable_ctx(call, Some(self.scoping)) {
                Ok(c) => std::mem::replace(&mut self.ctx, c),
                Err(_) => self.ctx,
            };
            let saved_outer = std::mem::take(&mut self.durable_outer_syms);
            self.durable_depth += 1;
            for arg in &call.arguments {
                let handler_body = match arg {
                    Argument::ArrowFunctionExpression(a) => match &a.body {
                        ArrowFunctionBody::FunctionBody(b) => Some(b.as_ref()),
                        _ => None,
                    },
                    Argument::FunctionExpression(f) => f.body.as_deref(),
                    _ => None,
                };
                if let Some(b) = handler_body {
                    self.durable_outer_syms = collect_durable_outer_syms(b);
                }
                self.visit_argument(arg);
            }
            self.durable_depth -= 1;
            self.durable_outer_syms = saved_outer;
            self.ctx = saved_ctx;
            return;
        }

        // E102: Calling a `premier.durable.fn` outside `Durable` scope (or inside `ctx.step`)!
        if (self.durable_depth == 0 || self.step_depth > 0)
            && self.is_known_durable_callee(&call.callee)
        {
            // Allow `durableGenerate` only inside durable scope (not outside)
            let is_dur_gen = matches!(
                call.callee.get_inner_expression(),
                Expression::Identifier(id) if id.name == "durableGenerate"
            );
            if !is_dur_gen || self.step_depth > 0 {
                self.push_err(
                    "PREMIER_E102",
                    call.span,
                    "Durable function (`premier.durable.fn`) cannot be called directly from Async/Sync or `ctx.step` scope",
                    Some("Call via `wf.start(...)` or lift the caller to `premier.durable.fn`"),
                );
            }
        }

        // Inside `premier.durable` orchestrator: handle `ctx.step` / `ctx.onRollback` / combinators / `ctx` escape
        if self.durable_depth > 0 && self.step_depth == 0 {
            let ctx_op = match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(m)
                    if self.ctx.is_ctx_expr(&m.object)
                        && premier_oxc::is_context_method(m.property.name.as_str()) =>
                {
                    Some(m.property.name.as_str())
                }
                _ => None,
            };
            // `durableGenerate(ctx, label, { provider: async () => ... })`: provider callback runs inside stepBarrierALS!
            if matches!(call.callee.get_inner_expression(), Expression::Identifier(id) if id.name == "durableGenerate")
                && self.is_known_durable_callee(&call.callee)
            {
                for arg in &call.arguments {
                    if let Argument::ObjectExpression(obj) = arg {
                        for prop in &obj.properties {
                            let is_provider = match prop {
                                ObjectPropertyKind::ObjectProperty(op) => {
                                    op.key.is_specific_static_name("provider")
                                }
                                ObjectPropertyKind::MethodProperty(m) => {
                                    m.key.is_specific_static_name("provider")
                                }
                                _ => false,
                            };
                            self.step_depth += usize::from(is_provider);
                            self.visit_object_property_kind(prop);
                            self.step_depth -= usize::from(is_provider);
                        }
                    } else {
                        self.visit_argument(arg);
                    }
                }
                return;
            }
            if matches!(ctx_op, Some("step" | "onRollback")) {
                if ctx_op == Some("step") {
                    self.check_step_return_types_e301(call);
                }
                for (part, is_body) in step_call_parts(call) {
                    self.step_depth += usize::from(is_body);
                    match part {
                        StepPart::Arg(a) => self.visit_argument(a),
                        StepPart::Prop(p) => self.visit_object_property_kind(p),
                    }
                    self.step_depth -= usize::from(is_body);
                }
                return;
            }
            if let Some(op) = ctx_op
                && COMBINATOR_OPS.contains(&op)
            {
                if op != "retry" {
                    for (sp, name) in find_concurrent_branch_mutations(
                        self.scoping,
                        &self.durable_outer_syms,
                        call,
                        op,
                    ) {
                        self.push_err(
                            "PREMIER_E220",
                            sp,
                            format!(
                                "Shared mutable binding `{name}` cannot be mutated inside concurrent durable branches"
                            ),
                            Some("Use `const` bindings or return updated values from branches instead of mutating shared outer state"),
                        );
                    }
                }
                let prev = self.in_combinator_callback;
                self.in_combinator_callback = true;
                for arg in &call.arguments {
                    self.visit_argument(arg);
                }
                self.in_combinator_callback = prev;
                return;
            }
            // E203: Passing `ctx` as an argument to any call OTHER than a statically known `premier.durable.fn` or `durableGenerate`,
            // or invoking a `ctx` method indirectly via `.call`/`.apply`/`.bind` or optional-chaining `(ctx?.query)(...)`!
            if ctx_op.is_none() {
                if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
                    && self.expr_is_ctx_member_extract(&m.object)
                {
                    self.check_ctx_escape(&m.object, "invoked indirectly via method extraction");
                } else if matches!(
                    call.callee.get_inner_expression(),
                    Expression::ChainExpression(_) | Expression::ComputedMemberExpression(_)
                ) {
                    self.check_ctx_escape(
                        &call.callee,
                        "invoked via optional chaining or computed key",
                    );
                }
                if !self.is_known_durable_callee(&call.callee) {
                    for arg in &call.arguments {
                        if let Some(e) = arg.as_expression() {
                            self.check_ctx_escape(e, "passed to an uncompiled function");
                        }
                    }
                }
            }
        }

        walk::walk_call_expression(self, call);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{analyze_typescript_source, analyze_typescript_source_with_options};
    use oxc_allocator::Allocator;
    use oxc_parser::Parser;
    use oxc_semantic::SemanticBuilder;
    use oxc_span::SourceType;

    fn diag_codes(source: &str) -> Vec<String> {
        analyze_typescript_source("effect_test.ts", source)
            .diagnostics
            .into_iter()
            .map(|d| d.code)
            .collect()
    }

    #[test]
    fn e101_rejects_raw_promise_await_but_allows_durable_promise() {
        let bad = r#"
            declare function rawFetch(): Promise<string>;
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                const body = await rawFetch();
                return body;
            });
        "#;
        assert!(
            diag_codes(bad).contains(&"PREMIER_E101".to_owned()),
            "expected PREMIER_E101 for raw Promise await, got {:?}",
            diag_codes(bad)
        );

        let good = r#"
            const helper = premier.durable.fn("helper", async (ctx) => {
                await ctx.sleep("s", "1s");
                return "ok";
            });
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                const body = await helper(ctx);
                return body;
            });
        "#;
        assert!(
            !diag_codes(good).contains(&"PREMIER_E101".to_owned()),
            "unexpected PREMIER_E101 for durable.fn await: {:?}",
            diag_codes(good)
        );
    }

    #[test]
    fn e102_rejects_calling_durable_fn_from_step_or_async_fn() {
        let src = r#"
            const sub = premier.durable.fn("sub", async (ctx, x: number) => {
                await ctx.sleep("t", "1s");
                return x + 1;
            });
            export async function plainAsync(ctx: any) {
                return await sub(ctx, 1);
            }
        "#;
        assert!(
            diag_codes(src).contains(&"PREMIER_E102".to_owned()),
            "expected PREMIER_E102, got {:?}",
            diag_codes(src)
        );
    }

    #[test]
    fn e203_rejects_durable_context_escape() {
        let src = r#"
            declare function external(x: unknown): void;
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                external(ctx);
                return "done";
            });
        "#;
        assert!(
            diag_codes(src).contains(&"PREMIER_E203".to_owned()),
            "expected PREMIER_E203 for ctx escape, got {:?}",
            diag_codes(src)
        );
    }

    #[test]
    fn e210_rejects_suspending_for_of_over_set() {
        let src = r#"
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                const items: Set<string> = new Set(["a", "b"]);
                for (const item of items) {
                    await ctx.sleep("s", "1s");
                }
            });
        "#;
        assert!(
            diag_codes(src).contains(&"PREMIER_E210".to_owned()),
            "expected PREMIER_E210 for Set iteration across suspension, got {:?}",
            diag_codes(src)
        );
    }

    #[test]
    fn e220_rejects_shared_mutable_binding_in_concurrent_combinator() {
        let src = r#"
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                let count = 0;
                await ctx.all([
                    async () => { count += 1; },
                    async () => { count += 2; },
                ]);
                return count;
            });
        "#;
        assert!(
            diag_codes(src).contains(&"PREMIER_E220".to_owned()),
            "expected PREMIER_E220 for shared mutation in ctx.all, got {:?}",
            diag_codes(src)
        );
    }

    #[test]
    fn e301_rejects_secret_returned_from_step_and_flags_non_storable_bindings() {
        let step_secret = r#"
            declare function readSecret(): Secret<string>;
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                const s = await ctx.step("load", async () => {
                    return readSecret();
                });
                return s;
            });
        "#;
        assert!(
            diag_codes(step_secret).contains(&"PREMIER_E301".to_owned()),
            "expected PREMIER_E301 for Secret<T> returned from ctx.step, got {:?}",
            diag_codes(step_secret)
        );

        // Directly verify `oracle_non_storable_bindings` classifies `Secret<string>` and `() => void`
        let binding_src = r#"
            export const wf = premier.durable({ name: "wf" }, async (ctx, apiKey: Secret<string>) => {
                const okVal: string = "storable";
                const cb: () => void = () => {};
                return okVal;
            });
        "#;
        let oracle = ProjectTypeOracle::new(crate::OracleMode::Strict);
        let file = Path::new("bindings_test.ts");
        oracle.set_overlay(file, binding_src);
        let alloc = Allocator::default();
        let ret = Parser::new(&alloc, binding_src, SourceType::ts()).parse();
        let sem = SemanticBuilder::new().build(&ret.program);
        let scoping = sem.semantic.scoping();

        // Find the arrow handler inside `premier.durable(...)`
        let mut found = None;
        for stmt in &ret.program.body {
            if let Statement::ExportDeclaration(exp) = stmt
                && let oxc_ast::ast::Declaration::VariableDeclaration(vd) = &exp.declaration
                && let Some(decl) = vd.declarations.first()
                && let Some(Expression::CallExpression(call)) = &decl.init
                && let Some(Argument::ArrowFunctionExpression(arrow)) = call.arguments.get(1)
            {
                let ctx_op = durable_ctx(call, Some(scoping)).expect("durable ctx");
                let body = match &arrow.body {
                    ArrowFunctionBody::FunctionBody(b) => Ok(b.as_ref()),
                    other => Err(other.as_expression().expect("arrow expression body")),
                };
                let map = oracle_non_storable_bindings(
                    file,
                    &oracle,
                    Some(&arrow.params),
                    body,
                    ctx_op,
                    true,
                );
                let names: Vec<String> = map
                    .keys()
                    .map(|sym| scoping.symbol_name(*sym).to_owned())
                    .collect();
                found = Some(names);
            }
        }
        let non_storable_names = found.expect("durable handler should be found");
        assert!(non_storable_names.contains(&"apiKey".to_owned()));
        assert!(non_storable_names.contains(&"cb".to_owned()));
        assert!(!non_storable_names.contains(&"okVal".to_owned()));
    }

    #[test]
    fn e306_rejects_secret_exposed_on_rpc_wire_boundary() {
        let src = r#"
            class SecretService extends RpcTarget {
                getToken(): Secret<string> {
                    return undefined as unknown as Secret<string>;
                }
            }
        "#;
        let report = analyze_typescript_source_with_options(
            "rpc_secret.ts",
            src,
            EffectCheckOptions {
                strict_unknown: true,
            },
        );
        let codes: Vec<_> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(
            codes.contains(&"PREMIER_E306"),
            "expected PREMIER_E306 for Secret<T> on RPC wire boundary, got {codes:?}"
        );
    }
}
