// SPDX-License-Identifier: MIT OR Apache-2.0
//! Repository handler AST checker, SQL template scanner, and context escape checks.

use super::*;

pub(super) enum HandlerBody<'a> {
    Arrow(&'a oxc_ast::ast::ArrowFunctionExpression<'a>),
    Func(&'a Function<'a>),
}

#[derive(Clone)]
pub(super) enum SqlTemplatePart {
    Chunk(String),
    Param(usize),
}

#[derive(Clone)]
pub(super) struct StaticSqlFrag {
    parts: Vec<SqlTemplatePart>,
    param_count: usize,
    tenant_params: HashSet<usize>,
}

fn render_sql_parts(parts: &[SqlTemplatePart]) -> String {
    let mut out = String::new();
    for p in parts {
        match p {
            SqlTemplatePart::Chunk(s) => out.push_str(s),
            SqlTemplatePart::Param(n) => {
                out.push('?');
                out.push_str(&n.to_string());
            }
        }
    }
    out
}

pub(super) struct RepoHandlerChecker<'a> {
    pub(super) source: &'a str,
    pub(super) line_index: &'a LineIndex,
    pub(super) scoping: &'a Scoping,
    pub(super) aliases: &'a ImportedAliases,
    pub(super) catalog: &'a SchemaCatalog,
    pub(super) drizzle_tables: &'a HashMap<String, DrizzleTableInfo>,
    pub(super) drizzle_table_syms: &'a HashMap<SymbolId, DrizzleTableInfo>,
    pub(super) exported_name_counts: &'a HashMap<String, usize>,
    pub(super) diagnostics: &'a mut Vec<PremierDiagnostic>,
    pub(super) mode: RepoMode,
    pub(super) tenant_bound: bool,
    pub(super) cell_global_tables: &'a HashSet<String>,
    pub(super) has_column_contract: bool,
    pub(super) ctx_symbol: Option<SymbolId>,
    pub(super) ctx_name: String,
    pub(super) tenant_symbols: HashSet<SymbolId>,
    pub(super) const_sql_frags: HashMap<SymbolId, StaticSqlFrag>,
    pub(super) any_sql_frag_syms: HashSet<SymbolId>,
    pub(super) nested_fn_depth: usize,
    pub(super) checked_drizzle_roots: HashSet<(u32, u32)>,
    pub(super) allowed_ctx_ref_spans: HashSet<(u32, u32)>,
    pub(super) allowed_ctx_sql_spans: HashSet<(u32, u32)>,
    pub(super) allowed_ctx_db_spans: HashSet<(u32, u32)>,
    pub(super) allowed_sql_ref_spans: HashSet<(u32, u32)>,
}

impl<'a> RepoHandlerChecker<'a> {
    pub(super) fn mark_allowed_ctx_ident(&mut self, expr: &Expression<'_>) {
        if let Expression::Identifier(id) = expr.get_inner_expression()
            && self.is_ctx_ident(expr)
        {
            self.allowed_ctx_ref_spans
                .insert((id.span.start, id.span.end));
        }
    }

