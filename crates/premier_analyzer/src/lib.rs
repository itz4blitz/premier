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
    ObjectPropertyKind, PropertyKey, ReturnStatement, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{ScopeFlags, Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType};
use premier_oxc::{
    DiagnosticSeverity, LineIndex, PremierDiagnostic, check_typescript_source, durable_ctx_name,
    durable_op_name, is_premier_durable_call,
};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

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

/// Run Tier-1 (`premier_oxc`) + Tier-2 value-kind & effect lints (`PREMIER_E101`, `PREMIER_E301`
/// on step results). `premier_ir::build_cfg_module` adds everything that needs the CFG.
pub fn analyze_typescript_source(filename: &str, source: &str) -> AnalysisReport {
    let base = check_typescript_source(filename, source);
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
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let semantic_ret = SemanticBuilder::new().build(&ret.program);
    let line_index = LineIndex::new(source);

    let mut finder = DurableBodyFinder {
        source,
        line_index: &line_index,
        scoping: semantic_ret.semantic.scoping(),
        diagnostics: &mut diagnostics,
    };
    finder.visit_program(&ret.program);

    AnalysisReport {
        parse_errors: base.parse_errors,
        diagnostics,
        durable_functions_found: base.durable_functions_found,
    }
}

/// Why each binding of a durable handler `body` that may hold a value no checkpoint can store
/// cannot be stored, by symbol. A lint: it sees `new Secret(...)`, `.expose()`, closures and
/// `Wire` constructors in the source, not types, and is not flow-sensitive.
pub fn non_storable_bindings(
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    body: &FunctionBody<'_>,
    ctx_name: &str,
) -> FxHashMap<SymbolId, String> {
    non_storable_bindings_with_params(source, line_index, scoping, None, Ok(body), ctx_name)
}

/// Like [`non_storable_bindings`], also inspecting handler parameter default initializers and
/// supporting expression-bodied arrow handlers.
pub fn non_storable_bindings_with_params(
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    params: Option<&FormalParameters<'_>>,
    body: Result<&FunctionBody<'_>, &Expression<'_>>,
    ctx_name: &str,
) -> FxHashMap<SymbolId, String> {
    let mut unused = Vec::new();
    let mut collector = BodyCollector {
        source,
        line_index,
        scoping,
        kinds: FxHashMap::default(),
        diagnostics: &mut unused,
        in_step: false,
        ctx_name,
    };
    if let Some(params) = params {
        collector.visit_formal_parameters(params);
    }
    match body {
        Ok(b) => collector.visit_function_body(b),
        Err(e) => collector.visit_expression(e),
    }
    collector
        .kinds
        .iter()
        .filter_map(|(sym, kind)| Some((*sym, kind.non_storable_reason()?)))
        .collect()
}

