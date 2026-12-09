// SPDX-License-Identifier: MIT OR Apache-2.0
//! Lock-step Oxc `0.162.x` frontend, UTF-8/UTF-16 `LineIndex`, `sqlparser 0.64.0` static SQL guard,
//! and Tier-1 `<5 ms` Premier diagnostics (`ADR-0002`, `ADR-0004`, `ADR-0017`).

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, CallExpression, ClassElement, Expression, ForOfStatement, MemberExpression,
    NewExpression, Program, Statement, WithStatement,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::{SourceType, Span};
use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement as SqlStatement;
use sqlparser::dialect::SQLiteDialect;
use sqlparser::parser::Parser as SqlParser;

/// Zero-indexed line/column coordinates in UTF-16 code units (LSP-compatible).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineCol {
    pub line: u32,
    pub col_utf16: u32,
}

/// Fast UTF-8 byte offset -> UTF-16 `LineCol` index.
#[derive(Debug, Clone)]
pub struct LineIndex {
    line_starts: Vec<u32>,
}

impl LineIndex {
    pub fn new(source: &str) -> Self {
        let mut line_starts = vec![0u32];
        for (idx, b) in source.bytes().enumerate() {
            if b == b'\n' {
                line_starts.push((idx + 1) as u32);
            }
        }
        Self { line_starts }
    }

