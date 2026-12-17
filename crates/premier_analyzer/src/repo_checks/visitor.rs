// SPDX-License-Identifier: MIT OR Apache-2.0
//! Top-level repository file visitor and repository definition checks.

use super::*;

/// P1-A: Positive allowlist for `premier.repo(...)` / `defineRepository(...)` call positions:
/// only direct top-level `const x = premier.repo(...)`, `export const x = premier.repo(...)`,
/// `export default premier.repo(...)`, or standalone top-level `premier.repo(...);` statements are allowed.
/// Rejects factory functions (`mk()`), inline calls (`premier.repo(...).queries.q(...)`), and `let` reassignments!
pub(super) fn collect_allowed_repo_def_call_spans(
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
) -> HashSet<(u32, u32)> {
    let mut allowed: HashSet<(u32, u32)> = HashSet::new();
    for stmt in &program.body {
        match stmt {
            Statement::VariableDeclaration(decl)
                if decl.kind == oxc_ast::ast::VariableDeclarationKind::Const =>
            {
                for d in &decl.declarations {
                    if let BindingPattern::BindingIdentifier(_) = &d.id
                        && let Some(init) = &d.init
                        && let Expression::CallExpression(call) = init.get_inner_expression()
                        && aliases.is_repo_call(call, Some(scoping))
                    {
                        allowed.insert((call.span.start, call.span.end));
                    }
                }
            }
            Statement::ExportDeclaration(ed) => {
                if let oxc_ast::ast::Declaration::VariableDeclaration(decl) = &ed.declaration
                    && decl.kind == oxc_ast::ast::VariableDeclarationKind::Const
                {
                    for d in &decl.declarations {
                        if let BindingPattern::BindingIdentifier(_) = &d.id
                            && let Some(init) = &d.init
                            && let Expression::CallExpression(call) = init.get_inner_expression()
                            && aliases.is_repo_call(call, Some(scoping))
                        {
                            allowed.insert((call.span.start, call.span.end));
                        }
                    }
                }
            }
            Statement::ExportDefaultDeclaration(ed) => {
                if let Some(expr) = ed.declaration.as_expression()
                    && let Expression::CallExpression(call) = expr.get_inner_expression()
                    && aliases.is_repo_call(call, Some(scoping))
                {
                    allowed.insert((call.span.start, call.span.end));
                }
            }
            Statement::ExpressionStatement(es) => {
                if let Expression::CallExpression(call) = es.expression.get_inner_expression()
                    && aliases.is_repo_call(call, Some(scoping))
                {
                    allowed.insert((call.span.start, call.span.end));
                }
            }
            _ => {}
        }
    }
    allowed
}