struct DurableBodyFinder<'a> {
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
        ctx_name: &str,
    ) {
        let mut collector = BodyCollector {
            source: self.source,
            line_index: self.line_index,
            scoping: self.scoping,
            kinds: FxHashMap::default(),
            diagnostics: self.diagnostics,
            in_step: false,
            ctx_name,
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
        if is_premier_durable_call(call) {
            // A destructured context parameter is refused by Tier 1 (E107); without a name there
            // is nothing to tell a durable await from a raw one.
            let Ok(ctx_name) = durable_ctx_name(call) else {
                return;
            };
            for arg in &call.arguments {
                match arg {
                    Argument::ArrowFunctionExpression(arrow) => match &arrow.body {
                        ArrowFunctionBody::FunctionBody(body) => {
                            self.analyze_durable_handler(&arrow.params, Ok(body), ctx_name);
                        }
                        other => {
                            if let Some(expr) = other.as_expression() {
                                self.analyze_durable_handler(&arrow.params, Err(expr), ctx_name);
                            }
                        }
                    },
                    Argument::FunctionExpression(func) => {
                        if let Some(ref body) = func.body {
                            self.analyze_durable_handler(&func.params, Ok(body), ctx_name);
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
struct ExposureFinder {
    found: bool,
}

impl<'a> Visit<'a> for ExposureFinder {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.found |= match &call.callee {
            Expression::StaticMemberExpression(m) => m.property.name == "expose",
            Expression::Identifier(id) => id.name == "secret",
            _ => false,
        };
        // A call returns its own value: only its receiver (`s.expose().trim()`) can still be
        // the secret, never an argument (`charge(secret(ref))`).
        self.visit_expression(&call.callee);
    }

    fn visit_new_expression(&mut self, _expr: &oxc_ast::ast::NewExpression<'a>) {}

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
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    kinds: FxHashMap<SymbolId, ValueKind>,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    in_step: bool,
    ctx_name: &'a str,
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

    fn classify_expr(&self, expr: &Expression<'_>) -> ValueKind {
        self.classify_expr_with_locals(expr, None)
    }

    fn classify_expr_with_locals(
        &self,
        expr: &Expression<'_>,
        local_kinds: Option<&FxHashMap<SymbolId, ValueKind>>,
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
                } else {
                    ValueKind::Storable
                }
            }
            Expression::CallExpression(call) => {
                // ctx.secret("KEY") -> Storable SecretRef!
                if let Expression::StaticMemberExpression(m) = &call.callee
                    && m.property.name == "secret"
                    && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name)
                {
                    return ValueKind::SecretRef;
                }
                ValueKind::Storable
            }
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
                self.classify_expr_with_locals(&aw.argument, local_kinds)
            }
            // Wrappers that hand the value on, and literals that hold it.
            Expression::ParenthesizedExpression(e) => {
                self.classify_expr_with_locals(&e.expression, local_kinds)
            }
            Expression::TSAsExpression(e) => {
                self.classify_expr_with_locals(&e.expression, local_kinds)
            }
            Expression::TSSatisfiesExpression(e) => {
                self.classify_expr_with_locals(&e.expression, local_kinds)
            }
            Expression::TSNonNullExpression(e) => {
                self.classify_expr_with_locals(&e.expression, local_kinds)
            }
            Expression::TSTypeAssertion(e) => {
                self.classify_expr_with_locals(&e.expression, local_kinds)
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
            Expression::ObjectExpression(e) => {
                // (A `{ m() {} }` method is not classified.)
                self.first_non_storable(
                    e.properties.iter().filter_map(|prop| match prop {
                        ObjectPropertyKind::ObjectProperty(p) => Some(&p.value),
                        ObjectPropertyKind::SpreadProperty(s) => Some(&s.argument),
                        ObjectPropertyKind::MethodProperty(_) => None,
                    }),
                    local_kinds,
                )
            }
            _ => ValueKind::Storable,
        };
        if kind != ValueKind::Storable {
            return kind;
        }
        // `"" + s.expose()`, `` `Bearer ${s.expose()}` ``, `s.expose().trim()`: an operator or
        // method wrapped around an exposed secret still carries it.
        let mut exposure = ExposureFinder { found: false };
        exposure.visit_expression(expr);
        if exposure.found {
            return ValueKind::Secret {
                origin: "exposed with `.expose()` or `secret(...)`".into(),
            };
        }
        ValueKind::Storable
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
struct StepReturnChecker<'a, 'b> {
    collector: &'b BodyCollector<'a>,
    local_kinds: FxHashMap<SymbolId, ValueKind>,
    bad_spans: &'b mut Vec<oxc_span::Span>,
}

impl<'a> StepReturnChecker<'a, '_> {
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
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
            && let Some(sym) = self.collector.symbol_of(id)
        {
            self.record_local(sym, &assign.right);
        }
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
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        if !self.in_step
            && let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
            && let Some(sym) = self.symbol_of(id)
        {
            self.record(sym, &assign.right);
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
        if !self.in_step && durable_op_name(&aw.argument, self.ctx_name).is_none() {
            // `ctx.allSettled(...)` and friends look durable but nothing implements them.
            let unknown_ctx_op = match &aw.argument {
                Expression::CallExpression(call) => match &call.callee {
                    Expression::StaticMemberExpression(m) if matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name) => {
                        Some(m.property.name.as_str())
                    }
                    _ => None,
                },
                _ => None,
            };
            self.diagnostics.push(PremierDiagnostic {
                code: "PREMIER_E101".into(),
                severity: DiagnosticSeverity::Error,
                message: match unknown_ctx_op {
                    Some(op) => format!(
                        "`{}.{op}` is not a durable operation (supported: {})",
                        self.ctx_name,
                        premier_oxc::DURABLE_CTX_OPS.join(", ")
                    ),
                    None => {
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
            Expression::StaticMemberExpression(m) if matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name) => {
                Some(m.property.name.as_str())
            }
            _ => None,
        };
        if !self.in_step && matches!(ctx_op, Some("step" | "onRollback")) {
            if ctx_op == Some("step") {
                self.check_step_body_for_secret_return(call);
            }
            self.in_step = true;
            for arg in &call.arguments {
                self.visit_argument(arg);
            }
            self.in_step = false;
            return;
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
}
