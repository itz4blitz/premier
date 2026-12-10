// SPDX-License-Identifier: MIT OR Apache-2.0
//! Lock-step Oxc `0.162.x` frontend, UTF-8/UTF-16 `LineIndex`, `sqlparser 0.64.0` AST-allowlist
//! static SQL guard, and Tier-1 `<5 ms` Premier diagnostics (`ADR-0002`, `ADR-0004`, `ADR-0017`).

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrowFunctionBody, ArrowFunctionExpression, AssignmentExpression, AssignmentTarget,
    BindingPattern, BreakStatement, CallExpression, ClassElement, ContinueStatement, Declaration,
    Expression, ForInStatement, ForOfStatement, Function, FunctionBody, MemberExpression,
    NewExpression, ObjectPropertyKind, Program, PropertyKey, ReturnStatement, Statement,
    TryStatement, UnaryExpression, UnaryOperator, UpdateExpression, VariableDeclaration,
    VariableDeclarationKind, VariableDeclarator, WithStatement,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{ScopeFlags, Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use serde::{Deserialize, Serialize};
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, ObjectType, Statement as SqlStatement, Visit as SqlVisit,
    Visitor as SqlVisitor,
};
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
        let bytes = source.as_bytes();
        // A byte order mark is not a character of line 1: editors do not count it as a column.
        let mut line_starts = vec![if source.starts_with('\u{feff}') {
            3
        } else {
            0u32
        }];
        for (idx, &b) in bytes.iter().enumerate() {
            // `\n`, `\r\n` and a lone `\r` each end a line.
            if b == b'\n' || (b == b'\r' && bytes.get(idx + 1) != Some(&b'\n')) {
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
        let slice = &source[line_start.min(clamped as usize)..(clamped as usize)];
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

/// Durable operations the compiler lowers and the runtime implements. The analyzer and the IR
/// builder both recognise exactly this list, so neither accepts an op the other does not know.
pub const DURABLE_CTX_OPS: &[&str] = &[
    "step",
    "mutate",
    "sleep",
    "waitEvent",
    "now",
    "all",
    "race",
    "map",
    "continueAsNew",
];
pub const DURABLE_FREE_OPS: &[&str] = &["durableGenerate"];

/// Name of the durable op `expr` calls (`<ctx>.step(...)`, `durableGenerate(...)`), if any.
pub fn durable_op_name<'b>(expr: &'b Expression<'_>, ctx_name: &str) -> Option<&'b str> {
    let Expression::CallExpression(call) = expr else {
        return None;
    };
    durable_call_name(call, ctx_name)
}

/// Name of the durable op the call `call` makes, if it makes one.
pub fn durable_call_name<'b>(call: &'b CallExpression<'_>, ctx_name: &str) -> Option<&'b str> {
    match &call.callee {
        Expression::StaticMemberExpression(m) => {
            let name = m.property.name.as_str();
            (matches!(&m.object, Expression::Identifier(id) if id.name == ctx_name)
                && DURABLE_CTX_OPS.contains(&name))
            .then_some(name)
        }
        Expression::Identifier(id) => DURABLE_FREE_OPS
            .contains(&id.name.as_str())
            .then_some(id.name.as_str()),
        _ => None,
    }
}

/// `premier.durable(...)` or `premier.durable.fn(...)`.
pub fn is_premier_durable_call(call: &CallExpression<'_>) -> bool {
    let is_durable = |e: &Expression<'_>| {
        matches!(e, Expression::StaticMemberExpression(m)
            if m.property.name == "durable"
                && matches!(&m.object, Expression::Identifier(id) if id.name == "premier"))
    };
    is_durable(&call.callee)
        || matches!(&call.callee, Expression::StaticMemberExpression(m)
            if m.property.name == "fn" && is_durable(&m.object))
}

/// Name of a durable handler's context parameter (`ctx` when it declares none), or the span of
/// the parameter when it is destructured and so has no name to recognise `ctx.step(...)` by.
pub fn durable_ctx_name<'b>(call: &'b CallExpression<'_>) -> Result<&'b str, Span> {
    let params = call.arguments.iter().find_map(|arg| match arg {
        Argument::ArrowFunctionExpression(arrow) => Some(&arrow.params),
        Argument::FunctionExpression(func) => Some(&func.params),
        _ => None,
    });
    match params.and_then(|p| p.items.first()).map(|p| &p.pattern) {
        None => Ok("ctx"),
        Some(BindingPattern::BindingIdentifier(id)) => Ok(id.name.as_str()),
        Some(other) => Err(other.span()),
    }
}

/// Deepest syntactic nesting the pipeline accepts. Every pass recurses once or more per level,
/// so beyond this the input is refused instead of risking a stack overflow.
pub const MAX_NESTING_DEPTH: usize = 2000;
/// Stack for the thread that parses and compiles; sized for `MAX_NESTING_DEPTH` in debug builds.
pub const COMPILER_STACK_BYTES: usize = 512 * 1024 * 1024;

/// Byte offset where bracket nesting first exceeds `MAX_NESTING_DEPTH`, found without parsing
/// (the parser itself recurses per bracket). Strings and comments are skipped.
fn bracket_depth_overflow(source: &str) -> Option<u32> {
    let b = source.as_bytes();
    let (mut i, mut depth) = (0usize, 0usize);
    while i < b.len() {
        match b[i] {
            b'(' | b'[' | b'{' => {
                depth += 1;
                if depth > MAX_NESTING_DEPTH {
                    return Some(i as u32);
                }
            }
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            q @ (b'"' | b'\'') => {
                i += 1;
                while i < b.len() && b[i] != q && b[i] != b'\n' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
            }
            b'/' if b.get(i + 1) == Some(&b'/') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Finds the first AST node nested deeper than `MAX_NESTING_DEPTH` (bracket-free chains such as
/// `a + a + ...` or `else if` ladders nest without any bracket).
struct DepthGuard {
    depth: usize,
    too_deep_at: Option<Span>,
}

impl<'a> Visit<'a> for DepthGuard {
    fn enter_node(&mut self, kind: oxc_ast::AstKind<'a>) {
        self.depth += 1;
        if self.depth > MAX_NESTING_DEPTH && self.too_deep_at.is_none() {
            self.too_deep_at = Some(kind.span());
        }
    }

    fn leave_node(&mut self, _kind: oxc_ast::AstKind<'a>) {
        self.depth -= 1;
    }

    // Once tripped, stop descending: this walk must not be what overflows the stack.
    fn visit_expression(&mut self, it: &Expression<'a>) {
        if self.too_deep_at.is_none() {
            walk::walk_expression(self, it);
        }
    }

    fn visit_statement(&mut self, it: &Statement<'a>) {
        if self.too_deep_at.is_none() {
            walk::walk_statement(self, it);
        }
    }

    fn visit_ts_type(&mut self, it: &oxc_ast::ast::TSType<'a>) {
        if self.too_deep_at.is_none() {
            walk::walk_ts_type(self, it);
        }
    }
}

fn too_deep(source: &str, line_index: &LineIndex, at: u32) -> CheckResult {
    let message = format!("Code is nested more than {MAX_NESTING_DEPTH} levels deep");
    CheckResult {
        parse_errors: vec![message.clone()],
        diagnostics: vec![PremierDiagnostic {
            code: "PREMIER_E108".into(),
            severity: DiagnosticSeverity::Error,
            message,
            start: line_index.line_col(source, at),
            end: line_index.line_col(source, at + 1),
            suggested_fix: Some("Split the nested expression or block into named intermediate values or helper functions".into()),
        }],
        durable_functions_found: 0,
    }
}

/// Parse TypeScript/TSX using lock-step Oxc 0.162.0 and run Tier-1 Premier diagnostics.
/// A file that does not parse, or is nested too deeply, comes back with `parse_errors` set and
/// only that diagnostic: nothing downstream may run on it.
pub fn check_typescript_source(filename: &str, source: &str) -> CheckResult {
    let line_index = LineIndex::new(source);
    if let Some(at) = bracket_depth_overflow(source) {
        return too_deep(source, &line_index, at);
    }
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let parse_errors: Vec<String> = ret.diagnostics.iter().map(|e| e.to_string()).collect();
    if !parse_errors.is_empty() {
        let diagnostics = ret
            .diagnostics
            .iter()
            .map(|e| {
                let span = e.labels.first().map_or(Span::new(0, 0), |l| l.span());
                PremierDiagnostic {
                    code: "PREMIER_E103".into(),
                    severity: DiagnosticSeverity::Error,
                    message: format!("Syntax error: {e}"),
                    start: line_index.line_col(source, span.start),
                    end: line_index.line_col(source, span.end),
                    suggested_fix: Some(e.help.as_ref().map_or_else(
                        || {
                            "Fix the syntax error: the file must parse before it can be compiled"
                                .to_owned()
                        },
                        |h| h.to_string(),
                    )),
                }
            })
            .collect();
        return CheckResult {
            parse_errors,
            diagnostics,
            durable_functions_found: 0,
        };
    }
    let mut guard = DepthGuard {
        depth: 0,
        too_deep_at: None,
    };
    guard.visit_program(&ret.program);
    if let Some(span) = guard.too_deep_at {
        return too_deep(source, &line_index, span.start);
    }

    let semantic_ret = SemanticBuilder::new().build(&ret.program);
    let scoping = semantic_ret.semantic.scoping();

    let mut aliases = AliasCollector {
        scoping,
        aliases: Aliases::new(),
    };
    aliases.visit_program(&ret.program);

    let mut visitor = Tier1Visitor {
        source,
        line_index: &line_index,
        scoping,
        durable_depth: 0,
        step_depth: 0,
        finally_depth: 0,
        own_this_depth: 0,
        handler_fn: None,
        targets_since_finally: Vec::new(),
        durable_functions_found: 0,
        ctx_name: "ctx".to_owned(),
        outer_mutable_symbols: HashSet::new(),
        outer_const_symbols: HashSet::new(),
        durable_local_symbols: HashSet::new(),
        step_tainted_symbols: HashSet::new(),
        aliases: aliases.aliases,
        sql_fns: HashMap::new(),
        sql_checked: HashSet::new(),
        diagnostics: Vec::new(),
    };
    visitor.collect_outer_symbols(&ret.program);
    visitor.collect_sql_fns(&ret.program);
    visitor.visit_program(&ret.program);

    CheckResult {
        parse_errors,
        diagnostics: visitor.diagnostics,
        durable_functions_found: visitor.durable_functions_found,
    }
}

/// Normalize a SQLite identifier segment by stripping quoting delimiters (`""`, `[]`, `` `` ``, `''`)
/// and lowercasing ASCII characters.
fn normalize_sql_ident(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('[') && trimmed.ends_with(']'))
            || (trimmed.starts_with('`') && trimmed.ends_with('`'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    stripped.to_ascii_lowercase()
}

fn is_forbidden_sql_ident(name: &str) -> bool {
    let norm = normalize_sql_ident(name);
    norm.starts_with("_premier_") || norm.starts_with("__cf_") || norm.starts_with("sqlite_")
}

fn is_forbidden_pragma_tvf(name: &str) -> bool {
    normalize_sql_ident(name).starts_with("pragma_")
}

struct SqlGuardVisitor {
    violation: Option<(&'static str, String)>,
}

impl SqlGuardVisitor {
    fn check_object_name(&mut self, name: &ObjectName) -> ControlFlow<()> {
        for part in &name.0 {
            if let ObjectNamePart::Identifier(ident) = part {
                if is_forbidden_pragma_tvf(&ident.value) {
                    self.violation = Some((
                        "PREMIER_E506",
                        format!(
                            "SQLite pragma table-valued function `{}` is forbidden in Repository queries",
                            ident.value
                        ),
                    ));
                    return ControlFlow::Break(());
                }
                if is_forbidden_sql_ident(&ident.value) {
                    self.violation = Some((
                        "PREMIER_E303",
                        format!(
                            "Direct SQL access to reserved internal/system object `{}` is forbidden",
                            ident.value
                        ),
                    ));
                    return ControlFlow::Break(());
                }
            }
        }
        ControlFlow::Continue(())
    }

    fn check_ident(&mut self, ident: &Ident) -> ControlFlow<()> {
        if is_forbidden_pragma_tvf(&ident.value) {
            self.violation = Some((
                "PREMIER_E506",
                format!(
                    "SQLite pragma function `{}` is forbidden in Repository queries",
                    ident.value
                ),
            ));
            return ControlFlow::Break(());
        }
        if is_forbidden_sql_ident(&ident.value) {
            self.violation = Some((
                "PREMIER_E303",
                format!(
                    "Direct SQL access to reserved internal/system identifier `{}` is forbidden",
                    ident.value
                ),
            ));
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }
}

impl SqlVisitor for SqlGuardVisitor {
    type Break = ();

    fn pre_visit_relation(&mut self, relation: &ObjectName) -> ControlFlow<Self::Break> {
        self.check_object_name(relation)
    }

    fn pre_visit_table_factor(
        &mut self,
        table_factor: &sqlparser::ast::TableFactor,
    ) -> ControlFlow<Self::Break> {
        if let sqlparser::ast::TableFactor::Table { name, .. } = table_factor {
            return self.check_object_name(name);
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &sqlparser::ast::Expr) -> ControlFlow<Self::Break> {
        match expr {
            sqlparser::ast::Expr::Identifier(ident) => self.check_ident(ident),
            sqlparser::ast::Expr::CompoundIdentifier(idents) => {
                for ident in idents {
                    self.check_ident(ident)?;
                }
                ControlFlow::Continue(())
            }
            sqlparser::ast::Expr::Function(func) => self.check_object_name(&func.name),
            _ => ControlFlow::Continue(()),
        }
    }

    fn pre_visit_statement(&mut self, stmt: &SqlStatement) -> ControlFlow<Self::Break> {
        match stmt {
            SqlStatement::Insert(ins) => {
                if let sqlparser::ast::TableObject::TableName(name) = &ins.table {
                    self.check_object_name(name)?;
                }
            }
            SqlStatement::CreateTable(ct) => {
                self.check_object_name(&ct.name)?;
            }
            SqlStatement::CreateIndex(ci) => {
                self.check_object_name(&ci.table_name)?;
                if let Some(ref idx_name) = ci.name {
                    self.check_object_name(idx_name)?;
                }
            }
            SqlStatement::Drop { names, .. } => {
                for name in names {
                    self.check_object_name(name)?;
                }
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }
}

/// Static SQL guard powered by `sqlparser 0.64.0` (`ADR-0017`, `PREMIER_E506` / `PREMIER_E303`).
/// Uses a strict AST statement **allowlist** (`SELECT`, `INSERT`, `UPDATE`, `DELETE`,
/// `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`) plus a full AST walk rejecting any normalized
/// `_premier_*`, `__cf_*`, or `sqlite_*` identifier regardless of quoting or schema prefix.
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

    let stmt = &stmts[0];
    let allowed = match stmt {
        SqlStatement::Query(_)
        | SqlStatement::Insert(_)
        | SqlStatement::Update(_)
        | SqlStatement::Delete(_)
        | SqlStatement::CreateTable(_)
        | SqlStatement::CreateIndex(_) => true,
        SqlStatement::Drop {
            object_type: ObjectType::Index,
            ..
        } => true,
        SqlStatement::Pragma { .. } => {
            return Err((
                "PREMIER_E506",
                "PRAGMA statements (including PRAGMA user_version / writable_schema) are forbidden in DO SQLite; use ctx.storage.kv.get(\"_premier:schema_watermark\")"
                    .into(),
            ));
        }
        SqlStatement::AttachDatabase { .. } => {
            return Err((
                "PREMIER_E506",
                "ATTACH DATABASE is forbidden in DO SQLite".into(),
            ));
        }
        _ => false,
    };

    if !allowed {
        return Err((
            "PREMIER_E506",
            format!(
                "SQL statement kind is outside the Repository allowlist (only SELECT/INSERT/UPDATE/DELETE/CREATE TABLE/CREATE|DROP INDEX are permitted): {stmt}"
            ),
        ));
    }

    let mut guard = SqlGuardVisitor { violation: None };
    let _ = stmt.visit(&mut guard);
    if let Some(err) = guard.violation {
        return Err(err);
    }

    Ok(())
}

/// The text of a string literal, or of a template literal without substitutions.
fn constant_string<'b>(expr: &'b Expression<'_>) -> Option<&'b str> {
    match expr {
        Expression::StringLiteral(s) => s.value.as_str(),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
            t.quasis.first()?.value.cooked?.as_str()
        }
        _ => None,
    }
}

/// Names the global object goes by.
const GLOBAL_OBJECTS: &[&str] = &["globalThis", "self", "window"];

/// Local bindings initialised from a global (`const M = Math`), by the path they stand for.
type Aliases = HashMap<SymbolId, String>;

fn symbol_of(scoping: &Scoping, id: &oxc_ast::ast::IdentifierReference<'_>) -> Option<SymbolId> {
    id.reference_id
        .get()
        .and_then(|r| scoping.get_reference(r).symbol_id())
}

/// Dotted path of `expr` from the global object (`Math.random`, `fetch`; empty for the global
/// object itself), seen through `globalThis.`/`self.` prefixes, constant computed keys and
/// local aliases. `None` when `expr` is not rooted at a global: a local of the same name is not.
fn global_chain(expr: &Expression<'_>, scoping: &Scoping, aliases: &Aliases) -> Option<String> {
    let member = |object: &Expression<'_>, prop: &str| {
        let base = global_chain(object, scoping, aliases)?;
        Some(match (base.is_empty(), GLOBAL_OBJECTS.contains(&prop)) {
            (true, true) => base,
            (true, false) => prop.to_owned(),
            (false, _) => format!("{base}.{prop}"),
        })
    };
    match expr {
        Expression::Identifier(id) => match symbol_of(scoping, id) {
            Some(sym) => aliases.get(&sym).cloned(),
            None if GLOBAL_OBJECTS.contains(&id.name.as_str()) => Some(String::new()),
            None => Some(id.name.as_str().to_owned()),
        },
        Expression::StaticMemberExpression(m) => member(&m.object, m.property.name.as_str()),
        Expression::ComputedMemberExpression(m) => {
            member(&m.object, constant_string(&m.expression)?)
        }
        Expression::ParenthesizedExpression(p) => global_chain(&p.expression, scoping, aliases),
        Expression::TSAsExpression(e) => global_chain(&e.expression, scoping, aliases),
        Expression::TSNonNullExpression(e) => global_chain(&e.expression, scoping, aliases),
        _ => None,
    }
}

/// Collects [`Aliases`] for the whole file, in source order so an alias of an alias resolves.
struct AliasCollector<'s> {
    scoping: &'s Scoping,
    aliases: Aliases,
}

impl<'a> Visit<'a> for AliasCollector<'_> {
    fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'a>) {
        if let Some(chain) = d
            .init
            .as_ref()
            .and_then(|init| global_chain(init, self.scoping, &self.aliases))
        {
            match &d.id {
                BindingPattern::BindingIdentifier(id) => {
                    if let Some(sym) = id.symbol_id.get() {
                        self.aliases.insert(sym, chain);
                    }
                }
                // `const { now } = Date; const { random: r } = Math;`
                BindingPattern::ObjectPattern(obj) => {
                    for prop in &obj.properties {
                        if let PropertyKey::StaticIdentifier(k) = &prop.key
                            && let BindingPattern::BindingIdentifier(bind) = &prop.value
                            && let Some(sym) = bind.symbol_id.get()
                        {
                            let path = if chain.is_empty() {
                                k.name.as_str().to_owned()
                            } else {
                                format!("{chain}.{}", k.name)
                            };
                            self.aliases.insert(sym, path);
                        }
                    }
                }
                _ => {}
            }
        }
        walk::walk_variable_declarator(self, d);
    }
}

/// A function that may be handed to `ctx.mutate`, which passes it the Cell's storage first.
#[derive(Clone, Copy)]
enum SqlFn<'b, 'a> {
    Arrow(&'b ArrowFunctionExpression<'a>),
    Function(&'b Function<'a>),
}

impl<'b, 'a> SqlFn<'b, 'a> {
    fn of(expr: &'b Expression<'a>) -> Option<Self> {
        match expr {
            Expression::ArrowFunctionExpression(a) => Some(Self::Arrow(a)),
            Expression::FunctionExpression(f) => Some(Self::Function(f)),
            _ => None,
        }
    }
}

/// Finds `<storage>.exec|run|get|all(<constant SQL>)` calls on one storage binding.
struct SqlCallFinder<'s> {
    scoping: &'s Scoping,
    storage: SymbolId,
    found: Vec<(Span, String)>,
}

impl<'a> Visit<'a> for SqlCallFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::StaticMemberExpression(m) = &call.callee
            && matches!(m.property.name.as_str(), "exec" | "run" | "get" | "all")
            && let Expression::Identifier(id) = &m.object
            && symbol_of(self.scoping, id) == Some(self.storage)
            && let Some(arg) = call.arguments.first().and_then(|a| a.as_expression())
            && let Some(sql) = constant_string(arg)
        {
            let quoted = arg.span();
            self.found
                .push((Span::new(quoted.start + 1, quoted.end - 1), sql.to_owned()));
        }
        walk::walk_call_expression(self, call);
    }
}

const MUTATING_METHODS: &[&str] = &[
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
    "delete",
    "clear",
    "add",
];

const UNCOMPILED_HOF_METHODS: &[&str] = &[
    "map",
    "forEach",
    "filter",
    "reduce",
    "reduceRight",
    "flatMap",
    "some",
    "every",
    "find",
    "findIndex",
];

enum JumpTarget {
    Loop,
    Switch,
    Label(String),
}

struct Tier1Visitor<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    durable_depth: usize,
    step_depth: usize,
    finally_depth: usize,
    /// Functions and classes entered inside the durable handler that have a `this` of their own.
    own_this_depth: usize,
    /// The durable handler itself, when it is a function expression.
    handler_fn: Option<Span>,
    /// Per enclosing `finally`: the loops, switches and labels opened inside it, which a jump may land on without leaving it.
    targets_since_finally: Vec<Vec<JumpTarget>>,
    durable_functions_found: usize,
    /// Context parameter name of the durable handler being visited.
    ctx_name: String,
    outer_mutable_symbols: HashSet<SymbolId>,
    outer_const_symbols: HashSet<SymbolId>,
    durable_local_symbols: HashSet<SymbolId>,
    step_tainted_symbols: HashSet<SymbolId>,
    aliases: Aliases,
    /// Top-level functions, and function members of top-level object literals (by member name;
    /// empty for the binding itself).
    sql_fns: HashMap<(SymbolId, String), SqlFn<'a, 'a>>,
    /// Start offsets of SQL texts already validated: a shared callback is reported once.
    sql_checked: HashSet<u32>,
    diagnostics: Vec<PremierDiagnostic>,
}

impl<'a> Tier1Visitor<'a> {
    fn in_durable_orchestrator(&self) -> bool {
        self.durable_depth > 0 && self.step_depth == 0
    }

    fn in_step_inside_durable(&self) -> bool {
        self.durable_depth > 0 && self.step_depth > 0
    }

    fn enter_target(&mut self, target: JumpTarget) {
        if let Some(targets) = self.targets_since_finally.last_mut() {
            targets.push(target);
        }
    }

    fn leave_target(&mut self) {
        if let Some(targets) = self.targets_since_finally.last_mut() {
            targets.pop();
        }
    }

    /// A `break` or `continue` leaves the innermost `finally` unless what it lands on was opened inside it.
    fn leaves_finally(&self, label: Option<&str>, is_continue: bool) -> bool {
        let Some(targets) = self.targets_since_finally.last() else {
            return false;
        };
        !targets.iter().any(|t| match (label, t) {
            (Some(l), JumpTarget::Label(name)) => l == name,
            (None, JumpTarget::Loop) => true,
            (None, JumpTarget::Switch) => !is_continue,
            _ => false,
        })
    }

    fn push_error(
        &mut self,
        code: &'static str,
        span: Span,
        msg: impl Into<String>,
        fix: Option<&str>,
    ) {
        self.diagnostics.push(PremierDiagnostic {
            code: code.to_owned(),
            severity: DiagnosticSeverity::Error,
            message: msg.into(),
            start: self.line_index.line_col(self.source, span.start),
            end: self.line_index.line_col(self.source, span.end),
            suggested_fix: fix.map(str::to_owned),
        });
    }

    fn collect_outer_symbols(&mut self, program: &Program<'a>) {
        for stmt in &program.body {
            let vd = match stmt {
                Statement::VariableDeclaration(vd) => Some(vd.as_ref()),
                Statement::ExportDeclaration(exp) => match &exp.declaration {
                    oxc_ast::ast::Declaration::VariableDeclaration(vd) => Some(vd.as_ref()),
                    _ => None,
                },
                _ => None,
            };
            if let Some(vd) = vd {
                match vd.kind {
                    VariableDeclarationKind::Let | VariableDeclarationKind::Var => {
                        for decl in &vd.declarations {
                            Self::collect_binding_symbols(
                                &decl.id,
                                &mut self.outer_mutable_symbols,
                            );
                        }
                    }
                    VariableDeclarationKind::Const => {
                        for decl in &vd.declarations {
                            Self::collect_binding_symbols(&decl.id, &mut self.outer_const_symbols);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn collect_sql_fns(&mut self, program: &'a Program<'a>) {
        for stmt in &program.body {
            let (func, vars) = match stmt {
                Statement::FunctionDeclaration(f) => (Some(f.as_ref()), None),
                Statement::VariableDeclaration(vd) => (None, Some(vd.as_ref())),
                Statement::ExportDeclaration(exp) => match &exp.declaration {
                    Declaration::FunctionDeclaration(f) => (Some(f.as_ref()), None),
                    Declaration::VariableDeclaration(vd) => (None, Some(vd.as_ref())),
                    _ => (None, None),
                },
                _ => (None, None),
            };
            if let Some(f) = func
                && let Some(sym) = f.id.as_ref().and_then(|id| id.symbol_id.get())
            {
                self.sql_fns
                    .insert((sym, String::new()), SqlFn::Function(f));
            }
            for d in vars.iter().flat_map(|vd| &vd.declarations) {
                let (BindingPattern::BindingIdentifier(id), Some(init)) = (&d.id, &d.init) else {
                    continue;
                };
                let Some(sym) = id.symbol_id.get() else {
                    continue;
                };
                if let Some(f) = SqlFn::of(init) {
                    self.sql_fns.insert((sym, String::new()), f);
                } else if let Expression::ObjectExpression(obj) = init {
                    for prop in &obj.properties {
                        let (key, f) = match prop {
                            ObjectPropertyKind::ObjectProperty(p) => (&p.key, SqlFn::of(&p.value)),
                            ObjectPropertyKind::MethodProperty(m) => {
                                (&m.key, Some(SqlFn::Function(&m.value)))
                            }
                            ObjectPropertyKind::SpreadProperty(_) => continue,
                        };
                        if let (PropertyKey::StaticIdentifier(k), Some(f)) = (key, f) {
                            self.sql_fns.insert((sym, k.name.as_str().to_owned()), f);
                        }
                    }
                }
            }
        }
    }

    /// Validate the constant SQL a `ctx.mutate` callback runs on its storage parameter. Seen:
    /// an inline function, and a function or object-literal member declared at the top of this
    /// file. SQL that is not a constant, and callbacks from other files, are not checked.
    fn check_mutate_sql(&mut self, callback: &Argument<'a>) {
        let local = |id, member: &str| {
            let sym = symbol_of(self.scoping, id)?;
            self.sql_fns.get(&(sym, member.to_owned())).copied()
        };
        let f = match callback {
            Argument::ArrowFunctionExpression(a) => Some(SqlFn::Arrow(a)),
            Argument::FunctionExpression(f) => Some(SqlFn::Function(f)),
            Argument::Identifier(id) => local(id, ""),
            Argument::StaticMemberExpression(m) => match &m.object {
                Expression::Identifier(id) => local(id, m.property.name.as_str()),
                _ => None,
            },
            _ => None,
        };
        let Some(f) = f else { return };
        let params = match f {
            SqlFn::Arrow(a) => &a.params,
            SqlFn::Function(f) => &f.params,
        };
        let Some(BindingPattern::BindingIdentifier(storage)) =
            params.items.first().map(|p| &p.pattern)
        else {
            return;
        };
        let Some(storage) = storage.symbol_id.get() else {
            return;
        };
        let mut finder = SqlCallFinder {
            scoping: self.scoping,
            storage,
            found: Vec::new(),
        };
        match f {
            SqlFn::Arrow(a) => finder.visit_arrow_function_expression(a),
            SqlFn::Function(f) => {
                if let Some(body) = &f.body {
                    finder.visit_function_body(body);
                }
            }
        }
        for (span, sql) in finder.found {
            if self.sql_checked.insert(span.start)
                && let Err((code, message)) = validate_sqlite_query(&sql)
            {
                self.push_error(
                    code,
                    span,
                    message,
                    Some("Run one SELECT/INSERT/UPDATE/DELETE/CREATE TABLE/CREATE INDEX/DROP INDEX statement on your own tables"),
                );
            }
        }
    }

    fn is_step_tainted(&self, sym: SymbolId) -> bool {
        self.durable_local_symbols.contains(&sym) || self.step_tainted_symbols.contains(&sym)
    }

    fn collect_binding_symbols(pat: &BindingPattern<'_>, out: &mut HashSet<SymbolId>) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                if let Some(sym) = id.symbol_id.get() {
                    out.insert(sym);
                }
            }
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    Self::collect_binding_symbols(&prop.value, out);
                }
                if let Some(rest) = &obj.rest {
                    Self::collect_binding_symbols(&rest.argument, out);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in &arr.elements {
                    if let Some(inner) = elem.as_binding_pattern() {
                        Self::collect_binding_symbols(inner, out);
                    }
                }
                if let Some(rest) = &arr.rest {
                    Self::collect_binding_symbols(&rest.argument, out);
                }
            }
            BindingPattern::AssignmentPattern(assign) => {
                Self::collect_binding_symbols(&assign.left, out);
            }
        }
    }

    fn is_ctx_step_call(&self, call: &CallExpression<'_>) -> bool {
        matches!(
            &call.callee,
            Expression::StaticMemberExpression(m)
                if m.property.name == "step"
                    && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name.as_str())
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

    fn root_identifier<'b>(
        expr: &'b Expression<'b>,
    ) -> Option<&'b oxc_ast::ast::IdentifierReference<'b>> {
        match expr {
            Expression::Identifier(id) => Some(id),
            Expression::StaticMemberExpression(m) => Self::root_identifier(&m.object),
            Expression::ComputedMemberExpression(m) => Self::root_identifier(&m.object),
            _ => None,
        }
    }

    fn assignment_root_symbol(&self, target: &AssignmentTarget<'_>) -> Option<(SymbolId, String)> {
        match target {
            AssignmentTarget::AssignmentTargetIdentifier(id) => {
                let sym = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, id.name.as_str().to_owned()))
            }
            AssignmentTarget::StaticMemberExpression(m) => {
                let root = Self::root_identifier(&m.object)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            AssignmentTarget::ComputedMemberExpression(m) => {
                let root = Self::root_identifier(&m.object)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            _ => None,
        }
    }

    fn expr_contains_ctx_await(&self, expr: &Expression<'_>) -> bool {
        struct CtxAwaitFinder<'c> {
            ctx_name: &'c str,
            found: bool,
        }
        impl<'a> Visit<'a> for CtxAwaitFinder<'_> {
            fn visit_await_expression(&mut self, expr: &oxc_ast::ast::AwaitExpression<'a>) {
                if let Expression::CallExpression(call) = &expr.argument
                    && let Expression::StaticMemberExpression(m) = &call.callee
                    && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name)
                {
                    self.found = true;
                    return;
                }
                walk::walk_await_expression(self, expr);
            }
        }
        let mut finder = CtxAwaitFinder {
            ctx_name: &self.ctx_name,
            found: false,
        };
        finder.visit_expression(expr);
        finder.found
    }

    fn check_nondet_chain(&mut self, chain: &str, span: Span) {
        match chain {
            "Date" | "Date.now" | "performance.now" => {
                self.push_error(
                    "PREMIER_E243",
                    span,
                    format!("Ambient non-deterministic `{chain}()` is forbidden inside `premier.durable`"),
                    Some("Replace with `await ctx.now()`"),
                );
            }
            "Math.random" => {
                self.push_error(
                    "PREMIER_E243",
                    span,
                    "Ambient non-deterministic `Math.random()` is forbidden inside `premier.durable`",
                    Some("Replace with `ctx.random()`"),
                );
            }
            "crypto.randomUUID" => {
                self.push_error(
                    "PREMIER_E243",
                    span,
                    "Ambient non-deterministic `crypto.randomUUID()` is forbidden inside `premier.durable`",
                    Some("Replace with `ctx.uuid()`"),
                );
            }
            "Promise.race" | "Promise.any" => {
                self.push_error(
                    "PREMIER_E221",
                    span,
                    format!("Non-deterministic `{chain}()` is forbidden inside `premier.durable`"),
                    Some("Use `await ctx.race([...])` for deterministic replay-safe racing"),
                );
            }
            _ => {}
        }
    }
}

