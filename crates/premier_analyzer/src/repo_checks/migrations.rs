// SPDX-License-Identifier: MIT OR Apache-2.0
//! Declarative SQLite migration DDL catalog and Drizzle sqliteTable extraction.

use super::*;

pub(super) fn collect_imported_schemas(
    file: &Path,
    program: &Program<'_>,
    catalog: &mut SchemaCatalog,
    drizzle_tables: &mut HashMap<String, DrizzleTableInfo>,
    file_exports: &mut HashMap<PathBuf, HashMap<String, DrizzleTableInfo>>,
    visited: &mut HashSet<PathBuf>,
) {
    if visited.len() > 256 {
        return;
    }
    for (spec, _) in collect_module_specifiers(program) {
        let Some(target) = resolve_relative_ts_import(file, &spec) else {
            continue;
        };
        let Ok(canon) = std::fs::canonicalize(&target) else {
            continue;
        };
        if is_premier_core_package_file(&canon) {
            continue;
        }
        if !visited.insert(canon.clone()) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(&canon) else {
            continue;
        };
        let allocator = Allocator::default();
        let st = SourceType::from_path(&canon).unwrap_or_else(|_| SourceType::ts());
        let parsed = Parser::new(&allocator, &src, st).parse();
        if !parsed.diagnostics.is_empty() {
            continue;
        }
        let sem = oxc_semantic::SemanticBuilder::new().build(&parsed.program);
        let imp_aliases = ImportedAliases::from_program_with_file(&parsed.program, Some(&canon));
        collect_imported_schemas(
            &canon,
            &parsed.program,
            catalog,
            drizzle_tables,
            file_exports,
            visited,
        );
        let local_tbls = collect_file_schemas(
            &parsed.program,
            &imp_aliases,
            Some(sem.semantic.scoping()),
            Some(&canon),
            None,
            catalog,
            drizzle_tables,
        );
        // Record ONLY genuinely exported, non-tainted top-level `const` Drizzle tables (N5/N5b)!
        let candidate_local: HashSet<SymbolId> =
            local_tbls.iter().filter_map(|(_, s, _, _)| *s).collect();
        let tainted_local = find_mutated_or_escaped_table_syms(
            &parsed.program,
            sem.semantic.scoping(),
            &imp_aliases,
            &candidate_local,
        );
        let mut local_verified: HashMap<String, DrizzleTableInfo> = HashMap::new();
        let mut mod_exports: HashMap<String, DrizzleTableInfo> = HashMap::new();
        for (name, sym, is_exported, info) in local_tbls {
            if sym.is_some_and(|s| tainted_local.contains(&s)) {
                continue;
            }
            if is_exported {
                mod_exports.insert(name.clone(), info.clone());
            }
            if name != "default" {
                local_verified.insert(name, info);
            }
        }
        for stmt in &parsed.program.body {
            match stmt {
                Statement::ExportFromDeclaration(ef) => {
                    if let Some(sub_spec) = ef.source.value.as_str()
                        && let Some(sub_t) = resolve_relative_ts_import(&canon, sub_spec)
                        && let Ok(sub_c) = std::fs::canonicalize(&sub_t)
                        && let Some(sub_exp) = file_exports.get(&sub_c).cloned()
                    {
                        for sp in &ef.specifiers {
                            let orig = sp.local.name().as_str();
                            let exp_name = sp.exported.name().as_str();
                            if let Some(info) = sub_exp.get(orig) {
                                mod_exports.insert(exp_name.to_string(), info.clone());
                            } else {
                                mod_exports.remove(exp_name);
                            }
                        }
                    }
                }
                Statement::ExportAllDeclaration(ea) => {
                    if let Some(sub_spec) = ea.source.value.as_str()
                        && let Some(sub_t) = resolve_relative_ts_import(&canon, sub_spec)
                        && let Ok(sub_c) = std::fs::canonicalize(&sub_t)
                        && let Some(sub_exp) = file_exports.get(&sub_c).cloned()
                    {
                        for (k, v) in sub_exp {
                            if k != "default" {
                                mod_exports.insert(k, v);
                            }
                        }
                    }
                }
                Statement::ExportNamedDeclaration(en) => {
                    for sp in &en.specifiers {
                        let orig = sp.local.name().as_str();
                        let exp_name = sp.exported.name().as_str();
                        // N5: Look up in `local_verified`; if `orig` is NOT a verified top-level `const` table, REMOVE `exp_name`!
                        if let Some(info) = local_verified.get(orig).cloned() {
                            mod_exports.insert(exp_name.to_string(), info);
                        } else {
                            mod_exports.remove(exp_name);
                        }
                    }
                }
                Statement::ExportDefaultDeclaration(ed) => {
                    if let oxc_ast::ast::ExportDefaultDeclarationKind::Identifier(id) =
                        &ed.declaration
                    {
                        if let Some(info) = local_verified.get(id.name.as_str()).cloned() {
                            mod_exports.insert("default".to_string(), info);
                        } else {
                            mod_exports.remove("default");
                        }
                    }
                }
                _ => {}
            }
        }
        file_exports.insert(canon, mod_exports);
    }
    // Map renamed & default Drizzle table imports into `drizzle_tables` for fallback name lookups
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
                oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(sp) => {
                    let imported = match &sp.imported {
                        oxc_ast::ast::ModuleExportName::IdentifierName(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::IdentifierReference(id) => id.name.as_str(),
                        oxc_ast::ast::ModuleExportName::StringLiteral(st) => {
                            st.value.as_str().unwrap_or("")
                        }
                    };
                    let local = sp.local.name.to_string();
                    if let Some(info) = exported_map.get(imported) {
                        drizzle_tables.insert(local, info.clone());
                    }
                }
                oxc_ast::ast::ImportDeclarationSpecifier::ImportDefaultSpecifier(def) => {
                    let local = def.local.name.to_string();
                    if let Some(info) = exported_map.get("default") {
                        drizzle_tables.insert(local, info.clone());
                    }
                }
                _ => {}
            }
        }
    }
}

