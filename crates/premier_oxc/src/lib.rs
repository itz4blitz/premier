// SPDX-License-Identifier: MIT OR Apache-2.0
//! Lock-step Oxc `0.162.x` frontend, UTF-8/UTF-16 `LineIndex`, `sqlparser 0.64.0` AST-allowlist
//! static SQL guard, and Tier-1 `<5 ms` Premier diagnostics (`ADR-0002`, `ADR-0004`, `ADR-0017`).

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrowFunctionExpression, AssignmentExpression, AssignmentTarget, BindingPattern,
    BreakStatement, CallExpression, ClassElement, ContinueStatement, Declaration, DoWhileStatement,
    Expression, ForInStatement, ForOfStatement, Function, FunctionBody, LabeledStatement,
    MemberExpression, NewExpression, ObjectPropertyKind, Program, PropertyKey, ReturnStatement,
    SimpleAssignmentTarget, Statement, SwitchStatement, TryStatement, UnaryExpression,
    UnaryOperator, UpdateExpression, VariableDeclaration, VariableDeclarationKind,
    VariableDeclarator, WithStatement,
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
        let mut clamped = (byte_offset as usize).min(source.len());
        // An offset inside a multi-byte character counts from the character's start.
        while !source.is_char_boundary(clamped) {
            clamped -= 1;
        }
        let clamped = clamped as u32;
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
    "search",
    "query",
    "queryLive",
    "mutate",
    "mutateBatch",
    "sleep",
    "sleepUntil",
    "waitEvent",
    "now",
    "all",
    "allSettled",
    "race",
    "any",
    "map",
    "retry",
    "continueAsNew",
];
pub const DURABLE_FREE_OPS: &[&str] = &["durableGenerate"];

/// Includes synchronous context helpers that do not lower to a suspension.
pub fn is_context_method(name: &str) -> bool {
    DURABLE_CTX_OPS.contains(&name) || matches!(name, "onRollback" | "random" | "uuid" | "secret")
}

/// The handler's context parameter, recognised by name and, with `scoping`, by symbol: a
/// callback parameter or block local that shadows it is a different binding and makes no
/// durable operation. Without `scoping` (no semantic pass) only the name is compared.
#[derive(Clone, Copy)]
pub struct OpCtx<'s> {
    pub helpers: &'s [SymbolId],
    pub name: &'s str,
    /// The parameter's symbol; `None` when the handler declares no parameter (then only an
    /// unresolved global `ctx` matches).
    pub sym: Option<SymbolId>,
    pub scoping: Option<&'s Scoping>,
}

impl std::fmt::Display for OpCtx<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.name)
    }
}

impl<'s> OpCtx<'s> {
    /// Name only, as before symbols were consulted.
    pub fn named(name: &'s str) -> Self {
        Self {
            name,
            helpers: &[],
            sym: None,
            scoping: None,
        }
    }

    /// Whether `id` is this context parameter.
    pub fn is_ctx(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> bool {
        id.name == self.name && self.scoping.is_none_or(|s| symbol_of(s, id) == self.sym)
    }

    /// Whether `expr` is this context parameter.
    pub fn is_ctx_expr(&self, expr: &Expression<'_>) -> bool {
        matches!(expr, Expression::Identifier(id) if self.is_ctx(id))
    }

    /// Whether `id` names a free durable operation (`durableGenerate`): a global or a module-level
    /// binding such as its import, never a local of that name.
    pub fn is_free_op(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> bool {
        DURABLE_FREE_OPS.contains(&id.name.as_str())
            && self.scoping.is_none_or(|s| is_module_level(s, id))
    }
}

/// Unresolved (a global) or bound at module scope.
fn is_module_level(scoping: &Scoping, id: &oxc_ast::ast::IdentifierReference<'_>) -> bool {
    symbol_of(scoping, id).is_none_or(|sym| scoping.symbol_scope_id(sym) == scoping.root_scope_id())
}

/// Name of the durable op `expr` calls (`<ctx>.step(...)`, `durableGenerate(...)`), if any.
/// Parentheses and TypeScript wrappers (`(ctx.step(...) as Promise<T>)`) are seen through.
pub fn durable_op_name<'b>(expr: &'b Expression<'_>, ctx: OpCtx<'_>) -> Option<&'b str> {
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return None;
    };
    durable_call_name(call, ctx)
}

/// Name of the durable op the call `call` makes, if it makes one.
pub fn durable_call_name<'b>(call: &'b CallExpression<'_>, ctx: OpCtx<'_>) -> Option<&'b str> {
    match &call.callee {
        Expression::StaticMemberExpression(m) => {
            let name = m.property.name.as_str();
            (ctx.is_ctx_expr(&m.object) && DURABLE_CTX_OPS.contains(&name)).then_some(name)
        }
        Expression::Identifier(id)
            if ctx
                .scoping
                .and_then(|s| symbol_of(s, id))
                .is_some_and(|sym| ctx.helpers.contains(&sym))
                && call
                    .arguments
                    .first()
                    .and_then(Argument::as_expression)
                    .is_some_and(|arg| ctx.is_ctx_expr(arg.get_inner_expression())) =>
        {
            Some("call")
        }
        Expression::Identifier(id) => ctx.is_free_op(id).then_some(id.name.as_str()),
        _ => None,
    }
}

/// A piece of a `ctx.step(...)` / `ctx.onRollback(...)` call: an argument, or a property of its
/// options object.
pub enum StepPart<'b, 'a> {
    Arg(&'b Argument<'a>),
    Prop(&'b ObjectPropertyKind<'a>),
}

/// The pieces of a `ctx.step` / `ctx.onRollback` call in source order, each with whether it is a
/// callback that runs inside the step (a function argument, or `run` / `compensate` of an options
/// object). The label and every other option are evaluated by the orchestrator, so its rules hold
/// there.
pub fn step_call_parts<'b, 'a>(call: &'b CallExpression<'a>) -> Vec<(StepPart<'b, 'a>, bool)> {
    let is_fn = |e: &Expression<'_>| {
        matches!(
            e.get_inner_expression(),
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
        )
    };
    let mut parts = Vec::new();
    for arg in &call.arguments {
        match arg.as_expression().map(Expression::get_inner_expression) {
            Some(Expression::ObjectExpression(obj)) => {
                for prop in &obj.properties {
                    let body = match prop {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            (p.key.is_specific_static_name("run")
                                || p.key.is_specific_static_name("compensate"))
                                && is_fn(&p.value)
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            m.key.is_specific_static_name("run")
                                || m.key.is_specific_static_name("compensate")
                        }
                        ObjectPropertyKind::SpreadProperty(_) => false,
                    };
                    parts.push((StepPart::Prop(prop), body));
                }
            }
            Some(e) => parts.push((StepPart::Arg(arg), is_fn(e))),
            None => parts.push((StepPart::Arg(arg), false)),
        }
    }
    parts
}

/// `premier.durable(...)` or `premier.durable.fn(...)`. With `scoping`, `premier` must be the
/// global or a module-level binding (its import), not a local of that name.
pub fn is_premier_durable_call(call: &CallExpression<'_>, scoping: Option<&Scoping>) -> bool {
    let is_durable = |e: &Expression<'_>| {
        matches!(e, Expression::StaticMemberExpression(m)
            if m.property.name == "durable"
                && matches!(&m.object, Expression::Identifier(id)
                    if id.name == "premier" && scoping.is_none_or(|s| is_module_level(s, id))))
    };
    is_durable(&call.callee)
        || matches!(&call.callee, Expression::StaticMemberExpression(m)
            if m.property.name == "fn" && is_durable(&m.object))
}

/// Collect declarations before visiting any body, including mutually recursive calls.
pub fn durable_helpers(program: &Program<'_>, scoping: &Scoping) -> Vec<SymbolId> {
    program.body.iter().filter_map(|stmt| {
        let vd = match stmt {
            Statement::ExportDeclaration(exp) => match &exp.declaration {
                Declaration::VariableDeclaration(vd) => vd,
                _ => return None,
            },
            Statement::VariableDeclaration(vd) => vd,
            _ => return None,
        };
        let [decl] = vd.declarations.as_slice() else { return None };
        let BindingPattern::BindingIdentifier(id) = &decl.id else { return None };
        let Some(Expression::CallExpression(call)) = &decl.init else { return None };
        if is_premier_durable_call(call, Some(scoping))
            && matches!(&call.callee, Expression::StaticMemberExpression(m) if m.property.name == "fn") {
            id.symbol_id.get()
        } else { None }
    }).collect()
}

/// The handler's context parameter (`ctx` when it declares none), or the span of the parameter
/// when it is destructured and so has no name to recognise `ctx.step(...)` by.
pub fn durable_ctx<'b>(
    call: &CallExpression<'b>,
    scoping: Option<&'b Scoping>,
) -> Result<OpCtx<'b>, Span> {
    let params = call.arguments.iter().find_map(|arg| match arg {
        Argument::ArrowFunctionExpression(arrow) => Some(&arrow.params),
        Argument::FunctionExpression(func) => Some(&func.params),
        _ => None,
    });
    match params.and_then(|p| p.items.first()).map(|p| &p.pattern) {
        None => Ok(OpCtx {
            helpers: &[],
            name: "ctx",
            sym: None,
            scoping,
        }),
        Some(BindingPattern::BindingIdentifier(id)) => Ok(OpCtx {
            helpers: &[],
            name: id.name.as_str(),
            sym: id.symbol_id.get(),
            scoping,
        }),
        Some(other) => Err(other.span()),
    }
}

/// Name of a durable handler's context parameter; see `durable_ctx`.
pub fn durable_ctx_name<'b>(call: &CallExpression<'b>) -> Result<&'b str, Span> {
    durable_ctx(call, None).map(|c| c.name)
}