impl<'a> Visit<'a> for Tier1Visitor<'a> {
    fn visit_program(&mut self, program: &Program<'a>) {
        walk::walk_program(self, program);
    }

    fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
        if self.in_durable_orchestrator() {
            for d in &decl.declarations {
                Self::collect_binding_symbols(&d.id, &mut self.durable_local_symbols);
            }
        }
        if self.in_step_inside_durable() {
            // Propagate taint for step-local aliases: `const ref = outerDurableVar;`
            for d in &decl.declarations {
                if let Some(init) = &d.init
                    && let Some(root) = Self::root_identifier(init)
                    && let Some(ref_id) = root.reference_id.get()
                    && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                    && self.is_step_tainted(sym)
                {
                    Self::collect_binding_symbols(&d.id, &mut self.step_tainted_symbols);
                }
            }
        }
        walk::walk_variable_declaration(self, decl);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        if self.in_durable_orchestrator()
            && let Some(ref_id) = id.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
            && self.outer_mutable_symbols.contains(&sym)
        {
            self.push_error(
                "PREMIER_E202",
                id.span,
                format!(
                    "Mutable module-level binding `{}` cannot be captured inside `premier.durable`; isolate state is wiped across evictions",
                    id.name
                ),
                Some("Move mutable state into durable local variables or Cell SQLite storage"),
            );
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_premier_durable_call(call) {
            self.durable_functions_found += 1;
            self.durable_depth += 1;
            let saved_locals = std::mem::take(&mut self.durable_local_symbols);
            let saved_ctx = match durable_ctx_name(call) {
                Ok(name) => std::mem::replace(&mut self.ctx_name, name.to_owned()),
                Err(span) => {
                    self.push_error(
                        "PREMIER_E107",
                        span,
                        "The context parameter of a `premier.durable` handler cannot be destructured: durable operations are recognised as calls on the context identifier",
                        Some("Name the parameter and call through it: `async (ctx, input) => { await ctx.step(...) }`"),
                    );
                    self.ctx_name.clone()
                }
            };
            let saved_this = (std::mem::take(&mut self.own_this_depth), self.handler_fn);
            for arg in &call.arguments {
                let params = match arg {
                    Argument::ArrowFunctionExpression(arrow) => Some(&arrow.params),
                    Argument::FunctionExpression(func) => {
                        self.handler_fn = Some(func.span);
                        Some(&func.params)
                    }
                    _ => None,
                };
                for p in params.iter().flat_map(|p| &p.items) {
                    Self::collect_binding_symbols(&p.pattern, &mut self.durable_local_symbols);
                }
                self.visit_argument(arg);
            }
            (self.own_this_depth, self.handler_fn) = saved_this;
            self.ctx_name = saved_ctx;
            self.durable_local_symbols = saved_locals;
            self.durable_depth -= 1;
            return;
        }

        if self.in_durable_orchestrator() && self.is_ctx_step_call(call) {
            self.step_depth += 1;
            let saved_tainted = std::mem::take(&mut self.step_tainted_symbols);
            for arg in &call.arguments {
                self.visit_argument(arg);
            }
            self.step_tainted_symbols = saved_tainted;
            self.step_depth -= 1;
            return;
        }

        // E202: Mutating module-level `const` container (e.g. `const cache = new Map(); cache.set(...)`) inside durable scope
        if self.durable_depth > 0
            && let Expression::StaticMemberExpression(m) = &call.callee
            && MUTATING_METHODS.contains(&m.property.name.as_str())
            && let Some(root) = Self::root_identifier(&m.object)
            && let Some(ref_id) = root.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
            && self.outer_const_symbols.contains(&sym)
        {
            self.push_error(
                "PREMIER_E202",
                call.span,
                format!(
                    "Mutating module-level `const {}` via `.{}()` inside `premier.durable` breaks eviction safety",
                    root.name, m.property.name
                ),
                Some("Move mutable container state into durable locals or Cell SQLite storage"),
            );
        }

        // E231: Mutating outer durable local (or step-local alias!) inside ctx.step(...)
        if self.in_step_inside_durable()
            && let Expression::StaticMemberExpression(m) = &call.callee
        {
            if MUTATING_METHODS.contains(&m.property.name.as_str())
                && let Some(root) = Self::root_identifier(&m.object)
                && let Some(ref_id) = root.reference_id.get()
                && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                && self.is_step_tainted(sym)
            {
                self.push_error(
                    "PREMIER_E231",
                    call.span,
                    format!(
                        "Mutating outer durable variable `{}` via `.{}()` inside `ctx.step` causes replay divergence",
                        root.name, m.property.name
                    ),
                    Some("Return the updated value from `ctx.step` instead of mutating outer durable bindings"),
                );
            } else if matches!(
                global_chain(&call.callee, self.scoping, &self.aliases).as_deref(),
                Some(
                    "Object.assign"
                        | "Object.defineProperty"
                        | "Reflect.set"
                        | "Reflect.deleteProperty"
                )
            ) && let Some(first_arg) =
                call.arguments.first().and_then(|a| a.as_expression())
                && let Some(root) = Self::root_identifier(first_arg)
                && let Some(ref_id) = root.reference_id.get()
                && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
                && self.is_step_tainted(sym)
            {
                self.push_error(
                    "PREMIER_E231",
                    call.span,
                    format!(
                        "Mutating outer durable variable `{}` inside `ctx.step` causes replay divergence",
                        root.name
                    ),
                    Some("Return a new value from `ctx.step` instead"),
                );
            }
        }

        if self.in_durable_orchestrator() {
            if let Expression::StaticMemberExpression(m) = &call.callee
                && m.property.name == "mutate"
                && matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name.as_str())
                && let Some(callback) = call.arguments.get(1)
            {
                self.check_mutate_sql(callback);
            }

            // E240 / E221 / E243 on calls of a global, however it is spelled
            if let Some(chain) = global_chain(&call.callee, self.scoping, &self.aliases) {
                match chain.as_str() {
                    "eval" => {
                        self.push_error(
                            "PREMIER_E240",
                            call.span,
                            "Dynamic `eval()` is forbidden inside `premier.durable` scopes",
                            Some("Remove eval() or isolate dynamic evaluation inside an untrusted container/executor"),
                        );
                    }
                    "setTimeout" | "setInterval" | "queueMicrotask" => {
                        self.push_error(
                            "PREMIER_E221",
                            call.span,
                            format!(
                                "Unmanaged timer `{chain}` is forbidden inside `premier.durable` scopes"
                            ),
                            Some("Use `await ctx.sleep(ms)` for durable, hibernation-safe timers"),
                        );
                    }
                    "fetch" => {
                        self.push_error(
                            "PREMIER_E221",
                            call.span,
                            "Direct `fetch()` inside `premier.durable` must be wrapped in `ctx.step(...)` for idempotent checkpointing",
                            Some("Wrap network I/O in `await ctx.step(\"fetch\", async () => fetch(...))`"),
                        );
                    }
                    _ => self.check_nondet_chain(&chain, call.span),
                }
            }

            // E202: Uncompiled higher-order array methods containing `await ctx.*`
            if let Expression::StaticMemberExpression(m) = &call.callee
                && UNCOMPILED_HOF_METHODS.contains(&m.property.name.as_str())
                && !matches!(&m.object, Expression::Identifier(id) if id.name == self.ctx_name.as_str())
            {
                for arg in &call.arguments {
                    if let Some(expr) = arg.as_expression()
                        && matches!(
                            expr,
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                        && self.expr_contains_ctx_await(expr)
                    {
                        self.push_error(
                            "PREMIER_E202",
                            call.span,
                            format!(
                                "Higher-order `.{}()` callback cannot suspend on `ctx.*`; closures passed to array helpers are not CPS-lowered",
                                m.property.name
                            ),
                            Some("Use `await ctx.map(items, (item) => ctx.step(\"label\", () => work(item)))` (one operation per item) or a `for (const item of items)` loop"),
                        );
                    }
                }
            }
        }

        walk::walk_call_expression(self, call);
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        if self.in_step_inside_durable()
            && let Some((sym, name)) = self.assignment_root_symbol(&expr.left)
            && self.is_step_tainted(sym)
        {
            self.push_error(
                "PREMIER_E231",
                expr.span,
                format!(
                    "Assigning to outer durable variable `{name}` inside `ctx.step` causes replay divergence"
                ),
                Some("Return the computed value from `ctx.step` and assign it in the orchestrator"),
            );
        } else if self.durable_depth > 0
            && let Some((sym, name)) = self.assignment_root_symbol(&expr.left)
            && self.outer_const_symbols.contains(&sym)
        {
            self.push_error(
                "PREMIER_E202",
                expr.span,
                format!(
                    "Mutating property on module-level `const {name}` inside `premier.durable` breaks eviction safety"
                ),
                Some("Move mutable state into durable locals or Cell SQLite storage"),
            );
        }
        walk::walk_assignment_expression(self, expr);
    }

    fn visit_update_expression(&mut self, expr: &UpdateExpression<'a>) {
        if self.in_step_inside_durable() {
            let root_sym = match &expr.argument {
                oxc_ast::ast::SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .map(|s| (s, id.name.as_str().to_owned())),
                oxc_ast::ast::SimpleAssignmentTarget::StaticMemberExpression(m) => {
                    Self::root_identifier(&m.object).and_then(|root| {
                        root.reference_id
                            .get()
                            .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            .map(|s| (s, root.name.as_str().to_owned()))
                    })
                }
                oxc_ast::ast::SimpleAssignmentTarget::ComputedMemberExpression(m) => {
                    Self::root_identifier(&m.object).and_then(|root| {
                        root.reference_id
                            .get()
                            .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            .map(|s| (s, root.name.as_str().to_owned()))
                    })
                }
                _ => None,
            };
            if let Some((sym, name)) = root_sym
                && self.durable_local_symbols.contains(&sym)
            {
                self.push_error(
                    "PREMIER_E231",
                    expr.span,
                    format!(
                        "Updating outer durable variable `{name}` inside `ctx.step` causes replay divergence"
                    ),
                    Some("Return the updated value from `ctx.step` instead"),
                );
            }
        }
        walk::walk_update_expression(self, expr);
    }

    fn visit_unary_expression(&mut self, expr: &UnaryExpression<'a>) {
        if self.in_step_inside_durable()
            && expr.operator == UnaryOperator::Delete
            && let Some(root) = Self::root_identifier(&expr.argument)
            && let Some(ref_id) = root.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
            && self.durable_local_symbols.contains(&sym)
        {
            self.push_error(
                "PREMIER_E231",
                expr.span,
                format!(
                    "Deleting property on outer durable variable `{}` inside `ctx.step` causes replay divergence",
                    root.name
                ),
                Some("Return a cloned object without the property from `ctx.step`"),
            );
        }
        walk::walk_unary_expression(self, expr);
    }

    fn visit_new_expression(&mut self, expr: &NewExpression<'a>) {
        if self.in_durable_orchestrator()
            && let Some(chain) = global_chain(&expr.callee, self.scoping, &self.aliases)
        {
            if chain == "Function" {
                self.push_error(
                    "PREMIER_E240",
                    expr.span,
                    "Dynamic `new Function(...)` is forbidden inside `premier.durable` scopes",
                    None,
                );
            } else if chain == "Date" && expr.arguments.is_empty() {
                self.push_error(
                    "PREMIER_E243",
                    expr.span,
                    "Ambient `new Date()` is forbidden inside `premier.durable`",
                    Some("Use `new Date(await ctx.now())`"),
                );
            }
        }
        walk::walk_new_expression(self, expr);
    }

    fn visit_member_expression(&mut self, expr: &MemberExpression<'a>) {
        if self.in_durable_orchestrator()
            && let MemberExpression::StaticMemberExpression(m) = expr
            && m.property.name == "sql"
            && let Some(chain) = Self::static_member_chain(&m.object)
            && chain.strip_suffix(".storage") == Some(self.ctx_name.as_str())
        {
            self.push_error(
                "PREMIER_E303",
                m.span,
                "Raw `ctx.storage.sql` is forbidden inside `premier.durable`; use typed Repository `ctx.mutate(...)`",
                Some("Move query into a typed Drizzle Repository and call via `ctx.mutate(...)`"),
            );
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_function(&mut self, func: &Function<'a>, flags: ScopeFlags) {
        let own_this = self.durable_depth > 0 && self.handler_fn != Some(func.span);
        self.own_this_depth += usize::from(own_this);
        // A `return` in a function made inside a `finally` leaves that function, not the block.
        let saved_finally = std::mem::take(&mut self.finally_depth);
        walk::walk_function(self, func, flags);
        self.finally_depth = saved_finally;
        self.own_this_depth -= usize::from(own_this);
    }

    fn visit_this_expression(&mut self, expr: &oxc_ast::ast::ThisExpression) {
        // In a step callback too, unless a function or class in between has its own `this`: an
        // arrow there would see the compiled workflow object, not what the source sees.
        if self.in_durable_orchestrator() || (self.durable_depth > 0 && self.own_this_depth == 0) {
            self.push_error(
                "PREMIER_E204",
                expr.span,
                "`this` is forbidden inside `premier.durable` orchestrator scopes",
                Some("Pass explicit Storable parameters instead of class `this`"),
            );
        }
    }

    fn visit_for_in_statement(&mut self, stmt: &ForInStatement<'a>) {
        if self.in_durable_orchestrator() {
            self.push_error(
                "PREMIER_E221",
                stmt.span,
                "`for..in` enumeration order is prototype-sensitive and forbidden inside `premier.durable`",
                Some("Replace with `for (const key of Object.keys(obj).sort())`"),
            );
        }
        self.enter_target(JumpTarget::Loop);
        walk::walk_for_in_statement(self, stmt);
        self.leave_target();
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
        self.enter_target(JumpTarget::Loop);
        walk::walk_for_of_statement(self, stmt);
        self.leave_target();
    }

    fn visit_for_statement(&mut self, stmt: &oxc_ast::ast::ForStatement<'a>) {
        self.enter_target(JumpTarget::Loop);
        walk::walk_for_statement(self, stmt);
        self.leave_target();
    }

    fn visit_while_statement(&mut self, stmt: &oxc_ast::ast::WhileStatement<'a>) {
        self.enter_target(JumpTarget::Loop);
        walk::walk_while_statement(self, stmt);
        self.leave_target();
    }

    fn visit_do_while_statement(&mut self, stmt: &oxc_ast::ast::DoWhileStatement<'a>) {
        self.enter_target(JumpTarget::Loop);
        walk::walk_do_while_statement(self, stmt);
        self.leave_target();
    }

    fn visit_switch_statement(&mut self, stmt: &oxc_ast::ast::SwitchStatement<'a>) {
        self.enter_target(JumpTarget::Switch);
        walk::walk_switch_statement(self, stmt);
        self.leave_target();
    }

    fn visit_labeled_statement(&mut self, stmt: &oxc_ast::ast::LabeledStatement<'a>) {
        self.enter_target(JumpTarget::Label(stmt.label.name.to_string()));
        walk::walk_labeled_statement(self, stmt);
        self.leave_target();
    }

    fn visit_try_statement(&mut self, stmt: &TryStatement<'a>) {
        self.visit_block_statement(&stmt.block);
        if let Some(handler) = &stmt.handler {
            self.visit_catch_clause(handler);
        }
        if let Some(finalizer) = &stmt.finalizer {
            if self.in_durable_orchestrator() {
                self.finally_depth += 1;
                self.targets_since_finally.push(Vec::new());
                self.visit_block_statement(finalizer);
                self.targets_since_finally.pop();
                self.finally_depth -= 1;
            } else {
                self.visit_block_statement(finalizer);
            }
        }
    }

    fn visit_return_statement(&mut self, stmt: &ReturnStatement<'a>) {
        if self.in_durable_orchestrator() && self.finally_depth > 0 {
            self.push_error(
                "PREMIER_E231",
                stmt.span,
                "Abrupt `return` inside a durable `finally` block silently swallows active exceptions/cancellations",
                Some("Move `return` outside the `finally` block so Saga rollback semantics remain intact"),
            );
        }
        walk::walk_return_statement(self, stmt);
    }

    fn visit_break_statement(&mut self, stmt: &BreakStatement<'a>) {
        if self.in_durable_orchestrator()
            && self.finally_depth > 0
            && self.leaves_finally(stmt.label.as_ref().map(|l| l.name.as_str()), false)
        {
            self.push_error(
                "PREMIER_E231",
                stmt.span,
                "Abrupt `break` escaping a durable `finally` block silently swallows active exceptions/cancellations",
                Some("Set a flag in `finally` and `break` after the `try/finally` statement"),
            );
        }
        walk::walk_break_statement(self, stmt);
    }

    fn visit_continue_statement(&mut self, stmt: &ContinueStatement<'a>) {
        if self.in_durable_orchestrator()
            && self.finally_depth > 0
            && self.leaves_finally(stmt.label.as_ref().map(|l| l.name.as_str()), true)
        {
            self.push_error(
                "PREMIER_E231",
                stmt.span,
                "Abrupt `continue` escaping a durable `finally` block silently swallows active exceptions/cancellations",
                Some("Set a flag in `finally` and `continue` after the `try/finally` statement"),
            );
        }
        walk::walk_continue_statement(self, stmt);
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
        let extends_rpc_target = class.heritage.as_ref().is_some_and(
            |h| matches!(&h.expression, Expression::Identifier(id) if id.name == "RpcTarget"),
        );
        if extends_rpc_target {
            for elem in &class.body.body {
                match elem {
                    ClassElement::MethodDefinition(m)
                        if matches!(
                            m.accessibility,
                            Some(
                                oxc_ast::ast::TSAccessibility::Private
                                    | oxc_ast::ast::TSAccessibility::Protected
                            )
                        ) =>
                    {
                        self.push_error(
                            "PREMIER_E304",
                            m.span,
                            "TypeScript `private`/`protected` methods on `RpcTarget` are erased at runtime and callable over RPC",
                            Some("Use JS native `#privateMethod()` syntax instead"),
                        );
                    }
                    ClassElement::PropertyDefinition(p)
                        if matches!(
                            p.accessibility,
                            Some(
                                oxc_ast::ast::TSAccessibility::Private
                                    | oxc_ast::ast::TSAccessibility::Protected
                            )
                        ) =>
                    {
                        self.push_error(
                            "PREMIER_E304",
                            p.span,
                            "TypeScript `private`/`protected` fields on `RpcTarget` are erased at runtime",
                            Some("Use JS native `#privateField` syntax instead"),
                        );
                    }
                    _ => {}
                }
            }
        }
        let own_this = self.durable_depth > 0;
        self.own_this_depth += usize::from(own_this);
        walk::walk_class(self, class);
        self.own_this_depth -= usize::from(own_this);
    }

    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        // An arrow function made inside a `finally` has its own return scope (the handler itself
        // is entered with the depth at zero).
        let saved_finally = std::mem::take(&mut self.finally_depth);
        match &arrow.body {
            ArrowFunctionBody::FunctionBody(body) => self.visit_function_body(body),
            other => {
                if let Some(expr) = other.as_expression() {
                    self.visit_expression(expr);
                }
            }
        }
        self.finally_depth = saved_finally;
    }

    fn visit_function_body(&mut self, body: &FunctionBody<'a>) {
        walk::walk_function_body(self, body);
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
        assert_eq!(
            idx.line_col(src, pos_b),
            LineCol {
                line: 1,
                col_utf16: 0
            }
        );
        let after_emoji = (src.find("';").unwrap()) as u32;
        assert_eq!(
            idx.line_col(src, after_emoji),
            LineCol {
                line: 0,
                col_utf16: 13
            }
        );
    }

    #[test]
    fn line_index_skips_a_byte_order_mark_and_ends_a_line_at_a_lone_carriage_return() {
        let at = |src: &str, needle: &str| {
            let pos = src.find(needle).unwrap() as u32;
            let LineCol { line, col_utf16 } = LineIndex::new(src).line_col(src, pos);
            (line, col_utf16)
        };
        assert_eq!(at("\u{feff}const a = 1;", "a"), (0, 6));
        for src in [
            "x;\ry;\rconst b = 1;",
            "x;\r\ny;\r\nconst b = 1;",
            "x;\ny;\nconst b = 1;",
        ] {
            assert_eq!(at(src, "b"), (2, 6), "{src:?}");
        }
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
        assert!(
            res.parse_errors.is_empty(),
            "parse errors: {:?}",
            res.parse_errors
        );
        assert_eq!(res.durable_functions_found, 1);

        let codes: Vec<&str> = res.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"PREMIER_E304"), "missing E304: {codes:?}");
        assert!(codes.contains(&"PREMIER_E303"), "missing E303: {codes:?}");
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E243").count(),
            3,
            "expected exactly 3 E243 outside ctx.step: {codes:?}"
        );
    }

    #[test]
    fn tier1_enforces_replay_safety_triad_e202_e221_e231_and_aliases() {
        let src = r#"
        let globalCounter = 0;
        export const wf = premier.durable({ name: "triad" }, async (ctx, items: string[]) => {
            globalCounter++;
            const rng = Math.random;
            const { now } = Date;
            const r = rng() + now();
            for (const k in items) { void k; }
            setTimeout(() => {}, 10);
            const acc: number[] = [];
            await ctx.step("bad-mutate", async () => {
                acc.push(1);
                return 1;
            });
            await items.map(async (item) => await ctx.step("hof", async () => item));
            try {
                return r;
            } finally {
                return 999;
            }
        });
        "#;
        let res = check_typescript_source("triad.ts", src);
        assert!(res.parse_errors.is_empty(), "{:?}", res.parse_errors);
        let codes: Vec<&str> = res.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(
            codes.contains(&"PREMIER_E202"),
            "expected E202 (mutable outer + HOF): {codes:?}"
        );
        assert!(
            codes.contains(&"PREMIER_E221"),
            "expected E221 (for..in + setTimeout): {codes:?}"
        );
        assert!(
            codes.contains(&"PREMIER_E231"),
            "expected E231 (step mutation + return in finally): {codes:?}"
        );
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E243").count(),
            2,
            "expected aliased Math.random and Date.now to trigger E243: {codes:?}"
        );
    }

    #[test]
    fn sqlparser_allowlist_blocks_all_bypass_vectors() {
        // Quoted, bracketed, schema-qualified, and mixed-case internal tables
        for bypass in [
            "SELECT * FROM main.\"_PREMIER_executions\"",
            "SELECT * FROM [_premier_executions]",
            "SELECT * FROM `_premier_steps`",
            "SELECT * FROM sqlite_master",
            "SELECT * FROM sqlite_schema",
            "SELECT * FROM __cf_KV",
            "WITH x AS (SELECT * FROM main.\"_premier_steps\") SELECT * FROM x",
        ] {
            let err = validate_sqlite_query(bypass).expect_err(&format!("must reject: {bypass}"));
            assert_eq!(
                err.0, "PREMIER_E303",
                "expected E303 for {bypass}, got {err:?}"
            );
        }

        // Disallowed statements (PRAGMA, pragma_* TVFs, ATTACH, VACUUM, TRIGGER, DROP TABLE, ALTER, stacked)
        for bad_stmt in [
            "PRAGMA user_version = 42",
            "PRAGMA main.user_version = 42",
            "PRAGMA writable_schema = ON",
            "SELECT * FROM pragma_table_list",
            "SELECT * FROM pragma_table_info('_premier_steps')",
            "SELECT * FROM pragma_integrity_check",
            "ATTACH DATABASE ':memory:' AS aux",
            "VACUUM",
            "CREATE TEMP TRIGGER t AFTER INSERT ON users BEGIN DELETE FROM users; END",
            "DROP TABLE users",
            "ALTER TABLE users ADD COLUMN evil TEXT",
            "SELECT 1; DROP TABLE users;",
        ] {
            let err =
                validate_sqlite_query(bad_stmt).expect_err(&format!("must reject: {bad_stmt}"));
            assert_eq!(
                err.0, "PREMIER_E506",
                "expected E506 for {bad_stmt}, got {err:?}"
            );
        }

        // Clean application queries still pass
        for ok_stmt in [
            "INSERT OR REPLACE INTO refunds (id, amount) VALUES (?, ?)",
            "INSERT OR IGNORE INTO refunds (id, amount) VALUES (?1, ?2)",
            "INSERT INTO refunds (id, amount) VALUES (:id, :amount) ON CONFLICT(id) DO UPDATE SET amount = excluded.amount",
            "INSERT INTO refunds (id) VALUES (?) RETURNING id",
            "SELECT r.id, COUNT(*) AS n FROM refunds r LEFT JOIN orders o ON o.id = r.order_id WHERE r.amount > ? GROUP BY r.id HAVING n > 1 ORDER BY n DESC LIMIT 10 OFFSET 5",
            "SELECT json_extract(body, '$.id') FROM refunds WHERE id IN (SELECT id FROM orders)",
            "WITH recent AS (SELECT id FROM refunds ORDER BY created_at DESC LIMIT 5) SELECT id FROM recent",
            "CREATE TABLE IF NOT EXISTS refunds (id TEXT PRIMARY KEY, amount INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP) STRICT",
            "CREATE TABLE IF NOT EXISTS pairs (a TEXT, b TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID",
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id) WHERE order_id IS NOT NULL",
            "SELECT id, amount FROM refunds WHERE tenant_id = ?",
            "INSERT INTO refunds (id, amount) VALUES (?, ?)",
            "UPDATE refunds SET status = 'approved' WHERE id = ?",
            "DELETE FROM refunds WHERE id = ?",
            "CREATE TABLE IF NOT EXISTS refunds (id TEXT PRIMARY KEY, amount INTEGER)",
            "CREATE INDEX IF NOT EXISTS idx_refunds_tenant ON refunds(tenant_id)",
            "DROP INDEX IF EXISTS idx_refunds_tenant",
        ] {
            assert!(
                validate_sqlite_query(ok_stmt).is_ok(),
                "expected valid query to pass: {ok_stmt} -> {:?}",
                validate_sqlite_query(ok_stmt)
            );
        }
    }
}