    pub(super) fn mark_allowed_sql_tag_expr(&mut self, expr: &Expression<'_>) {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                self.allowed_sql_ref_spans
                    .insert((id.span.start, id.span.end));
            }
            Expression::StaticMemberExpression(m) => {
                self.allowed_sql_ref_spans
                    .insert((m.span.start, m.span.end));
                if let Expression::Identifier(id) = m.object.get_inner_expression() {
                    self.allowed_sql_ref_spans
                        .insert((id.span.start, id.span.end));
                }
            }
            _ => {}
        }
    }
    pub(super) fn ref_symbol(
        &self,
        id: &oxc_ast::ast::IdentifierReference<'_>,
    ) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
    }

    pub(super) fn is_ctx_ident(&self, expr: &Expression<'_>) -> bool {
        let Expression::Identifier(id) = expr.get_inner_expression() else {
            return false;
        };
        if let Some(ctx_sym) = self.ctx_symbol {
            self.ref_symbol(id) == Some(ctx_sym)
        } else {
            !self.ctx_name.is_empty() && id.name.as_str() == self.ctx_name.as_str()
        }
    }

    pub(super) fn is_ctx_member(&self, expr: &Expression<'_>, prop: &str) -> bool {
        matches!(
            expr.get_inner_expression(),
            Expression::StaticMemberExpression(m) if self.is_ctx_ident(&m.object) && m.property.name == prop
        )
    }

    pub(super) fn is_tenant_id_expr(&self, expr: &Expression<'_>) -> bool {
        match expr.get_inner_expression() {
            Expression::StaticMemberExpression(m) => {
                self.is_ctx_ident(&m.object) && m.property.name == "tenantId"
            }
            Expression::Identifier(id) => self
                .ref_symbol(id)
                .is_some_and(|sym| self.tenant_symbols.contains(&sym)),
            _ => false,
        }
    }

    fn is_ctx_escape_expr(&self, expr: &Expression<'_>) -> bool {
        self.is_ctx_ident(expr)
            || self.is_ctx_member(expr, "sql")
            || self.is_ctx_member(expr, "db")
            || self.is_ctx_member(expr, "storage")
    }

    fn check_sql_client_call(&mut self, call: &CallExpression<'_>, method: &str) {
        if self.mode == RepoMode::Read && matches!(method, "run" | "returningAll" | "returningOne")
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E505",
                call.span,
                format!(
                    "Write method `ctx.sql.{method}(...)` is forbidden inside repository queries"
                ),
                Some(
                    "Move this operation to `mutations` or use `all`/`one`/`maybeOne` with a SELECT query",
                ),
            );
        }

        // P0-B: Reject missing or spread arguments (`ctx.sql.all(...args)`) fail-closed!
        if call.arguments.is_empty() || call.arguments.iter().any(|a| a.as_expression().is_none()) {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                call.span,
                format!(
                    "`ctx.sql.{method}(...)` requires explicit non-spread arguments so static SQL & tenant checks can verify it"
                ),
                Some("Pass a `sql\\`...\\`` tagged template directly without argument spreads"),
            );
            return;
        }
        let Some(first_arg) = call.arguments.first().and_then(|a| a.as_expression()) else {
            return;
        };

        let mut sql_text = String::new();
        let mut param_count: usize = 0;
        let mut tenant_params: HashSet<usize> = HashSet::new();
        let mut is_static = false;

        match first_arg.get_inner_expression() {
            Expression::TaggedTemplateExpression(tt)
                if self.aliases.is_sql_tag(&tt.tag, Some(self.scoping)) =>
            {
                if call.arguments.len() > 1 {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        call.span,
                        "Cannot pass a separate parameter array alongside a `sql\\`...\\`` SqlFragment".into(),
                        None,
                    );
                    return;
                }
                self.mark_allowed_sql_tag_expr(&tt.tag);
                let mut parts: Vec<SqlTemplatePart> = Vec::new();
                if self.extract_sql_template(tt, &mut parts, &mut param_count, &mut tenant_params) {
                    sql_text = render_sql_parts(&parts);
                    is_static = true;
                }
            }
            Expression::Identifier(id) => {
                if let Some(sym) = self.ref_symbol(id)
                    && let Some(frag) = self.const_sql_frags.get(&sym)
                {
                    if call.arguments.len() > 1 {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Cannot pass a separate parameter array alongside a `sql\\`...\\`` SqlFragment".into(),
                            None,
                        );
                        return;
                    }
                    sql_text = render_sql_parts(&frag.parts);
                    param_count = frag.param_count;
                    tenant_params = frag.tenant_params.clone();
                    is_static = true;
                }
            }
            other => {
                if let Some(s) = static_string_value(other) {
                    if s.contains('\0') {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            first_arg.span(),
                            "NUL byte is forbidden inside SQL query text".into(),
                            None,
                        );
                        return;
                    }
                    sql_text = s;
                    is_static = true;
                    if let Some(second) = call.arguments.get(1).and_then(|a| a.as_expression()) {
                        match second.get_inner_expression() {
                            Expression::ArrayExpression(arr) => {
                                for (idx, elem) in arr.elements.iter().enumerate() {
                                    // P0-4: Array spread/elision shifts every subsequent `?N` placeholder dynamically!
                                    if matches!(
                                        elem,
                                        oxc_ast::ast::ArrayExpressionElement::SpreadElement(_)
                                            | oxc_ast::ast::ArrayExpressionElement::Elision(_)
                                    ) {
                                        push_diag(
                                            self.diagnostics,
                                            self.source,
                                            self.line_index,
                                            DiagnosticSeverity::Error,
                                            "PREMIER_E507",
                                            second.span(),
                                            "Dynamic array spread/hole in SQL parameter list prevents static tenant placeholder verification".into(),
                                            Some("Use a `sql\\`...\\`` tagged template or pass an explicit parameter array without spreads"),
                                        );
                                        return;
                                    }
                                    param_count += 1;
                                    if let Some(e) = elem.as_expression()
                                        && self.is_tenant_id_expr(e)
                                    {
                                        tenant_params.insert(idx + 1);
                                    }
                                }
                            }
                            _ => {
                                // Non-literal params variable: cannot prove tenant placeholder positions!
                                if self.tenant_bound {
                                    push_diag(
                                        self.diagnostics,
                                        self.source,
                                        self.line_index,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E507",
                                        second.span(),
                                        "Non-literal SQL parameter array prevents static tenant placeholder verification".into(),
                                        Some("Use a `sql\\`...\\`` tagged template or an inline parameter array literal"),
                                    );
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        }

        if !is_static {
            if !self.has_column_contract {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    first_arg.span(),
                    "Dynamic SQL requires an explicit `columns: { reads, writes }` contract on the repository method".into(),
                    Some("Use a static `sql\\`...\\`` tagged template or declare `columns: { reads: [...], writes: [...] }`"),
                );
            }
            return;
        }

        if param_count > MAX_BOUND_PARAMS {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E515",
                call.span,
                format!(
                    "SQL query binds {param_count} parameters, exceeding DO SQLite's {MAX_BOUND_PARAMS}-parameter limit"
                ),
                Some("Batch parameters or pass a JSON array via json_each()"),
            );
        }
        if sql_text.len() > MAX_SQL_BYTES {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E515",
                call.span,
                format!(
                    "SQL statement is {} bytes, exceeding DO SQLite's {MAX_SQL_BYTES}-byte limit",
                    sql_text.len()
                ),
                None,
            );
        }

        self.validate_parsed_sql(&sql_text, &tenant_params, call.span);
    }

    pub(super) fn extract_sql_template(
        &mut self,
        tt: &oxc_ast::ast::TaggedTemplateExpression<'_>,
        parts: &mut Vec<SqlTemplatePart>,
        param_count: &mut usize,
        tenant_params: &mut HashSet<usize>,
    ) -> bool {
        self.mark_allowed_sql_tag_expr(&tt.tag);
        let quasis = &tt.quasi.quasis;
        let exprs = &tt.quasi.expressions;
        // P0-A: Maintain a SINGLE continuous SQL quote/comment lexer state across ALL chunks!
        // Rejects raw placeholders (?, :name, @name, $name), `${...}` inside open quotes/comments,
        // and unterminated quotes/block-comments — 100% identical to runtime `sqlTag`!
        let mut lex_state = SqlLexState::None;
        for (i, q) in quasis.iter().enumerate() {
            // Round-5 P0 #1: Reject invalid template escapes (e.g. `\u`) where cooked is `None`!
            // Never fall back to `raw`, which diverges from JS runtime `strings[i] === undefined`!
            let Some(chunk) = q.value.cooked.and_then(|c| c.as_str()) else {
                return false;
            };
            let (next_state, has_raw_ph) = scan_sql_quasi(chunk, lex_state);
            if has_raw_ph {
                return false;
            }
            lex_state = next_state;
            if !chunk.is_empty() {
                parts.push(SqlTemplatePart::Chunk(chunk.to_string()));
            }
            if let Some(expr) = exprs.get(i) {
                if lex_state != SqlLexState::None {
                    return false;
                }
                let inner = expr.get_inner_expression();
                // 1. Explicit `sql.embed(frag)` composition: replay structured parts (zero text shifting!)
                if self.aliases.is_sql_embed_call(inner, Some(self.scoping)) {
                    let Expression::CallExpression(call) = inner else {
                        return false;
                    };
                    if let Expression::StaticMemberExpression(m) =
                        call.callee.get_inner_expression()
                    {
                        self.mark_allowed_sql_tag_expr(&m.object);
                    }
                    let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) else {
                        return false;
                    };
                    match arg.get_inner_expression() {
                        Expression::TaggedTemplateExpression(sub)
                            if self.aliases.is_sql_tag(&sub.tag, Some(self.scoping)) =>
                        {
                            if !self.extract_sql_template(sub, parts, param_count, tenant_params) {
                                return false;
                            }
                            continue;
                        }
                        Expression::Identifier(id) => {
                            if let Some(sym) = self.ref_symbol(id)
                                && let Some(frag) = self.const_sql_frags.get(&sym).cloned()
                            {
                                let offset = *param_count;
                                for p in &frag.parts {
                                    match p {
                                        SqlTemplatePart::Chunk(s) => {
                                            parts.push(SqlTemplatePart::Chunk(s.clone()));
                                        }
                                        SqlTemplatePart::Param(n) => {
                                            parts.push(SqlTemplatePart::Param(offset + n));
                                        }
                                    }
                                }
                                for tp in &frag.tenant_params {
                                    tenant_params.insert(offset + tp);
                                }
                                *param_count += frag.param_count;
                                continue;
                            }
                            return false;
                        }
                        _ => return false,
                    }
                }
                // 2. Raw `sql\`...\`` or known `SqlFragment` variable in plain `${...}` position -> reject as dynamic (matches runtime E507!)
                if matches!(inner, Expression::TaggedTemplateExpression(sub) if self.aliases.is_sql_tag(&sub.tag, Some(self.scoping)))
                {
                    return false;
                }
                if let Expression::Identifier(id) = inner
                    && let Some(sym) = self.ref_symbol(id)
                    && self.any_sql_frag_syms.contains(&sym)
                {
                    return false;
                }
                // 3. Normal scalar parameter binding
                *param_count += 1;
                let idx = *param_count;
                if self.is_tenant_id_expr(inner) {
                    tenant_params.insert(idx);
                }
                parts.push(SqlTemplatePart::Param(idx));
            }
        }
        // A template must end outside quotes and line comments.
        lex_state == SqlLexState::None
    }

    pub(super) fn validate_parsed_sql(
        &mut self,
        sql: &str,
        tenant_params: &HashSet<usize>,
        span: Span,
    ) {
        let dialect = SQLiteDialect {};
        let stmts = match SqlParser::parse_sql(&dialect, sql) {
            Ok(s) => s,
            Err(e) => {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E506",
                    span,
                    format!("Invalid SQLite query in repository: {e}"),
                    Some(
                        "Ensure SQL syntax is valid and interpolations are only used in value positions",
                    ),
                );
                return;
            }
        };
        if stmts.len() != 1 {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E506",
                span,
                format!(
                    "Exactly one SQL statement is allowed per repository query call (found {})",
                    stmts.len()
                ),
                None,
            );
            return;
        }
        let stmt = &stmts[0];

        // 1. Statement kind allowlist + ReadOnly enforcement (including `WITH ... INSERT/UPDATE/DELETE`!)
        let is_write = match stmt {
            SqlStatement::Query(q) => query_is_dml_write(q),
            SqlStatement::Insert(_) | SqlStatement::Update(_) | SqlStatement::Delete(_) => true,
            _ => {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E506",
                    span,
                    "Forbidden SQL statement inside repository handler (only SELECT, INSERT, UPDATE, DELETE are allowed)".into(),
                    Some("Move DDL to premier.migrations.define([...]) and never issue PRAGMA/ATTACH/BEGIN/COMMIT"),
                );
                return;
            }
        };
        if is_write && self.mode == RepoMode::Read {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E505",
                span,
                "Write SQL statement (INSERT/UPDATE/DELETE, including WITH ... DML) is forbidden inside repository queries".into(),
                Some("Move this write into `mutations`"),
            );
        }

        // 2. Check for reserved internal tables/identifiers, load_extension, & pragma_* TVFs (E303 / E506)
        if let Err((code, msg)) = check_sql_reserved_and_funcs(stmt) {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                code,
                span,
                msg,
                None,
            );
            return;
        }

        // 3. Schema-aware table/column resolution (E508) & SELECT * warning (W301)
        let mut schema_diags: Vec<(DiagnosticSeverity, &'static str, String)> = Vec::new();
        validate_stmt_schema(stmt, self.catalog, &mut schema_diags);
        for (sev, code, msg) in schema_diags {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                sev,
                code,
                span,
                msg,
                None,
            );
        }

        // 4. Full recursive tenant-bound isolation proof (E509)
        if self.tenant_bound
            && let Err(msg) = check_stmt_tenant_bound(
                stmt,
                tenant_params,
                self.cell_global_tables,
                self.catalog,
                &HashSet::new(),
            )
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E509",
                span,
                msg,
                Some(
                    "Scope every non-global table and subquery with top-level conjunctive `AND tenant_id = ${ctx.tenantId}` (or declare `cellGlobalTables` / `tenantBound: false`)",
                ),
            );
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqlLexState {
    None,
    Single,
    Double,
    Backtick,
    Bracket,
    LineComment,
    BlockComment,
}