struct MigrationEntryAst {
    version: Option<i64>,
    ddls: Vec<(String, Span)>,
    span: Span,
}

type DrizzleBinding = (String, Option<SymbolId>, bool, DrizzleTableInfo);

pub(super) fn collect_file_schemas(
    program: &Program<'_>,
    aliases: &ImportedAliases,
    scoping: Option<&Scoping>,
    origin_file: Option<&Path>,
    mut diag_ctx: Option<(&str, &LineIndex, &mut Vec<PremierDiagnostic>)>,
    catalog: &mut SchemaCatalog,
    drizzle_tables: &mut HashMap<String, DrizzleTableInfo>,
) -> Vec<DrizzleBinding> {
    let mut collector = SchemaAstCollector {
        aliases,
        migration_lists: Vec::new(),
    };
    collector.visit_program(program);

    // N4/N5b: Collect `sqliteTable(...)` ONLY from direct top-level `program.body` `const` declarations
    // (NEVER block-scoped `{ const orders = ... }`, `if`, `for`, or function-nested decoys)!
    let mut top_level_drizzle = Vec::new();
    for stmt in &program.body {
        match stmt {
            Statement::VariableDeclaration(decl) if decl.kind == VariableDeclarationKind::Const => {
                for d in &decl.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &d.id
                        && let Some(init) = &d.init
                        && let Some(mut info) = extract_drizzle_sqlite_table(init, aliases, scoping)
                    {
                        let name = id.name.to_string();
                        info.origin = origin_file.map(|p| (p.to_path_buf(), name.clone()));
                        info.original_export_name = Some(name.clone());
                        info.exported_or_imported = false;
                        top_level_drizzle.push((name, id.symbol_id.get(), false, info));
                    }
                }
            }
            Statement::ExportDeclaration(ed) => {
                if let oxc_ast::ast::Declaration::VariableDeclaration(decl) = &ed.declaration
                    && decl.kind == VariableDeclarationKind::Const
                {
                    for d in &decl.declarations {
                        if let BindingPattern::BindingIdentifier(id) = &d.id
                            && let Some(init) = &d.init
                            && let Some(mut info) =
                                extract_drizzle_sqlite_table(init, aliases, scoping)
                        {
                            let name = id.name.to_string();
                            info.origin = origin_file.map(|p| (p.to_path_buf(), name.clone()));
                            info.original_export_name = Some(name.clone());
                            info.exported_or_imported = true;
                            top_level_drizzle.push((name, id.symbol_id.get(), true, info));
                        }
                    }
                }
            }
            Statement::ExportDefaultDeclaration(ed) => {
                if let Some(expr) = ed.declaration.as_expression()
                    && let Some(mut info) = extract_drizzle_sqlite_table(expr, aliases, scoping)
                {
                    info.origin = origin_file.map(|p| (p.to_path_buf(), "default".to_string()));
                    info.original_export_name = Some("default".to_string());
                    info.exported_or_imported = true;
                    top_level_drizzle.push(("default".to_string(), None, true, info));
                }
            }
            _ => {}
        }
    }

    for list in collector.migration_lists {
        for (idx, entry) in list.into_iter().enumerate() {
            let expected = (idx + 1) as i64;
            if entry.version != Some(expected)
                && let Some((src, li, diags)) = diag_ctx.as_mut()
            {
                push_diag(
                    diags,
                    src,
                    li,
                    DiagnosticSeverity::Error,
                    "PREMIER_E512",
                    entry.span,
                    format!(
                        "App migrations must declare contiguous `version` numbers starting at 1 (expected `version: {expected}`, got {:?})",
                        entry.version
                    ),
                    Some(
                        "Use `{ version: 1, name: \"...\", sql: \"...\" }` with strictly ascending versions 1..N",
                    ),
                );
            }
            for (ddl, span) in entry.ddls {
                match &mut diag_ctx {
                    Some((src, li, diags)) => {
                        apply_migration_ddl(&ddl, span, catalog, Some((src, li, diags)))
                    }
                    None => apply_migration_ddl(&ddl, span, catalog, None),
                }
            }
        }
    }
    for (var_name, _, _, info) in &top_level_drizzle {
        if var_name != "default" {
            drizzle_tables.insert(var_name.clone(), info.clone());
        }
    }
    top_level_drizzle
}