/// P1-A: Collect exported repository names across visited files (including transitive `export *` & `export { ... } from` barrels)!
pub(super) fn collect_graph_repo_exports(
    visited_files: &HashSet<PathBuf>,
) -> HashMap<PathBuf, HashSet<String>> {
    enum ReExportEdge {
        Named {
            target: PathBuf,
            imported: String,
            exported: String,
        },
        All {
            target: PathBuf,
        },
    }
    let mut out: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    let mut edges: HashMap<PathBuf, Vec<ReExportEdge>> = HashMap::new();
    for canon in visited_files {
        if is_premier_core_package_file(canon) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(canon) else {
            continue;
        };
        let allocator = Allocator::default();
        let st = SourceType::from_path(canon).unwrap_or_else(|_| SourceType::ts());
        let parsed = Parser::new(&allocator, &src, st).parse();
        if !parsed.diagnostics.is_empty() {
            continue;
        }
        let sem = oxc_semantic::SemanticBuilder::new().build(&parsed.program);
        let aliases = ImportedAliases::from_program_with_file(&parsed.program, Some(canon));
        let mut local_repos: HashSet<String> = HashSet::new();
        let mut exported: HashSet<String> = HashSet::new();
        let mut file_edges: Vec<ReExportEdge> = Vec::new();
        for stmt in &parsed.program.body {
            match stmt {
                Statement::VariableDeclaration(decl) => {
                    for d in &decl.declarations {
                        if let BindingPattern::BindingIdentifier(id) = &d.id
                            && let Some(init) = &d.init
                            && let Expression::CallExpression(call) = init.get_inner_expression()
                            && aliases.is_repo_call(call, Some(sem.semantic.scoping()))
                        {
                            local_repos.insert(id.name.to_string());
                        }
                    }
                }
                Statement::ExportDeclaration(ed) => {
                    if let oxc_ast::ast::Declaration::VariableDeclaration(decl) = &ed.declaration {
                        for d in &decl.declarations {
                            if let BindingPattern::BindingIdentifier(id) = &d.id
                                && let Some(init) = &d.init
                                && let Expression::CallExpression(call) =
                                    init.get_inner_expression()
                                && aliases.is_repo_call(call, Some(sem.semantic.scoping()))
                            {
                                local_repos.insert(id.name.to_string());
                                exported.insert(id.name.to_string());
                            }
                        }
                    }
                }
                Statement::ExportNamedDeclaration(en) => {
                    for sp in &en.specifiers {
                        if local_repos.contains(sp.local.name().as_str()) {
                            exported.insert(sp.exported.name().to_string());
                        }
                    }
                }
                Statement::ExportFromDeclaration(ef) => {
                    if let Some(spec) = ef.source.value.as_str()
                        && let Some(target) = resolve_relative_ts_import(canon, spec)
                        && let Ok(t_canon) = std::fs::canonicalize(&target)
                    {
                        for sp in &ef.specifiers {
                            file_edges.push(ReExportEdge::Named {
                                target: t_canon.clone(),
                                imported: sp.local.name().to_string(),
                                exported: sp.exported.name().to_string(),
                            });
                        }
                    }
                }
                Statement::ExportAllDeclaration(ea) => {
                    if let Some(spec) = ea.source.value.as_str()
                        && let Some(target) = resolve_relative_ts_import(canon, spec)
                        && let Ok(t_canon) = std::fs::canonicalize(&target)
                    {
                        if let Some(exported_ns) = &ea.exported {
                            file_edges.push(ReExportEdge::Named {
                                target: t_canon,
                                imported: "*".to_string(),
                                exported: exported_ns.name().to_string(),
                            });
                        } else {
                            file_edges.push(ReExportEdge::All { target: t_canon });
                        }
                    }
                }
                Statement::ExportDefaultDeclaration(ed) => {
                    if let Some(expr) = ed.declaration.as_expression() {
                        if let Expression::CallExpression(call) = expr.get_inner_expression()
                            && aliases.is_repo_call(call, Some(sem.semantic.scoping()))
                        {
                            exported.insert("default".to_string());
                        } else if let Expression::Identifier(id) = expr.get_inner_expression()
                            && local_repos.contains(id.name.as_str())
                        {
                            exported.insert("default".to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        if !exported.is_empty() {
            out.insert(canon.clone(), exported);
        }
        if !file_edges.is_empty() {
            edges.insert(canon.clone(), file_edges);
        }
    }
    // Propagate repo re-exports transitively through barrel modules (`export * from` & `export { r } from`)!
    loop {
        let mut changed = false;
        for (file_path, file_edges) in &edges {
            let mut additions: Vec<String> = Vec::new();
            for edge in file_edges {
                match edge {
                    ReExportEdge::Named {
                        target,
                        imported,
                        exported,
                    } => {
                        if let Some(t_set) = out.get(target)
                            && (imported == "*" && !t_set.is_empty() || t_set.contains(imported))
                        {
                            additions.push(exported.clone());
                        }
                    }
                    ReExportEdge::All { target } => {
                        if let Some(t_set) = out.get(target) {
                            for name in t_set {
                                if name != "default" {
                                    additions.push(name.clone());
                                }
                            }
                        }
                    }
                }
            }
            if !additions.is_empty() {
                let entry = out.entry(file_path.clone()).or_default();
                for name in additions {
                    if entry.insert(name) {
                        changed = true;
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }
    out
}

pub(super) fn collect_repo_var_syms(
    file: &Path,
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
    file_repo_exports: &HashMap<PathBuf, HashSet<String>>,
) -> HashSet<SymbolId> {
    struct RepoVarFinder<'a> {
        scoping: &'a Scoping,
        aliases: &'a ImportedAliases,
        syms: HashSet<SymbolId>,
    }
    impl<'a, 'b> Visit<'b> for RepoVarFinder<'a> {
        fn visit_variable_declarator(&mut self, d: &oxc_ast::ast::VariableDeclarator<'b>) {
            if let BindingPattern::BindingIdentifier(id) = &d.id
                && let Some(init) = &d.init
                && let Expression::CallExpression(call) = init.get_inner_expression()
                && self.aliases.is_repo_call(call, Some(self.scoping))
                && let Some(sym) = id.symbol_id.get()
            {
                self.syms.insert(sym);
            }
            walk::walk_variable_declarator(self, d);
        }
    }
    let mut f = RepoVarFinder {
        scoping,
        aliases,
        syms: HashSet::new(),
    };
    f.visit_program(program);
    // Also include imported repository variables (`import { r } from "./repo.ts"` / `import r from "./repo.ts"`)!
    for stmt in &program.body {
        let Statement::ImportDeclaration(imp) = stmt else {
            continue;
        };
        let Some(spec) = imp.source.value.as_str() else {
            continue;
        };
        let Some(target) = resolve_relative_ts_import(file, spec) else {
            continue;
        };
        let Ok(canon) = std::fs::canonicalize(&target) else {
            continue;
        };
        let Some(exp_set) = file_repo_exports.get(&canon) else {
            continue;
        };
        let Some(specs) = &imp.specifiers else {
            continue;
        };
        for s in specs {
            match s {
                oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(sp) => {
                    let imported = match &sp.imported {
                        oxc_ast::ast::ModuleExportName::IdentifierName(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::IdentifierReference(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::StringLiteral(st) => {
                            st.value.as_str().unwrap_or("")
                        }
                    };
                    if exp_set.contains(imported)
                        && let Some(sym) = sp.local.symbol_id.get()
                    {
                        f.syms.insert(sym);
                    }
                }
                oxc_ast::ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(def) => {
                    if exp_set.contains("default")
                        && let Some(sym) = def.local.symbol_id.get()
                    {
                        f.syms.insert(sym);
                    }
                }
                _ => {}
            }
        }
    }
    f.syms
}

pub(super) fn collect_durable_ctx_syms(program: &Program<'_>) -> HashSet<SymbolId> {
    struct DurableCtxFinder {
        syms: HashSet<SymbolId>,
    }
    impl<'a> Visit<'a> for DurableCtxFinder {
        fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
            let is_durable_def = match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(m) => {
                    matches!(m.property.name.as_str(), "durable" | "workflow" | "actor")
                        || (m.property.name == "fn"
                            && matches!(
                                m.object.get_inner_expression(),
                                Expression::StaticMemberExpression(im) if im.property.name == "durable"
                            ))
                }
                Expression::Identifier(id) => matches!(id.name.as_str(), "durable" | "workflow"),
                _ => false,
            };
            if is_durable_def {
                for arg in &call.arguments {
                    let Some(expr) = arg.as_expression() else {
                        continue;
                    };
                    let first_param = match expr.get_inner_expression() {
                        Expression::ArrowFunctionExpression(f) => f.params.items.first(),
                        Expression::FunctionExpression(f) => f.params.items.first(),
                        _ => None,
                    };
                    if let Some(p) = first_param
                        && let BindingPattern::BindingIdentifier(id) = &p.pattern
                        && let Some(sym) = id.symbol_id.get()
                    {
                        self.syms.insert(sym);
                    }
                }
            }
            walk::walk_call_expression(self, call);
        }
    }
    let mut f = DurableCtxFinder {
        syms: HashSet::new(),
    };
    f.visit_program(program);
    f.syms
}

pub(super) fn collect_durable_fn_syms(
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
) -> HashSet<SymbolId> {
    let mut syms = HashSet::new();
    for stmt in &program.body {
        let decl = match stmt {
            Statement::VariableDeclaration(d) => Some(d.as_ref()),
            Statement::ExportDeclaration(ed) => match &ed.declaration {
                oxc_ast::ast::Declaration::VariableDeclaration(d) => Some(d.as_ref()),
                _ => None,
            },
            _ => None,
        };
        let Some(decl) = decl else { continue };
        for d in &decl.declarations {
            if let BindingPattern::BindingIdentifier(id) = &d.id
                && let Some(init) = &d.init
                && let Expression::CallExpression(call) = init.get_inner_expression()
                && let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
                && m.property.name == "fn"
                && let Expression::StaticMemberExpression(im) = m.object.get_inner_expression()
                && im.property.name == "durable"
                && aliases.is_premier_obj(&im.object, Some(scoping))
                && call.arguments.iter().any(|a| {
                    a.as_expression().is_some_and(|e| {
                        matches!(
                            e.get_inner_expression(),
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                    })
                })
                && let Some(sym) = id.symbol_id.get()
            {
                syms.insert(sym);
            }
        }
    }
    syms
}

pub(super) struct RepoFileVisitor<'a> {
    pub(super) source: &'a str,
    pub(super) line_index: &'a LineIndex,
    pub(super) scoping: &'a Scoping,
    pub(super) aliases: &'a ImportedAliases,
    pub(super) catalog: &'a SchemaCatalog,
    pub(super) drizzle_tables: &'a HashMap<String, DrizzleTableInfo>,
    pub(super) drizzle_table_syms: &'a HashMap<SymbolId, DrizzleTableInfo>,
    pub(super) exported_name_counts: &'a HashMap<String, usize>,
    pub(super) diagnostics: &'a mut Vec<PremierDiagnostic>,
    pub(super) direct_repo_callee_spans: HashSet<(u32, u32)>,
    pub(super) allowed_premier_ident_spans: HashSet<(u32, u32)>,
    pub(super) allowed_premier_member_spans: HashSet<(u32, u32)>,
    pub(super) repo_var_syms: HashSet<SymbolId>,
    pub(super) durable_ctx_syms: HashSet<SymbolId>,
    pub(super) durable_fn_syms: HashSet<SymbolId>,
    pub(super) allowed_durable_ctx_spans: HashSet<(u32, u32)>,
    pub(super) allowed_repo_var_spans: HashSet<(u32, u32)>,
    pub(super) allowed_repo_def_call_spans: HashSet<(u32, u32)>,
}

impl<'a> RepoFileVisitor<'a> {
    fn mark_allowed_repo_method_ref(&mut self, expr: &Expression<'_>) {
        // Only allow exact `repo.queries.<method>` or `repo.mutations.<method>` (NO TS `as any`, NO `.call`, NO `(0, ...)`)!
        if let Expression::StaticMemberExpression(m) = expr
            && let Expression::StaticMemberExpression(qm) = &m.object
            && matches!(qm.property.name.as_str(), "queries" | "mutations")
            && let Expression::Identifier(id) = &qm.object
            && id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                .is_some_and(|s| self.repo_var_syms.contains(&s))
        {
            self.allowed_repo_var_spans
                .insert((id.span.start, id.span.end));
        }
    }

    /// Round-14..16 P0/P1-2: Positive allowlist on compensation `cctx` (2nd param of `onRollback`/`compensate`)!
    /// ONLY `cctx.idempotencyKey`, `cctx.secret`, and `cctx.resultUnavailable` are permitted when ADR-0017 migrations/repos exist.
    fn check_compensation_storage_sql(&mut self, handler_expr: &Expression<'_>) {
        let (cctx_param, has_rest) = match handler_expr.get_inner_expression() {
            Expression::ArrowFunctionExpression(f) => {
                (f.params.items.get(1), f.params.rest.is_some())
            }
            Expression::FunctionExpression(f) => (f.params.items.get(1), f.params.rest.is_some()),
            _ => {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    handler_expr.span(),
                    "Compensation handlers in `ctx.onRollback` / `ctx.step({ compensate })` must be inline functions when ADR-0017 migrations or repositories are configured".into(),
                    None,
                );
                return;
            }
        };
        if has_rest {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                handler_expr.span(),
                "Rest parameters (`...args`) in compensation handlers are forbidden when ADR-0017 migrations or repositories are configured (could capture `cctx.storage`)".into(),
                None,
            );
        }
        let cctx_param_sym = cctx_param
        .and_then(|p| match &p.pattern {
            BindingPattern::BindingIdentifier(id) => id.symbol_id.get(),
            _ => {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    p.span,
                    "Destructuring compensation `cctx` parameter is forbidden when ADR-0017 migrations or repositories are configured".into(),
                    None,
                );
                None
            }
        });

        struct CompCctxGuard<'a> {
            source: &'a str,
            line_index: &'a LineIndex,
            scoping: &'a Scoping,
            cctx_sym: Option<SymbolId>,
            allowed_cctx_spans: HashSet<(u32, u32)>,
            diagnostics: &'a mut Vec<PremierDiagnostic>,
        }
        impl<'a, 'b> Visit<'b> for CompCctxGuard<'a> {
            fn visit_static_member_expression(
                &mut self,
                m: &oxc_ast::ast::StaticMemberExpression<'b>,
            ) {
                if let Some(csym) = self.cctx_sym
                    && let Expression::Identifier(id) = m.object.get_inner_expression()
                    && id
                        .reference_id
                        .get()
                        .and_then(|r| self.scoping.get_reference(r).symbol_id())
                        == Some(csym)
                {
                    if matches!(
                        m.property.name.as_str(),
                        "idempotencyKey" | "secret" | "resultUnavailable"
                    ) {
                        self.allowed_cctx_spans.insert((id.span.start, id.span.end));
                    } else {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            m.span,
                            format!(
                                "Accessing `cctx.{}` inside compensations is forbidden when ADR-0017 migrations or repositories are configured (only `idempotencyKey`, `secret`, `resultUnavailable` are allowed)",
                                m.property.name
                            ),
                            None,
                        );
                    }
                } else if m.property.name == "storage" {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        m.span,
                        "Raw SQL via `cctx.storage` inside compensations is forbidden when ADR-0017 migrations or repositories are configured".into(),
                        None,
                    );
                }
                walk::walk_static_member_expression(self, m);
            }
            fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'b>) {
                if id.name == "arguments" {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        id.span,
                        "Referencing `arguments` inside compensation handlers is forbidden when ADR-0017 migrations or repositories are configured (could capture `cctx.storage`)".into(),
                        None,
                    );
                } else if let Some(csym) = self.cctx_sym
                    && id
                        .reference_id
                        .get()
                        .and_then(|r| self.scoping.get_reference(r).symbol_id())
                        == Some(csym)
                    && !self
                        .allowed_cctx_spans
                        .contains(&(id.span.start, id.span.end))
                {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        id.span,
                        "Compensation `cctx` cannot escape, be forwarded to helpers, destructured, or indexed dynamically when ADR-0017 migrations or repositories are configured".into(),
                        None,
                    );
                }
            }
        }
        let mut f = CompCctxGuard {
            source: self.source,
            line_index: self.line_index,
            scoping: self.scoping,
            cctx_sym: cctx_param_sym,
            allowed_cctx_spans: HashSet::new(),
            diagnostics: self.diagnostics,
        };
        f.visit_expression(handler_expr);
    }
}

