// SPDX-License-Identifier: MIT OR Apache-2.0
//! Cross-module Drizzle table mutation/escape taint propagation.

use super::*;

/// Collect the `SymbolId` of every repository handler's first parameter (`ctx`) inside `premier.repo(...)` / `defineRepository(...)`.
/// Used by `find_mutated_or_escaped_table_syms` so ONLY genuine `<ctx>.db.*` chains (never `fake.from(orders)`) are allowed!
fn collect_repo_handler_ctx_syms(
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
) -> HashSet<SymbolId> {
    struct CtxCollector<'a> {
        scoping: &'a Scoping,
        aliases: &'a ImportedAliases,
        ctx_syms: HashSet<SymbolId>,
    }
    impl<'a> CtxCollector<'a> {
        fn record_first_param(&mut self, pat: Option<&BindingPattern<'_>>) {
            if let Some(BindingPattern::BindingIdentifier(id)) = pat
                && let Some(sym) = id.symbol_id.get()
            {
                self.ctx_syms.insert(sym);
            }
        }
        fn inspect_handler_expr(&mut self, expr: &Expression<'_>) {
            match expr.get_inner_expression() {
                Expression::ArrowFunctionExpression(a) => {
                    self.record_first_param(a.params.items.first().map(|p| &p.pattern));
                }
                Expression::FunctionExpression(f) => {
                    self.record_first_param(f.params.items.first().map(|p| &p.pattern));
                }
                Expression::ObjectExpression(obj) => {
                    for p in &obj.properties {
                        match p {
                            ObjectPropertyKind::ObjectProperty(op)
                                if prop_key_name(&op.key).as_deref() == Some("handler") =>
                            {
                                self.inspect_handler_expr(&op.value);
                            }
                            ObjectPropertyKind::MethodProperty(m)
                                if prop_key_name(&m.key).as_deref() == Some("handler") =>
                            {
                                self.record_first_param(
                                    m.value.params.items.first().map(|p| &p.pattern),
                                );
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
    }
    impl<'a, 'b> Visit<'b> for CtxCollector<'a> {
        fn visit_call_expression(&mut self, call: &CallExpression<'b>) {
            if self.aliases.is_repo_call(call, Some(self.scoping))
                && let Some(def_arg) = call.arguments.get(1).and_then(|a| a.as_expression())
                && let Expression::ObjectExpression(def_obj) = def_arg.get_inner_expression()
            {
                for prop in &def_obj.properties {
                    if let ObjectPropertyKind::ObjectProperty(p) = prop
                        && matches!(
                            prop_key_name(&p.key).as_deref(),
                            Some("queries" | "mutations")
                        )
                        && let Expression::ObjectExpression(methods) =
                            p.value.get_inner_expression()
                    {
                        for mp in &methods.properties {
                            match mp {
                                ObjectPropertyKind::ObjectProperty(op) => {
                                    self.inspect_handler_expr(&op.value);
                                }
                                ObjectPropertyKind::MethodProperty(m) => {
                                    self.record_first_param(
                                        m.value.params.items.first().map(|p| &p.pattern),
                                    );
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            walk::walk_call_expression(self, call);
        }
    }
    let mut c = CtxCollector {
        scoping,
        aliases,
        ctx_syms: HashSet::new(),
    };
    c.visit_program(program);
    c.ctx_syms
}

/// Returns true iff `expr` is a direct fluent chain rooted at `<ctx_sym>.db` where `ctx_sym` is in `repo_ctx_syms`.
fn expr_roots_at_verified_ctx_db(
    expr: &Expression<'_>,
    scoping: &Scoping,
    repo_ctx_syms: &HashSet<SymbolId>,
) -> bool {
    let mut cur = expr;
    loop {
        match cur {
            Expression::StaticMemberExpression(m) => {
                if m.property.name == "db"
                    && let Expression::Identifier(id) = &m.object
                    && let Some(sym) = id
                        .reference_id
                        .get()
                        .and_then(|r| scoping.get_reference(r).symbol_id())
                    && repo_ctx_syms.contains(&sym)
                {
                    return true;
                }
                cur = &m.object;
            }
            Expression::CallExpression(c) => {
                cur = &c.callee;
            }
            _ => return false,
        }
    }
}

/// Positive allowlist on every `IdentifierReference` to a verified Drizzle `sqliteTable` symbol (N1–N3 + Fix A):
/// A table symbol is ONLY trusted if EVERY reference to it in the module is one of:
///   1. `export default orders`
///   2. Direct table argument to `.from(orders)` / `.insert(orders)` / `.update(orders)` / `.delete(orders)` / `.*Join(orders, ...)`
///      ON A VERIFIED `<ctx>.db` CHAIN (never `fake.from(orders)`!)
///   3. Direct column access `orders.<col>` passed to a genuine `drizzle-orm` imported operator (NEVER unbound globals!),
///      `.groupBy`/`.orderBy` ON A VERIFIED `<ctx>.db` CHAIN, or a property value / `target` array inside
///      `.select({...})` / `.returning({...})` / `.onConflictDoUpdate({...})` / `.onConflictDoNothing({...})` ON A VERIFIED `<ctx>.db` CHAIN!
pub(super) fn find_mutated_or_escaped_table_syms(
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
    candidate_syms: &HashSet<SymbolId>,
) -> HashSet<SymbolId> {
    if candidate_syms.is_empty() {
        return HashSet::new();
    }
    let repo_ctx_syms = collect_repo_handler_ctx_syms(program, scoping, aliases);
    struct EscapeFinder<'a> {
        scoping: &'a Scoping,
        aliases: &'a ImportedAliases,
        repo_ctx_syms: &'a HashSet<SymbolId>,
        candidates: &'a HashSet<SymbolId>,
        allowed_ref_spans: HashSet<(u32, u32)>,
        tainted: HashSet<SymbolId>,
    }
    impl<'a> EscapeFinder<'a> {
        fn ident_candidate_sym(
            &self,
            id: &oxc_ast::ast::IdentifierReference<'_>,
        ) -> Option<SymbolId> {
            let sym = id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
            if self.candidates.contains(&sym) {
                Some(sym)
            } else {
                None
            }
        }
        fn allow_bare_table_expr(&mut self, expr: &Expression<'_>) {
            if let Expression::Identifier(id) = expr
                && self.ident_candidate_sym(id).is_some()
            {
                self.allowed_ref_spans.insert((id.span.start, id.span.end));
            }
        }
        fn allow_table_col_expr(&mut self, expr: &Expression<'_>) {
            if let Expression::StaticMemberExpression(m) = expr
                && let Expression::Identifier(id) = &m.object
                && self.ident_candidate_sym(id).is_some()
            {
                self.allowed_ref_spans.insert((id.span.start, id.span.end));
            }
        }
        fn is_pure_drizzle_op_callee(&self, callee: &Expression<'_>) -> bool {
            match callee {
                // Fix A (X6) + P1-2 (B5): ONLY genuine `drizzle-orm` pure predicate/order/agg operator symbols!
                Expression::Identifier(id) => id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_some_and(|sym| self.aliases.drizzle_any_op_syms.contains(&sym)),
                Expression::StaticMemberExpression(m) => {
                    matches!(
                        m.property.name.as_str(),
                        "eq" | "and"
                            | "or"
                            | "not"
                            | "ne"
                            | "gt"
                            | "gte"
                            | "lt"
                            | "lte"
                            | "like"
                            | "ilike"
                            | "notLike"
                            | "inArray"
                            | "notInArray"
                            | "isNull"
                            | "isNotNull"
                            | "between"
                            | "notBetween"
                            | "asc"
                            | "desc"
                            | "count"
                            | "sum"
                            | "avg"
                            | "min"
                            | "max"
                    ) && matches!(
                        &m.object,
                        Expression::Identifier(ns)
                            if ImportedAliases::matches_ident_or_sym(
                                &self.aliases.drizzle_ns_idents,
                                &self.aliases.drizzle_ns_syms,
                                ns,
                                Some(self.scoping),
                            )
                    )
                }
                _ => false,
            }
        }
        /// P1-2 (B4/B11): Recursively allow `orders.<col>` ONLY inside a pure Drizzle expression tree
        /// rooted directly in an argument to a verified `<ctx>.db.<method>(...)` call (NEVER `(eq(...) as any).queryChunks`!).
        fn allow_verified_drizzle_expr_tree(&mut self, expr: &Expression<'_>) {
            match expr {
                Expression::StaticMemberExpression(_) => {
                    self.allow_table_col_expr(expr);
                }
                Expression::CallExpression(op_call)
                    if self.is_pure_drizzle_op_callee(&op_call.callee) =>
                {
                    for arg in &op_call.arguments {
                        if let Some(e) = arg.as_expression() {
                            self.allow_verified_drizzle_expr_tree(e);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    impl<'a, 'b> Visit<'b> for EscapeFinder<'a> {
        fn visit_export_default_declaration(
            &mut self,
            decl: &oxc_ast::ast::ExportDefaultDeclaration<'b>,
        ) {
            if let oxc_ast::ast::ExportDefaultDeclarationKind::Identifier(id) = &decl.declaration
                && self.ident_candidate_sym(id).is_some()
            {
                self.allowed_ref_spans.insert((id.span.start, id.span.end));
            }
            walk::walk_export_default_declaration(self, decl);
        }

        fn visit_call_expression(&mut self, call: &CallExpression<'b>) {
            // 1. ONLY allow table/column references directly inside verified `<ctx>.db.<method>(...)` arguments!
            if let Expression::StaticMemberExpression(m) = &call.callee
                && expr_roots_at_verified_ctx_db(&m.object, self.scoping, self.repo_ctx_syms)
            {
                match m.property.name.as_str() {
                    "from" | "insert" | "update" | "delete" => {
                        if let Some(arg0) = call.arguments.first().and_then(|a| a.as_expression()) {
                            self.allow_bare_table_expr(arg0);
                        }
                    }
                    "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin" => {
                        if let Some(arg0) = call.arguments.first().and_then(|a| a.as_expression()) {
                            self.allow_bare_table_expr(arg0);
                        }
                        if let Some(arg1) = call.arguments.get(1).and_then(|a| a.as_expression()) {
                            self.allow_verified_drizzle_expr_tree(arg1);
                        }
                    }
                    "where" | "having" | "orderBy" | "groupBy" => {
                        for arg in &call.arguments {
                            if let Some(e) = arg.as_expression() {
                                self.allow_verified_drizzle_expr_tree(e);
                            }
                        }
                    }
                    "select"
                    | "selectDistinct"
                    | "returning"
                    | "onConflictDoUpdate"
                    | "onConflictDoNothing" => {
                        if let Some(arg0) = call.arguments.first().and_then(|a| a.as_expression())
                            && let Expression::ObjectExpression(obj) = arg0
                        {
                            for p in &obj.properties {
                                if let ObjectPropertyKind::ObjectProperty(op) = p {
                                    self.allow_verified_drizzle_expr_tree(&op.value);
                                    if prop_key_name(&op.key).as_deref() == Some("target")
                                        && let Expression::ArrayExpression(arr) = &op.value
                                    {
                                        for el in &arr.elements {
                                            if let Some(e) = el.as_expression() {
                                                self.allow_table_col_expr(e);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            walk::walk_call_expression(self, call);
        }

        fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'b>) {
            if let Some(sym) = self.ident_candidate_sym(id)
                && !self
                    .allowed_ref_spans
                    .contains(&(id.span.start, id.span.end))
            {
                self.tainted.insert(sym);
            }
        }
    }
    let mut finder = EscapeFinder {
        scoping,
        aliases,
        repo_ctx_syms: &repo_ctx_syms,
        candidates: candidate_syms,
        allowed_ref_spans: HashSet::new(),
        tainted: HashSet::new(),
    };
    finder.visit_program(program);
    finder.tainted
}

/// Fix B & C (X1, X2, X7): Scan EVERY module in the transitive import graph for:
///   1. Namespace imports (`import * as S from "./schema.ts"`) targeting a schema/barrel module -> taints all tables exported by that module!
///   2. Escaped/mutated uses of ANY imported or local Drizzle table (`import "./evil.ts"` doing `(orders as any).tenantId.name = "status"`) -> taints its canonical `(origin_file, origin_name)` globally!
fn scan_module_for_tainted_origins(
    file: &Path,
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
    local_drizzle: &[(String, Option<SymbolId>, bool, DrizzleTableInfo)],
    file_exports: &HashMap<PathBuf, HashMap<String, DrizzleTableInfo>>,
    tainted_origins: &mut HashSet<(PathBuf, String)>,
) {
    let mut sym_to_origin: HashMap<SymbolId, (PathBuf, String)> = HashMap::new();
    for (_name, sym, _exported, info) in local_drizzle {
        if let (Some(id), Some(orig)) = (sym, &info.origin) {
            sym_to_origin.insert(*id, orig.clone());
        }
    }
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
        let Some(exported_map) = file_exports.get(&canon) else {
            continue;
        };
        let Some(specs) = &imp.specifiers else {
            continue;
        };
        for s in specs {
            match s {
                // Fix B (X1 / X7): ANY namespace import `import * as S from "./schema.ts"` exposes mutable properties on S!
                oxc_ast::ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => {
                    for info in exported_map.values() {
                        if let Some(orig) = &info.origin {
                            tainted_origins.insert(orig.clone());
                        }
                    }
                }
                oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(sp) => {
                    let imported = match &sp.imported {
                        oxc_ast::ast::ModuleExportName::IdentifierName(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::IdentifierReference(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::StringLiteral(st) => {
                            st.value.as_str().unwrap_or("")
                        }
                    };
                    if let Some(sym) = sp.local.symbol_id.get()
                        && let Some(info) = exported_map.get(imported)
                        && let Some(orig) = &info.origin
                    {
                        sym_to_origin.insert(sym, orig.clone());
                    }
                }
                oxc_ast::ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(def) => {
                    if let Some(sym) = def.local.symbol_id.get()
                        && let Some(info) = exported_map.get("default")
                        && let Some(orig) = &info.origin
                    {
                        sym_to_origin.insert(sym, orig.clone());
                    }
                }
            }
        }
    }
    let candidates: HashSet<SymbolId> = sym_to_origin.keys().copied().collect();
    for bad_sym in find_mutated_or_escaped_table_syms(program, scoping, aliases, &candidates) {
        if let Some(orig) = sym_to_origin.get(&bad_sym) {
            tainted_origins.insert(orig.clone());
        }
    }
}

pub(super) fn collect_cross_module_tainted_origins(
    root_canon: &Path,
    root_program: &Program<'_>,
    root_scoping: &Scoping,
    root_aliases: &ImportedAliases,
    root_local_drizzle: &[(String, Option<SymbolId>, bool, DrizzleTableInfo)],
    file_exports: &HashMap<PathBuf, HashMap<String, DrizzleTableInfo>>,
    visited_files: &HashSet<PathBuf>,
) -> HashSet<(PathBuf, String)> {
    let mut tainted_origins: HashSet<(PathBuf, String)> = HashSet::new();
    // 1. Scan root module
    scan_module_for_tainted_origins(
        root_canon,
        root_program,
        root_scoping,
        root_aliases,
        root_local_drizzle,
        file_exports,
        &mut tainted_origins,
    );
    // 2. Scan EVERY other visited module in the transitive import graph (e.g. `schema.ts`, `evil.ts`, barrels!)
    for canon in visited_files {
        if canon == root_canon {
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
        let imp_aliases = ImportedAliases::from_program_with_file(&parsed.program, Some(canon));
        let mut dummy_cat = SchemaCatalog::default();
        let mut dummy_tbls = HashMap::new();
        let local_tbls = collect_file_schemas(
            &parsed.program,
            &imp_aliases,
            Some(sem.semantic.scoping()),
            Some(canon),
            None,
            &mut dummy_cat,
            &mut dummy_tbls,
        );
        scan_module_for_tainted_origins(
            canon,
            &parsed.program,
            sem.semantic.scoping(),
            &imp_aliases,
            &local_tbls,
            file_exports,
            &mut tainted_origins,
        );
    }
    tainted_origins
}

pub(super) fn build_drizzle_table_syms(
    file: &Path,
    program: &Program<'_>,
    scoping: &Scoping,
    aliases: &ImportedAliases,
    local_drizzle: &[(String, Option<SymbolId>, bool, DrizzleTableInfo)],
    file_exports: &HashMap<PathBuf, HashMap<String, DrizzleTableInfo>>,
) -> HashMap<SymbolId, DrizzleTableInfo> {
    let mut syms: HashMap<SymbolId, DrizzleTableInfo> = HashMap::new();
    for (_name, sym, _exported, info) in local_drizzle {
        if let Some(id) = sym {
            syms.insert(*id, info.clone());
        }
    }
    for stmt in &program.body {
        let Statement::ImportDeclaration(imp) = stmt else {
            continue;
        };
        let Some(spec) = imp.source.value.as_str() else {
            continue;
        };
        // Only relative local schema files can be statically verified; non-relative packages fail closed!
        let Some(target) = resolve_relative_ts_import(file, spec) else {
            continue;
        };
        let Ok(canon) = std::fs::canonicalize(&target) else {
            continue;
        };
        let Some(exported_map) = file_exports.get(&canon) else {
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
                    if let Some(sym) = sp.local.symbol_id.get()
                        && let Some(info) = exported_map.get(imported)
                    {
                        let mut cloned = info.clone();
                        // P1-B: Preserve the ORIGINAL exported name (never overwrite with local alias `invoices as orders`!)
                        cloned.original_export_name = Some(imported.to_string());
                        cloned.exported_or_imported = true;
                        syms.insert(sym, cloned);
                    }
                }
                oxc_ast::ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(def) => {
                    if let Some(sym) = def.local.symbol_id.get()
                        && let Some(info) = exported_map.get("default")
                    {
                        let mut cloned = info.clone();
                        cloned.original_export_name = Some("default".to_string());
                        cloned.exported_or_imported = true;
                        syms.insert(sym, cloned);
                    }
                }
                _ => {}
            }
        }
    }
    // Positive allowlist check: taint any table symbol used outside verified Drizzle positions!
    let candidate_ids: HashSet<SymbolId> = syms.keys().copied().collect();
    for bad in find_mutated_or_escaped_table_syms(program, scoping, aliases, &candidate_ids) {
        syms.remove(&bad);
    }
    syms
}
