// SPDX-License-Identifier: MIT OR Apache-2.0
//! ADR-0029. Check what the AST and migration catalog can prove. Dynamic
//! requests still pass through the same bounds in the runtime search adapter.

use super::*;
use oxc_ast::ast::{Argument, ImportDeclarationSpecifier, ModuleExportName, UnaryOperator};
use premier_oxc::{durable_ctx, is_premier_durable_call};
use sqlparser::ast::{ColumnDef, ColumnOption, CreateTable, SqliteTableOption, TableConstraint};

const INVALID: &str = "PREMIER_E518";
const UNBOUNDED: &str = "PREMIER_E519";

#[derive(Default, Debug, Clone)]
pub(super) struct Table {
    rowid: Option<String>,
    text: HashSet<String>,
}

impl Table {
    pub(super) fn from_ddl(ct: &CreateTable) -> Self {
        let mut table = Self::default();
        let without_rowid = ct
            .sqlite_table_options
            .options
            .contains(&SqliteTableOption::WithoutRowid);
        for col in &ct.columns {
            table.add(col);
            if without_rowid || !col.data_type.to_string().eq_ignore_ascii_case("INTEGER") {
                continue;
            }
            let inline = col
                .options
                .iter()
                .any(|opt| matches!(opt.option, ColumnOption::PrimaryKey(_)));
            let separate = ct.constraints.iter().any(|constraint| {
                matches!(constraint, TableConstraint::PrimaryKey(pk)
                    if matches!(pk.columns.as_slice(), [c] if matches!(&c.column.expr,
                        SqlExpr::Identifier(id) if id.value.eq_ignore_ascii_case(&col.name.value))))
            });
            if inline || separate {
                table.rowid = Some(col.name.value.to_ascii_lowercase());
            }
        }
        table
    }

    pub(super) fn add(&mut self, column: &ColumnDef) {
        if column.data_type.to_string().eq_ignore_ascii_case("TEXT") {
            self.text.insert(column.name.value.to_ascii_lowercase());
        }
    }

    pub(super) fn remove(&mut self, column: &str) {
        let column = column.to_ascii_lowercase();
        self.text.remove(&column);
        if self.rowid.as_ref() == Some(&column) {
            self.rowid = None;
        }
    }

    pub(super) fn rename(&mut self, old: &str, new: &str) {
        let old = old.to_ascii_lowercase();
        if self.text.remove(&old) {
            self.text.insert(new.to_ascii_lowercase());
        }
        if self.rowid.as_ref() == Some(&old) {
            self.rowid = Some(new.to_ascii_lowercase());
        }
    }
}

#[derive(Clone)]
enum Binding {
    Namespace,
    Search,
    Factory,
    Handle,
    Context,
    Vector(Option<f64>, Option<String>),
    Number(f64),
    Text(String),
}

fn api(name: &str) -> Option<Binding> {
    match name {
        "search" => Some(Binding::Search),
        "createSearch" => Some(Binding::Factory),
        _ => None,
    }
}

pub(super) fn check(
    program: &Program<'_>,
    scoping: &Scoping,
    catalog: &SchemaCatalog,
    source: &str,
    line_index: &LineIndex,
    diagnostics: &mut Vec<PremierDiagnostic>,
) {
    let mut bindings = HashMap::new();
    for stmt in &program.body {
        let Statement::ImportDeclaration(imp) = stmt else {
            continue;
        };
        if imp.source.value.as_str() != Some("@premierdev/runtime/search") {
            continue;
        }
        for spec in imp.specifiers.iter().flatten() {
            let (sym, kind) = match spec {
                ImportDeclarationSpecifier::ImportSpecifier(s) => {
                    let name = match &s.imported {
                        ModuleExportName::IdentifierName(id) => id.name.as_str(),
                        ModuleExportName::IdentifierReference(id) => id.name.as_str(),
                        ModuleExportName::StringLiteral(s) => s.value.as_str().unwrap_or_default(),
                    };
                    (s.local.symbol_id.get(), api(name))
                }
                ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => {
                    (s.local.symbol_id.get(), Some(Binding::Namespace))
                }
                _ => continue,
            };
            if let (Some(sym), Some(kind)) = (sym, kind) {
                bindings.insert(sym, kind);
            }
        }
    }
    Checks {
        scoping,
        bindings,
        catalog,
        source,
        line_index,
        diagnostics,
    }
    .visit_program(program);
}