struct SchemaAstCollector<'a> {
    aliases: &'a ImportedAliases,
    migration_lists: Vec<Vec<MigrationEntryAst>>,
}

impl<'a> Visit<'a> for SchemaAstCollector<'a> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.aliases.is_migrations_define_call(call)
            && let Some(arg) = call.arguments.first().and_then(|a| a.as_expression())
        {
            let mut entries = Vec::new();
            extract_migrations_from_expr(arg, &mut entries);
            self.migration_lists.push(entries);
        }
        walk::walk_call_expression(self, call);
    }
}

fn extract_migrations_from_expr(expr: &Expression<'_>, out: &mut Vec<MigrationEntryAst>) {
    let Expression::ArrayExpression(arr) = expr.get_inner_expression() else {
        return;
    };
    for elem in &arr.elements {
        let Some(e) = elem.as_expression() else {
            continue;
        };
        let Expression::ObjectExpression(obj) = e.get_inner_expression() else {
            continue;
        };
        let mut version: Option<i64> = None;
        let mut ddls: Vec<(String, Span)> = Vec::new();
        for prop in &obj.properties {
            let ObjectPropertyKind::ObjectProperty(p) = prop else {
                continue;
            };
            match prop_key_name(&p.key).as_deref() {
                Some("version") => {
                    if let Expression::NumericLiteral(n) = p.value.get_inner_expression()
                        && n.value.fract() == 0.0
                    {
                        version = Some(n.value as i64);
                    }
                }
                Some("sql") => {
                    extract_ddl_strings(&p.value, &mut ddls);
                }
                _ => {}
            }
        }
        out.push(MigrationEntryAst {
            version,
            ddls,
            span: obj.span,
        });
    }
}