/// Scan one SQL template quasi while preserving continuous SQLite quote/comment state across chunks.
/// Rejects raw `?`, `:name`, `@name`, `$name` placeholders outside quotes/comments (exact mirror of runtime `scanSqlQuasi`!).
fn scan_sql_quasi(chunk: &str, initial_state: SqlLexState) -> (SqlLexState, bool) {
    let mut state = initial_state;
    let bytes = chunk.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == 0 {
            return (state, true);
        }
        match state {
            SqlLexState::LineComment => {
                if b == b'\n' {
                    state = SqlLexState::None;
                }
                i += 1;
            }
            SqlLexState::BlockComment => {
                if b == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    state = SqlLexState::None;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            SqlLexState::Single | SqlLexState::Double | SqlLexState::Backtick => {
                let q = match state {
                    SqlLexState::Single => b'\'',
                    SqlLexState::Double => b'"',
                    _ => b'`',
                };
                if b == q {
                    if bytes.get(i + 1) == Some(&q) {
                        i += 2;
                        continue;
                    }
                    state = SqlLexState::None;
                }
                i += 1;
            }
            SqlLexState::Bracket => {
                if b == b']' {
                    state = SqlLexState::None;
                }
                i += 1;
            }
            SqlLexState::None => {
                if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
                    state = SqlLexState::LineComment;
                    i += 2;
                } else if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    state = SqlLexState::BlockComment;
                    i += 2;
                } else if b == b'\'' {
                    state = SqlLexState::Single;
                    i += 1;
                } else if b == b'"' {
                    state = SqlLexState::Double;
                    i += 1;
                } else if b == b'`' {
                    state = SqlLexState::Backtick;
                    i += 1;
                } else if b == b'[' {
                    state = SqlLexState::Bracket;
                    i += 1;
                } else if b == b'?'
                    || matches!(b, b':' | b'@' | b'$')
                        && bytes
                            .get(i + 1)
                            .is_some_and(|n| n.is_ascii_alphanumeric() || *n == b'_')
                {
                    return (state, true);
                } else {
                    i += 1;
                }
            }
        }
    }
    (state, false)
}