struct Checks<'s> {
    scoping: &'s Scoping,
    bindings: HashMap<SymbolId, Binding>,
    catalog: &'s SchemaCatalog,
    source: &'s str,
    line_index: &'s LineIndex,
    diagnostics: &'s mut Vec<PremierDiagnostic>,
}

fn arg<'e, 'a>(call: &'e CallExpression<'a>, index: usize) -> Option<&'e Expression<'a>> {
    call.arguments
        .get(index)
        .and_then(Argument::as_expression)
        .map(Expression::get_inner_expression)
}

// JS applies object properties in source order. A spread or computed key
// after a literal can replace it, so that field becomes unknown.
fn field<'e, 'a>(obj: &'e Expression<'a>, key: &str) -> Option<&'e Expression<'a>> {
    let Expression::ObjectExpression(o) = obj.get_inner_expression() else {
        return None;
    };
    for p in o.properties.iter().rev() {
        let ObjectPropertyKind::ObjectProperty(p) = p else {
            return None;
        };
        if p.key.is_computed() {
            return None;
        }
        if prop_key_name(&p.key)? == key {
            return Some(p.value.get_inner_expression());
        }
    }
    None
}

fn missing(obj: &Expression<'_>, key: &str) -> bool {
    matches!(obj.get_inner_expression(), Expression::ObjectExpression(o)
        if o.properties.iter().all(|p|
            matches!(p, ObjectPropertyKind::ObjectProperty(p)
                if !p.key.is_computed() && prop_key_name(&p.key).is_some_and(|name| name != key))))
}

fn valid_ident(name: &str) -> bool {
    name.len() <= 63
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !is_reserved_internal_ident(name)
        && !is_pragma_tvf(name)
        && !matches!(name, "rowid" | "rank" | "oid" | "fts5" | "constructor")
}