/// Returns `(start, end, ctx_name)` for every `premier.durable` handler in `source`.
/// Used by tooling (such as `premier-lsp` quick-fixes) to use the handler's actual context
/// parameter name instead of hardcoding `ctx`.
pub fn durable_handler_ctx_ranges(filename: &str, source: &str) -> Vec<(LineCol, LineCol, String)> {
    with_program(filename, source, |program, line_index| {
        struct CtxRangeFinder<'s> {
            source: &'s str,
            line_index: &'s LineIndex,
            scoping: &'s Scoping,
            ranges: Vec<(LineCol, LineCol, String)>,
        }
        impl<'a> Visit<'a> for CtxRangeFinder<'_> {
            fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
                // A local `premier` that shadows the import declares no handler.
                if is_premier_durable_call(call, Some(self.scoping))
                    && let Ok(ctx_name) = durable_ctx_name(call)
                {
                    for arg in &call.arguments {
                        // The body only, matching `function_ranges`.
                        let span = match arg {
                            Argument::ArrowFunctionExpression(a) => Some(a.body.span()),
                            Argument::FunctionExpression(f) => f.body.as_ref().map(|b| b.span),
                            _ => None,
                        };
                        if let Some(span) = span {
                            self.ranges.push((
                                self.line_index.line_col(self.source, span.start),
                                self.line_index.line_col(self.source, span.end),
                                ctx_name.to_owned(),
                            ));
                        }
                    }
                }
                walk::walk_call_expression(self, call);
            }
        }
        let semantic = SemanticBuilder::new().build(program);
        let mut finder = CtxRangeFinder {
            source,
            line_index,
            scoping: semantic.semantic.scoping(),
            ranges: Vec::new(),
        };
        finder.visit_program(program);
        finder.ranges
    })
}

/// `(start, end, is_async)` for every function body in `source`, so tooling can tell whether code
/// at a position may `await` (the innermost function containing it is `async`). Parameter
/// defaults are outside the body; class field initialisers and static blocks count as
/// non-async scopes of their own.
pub fn function_ranges(filename: &str, source: &str) -> Vec<(LineCol, LineCol, bool)> {
    with_program(filename, source, |program, line_index| {
        struct Fns<'s> {
            source: &'s str,
            line_index: &'s LineIndex,
            ranges: Vec<(LineCol, LineCol, bool)>,
        }
        impl Fns<'_> {
            fn push(&mut self, span: Span, is_async: bool) {
                self.ranges.push((
                    self.line_index.line_col(self.source, span.start),
                    self.line_index.line_col(self.source, span.end),
                    is_async,
                ));
            }
        }
        impl<'a> Visit<'a> for Fns<'_> {
            fn visit_function(&mut self, f: &Function<'a>, flags: ScopeFlags) {
                self.push(f.params.span, false);
                if let Some(body) = &f.body {
                    self.push(body.span, f.r#async);
                }
                walk::walk_function(self, f, flags);
            }
            fn visit_arrow_function_expression(&mut self, f: &ArrowFunctionExpression<'a>) {
                self.push(f.params.span, false);
                self.push(f.body.span(), f.r#async);
                walk::walk_arrow_function_expression(self, f);
            }
            fn visit_property_definition(&mut self, p: &oxc_ast::ast::PropertyDefinition<'a>) {
                if let Some(value) = &p.value {
                    self.push(value.span(), false);
                }
                walk::walk_property_definition(self, p);
            }
            fn visit_static_block(&mut self, b: &oxc_ast::ast::StaticBlock<'a>) {
                self.push(b.span, false);
                walk::walk_static_block(self, b);
            }
        }
        let mut fns = Fns {
            source,
            line_index,
            ranges: Vec::new(),
        };
        fns.visit_program(program);
        fns.ranges
    })
}

/// Run `f` on the parsed program, or give nothing when it does not parse or is nested too deep.
fn with_program<T: Default>(
    filename: &str,
    source: &str,
    f: impl FnOnce(&Program<'_>, &LineIndex) -> T,
) -> T {
    if bracket_depth_overflow(source).is_some() {
        return T::default();
    }
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    if !ret.diagnostics.is_empty() {
        return T::default();
    }
    let mut guard = DepthGuard {
        depth: 0,
        too_deep_at: None,
    };
    guard.visit_program(&ret.program);
    if guard.too_deep_at.is_some() {
        return T::default();
    }
    f(&ret.program, &LineIndex::new(source))
}

/// Deepest syntactic nesting the pipeline accepts. Every pass recurses once or more per level,
/// so beyond this the input is refused instead of risking a stack overflow.
pub const MAX_NESTING_DEPTH: usize = 2000;
/// Stack for the thread that parses and compiles; sized for `MAX_NESTING_DEPTH` in debug builds.
pub const COMPILER_STACK_BYTES: usize = 512 * 1024 * 1024;

/// Byte offset where bracket nesting first exceeds `MAX_NESTING_DEPTH`, found without parsing
/// (the parser itself recurses per bracket). Strings, template literals, and comments are skipped.
fn bracket_depth_overflow(source: &str) -> Option<u32> {
    let b = source.as_bytes();
    let (mut i, mut depth) = (0usize, 0usize);
    // Depth at which each active `${ ... }` template interpolation was entered.
    let mut template_depths: Vec<usize> = Vec::new();
    let mut in_template = false;
    // Index of the last byte outside whitespace and comments: tells a regex `/` from a division.
    let mut last_sig: Option<usize> = None;
    while i < b.len() {
        if in_template {
            match b[i] {
                b'\\' => {
                    i += 2;
                    continue;
                }
                b'`' => {
                    in_template = false;
                    last_sig = Some(i);
                }
                b'$' if b.get(i + 1) == Some(&b'{') => {
                    template_depths.push(depth);
                    depth += 1;
                    if depth > MAX_NESTING_DEPTH {
                        return Some((i + 1) as u32);
                    }
                    in_template = false;
                    last_sig = Some(i + 1);
                    i += 2;
                    continue;
                }
                _ => {}
            }
            i += 1;
            continue;
        }
        match b[i] {
            b'(' | b'[' | b'{' => {
                depth += 1;
                if depth > MAX_NESTING_DEPTH {
                    return Some(i as u32);
                }
            }
            b')' | b']' => depth = depth.saturating_sub(1),
            b'}' => {
                depth = depth.saturating_sub(1);
                if template_depths.last() == Some(&depth) {
                    template_depths.pop();
                    in_template = true;
                }
            }
            b'`' => {
                in_template = true;
            }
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
                i += 2;
                continue;
            }
            // A regex literal: its `` ` ``, quotes and brackets are not code.
            b'/' if regex_may_start(b, last_sig) => {
                i += 1;
                let mut class = false;
                while i < b.len() && b[i] != b'\n' {
                    match b[i] {
                        // An escape never swallows the line end that ends an unterminated regex.
                        b'\\' if !matches!(b.get(i + 1), Some(b'\n' | b'\r')) => i += 1,
                        b'[' => class = true,
                        b']' => class = false,
                        b'/' if !class => break,
                        _ => {}
                    }
                    i += 1;
                }
            }
            _ => {}
        }
        if !b.get(i).is_some_and(u8::is_ascii_whitespace) {
            last_sig = Some(i.min(b.len().saturating_sub(1)));
        }
        i += 1;
    }
    None
}