impl<'a> Visit<'a> for RepoHandlerChecker<'a> {
    fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
        let is_const = decl.kind == VariableDeclarationKind::Const;
        for d in &decl.declarations {
            if let Some(init) = &d.init {
                let inner_init = init.get_inner_expression();
                // 1. Track immutable `const` tenantId aliases (`const tid = ctx.tenantId` and `const { tenantId } = ctx`)
                match &d.id {
                    BindingPattern::BindingIdentifier(id) => {
                        if let Some(sym) = id.symbol_id.get() {
                            if is_const && self.is_tenant_id_expr(inner_init) {
                                self.tenant_symbols.insert(sym);
                            }
                            if let Expression::TaggedTemplateExpression(tt) = inner_init
                                && self.aliases.is_sql_tag(&tt.tag, Some(self.scoping))
                            {
                                self.any_sql_frag_syms.insert(sym);
                                if is_const {
                                    let mut parts = Vec::new();
                                    let mut param_count = 0;
                                    let mut tenant_params = HashSet::new();
                                    if self.extract_sql_template(
                                        tt,
                                        &mut parts,
                                        &mut param_count,
                                        &mut tenant_params,
                                    ) {
                                        self.const_sql_frags.insert(
                                            sym,
                                            StaticSqlFrag {
                                                parts,
                                                param_count,
                                                tenant_params,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                        // Fail closed on aliasing `ctx`, `ctx.sql`, `ctx.db`, `ctx.storage`!
                        if self.is_ctx_escape_expr(inner_init) {
                            let is_db_or_storage = self.is_ctx_member(inner_init, "db")
                                || self.is_ctx_member(inner_init, "storage");
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                if is_db_or_storage { "PREMIER_E303" } else { "PREMIER_E507" },
                                d.span,
                                "Aliasing `ctx`, `ctx.sql`, `ctx.db`, or `ctx.storage` into a local variable is forbidden inside repository handlers; call `ctx.sql.*` / `ctx.db.*` directly".into(),
                                None,
                            );
                        }
                    }
                    BindingPattern::ObjectPattern(obj) => {
                        if self.is_ctx_ident(inner_init) {
                            let mut all_safe = obj.rest.is_none();
                            for prop in &obj.properties {
                                match prop_key_name(&prop.key).as_deref() {
                                    Some("tenantId") => {
                                        if is_const
                                            && let BindingPattern::BindingIdentifier(id) =
                                                &prop.value
                                            && let Some(sym) = id.symbol_id.get()
                                        {
                                            self.tenant_symbols.insert(sym);
                                        }
                                    }
                                    Some("cellId") | Some("nowMs") => {}
                                    Some(other) => {
                                        all_safe = false;
                                        push_diag(
                                            self.diagnostics,
                                            self.source,
                                            self.line_index,
                                            DiagnosticSeverity::Error,
                                            if other == "db" || other == "storage" {
                                                "PREMIER_E303"
                                            } else {
                                                "PREMIER_E507"
                                            },
                                            prop.span,
                                            format!(
                                                "Destructuring `{other}` from `ctx` is forbidden inside repository handlers; access `ctx.{other}` directly"
                                            ),
                                            None,
                                        );
                                    }
                                    None => {
                                        all_safe = false;
                                        push_diag(
                                            self.diagnostics,
                                            self.source,
                                            self.line_index,
                                            DiagnosticSeverity::Error,
                                            "PREMIER_E507",
                                            prop.span,
                                            "Computed destructuring of `ctx` is forbidden inside repository handlers".into(),
                                            None,
                                        );
                                    }
                                }
                            }
                            if all_safe {
                                self.mark_allowed_ctx_ident(inner_init);
                            }
                            if obj.rest.is_some() {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E507",
                                    obj.span,
                                    "Rest destructuring `...rest` of `ctx` is forbidden inside repository handlers".into(),
                                    None,
                                );
                            }
                        } else if self.is_ctx_member(inner_init, "sql")
                            || self.is_ctx_member(inner_init, "db")
                        {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                obj.span,
                                "Destructuring `ctx.sql` or `ctx.db` is forbidden inside repository handlers".into(),
                                None,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        walk::walk_variable_declaration(self, decl);
    }

    fn visit_assignment_expression(&mut self, assign: &oxc_ast::ast::AssignmentExpression<'a>) {
        // Reject reassigning `ctx` or any tenant alias (`ctx = ...`, `t = victim`)
        if let oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left {
            let sym = id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id());
            if sym.is_some()
                && (sym == self.ctx_symbol || self.tenant_symbols.contains(&sym.unwrap()))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E509",
                    assign.span,
                    "Reassigning repository `ctx` or a `tenantId` binding is forbidden".into(),
                    None,
                );
            }
        }
        // Reject aliasing `ctx`, `ctx.sql`, `ctx.db` via assignment (`s = ctx.sql`)
        if self.is_ctx_escape_expr(&assign.right) {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                assign.span,
                "Assigning `ctx`, `ctx.sql`, or `ctx.db` to another variable is forbidden inside repository handlers".into(),
                None,
            );
        }
        walk::walk_assignment_expression(self, assign);
    }

    fn visit_return_statement(&mut self, stmt: &oxc_ast::ast::ReturnStatement<'a>) {
        if self.nested_fn_depth == 0
            && let Some(arg) = &stmt.argument
            && returns_promise_expr(arg)
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E504",
                arg.span(),
                "Repository handler returns a Promise/thenable; handlers must return synchronous values".into(),
                None,
            );
        }
        walk::walk_return_statement(self, stmt);
    }

    fn visit_arrow_function_expression(&mut self, f: &oxc_ast::ast::ArrowFunctionExpression<'a>) {
        self.nested_fn_depth += 1;
        walk::walk_arrow_function_expression(self, f);
        self.nested_fn_depth -= 1;
    }

    fn visit_function(&mut self, f: &Function<'a>, flags: oxc_semantic::ScopeFlags) {
        self.nested_fn_depth += 1;
        walk::walk_function(self, f, flags);
        self.nested_fn_depth -= 1;
    }

    fn visit_computed_member_expression(&mut self, m: &oxc_ast::ast::ComputedMemberExpression<'a>) {
        if self.is_ctx_ident(&m.object)
            || self.is_ctx_member(&m.object, "sql")
            || self.is_ctx_member(&m.object, "db")
            || self.is_ctx_member(&m.object, "storage")
        {
            let is_db_internal =
                self.is_ctx_member(&m.object, "db") || self.is_ctx_member(&m.object, "storage");
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                if is_db_internal { "PREMIER_E303" } else { "PREMIER_E507" },
                m.span,
                "Computed property access on `ctx` / `ctx.sql` / `ctx.db` is forbidden inside repository handlers (bypasses static verification)".into(),
                None,
            );
        }
        walk::walk_computed_member_expression(self, m);
    }

    fn visit_static_member_expression(&mut self, m: &oxc_ast::ast::StaticMemberExpression<'a>) {
        let prop = m.property.name.as_str();
        // Safe scalar/outbox member reads on `ctx` are allowlisted for `ctx_symbol`
        if self.is_ctx_ident(&m.object)
            && matches!(prop, "tenantId" | "cellId" | "nowMs" | "enqueueOutbox")
        {
            self.mark_allowed_ctx_ident(&m.object);
        }
        // Positive allowlist check on `ctx.sql` & `ctx.db`: if NOT inside a verified direct call/chain, reject escape!
        if self.is_ctx_ident(&m.object) && prop == "sql" {
            if self
                .allowed_ctx_sql_spans
                .contains(&(m.span.start, m.span.end))
            {
                self.mark_allowed_ctx_ident(&m.object);
            } else {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    m.span,
                    "`ctx.sql` cannot escape (no object/array wrapping, aliasing, or indirect calls); invoke `ctx.sql.<method>(...)` directly".into(),
                    None,
                );
                // Mark ctx ident so we don't emit a duplicate error on `ctx` itself
                self.mark_allowed_ctx_ident(&m.object);
            }
        } else if self.is_ctx_ident(&m.object) && prop == "db" {
            if self
                .allowed_ctx_db_spans
                .contains(&(m.span.start, m.span.end))
            {
                self.mark_allowed_ctx_ident(&m.object);
            } else {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E303",
                    m.span,
                    "`ctx.db` cannot escape or expose internals; invoke Drizzle query chains directly on `ctx.db`".into(),
                    None,
                );
                self.mark_allowed_ctx_ident(&m.object);
            }
        }
        // Block `ctx.db.$client`, `ctx.db.session`, `ctx.db.client`, `ctx.db._`, `ctx.storage.sql` AND `.session`/`._` on any Drizzle chain (PREMIER_E303)
        if matches!(prop, "$client" | "session" | "client" | "_" | "dialect")
            && (self.is_ctx_member(&m.object, "db") || self.expr_roots_at_ctx_db(&m.object))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E303",
                m.span,
                format!(
                    "Accessing Drizzle internal `.{prop}` is forbidden inside Premier repositories"
                ),
                Some("Use `ctx.sql` or Drizzle query methods on `ctx.db`"),
            );
        } else if matches!(prop, "call" | "apply" | "bind") && self.expr_roots_at_ctx_db(&m.object)
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                m.span,
                format!(
                    "Indirect Drizzle invocation `.{prop}` is forbidden inside Premier repositories"
                ),
                None,
            );
        } else if prop == "sql" && self.is_ctx_member(&m.object, "storage") {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E303",
                m.span,
                "Accessing raw `ctx.storage.sql` is forbidden inside Premier repositories".into(),
                Some("Use `ctx.sql` or `ctx.db` instead"),
            );
        }
        // P0-D: Reject indirect use of namespace `P.sql` (e.g. `const e = P.sql.embed`)!
        if prop == "sql"
            && matches!(
                m.object.get_inner_expression(),
                Expression::Identifier(id) if ImportedAliases::matches_ident_or_sym(&self.aliases.premier_namespaces, &self.aliases.premier_ns_syms, id, Some(self.scoping))
            )
            && !self
                .allowed_sql_ref_spans
                .contains(&(m.span.start, m.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                m.span,
                "Indirect reference to `sql` / `sql.embed` is forbidden inside repository handlers; use `sql\\`...\\`` and `sql.embed(...)` directly".into(),
                None,
            );
        }
        walk::walk_static_member_expression(self, m);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        // P0-C: Block `arguments` access inside repository handlers (`arguments[0].sql.all(...)`)!
        if id.name == "arguments" {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "`arguments` access is forbidden inside repository handlers (bypasses static ctx/SQL verification)".into(),
                None,
            );
            return;
        }
        // P0-C: Positive allowlist on `ctx_symbol` — ANY use not marked as a direct safe member access is an escape!
        if let Some(ctx_sym) = self.ctx_symbol
            && self.ref_symbol(id) == Some(ctx_sym)
            && !self
                .allowed_ctx_ref_spans
                .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "Repository `ctx` cannot escape into objects, arrays, variables, or helper calls; access `ctx.tenantId` / `ctx.sql.*` / `ctx.db.*` directly".into(),
                None,
            );
            return;
        }
        // P0-D: Positive allowlist on imported `sql` symbol — rejects `const e = sql.embed`, `const { embed } = sql`, `sql["embed"]`!
        if ImportedAliases::matches_ident_or_sym(
            &self.aliases.sql_idents,
            &self.aliases.sql_syms,
            id,
            Some(self.scoping),
        ) && !self
            .allowed_sql_ref_spans
            .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "Indirect reference to `sql` / `sql.embed` is forbidden inside repository handlers; use `sql\\`...\\`` and `sql.embed(...)` directly".into(),
                None,
            );
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // Reject passing `ctx`, `ctx.sql`, `ctx.db`, or `ctx.storage` into any external function!
        for arg in &call.arguments {
            if let Some(e) = arg.as_expression()
                && self.is_ctx_escape_expr(e)
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    e.span(),
                    "Passing `ctx`, `ctx.sql`, or `ctx.db` as an argument to another function is forbidden inside repository handlers (prevents static SQL & tenant verification)".into(),
                    None,
                );
            }
        }

        // 1. Check direct `ctx.sql.<method>(...)` (NOT `(0, ctx.sql.all)(...)` — callee MUST be StaticMemberExpression!)
        if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
            && self.is_ctx_member(&m.object, "sql")
        {
            if let Expression::StaticMemberExpression(sql_m) = m.object.get_inner_expression() {
                self.allowed_ctx_sql_spans
                    .insert((sql_m.span.start, sql_m.span.end));
                self.mark_allowed_ctx_ident(&sql_m.object);
            }
            self.check_sql_client_call(call, m.property.name.as_str());
        } else {
            // 2. Check Drizzle `ctx.db...` chains
            self.check_drizzle_chain(call);
        }
        walk::walk_call_expression(self, call);
    }
}