impl<'a> Visit<'a> for RepoFileVisitor<'a> {
    fn visit_export_default_declaration(
        &mut self,
        decl: &oxc_ast::ast::ExportDefaultDeclaration<'a>,
    ) {
        if let oxc_ast::ast::ExportDefaultDeclarationKind::Identifier(id) = &decl.declaration
            && id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                .is_some_and(|s| self.repo_var_syms.contains(&s))
        {
            self.allowed_repo_var_spans
                .insert((id.span.start, id.span.end));
        }
        walk::walk_export_default_declaration(self, decl);
    }

    fn visit_export_named_declaration(&mut self, decl: &oxc_ast::ast::ExportNamedDeclaration<'a>) {
        // Round-17 P2 ergonomics: allow `const r = premier.repo(...); export { r };`!
        for sp in &decl.specifiers {
            if let oxc_ast::ast::ModuleExportName::IdentifierReference(id) = &sp.local
                && id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_some_and(|s| self.repo_var_syms.contains(&s))
            {
                self.allowed_repo_var_spans
                    .insert((id.span.start, id.span.end));
            }
        }
        walk::walk_export_named_declaration(self, decl);
    }

    fn visit_object_property(&mut self, prop: &oxc_ast::ast::ObjectProperty<'a>) {
        // Allow `{ repositories: [orderRepo] }` and `{ fn: orderRepo.mutations.create, args: ... }`!
        match prop_key_name(&prop.key).as_deref() {
            Some("repositories") => {
                if let Expression::ArrayExpression(arr) = prop.value.get_inner_expression() {
                    for el in &arr.elements {
                        if let Some(Expression::Identifier(id)) = el.as_expression()
                            && id
                                .reference_id
                                .get()
                                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                                .is_some_and(|s| self.repo_var_syms.contains(&s))
                        {
                            self.allowed_repo_var_spans
                                .insert((id.span.start, id.span.end));
                        }
                    }
                }
            }
            Some("fn") => {
                self.mark_allowed_repo_method_ref(&prop.value);
            }
            _ => {}
        }
        walk::walk_object_property(self, prop);
    }

    fn visit_computed_member_expression(
        &mut self,
        cm: &oxc_ast::ast::ComputedMemberExpression<'a>,
    ) {
        // Round-13 P1-1: Reject ALL computed member accesses on durable `ctx` (`ctx["que"+"ry"]`, `ctx[\`query${""}\`]`, `ctx[k]`)!
        if matches!(
            cm.object.get_inner_expression(),
            Expression::Identifier(id)
                if id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_some_and(|s| self.durable_ctx_syms.contains(&s))
        ) {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                cm.span,
                "Bracket-indexed property access on durable `ctx` is forbidden; invoke `ctx.<method>(...)` directly".into(),
                None,
            );
        }
        walk::walk_computed_member_expression(self, cm);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.aliases.is_repo_call(call, Some(self.scoping)) {
            let cs = call.callee.get_inner_expression().span();
            self.direct_repo_callee_spans.insert((cs.start, cs.end));
            if !self
                .allowed_repo_def_call_spans
                .contains(&(call.span.start, call.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    call.span,
                    "Repository definitions (`premier.repo(...)` / `defineRepository(...)`) must be bound directly to a top-level `const` or `export default` (inline, factory, and `let`-reassigned repos are forbidden)".into(),
                    None,
                );
            }
            self.check_repo_definition(call);
        } else {
            // Round-11 P1-1: Fail closed on unverified `.repo(...)` / `defineRepository(...)` calls
            // (e.g. re-exported `premier`, `(globalThis as any).premier.repo(...)`, `createRequire(...)("@premierdev/core").premier.repo(...)`)!
            let is_unverified_repo_call = match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(m) if m.property.name == "repo" => {
                    let obj_looks_premier = match m.object.get_inner_expression() {
                        Expression::Identifier(id) => id.name == "premier",
                        Expression::StaticMemberExpression(im) => im.property.name == "premier",
                        Expression::ComputedMemberExpression(cm) => {
                            static_string_value(&cm.expression).as_deref() == Some("premier")
                        }
                        _ => false,
                    };
                    let second_arg_is_repo_def = call
                        .arguments
                        .get(1)
                        .and_then(|a| a.as_expression())
                        .is_some_and(|e| {
                            matches!(e.get_inner_expression(), Expression::ObjectExpression(obj) if obj.properties.iter().any(|p| matches!(p, ObjectPropertyKind::ObjectProperty(op) if matches!(prop_key_name(&op.key).as_deref(), Some("queries" | "mutations")))))
                        });
                    obj_looks_premier || second_arg_is_repo_def
                }
                Expression::StaticMemberExpression(m) if m.property.name == "defineRepository" => {
                    true
                }
                Expression::ComputedMemberExpression(cm)
                    if matches!(
                        static_string_value(&cm.expression).as_deref(),
                        Some("repo" | "defineRepository")
                    ) =>
                {
                    true
                }
                Expression::Identifier(id) if id.name == "defineRepository" => true,
                _ => false,
            };
            if is_unverified_repo_call {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    call.span,
                    "Repository definition receiver could not be traced to a direct `@premierdev/core` import; import `premier` or `defineRepository` directly from `@premierdev/core`".into(),
                    None,
                );
            }
        }
        // Round-15/16 P1-1: EXACT POSITIVE ALLOWLIST on `durable_ctx_syms`!
        // A durable `ctx` reference is ONLY valid as:
        // (1) Direct receiver of `ctx.<allowedDurableMethod>(...)` (never `ctx.valueOf()`, `ctx.toString()`, etc.!), OR
        // (2) Direct first argument of an imported (never local-function) `durableGenerate(ctx, ...)` or a verified `premier.durable.fn` call.
        if let Expression::StaticMemberExpression(m) = &call.callee
            && premier_oxc::is_context_method(m.property.name.as_str())
            && let Expression::Identifier(id) = &m.object
            && id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                .is_some_and(|s| self.durable_ctx_syms.contains(&s))
        {
            self.allowed_durable_ctx_spans
                .insert((id.span.start, id.span.end));
        } else {
            let is_known_ctx_callee = match call.callee.get_inner_expression() {
                Expression::Identifier(id) => {
                    let sym = id
                        .reference_id
                        .get()
                        .and_then(|r| self.scoping.get_reference(r).symbol_id());
                    if let Some(s) = sym {
                        // Round-17 P0-3: ONLY genuine `@premierdev/ai` `durableGenerate` (never `import { steal as durableGenerate } from "./steal.ts"`) or verified `premier.durable.fn`!
                        self.aliases.durable_generate_syms.contains(&s)
                            || self.durable_fn_syms.contains(&s)
                    } else {
                        // Unbound identifier (e.g. ambient global / snippet without import)
                        id.name == "durableGenerate"
                    }
                }
                _ => false,
            };
            if is_known_ctx_callee
                && let Some(Expression::Identifier(id)) =
                    call.arguments.first().and_then(|a| a.as_expression())
                && id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_some_and(|s| self.durable_ctx_syms.contains(&s))
            {
                self.allowed_durable_ctx_spans
                    .insert((id.span.start, id.span.end));
            }
        }
        // Round-12 P1-1 root-cause fix: Fail closed on repository consumption sites!
        // `ctx.query(label, repo.queries.m)`, `ctx.queryLive(repo.queries.m)`, `ctx.mutateBatch(label, [{ fn: repo.mutations.m }])`,
        // and `ctx.mutate(label, repo.mutations.m)` MUST reference a statically verified repository in `self.repo_var_syms`!
        let is_durable_ctx_expr = |expr: &Expression<'_>| -> bool {
            matches!(
                expr.get_inner_expression(),
                Expression::Identifier(id)
                    if id
                        .reference_id
                        .get()
                        .and_then(|r| self.scoping.get_reference(r).symbol_id())
                        .is_some_and(|s| self.durable_ctx_syms.contains(&s))
            )
        };
        if let Expression::ComputedMemberExpression(cm) = call.callee.get_inner_expression()
            && is_durable_ctx_expr(&cm.object)
            && matches!(
                static_string_value(&cm.expression).as_deref(),
                Some("query" | "queryLive" | "mutate" | "mutateBatch")
            )
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                cm.span,
                "Bracket-indexed repository calls on durable `ctx` are forbidden; call `ctx.query` / `ctx.queryLive` / `ctx.mutate` / `ctx.mutateBatch` directly".into(),
                None,
            );
        }
        if let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression() {
            let on_durable_ctx = is_durable_ctx_expr(&m.object);
            let scoping = self.scoping;
            let repo_var_syms = &self.repo_var_syms;
            let is_verified_repo_method = |expr: &Expression<'_>, expected_group: &str| -> bool {
                if let Expression::StaticMemberExpression(mm) = expr
                    && let Expression::StaticMemberExpression(qm) = &mm.object
                    && qm.property.name.as_str() == expected_group
                    && let Expression::Identifier(id) = &qm.object
                    && id
                        .reference_id
                        .get()
                        .and_then(|r| scoping.get_reference(r).symbol_id())
                        .is_some_and(|s| repo_var_syms.contains(&s))
                {
                    true
                } else {
                    false
                }
            };
            let looks_like_repo_member = |expr: &Expression<'_>| -> bool {
                matches!(
                    expr.get_inner_expression(),
                    Expression::StaticMemberExpression(mm)
                        if matches!(mm.object.get_inner_expression(), Expression::StaticMemberExpression(qm) if matches!(qm.property.name.as_str(), "queries" | "mutations"))
                )
            };
            match m.property.name.as_str() {
                "query" => {
                    if on_durable_ctx
                        && call
                            .arguments
                            .iter()
                            .any(|a| matches!(a, oxc_ast::ast::Argument::SpreadElement(_)))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Spread arguments are forbidden on `ctx.query(...)`; pass `(label, <verifiedRepo>.queries.<method>, ...)` explicitly".into(),
                            None,
                        );
                    } else if let Some(arg) = call.arguments.get(1).and_then(|a| a.as_expression())
                    {
                        if is_verified_repo_method(arg, "queries") {
                            self.mark_allowed_repo_method_ref(arg);
                        } else if on_durable_ctx || looks_like_repo_member(arg) {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                "`ctx.query(...)` must pass `<verifiedRepo>.queries.<method>` from a statically verified top-level `premier.repo(...)` or static import".into(),
                                None,
                            );
                        }
                    } else if on_durable_ctx {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "`ctx.query(...)` requires an explicit `<verifiedRepo>.queries.<method>` argument".into(),
                            None,
                        );
                    }
                }
                "queryLive" => {
                    if on_durable_ctx
                        && call
                            .arguments
                            .iter()
                            .any(|a| matches!(a, oxc_ast::ast::Argument::SpreadElement(_)))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Spread arguments are forbidden on `ctx.queryLive(...)`; pass `(<verifiedRepo>.queries.<method>, ...)` explicitly".into(),
                            None,
                        );
                    } else if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression())
                    {
                        if is_verified_repo_method(arg, "queries") {
                            self.mark_allowed_repo_method_ref(arg);
                        } else if on_durable_ctx || looks_like_repo_member(arg) {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                "`ctx.queryLive(...)` must pass `<verifiedRepo>.queries.<method>` from a statically verified top-level `premier.repo(...)` or static import".into(),
                                None,
                            );
                        }
                    } else if on_durable_ctx {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "`ctx.queryLive(...)` requires an explicit `<verifiedRepo>.queries.<method>` argument".into(),
                            None,
                        );
                    }
                }
                "mutate" => {
                    if on_durable_ctx
                        && call
                            .arguments
                            .iter()
                            .any(|a| matches!(a, oxc_ast::ast::Argument::SpreadElement(_)))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Spread arguments are forbidden on `ctx.mutate(...)`; pass `(label, <verifiedRepo>.mutations.<method>, ...)` explicitly".into(),
                            None,
                        );
                    } else if let Some(arg) = call.arguments.get(1).and_then(|a| a.as_expression())
                    {
                        if is_verified_repo_method(arg, "mutations") {
                            self.mark_allowed_repo_method_ref(arg);
                        } else {
                            let has_repo_context =
                                !self.catalog.tables.is_empty() || !self.repo_var_syms.is_empty();
                            // When ADR-0017 migrations or repositories exist, reject BOTH unverified repo refs AND inline raw-SQL callbacks!
                            if looks_like_repo_member(arg) || (on_durable_ctx && has_repo_context) {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E507",
                                    arg.span(),
                                    "`ctx.mutate(...)` must pass `<verifiedRepo>.mutations.<method>` from a statically verified top-level `premier.repo(...)` when migrations or repositories are configured".into(),
                                    None,
                                );
                            }
                        }
                    } else if on_durable_ctx {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "`ctx.mutate(...)` requires an explicit mutation argument".into(),
                            None,
                        );
                    }
                }
                "mutateBatch" if on_durable_ctx => {
                    if call
                        .arguments
                        .iter()
                        .any(|a| matches!(a, oxc_ast::ast::Argument::SpreadElement(_)))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Spread arguments are forbidden on `ctx.mutateBatch(...)`".into(),
                            None,
                        );
                    } else if let Some(arg) = call.arguments.get(1).and_then(|a| a.as_expression())
                    {
                        if let Expression::ArrayExpression(arr) = arg.get_inner_expression() {
                            for el in &arr.elements {
                                let Some(Expression::ObjectExpression(obj)) =
                                    el.as_expression().map(|e| e.get_inner_expression())
                                else {
                                    push_diag(
                                        self.diagnostics,
                                        self.source,
                                        self.line_index,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E507",
                                        el.span(),
                                        "`ctx.mutateBatch(...)` entries must be inline `{ fn: <verifiedRepo>.mutations.<method>, args }` objects".into(),
                                        None,
                                    );
                                    continue;
                                };
                                let mut saw_fn = false;
                                for p in &obj.properties {
                                    match p {
                                        ObjectPropertyKind::SpreadProperty(sp) => {
                                            push_diag(
                                                self.diagnostics,
                                                self.source,
                                                self.line_index,
                                                DiagnosticSeverity::Error,
                                                "PREMIER_E507",
                                                sp.span,
                                                "Spread properties are forbidden inside `ctx.mutateBatch(...)` entry objects (could overwrite `fn`)".into(),
                                                None,
                                            );
                                        }
                                        ObjectPropertyKind::MethodProperty(mp) => {
                                            push_diag(
                                                self.diagnostics,
                                                self.source,
                                                self.line_index,
                                                DiagnosticSeverity::Error,
                                                "PREMIER_E507",
                                                mp.span,
                                                "Getters/methods are forbidden inside `ctx.mutateBatch(...)` entry objects (could forge `fn`)".into(),
                                                None,
                                            );
                                        }
                                        ObjectPropertyKind::ObjectProperty(op) => {
                                            if prop_key_name(&op.key).is_none() {
                                                push_diag(
                                                    self.diagnostics,
                                                    self.source,
                                                    self.line_index,
                                                    DiagnosticSeverity::Error,
                                                    "PREMIER_E507",
                                                    op.span,
                                                    "Computed property keys are forbidden inside `ctx.mutateBatch(...)` entry objects (could overwrite `fn`)".into(),
                                                    None,
                                                );
                                            } else if prop_key_name(&op.key).as_deref()
                                                == Some("fn")
                                            {
                                                if saw_fn {
                                                    push_diag(
                                                        self.diagnostics,
                                                        self.source,
                                                        self.line_index,
                                                        DiagnosticSeverity::Error,
                                                        "PREMIER_E507",
                                                        op.span,
                                                        "Duplicate `fn` property inside `ctx.mutateBatch(...)` entry object is forbidden".into(),
                                                        None,
                                                    );
                                                }
                                                saw_fn = true;
                                                if is_verified_repo_method(&op.value, "mutations") {
                                                    if let Expression::StaticMemberExpression(mm) =
                                                        &op.value
                                                        && let Expression::StaticMemberExpression(
                                                            qm,
                                                        ) = &mm.object
                                                        && let Expression::Identifier(id) =
                                                            &qm.object
                                                    {
                                                        self.allowed_repo_var_spans
                                                            .insert((id.span.start, id.span.end));
                                                    }
                                                } else {
                                                    push_diag(
                                                        self.diagnostics,
                                                        self.source,
                                                        self.line_index,
                                                        DiagnosticSeverity::Error,
                                                        "PREMIER_E507",
                                                        op.value.span(),
                                                        "`ctx.mutateBatch(...)` `fn` must be `<verifiedRepo>.mutations.<method>` from a statically verified repository".into(),
                                                        None,
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }
                                if !saw_fn {
                                    push_diag(
                                        self.diagnostics,
                                        self.source,
                                        self.line_index,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E507",
                                        obj.span,
                                        "`ctx.mutateBatch(...)` entry is missing a static `fn: <verifiedRepo>.mutations.<method>` property".into(),
                                        None,
                                    );
                                }
                            }
                        } else {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                "`ctx.mutateBatch(...)` must pass an inline array of `{ fn: <verifiedRepo>.mutations.<method>, args }` objects".into(),
                                None,
                            );
                        }
                    }
                }
                "onRollback"
                    if on_durable_ctx
                        && (!self.catalog.tables.is_empty() || !self.repo_var_syms.is_empty()) =>
                {
                    // Round-17 P1-2: Reject spread arguments (`ctx.onRollback(...args)`) which could smuggle an unverified compensation handler!
                    for a in &call.arguments {
                        if let oxc_ast::ast::Argument::SpreadElement(sp) = a {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                sp.span,
                                "Spread arguments in `ctx.onRollback(...)` are forbidden when ADR-0017 migrations/repos exist".into(),
                                None,
                            );
                        }
                    }
                    // `ctx.onRollback(label, fn?, args?)` — only check arg 1 (the compensation handler)!
                    if let Some(e) = call.arguments.get(1).and_then(|a| a.as_expression()) {
                        self.check_compensation_storage_sql(e);
                    }
                }
                "step"
                    if on_durable_ctx
                        && (!self.catalog.tables.is_empty() || !self.repo_var_syms.is_empty()) =>
                {
                    // Round-17 P1-2: Reject spread arguments (`ctx.step(...args)`) which could smuggle an unverified `{ compensate }`!
                    for a in &call.arguments {
                        if let oxc_ast::ast::Argument::SpreadElement(sp) = a {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                sp.span,
                                "Spread arguments in `ctx.step(...)` are forbidden when ADR-0017 migrations/repos exist".into(),
                                None,
                            );
                        }
                    }
                    if let Some(arg1) = call.arguments.get(1).and_then(|a| a.as_expression()) {
                        match arg1.get_inner_expression() {
                            Expression::ArrowFunctionExpression(_)
                            | Expression::FunctionExpression(_) => {}
                            Expression::ObjectExpression(obj) => {
                                for p in &obj.properties {
                                    match p {
                                        ObjectPropertyKind::SpreadProperty(sp) => {
                                            push_diag(
                                                self.diagnostics,
                                                self.source,
                                                self.line_index,
                                                DiagnosticSeverity::Error,
                                                "PREMIER_E507",
                                                sp.span,
                                                "Spread properties in `ctx.step(...)` options object are forbidden when ADR-0017 migrations/repos exist (could inject unverified `compensate`)".into(),
                                                None,
                                            );
                                        }
                                        ObjectPropertyKind::ObjectProperty(op) => {
                                            if prop_key_name(&op.key).is_none() {
                                                push_diag(
                                                    self.diagnostics,
                                                    self.source,
                                                    self.line_index,
                                                    DiagnosticSeverity::Error,
                                                    "PREMIER_E507",
                                                    op.span,
                                                    "Computed keys in `ctx.step(...)` options object are forbidden when ADR-0017 migrations/repos exist".into(),
                                                    None,
                                                );
                                            } else if prop_key_name(&op.key).as_deref()
                                                == Some("compensate")
                                            {
                                                self.check_compensation_storage_sql(&op.value);
                                            }
                                        }
                                        ObjectPropertyKind::MethodProperty(mp) => {
                                            if prop_key_name(&mp.key).is_none()
                                                || prop_key_name(&mp.key).as_deref()
                                                    == Some("compensate")
                                            {
                                                push_diag(
                                                    self.diagnostics,
                                                    self.source,
                                                    self.line_index,
                                                    DiagnosticSeverity::Error,
                                                    "PREMIER_E507",
                                                    mp.span,
                                                    "Method/getter `compensate` in `ctx.step(...)` options is forbidden; use an inline arrow/function property".into(),
                                                    None,
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E507",
                                    arg1.span(),
                                    "`ctx.step(...)` must pass an inline function or inline `{ run, compensate? }` object when ADR-0017 migrations/repos exist".into(),
                                    None,
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_static_member_expression(&mut self, m: &oxc_ast::ast::StaticMemberExpression<'a>) {
        let prop = m.property.name.as_str();
        // Mark `premier.<non-repo>` or direct `premier.repo(...)` as an allowed reference to `premier` / `P.premier`!
        let is_direct_repo = self
            .direct_repo_callee_spans
            .contains(&(m.span.start, m.span.end));
        if let Expression::Identifier(id) = m.object.get_inner_expression() {
            if ImportedAliases::matches_ident_or_sym(
                &self.aliases.premier_idents,
                &self.aliases.premier_syms,
                id,
                Some(self.scoping),
            ) && (prop != "repo" || is_direct_repo)
            {
                self.allowed_premier_ident_spans
                    .insert((id.span.start, id.span.end));
            }
            if ImportedAliases::matches_ident_or_sym(
                &self.aliases.premier_namespaces,
                &self.aliases.premier_ns_syms,
                id,
                Some(self.scoping),
            ) && (prop != "defineRepository" || is_direct_repo)
            {
                self.allowed_premier_ident_spans
                    .insert((id.span.start, id.span.end));
            }
        } else if let Expression::StaticMemberExpression(inner_m) = m.object.get_inner_expression()
            && inner_m.property.name == "premier"
            && matches!(
                inner_m.object.get_inner_expression(),
                Expression::Identifier(id) if ImportedAliases::matches_ident_or_sym(&self.aliases.premier_namespaces, &self.aliases.premier_ns_syms, id, Some(self.scoping))
            )
            && (prop != "repo" || is_direct_repo)
        {
            self.allowed_premier_member_spans
                .insert((inner_m.span.start, inner_m.span.end));
        }

        // Reject member access to internal repo helpers on any `@premierdev/*` namespace import (`P.brandRepoContext`, `P.createRepoSqlClient`, etc.).
        if FORBIDDEN_REPO_INTERNALS.contains(&prop)
            && matches!(
                m.object.get_inner_expression(),
                Expression::Identifier(id) if ImportedAliases::matches_ident_or_sym(&self.aliases.premier_namespaces, &self.aliases.premier_ns_syms, id, Some(self.scoping))
            )
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                m.span,
                format!(
                    "Accessing internal repository helper `{prop}` on a Premier namespace import is forbidden"
                ),
                None,
            );
        }

        // P0-G: Reject indirect use of `premier.repo` / `P.defineRepository` / `P.premier` (`const mk = premier.repo`, `const x = P.premier`, `(0, premier.repo)(...)`, `premier.repo.call(...)`, `Reflect.apply(premier.repo, ...)`)!
        let is_repo_member = (prop == "repo"
            && self.aliases.is_premier_obj(&m.object, Some(self.scoping)))
            || (prop == "defineRepository"
                && matches!(
                    m.object.get_inner_expression(),
                    Expression::Identifier(id) if ImportedAliases::matches_ident_or_sym(&self.aliases.premier_namespaces, &self.aliases.premier_ns_syms, id, Some(self.scoping))
                ));
        if is_repo_member && !is_direct_repo {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                m.span,
                "Indirect reference to `premier.repo` / `defineRepository` is forbidden; call `premier.repo(name, { ... })` directly so SQL & tenant checks run".into(),
                None,
            );
        } else if prop == "premier"
            && matches!(
                m.object.get_inner_expression(),
                Expression::Identifier(id) if ImportedAliases::matches_ident_or_sym(&self.aliases.premier_namespaces, &self.aliases.premier_ns_syms, id, Some(self.scoping))
            )
            && !self
                .allowed_premier_member_spans
                .contains(&(m.span.start, m.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                m.span,
                "`premier` cannot be aliased, destructured, or passed around; call `premier.repo(...)` directly".into(),
                None,
            );
        }
        walk::walk_static_member_expression(self, m);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        if ImportedAliases::matches_ident_or_sym(
            &self.aliases.define_repo_idents,
            &self.aliases.define_repo_syms,
            id,
            Some(self.scoping),
        ) && !self
            .direct_repo_callee_spans
            .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "Indirect reference to `defineRepository` is forbidden; call `defineRepository(name, { ... })` directly".into(),
                None,
            );
            return;
        }
        // P0-5 / P0-G: Positive allowlist on `premier` and Premier namespace imports!
        // Catches `const { repo } = premier`, `premier["repo"]`, `const pp = premier`, `f(premier)`, `({ p: premier })`!
        let is_premier_or_ns = ImportedAliases::matches_ident_or_sym(
            &self.aliases.premier_idents,
            &self.aliases.premier_syms,
            id,
            Some(self.scoping),
        ) || ImportedAliases::matches_ident_or_sym(
            &self.aliases.premier_namespaces,
            &self.aliases.premier_ns_syms,
            id,
            Some(self.scoping),
        );
        if is_premier_or_ns
            && !self
                .allowed_premier_ident_spans
                .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "`premier` cannot be aliased, destructured, bracket-indexed, or passed around; invoke `premier.<method>(...)` directly".into(),
                None,
            );
            return;
        }
        // Round-15 P1-1: Enforce positive allowlist on durable `ctx` (`durable_ctx_syms`)!
        // Catches `(0, ctx.mutate)`, `true ? ctx.query : x`, `null ?? ctx.mutateBatch`, `(ctx.mutate as any)["apply"]`,
        // `({ x = ctx } = {})`, `const getCtx = () => ctx`, `peek(ctx)` inside `ctx.step`, `throw ctx`, `ctx?.query`, etc.!
        if let Some(sym) = id
            .reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
            && self.durable_ctx_syms.contains(&sym)
            && !self
                .allowed_durable_ctx_spans
                .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E203",
                id.span,
                "`DurableContext` (`ctx`) cannot escape, be aliased, destructured, or invoked indirectly; invoke `ctx.<method>(...)` directly".into(),
                None,
            );
            return;
        }
        // P1-A: Positive allowlist on repository variables (`const r = premier.repo(...)` & imported repos)!
        // Catches `(r.queries.q as any).call(...)`, `const qs = r.queries`, `(0, r.queries.q)(...)`, `r["queries"]`, `Reflect.apply(r.queries.q, ...)`!
        if let Some(sym) = id
            .reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
            && self.repo_var_syms.contains(&sym)
            && !self
                .allowed_repo_var_spans
                .contains(&(id.span.start, id.span.end))
        {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                id.span,
                "Repository objects and their `.queries`/`.mutations` methods cannot be invoked directly, aliased, bracket-indexed, or passed to `call`/`apply`/`Reflect.apply`; pass `repo.queries.<method>` directly to `ctx.query`/`ctx.mutate`/`ctx.mutateBatch`".into(),
                None,
            );
        }
    }
}