/// Whether a `/` after the byte at `last_sig` starts a regex literal rather than dividing.
/// shortcut: a heuristic (no parser state), so `a\n/re/` or `}` ending an object misread; enough to keep
/// a regex's backtick or brackets from switching the depth count off.
fn regex_may_start(b: &[u8], last_sig: Option<usize>) -> bool {
    let Some(at) = last_sig else {
        return true;
    };
    let c = b[at];
    // Non-ASCII bytes end an identifier (`é / 2`), and `a++ / b` divides an updated operand.
    if c >= 0x80 || (matches!(c, b'+' | b'-') && at > 0 && b[at - 1] == c) {
        return false;
    }
    if c.is_ascii_alphanumeric() || c == b'_' || c == b'$' {
        let start = b[..=at]
            .iter()
            .rposition(|x| !(x.is_ascii_alphanumeric() || *x == b'_' || *x == b'$' || *x >= 0x80))
            .map_or(0, |p| p + 1);
        // `obj.return / 2` reads a property named like a keyword.
        if start > 0 && b[start - 1] == b'.' {
            return false;
        }
        return matches!(
            &b[start..=at],
            b"return"
                | b"typeof"
                | b"case"
                | b"do"
                | b"else"
                | b"in"
                | b"of"
                | b"new"
                | b"delete"
                | b"void"
                | b"throw"
                | b"yield"
                | b"await"
                | b"instanceof"
                | b"default"
        );
    }
    !matches!(c, b')' | b']' | b'"' | b'\'' | b'`' | b'.' | b'/') && !c.is_ascii_whitespace()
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
            // One character, which may take several bytes.
            end: line_index.line_col(source, at + source.get(at as usize..).and_then(|s| s.chars().next()).map_or(1, |c| c.len_utf8() as u32)),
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

    let helpers = durable_helpers(&ret.program, scoping);
    let mut visitor = Tier1Visitor {
        source,
        line_index: &line_index,
        scoping,
        durable_depth: 0,
        step_depth: 0,
        finally_scopes: Vec::new(),
        own_this_depth: 0,
        handler_fn: None,
        nested_non_arrow_fn_depth: 0,
        allowed_durable_callback_spans: HashSet::new(),
        durable_handler_fn_spans: HashSet::new(),
        reported_uncompiled_fn_spans: HashSet::new(),
        durable_functions_found: 0,
        ctx: OpCtx {
            helpers: &helpers,
            name: "ctx",
            sym: None,
            scoping: Some(scoping),
        },
        outer_mutable_symbols: HashSet::new(),
        outer_const_symbols: HashSet::new(),
        storage_aliases: HashSet::new(),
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
            sqlparser::ast::Expr::Function(func) => {
                if let Some(ObjectNamePart::Identifier(ident)) = func.name.0.last() {
                    let norm = normalize_sql_ident(&ident.value);
                    if norm == "load_extension" {
                        self.violation = Some((
                            "PREMIER_E506",
                            "SQLite function `load_extension` is forbidden in DO SQLite".into(),
                        ));
                        return ControlFlow::Break(());
                    }
                }
                self.check_object_name(&func.name)
            }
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
        | SqlStatement::CreateIndex(_) => true,
        SqlStatement::CreateTable(ct) => {
            // `CREATE TABLE temp.t` makes a temporary table as surely as `CREATE TEMP TABLE t`.
            // The parsed parts are unquoted, so every quoting form (`"temp"`, `[temp]`, ...) matches.
            let temp_schema = ct.name.0.len() >= 2
                && matches!(ct.name.0.first(), Some(ObjectNamePart::Identifier(i)) if i.value.eq_ignore_ascii_case("temp"));
            if ct.temporary || temp_schema {
                return Err((
                    "PREMIER_E506",
                    "CREATE TEMP/TEMPORARY TABLE is forbidden in DO SQLite".into(),
                ));
            }
            true
        }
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
const GLOBAL_OBJECTS: &[&str] = &["globalThis", "self", "window", "global"];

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
        // `(0, eval)(...)`: the comma operator hands on the last value (an indirect call).
        Expression::SequenceExpression(seq) => {
            global_chain(seq.expressions.last()?, scoping, aliases)
        }
        Expression::TSAsExpression(e) => global_chain(&e.expression, scoping, aliases),
        Expression::TSNonNullExpression(e) => global_chain(&e.expression, scoping, aliases),
        Expression::TSSatisfiesExpression(e) => global_chain(&e.expression, scoping, aliases),
        Expression::TSTypeAssertion(e) => global_chain(&e.expression, scoping, aliases),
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

#[derive(Default)]
struct FinallyScope {
    loop_depth: usize,
    switch_depth: usize,
    break_labels: HashSet<String>,
    continue_labels: HashSet<String>,
}

fn is_loop_stmt(mut stmt: &Statement<'_>) -> bool {
    while let Statement::LabeledStatement(ls) = stmt {
        stmt = &ls.body;
    }
    matches!(
        stmt,
        Statement::ForStatement(_)
            | Statement::ForInStatement(_)
            | Statement::ForOfStatement(_)
            | Statement::WhileStatement(_)
            | Statement::DoWhileStatement(_)
    )
}

struct Tier1Visitor<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    durable_depth: usize,
    step_depth: usize,
    finally_scopes: Vec<FinallyScope>,
    /// Functions and classes entered inside the durable handler that have a `this` of their own.
    own_this_depth: usize,
    /// The durable handler itself, when it is a function expression.
    handler_fn: Option<Span>,
    nested_non_arrow_fn_depth: usize,
    allowed_durable_callback_spans: HashSet<Span>,
    durable_handler_fn_spans: HashSet<Span>,
    reported_uncompiled_fn_spans: HashSet<Span>,
    durable_functions_found: usize,
    /// Context parameter name of the durable handler being visited.
    ctx: OpCtx<'a>,
    outer_mutable_symbols: HashSet<SymbolId>,
    outer_const_symbols: HashSet<SymbolId>,
    /// Locals bound to `<ctx>.storage` (`const s = ctx.storage`, `const { storage } = ctx`).
    storage_aliases: HashSet<SymbolId>,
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

    fn is_ctx_step_or_rollback_call(&self, call: &CallExpression<'_>) -> bool {
        matches!(
            &call.callee,
            Expression::StaticMemberExpression(m)
                if matches!(m.property.name.as_str(), "step" | "onRollback")
                    && matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
        )
    }

    fn unwrap_expr<'b>(mut expr: &'b Expression<'b>) -> &'b Expression<'b> {
        loop {
            match expr {
                Expression::ParenthesizedExpression(e) => expr = &e.expression,
                Expression::TSAsExpression(e) => expr = &e.expression,
                Expression::TSNonNullExpression(e) => expr = &e.expression,
                Expression::TSSatisfiesExpression(e) => expr = &e.expression,
                Expression::TSTypeAssertion(e) => expr = &e.expression,
                _ => return expr,
            }
        }
    }

    fn root_identifier<'b>(
        expr: &'b Expression<'b>,
    ) -> Option<&'b oxc_ast::ast::IdentifierReference<'b>> {
        match expr {
            Expression::Identifier(id) => Some(id),
            Expression::StaticMemberExpression(m) => Self::root_identifier(&m.object),
            Expression::ComputedMemberExpression(m) => Self::root_identifier(&m.object),
            Expression::ParenthesizedExpression(e) => Self::root_identifier(&e.expression),
            Expression::TSAsExpression(e) => Self::root_identifier(&e.expression),
            Expression::TSNonNullExpression(e) => Self::root_identifier(&e.expression),
            Expression::TSSatisfiesExpression(e) => Self::root_identifier(&e.expression),
            Expression::TSTypeAssertion(e) => Self::root_identifier(&e.expression),
            _ => None,
        }
    }

    fn simple_assignment_root_symbol(
        &self,
        target: &SimpleAssignmentTarget<'_>,
    ) -> Option<(SymbolId, String)> {
        match target {
            SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
                let sym = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, id.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::StaticMemberExpression(m) => {
                let root = Self::root_identifier(&m.object)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::ComputedMemberExpression(m) => {
                let root = Self::root_identifier(&m.object)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::TSAsExpression(e) => {
                let root = Self::root_identifier(&e.expression)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::TSNonNullExpression(e) => {
                let root = Self::root_identifier(&e.expression)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::TSSatisfiesExpression(e) => {
                let root = Self::root_identifier(&e.expression)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            SimpleAssignmentTarget::TSTypeAssertion(e) => {
                let root = Self::root_identifier(&e.expression)?;
                let sym = root
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                Some((sym, root.name.as_str().to_owned()))
            }
            _ => None,
        }
    }

    fn assignment_root_symbol(&self, target: &AssignmentTarget<'_>) -> Option<(SymbolId, String)> {
        if let Some(simple) = target.as_simple_assignment_target() {
            return self.simple_assignment_root_symbol(simple);
        }
        None
    }

    /// Every variable a (possibly destructuring) assignment target writes to or into:
    /// `[a, o.b] = ...` and `({ x: o.a, y } = ...)` write `a`, `o`, and `y`.
    fn assignment_root_symbols(
        &self,
        target: &AssignmentTarget<'_>,
        out: &mut Vec<(SymbolId, String)>,
    ) {
        fn maybe_default<'b, 'x>(
            t: &'b oxc_ast::ast::AssignmentTargetMaybeDefault<'x>,
        ) -> Option<&'b AssignmentTarget<'x>> {
            match t {
                oxc_ast::ast::AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => {
                    Some(&d.binding)
                }
                other => other.as_assignment_target(),
            }
        }
        match target {
            AssignmentTarget::ArrayAssignmentTarget(arr) => {
                for el in &arr.elements {
                    if let Some(t) = el
                        .as_assignment_target_maybe_default()
                        .and_then(maybe_default)
                    {
                        self.assignment_root_symbols(t, out);
                    }
                }
                if let Some(rest) = &arr.rest {
                    self.assignment_root_symbols(&rest.target, out);
                }
            }
            AssignmentTarget::ObjectAssignmentTarget(obj) => {
                for prop in &obj.properties {
                    match prop {
                        oxc_ast::ast::AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
                            if let Some(sym) = p
                                .binding
                                .reference_id
                                .get()
                                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            {
                                out.push((sym, p.binding.name.as_str().to_owned()));
                            }
                        }
                        oxc_ast::ast::AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
                            if let Some(t) = maybe_default(&p.binding) {
                                self.assignment_root_symbols(t, out);
                            }
                        }
                    }
                }
                if let Some(rest) = &obj.rest {
                    self.assignment_root_symbols(&rest.target, out);
                }
            }
            other => out.extend(self.assignment_root_symbol(other)),
        }
    }

    /// The global a call runs, however it is reached: `f.call(..)`, `f.apply(..)` and
    /// `f.bind(..)` run (or make) `f`, and `Reflect.apply(f, ..)` runs `f`.
    fn called_global(&self, call: &CallExpression<'_>) -> Option<String> {
        let chain = global_chain(&call.callee, self.scoping, &self.aliases)?;
        if chain == "Reflect.apply" {
            let target = call.arguments.first()?.as_expression()?;
            return global_chain(target, self.scoping, &self.aliases);
        }
        Some(
            [".call", ".apply", ".bind"]
                .iter()
                .find_map(|suffix| chain.strip_suffix(suffix))
                .map_or(chain.clone(), str::to_owned),
        )
    }

    /// `<ctx>.storage`, or a local that holds it.
    fn is_storage(&self, expr: &Expression<'_>) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                symbol_of(self.scoping, id).is_some_and(|sym| self.storage_aliases.contains(&sym))
            }
            e => e.as_member_expression().is_some_and(|m| {
                m.static_property_name().is_some_and(|p| p == "storage")
                    && matches!(m.object().get_inner_expression(), Expression::Identifier(id) if self.ctx.is_ctx(id))
            }),
        }
    }

    fn expr_contains_ctx_await(&self, expr: &Expression<'_>) -> bool {
        struct CtxAwaitFinder<'c> {
            ctx: OpCtx<'c>,
            found: bool,
        }
        impl<'a> Visit<'a> for CtxAwaitFinder<'_> {
            fn visit_await_expression(&mut self, expr: &oxc_ast::ast::AwaitExpression<'a>) {
                if durable_op_name(&expr.argument, self.ctx).is_some()
                    || matches!(
                        &expr.argument,
                        Expression::CallExpression(call)
                            if matches!(
                                &call.callee,
                                Expression::StaticMemberExpression(m)
                                    if matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
                            )
                    )
                {
                    self.found = true;
                    return;
                }
                walk::walk_await_expression(self, expr);
            }
        }
        let mut finder = CtxAwaitFinder {
            ctx: self.ctx,
            found: false,
        };
        finder.visit_expression(expr);
        finder.found
    }

    fn direct_body_contains_ctx_await(
        &self,
        walk_fn: impl FnOnce(&mut DirectCtxAwaitFinder<'_>),
    ) -> bool {
        let mut finder = DirectCtxAwaitFinder {
            ctx: self.ctx,
            found: false,
        };
        walk_fn(&mut finder);
        finder.found
    }

    fn check_nondet_chain(&mut self, chain: &str, span: Span) {
        match chain {
            "Date"
            | "Date.now"
            | "performance.now"
            | "process.hrtime"
            | "process.hrtime.bigint" => {
                self.push_error(
                    "PREMIER_E243",
                    span,
                    format!("Ambient non-deterministic `{chain}()` is forbidden inside `premier.durable`"),
                    Some("Replace with `await ctx.now()`"),
                );
            }
            "Math.random" | "crypto.getRandomValues" => {
                self.push_error(
                    "PREMIER_E243",
                    span,
                    format!("Ambient non-deterministic `{chain}()` is forbidden inside `premier.durable`"),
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

    /// `PREMIER_E222` (`ADR-0004 §2.4`): block-level `ctx.retry(...)` MUST NOT wrap any `ctx.step`
    /// that reads `stepCtx.idempotencyKey` (or `idempotent: true`), nor wrap a bare single `ctx.step`
    /// without supervisor options (`retryIf`/`backoffMultiplier`) or an `attempt` parameter.
    fn check_retry_wraps_step_e222(&mut self, call: &CallExpression<'_>) {
        let mut has_supervisor_opts = false;
        let mut cb_expr: Option<&Expression<'_>> = None;
        for arg in &call.arguments {
            let Some(expr) = arg.as_expression() else {
                continue;
            };
            let inner = Self::unwrap_expr(expr);
            match inner {
                Expression::ObjectExpression(obj) => {
                    for p in &obj.properties {
                        if let ObjectPropertyKind::ObjectProperty(op) = p
                            && (op.key.is_specific_static_name("retryIf")
                                || op.key.is_specific_static_name("backoffMultiplier"))
                        {
                            has_supervisor_opts = true;
                        } else if let ObjectPropertyKind::MethodProperty(m) = p
                            && (m.key.is_specific_static_name("retryIf")
                                || m.key.is_specific_static_name("backoffMultiplier"))
                        {
                            has_supervisor_opts = true;
                        }
                    }
                }
                Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                    cb_expr = Some(inner);
                }
                _ => {}
            }
        }
        let Some(cb) = cb_expr else { return };
        let has_attempt_param = match cb {
            Expression::ArrowFunctionExpression(a) => !a.params.items.is_empty(),
            Expression::FunctionExpression(f) => !f.params.items.is_empty(),
            _ => false,
        };

        struct RetryStepInspector<'c> {
            ctx: OpCtx<'c>,
            step_calls: usize,
            other_durable_ops: usize,
            uses_idempotency_key: bool,
        }
        impl<'v> Visit<'v> for RetryStepInspector<'_> {
            fn visit_call_expression(&mut self, c: &CallExpression<'v>) {
                if let Expression::StaticMemberExpression(m) = c.callee.get_inner_expression()
                    && matches!(m.object.get_inner_expression(), Expression::Identifier(id) if self.ctx.is_ctx(id))
                {
                    let op = m.property.name.as_str();
                    if op == "step" {
                        self.step_calls += 1;
                        if step_uses_idempotency_key_or_flag(c) {
                            self.uses_idempotency_key = true;
                        }
                        return;
                    } else if DURABLE_CTX_OPS.contains(&op) {
                        self.other_durable_ops += 1;
                    }
                }
                walk::walk_call_expression(self, c);
            }
        }
        let mut insp = RetryStepInspector {
            ctx: self.ctx,
            step_calls: 0,
            other_durable_ops: 0,
            uses_idempotency_key: false,
        };
        insp.visit_expression(cb);

        if insp.uses_idempotency_key {
            self.push_error(
                "PREMIER_E222",
                call.span,
                "Block-level `ctx.retry` wraps a `ctx.step` using `idempotencyKey` (or `idempotent: true`): block retries increment `$f.$loop` and break external API deduplication",
                Some("Move `{ retry }` directly onto `ctx.step(\"label\", { retry }, fn)` so `idempotencyKey` stays identical across retries"),
            );
        } else if insp.step_calls == 1
            && insp.other_durable_ops == 0
            && !has_supervisor_opts
            && !has_attempt_param
        {
            self.push_error(
                "PREMIER_E222",
                call.span,
                "Block-level `ctx.retry` wraps a single `ctx.step`: use step-level `{ retry }` so `idempotencyKey` stays identical across retries",
                Some("Move `{ retry }` directly onto `ctx.step(\"label\", { retry }, fn)`"),
            );
        }
    }

    /// `PREMIER_E230` (`ADR-0004 §2.4`): `using` / `await using` enclosing a suspension point.
    fn check_using_across_suspend_e230(&mut self, stmts: &[oxc_ast::ast::Statement<'_>]) {
        let mut using_spans = Vec::new();
        for stmt in stmts {
            if let oxc_ast::ast::Statement::VariableDeclaration(vd) = stmt
                && matches!(
                    vd.kind,
                    oxc_ast::ast::VariableDeclarationKind::Using
                        | oxc_ast::ast::VariableDeclarationKind::AwaitUsing
                )
            {
                using_spans.push(vd.span);
            } else if !using_spans.is_empty()
                && self.direct_body_contains_ctx_await(|f| f.visit_statement(stmt))
            {
                for sp in using_spans.drain(..) {
                    self.push_error(
                        "PREMIER_E230",
                        sp,
                        "`using` / `await using` cannot span a durable suspension point in v0.1",
                        Some("Scope `using` inside a non-suspending block or use `try/finally` with `ctx.onRollback(...)`"),
                    );
                }
            }
        }
    }
}

/// Checks whether a `ctx.step(...)` call reads `stepCtx.idempotencyKey` or specifies `idempotent: true`.
fn step_uses_idempotency_key_or_flag(call: &CallExpression<'_>) -> bool {
    struct IdempFinder {
        step_param_name: Option<String>,
        found: bool,
    }
    impl<'v> Visit<'v> for IdempFinder {
        fn visit_static_member_expression(&mut self, m: &oxc_ast::ast::StaticMemberExpression<'v>) {
            if m.property.name == "idempotencyKey"
                && let Expression::Identifier(id) = m.object.get_inner_expression()
                && self.step_param_name.as_deref() == Some(id.name.as_str())
            {
                self.found = true;
                return;
            }
            walk::walk_static_member_expression(self, m);
        }
        fn visit_computed_member_expression(
            &mut self,
            m: &oxc_ast::ast::ComputedMemberExpression<'v>,
        ) {
            if let Expression::StringLiteral(s) = m.expression.get_inner_expression()
                && s.value.as_str() == Some("idempotencyKey")
                && let Expression::Identifier(id) = m.object.get_inner_expression()
                && self.step_param_name.as_deref() == Some(id.name.as_str())
            {
                self.found = true;
                return;
            }
            walk::walk_computed_member_expression(self, m);
        }
        fn visit_variable_declarator(&mut self, d: &oxc_ast::ast::VariableDeclarator<'v>) {
            if let Some(init) = &d.init
                && let Expression::Identifier(id) = init.get_inner_expression()
                && self.step_param_name.as_deref() == Some(id.name.as_str())
                && let BindingPattern::ObjectPattern(obj) = &d.id
                && obj
                    .properties
                    .iter()
                    .any(|p| p.key.is_specific_static_name("idempotencyKey"))
            {
                self.found = true;
                return;
            }
            walk::walk_variable_declarator(self, d);
        }
    }
    fn check_cb(
        params: &oxc_ast::ast::FormalParameters<'_>,
        walk_body: impl FnOnce(&mut IdempFinder),
    ) -> bool {
        let Some(first) = params.items.first() else {
            return false;
        };
        match &first.pattern {
            BindingPattern::ObjectPattern(obj) => obj
                .properties
                .iter()
                .any(|p| p.key.is_specific_static_name("idempotencyKey")),
            BindingPattern::BindingIdentifier(id) => {
                let mut f = IdempFinder {
                    step_param_name: Some(id.name.as_str().to_owned()),
                    found: false,
                };
                walk_body(&mut f);
                f.found
            }
            _ => false,
        }
    }
    for arg in &call.arguments {
        match arg {
            Argument::ArrowFunctionExpression(a) => {
                if check_cb(&a.params, |f| f.visit_arrow_function_body(&a.body)) {
                    return true;
                }
            }
            Argument::FunctionExpression(fn_e) => {
                if let Some(b) = &fn_e.body
                    && check_cb(&fn_e.params, |f| f.visit_function_body(b))
                {
                    return true;
                }
            }
            Argument::ObjectExpression(obj) => {
                for p in &obj.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(op) => {
                            if op.key.is_specific_static_name("idempotent")
                                && matches!(op.value.get_inner_expression(), Expression::BooleanLiteral(b) if b.value)
                            {
                                return true;
                            }
                            if op.key.is_specific_static_name("run") {
                                match op.value.get_inner_expression() {
                                    Expression::ArrowFunctionExpression(a) => {
                                        if check_cb(&a.params, |f| {
                                            f.visit_arrow_function_body(&a.body)
                                        }) {
                                            return true;
                                        }
                                    }
                                    Expression::FunctionExpression(fn_e) => {
                                        if let Some(b) = &fn_e.body
                                            && check_cb(&fn_e.params, |f| f.visit_function_body(b))
                                        {
                                            return true;
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        ObjectPropertyKind::MethodProperty(m)
                            if m.key.is_specific_static_name("run") =>
                        {
                            if let Some(b) = &m.value.body
                                && check_cb(&m.value.params, |f| f.visit_function_body(b))
                            {
                                return true;
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Finds `await <ctx>.*` or `await durableGenerate(...)` directly inside one function scope,
/// without descending into nested functions (so inner closures report on themselves).
struct DirectCtxAwaitFinder<'c> {
    ctx: OpCtx<'c>,
    found: bool,
}

impl<'a> Visit<'a> for DirectCtxAwaitFinder<'_> {
    fn visit_await_expression(&mut self, expr: &oxc_ast::ast::AwaitExpression<'a>) {
        if durable_op_name(&expr.argument, self.ctx).is_some()
            || matches!(
                &expr.argument,
                Expression::CallExpression(call)
                    if matches!(
                        &call.callee,
                        Expression::StaticMemberExpression(m)
                            if matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
                    )
            )
        {
            self.found = true;
            return;
        }
        walk::walk_await_expression(self, expr);
    }

    fn visit_arrow_function_expression(&mut self, _it: &ArrowFunctionExpression<'a>) {}
    fn visit_function(&mut self, _it: &Function<'a>, _flags: ScopeFlags) {}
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
        if self.durable_depth > 0 {
            for d in &decl.declarations {
                let Some(init) = &d.init else { continue };
                match &d.id {
                    BindingPattern::BindingIdentifier(id) if self.is_storage(init) => {
                        self.storage_aliases.extend(id.symbol_id.get());
                    }
                    BindingPattern::ObjectPattern(obj) => {
                        let from_ctx = matches!(init.get_inner_expression(), Expression::Identifier(c) if self.ctx.is_ctx(c));
                        let from_storage = self.is_storage(init);
                        for prop in &obj.properties {
                            if from_ctx
                                && prop.key.is_specific_static_name("storage")
                                && let BindingPattern::BindingIdentifier(id) = &prop.value
                            {
                                self.storage_aliases.extend(id.symbol_id.get());
                            } else if from_storage && prop.key.is_specific_static_name("sql") {
                                self.push_error(
                                    "PREMIER_E303",
                                    prop.span,
                                    "Raw `ctx.storage.sql` is forbidden inside `premier.durable`; use typed Repository `ctx.mutate(...)`",
                                    Some("Move query into a typed Drizzle Repository and call via `ctx.mutate(...)`"),
                                );
                            }
                        }
                    }
                    _ => {}
                }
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
        if self.durable_depth > 0
            && self.nested_non_arrow_fn_depth == 0
            && id.name == "arguments"
            && symbol_of(self.scoping, id).is_none()
        {
            self.push_error(
                "PREMIER_E204",
                id.span,
                "`arguments` is forbidden inside `premier.durable` handlers; compiled state machines rewrite handler parameters",
                Some("Use explicit named parameters instead of `arguments`"),
            );
            return;
        }
        if self.in_durable_orchestrator()
            && let Some(ref_id) = id.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
        {
            if self.outer_mutable_symbols.contains(&sym) {
                self.push_error(
                    "PREMIER_E202",
                    id.span,
                    format!(
                        "Mutable module-level binding `{}` cannot be captured inside `premier.durable`; isolate state is wiped across evictions",
                        id.name
                    ),
                    Some("Move mutable state into durable local variables or Cell SQLite storage"),
                );
            } else if self.aliases.get(&sym).map(String::as_str) == Some("process.env") {
                self.push_error(
                    "PREMIER_E243",
                    id.span,
                    "Ambient `process.env` is forbidden inside `premier.durable`",
                    Some("Pass configuration via explicit parameters or read environment inside `ctx.step(...)`"),
                );
            }
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_premier_durable_call(call, Some(self.scoping)) {
            self.durable_functions_found += 1;
            self.durable_depth += 1;
            let saved_locals = std::mem::take(&mut self.durable_local_symbols);
            let saved_ctx = match durable_ctx(call, Some(self.scoping)) {
                Ok(mut ctx) => {
                    ctx.helpers = self.ctx.helpers;
                    std::mem::replace(&mut self.ctx, ctx)
                }
                Err(span) => {
                    self.push_error(
                        "PREMIER_E107",
                        span,
                        "The context parameter of a `premier.durable` handler cannot be destructured: durable operations are recognised as calls on the context identifier",
                        Some("Name the parameter and call through it: `async (ctx, input) => { await ctx.step(...) }`"),
                    );
                    self.ctx
                }
            };
            let saved_this = (std::mem::take(&mut self.own_this_depth), self.handler_fn);
            for arg in &call.arguments {
                let params = match arg {
                    Argument::ArrowFunctionExpression(arrow) => {
                        self.allowed_durable_callback_spans.insert(arrow.span);
                        Some(&arrow.params)
                    }
                    Argument::FunctionExpression(func) => {
                        if func.generator {
                            self.push_error(
                                "PREMIER_E242",
                                func.span,
                                "Generator function passed to `premier.durable` is forbidden; use standard `async` functions",
                                Some("Replace `function*` / `async function*` with `async (ctx, input) => { ... }`"),
                            );
                        }
                        self.allowed_durable_callback_spans.insert(func.span);
                        self.durable_handler_fn_spans.insert(func.span);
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
            self.ctx = saved_ctx;
            self.durable_local_symbols = saved_locals;
            self.durable_depth -= 1;
            return;
        }

        // E102: Durable `ctx.*` op called inside `ctx.step` / `ctx.mutate` / `onRollback` / `compensate`
        if self.in_step_inside_durable()
            && let Expression::StaticMemberExpression(m) = Self::unwrap_expr(&call.callee)
            && matches!(Self::unwrap_expr(&m.object), Expression::Identifier(id) if self.ctx.is_ctx(id))
            && (DURABLE_CTX_OPS.contains(&m.property.name.as_str())
                || matches!(
                    m.property.name.as_str(),
                    "onRollback" | "uuid" | "random" | "secret"
                ))
        {
            self.push_error(
                "PREMIER_E102",
                call.span,
                format!(
                    "Durable `{}.{}()` cannot be called inside `ctx.step` / Async scope",
                    self.ctx, m.property.name
                ),
                Some("Move durable `ctx.*` operations into the outer `premier.durable` body"),
            );
        }

        if self.in_durable_orchestrator() && self.is_ctx_step_or_rollback_call(call) {
            let saved_tainted = std::mem::take(&mut self.step_tainted_symbols);
            for (part, body) in step_call_parts(call) {
                self.step_depth += usize::from(body);
                match part {
                    StepPart::Arg(arg) => self.visit_argument(arg),
                    StepPart::Prop(prop) => self.visit_object_property_kind(prop),
                }
                self.step_depth -= usize::from(body);
            }
            self.step_tainted_symbols = saved_tainted;
            return;
        }

        // Allow `await ctx.*` directly inside `ctx.map` callbacks and `ctx.all`/`ctx.race` items.
        if self.in_durable_orchestrator()
            && let Expression::StaticMemberExpression(m) = &call.callee
            && matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
        {
            match m.property.name.as_str() {
                "map" | "retry" => {
                    if m.property.name == "retry" {
                        self.check_retry_wraps_step_e222(call);
                    }
                    for arg in &call.arguments {
                        if let Some(expr) = arg.as_expression() {
                            let inner = Self::unwrap_expr(expr);
                            if matches!(
                                inner,
                                Expression::ArrowFunctionExpression(_)
                                    | Expression::FunctionExpression(_)
                            ) {
                                self.allowed_durable_callback_spans.insert(inner.span());
                            }
                        }
                    }
                }
                "all" | "allSettled" | "race" | "any" => {
                    for arg in &call.arguments {
                        if let Some(expr) = arg.as_expression() {
                            let inner = Self::unwrap_expr(expr);
                            if let Expression::ArrayExpression(arr) = inner {
                                for el in &arr.elements {
                                    if let Some(el_expr) = el.as_expression() {
                                        let el_inner = Self::unwrap_expr(el_expr);
                                        if matches!(
                                            el_inner,
                                            Expression::ArrowFunctionExpression(_)
                                                | Expression::FunctionExpression(_)
                                        ) {
                                            self.allowed_durable_callback_spans
                                                .insert(el_inner.span());
                                        }
                                    }
                                }
                            } else if matches!(
                                inner,
                                Expression::ArrowFunctionExpression(_)
                                    | Expression::FunctionExpression(_)
                            ) {
                                self.allowed_durable_callback_spans.insert(inner.span());
                            }
                        }
                    }
                }
                _ => {}
            }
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

        // E202 / E231: Object.assign / Object.defineProperty / Reflect.set / Reflect.deleteProperty
        if self.durable_depth > 0
            && matches!(
                global_chain(&call.callee, self.scoping, &self.aliases).as_deref(),
                Some(
                    "Object.assign"
                        | "Object.defineProperty"
                        | "Reflect.set"
                        | "Reflect.deleteProperty"
                )
            )
            && let Some(first_arg) = call.arguments.first().and_then(|a| a.as_expression())
            && let Some(root) = Self::root_identifier(first_arg)
            && let Some(ref_id) = root.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
        {
            if self.in_step_inside_durable() && self.is_step_tainted(sym) {
                self.push_error(
                    "PREMIER_E231",
                    call.span,
                    format!(
                        "Mutating outer durable variable `{}` inside `ctx.step` causes replay divergence",
                        root.name
                    ),
                    Some("Return a new value from `ctx.step` instead"),
                );
            } else if self.outer_const_symbols.contains(&sym) {
                self.push_error(
                    "PREMIER_E202",
                    call.span,
                    format!(
                        "Mutating module-level `const {}` inside `premier.durable` breaks eviction safety",
                        root.name
                    ),
                    Some("Move mutable container state into durable locals or Cell SQLite storage"),
                );
            }
        }

        // E231: Mutating outer durable local (or step-local alias!) inside ctx.step(...)
        if self.in_step_inside_durable()
            && let Expression::StaticMemberExpression(m) = &call.callee
            && MUTATING_METHODS.contains(&m.property.name.as_str())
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
        }

        if self.in_durable_orchestrator()
            && !self.finally_scopes.is_empty()
            && durable_call_name(call, self.ctx) == Some("continueAsNew")
        {
            self.push_error(
                "PREMIER_E231",
                call.span,
                "`continueAsNew` inside a durable `finally` block replaces the workflow while an exception or cancellation may still be propagating",
                Some("Call `ctx.continueAsNew(...)` after the `try/finally` statement, using a flag set in `finally` if needed"),
            );
        }

        if self.in_durable_orchestrator() {
            if let Expression::StaticMemberExpression(m) = &call.callee
                && m.property.name == "mutate"
                && matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
                && let Some(callback) = call.arguments.get(1)
            {
                self.check_mutate_sql(callback);
            }

            // E240 / E221 / E243 on calls of a global, however it is spelled
            if let Some(chain) = self.called_global(call) {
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
                            Some(&format!(
                                "Use `await {}.sleep(\"label\", duration)` for durable, hibernation-safe timers",
                                self.ctx
                            )),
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
                && !matches!(&m.object, Expression::Identifier(id) if self.ctx.is_ctx(id))
            {
                for arg in &call.arguments {
                    if let Some(expr) = arg.as_expression() {
                        let inner = Self::unwrap_expr(expr);
                        if matches!(
                            inner,
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        ) && self.expr_contains_ctx_await(inner)
                        {
                            self.reported_uncompiled_fn_spans.insert(inner.span());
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
        }

        walk::walk_call_expression(self, call);
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        let mut roots = Vec::new();
        if self.durable_depth > 0 {
            self.assignment_root_symbols(&expr.left, &mut roots);
        }
        if self.in_step_inside_durable()
            && let Some((_, name)) = roots.iter().find(|(sym, _)| self.is_step_tainted(*sym))
        {
            self.push_error(
                "PREMIER_E231",
                expr.span,
                format!(
                    "Assigning to outer durable variable `{name}` inside `ctx.step` causes replay divergence"
                ),
                Some("Return the computed value from `ctx.step` and assign it in the orchestrator"),
            );
        } else if let Some((_, name)) = roots
            .iter()
            .find(|(sym, _)| self.outer_const_symbols.contains(sym))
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
        if self.durable_depth > 0
            && let Some((sym, name)) = self.simple_assignment_root_symbol(&expr.argument)
        {
            if self.in_step_inside_durable() && self.is_step_tainted(sym) {
                self.push_error(
                    "PREMIER_E231",
                    expr.span,
                    format!(
                        "Updating outer durable variable `{name}` inside `ctx.step` causes replay divergence"
                    ),
                    Some("Return the updated value from `ctx.step` instead"),
                );
            } else if self.outer_const_symbols.contains(&sym) {
                self.push_error(
                    "PREMIER_E202",
                    expr.span,
                    format!(
                        "Mutating property on module-level `const {name}` inside `premier.durable` breaks eviction safety"
                    ),
                    Some("Move mutable state into durable locals or Cell SQLite storage"),
                );
            }
        }
        walk::walk_update_expression(self, expr);
    }

    fn visit_unary_expression(&mut self, expr: &UnaryExpression<'a>) {
        if self.durable_depth > 0
            && expr.operator == UnaryOperator::Delete
            && let Some(root) = Self::root_identifier(&expr.argument)
            && let Some(ref_id) = root.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
        {
            if self.in_step_inside_durable() && self.is_step_tainted(sym) {
                self.push_error(
                    "PREMIER_E231",
                    expr.span,
                    format!(
                        "Deleting property on outer durable variable `{}` inside `ctx.step` causes replay divergence",
                        root.name
                    ),
                    Some("Return a cloned object without the property from `ctx.step`"),
                );
            } else if self.outer_const_symbols.contains(&sym) {
                self.push_error(
                    "PREMIER_E202",
                    expr.span,
                    format!(
                        "Deleting property on module-level `const {}` inside `premier.durable` breaks eviction safety",
                        root.name
                    ),
                    Some("Move mutable state into durable locals or Cell SQLite storage"),
                );
            }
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
            } else if chain == "Date"
                && (expr.arguments.is_empty()
                    // `new Date(undefined)` is `new Date()`.
                    || (expr.arguments.len() == 1
                        && expr.arguments[0].as_expression().is_some_and(|a| {
                            match a.get_inner_expression() {
                                Expression::Identifier(id) => {
                                    id.name == "undefined" && symbol_of(self.scoping, id).is_none()
                                }
                                Expression::UnaryExpression(u) => u.operator == UnaryOperator::Void,
                                _ => false,
                            }
                        })))
            {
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
        if self.in_durable_orchestrator() {
            let member_parts: Option<(&Expression<'_>, &str, Span)> = match expr {
                MemberExpression::StaticMemberExpression(m) => {
                    Some((&m.object, m.property.name.as_str(), m.span))
                }
                MemberExpression::ComputedMemberExpression(m) => {
                    constant_string(&m.expression).map(|prop| (&m.object, prop, m.span))
                }
                _ => None,
            };
            if let Some((object, prop, span)) = member_parts {
                if prop == "sql" && self.is_storage(object) {
                    self.push_error(
                        "PREMIER_E303",
                        span,
                        "Raw `ctx.storage.sql` is forbidden inside `premier.durable`; use typed Repository `ctx.mutate(...)`",
                        Some("Move query into a typed Drizzle Repository and call via `ctx.mutate(...)`"),
                    );
                } else if prop == "env"
                    && global_chain(object, self.scoping, &self.aliases).as_deref()
                        == Some("process")
                {
                    self.push_error(
                        "PREMIER_E243",
                        span,
                        "Ambient `process.env` is forbidden inside `premier.durable`",
                        Some("Pass configuration via explicit parameters or read environment inside `ctx.step(...)`"),
                    );
                }
            }
        }
        walk::walk_member_expression(self, expr);
    }

    fn visit_this_expression(&mut self, expr: &oxc_ast::ast::ThisExpression) {
        // In a step callback too, unless a function or class in between has its own `this`: an
        // arrow there would see the compiled workflow object, not what the source sees.
        if (self.in_durable_orchestrator() || self.durable_depth > 0) && self.own_this_depth == 0 {
            self.push_error(
                "PREMIER_E204",
                expr.span,
                "`this` is forbidden inside `premier.durable` orchestrator scopes",
                Some("Pass explicit Storable parameters instead of class `this`"),
            );
        }
    }

    fn visit_super(&mut self, expr: &oxc_ast::ast::Super) {
        if (self.in_durable_orchestrator() || self.durable_depth > 0) && self.own_this_depth == 0 {
            self.push_error(
                "PREMIER_E204",
                expr.span,
                "`super` is forbidden inside `premier.durable` orchestrator scopes",
                Some("Pass explicit Storable parameters instead of class `super`"),
            );
        }
    }

    fn visit_new_target(&mut self, expr: &oxc_ast::ast::NewTarget) {
        if self.durable_depth > 0 && self.nested_non_arrow_fn_depth == 0 {
            self.push_error(
                "PREMIER_E205",
                expr.span,
                "`new.target` is forbidden inside `premier.durable` scopes",
                Some("Use explicit parameters instead of `new.target`"),
            );
        }
    }

    fn visit_block_statement(&mut self, block: &oxc_ast::ast::BlockStatement<'a>) {
        if self.in_durable_orchestrator() {
            self.check_using_across_suspend_e230(&block.body);
        }
        walk::walk_block_statement(self, block);
    }

    fn visit_labeled_statement(&mut self, stmt: &LabeledStatement<'a>) {
        let label = stmt.label.name.as_str().to_owned();
        let is_loop = is_loop_stmt(&stmt.body);
        let added_break = self
            .finally_scopes
            .last_mut()
            .is_some_and(|s| s.break_labels.insert(label.clone()));
        let added_cont = is_loop
            && self
                .finally_scopes
                .last_mut()
                .is_some_and(|s| s.continue_labels.insert(label.clone()));
        walk::walk_labeled_statement(self, stmt);
        if added_break && let Some(s) = self.finally_scopes.last_mut() {
            s.break_labels.remove(&label);
        }
        if added_cont && let Some(s) = self.finally_scopes.last_mut() {
            s.continue_labels.remove(&label);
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
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth += 1;
        }
        walk::walk_for_in_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth = s.loop_depth.saturating_sub(1);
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
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth += 1;
        }
        walk::walk_for_of_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth = s.loop_depth.saturating_sub(1);
        }
    }

    fn visit_for_statement(&mut self, stmt: &oxc_ast::ast::ForStatement<'a>) {
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth += 1;
        }
        walk::walk_for_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth = s.loop_depth.saturating_sub(1);
        }
    }

    fn visit_while_statement(&mut self, stmt: &oxc_ast::ast::WhileStatement<'a>) {
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth += 1;
        }
        walk::walk_while_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth = s.loop_depth.saturating_sub(1);
        }
    }

    fn visit_do_while_statement(&mut self, stmt: &DoWhileStatement<'a>) {
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth += 1;
        }
        walk::walk_do_while_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.loop_depth = s.loop_depth.saturating_sub(1);
        }
    }

    fn visit_switch_statement(&mut self, stmt: &SwitchStatement<'a>) {
        if let Some(s) = self.finally_scopes.last_mut() {
            s.switch_depth += 1;
        }
        walk::walk_switch_statement(self, stmt);
        if let Some(s) = self.finally_scopes.last_mut() {
            s.switch_depth = s.switch_depth.saturating_sub(1);
        }
    }

    fn visit_try_statement(&mut self, stmt: &TryStatement<'a>) {
        self.visit_block_statement(&stmt.block);
        if let Some(handler) = &stmt.handler {
            self.visit_catch_clause(handler);
        }
        if let Some(finalizer) = &stmt.finalizer {
            if self.in_durable_orchestrator() {
                self.finally_scopes.push(FinallyScope::default());
                self.visit_block_statement(finalizer);
                self.finally_scopes.pop();
            } else {
                self.visit_block_statement(finalizer);
            }
        }
    }

    fn visit_return_statement(&mut self, stmt: &ReturnStatement<'a>) {
        if self.in_durable_orchestrator() && !self.finally_scopes.is_empty() {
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
            && let Some(scope) = self.finally_scopes.last()
        {
            let escapes = match &stmt.label {
                Some(lbl) => !scope.break_labels.contains(lbl.name.as_str()),
                None => scope.loop_depth == 0 && scope.switch_depth == 0,
            };
            if escapes {
                self.push_error(
                    "PREMIER_E231",
                    stmt.span,
                    "Abrupt `break` escaping a durable `finally` block silently swallows active exceptions/cancellations",
                    Some("Set a flag in `finally` and `break` after the `try/finally` statement"),
                );
            }
        }
        walk::walk_break_statement(self, stmt);
    }

    fn visit_continue_statement(&mut self, stmt: &ContinueStatement<'a>) {
        if self.in_durable_orchestrator()
            && let Some(scope) = self.finally_scopes.last()
        {
            let escapes = match &stmt.label {
                Some(lbl) => !scope.continue_labels.contains(lbl.name.as_str()),
                None => scope.loop_depth == 0,
            };
            if escapes {
                self.push_error(
                    "PREMIER_E231",
                    stmt.span,
                    "Abrupt `continue` escaping a durable `finally` block silently swallows active exceptions/cancellations",
                    Some("Set a flag in `finally` and `continue` after the `try/finally` statement"),
                );
            }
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
        self.visit_decorators(&class.decorators);
        if let Some(heritage) = &class.heritage {
            self.visit_class_heritage(heritage);
        }
        let own_this = self.durable_depth > 0;
        self.own_this_depth += usize::from(own_this);
        self.visit_class_body(&class.body);
        self.own_this_depth -= usize::from(own_this);
    }

    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        if self.in_durable_orchestrator() {
            for p in &arrow.params.items {
                Self::collect_binding_symbols(&p.pattern, &mut self.durable_local_symbols);
            }
        }
        if self.in_durable_orchestrator()
            && !self.allowed_durable_callback_spans.contains(&arrow.span)
            && !self.reported_uncompiled_fn_spans.contains(&arrow.span)
            && self.direct_body_contains_ctx_await(|f| {
                f.visit_formal_parameters(&arrow.params);
                f.visit_arrow_function_body(&arrow.body);
            })
        {
            self.reported_uncompiled_fn_spans.insert(arrow.span);
            self.push_error(
                "PREMIER_E202",
                arrow.span,
                "Nested arrow function cannot suspend on `ctx.*`; nested closures are not CPS-lowered",
                Some("Inline the durable call into the handler, or use `await ctx.map(...)` / `await ctx.all([...])`"),
            );
        }
        // Nested arrow functions inside `finally` have their own return scope.
        let saved_finally = std::mem::take(&mut self.finally_scopes);
        walk::walk_arrow_function_expression(self, arrow);
        self.finally_scopes = saved_finally;
    }

    fn visit_function(&mut self, func: &Function<'a>, flags: ScopeFlags) {
        if self.in_durable_orchestrator() {
            for p in &func.params.items {
                Self::collect_binding_symbols(&p.pattern, &mut self.durable_local_symbols);
            }
        }
        let is_durable_handler = self.durable_handler_fn_spans.contains(&func.span)
            || self.handler_fn == Some(func.span);
        if !is_durable_handler
            && self.in_durable_orchestrator()
            && !self.allowed_durable_callback_spans.contains(&func.span)
            && !self.reported_uncompiled_fn_spans.contains(&func.span)
            && self.direct_body_contains_ctx_await(|f| {
                f.visit_formal_parameters(&func.params);
                if let Some(body) = &func.body {
                    f.visit_function_body(body);
                }
            })
        {
            self.reported_uncompiled_fn_spans.insert(func.span);
            self.push_error(
                "PREMIER_E202",
                func.span,
                "Nested function cannot suspend on `ctx.*`; nested functions are not CPS-lowered",
                Some("Inline the durable call into the handler, or use `await ctx.map(...)` / `await ctx.all([...])`"),
            );
        }
        let saved_finally = std::mem::take(&mut self.finally_scopes);
        let own_this = self.durable_depth > 0 && !is_durable_handler;
        self.own_this_depth += usize::from(own_this);
        if !is_durable_handler {
            self.nested_non_arrow_fn_depth += 1;
        }
        walk::walk_function(self, func, flags);
        if !is_durable_handler {
            self.nested_non_arrow_fn_depth -= 1;
        }
        self.own_this_depth -= usize::from(own_this);
        self.finally_scopes = saved_finally;
    }

    fn visit_function_body(&mut self, body: &FunctionBody<'a>) {
        if self.in_durable_orchestrator() {
            self.check_using_across_suspend_e230(&body.statements);
        }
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

    #[test]
    fn nested_async_closures_with_ctx_await_rejected_except_allowed_ops() {
        let bad_local = r#"
        export const wf = premier.durable({ name: "nested" }, async (ctx) => {
            const f = async () => await ctx.step("a", () => 1);
            return f;
        });
        "#;
        let r1 = check_typescript_source("nested.ts", bad_local);
        assert!(
            r1.diagnostics.iter().any(|d| d.code == "PREMIER_E202"),
            "expected E202 for local async arrow awaiting ctx.step: {:?}",
            r1.diagnostics
        );

        let bad_helper = r#"
        export const wf = premier.durable({ name: "helper" }, async (ctx) => {
            return helper(async () => await ctx.step("a", () => 1));
        });
        "#;
        let r2 = check_typescript_source("helper.ts", bad_helper);
        assert!(
            r2.diagnostics.iter().any(|d| d.code == "PREMIER_E202"),
            "expected E202 for helper(async () => await ctx.step): {:?}",
            r2.diagnostics
        );

        let ok_ops = r#"
        export const wf = premier.durable({ name: "ok_ops" }, async (ctx, items: number[]) => {
            const a = await ctx.step("s", async () => 1);
            const b = await ctx.map(items, async (item) => await ctx.step("m", async () => item));
            const c = await ctx.all([async () => await ctx.step("x", () => 1)]);
            const d = await ctx.race([async () => await ctx.step("y", () => 2)]);
            ctx.onRollback("undo", async () => { await fetch("https://example.com"); });
            return { a, b, c, d };
        });
        "#;
        let r3 = check_typescript_source("ok_ops.ts", ok_ops);
        assert!(
            r3.diagnostics.is_empty(),
            "expected no diagnostics for allowed ctx ops & onRollback, got: {:?}",
            r3.diagnostics
        );
    }

    #[test]
    fn finally_guard_handles_do_while_switch_labels_and_nested_closures() {
        let ok_src = r#"
        export const wf = premier.durable({ name: "fin_ok" }, async (ctx, items: number[]) => {
            try {
                await ctx.step("a", () => 1);
            } finally {
                let i = 0;
                do {
                    if (i === 0) break;
                    i++;
                } while (i < 2);
                switch (i) {
                    case 0: break;
                    default: break;
                }
                const mapped = items.map((x) => { return x + 1; });
                void mapped;
            }
        });
        "#;
        let r_ok = check_typescript_source("fin_ok.ts", ok_src);
        assert!(
            r_ok.diagnostics.is_empty(),
            "expected no E231 for do..while/switch break or closure return inside finally: {:?}",
            r_ok.diagnostics
        );

        let bad_labeled = r#"
        export const wf = premier.durable({ name: "fin_lbl" }, async (ctx) => {
            outer: while (true) {
                try {
                    await ctx.step("a", () => 1);
                } finally {
                    for (let i = 0; i < 1; i++) {
                        break outer;
                    }
                }
            }
        });
        "#;
        let r_bad = check_typescript_source("fin_lbl.ts", bad_labeled);
        assert!(
            r_bad.diagnostics.iter().any(|d| d.code == "PREMIER_E231"),
            "expected E231 for labeled break escaping finally: {:?}",
            r_bad.diagnostics
        );

        let bad_cont_in_switch = r#"
        export const wf = premier.durable({ name: "fin_sw_cont" }, async (ctx) => {
            while (true) {
                try {
                    await ctx.step("a", () => 1);
                } finally {
                    switch (1) {
                        case 1: continue;
                    }
                }
            }
        });
        "#;
        let r_sw = check_typescript_source("fin_sw_cont.ts", bad_cont_in_switch);
        assert!(
            r_sw.diagnostics.iter().any(|d| d.code == "PREMIER_E231"),
            "expected E231 for continue inside switch escaping finally: {:?}",
            r_sw.diagnostics
        );
    }

    #[test]
    fn hardened_tier1_checks_cover_template_brackets_params_mutations_globals_this_arguments_sql() {
        // Template literal with >2000 `{` characters must NOT trigger E108
        let many_braces = "{".repeat(2500);
        let tpl_src = format!(
            "export const wf = premier.durable({{ name: \"tpl\" }}, async (ctx) => {{ const s = `{many_braces}`; return s; }});"
        );
        let r_tpl = check_typescript_source("tpl.ts", &tpl_src);
        assert!(
            r_tpl.parse_errors.is_empty() && r_tpl.diagnostics.is_empty(),
            "template literal braces must not trip E108: {:?}",
            r_tpl.diagnostics
        );

        // Arrow default param Date.now() and expression-bodied handler fetch()
        let param_src = r#"
        export const wf1 = premier.durable({ name: "p1" }, async (ctx, t = Date.now()) => t);
        export const wf2 = premier.durable({ name: "p2" }, async (ctx) => await fetch("https://x"));
        "#;
        let r_param = check_typescript_source("params.ts", param_src);
        assert!(
            r_param.diagnostics.iter().any(|d| d.code == "PREMIER_E243"),
            "expected E243 in arrow default param: {:?}",
            r_param.diagnostics
        );
        assert!(
            r_param.diagnostics.iter().any(|d| d.code == "PREMIER_E221"),
            "expected E221 in expression-bodied arrow: {:?}",
            r_param.diagnostics
        );

        // Hardened mutations, globals, computed sql, TS unwrapping, arguments
        let hard_src = r#"
        const outerObj: any = { x: 1 };
        export const wf = premier.durable({ name: "hard" }, async function (ctx, req) {
            outerObj.x++;
            delete outerObj.x;
            Object.assign(outerObj, { y: 2 });
            (outerObj as any).z = 3;
            const d1 = global.Date.now();
            const d2 = crypto.getRandomValues(new Uint8Array(4));
            const d3 = process.env.SECRET;
            const d4 = process.hrtime();
            const badSql = ctx.storage["sql"];
            const argVal = arguments[1];
            const state: any = { n: 0 };
            await ctx.step("mut", () => {
                const alias = state;
                alias.n++;
                delete alias.n;
                return 1;
            });
            return { d1, d2, d3, d4, badSql, argVal };
        });
        "#;
        let r_hard = check_typescript_source("hard.ts", hard_src);
        let codes: Vec<&str> = r_hard.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E202").count(),
            4,
            "expected 4 E202 (++, delete, Object.assign, as-cast assign): {codes:?}"
        );
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E231").count(),
            2,
            "expected 2 E231 (tainted alias ++ and delete): {codes:?}"
        );
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E303").count(),
            1,
            "expected 1 E303 for ctx.storage[\"sql\"]: {codes:?}"
        );
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E243").count(),
            4,
            "expected 4 E243 (global.Date.now, getRandomValues, process.env, process.hrtime): {codes:?}"
        );
        assert_eq!(
            codes.iter().filter(|&&c| c == "PREMIER_E204").count(),
            1,
            "expected 1 E204 for arguments: {codes:?}"
        );

        // `this` inside nested object methods and class expressions is allowed
        let ok_this = r#"
        export const wf = premier.durable({ name: "ok_this" }, async (ctx) => {
            const obj = { x: 1, getX() { return this.x; } };
            const C = class { v = 2; getV() { return this.v; } };
            return obj.getX() + new C().getV();
        });
        "#;
        let r_this = check_typescript_source("ok_this.ts", ok_this);
        assert!(
            r_this.diagnostics.is_empty(),
            "nested object method and class expression `this` should be allowed: {:?}",
            r_this.diagnostics
        );

        // CREATE TEMP TABLE & load_extension blocked by validate_sqlite_query
        assert_eq!(
            validate_sqlite_query("CREATE TEMP TABLE tmp (id INT)")
                .unwrap_err()
                .0,
            "PREMIER_E506"
        );
        assert_eq!(
            validate_sqlite_query("SELECT load_extension('evil.so')")
                .unwrap_err()
                .0,
            "PREMIER_E506"
        );
    }

    #[test]
    fn too_deep_at_a_multi_byte_character_reports_instead_of_panicking() {
        // Bracket-free nesting deeper than the limit, built of a two-byte identifier.
        let chain = vec!["é"; MAX_NESTING_DEPTH + 10].join(" + ");
        let res = check_typescript_source("deep.ts", &format!("const x = {chain};\n"));
        assert!(
            res.diagnostics.iter().any(|d| d.code == "PREMIER_E108"),
            "{:?}",
            res.parse_errors
        );
        let at = 10; // the first `é`
        let src = "const x = é;";
        let d = &too_deep(src, &LineIndex::new(src), at).diagnostics[0];
        assert_eq!((d.start.col_utf16, d.end.col_utf16), (10, 11));
        // An offset inside a character counts from its start.
        assert_eq!(LineIndex::new(src).line_col(src, 11).col_utf16, 10);
    }

    #[test]
    fn a_regex_literal_does_not_switch_the_bracket_guard_off() {
        let deep = "(".repeat(MAX_NESTING_DEPTH + 1);
        for prefix in [
            "const r = /`/;\n",
            "const r = /[`'\"(]/g;\n",
            "if (x) return /`/.test(s);\n",
        ] {
            assert!(
                bracket_depth_overflow(&format!("{prefix}{deep}")).is_some(),
                "guard lost after {prefix:?}"
            );
        }
        // Division is still division: `a / b / c` opens no regex.
        assert!(bracket_depth_overflow(&format!("const q = a / b / (c);\n{deep}")).is_some());
        assert!(bracket_depth_overflow("const q = a / b; const s = `x`;").is_none());
    }

    #[test]
    fn the_regex_heuristic_reads_division_after_updates_properties_and_non_ascii() {
        let deep = "(".repeat(MAX_NESTING_DEPTH + 1);
        // Each `/` divides; misread as a regex, it would swallow the backtick and hide `deep`.
        for prefix in [
            "let q = i++ / 2; const s = `x`;\n",
            "let q = i-- / 2; const s = `x`;\n",
            "let q = é / 2; const s = `x`;\n",
            "let q = obj.return / 2; const s = `x`;\n",
            "let q = obj.default / 2; const s = `x`;\n",
        ] {
            assert!(
                bracket_depth_overflow(&format!("{prefix}{deep}")).is_some(),
                "guard lost after {prefix:?}"
            );
        }
        // `export default /re/` is a regex; an escaped line end does not continue it.
        assert!(bracket_depth_overflow(&format!("export default /`/;\n{deep}")).is_some());
        assert!(
            bracket_depth_overflow(&format!("const r = /a\\\nconst s = `x`;\n{deep}")).is_some()
        );
    }

    #[test]
    fn shadowed_ctx_and_premier_do_not_count_and_temp_schema_quoting_is_uniform() {
        for sql in [
            "CREATE TABLE `temp`.foo (a INT)",
            "CREATE TABLE [temp].foo (a INT)",
            "CREATE TABLE \"TEMP\".foo (a INT)",
        ] {
            assert_eq!(
                validate_sqlite_query(sql).unwrap_err().0,
                "PREMIER_E506",
                "{sql}"
            );
        }
        assert!(validate_sqlite_query("CREATE TABLE temp (a INT)").is_ok());

        let e303 = |body: &str| {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
            );
            check_typescript_source("w.ts", &src)
                .diagnostics
                .iter()
                .filter(|d| d.code == "PREMIER_E303")
                .count()
        };
        assert_eq!(e303("return ctx.storage.sql;"), 1);
        assert_eq!(e303("return (ctx as any).storage.sql;"), 1);
        assert_eq!(
            e303("return input.xs.map((ctx: any) => ctx.storage.sql);"),
            0
        );

        // A local `premier` is not the import: its handler gives no ctx range.
        let src = "const a = premier.durable({ name: \"a\" }, async (c1) => 1);\nfunction f() { const premier = { durable: (_o: any, h: any) => h }; return premier.durable({ name: \"b\" }, async (c2: any) => 2); }\n";
        let names: Vec<String> = durable_handler_ctx_ranges("w.ts", src)
            .into_iter()
            .map(|r| r.2)
            .collect();
        assert_eq!(names, ["c1"]);

        // Function ranges are bodies plus parameter lists; class fields and static blocks are non-async scopes.
        let src = "class C { x = 1; static { } }\nasync function g(a = 1) { return a; }\n";
        let ranges = function_ranges("w.ts", src);
        assert_eq!(ranges.iter().filter(|r| !r.2).count(), 3, "{ranges:?}");
        let body = ranges.iter().find(|r| r.2).unwrap();
        assert_eq!((body.0.line, body.0.col_utf16), (1, 24), "{ranges:?}");
    }

    #[test]
    fn temp_schema_tables_continue_as_new_in_finally_and_fix_texts() {
        for sql in [
            "CREATE TABLE temp.foo (a INT)",
            "create table TEMP.foo (a INT)",
            "CREATE TABLE \"temp\".foo (a INT)",
        ] {
            assert_eq!(
                validate_sqlite_query(sql).unwrap_err().0,
                "PREMIER_E506",
                "{sql}"
            );
        }
        assert!(validate_sqlite_query("CREATE TABLE temperature (a INT)").is_ok());

        let codes = |src: &str| -> Vec<(String, Option<String>)> {
            check_typescript_source("w.ts", src)
                .diagnostics
                .into_iter()
                .map(|d| (d.code, d.suggested_fix))
                .collect()
        };
        let fin = codes(
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
                try { await ctx.step("a", () => 1); } finally { await ctx.continueAsNew(input); }
            });"#,
        );
        assert!(fin.iter().any(|(c, _)| c == "PREMIER_E231"), "{fin:?}");
        let after = codes(
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
                try { await ctx.step("a", () => 1); } finally { }
                return await ctx.continueAsNew(input);
            });"#,
        );
        assert!(after.is_empty(), "{after:?}");

        let timer = codes(
            r#"export const W = premier.durable({ name: "w" }, async (c) => { setTimeout(() => {}, 5); return 1; });"#,
        );
        let fix = timer
            .iter()
            .find(|(c, _)| c == "PREMIER_E221")
            .and_then(|(_, f)| f.clone())
            .unwrap();
        assert!(fix.contains("c.sleep(\"label\", duration)"), "{fix}");
        let args = codes(
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => { return arguments.length; });"#,
        );
        let fix = args
            .iter()
            .find(|(c, _)| c == "PREMIER_E204")
            .and_then(|(_, f)| f.clone())
            .unwrap();
        assert!(!fix.contains("...args"), "{fix}");
    }

    #[test]
    fn a_shadowed_ctx_or_premier_is_not_the_durable_one() {
        let src = r#"
            function local() { const premier = { durable: (a: any, b: any) => b }; return premier.durable({}, () => 1); }
            export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
                const a = input.xs.map((ctx: any) => ctx.now());
                return await ctx.step("s", () => a);
            });"#;
        let res = check_typescript_source("w.ts", src);
        assert_eq!(res.durable_functions_found, 1);
        let ranges = function_ranges("w.ts", "async function f() { const g = () => 1; }");
        assert_eq!(
            ranges.iter().map(|r| r.2).collect::<Vec<_>>(),
            [false, true, false, false]
        );
        // Regex literal right after `${` inside a template literal must not disable bracket_depth_overflow.
        let deep = format!(
            "const s = `${{/\\(a/}}`; const x = {}1{};",
            "(".repeat(MAX_NESTING_DEPTH + 2),
            ")".repeat(MAX_NESTING_DEPTH + 2)
        );
        assert!(bracket_depth_overflow(&deep).is_some());
    }

    #[test]
    fn indirect_calls_destructuring_writes_and_storage_aliases_are_caught() {
        let codes = |body: &str| -> Vec<String> {
            let src = format!(
                "let outer = 0;\nconst cfg = {{ a: 1 }};\nexport const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
            );
            check_typescript_source("w.ts", &src)
                .diagnostics
                .into_iter()
                .map(|d| d.code)
                .collect()
        };
        for (body, code) in [
            (r#"const x = (0, eval)("1"); return x;"#, "PREMIER_E240"),
            (
                "const x = Math.random.call(null); return x;",
                "PREMIER_E243",
            ),
            (
                "const x = Math.random.apply(null, []); return x;",
                "PREMIER_E243",
            ),
            (
                "const f = Math.random.bind(null); return f();",
                "PREMIER_E243",
            ),
            (
                "const x = Reflect.apply(Math.random, null, []); return x;",
                "PREMIER_E243",
            ),
            (
                "const d = new Date(undefined); return d.getTime();",
                "PREMIER_E243",
            ),
            (
                "const d = new Date(void 0); return d.getTime();",
                "PREMIER_E243",
            ),
            ("([outer] = [1]); return 1;", "PREMIER_E202"),
            ("({ x: cfg.a } = input); return 1;", "PREMIER_E202"),
            ("[cfg.a = 2] = input.xs; return 1;", "PREMIER_E202"),
            (
                r#"const o = { a: 1 }; await ctx.step("s", () => { ({ a: o.a } = { a: 2 }); return 1; }); return o;"#,
                "PREMIER_E231",
            ),
            (
                r#"const o = { a: 1 }; await ctx.step("s", () => { [o.a] = [3]; return 1; }); return o;"#,
                "PREMIER_E231",
            ),
            (
                r#"let n = 0; await ctx.step("s", () => { ({ n } = { n: 2 }); return 1; }); return n;"#,
                "PREMIER_E231",
            ),
            (
                r#"const s = ctx.storage; return s.sql.exec("select 1");"#,
                "PREMIER_E303",
            ),
            (
                "const { storage } = ctx; return storage.sql;",
                "PREMIER_E303",
            ),
            ("const { sql } = ctx.storage; return sql;", "PREMIER_E303"),
        ] {
            assert!(
                codes(body).iter().any(|c| c == code),
                "{body}: {:?}",
                codes(body)
            );
        }
        for fine in [
            "const d = new Date(input.t); return d.getTime();",
            "return Math.max.call(null, 1, 2);",
            r#"const { a } = input; let b; [b] = [a]; return b;"#,
            r#"return await ctx.step("s", () => { const o = { a: 1 }; ({ a: o.a } = { a: 2 }); return o.a; });"#,
        ] {
            assert!(codes(fine).is_empty(), "{fine}: {:?}", codes(fine));
        }
    }
}