pub(super) fn expr_contains_raw_sql_template(expr: &Expression<'_>) -> bool {
    struct RawSqlFinder {
        found: bool,
    }
    impl<'a> Visit<'a> for RawSqlFinder {
        fn visit_tagged_template_expression(
            &mut self,
            _it: &oxc_ast::ast::TaggedTemplateExpression<'a>,
        ) {
            self.found = true;
        }
        fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
            if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
                && m.property.name == "raw"
            {
                self.found = true;
                return;
            }
            walk::walk_call_expression(self, call);
        }
    }
    let mut f = RawSqlFinder { found: false };
    f.visit_expression(expr);
    f.found
}

impl<'a> RepoHandlerChecker<'a> {
    pub(super) fn expr_roots_at_ctx_db(&self, expr: &Expression<'_>) -> bool {
        let mut cur = expr.get_inner_expression();
        for _ in 0..32 {
            if self.is_ctx_member(cur, "db") {
                return true;
            }
            match cur {
                Expression::CallExpression(c) => cur = c.callee.get_inner_expression(),
                Expression::StaticMemberExpression(m) => cur = m.object.get_inner_expression(),
                _ => return false,
            }
        }
        false
    }
}

pub(super) fn returns_promise_expr(expr: &Expression<'_>) -> bool {
    match expr.get_inner_expression() {
        Expression::NewExpression(ne) => {
            matches!(ne.callee.get_inner_expression(), Expression::Identifier(id) if id.name == "Promise")
        }
        Expression::CallExpression(call) => {
            matches!(
                call.callee.get_inner_expression(),
                Expression::StaticMemberExpression(m)
                    if matches!(m.object.get_inner_expression(), Expression::Identifier(id) if id.name == "Promise")
                        && matches!(m.property.name.as_str(), "resolve" | "reject" | "all" | "race" | "any" | "allSettled")
            )
        }
        _ => false,
    }
}

