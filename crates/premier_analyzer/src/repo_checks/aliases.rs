// SPDX-License-Identifier: MIT OR Apache-2.0
//! Premier & Drizzle import alias resolution and genuine-specifier verification.

use super::*;

/// Resolved local aliases & symbol IDs for Premier & Drizzle imports (`import { premier as p, sql as s } ...`, `import * as P ...`).
#[derive(Debug, Default, Clone)]
pub(super) struct ImportedAliases {
    pub(super) premier_idents: HashSet<String>,
    pub(super) premier_syms: HashSet<SymbolId>,
    pub(super) premier_namespaces: HashSet<String>,
    pub(super) premier_ns_syms: HashSet<SymbolId>,
    pub(super) define_repo_idents: HashSet<String>,
    pub(super) define_repo_syms: HashSet<SymbolId>,
    pub(super) define_migrations_idents: HashSet<String>,
    pub(super) sql_idents: HashSet<String>,
    pub(super) sql_syms: HashSet<SymbolId>,
    pub(super) sqlite_table_idents: HashSet<String>,
    pub(super) sqlite_table_syms: HashSet<SymbolId>,
    pub(super) sqlite_col_idents: HashSet<String>,
    pub(super) sqlite_col_syms: HashSet<SymbolId>,
    pub(super) sqlite_core_ns_idents: HashSet<String>,
    pub(super) sqlite_core_ns_syms: HashSet<SymbolId>,
    pub(super) drizzle_eq_idents: HashSet<String>,
    pub(super) drizzle_eq_syms: HashSet<SymbolId>,
    pub(super) drizzle_and_idents: HashSet<String>,
    pub(super) drizzle_and_syms: HashSet<SymbolId>,
    pub(super) drizzle_any_op_syms: HashSet<SymbolId>,
    pub(super) drizzle_ns_idents: HashSet<String>,
    pub(super) drizzle_ns_syms: HashSet<SymbolId>,
    pub(super) durable_generate_syms: HashSet<SymbolId>,
}

pub(super) fn has_path_segment(norm: &str, seg: &str) -> bool {
    norm == seg
        || norm.starts_with(&format!("{seg}/"))
        || norm.contains(&format!("/{seg}/"))
        || norm.ends_with(&format!("/{seg}"))
}

/// True ONLY when `canon` is an exact canonical source file inside this compiler's own Premier workspace
/// (`packages/core/src/{index,repo,repo-bridge,schema}.ts`, `packages/runtime/src/index.ts`, or `packages/ai/src/index.ts`),
/// anchored via compile-time `env!("CARGO_MANIFEST_DIR")`.
/// Impossible for any user project to spoof by creating a fake `packages/core/package.json`!
pub(super) fn is_premier_core_package_file(canon: &Path) -> bool {
    let Some(ws_root) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
    else {
        return false;
    };
    const TRUSTED_FILES: &[&str] = &[
        "packages/core/src/index.ts",
        "packages/core/src/repo.ts",
        "packages/core/src/schema.ts",
        "packages/runtime/src/index.ts",
        "packages/ai/src/index.ts",
    ];
    TRUSTED_FILES.iter().any(|rel| {
        std::fs::canonicalize(ws_root.join(rel))
            .map(|c| c == canon)
            .unwrap_or(false)
    })
}

pub(super) fn is_genuine_premier_specifier(src: &str, from_file: Option<&Path>) -> bool {
    if src.starts_with('#')
        || src.contains('?')
        || src.contains('#')
        || src.contains('%')
        || src.to_ascii_lowercase().starts_with("file:")
    {
        return false;
    }
    let lower = src.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "premier"
            | "@premierdev/core"
            | "@premierdev/core/repo"
            | "@premierdev/runtime"
            | "@premierdev/ai"
    ) {
        return true;
    }
    // Relative path is ONLY genuine if it resolves on disk to the exact canonical Premier workspace package file!
    if let Some(f) = from_file
        && let Some(target) = resolve_relative_ts_import(f, src)
        && let Ok(canon) = std::fs::canonicalize(&target)
    {
        return is_premier_core_package_file(&canon);
    }
    false
}