impl Checks<'_> {
    fn report(&mut self, code: &'static str, span: Span, msg: &str) {
        push_diag(
            self.diagnostics,
            self.source,
            self.line_index,
            DiagnosticSeverity::Error,
            code,
            span,
            msg.into(),
            None,
        );
    }

    fn resolve(&self, expr: &Expression<'_>) -> Option<Binding> {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                let sym = self
                    .scoping
                    .get_reference(id.reference_id.get()?)
                    .symbol_id();
                match sym {
                    Some(sym) => self.bindings.get(&sym).cloned(),
                    None if id.name == "NaN" || id.name == "Infinity" => {
                        Some(Binding::Number(f64::INFINITY))
                    }
                    _ => None,
                }
            }
            Expression::NumericLiteral(n) => Some(Binding::Number(n.value)),
            Expression::UnaryExpression(u) if u.operator == UnaryOperator::UnaryNegation => {
                Some(Binding::Number(-self.number(&u.argument)?))
            }
            Expression::StaticMemberExpression(m)
                if matches!(self.resolve(&m.object), Some(Binding::Namespace)) =>
            {
                api(m.property.name.as_str())
            }
            Expression::CallExpression(call) => match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(m)
                    if m.property.name == "vector"
                        && matches!(self.resolve(&m.object), Some(Binding::Search)) =>
                {
                    let opts = arg(call, 1)?;
                    Some(Binding::Vector(
                        field(opts, "dimensions").and_then(|e| self.number(e)),
                        field(opts, "modelId").and_then(|e| self.text(e)),
                    ))
                }
                callee if matches!(self.resolve(callee), Some(Binding::Factory)) => {
                    Some(Binding::Handle)
                }
                _ => None,
            },
            _ => static_string_value(expr).map(Binding::Text),
        }
    }

    fn number(&self, expr: &Expression<'_>) -> Option<f64> {
        if let Some(Binding::Number(n)) = self.resolve(expr) {
            Some(n)
        } else {
            None
        }
    }

    fn text(&self, expr: &Expression<'_>) -> Option<String> {
        if let Some(Binding::Text(text)) = self.resolve(expr) {
            Some(text)
        } else {
            None
        }
    }

    fn index(&mut self, call: &CallExpression<'_>, vector: bool) {
        let Some(opts) = arg(call, 1) else { return };
        let table = arg(call, 0).and_then(|e| self.text(e));
        let schema = table
            .as_ref()
            .and_then(|name| self.catalog.search_tables.get(name));
        let name = field(opts, "name").and_then(|e| self.text(e));
        if missing(opts, "name") || name.iter().chain(table.iter()).any(|s| !valid_ident(s)) {
            self.report(
                INVALID,
                call.span,
                "Search tables and indexes require lowercase, non-reserved SQL identifiers",
            );
        }
        if schema.is_some_and(|t| t.rowid.as_deref() != Some("doc_id")) {
            self.report(
                INVALID,
                call.span,
                "An indexed table requires doc_id INTEGER PRIMARY KEY and cannot be WITHOUT ROWID",
            );
        }
        if vector {
            self.vector(opts);
            return;
        }
        if field(opts, "tokenizer")
            .and_then(|e| self.text(e))
            .is_some_and(|s| s != "unicode61 remove_diacritics 2")
        {
            self.report(INVALID, opts.span(), "Unsupported FTS tokenizer");
        }
        if missing(opts, "columns") {
            self.report(
                INVALID,
                opts.span(),
                "An FTS index requires indexed TEXT columns",
            );
        }
        let Some(Expression::ArrayExpression(cols)) = field(opts, "columns") else {
            return;
        };
        if cols.elements.is_empty() || cols.elements.len() > 96 {
            self.report(INVALID, cols.span, "An FTS index requires 1..96 columns");
        }
        let mut seen = HashSet::new();
        for item in &cols.elements {
            let Some(col) = item.as_expression().and_then(|e| self.text(e)) else {
                continue;
            };
            if !valid_ident(&col)
                || matches!(col.as_str(), "doc_id" | "tenant_id")
                || name.as_ref() == Some(&col)
                || !seen.insert(col.clone())
                || schema.is_some_and(|s| !s.text.contains(&col))
            {
                self.report(
                    INVALID,
                    item.span(),
                    &format!("Expected a unique, non-reserved TEXT column, got `{col}`"),
                );
            }
        }
    }

    fn vector(&mut self, opts: &Expression<'_>) {
        let dim = field(opts, "dimensions").and_then(|e| self.number(e));
        let tier = field(opts, "tier").and_then(|e| self.text(e));
        let local = missing(opts, "tier") || tier.as_deref() == Some("local");
        if missing(opts, "dimensions")
            || missing(opts, "modelId")
            || dim.is_some_and(|d| d.fract() != 0. || !(384.0..=1536.0).contains(&d))
            || field(opts, "modelId")
                .and_then(|e| self.text(e))
                .is_some_and(|s| s.trim().is_empty() || s.encode_utf16().count() > 256)
            || tier.is_some_and(|s| !matches!(s.as_str(), "local" | "adapter"))
            || field(opts, "quantization")
                .and_then(|e| self.text(e))
                .is_some_and(|s| !matches!(s.as_str(), "binary" | "int8"))
        {
            self.report(INVALID, opts.span(), "Search vectors require a model, 384..1536 dimensions and supported tier and quantization");
        }
        if let Some(chunks) = field(opts, "maxChunks")
            && let Some(n) = self.number(chunks)
            && (n.fract() != 0.
                || !(1.0..=9_007_199_254_740_991.0).contains(&n)
                || (local && dim.is_some_and(|d| d * n > 20_000_000.)))
        {
            self.report(
                UNBOUNDED,
                chunks.span(),
                "Local search requires positive maxChunks and maxChunks × dimensions <= 20,000,000",
            );
        }
    }

    fn query(&mut self, opts: &Expression<'_>, workflow: bool, vector: Option<Binding>) {
        if missing(opts, "limit")
            || field(opts, "limit").is_some_and(|e| {
                self.number(e)
                    .is_some_and(|n| n.fract() != 0. || !(1.0..=100.0).contains(&n))
                    || matches!(
                        e,
                        Expression::StringLiteral(_)
                            | Expression::NullLiteral(_)
                            | Expression::BooleanLiteral(_)
                    )
            })
        {
            self.report(
                UNBOUNDED,
                opts.span(),
                "Search requires an integer limit in 1..100",
            );
        }
        if workflow
            && (missing(opts, "index") || (missing(opts, "query") && missing(opts, "embedding")))
        {
            self.report(
                INVALID,
                opts.span(),
                "Workflow search requires a registered index and query or embedding",
            );
        }
        if field(opts, "mode")
            .and_then(|e| self.text(e))
            .is_some_and(|s| !matches!(s.as_str(), "all" | "any"))
        {
            self.report(INVALID, opts.span(), "Search mode must be all or any");
        }
        self.embedding(opts, vector);
    }

    fn embedding(&mut self, opts: &Expression<'_>, vector: Option<Binding>) {
        let Some(value) = field(opts, "embedding") else {
            return;
        };
        let mut dimension = None;
        if let Some(Binding::Vector(dim, model)) = vector {
            dimension = dim;
            if let (Some(expected), Some(actual)) =
                (model, field(opts, "modelId").and_then(|e| self.text(e)))
                && actual != expected
            {
                self.report(
                    INVALID,
                    value.span(),
                    "Embedding model differs from the vector index",
                );
            }
        }
        let data = match value {
            Expression::NewExpression(n)
                if matches!(&n.callee, Expression::Identifier(id) if id.name == "Float32Array" &&
                id.reference_id.get().is_some_and(|r| self.scoping.get_reference(r).symbol_id().is_none())) =>
            {
                let Some(first) = n.arguments.first().and_then(Argument::as_expression) else {
                    return;
                };
                if self.number(first).is_some() {
                    self.report(
                        INVALID,
                        n.span,
                        "A zero-initialized embedding has zero norm",
                    );
                    return;
                }
                first.get_inner_expression()
            }
            other => other,
        };
        let Expression::ArrayExpression(array) = data else {
            return;
        };
        if array.elements.iter().any(|v| v.as_expression().is_none()) {
            return;
        }
        let len = array.elements.len();
        if !(384..=1536).contains(&len) || dimension.is_some_and(|n| n != len as f64) {
            self.report(
                INVALID,
                array.span,
                "Embedding length must match the vector index dimensions (384..1536)",
            );
            return;
        }
        let mut norm_sq = 0.;
        let mut dynamic = false;
        for v in &array.elements {
            if let Some(n) = v.as_expression().and_then(|e| self.number(e)) {
                norm_sq += f64::from(n as f32).powi(2);
            } else {
                dynamic = true;
            }
        }
        if !norm_sq.is_finite() || (!dynamic && norm_sq.sqrt() <= 1e-12) {
            self.report(INVALID, array.span, "Expected a finite, nonzero embedding");
        }
    }

    fn call(&mut self, call: &CallExpression<'_>) {
        if matches!(self.resolve(&call.callee), Some(Binding::Factory))
            && let Some(opts) = arg(call, 1)
            && field(opts, "isolation")
                .and_then(|e| self.text(e))
                .as_deref()
                == Some("shared")
            && (missing(opts, "tenantId")
                || field(opts, "tenantId")
                    .and_then(|e| self.text(e))
                    .is_some_and(|s| {
                        s.contains('\0')
                            || s.encode_utf16().count() > 512
                            || !s.chars().any(char::is_alphanumeric)
                    }))
        {
            self.report(
                UNBOUNDED,
                opts.span(),
                "Shared search requires an authenticated tenantId",
            );
        }
        let Expression::StaticMemberExpression(member) = call.callee.get_inner_expression() else {
            return;
        };
        let method = member.property.name.as_str();
        let opts = arg(call, 1);
        match (self.resolve(&member.object), method) {
            (Some(Binding::Search), "fts" | "vector") => self.index(call, method == "vector"),
            (Some(Binding::Context), "search") => {
                if let Some(opts) = opts {
                    self.query(opts, true, None);
                } else if call.arguments.len() < 2 {
                    self.report(
                        UNBOUNDED,
                        call.span,
                        "Workflow search requires a bounded request",
                    );
                }
            }
            (Some(Binding::Handle), "lexical" | "semantic" | "hybrid") => {
                if let Some(opts) = opts {
                    self.query(
                        opts,
                        false,
                        field(opts, "vectorIndex").and_then(|e| self.resolve(e)),
                    );
                }
            }
            (Some(Binding::Handle), "put" | "index") => {
                if let Some(opts) = opts {
                    self.embedding(opts, arg(call, 0).and_then(|e| self.resolve(e)));
                }
            }
            _ => {}
        }
    }
}

impl<'a> Visit<'a> for Checks<'_> {
    fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
        if decl.kind == VariableDeclarationKind::Const {
            for d in &decl.declarations {
                if let BindingPattern::BindingIdentifier(id) = &d.id
                    && let Some(sym) = id.symbol_id.get()
                    && let Some(binding) = d.init.as_ref().and_then(|expr| self.resolve(expr))
                {
                    self.bindings.insert(sym, binding);
                }
            }
        }
        walk::walk_variable_declaration(self, decl);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_premier_durable_call(call, Some(self.scoping))
            && let Ok(ctx) = durable_ctx(call, Some(self.scoping))
            && let Some(sym) = ctx.sym
        {
            self.bindings.insert(sym, Binding::Context);
        }
        self.call(call);
        walk::walk_call_expression(self, call);
    }
}