fn extract_ddl_strings(expr: &Expression<'_>, out: &mut Vec<(String, Span)>) {
    match expr.get_inner_expression() {
        Expression::StringLiteral(s) => {
            if let Some(v) = s.value.as_str() {
                out.push((v.to_string(), s.span));
            }
        }
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
            let text: String = t
                .quasis
                .iter()
                .map(|q| {
                    q.value
                        .cooked
                        .and_then(|c| c.as_str())
                        .unwrap_or(q.value.raw.as_str())
                })
                .collect();
            out.push((text, t.span));
        }
        Expression::ArrayExpression(arr) => {
            for elem in &arr.elements {
                if let Some(e) = elem.as_expression() {
                    extract_ddl_strings(e, out);
                }
            }
        }
        _ => {}
    }
}

fn extract_drizzle_sqlite_table(
    expr: &Expression<'_>,
    aliases: &ImportedAliases,
    scoping: Option<&Scoping>,
) -> Option<DrizzleTableInfo> {
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return None;
    };
    if !aliases.is_sqlite_table_call(call, scoping) {
        return None;
    }
    let phys_table = call
        .arguments
        .first()
        .and_then(|a| a.as_expression())
        .and_then(static_string_value)?;
    let cols_arg = call.arguments.get(1)?.as_expression()?;
    let Expression::ObjectExpression(obj) = cols_arg.get_inner_expression() else {
        return None;
    };
    let mut columns = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    for prop in &obj.properties {
        // P0 #2: Reject spreads, getters/methods, computed keys, and duplicate keys inside `sqliteTable` columns!
        let ObjectPropertyKind::ObjectProperty(p) = prop else {
            return None;
        };
        let js_key = prop_key_name(&p.key)?;
        if !seen_keys.insert(js_key.clone()) {
            return None;
        }
        // P0-C: ONLY accept genuine `drizzle-orm/sqlite-core` column builders (`text`/`integer`/`real`/`blob`/`numeric`)!
        // Unverified wrapper functions like `const tx = () => text("status")` map to `"__opaque__"` so they NEVER match `tenant_id`!
        let phys_col = extract_drizzle_column_name(&p.value, aliases, scoping)
            .unwrap_or_else(|| "__opaque__".to_string());
        columns.push((js_key, phys_col, p.span));
    }
    Some(DrizzleTableInfo {
        physical_table: phys_table,
        columns,
        span: call.span,
        origin: None,
        original_export_name: None,
        exported_or_imported: false,
    })
}

fn extract_drizzle_column_name(
    expr: &Expression<'_>,
    aliases: &ImportedAliases,
    scoping: Option<&Scoping>,
) -> Option<String> {
    let mut cur = expr.get_inner_expression();
    while let Expression::CallExpression(call) = cur {
        let callee = call.callee.get_inner_expression();
        if aliases.is_sqlite_col_builder(callee, scoping) {
            return call
                .arguments
                .first()
                .and_then(|a| a.as_expression())
                .and_then(static_string_value);
        }
        if let Expression::StaticMemberExpression(m) = callee {
            cur = m.object.get_inner_expression();
        } else {
            break;
        }
    }
    None
}

pub(super) fn is_reserved_internal_ident(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("_premier_")
        || lower.starts_with("_cf_")
        || lower.starts_with("__cf_")
        || lower.starts_with("sqlite_")
}

pub(super) fn is_pragma_tvf(name: &str) -> bool {
    name.to_ascii_lowercase().starts_with("pragma_")
}

pub(super) fn object_name_last(name: &ObjectName) -> String {
    name.0
        .last()
        .map(|p| match p {
            ObjectNamePart::Identifier(id) => id.value.to_ascii_lowercase(),
            ObjectNamePart::Function(f) => f.name.value.to_ascii_lowercase(),
        })
        .unwrap_or_default()
}