impl ImportedAliases {
    pub(super) fn from_program_with_file(program: &Program<'_>, file: Option<&Path>) -> Self {
        let mut out = Self::default();
        out.premier_idents.insert("premier".to_string());
        out.define_repo_idents
            .insert("defineRepository".to_string());
        out.define_migrations_idents
            .insert("defineAppMigrations".to_string());
        out.sql_idents.insert("sql".to_string());
        out.sqlite_table_idents.insert("sqliteTable".to_string());
        for col_fn in ["text", "integer", "real", "blob", "numeric"] {
            out.sqlite_col_idents.insert(col_fn.to_string());
        }
        out.drizzle_eq_idents.insert("eq".to_string());
        out.drizzle_and_idents.insert("and".to_string());

        for stmt in &program.body {
            let Statement::ImportDeclaration(imp) = stmt else {
                continue;
            };
            let src = imp.source.value.as_str().unwrap_or("");
            let is_premier = is_genuine_premier_specifier(src, file);
            let is_drizzle = src == "drizzle-orm" || src.starts_with("drizzle-orm/");
            let is_sqlite_core =
                src == "drizzle-orm/sqlite-core" || src.starts_with("drizzle-orm/sqlite-core/");
            let Some(specs) = &imp.specifiers else {
                continue;
            };
            for spec in specs {
                match spec {
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(s) => {
                        let imported = match &s.imported {
                            oxc_ast::ast::ModuleExportName::IdentifierName(id) => id.name.as_str(),
                            oxc_ast::ast::ModuleExportName::IdentifierReference(id) => {
                                id.name.as_str()
                            }
                            oxc_ast::ast::ModuleExportName::StringLiteral(st) => {
                                st.value.as_str().unwrap_or("")
                            }
                        };
                        let local = s.local.name.to_string();
                        let sym = s.local.symbol_id.get();
                        if is_premier {
                            match imported {
                                "premier" => {
                                    out.premier_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.premier_syms.insert(id);
                                    }
                                }
                                "defineRepository" => {
                                    out.define_repo_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.define_repo_syms.insert(id);
                                    }
                                }
                                "defineAppMigrations" => {
                                    out.define_migrations_idents.insert(local.clone());
                                }
                                "sql" => {
                                    out.sql_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.sql_syms.insert(id);
                                    }
                                }
                                "durableGenerate" => {
                                    if let Some(id) = sym {
                                        out.durable_generate_syms.insert(id);
                                    }
                                }
                                _ => {}
                            }
                        } else if is_drizzle {
                            // P1-2 (B5): ONLY allow pure predicate/ordering/aggregation Drizzle ops — NEVER `aliasedTableColumn` / `getTableColumns`!
                            if matches!(
                                imported,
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
                            ) && let Some(id) = sym
                            {
                                out.drizzle_any_op_syms.insert(id);
                            }
                            match imported {
                                "eq" => {
                                    out.drizzle_eq_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.drizzle_eq_syms.insert(id);
                                    }
                                }
                                "and" => {
                                    out.drizzle_and_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.drizzle_and_syms.insert(id);
                                    }
                                }
                                "sqliteTable" if is_sqlite_core => {
                                    out.sqlite_table_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.sqlite_table_syms.insert(id);
                                    }
                                }
                                "text" | "integer" | "real" | "blob" | "numeric"
                                    if is_sqlite_core =>
                                {
                                    out.sqlite_col_idents.insert(local.clone());
                                    if let Some(id) = sym {
                                        out.sqlite_col_syms.insert(id);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    oxc_ast::ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(ns) => {
                        if is_premier {
                            out.premier_namespaces.insert(ns.local.name.to_string());
                            if let Some(id) = ns.local.symbol_id.get() {
                                out.premier_ns_syms.insert(id);
                            }
                        } else if is_sqlite_core {
                            out.sqlite_core_ns_idents.insert(ns.local.name.to_string());
                            if let Some(id) = ns.local.symbol_id.get() {
                                out.sqlite_core_ns_syms.insert(id);
                            }
                        } else if is_drizzle {
                            out.drizzle_ns_idents.insert(ns.local.name.to_string());
                            if let Some(id) = ns.local.symbol_id.get() {
                                out.drizzle_ns_syms.insert(id);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        out
    }

    pub(super) fn is_drizzle_op(
        &self,
        callee: &Expression<'_>,
        op: &str,
        scoping: Option<&Scoping>,
        cb_syms: Option<&HashSet<SymbolId>>,
    ) -> bool {
        let (idents, syms) = if op == "eq" {
            (&self.drizzle_eq_idents, &self.drizzle_eq_syms)
        } else {
            (&self.drizzle_and_idents, &self.drizzle_and_syms)
        };
        match callee.get_inner_expression() {
            Expression::Identifier(id) => {
                if let (Some(sc), Some(cb)) = (scoping, cb_syms)
                    && let Some(sym) = sc.get_reference(id.reference_id()).symbol_id()
                    && cb.contains(&sym)
                {
                    return true;
                }
                Self::matches_strict_import_sym(idents, syms, id, scoping)
            }
            Expression::StaticMemberExpression(m) => {
                m.property.name == op
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(ns)
                            if Self::matches_strict_import_sym(
                                &self.drizzle_ns_idents,
                                &self.drizzle_ns_syms,
                                ns,
                                scoping,
                            )
                    )
            }
            _ => false,
        }
    }

    /// Round-18 P1-B: Require a GENUINE imported SymbolId — NEVER treat an unresolved global (`sql`, `eq`, `and`, `sqliteTable`, `premier.repo`, etc.) as Premier/Drizzle!
    pub(super) fn matches_strict_import_sym(
        idents: &HashSet<String>,
        syms: &HashSet<SymbolId>,
        id: &oxc_ast::ast::IdentifierReference<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        if !idents.contains(id.name.as_str()) {
            return false;
        }
        let Some(sc) = scoping else {
            return false;
        };
        id.reference_id
            .get()
            .and_then(|r| sc.get_reference(r).symbol_id())
            .is_some_and(|sym| syms.contains(&sym))
    }

    pub(super) fn matches_ident_or_sym(
        idents: &HashSet<String>,
        syms: &HashSet<SymbolId>,
        id: &oxc_ast::ast::IdentifierReference<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        if !idents.contains(id.name.as_str()) {
            return false;
        }
        if let Some(sc) = scoping {
            let resolved = id
                .reference_id
                .get()
                .and_then(|r| sc.get_reference(r).symbol_id());
            // If resolved to a local declaration, it MUST be the imported symbol — NOT a shadowing `const sql = ...`!
            if let Some(sym) = resolved {
                return syms.contains(&sym);
            }
        }
        true
    }

    pub(super) fn is_premier_obj_strict(
        &self,
        expr: &Expression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => Self::matches_strict_import_sym(
                &self.premier_idents,
                &self.premier_syms,
                id,
                scoping,
            ),
            Expression::StaticMemberExpression(m) => {
                m.property.name == "premier"
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(id)
                            if Self::matches_strict_import_sym(
                                &self.premier_namespaces,
                                &self.premier_ns_syms,
                                id,
                                scoping,
                            )
                    )
            }
            _ => false,
        }
    }

    pub(super) fn is_premier_obj(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                Self::matches_ident_or_sym(&self.premier_idents, &self.premier_syms, id, scoping)
            }
            Expression::StaticMemberExpression(m) => {
                m.property.name == "premier"
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(id) if Self::matches_ident_or_sym(&self.premier_namespaces, &self.premier_ns_syms, id, scoping)
                    )
            }
            _ => false,
        }
    }

    pub(super) fn is_repo_ref_expr(
        &self,
        expr: &Expression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => Self::matches_strict_import_sym(
                &self.define_repo_idents,
                &self.define_repo_syms,
                id,
                scoping,
            ),
            Expression::StaticMemberExpression(m) => {
                if m.property.name == "repo" && self.is_premier_obj_strict(&m.object, scoping) {
                    return true;
                }
                if m.property.name == "defineRepository"
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(id) if Self::matches_strict_import_sym(&self.premier_namespaces, &self.premier_ns_syms, id, scoping)
                    )
                {
                    return true;
                }
                false
            }
            _ => false,
        }
    }

    pub(super) fn is_repo_call(
        &self,
        call: &CallExpression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        self.is_repo_ref_expr(&call.callee, scoping)
    }

    pub(super) fn is_migrations_define_call(&self, call: &CallExpression<'_>) -> bool {
        match call.callee.get_inner_expression() {
            Expression::Identifier(id) => self.define_migrations_idents.contains(id.name.as_str()),
            Expression::StaticMemberExpression(m) => {
                if m.property.name == "define" {
                    match m.object.get_inner_expression() {
                        Expression::StaticMemberExpression(inner) => {
                            inner.property.name == "migrations"
                                && self.is_premier_obj(&inner.object, None)
                        }
                        Expression::Identifier(id) => id.name == "migrations",
                        _ => false,
                    }
                } else if m.property.name == "defineAppMigrations" {
                    matches!(m.object.get_inner_expression(), Expression::Identifier(id) if self.premier_namespaces.contains(id.name.as_str()))
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    pub(super) fn is_sql_tag(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                Self::matches_strict_import_sym(&self.sql_idents, &self.sql_syms, id, scoping)
            }
            Expression::StaticMemberExpression(m) => {
                m.property.name == "sql"
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(id) if Self::matches_strict_import_sym(&self.premier_namespaces, &self.premier_ns_syms, id, scoping)
                    )
            }
            _ => false,
        }
    }

    pub(super) fn is_sql_embed_call(
        &self,
        expr: &Expression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        let Expression::CallExpression(call) = expr.get_inner_expression() else {
            return false;
        };
        let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression() else {
            return false;
        };
        m.property.name == "embed" && self.is_sql_tag(&m.object, scoping)
    }

    pub(super) fn is_sqlite_table_call(
        &self,
        call: &CallExpression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        match call.callee.get_inner_expression() {
            Expression::Identifier(id) => Self::matches_strict_import_sym(
                &self.sqlite_table_idents,
                &self.sqlite_table_syms,
                id,
                scoping,
            ),
            Expression::StaticMemberExpression(m) => {
                m.property.name == "sqliteTable"
                    && matches!(
                        m.object.get_inner_expression(),
                        Expression::Identifier(ns)
                            if Self::matches_strict_import_sym(
                                &self.sqlite_core_ns_idents,
                                &self.sqlite_core_ns_syms,
                                ns,
                                scoping,
                            )
                    )
            }
            _ => false,
        }
    }

    pub(super) fn is_sqlite_col_builder(
        &self,
        expr: &Expression<'_>,
        scoping: Option<&Scoping>,
    ) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => Self::matches_strict_import_sym(
                &self.sqlite_col_idents,
                &self.sqlite_col_syms,
                id,
                scoping,
            ),
            Expression::StaticMemberExpression(m) => {
                matches!(
                    m.property.name.as_str(),
                    "text" | "integer" | "real" | "blob" | "numeric"
                ) && matches!(
                    m.object.get_inner_expression(),
                    Expression::Identifier(ns)
                        if Self::matches_strict_import_sym(
                            &self.sqlite_core_ns_idents,
                            &self.sqlite_core_ns_syms,
                            ns,
                            scoping,
                        )
                )
            }
            _ => false,
        }
    }
}