impl<'a> RepoFileVisitor<'a> {
    fn check_repo_definition(&mut self, call: &CallExpression<'_>) {
        let Some(def_arg) = call.arguments.get(1).and_then(|a| a.as_expression()) else {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                call.span,
                "Repository definition must pass an inline object literal `{ queries, mutations }` for static SQL & tenant analysis".into(),
                None,
            );
            return;
        };
        let Expression::ObjectExpression(def_obj) = def_arg.get_inner_expression() else {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                def_arg.span(),
                "Repository definition must be an inline object literal (variables/helpers cannot be statically verified for SQL & tenant isolation)".into(),
                Some("Inline `{ queries: { ... }, mutations: { ... } }` inside premier.repo(name, { ... })"),
            );
            return;
        };

        let mut tenant_bound = true;
        let mut cell_global_tables: HashSet<String> = HashSet::new();

        for prop in &def_obj.properties {
            let ObjectPropertyKind::ObjectProperty(p) = prop else {
                match prop {
                    ObjectPropertyKind::SpreadProperty(sp) => {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            sp.span,
                            "Spread properties inside premier.repo(...) definition cannot be statically verified".into(),
                            None,
                        );
                    }
                    ObjectPropertyKind::MethodProperty(m) => {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            m.span,
                            "Getter/method properties on premier.repo(...) top-level definition cannot be statically verified".into(),
                            None,
                        );
                    }
                    ObjectPropertyKind::ObjectProperty(_) => {}
                }
                continue;
            };
            match prop_key_name(&p.key).as_deref() {
                Some("tenantBound") => {
                    if let Expression::BooleanLiteral(b) = p.value.get_inner_expression() {
                        tenant_bound = b.value;
                    } else {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            p.value.span(),
                            "`tenantBound` must be a static boolean literal".into(),
                            None,
                        );
                    }
                }
                Some("cellGlobalTables") => {
                    if let Expression::ArrayExpression(arr) = p.value.get_inner_expression() {
                        for elem in &arr.elements {
                            if let Some(s) = elem.as_expression().and_then(static_string_value) {
                                cell_global_tables.insert(s.to_ascii_lowercase());
                            } else {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E507",
                                    p.value.span(),
                                    "`cellGlobalTables` entries must be static string literals"
                                        .into(),
                                    None,
                                );
                            }
                        }
                    } else {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            p.value.span(),
                            "`cellGlobalTables` must be a static array of table name literals"
                                .into(),
                            None,
                        );
                    }
                }
                _ => {}
            }
        }

        for prop in &def_obj.properties {
            let ObjectPropertyKind::ObjectProperty(p) = prop else {
                continue;
            };
            let mode = match prop_key_name(&p.key).as_deref() {
                Some("queries") => RepoMode::Read,
                Some("mutations") => RepoMode::Write,
                _ => continue,
            };
            let Expression::ObjectExpression(methods_obj) = p.value.get_inner_expression() else {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    p.value.span(),
                    "Repository `queries`/`mutations` map must be an inline object literal for static SQL & tenant verification".into(),
                    None,
                );
                continue;
            };
            for mprop in &methods_obj.properties {
                match mprop {
                    ObjectPropertyKind::ObjectProperty(mp) => {
                        self.check_repo_method(&mp.value, mode, tenant_bound, &cell_global_tables);
                    }
                    ObjectPropertyKind::MethodProperty(m) => {
                        if m.kind != oxc_ast::ast::ObjectMethodKind::Method {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                m.span,
                                "Getter/setter properties are forbidden inside repository `queries`/`mutations` (cannot be statically verified)".into(),
                                None,
                            );
                            continue;
                        }
                        self.check_repo_handler_body(
                            m.value.r#async,
                            m.value.params.items.first().map(|p| &p.pattern),
                            m.span,
                            HandlerBody::Func(&m.value),
                            mode,
                            tenant_bound,
                            &cell_global_tables,
                            false,
                        );
                    }
                    ObjectPropertyKind::SpreadProperty(sp) => {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            sp.span,
                            "Spread properties inside repository `queries`/`mutations` cannot be statically verified".into(),
                            None,
                        );
                    }
                }
            }
        }
    }

    fn check_repo_method(
        &mut self,
        expr: &Expression<'_>,
        mode: RepoMode,
        tenant_bound: bool,
        cell_global_tables: &HashSet<String>,
    ) {
        let mut has_column_contract = false;
        let handler_expr: &Expression<'_> = match expr.get_inner_expression() {
            Expression::ObjectExpression(obj) => {
                let mut found_expr: Option<&Expression<'_>> = None;
                let mut found_method = None;
                for prop in &obj.properties {
                    match prop {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            match prop_key_name(&p.key).as_deref() {
                                Some("columns") => has_column_contract = true,
                                Some("handler") => found_expr = Some(&p.value),
                                _ => {}
                            }
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            if m.kind != oxc_ast::ast::ObjectMethodKind::Method {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E507",
                                    m.span,
                                    "Getter/setter properties are forbidden inside repository method descriptors".into(),
                                    None,
                                );
                            } else if prop_key_name(&m.key).as_deref() == Some("handler") {
                                found_method = Some(m);
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(sp) => {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                sp.span,
                                "Spread property in repository method descriptor cannot be statically verified".into(),
                                None,
                            );
                        }
                    }
                }
                if let Some(m) = found_method {
                    self.check_repo_handler_body(
                        m.value.r#async,
                        m.value.params.items.first().map(|p| &p.pattern),
                        m.span,
                        HandlerBody::Func(&m.value),
                        mode,
                        tenant_bound,
                        cell_global_tables,
                        has_column_contract,
                    );
                    return;
                }
                match found_expr {
                    Some(h) => h,
                    None => {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            obj.span,
                            "Repository method descriptor is missing an inline `handler` function"
                                .into(),
                            None,
                        );
                        return;
                    }
                }
            }
            other => other,
        };

        let (is_async, ctx_pat, span, body_kind) = match handler_expr.get_inner_expression() {
            Expression::ArrowFunctionExpression(arrow) => (
                arrow.r#async,
                arrow.params.items.first().map(|p| &p.pattern),
                arrow.span,
                HandlerBody::Arrow(arrow),
            ),
            Expression::FunctionExpression(func) => {
                // P1-1 (B1): Reject named function expressions (`q: function inner(ctx) { inner(fakeCtx) }`) that allow recursive self-calls with a forged ctx!
                if func.id.is_some() {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        func.span,
                        "Named function expressions are forbidden as repository handlers (prevents recursive self-invocation with a forged ctx); use method shorthand, an anonymous function, or an arrow function".into(),
                        None,
                    );
                    return;
                }
                (
                    func.r#async,
                    func.params.items.first().map(|p| &p.pattern),
                    func.span,
                    HandlerBody::Func(func),
                )
            }
            _ => {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    handler_expr.span(),
                    "Repository method handler must be an inline function or arrow expression (external helpers cannot be statically verified)".into(),
                    None,
                );
                return;
            }
        };

        self.check_repo_handler_body(
            is_async,
            ctx_pat,
            span,
            body_kind,
            mode,
            tenant_bound,
            cell_global_tables,
            has_column_contract,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn check_repo_handler_body(
        &mut self,
        is_async: bool,
        ctx_pat: Option<&BindingPattern<'_>>,
        span: Span,
        body_kind: HandlerBody<'_>,
        mode: RepoMode,
        tenant_bound: bool,
        cell_global_tables: &HashSet<String>,
        has_column_contract: bool,
    ) {
        if is_async {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E504",
                span,
                "Repository query/mutation handlers must be strictly synchronous (remove `async`); Cloudflare DO SQLite transactionSync cannot suspend across await".into(),
                Some("Remove `async` and return synchronously from ctx.sql / ctx.db"),
            );
        }

        let mut ctx_symbol: Option<SymbolId> = None;
        let mut ctx_name = String::new();
        let mut tenant_symbols: HashSet<SymbolId> = HashSet::new();

        if let Some(pat) = ctx_pat {
            match pat {
                BindingPattern::BindingIdentifier(id) => {
                    ctx_name = id.name.to_string();
                    ctx_symbol = id.symbol_id.get();
                }
                BindingPattern::AssignmentPattern(a) => {
                    if let BindingPattern::BindingIdentifier(id) = &a.left {
                        ctx_name = id.name.to_string();
                        ctx_symbol = id.symbol_id.get();
                    } else {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            pat.span(),
                            "Repository context parameter cannot be destructured; use `(ctx, ...)` so SQL & tenant checks stay sound".into(),
                            None,
                        );
                    }
                }
                BindingPattern::ObjectPattern(obj) => {
                    // Fail closed if `sql`, `db`, `storage`, or `...rest` is destructured out of the ctx param!
                    let mut unsafe_destructure = obj.rest.is_some();
                    for prop in &obj.properties {
                        match prop_key_name(&prop.key).as_deref() {
                            Some("tenantId") => {
                                if let BindingPattern::BindingIdentifier(id) = &prop.value
                                    && let Some(sym) = id.symbol_id.get()
                                {
                                    tenant_symbols.insert(sym);
                                }
                            }
                            Some("cellId") | Some("nowMs") => {}
                            _ => unsafe_destructure = true,
                        }
                    }
                    if unsafe_destructure {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            obj.span,
                            "Destructuring `sql`/`db`/`storage` from the repository context parameter is forbidden; use `ctx.sql.*` / `ctx.db.*` directly".into(),
                            None,
                        );
                    }
                }
                _ => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        pat.span(),
                        "Repository context parameter must be a simple identifier `(ctx, ...)`"
                            .into(),
                        None,
                    );
                }
            }
        }

        let mut body_checker = RepoHandlerChecker {
            source: self.source,
            line_index: self.line_index,
            scoping: self.scoping,
            aliases: self.aliases,
            catalog: self.catalog,
            drizzle_tables: self.drizzle_tables,
            drizzle_table_syms: self.drizzle_table_syms,
            exported_name_counts: self.exported_name_counts,
            diagnostics: self.diagnostics,
            mode,
            tenant_bound,
            cell_global_tables,
            has_column_contract,
            ctx_symbol,
            ctx_name,
            tenant_symbols,
            const_sql_frags: HashMap::new(),
            any_sql_frag_syms: HashSet::new(),
            nested_fn_depth: 0,
            checked_drizzle_roots: HashSet::new(),
            allowed_ctx_ref_spans: HashSet::new(),
            allowed_ctx_sql_spans: HashSet::new(),
            allowed_ctx_db_spans: HashSet::new(),
            allowed_sql_ref_spans: HashSet::new(),
        };

        match body_kind {
            HandlerBody::Arrow(a) => match &a.body {
                oxc_ast::ast::ArrowFunctionBody::FunctionBody(block) => {
                    body_checker.visit_function_body(block);
                }
                other => {
                    if let Some(expr) = other.as_expression() {
                        if returns_promise_expr(expr) {
                            push_diag(
                                body_checker.diagnostics,
                                body_checker.source,
                                body_checker.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E504",
                                expr.span(),
                                "Repository handler returns a Promise/thenable; handlers must return synchronous values".into(),
                                None,
                            );
                        }
                        body_checker.visit_expression(expr);
                    }
                }
            },
            HandlerBody::Func(f) => {
                if let Some(b) = &f.body {
                    body_checker.visit_function_body(b);
                }
            }
        }
    }
}