pub(super) fn object_name_has_reserved(name: &ObjectName) -> Option<String> {
    for part in &name.0 {
        let val = match part {
            ObjectNamePart::Identifier(id) => id.value.as_str(),
            ObjectNamePart::Function(f) => f.name.value.as_str(),
        };
        if is_reserved_internal_ident(val) {
            return Some(val.to_string());
        }
    }
    None
}

fn apply_migration_ddl(
    ddl: &str,
    span: Span,
    catalog: &mut SchemaCatalog,
    mut diag_ctx: Option<(&str, &LineIndex, &mut Vec<PremierDiagnostic>)>,
) {
    let dialect = SQLiteDialect {};
    let stmts = match SqlParser::parse_sql(&dialect, ddl) {
        Ok(s) => s,
        Err(e) => {
            if let Some((src, li, diags)) = diag_ctx {
                push_diag(
                    diags,
                    src,
                    li,
                    DiagnosticSeverity::Error,
                    "PREMIER_E506",
                    span,
                    format!("Invalid SQLite migration DDL: {e}"),
                    Some("Use valid SQLite DDL statements in premier.migrations.define([...])"),
                );
            }
            return;
        }
    };

    for stmt in stmts {
        // Universal AST guard: EVERY migration statement (CreateTable CTAS, Trigger, Insert, Update, Delete, Drop, Alter, View, Index)
        // MUST NOT touch `_premier_*`, `__cf_*`, `sqlite_*`, `load_extension`, or `pragma_*`!
        if let Err((code, msg)) = check_sql_reserved_and_funcs(&stmt) {
            if let Some((src, li, diags)) = diag_ctx.as_mut() {
                push_diag(
                    diags,
                    src,
                    li,
                    DiagnosticSeverity::Error,
                    code,
                    span,
                    msg,
                    None,
                );
            }
            continue;
        }

        match stmt {
            SqlStatement::CreateTable(ct) => {
                let temp_schema = ct.name.0.len() >= 2
                    && matches!(ct.name.0.first(), Some(ObjectNamePart::Identifier(i)) if i.value.eq_ignore_ascii_case("temp"));
                if ct.temporary || temp_schema {
                    if let Some((src, li, diags)) = diag_ctx.as_mut() {
                        push_diag(
                            diags,
                            src,
                            li,
                            DiagnosticSeverity::Error,
                            "PREMIER_E506",
                            span,
                            "CREATE TEMP/TEMPORARY TABLE is forbidden in DO SQLite migrations"
                                .into(),
                            None,
                        );
                    }
                    continue;
                }
                let tbl = object_name_last(&ct.name);
                let mut cols: HashSet<String> = HashSet::new();
                for col in &ct.columns {
                    cols.insert(col.name.value.to_ascii_lowercase());
                }
                if cols.len() > MAX_COLUMNS_PER_TABLE
                    && let Some((src, li, diags)) = diag_ctx.as_mut()
                {
                    push_diag(
                        diags,
                        src,
                        li,
                        DiagnosticSeverity::Error,
                        "PREMIER_E515",
                        span,
                        format!(
                            "Table `{tbl}` defines {} columns, exceeding DO SQLite's {MAX_COLUMNS_PER_TABLE}-column limit",
                            cols.len()
                        ),
                        Some("Split wide tables or store secondary attributes in a JSON column"),
                    );
                }
                catalog
                    .search_tables
                    .insert(tbl.clone(), search::Table::from_ddl(&ct));
                catalog.tables.insert(tbl, cols);
            }
            SqlStatement::AlterTable(at) => {
                let tbl = object_name_last(&at.name);
                for op in at.operations {
                    match op {
                        AlterTableOperation::AddColumn { column_def, .. } => {
                            if let Some(table) = catalog.search_tables.get_mut(&tbl) {
                                table.add(&column_def);
                            }
                            let entry = catalog.tables.entry(tbl.clone()).or_default();
                            entry.insert(column_def.name.value.to_ascii_lowercase());
                            if entry.len() > MAX_COLUMNS_PER_TABLE
                                && let Some((src, li, diags)) = diag_ctx.as_mut()
                            {
                                push_diag(
                                    diags,
                                    src,
                                    li,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E515",
                                    span,
                                    format!(
                                        "ALTER TABLE `{tbl}` brings column count to {}, exceeding DO SQLite's {MAX_COLUMNS_PER_TABLE}-column limit",
                                        entry.len()
                                    ),
                                    None,
                                );
                            }
                        }
                        AlterTableOperation::DropColumn { column_names, .. } => {
                            if let Some(cols) = catalog.tables.get_mut(&tbl) {
                                for c in column_names {
                                    cols.remove(&c.value.to_ascii_lowercase());
                                    if let Some(table) = catalog.search_tables.get_mut(&tbl) {
                                        table.remove(&c.value);
                                    }
                                }
                            }
                        }
                        AlterTableOperation::RenameColumn {
                            old_column_name,
                            new_column_name,
                        } => {
                            if let Some(cols) = catalog.tables.get_mut(&tbl) {
                                cols.remove(&old_column_name.value.to_ascii_lowercase());
                                cols.insert(new_column_name.value.to_ascii_lowercase());
                                if let Some(table) = catalog.search_tables.get_mut(&tbl) {
                                    table.rename(&old_column_name.value, &new_column_name.value);
                                }
                            }
                        }
                        AlterTableOperation::RenameTable { table_name } => {
                            let new_name_obj = match &table_name {
                                sqlparser::ast::RenameTableNameKind::To(n)
                                | sqlparser::ast::RenameTableNameKind::As(n) => n,
                            };
                            if let Some(bad) = object_name_has_reserved(new_name_obj) {
                                if let Some((src, li, diags)) = diag_ctx.as_mut() {
                                    push_diag(
                                        diags,
                                        src,
                                        li,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E303",
                                        span,
                                        format!(
                                            "Migration DDL cannot RENAME TABLE to reserved internal name `{bad}`"
                                        ),
                                        None,
                                    );
                                }
                                continue;
                            }
                            let new_tbl = object_name_last(new_name_obj);
                            if let Some(table) = catalog.search_tables.remove(&tbl) {
                                catalog.search_tables.insert(new_tbl.clone(), table);
                            }
                            if let Some(cols) = catalog.tables.remove(&tbl) {
                                catalog.tables.insert(new_tbl, cols);
                            }
                        }
                        _ => {}
                    }
                }
            }
            SqlStatement::Drop {
                object_type, names, ..
            } => {
                for n in &names {
                    let name = object_name_last(n);
                    match object_type {
                        ObjectType::Table => {
                            catalog.tables.remove(&name);
                            catalog.search_tables.remove(&name);
                        }
                        ObjectType::View => {
                            catalog.views.remove(&name);
                        }
                        _ => {}
                    }
                }
            }
            SqlStatement::CreateView(cv) => {
                let cols: HashSet<String> = cv
                    .columns
                    .iter()
                    .map(|c| c.name.value.to_ascii_lowercase())
                    .collect();
                catalog.views.insert(object_name_last(&cv.name), cols);
            }
            SqlStatement::CreateIndex(_)
            | SqlStatement::CreateTrigger(_)
            | SqlStatement::Insert(_)
            | SqlStatement::Update(_)
            | SqlStatement::Delete(_) => {}
            other => {
                if let Some((src, li, diags)) = diag_ctx.as_mut() {
                    push_diag(
                        diags,
                        src,
                        li,
                        DiagnosticSeverity::Error,
                        "PREMIER_E506",
                        span,
                        format!(
                            "Forbidden SQL statement in DO SQLite migration: {}",
                            other.to_string().chars().take(60).collect::<String>()
                        ),
                        Some(
                            "Do not use PRAGMA, ATTACH, VACUUM, REINDEX, or manual transactions in migrations",
                        ),
                    );
                }
            }
        }
    }
}