pub(super) fn prop_key_name(key: &PropertyKey<'_>) -> Option<String> {
    key.static_name().map(|k| k.display().to_string())
}

pub(super) fn static_string_value(expr: &Expression<'_>) -> Option<String> {
    match expr.get_inner_expression() {
        Expression::StringLiteral(s) => s.value.as_str().map(str::to_owned),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => Some(
            t.quasis
                .iter()
                .map(|q| {
                    q.value
                        .cooked
                        .and_then(|c| c.as_str())
                        .unwrap_or(q.value.raw.as_str())
                })
                .collect(),
        ),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// SQL AST Security, Schema Resolution (E508/W301) & Recursive Tenant Proof (E509)
// ---------------------------------------------------------------------------

fn query_is_dml_write(q: &SqlQuery) -> bool {
    match &*q.body {
        SetExpr::Insert(_) | SetExpr::Update(_) | SetExpr::Delete(_) => true,
        SetExpr::Query(inner) => query_is_dml_write(inner),
        SetExpr::SetOperation { left, right, .. } => {
            set_expr_is_dml_write(left) || set_expr_is_dml_write(right)
        }
        _ => false,
    }
}

fn set_expr_is_dml_write(s: &SetExpr) -> bool {
    match s {
        SetExpr::Insert(_) | SetExpr::Update(_) | SetExpr::Delete(_) => true,
        SetExpr::Query(inner) => query_is_dml_write(inner),
        SetExpr::SetOperation { left, right, .. } => {
            set_expr_is_dml_write(left) || set_expr_is_dml_write(right)
        }
        _ => false,
    }
}
