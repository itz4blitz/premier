// SPDX-License-Identifier: MIT OR Apache-2.0
//! Effect lattice & Value-Kind escape analysis (`ADR-0004`, `ADR-0013`):
//! Enforces `PREMIER_E101` (raw `await` inside `premier.durable`) and `PREMIER_E301`
//! (`Secret<T>`, closures, and `Wire` handles like `ReadableStream`/`Response` live across
//! durable suspension points or returned from `ctx.step`).

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, AwaitExpression, BindingPattern, CallExpression, Expression, FunctionBody, Statement,
    VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType, Span};
use premier_oxc::{
    DiagnosticSeverity, LineIndex, PremierDiagnostic, check_typescript_source, durable_ctx_name,
    durable_op_name, is_premier_durable_call,
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ValueKind {
    Storable,
    SecretRef,
    Wire { type_name: String },
    Secret { origin: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalysisReport {
    pub parse_errors: Vec<String>,
    pub diagnostics: Vec<PremierDiagnostic>,
    pub durable_functions_found: usize,
}

/// Run full Tier-1 (`premier_oxc`) + Tier-2 value-kind & effect analysis (`PREMIER_E101`, `PREMIER_E301`).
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
    let line_index = LineIndex::new(source);

    let mut finder = DurableBodyFinder {
        source,
        line_index: &line_index,
        diagnostics: &mut diagnostics,
    };
    finder.visit_program(&ret.program);

    AnalysisReport {
        parse_errors: base.parse_errors,
        diagnostics,
        durable_functions_found: base.durable_functions_found,
    }
}

struct DurableBodyFinder<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
}

impl<'a> DurableBodyFinder<'a> {
    fn analyze_durable_body(&mut self, body: &FunctionBody<'_>, ctx_name: &str) {
        // 1. Collect value kinds of local declarations and check `ctx.step` return expressions.
        let mut kinds: FxHashMap<String, (ValueKind, Span)> = FxHashMap::default();
        let mut suspend_spans: Vec<Span> = Vec::new();
        let mut var_uses: FxHashMap<String, Vec<Span>> = FxHashMap::default();

        let mut collector = BodyCollector {
            source: self.source,
            line_index: self.line_index,
            kinds: &mut kinds,
            suspend_spans: &mut suspend_spans,
            var_uses: &mut var_uses,
            diagnostics: self.diagnostics,
            in_step: false,
            ctx_name,
        };
        collector.visit_function_body(body);

        // 2. For every non-Storable binding (Wire or Secret), check if it is live across ANY
        //    suspension point (declared before suspend AND referenced at or after suspend).
        suspend_spans.sort_by_key(|s| s.start);
        for (name, (kind, decl_span)) in &kinds {
            let reason = match kind {
                ValueKind::Storable | ValueKind::SecretRef => continue,
                ValueKind::Wire { type_name } => format!("non-Storable `{type_name}`"),
                ValueKind::Secret { origin } => format!("`Secret<T>` ({origin})"),
            };
            let Some(uses) = var_uses.get(name) else {
                continue;
            };
            let last_use = uses.iter().map(|s| s.end).max().unwrap_or(0);
            if let Some(susp) = suspend_spans
                .iter()
                .find(|s| decl_span.end <= s.start && last_use >= s.start)
            {
                self.diagnostics.push(PremierDiagnostic {
                    code: "PREMIER_E301".into(),
                    severity: DiagnosticSeverity::Error,
                    message: format!(
                        "Binding `{name}` of {reason} cannot remain live across durable suspension point"
                    ),
                    start: self.line_index.line_col(self.source, susp.start),
                    end: self.line_index.line_col(self.source, susp.end),
                    suggested_fix: Some(format!(
                        "Move `{name}` inside `ctx.step(...)` or extract Storable data / `ctx.secret(...)` SecretRef before suspending"
                    )),
                });
            }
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
                    Argument::ArrowFunctionExpression(arrow) => {
                        if let oxc_ast::ast::ArrowFunctionBody::FunctionBody(body) = &arrow.body {
                            self.analyze_durable_body(body, ctx_name);
                        }
                    }
                    Argument::FunctionExpression(func) => {
                        if let Some(ref body) = func.body {
                            self.analyze_durable_body(body, ctx_name);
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

struct BodyCollector<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    kinds: &'a mut FxHashMap<String, (ValueKind, Span)>,
    suspend_spans: &'a mut Vec<Span>,
    var_uses: &'a mut FxHashMap<String, Vec<Span>>,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    in_step: bool,
    ctx_name: &'a str,
}

impl<'a> BodyCollector<'a> {
    fn classify_expr(&self, expr: &Expression<'_>) -> ValueKind {
        match expr {
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                ValueKind::Wire {
                    type_name: "Function (closure)".into(),
                }
            }
            Expression::NewExpression(ne) => {
                if let Expression::Identifier(id) = &ne.callee {
                    let name = id.name.as_str();
                    if name == "Secret" {
                        return ValueKind::Secret {
                            origin: "new Secret(...)".into(),
                        };
                    }
                    if matches!(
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
                        return ValueKind::Wire {
                            type_name: name.into(),
                        };
                    }
                }
                ValueKind::Storable
            }
            Expression::CallExpression(call) => {
                // ctx.secret("KEY") -> Storable SecretRef!
                if let Expression::StaticMemberExpression(m) = &call.callee {
                    if m.property.name == "secret"
                        && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name)
                    {
                        return ValueKind::SecretRef;
                    }
                    // secret.expose() or secret(stripeKey) -> Secret<T>!
                    if m.property.name == "expose" {
                        return ValueKind::Secret {
                            origin: "Secret.expose()".into(),
                        };
                    }
                }
                if let Expression::Identifier(id) = &call.callee
                    && id.name == "secret"
                {
                    return ValueKind::Secret {
                        origin: "secret(...)".into(),
                    };
                }
                ValueKind::Storable
            }
            Expression::Identifier(id) => self
                .kinds
                .get(id.name.as_str())
                .map(|(k, _)| k.clone())
                .unwrap_or(ValueKind::Storable),
            Expression::AwaitExpression(aw) => self.classify_expr(&aw.argument),
            _ => ValueKind::Storable,
        }
    }

    fn check_step_body_for_secret_return(&mut self, call: &CallExpression<'_>) {
        // Inspect callback passed to ctx.step("label", fn) or ctx.step("label", { run: fn })
        let mut step_fns: Vec<&FunctionBody<'_>> = Vec::new();
        let mut step_exprs: Vec<&Expression<'_>> = Vec::new();

        for arg in &call.arguments {
            match arg {
                Argument::ArrowFunctionExpression(a) => match &a.body {
                    oxc_ast::ast::ArrowFunctionBody::FunctionBody(b) => step_fns.push(b),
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
                        if let oxc_ast::ast::ObjectPropertyKind::ObjectProperty(p) = prop {
                            let is_run = matches!(&p.key, oxc_ast::ast::PropertyKey::StaticIdentifier(id) if id.name == "run");
                            if is_run {
                                match &p.value {
                                    Expression::ArrowFunctionExpression(a) => match &a.body {
                                        oxc_ast::ast::ArrowFunctionBody::FunctionBody(b) => {
                                            step_fns.push(b)
                                        }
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

        for body in step_fns {
            let mut local_secrets: FxHashSet<String> = FxHashSet::default();
            for stmt in &body.statements {
                if let Statement::VariableDeclaration(vd) = stmt {
                    for decl in &vd.declarations {
                        if let (BindingPattern::BindingIdentifier(id), Some(init)) =
                            (&decl.id, &decl.init)
                            && matches!(
                                self.classify_expr(init),
                                ValueKind::Secret { .. } | ValueKind::Wire { .. }
                            )
                        {
                            local_secrets.insert(id.name.as_str().to_owned());
                        }
                    }
                }
                if let Statement::ReturnStatement(ret) = stmt
                    && let Some(ref arg) = ret.argument
                {
                    let is_bad = match arg {
                        Expression::Identifier(id) => local_secrets.contains(id.name.as_str()),
                        other => matches!(
                            self.classify_expr(other),
                            ValueKind::Secret { .. } | ValueKind::Wire { .. }
                        ),
                    };
                    if is_bad {
                        self.diagnostics.push(PremierDiagnostic {
                            code: "PREMIER_E301".into(),
                            severity: DiagnosticSeverity::Error,
                            message: "ctx.step cannot return a `Secret<T>` or non-Storable `Wire` value".into(),
                            start: self.line_index.line_col(self.source, arg.span().start),
                            end: self.line_index.line_col(self.source, arg.span().end),
                            suggested_fix: Some("Consume secrets strictly inside `ctx.step` and return only Storable data".into()),
                        });
                    }
                }
            }
        }
    }
}

impl<'a> Visit<'a> for BodyCollector<'a> {
    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if !self.in_step
            && let (BindingPattern::BindingIdentifier(id), Some(init)) = (&decl.id, &decl.init)
        {
            let kind = self.classify_expr(init);
            self.kinds
                .insert(id.name.as_str().to_owned(), (kind, decl.span));
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_await_expression(&mut self, aw: &AwaitExpression<'a>) {
        if !self.in_step {
            if durable_op_name(&aw.argument, self.ctx_name).is_some() {
                self.suspend_spans.push(aw.span);
            } else {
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
                        None => "Raw `await` on non-durable Promise is forbidden inside `premier.durable`".into(),
                    },
                    start: self.line_index.line_col(self.source, aw.span.start),
                    end: self.line_index.line_col(self.source, aw.span.end),
                    suggested_fix: Some("Wrap in `await ctx.step(\"label\", async () => ...)`".into()),
                });
            }
        }
        walk::walk_await_expression(self, aw);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let is_step = matches!(
            &call.callee,
            Expression::StaticMemberExpression(m)
                if m.property.name == "step"
                    && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name)
        );
        if !self.in_step && is_step {
            self.check_step_body_for_secret_return(call);
            self.in_step = true;
            for arg in &call.arguments {
                self.visit_argument(arg);
            }
            self.in_step = false;
            return;
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_identifier_reference(&mut self, ident: &oxc_ast::ast::IdentifierReference<'a>) {
        self.var_uses
            .entry(ident.name.as_str().to_owned())
            .or_default()
            .push(ident.span);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vs05_secret_leak_e301_and_valid_secret_ref() {
        // Fixture 1: revealed Secret<string> live across ctx.sleep -> PREMIER_E301
        let bad_sleep = r#"
        export const wf1 = premier.durable({ name: "leak1" }, async (ctx) => {
            const rawSecret = new Secret("sk_live_123");
            await ctx.sleep("wait", "1m");
            return rawSecret.expose();
        });
        "#;
        let r1 = analyze_typescript_source("leak1.ts", bad_sleep);
        assert!(
            r1.diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E301" && d.message.contains("rawSecret"))
        );

        // Fixture 2: ctx.step returning Secret -> PREMIER_E301
        let bad_step = r#"
        export const wf2 = premier.durable({ name: "leak2" }, async (ctx) => {
            const s = await ctx.step("get", () => new Secret("sk_live_456"));
            return s;
        });
        "#;
        let r2 = analyze_typescript_source("leak2.ts", bad_step);
        assert!(r2.diagnostics.iter().any(|d| d.code == "PREMIER_E301"));

        // Fixture 3: valid SecretRef (ctx.secret("STRIPE_KEY")) across sleep -> 0 errors!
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
    fn vs06_non_storable_closure_and_stream_e301() {
        let bad = r#"
        export const wf = premier.durable({ name: "wire-leak" }, async (ctx) => {
            const doubler = (x: number) => x * 2;
            const body = new ReadableStream();
            const n = await ctx.step("fetch", () => 21);
            return { out: doubler(n), stream: body };
        });
        "#;
        let res = analyze_typescript_source("wire.ts", bad);
        let e301s: Vec<&PremierDiagnostic> = res
            .diagnostics
            .iter()
            .filter(|d| d.code == "PREMIER_E301")
            .collect();
        assert!(
            e301s
                .iter()
                .any(|d| d.message.contains("doubler") && d.message.contains("Function"))
        );
        assert!(
            e301s
                .iter()
                .any(|d| d.message.contains("body") && d.message.contains("ReadableStream"))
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
}