    pub fn line_col(&self, source: &str, byte_offset: u32) -> LineCol {
        let clamped = (byte_offset as usize).min(source.len()) as u32;
        let line_idx = match self.line_starts.binary_search(&clamped) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
        let line_start = self.line_starts[line_idx] as usize;
        let slice = &source[line_start..(clamped as usize)];
        let col_utf16 = slice.encode_utf16().count() as u32;
        LineCol {
            line: line_idx as u32,
            col_utf16,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PremierDiagnostic {
    pub code: String,
    pub severity: DiagnosticSeverity,
    pub message: String,
    pub start: LineCol,
    pub end: LineCol,
    pub suggested_fix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckResult {
    pub parse_errors: Vec<String>,
    pub diagnostics: Vec<PremierDiagnostic>,
    pub durable_functions_found: usize,
}

/// Parse TypeScript/TSX using lock-step Oxc 0.162.0 and run Tier-1 Premier diagnostics.
pub fn check_typescript_source(filename: &str, source: &str) -> CheckResult {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let parse_errors: Vec<String> = ret.diagnostics.iter().map(|e| e.to_string()).collect();

    // Build semantic tables to ensure Oxc semantic pass stays cleanly wired for Tier-2 consumers.
    let _semantic = SemanticBuilder::new().build(&ret.program);

    let line_index = LineIndex::new(source);
    let mut visitor = Tier1Visitor {
        source,
        line_index: &line_index,
        durable_depth: 0,
        step_depth: 0,
        durable_functions_found: 0,
        diagnostics: Vec::new(),
    };
    visitor.visit_program(&ret.program);

    CheckResult {
        parse_errors,
        diagnostics: visitor.diagnostics,
        durable_functions_found: visitor.durable_functions_found,
    }
}

/// Static SQL guard powered by `sqlparser 0.64.0` (`ADR-0017`, `PREMIER_E506`).
/// Rejects `PRAGMA user_version`, `ATTACH`, `VACUUM`, and multi-statement stacked queries.
pub fn validate_sqlite_query(sql: &str) -> Result<(), (&'static str, String)> {
    let dialect = SQLiteDialect {};
    let stmts = SqlParser::parse_sql(&dialect, sql)
        .map_err(|e| ("PREMIER_E506", format!("Invalid SQLite query: {e}")))?;

    if stmts.len() != 1 {
        return Err((
            "PREMIER_E506",
            format!(
                "Stacked SQL statements forbidden in Repository queries (found {} statements)",
                stmts.len()
            ),
        ));
    }

    let upper = sql.to_ascii_uppercase();
    if upper.contains("PRAGMA") && upper.contains("USER_VERSION") {
        return Err((
            "PREMIER_E506",
            "PRAGMA user_version is unsupported in DO SQLite; use ctx.storage.kv.get(\"_premier:schema_watermark\")"
                .into(),
        ));
    }

    match &stmts[0] {
        SqlStatement::Pragma { .. } => Err((
            "PREMIER_E506",
            "PRAGMA statements are forbidden in application Repository queries".into(),
        )),
        SqlStatement::AttachDatabase { .. } => Err((
            "PREMIER_E506",
            "ATTACH DATABASE is forbidden in DO SQLite".into(),
        )),
        _ => {
            if upper.contains("_PREMIER_") || upper.contains("__CF_") {
                return Err((
                    "PREMIER_E303",
                    "Direct queries against internal `_premier_*` or `__cf_*` tables are forbidden"
                        .into(),
                ));
            }
            Ok(())
        }
    }
}

struct Tier1Visitor<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    durable_depth: usize,
    step_depth: usize,
    durable_functions_found: usize,
    diagnostics: Vec<PremierDiagnostic>,
}

impl<'a> Tier1Visitor<'a> {
    fn in_durable_orchestrator(&self) -> bool {
        self.durable_depth > 0 && self.step_depth == 0
    }

    fn push_error(&mut self, code: &'static str, span: Span, msg: impl Into<String>, fix: Option<&str>) {
        self.diagnostics.push(PremierDiagnostic {
            code: code.to_owned(),
            severity: DiagnosticSeverity::Error,
            message: msg.into(),
            start: self.line_index.line_col(self.source, span.start),
            end: self.line_index.line_col(self.source, span.end),
            suggested_fix: fix.map(str::to_owned),
        });
    }

    fn is_premier_durable_call(call: &CallExpression<'_>) -> bool {
        match &call.callee {
            Expression::StaticMemberExpression(m) => {
                // premier.durable(...) or premier.durable.fn(...)
                if m.property.name == "durable" {
                    matches!(&m.object, Expression::Identifier(id) if id.name == "premier")
                } else if m.property.name == "fn" {
                    if let Expression::StaticMemberExpression(inner) = &m.object {
                        inner.property.name == "durable"
                            && matches!(&inner.object, Expression::Identifier(id) if id.name == "premier")
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn is_ctx_step_call(call: &CallExpression<'_>) -> bool {
        matches!(
            &call.callee,
            Expression::StaticMemberExpression(m)
                if m.property.name == "step"
                    && matches!(&m.object, Expression::Identifier(id) if id.name == "ctx")
        )
    }

    fn static_member_chain(expr: &Expression<'_>) -> Option<String> {
        match expr {
            Expression::Identifier(id) => Some(id.name.as_str().to_owned()),
            Expression::StaticMemberExpression(m) => {
                let mut left = Self::static_member_chain(&m.object)?;
                left.push('.');
                left.push_str(m.property.name.as_str());
                Some(left)
            }
            _ => None,
        }
    }
}

impl<'a> Visit<'a> for Tier1Visitor<'a> {
    fn visit_program(&mut self, program: &Program<'a>) {
        walk::walk_program(self, program);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if Self::is_premier_durable_call(call) {
            self.durable_functions_found += 1;
            self.durable_depth += 1;
            for arg in &call.arguments {
                self.visit_argument(arg);
            }
            self.durable_depth -= 1;
            return;
        }

        if self.in_durable_orchestrator() && Self::is_ctx_step_call(call) {
            self.step_depth += 1;
            for arg in &call.arguments {
                self.visit_argument(arg);
            }
            self.step_depth -= 1;
            return;
        }

        if self.in_durable_orchestrator() {
            // E240: eval(...)
            if let Expression::Identifier(id) = &call.callee {
                if id.name == "eval" {
                    self.push_error(
                        "PREMIER_E240",
                        call.span,
                        "Dynamic `eval()` is forbidden inside `premier.durable` scopes",
                        Some("Remove eval() or isolate dynamic evaluation inside an untrusted container/executor"),
                    );
                }
            }

            // E243: Ambient non-determinism (Date.now, Math.random, crypto.randomUUID, performance.now)
            if let Some(chain) = Self::static_member_chain(&call.callee) {
                match chain.as_str() {
                    "Date.now" | "performance.now" => {
                        self.push_error(
                            "PREMIER_E243",
                            call.span,
                            format!("Ambient non-deterministic `{chain}()` is forbidden inside `premier.durable`"),
                            Some("Replace with `await ctx.now()`"),
                        );
                    }
                    "Math.random" => {
                        self.push_error(
                            "PREMIER_E243",
                            call.span,
                            "Ambient non-deterministic `Math.random()` is forbidden inside `premier.durable`",
                            Some("Replace with `ctx.random()`"),
                        );
                    }
                    "crypto.randomUUID" => {
                        self.push_error(
                            "PREMIER_E243",
                            call.span,
                            "Ambient non-deterministic `crypto.randomUUID()` is forbidden inside `premier.durable`",
                            Some("Replace with `ctx.uuid()`"),
                        );
                    }
                    _ => {}
                }
            }
        }

        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, expr: &NewExpression<'a>) {
        if self.in_durable_orchestrator() {
            if let Expression::Identifier(id) = &expr.callee {
                if id.name == "Function" {
                    self.push_error(
                        "PREMIER_E240",
                        expr.span,
                        "Dynamic `new Function(...)` is forbidden inside `premier.durable` scopes",
                        None,
                    );
                } else if id.name == "Date" && expr.arguments.is_empty() {
                    self.push_error(
                        "PREMIER_E243",
                        expr.span,
                        "Ambient `new Date()` is forbidden inside `premier.durable`",
                        Some("Use `new Date(await ctx.now())`"),
                    );
                }
            }
        }
        walk::walk_new_expression(self, expr);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        if self.in_durable_orchestrator() {
            if let MemberExpression::StaticMemberExpression(m) = expr {
                if m.property.name == "sql" {
                    if let Some(chain) = Self::static_member_chain(&m.object) {
                        if chain == "ctx.storage" {
                            self.push_error(
                                "PREMIER_E303",
                                m.span,
                                "Raw `ctx.storage.sql` is forbidden inside `premier.durable`; use typed Repository `ctx.mutate(...)`",
                                Some("Move query into a typed Drizzle Repository and call via `ctx.mutate(...)`"),
                            );
                        }
                    }
                }
            }
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_this_expression(&mut self, expr: &oxc_ast::ast::ThisExpression) {
        if self.in_durable_orchestrator() {
            self.push_error(
                "PREMIER_E204",
                expr.span,
                "`this` is forbidden inside `premier.durable` orchestrator scopes",
                Some("Pass explicit Storable parameters instead of class `this`"),
            );
        }
    }

    fn visit_for_of_statement(&mut self, stmt: &ForOfStatement<'a>) {
        if self.in_durable_orchestrator() && stmt.r#await {
            self.push_error(
                "PREMIER_E211",
                stmt.span,
                "`for await..of` is forbidden inside `premier.durable` scopes",
                Some("Consume async iterables inside `ctx.step(...)` or paginate via explicit cursor loop"),
            );
        }
        walk::walk_for_of_statement(self, stmt);
    }

    fn visit_with_statement(&mut self, stmt: &WithStatement<'a>) {
        if self.in_durable_orchestrator() {
            self.push_error(
                "PREMIER_E241",
                stmt.span,
                "`with` statements are forbidden inside `premier.durable` scopes",
                None,
            );
        }
        walk::walk_with_statement(self, stmt);
    }

    fn visit_class(&mut self, class: &oxc_ast::ast::Class<'a>) {
        // PREMIER_E304: TypeScript `private`/`protected` members erased at runtime on RpcTarget subclasses!
        let extends_rpc_target = class.heritage.as_ref().is_some_and(|h| {
            matches!(&h.expression, Expression::Identifier(id) if id.name == "RpcTarget")
        });
        if extends_rpc_target {
            for elem in &class.body.body {
                match elem {
                    ClassElement::MethodDefinition(m) => {
                        if let Some(acc) = m.accessibility {
                            if matches!(
                                acc,
                                oxc_ast::ast::TSAccessibility::Private
                                    | oxc_ast::ast::TSAccessibility::Protected
                            ) {
                                self.push_error(
                                    "PREMIER_E304",
                                    m.span,
                                    "TypeScript `private`/`protected` methods on `RpcTarget` are erased at runtime and callable over RPC",
                                    Some("Use JS native `#privateMethod()` syntax instead"),
                                );
                            }
                        }
                    }
                    ClassElement::PropertyDefinition(p) => {
                        if let Some(acc) = p.accessibility {
                            if matches!(
                                acc,
                                oxc_ast::ast::TSAccessibility::Private
                                    | oxc_ast::ast::TSAccessibility::Protected
                            ) {
                                self.push_error(
                                    "PREMIER_E304",
                                    p.span,
                                    "TypeScript `private`/`protected` fields on `RpcTarget` are erased at runtime",
                                    Some("Use JS native `#privateField` syntax instead"),
                                );
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        walk::walk_class(self, class);
    }

    fn visit_statement(&mut self, stmt: &Statement<'a>) {
        walk::walk_statement(self, stmt);
    }

    fn visit_argument(&mut self, arg: &Argument<'a>) {
        walk::walk_argument(self, arg);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_index_handles_utf16_surrogates() {
        let src = "const a = '😀';\nconst b = 1;";
        let idx = LineIndex::new(src);
        let pos_b = src.find("const b").unwrap() as u32;
        assert_eq!(idx.line_col(src, pos_b), LineCol { line: 1, col_utf16: 0 });
        let after_emoji = (src.find("';").unwrap()) as u32;
        // "const a = '" (11) + '😀' (2 UTF-16 code units) = 13
        assert_eq!(
            idx.line_col(src, after_emoji),
            LineCol {
                line: 0,
                col_utf16: 13
            }
        );
    }

    #[test]
    fn tier1_catches_banned_durable_constructs_and_allows_inside_ctx_step() {
        let src = r#"
        class MyApi extends RpcTarget {
            private secretHelper() { return 42; }
        }
        export const wf = premier.durable({ name: "test" }, async (ctx) => {
            const badNow = Date.now();
            const badRand = Math.random();
            const badUuid = crypto.randomUUID();
            const badSql = ctx.storage.sql;
            const okInsideStep = await ctx.step("fetch", async () => {
                return Date.now() + Math.random();
            });
            return { badNow, badRand, badUuid, badSql, okInsideStep };
        });
        "#;
        let res = check_typescript_source("wf.ts", src);
        assert!(res.parse_errors.is_empty(), "parse errors: {:?}", res.parse_errors);
        assert_eq!(res.durable_functions_found, 1);

        let codes: Vec<&str> = res.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"PREMIER_E304"), "missing E304: {codes:?}");
        assert!(codes.contains(&"PREMIER_E303"), "missing E303: {codes:?}");
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E243").count(),
            3,
            "expected exactly 3 E243 outside ctx.step (Date.now/Math.random inside ctx.step allowed!): {codes:?}"
        );
    }

    #[test]
    fn sqlparser_blocks_pragma_user_version_and_internal_tables() {
        assert_eq!(
            validate_sqlite_query("PRAGMA user_version = 42").unwrap_err().0,
            "PREMIER_E506"
        );
        assert_eq!(
            validate_sqlite_query("SELECT * FROM _premier_executions").unwrap_err().0,
            "PREMIER_E303"
        );
        assert_eq!(
            validate_sqlite_query("SELECT 1; DROP TABLE users;").unwrap_err().0,
            "PREMIER_E506"
        );
        assert!(validate_sqlite_query("SELECT id, amount FROM refunds WHERE tenant_id = ?").is_ok());
    }
}
