// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0017 Fail-Closed Static Repository, Declarative SQLite Migrations, sqlparser AST,
// Recursive Tenant-Isolation Proof, and Drizzle Drift Checks
// (`PREMIER_E504`..`PREMIER_E515`, `PREMIER_W301`, `PREMIER_E303`).

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    BindingPattern, CallExpression, Expression, Function, ObjectPropertyKind, Program, PropertyKey,
    Statement, VariableDeclaration, VariableDeclarationKind,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{Scoping, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use premier_oxc::{DiagnosticSeverity, LineIndex, PremierDiagnostic};
use sqlparser::ast::{
    AlterTableOperation, AssignmentTarget, BinaryOperator, Expr as SqlExpr, FunctionArguments,
    GroupByExpr, JoinConstraint, JoinOperator, ObjectName, ObjectNamePart, ObjectType,
    Query as SqlQuery, Select, SelectItem, SetExpr, Statement as SqlStatement, TableFactor,
    TableObject, UpdateTableFromKind, Value, Values, Visit as SqlAstVisit, Visitor as SqlVisitor,
};
use sqlparser::dialect::SQLiteDialect;
use sqlparser::parser::Parser as SqlParser;

mod search;

const MAX_BOUND_PARAMS: usize = 100;
const MAX_SQL_BYTES: usize = 102_400;
const MAX_COLUMNS_PER_TABLE: usize = 100;

/// Migrated SQLite schema reconstructed statically from `premier.migrations.define(...)`.
#[derive(Debug, Default, Clone)]
pub struct SchemaCatalog {
    pub tables: HashMap<String, HashSet<String>>,
    pub views: HashMap<String, HashSet<String>>,
    search_tables: HashMap<String, search::Table>,
}

/// Drizzle `sqliteTable("phys_table", { jsKey: text("phys_col") })` registry.
#[derive(Debug, Default, Clone)]
struct DrizzleTableInfo {
    physical_table: String,
    columns: Vec<(String, String, Span)>,
    span: Span,
    /// Canonical defining module + declaration name for cross-module taint propagation.
    origin: Option<(PathBuf, String)>,
    /// Original exported name from the defining module (NEVER an import alias like `invoices as orders`).
    original_export_name: Option<String>,
    /// True iff this table binding was imported from a verified schema module or exported at module top level.
    exported_or_imported: bool,
}

/// Resolved local aliases & symbol IDs for Premier & Drizzle imports (`import { premier as p, sql as s } ...`, `import * as P ...`).
#[derive(Debug, Default, Clone)]
struct ImportedAliases {
    premier_idents: HashSet<String>,
    premier_syms: HashSet<SymbolId>,
    premier_namespaces: HashSet<String>,
    premier_ns_syms: HashSet<SymbolId>,
    define_repo_idents: HashSet<String>,
    define_repo_syms: HashSet<SymbolId>,
    define_migrations_idents: HashSet<String>,
    sql_idents: HashSet<String>,
    sql_syms: HashSet<SymbolId>,
    sqlite_table_idents: HashSet<String>,
    sqlite_table_syms: HashSet<SymbolId>,
    sqlite_col_idents: HashSet<String>,
    sqlite_col_syms: HashSet<SymbolId>,
    sqlite_core_ns_idents: HashSet<String>,
    sqlite_core_ns_syms: HashSet<SymbolId>,
    drizzle_eq_idents: HashSet<String>,
    drizzle_eq_syms: HashSet<SymbolId>,
    drizzle_and_idents: HashSet<String>,
    drizzle_and_syms: HashSet<SymbolId>,
    drizzle_any_op_syms: HashSet<SymbolId>,
    drizzle_ns_idents: HashSet<String>,
    drizzle_ns_syms: HashSet<SymbolId>,
    durable_generate_syms: HashSet<SymbolId>,
}

fn has_path_segment(norm: &str, seg: &str) -> bool {
    norm == seg
        || norm.starts_with(&format!("{seg}/"))
        || norm.contains(&format!("/{seg}/"))
        || norm.ends_with(&format!("/{seg}"))
}

/// True ONLY when `canon` is an exact canonical source file inside this compiler's own Premier workspace
/// (`packages/core/src/{index,repo,repo-bridge,schema}.ts`, `packages/runtime/src/index.ts`, or `packages/ai/src/index.ts`),
/// anchored via compile-time `env!("CARGO_MANIFEST_DIR")`.
/// Impossible for any user project to spoof by creating a fake `packages/core/package.json`!
fn is_premier_core_package_file(canon: &Path) -> bool {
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

fn is_genuine_premier_specifier(src: &str, from_file: Option<&Path>) -> bool {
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
    fn from_program_with_file(program: &Program<'_>, file: Option<&Path>) -> Self {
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

    fn is_drizzle_op(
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
    fn matches_strict_import_sym(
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

    fn matches_ident_or_sym(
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

    fn is_premier_obj_strict(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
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

    fn is_premier_obj(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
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

    fn is_repo_ref_expr(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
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

    fn is_repo_call(&self, call: &CallExpression<'_>, scoping: Option<&Scoping>) -> bool {
        self.is_repo_ref_expr(&call.callee, scoping)
    }

    fn is_migrations_define_call(&self, call: &CallExpression<'_>) -> bool {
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

    fn is_sql_tag(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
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

    fn is_sql_embed_call(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
        let Expression::CallExpression(call) = expr.get_inner_expression() else {
            return false;
        };
        let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression() else {
            return false;
        };
        m.property.name == "embed" && self.is_sql_tag(&m.object, scoping)
    }

    fn is_sqlite_table_call(&self, call: &CallExpression<'_>, scoping: Option<&Scoping>) -> bool {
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

    fn is_sqlite_col_builder(&self, expr: &Expression<'_>, scoping: Option<&Scoping>) -> bool {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RepoMode {
    Read,
    Write,
}

/// Run all ADR-0017 static repository, migration DDL, SQL AST, and Drizzle drift checks.
pub fn run_repo_checks(
    file: &Path,
    source: &str,
    line_index: &LineIndex,
    scoping: &Scoping,
    program: &Program<'_>,
    diagnostics: &mut Vec<PremierDiagnostic>,
) {
    let aliases = ImportedAliases::from_program_with_file(program, Some(file));
    let mut catalog = SchemaCatalog::default();
    let mut drizzle_tables: HashMap<String, DrizzleTableInfo> = HashMap::new();
    let mut file_exports: HashMap<PathBuf, HashMap<String, DrizzleTableInfo>> = HashMap::new();
    let mut visited_files: HashSet<PathBuf> = HashSet::new();
    if let Ok(canon) = std::fs::canonicalize(file) {
        visited_files.insert(canon);
    }

    // 1. Collect migrations & Drizzle tables from statically imported local files first.
    collect_imported_schemas(
        file,
        program,
        &mut catalog,
        &mut drizzle_tables,
        &mut file_exports,
        &mut visited_files,
    );

    // 2. Collect migrations & Drizzle tables from the current file, validating DDL & version rules.
    let root_canon = std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let local_drizzle = collect_file_schemas(
        program,
        &aliases,
        Some(scoping),
        Some(&root_canon),
        Some((source, line_index, diagnostics)),
        &mut catalog,
        &mut drizzle_tables,
    );

    // 2b. Fix B & C: Propagate table taint across the ENTIRE import graph (catches `import * as S from "./schema"`,
    //     self-namespace imports inside `schema.ts`, and side-effect modules `import "./evil.ts"` that mutate an imported table!).
    let tainted_origins = collect_cross_module_tainted_origins(
        &root_canon,
        program,
        scoping,
        &aliases,
        &local_drizzle,
        &file_exports,
        &visited_files,
    );
    for exports in file_exports.values_mut() {
        exports.retain(|_, info| {
            info.origin
                .as_ref()
                .is_none_or(|o| !tainted_origins.contains(o))
        });
    }

    // Build strict per-file SymbolId -> DrizzleTableInfo map (P0-C + Fix A/B/C)!
    let mut drizzle_table_syms = build_drizzle_table_syms(
        file,
        program,
        scoping,
        &aliases,
        &local_drizzle,
        &file_exports,
    );
    drizzle_table_syms.retain(|_, info| {
        info.origin
            .as_ref()
            .is_none_or(|o| !tainted_origins.contains(o))
    });

    // 2c. P1-B: Count ALL exported identifiers across the entire import graph + root file so a local
    //     `export const orders = sqliteTable(...)` can NEVER override a conflicting/spoofed `export const orders` in `schema.ts`!
    let exported_name_counts =
        collect_graph_exported_name_counts(&root_canon, program, &visited_files);
    // 2d. P1-A: Collect exported repository names across visited files (including transitive barrels) so imported repo vars get the same positive allowlist!
    let file_repo_exports = collect_graph_repo_exports(&visited_files);
    let allowed_repo_def_call_spans =
        collect_allowed_repo_def_call_spans(program, scoping, &aliases);
    let repo_var_syms = collect_repo_var_syms(file, program, scoping, &aliases, &file_repo_exports);
    let durable_ctx_syms = collect_durable_ctx_syms(program);
    search::check(program, scoping, &catalog, source, line_index, diagnostics);
    let has_any_repo_context =
        !catalog.tables.is_empty() || !repo_var_syms.is_empty() || !file_repo_exports.is_empty();
    check_forbidden_repo_imports(
        file,
        source,
        line_index,
        program,
        scoping,
        &durable_ctx_syms,
        &file_repo_exports,
        has_any_repo_context,
        diagnostics,
    );

    // 3. Cross-check local Drizzle `sqliteTable(...)` declarations against migrated SchemaCatalog (PREMIER_E514).
    if !catalog.tables.is_empty() {
        for (_var_name, _sym, _exported, tbl) in &local_drizzle {
            let phys = tbl.physical_table.to_ascii_lowercase();
            match catalog.tables.get(&phys) {
                None => push_diag(
                    diagnostics,
                    source,
                    line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E514",
                    tbl.span,
                    format!(
                        "Drizzle sqliteTable(\"{}\") has no matching CREATE TABLE in premier.migrations.define(...)",
                        tbl.physical_table
                    ),
                    Some(
                        "Add a migration creating this table or fix the physical table name to match your migrations",
                    ),
                ),
                Some(cols) => {
                    for (_js_key, phys_col, col_span) in &tbl.columns {
                        let norm = phys_col.to_ascii_lowercase();
                        if !cols.contains(&norm) {
                            push_diag(
                                diagnostics,
                                source,
                                line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E514",
                                *col_span,
                                format!(
                                    "Drizzle column \"{}.{}\" does not exist in migrated SQLite schema",
                                    tbl.physical_table, phys_col
                                ),
                                Some(
                                    "Add an ALTER TABLE ADD COLUMN migration or fix the column name in sqliteTable(...)",
                                ),
                            );
                        }
                    }
                }
            }
        }
    }

    // 4. Inspect every `premier.repo(...)` / `defineRepository(...)` definition in this file (fail-closed!).
    let mut visitor = RepoFileVisitor {
        source,
        line_index,
        scoping,
        aliases: &aliases,
        catalog: &catalog,
        drizzle_tables: &drizzle_tables,
        drizzle_table_syms: &drizzle_table_syms,
        exported_name_counts: &exported_name_counts,
        diagnostics,
        direct_repo_callee_spans: HashSet::new(),
        allowed_premier_ident_spans: HashSet::new(),
        allowed_premier_member_spans: HashSet::new(),
        repo_var_syms,
        durable_ctx_syms,
        durable_fn_syms: collect_durable_fn_syms(program, scoping, &aliases),
        allowed_durable_ctx_spans: HashSet::new(),
        allowed_repo_var_spans: HashSet::new(),
        allowed_repo_def_call_spans,
    };
    visitor.visit_program(program);

    // 5. P1-E: Also statically verify any local relative TS files imported by this file (e.g. `./repos.ts`)
    //    so compiling a cell file never misses broken/unscoped repositories imported from sibling modules!
    let mut checked_imports: HashSet<PathBuf> = HashSet::new();
    if let Ok(canon) = std::fs::canonicalize(file) {
        checked_imports.insert(canon);
    }
    check_imported_repos(
        file,
        source,
        line_index,
        program,
        &catalog,
        &drizzle_tables,
        &file_exports,
        &tainted_origins,
        &exported_name_counts,
        &file_repo_exports,
        &mut checked_imports,
        diagnostics,
    );
}

fn collect_module_specifiers(program: &Program<'_>) -> Vec<(String, Span)> {
    let mut specs: Vec<(String, Span)> = Vec::new();
    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(imp) => {
                if let Some(s) = imp.source.value.as_str() {
                    specs.push((s.to_string(), imp.span));
                }
            }
            Statement::ExportAllDeclaration(exp) => {
                if let Some(s) = exp.source.value.as_str() {
                    specs.push((s.to_string(), exp.span));
                }
            }
            Statement::ExportFromDeclaration(exp) => {
                if let Some(s) = exp.source.value.as_str() {
                    specs.push((s.to_string(), exp.span));
                }
            }
            _ => {}
        }
    }
    // Also follow static dynamic imports (`await import("./repos.ts")`) anywhere in the module!
    struct DynImportCollector<'a> {
        out: &'a mut Vec<(String, Span)>,
    }
    impl<'a, 'b> Visit<'b> for DynImportCollector<'a> {
        fn visit_import_expression(&mut self, it: &oxc_ast::ast::ImportExpression<'b>) {
            if let Some(s) = static_string_value(&it.source) {
                self.out.push((s, it.span));
            }
            walk::walk_import_expression(self, it);
        }
    }
    let mut dc = DynImportCollector { out: &mut specs };
    dc.visit_program(program);
    specs
}

#[allow(clippy::too_many_arguments)]
fn check_imported_repos(
    file: &Path,
    parent_source: &str,
    parent_line_index: &LineIndex,
    program: &Program<'_>,
    catalog: &SchemaCatalog,
    drizzle_tables: &HashMap<String, DrizzleTableInfo>,
    file_exports: &HashMap<PathBuf, HashMap<String, DrizzleTableInfo>>,
    tainted_origins: &HashSet<(PathBuf, String)>,
    exported_name_counts: &HashMap<String, usize>,
    file_repo_exports: &HashMap<PathBuf, HashSet<String>>,
    visited: &mut HashSet<PathBuf>,
    diagnostics: &mut Vec<PremierDiagnostic>,
) {
    const MAX_IMPORT_GRAPH_FILES: usize = 256;
    if visited.len() > MAX_IMPORT_GRAPH_FILES {
        push_diag(
            diagnostics,
            parent_source,
            parent_line_index,
            DiagnosticSeverity::Error,
            "PREMIER_E507",
            Span::new(0, 0),
            format!(
                "Import graph exceeded {MAX_IMPORT_GRAPH_FILES} modules; refusing to fail open on unverified imported repositories"
            ),
            None,
        );
        return;
    }
    for (spec, import_span) in collect_module_specifiers(program) {
        let Some(target) = resolve_relative_ts_import(file, &spec) else {
            // Round-17 P0-2: Fail closed when a relative specifier (`.`, `..`, `./*`, `../*`) cannot be resolved on disk
            // (prevents unverified `./evil.repo`, `./evil.js`, `./evil/index.js` from slipping past `check_imported_repos`)!
            if is_relative_specifier(&spec)
                && (!catalog.tables.is_empty() || !file_repo_exports.is_empty())
            {
                push_diag(
                    diagnostics,
                    parent_source,
                    parent_line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    import_span,
                    format!(
                        "Relative import `{spec}` could not be resolved on disk and cannot be statically verified for repository/tenant safety"
                    ),
                    None,
                );
            }
            continue;
        };
        let Ok(canon) = std::fs::canonicalize(&target) else {
            push_diag(
                diagnostics,
                parent_source,
                parent_line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                import_span,
                format!(
                    "Imported module `{spec}` could not be canonicalized and cannot be statically verified"
                ),
                None,
            );
            continue;
        };
        // Round-18 P1-B: Refuse CommonJS/script-mode `.cjs`/`.cts` modules in Premier ESM module graphs
        // (sloppy-mode CJS can poison globals via implicit global assignments, `this.*`, or script-level `var`)!
        if canon
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cjs") || e.eq_ignore_ascii_case("cts"))
        {
            push_diag(
                diagnostics,
                parent_source,
                parent_line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                import_span,
                format!(
                    "CommonJS/script-mode import `{spec}` (.cjs/.cts) is forbidden in Premier ESM module graphs"
                ),
                None,
            );
            continue;
        }
        // Only skip recursing into verified `@premierdev/core` / `@premierdev/runtime` package entrypoints!
        if is_premier_core_package_file(&canon) {
            continue;
        }
        if !visited.insert(canon.clone()) {
            continue;
        }
        if visited.len() > MAX_IMPORT_GRAPH_FILES {
            push_diag(
                diagnostics,
                parent_source,
                parent_line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                import_span,
                format!(
                    "Import graph exceeded {MAX_IMPORT_GRAPH_FILES} modules at `{spec}`; refusing to fail open on unverified imported modules"
                ),
                None,
            );
            return;
        }
        let Ok(src) = std::fs::read_to_string(&canon) else {
            // Round-18 P0-A: Fail closed on unreadable or non-UTF-8 imported files (e.g. `0xFF` byte in a comment)!
            push_diag(
                diagnostics,
                parent_source,
                parent_line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                import_span,
                format!(
                    "Imported module `{spec}` is not valid UTF-8 or could not be read and cannot be statically verified"
                ),
                None,
            );
            continue;
        };
        let allocator = Allocator::default();
        let st = SourceType::from_path(&canon).unwrap_or_else(|_| SourceType::ts());
        let parsed = Parser::new(&allocator, &src, st).parse();
        if !parsed.diagnostics.is_empty() {
            push_diag(
                diagnostics,
                parent_source,
                parent_line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                import_span,
                format!(
                    "Imported module `{spec}` failed to parse and cannot be statically verified"
                ),
                None,
            );
            continue;
        }
        let sem = oxc_semantic::SemanticBuilder::new().build(&parsed.program);
        let imp_li = LineIndex::new(&src);
        let imp_aliases = ImportedAliases::from_program_with_file(&parsed.program, Some(&canon));
        let mut dummy_cat = SchemaCatalog::default();
        let mut dummy_tbls = HashMap::new();
        let imp_local_drizzle = collect_file_schemas(
            &parsed.program,
            &imp_aliases,
            Some(sem.semantic.scoping()),
            Some(&canon),
            None,
            &mut dummy_cat,
            &mut dummy_tbls,
        );
        let mut imp_table_syms = build_drizzle_table_syms(
            &canon,
            &parsed.program,
            sem.semantic.scoping(),
            &imp_aliases,
            &imp_local_drizzle,
            file_exports,
        );
        imp_table_syms.retain(|_, info| {
            info.origin
                .as_ref()
                .is_none_or(|o| !tainted_origins.contains(o))
        });
        let mut imp_diags: Vec<PremierDiagnostic> = Vec::new();
        let imp_repo_var_syms = collect_repo_var_syms(
            &canon,
            &parsed.program,
            sem.semantic.scoping(),
            &imp_aliases,
            file_repo_exports,
        );
        let imp_durable_ctx_syms = collect_durable_ctx_syms(&parsed.program);
        let imp_has_repo_ctx = !catalog.tables.is_empty()
            || !imp_repo_var_syms.is_empty()
            || !file_repo_exports.is_empty();
        check_forbidden_repo_imports(
            &canon,
            &src,
            &imp_li,
            &parsed.program,
            sem.semantic.scoping(),
            &imp_durable_ctx_syms,
            file_repo_exports,
            imp_has_repo_ctx,
            &mut imp_diags,
        );
        let imp_allowed_repo_def_call_spans = collect_allowed_repo_def_call_spans(
            &parsed.program,
            sem.semantic.scoping(),
            &imp_aliases,
        );
        let mut v = RepoFileVisitor {
            source: &src,
            line_index: &imp_li,
            scoping: sem.semantic.scoping(),
            aliases: &imp_aliases,
            catalog,
            drizzle_tables,
            drizzle_table_syms: &imp_table_syms,
            exported_name_counts,
            diagnostics: &mut imp_diags,
            direct_repo_callee_spans: HashSet::new(),
            allowed_premier_ident_spans: HashSet::new(),
            allowed_premier_member_spans: HashSet::new(),
            repo_var_syms: imp_repo_var_syms,
            durable_ctx_syms: imp_durable_ctx_syms,
            durable_fn_syms: collect_durable_fn_syms(
                &parsed.program,
                sem.semantic.scoping(),
                &imp_aliases,
            ),
            allowed_durable_ctx_spans: HashSet::new(),
            allowed_repo_var_spans: HashSet::new(),
            allowed_repo_def_call_spans: imp_allowed_repo_def_call_spans,
        };
        v.visit_program(&parsed.program);
        for d in imp_diags {
            let start = parent_line_index.line_col(parent_source, import_span.start);
            let end = parent_line_index.line_col(parent_source, import_span.end);
            diagnostics.push(PremierDiagnostic {
                code: d.code,
                severity: d.severity,
                message: format!(
                    "In imported repository module `{spec}` (line {}): {}",
                    d.start.line, d.message
                ),
                start,
                end,
                suggested_fix: d.suggested_fix,
            });
        }
        check_imported_repos(
            &canon,
            parent_source,
            parent_line_index,
            &parsed.program,
            catalog,
            drizzle_tables,
            file_exports,
            tainted_origins,
            exported_name_counts,
            file_repo_exports,
            visited,
            diagnostics,
        );
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "shared diagnostic sink takes the source location and all diagnostic fields"
)]
fn push_diag(
    diagnostics: &mut Vec<PremierDiagnostic>,
    source: &str,
    line_index: &LineIndex,
    severity: DiagnosticSeverity,
    code: &'static str,
    span: Span,
    message: String,
    suggestion: Option<&str>,
) {
    let start = line_index.line_col(source, span.start);
    let end = line_index.line_col(source, span.end.max(span.start));
    diagnostics.push(PremierDiagnostic {
        code: code.to_string(),
        severity,
        message,
        start,
        end,
        suggested_fix: suggestion.map(|s| s.to_string()),
    });
}

fn is_relative_specifier(specifier: &str) -> bool {
    specifier == "."
        || specifier == ".."
        || specifier.starts_with("./")
        || specifier.starts_with("../")
}

fn resolve_relative_ts_import(from_file: &Path, specifier: &str) -> Option<PathBuf> {
    if !is_relative_specifier(specifier) {
        return None;
    }
    let dir = from_file.parent()?;
    let base = dir.join(specifier);
    if base.is_file() {
        return Some(base);
    }
    // Round-17 P0-2: ALWAYS append extensions (NEVER `Path::with_extension`, which corrupts `./evil.repo` into `./evil.ts`!)
    // and probe `.ts/.mts/.cts/.tsx/.js/.mjs/.cjs/.jsx` plus directory `index.*` (including `"."` and `".."`).
    let base_os = base.as_os_str().to_string_lossy();
    for ext in [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"] {
        let candidate = PathBuf::from(format!("{base_os}{ext}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for idx in [
        "index.ts",
        "index.mts",
        "index.cts",
        "index.tsx",
        "index.js",
        "index.mjs",
        "index.cjs",
        "index.jsx",
    ] {
        let candidate = base.join(idx);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for (js_ext, ts_exts) in [
        (".mjs", &["mts", "ts"][..]),
        (".cjs", &["cts", "ts"][..]),
        (".js", &["ts", "mts", "tsx"][..]),
        (".jsx", &["tsx", "ts"][..]),
    ] {
        if let Some(stripped) = specifier.strip_suffix(js_ext) {
            let stripped_base = dir.join(stripped);
            let stripped_os = stripped_base.as_os_str().to_string_lossy();
            for ts_ext in ts_exts {
                let candidate = PathBuf::from(format!("{stripped_os}.{ts_ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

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
fn find_mutated_or_escaped_table_syms(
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

fn collect_cross_module_tainted_origins(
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

fn build_drizzle_table_syms(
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

fn collect_imported_schemas(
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

fn collect_file_schemas(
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

fn is_reserved_internal_ident(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("_premier_")
        || lower.starts_with("_cf_")
        || lower.starts_with("__cf_")
        || lower.starts_with("sqlite_")
}

fn is_pragma_tvf(name: &str) -> bool {
    name.to_ascii_lowercase().starts_with("pragma_")
}

fn object_name_last(name: &ObjectName) -> String {
    name.0
        .last()
        .map(|p| match p {
            ObjectNamePart::Identifier(id) => id.value.to_ascii_lowercase(),
            ObjectNamePart::Function(f) => f.name.value.to_ascii_lowercase(),
        })
        .unwrap_or_default()
}

fn object_name_has_reserved(name: &ObjectName) -> Option<String> {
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

/// P1-B: Count ALL exported top-level names across the root file AND every visited module in the import graph.
/// If a schema module exports `orders` (even spoofed!) AND the route file also writes `export const orders = ...`,
/// `counts["orders"] == 2`, forcing relational `ctx.db.query.orders` to FAIL CLOSED!
fn count_program_exports(program: &Program<'_>, counts: &mut HashMap<String, usize>) {
    let mut seen_in_file: HashSet<String> = HashSet::new();
    for stmt in &program.body {
        match stmt {
            Statement::ExportDeclaration(ed) => {
                if let oxc_ast::ast::Declaration::VariableDeclaration(decl) = &ed.declaration {
                    for d in &decl.declarations {
                        if let BindingPattern::BindingIdentifier(id) = &d.id {
                            seen_in_file.insert(id.name.to_string());
                        }
                    }
                }
            }
            Statement::ExportNamedDeclaration(en) => {
                for sp in &en.specifiers {
                    seen_in_file.insert(sp.exported.name().to_string());
                }
            }
            Statement::ExportFromDeclaration(ef) => {
                for sp in &ef.specifiers {
                    seen_in_file.insert(sp.exported.name().to_string());
                }
            }
            _ => {}
        }
    }
    for name in seen_in_file {
        *counts.entry(name).or_insert(0) += 1;
    }
}

fn collect_graph_exported_name_counts(
    root_canon: &Path,
    root_program: &Program<'_>,
    visited_files: &HashSet<PathBuf>,
) -> HashMap<String, usize> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    count_program_exports(root_program, &mut counts);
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
        if parsed.diagnostics.is_empty() {
            count_program_exports(&parsed.program, &mut counts);
        }
    }
    counts
}

const FORBIDDEN_REPO_INTERNALS: &[&str] = &[
    "brandRepoContext",
    "claimRepoRegistrar",
    "claimRepoExecutor",
    "registerRepoHandler",
    "createRepoSqlClient",
    "createPremierDrizzleAdapter",
    "executeRepoQuery",
    "executeRepoMutation",
];

const FORBIDDEN_PREMIER_REEXPORTS: &[&str] = &[
    "premier",
    "defineRepository",
    "sql",
    "brandRepoContext",
    "claimRepoRegistrar",
    "claimRepoExecutor",
    "registerRepoHandler",
    "createRepoSqlClient",
    "createPremierDrizzleAdapter",
    "executeRepoQuery",
    "executeRepoMutation",
];

fn normalize_posix_path(raw: &str) -> String {
    let slash = raw.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in slash.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    if slash.starts_with('/') {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    }
}

fn is_forbidden_builtin_specifier(lower: &str) -> bool {
    const FORBIDDEN_BUILTINS: &[&str] = &[
        "node:module",
        "module",
        "node:process",
        "process",
        "node:vm",
        "vm",
        "node:worker_threads",
        "worker_threads",
        "node:inspector",
        "inspector",
    ];
    FORBIDDEN_BUILTINS
        .iter()
        .any(|b| lower == *b || lower.starts_with(&format!("{b}/")))
}

fn is_forbidden_internal_specifier(spec: &str) -> bool {
    let lower_raw = spec.to_ascii_lowercase();
    let bytes = spec.as_bytes();
    let is_abs_path = spec.starts_with('/')
        || spec.starts_with('\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':');
    // Reject absolute filesystem paths (`/abs`, `C:/abs`, `\\unc`), URL schemes (`file:`, `data:`, `http:`, `https:`),
    // Node `#` subpath aliases, query strings (`?`), fragments (`#`), percent-encoding (`%`), and dynamic-loader Node built-ins.
    if is_abs_path
        || spec.starts_with('#')
        || spec.contains('?')
        || spec.contains('#')
        || spec.contains('%')
        || lower_raw.starts_with("file:")
        || lower_raw.starts_with("data:")
        || lower_raw.starts_with("http:")
        || lower_raw.starts_with("https:")
        || is_forbidden_builtin_specifier(&lower_raw)
    {
        return true;
    }
    let norm = normalize_posix_path(&lower_raw);
    let is_runtime_repo_file = [
        "runtime/src/repo",
        "runtime/src/repo.ts",
        "runtime/src/repo.mts",
        "runtime/src/repo.js",
        "runtime/src/repo.mjs",
        "runtime/src/repo.cjs",
        "runtime/dist/repo",
        "runtime/dist/repo.ts",
        "runtime/dist/repo.mts",
        "runtime/dist/repo.js",
        "runtime/dist/repo.mjs",
        "runtime/dist/repo.cjs",
    ]
    .iter()
    .any(|pat| norm == *pat || norm.ends_with(&format!("/{pat}")));

    norm.contains("repo-bridge")
        || has_path_segment(&norm, "@premierdev/runtime/repo")
        || has_path_segment(&norm, "@premierdev/core/internal")
        || (has_path_segment(&norm, "@premierdev") && has_path_segment(&norm, "internal"))
        || is_runtime_repo_file
}

fn is_premier_package_specifier(spec: &str) -> bool {
    let lower = spec.to_ascii_lowercase();
    let norm = normalize_posix_path(&lower);
    if norm == "premier" || has_path_segment(&norm, "@premierdev") {
        return true;
    }
    // Only treat workspace/dist paths as Premier package specifiers if they reference `packages/core` or `packages/runtime`
    // (NOT arbitrary user folders like `./core/src/repo.ts`, which are normal user modules and MUST be checked by `check_imported_repos`!).
    has_path_segment(&norm, "packages/core/src")
        || has_path_segment(&norm, "packages/core/dist")
        || has_path_segment(&norm, "packages/runtime/src")
        || has_path_segment(&norm, "packages/runtime/dist")
}

/// P1-A / Round-11..13: Reject user imports/re-exports of internal repo helpers,
/// URL/query/hash/percent-encoded/`#` specifiers, Node loader built-ins (`node:module`/`node:process`/`node:vm`),
/// dynamic evaluation (`eval`, `Function`, `.constructor(...)`, `getBuiltinModule`, `createRequire`, `require`),
/// re-exporting `premier`/`defineRepository`/`sql`, namespace imports of repository modules,
/// and dynamic `import(...)` targeting `@premierdev/*`, repo/internal modules, or non-literal targets outside verified `<ctx>.step(...)`.
#[allow(clippy::too_many_arguments)]
fn check_forbidden_repo_imports(
    file: &Path,
    source: &str,
    line_index: &LineIndex,
    program: &Program<'_>,
    scoping: &Scoping,
    durable_ctx_syms: &HashSet<SymbolId>,
    file_repo_exports: &HashMap<PathBuf, HashSet<String>>,
    has_any_repo_context: bool,
    diagnostics: &mut Vec<PremierDiagnostic>,
) {
    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(imp) => {
                let Some(spec) = imp.source.value.as_str() else {
                    continue;
                };
                if is_forbidden_internal_specifier(spec) {
                    push_diag(
                        diagnostics,
                        source,
                        line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        imp.span,
                        format!(
                            "Importing forbidden, internal, or non-canonical module specifier `{spec}` is disallowed in Premier code"
                        ),
                        None,
                    );
                    continue;
                }
                if is_premier_package_specifier(spec) {
                    // Round-14/17 P0-1/P1-2: Reject non-canonical Premier imports (`@premierdev/core/dist/index.js`, spoofed `packages/core/src/index.ts`, etc.)!
                    if spec != "@premierdev/runtime/search"
                        && !is_genuine_premier_specifier(spec, Some(file))
                    {
                        push_diag(
                            diagnostics,
                            source,
                            line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            imp.span,
                            format!(
                                "Non-canonical Premier import `{spec}` is forbidden; import from `@premierdev/core`, `@premierdev/core/repo`, or `@premierdev/runtime`"
                            ),
                            None,
                        );
                        continue;
                    }
                    if let Some(specs) = &imp.specifiers {
                        for s in specs {
                            if let oxc_ast::ast::ImportDeclarationSpecifier::ImportSpecifier(sp) = s
                            {
                                let imported = match &sp.imported {
                                    oxc_ast::ast::ModuleExportName::IdentifierName(id) => {
                                        id.name.as_str()
                                    }
                                    oxc_ast::ast::ModuleExportName::IdentifierReference(id) => {
                                        id.name.as_str()
                                    }
                                    oxc_ast::ast::ModuleExportName::StringLiteral(st) => {
                                        st.value.as_str().unwrap_or("")
                                    }
                                };
                                if FORBIDDEN_REPO_INTERNALS.contains(&imported) {
                                    push_diag(
                                        diagnostics,
                                        source,
                                        line_index,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E507",
                                        sp.span,
                                        format!(
                                            "Importing internal repository helper `{imported}` from `{spec}` is forbidden"
                                        ),
                                        None,
                                    );
                                }
                            }
                        }
                    }
                }
                if let Some(target) = resolve_relative_ts_import(file, spec)
                    && let Ok(canon) = std::fs::canonicalize(&target)
                    && file_repo_exports.get(&canon).is_some_and(|e| !e.is_empty())
                    && let Some(specs) = &imp.specifiers
                {
                    for s in specs {
                        if let oxc_ast::ast::ImportDeclarationSpecifier::ImportNamespaceSpecifier(
                            ns,
                        ) = s
                        {
                            push_diag(
                                diagnostics,
                                source,
                                line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                ns.span,
                                format!(
                                    "Namespace import (`import * as {} from \"{spec}\"`) of a repository module is forbidden; import each repository by name",
                                    ns.local.name
                                ),
                                None,
                            );
                        }
                    }
                }
            }
            Statement::ExportFromDeclaration(ef) => {
                let Some(spec) = ef.source.value.as_str() else {
                    continue;
                };
                if is_forbidden_internal_specifier(spec) {
                    push_diag(
                        diagnostics,
                        source,
                        line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        ef.span,
                        format!(
                            "Re-exporting forbidden, internal, or non-canonical module specifier `{spec}` is disallowed in Premier code"
                        ),
                        None,
                    );
                    continue;
                }
                if is_premier_package_specifier(spec) {
                    for sp in &ef.specifiers {
                        let local_name = sp.local.name().as_str();
                        if FORBIDDEN_PREMIER_REEXPORTS.contains(&local_name) {
                            push_diag(
                                diagnostics,
                                source,
                                line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                sp.span,
                                format!(
                                    "Re-exporting `{local_name}` from `{spec}` is forbidden; import Premier authoring APIs directly from `@premierdev/core`"
                                ),
                                None,
                            );
                        }
                    }
                }
            }
            Statement::ExportAllDeclaration(ea) => {
                let Some(spec) = ea.source.value.as_str() else {
                    continue;
                };
                if is_forbidden_internal_specifier(spec) || is_premier_package_specifier(spec) {
                    push_diag(
                        diagnostics,
                        source,
                        line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        ea.span,
                        format!(
                            "Wildcard re-export from `{spec}` is forbidden; import Premier APIs directly from `@premierdev/core`"
                        ),
                        None,
                    );
                }
            }
            Statement::TSImportEqualsDeclaration(ie) => {
                push_diag(
                    diagnostics,
                    source,
                    line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    ie.span,
                    "TypeScript `import ... = require(...)` is forbidden in Premier ESM modules"
                        .into(),
                    None,
                );
            }
            _ => {}
        }
    }

    // Reject dynamic `import(...)` targeting `@premierdev/*`, internal/non-canonical modules, or repo modules,
    // reject non-literal `import(expr)` outside `ctx.step(...)` or whenever repositories/migrations exist,
    // and reject `createRequire`/`require`/`process.getBuiltinModule`/`Function`/`new Function` escape hatches!
    fn unwrap_seq_inner<'b>(mut expr: &'b Expression<'b>) -> &'b Expression<'b> {
        loop {
            let inner = expr.get_inner_expression();
            if let Expression::SequenceExpression(seq) = inner
                && let Some(last) = seq.expressions.last()
            {
                expr = last;
                continue;
            }
            return inner;
        }
    }

    fn eval_const_string(
        expr: &Expression<'_>,
        consts: &HashMap<SymbolId, String>,
        scoping: &Scoping,
        depth: usize,
    ) -> Option<String> {
        if depth > 8 {
            return None;
        }
        match expr.get_inner_expression() {
            Expression::StringLiteral(s) => s.value.as_str().map(str::to_owned),
            Expression::Identifier(id) => id
                .reference_id
                .get()
                .and_then(|r| scoping.get_reference(r).symbol_id())
                .and_then(|s| consts.get(&s).cloned()),
            Expression::TemplateLiteral(t) => {
                let mut out = String::new();
                for (i, q) in t.quasis.iter().enumerate() {
                    out.push_str(q.value.cooked.as_ref().and_then(|c| c.as_str())?);
                    if let Some(e) = t.expressions.get(i) {
                        out.push_str(&eval_const_string(e, consts, scoping, depth + 1)?);
                    }
                }
                Some(out)
            }
            Expression::BinaryExpression(b)
                if b.operator == oxc_ast::ast::BinaryOperator::Addition =>
            {
                let l = eval_const_string(&b.left, consts, scoping, depth + 1)?;
                let r = eval_const_string(&b.right, consts, scoping, depth + 1)?;
                Some(format!("{l}{r}"))
            }
            Expression::CallExpression(c) => {
                if let Expression::StaticMemberExpression(m) = c.callee.get_inner_expression()
                    && m.property.name == "join"
                    && let Expression::ArrayExpression(arr) = m.object.get_inner_expression()
                {
                    let sep = match c.arguments.first().and_then(|a| a.as_expression()) {
                        Some(se) => eval_const_string(se, consts, scoping, depth + 1)?,
                        None => ",".to_string(),
                    };
                    let mut parts = Vec::with_capacity(arr.elements.len());
                    for el in &arr.elements {
                        let e = el.as_expression()?;
                        parts.push(eval_const_string(e, consts, scoping, depth + 1)?);
                    }
                    return Some(parts.join(&sep));
                }
                None
            }
            _ => None,
        }
    }

    const BUILTIN_CTOR_IDENTS: &[&str] = &[
        "Array",
        "Object",
        "Promise",
        "Error",
        "TypeError",
        "RangeError",
        "Date",
        "Map",
        "Set",
        "WeakMap",
        "WeakSet",
        "RegExp",
        "Number",
        "String",
        "Boolean",
        "Symbol",
        "BigInt",
        "Uint8Array",
        "ArrayBuffer",
        "DataView",
        "URL",
        "URLSearchParams",
        "Headers",
        "Request",
        "Response",
        "console",
        "JSON",
        "Math",
        "Proxy",
        "Reflect",
        "TextEncoder",
        "TextDecoder",
        "crypto",
        "fetch",
        "structuredClone",
        "AbortController",
        "AbortSignal",
        "ReadableStream",
        "WritableStream",
        "TransformStream",
    ];

    fn is_numeric_expr(
        expr: &Expression<'_>,
        num_syms: Option<&HashSet<SymbolId>>,
        scoping: &Scoping,
        depth: usize,
    ) -> bool {
        if depth > 8 {
            return false;
        }
        match expr.get_inner_expression() {
            Expression::NumericLiteral(_) => true,
            Expression::Identifier(id) => num_syms.is_some_and(|ns| {
                id.reference_id
                    .get()
                    .and_then(|r| scoping.get_reference(r).symbol_id())
                    .is_some_and(|s| ns.contains(&s))
            }),
            // In ECMAScript, unary `+`, `-`, `~` ALWAYS coerce to a numeric primitive (never a string like `"constructor"`).
            Expression::UnaryExpression(u) => matches!(
                u.operator,
                oxc_ast::ast::UnaryOperator::UnaryPlus
                    | oxc_ast::ast::UnaryOperator::UnaryNegation
                    | oxc_ast::ast::UnaryOperator::BitwiseNot
            ),
            Expression::BinaryExpression(b) => {
                use oxc_ast::ast::BinaryOperator as Bo;
                match b.operator {
                    // In ECMAScript, `-`, `*`, `/`, `%`, `**`, `&`, `|`, `^`, `<<`, `>>`, `>>>` ALWAYS produce a numeric primitive (never a string).
                    Bo::Subtraction
                    | Bo::Multiplication
                    | Bo::Division
                    | Bo::Remainder
                    | Bo::Exponential
                    | Bo::BitwiseAnd
                    | Bo::BitwiseOR
                    | Bo::BitwiseXOR
                    | Bo::ShiftLeft
                    | Bo::ShiftRight
                    | Bo::ShiftRightZeroFill => true,
                    Bo::Addition => {
                        is_numeric_expr(&b.left, num_syms, scoping, depth + 1)
                            && is_numeric_expr(&b.right, num_syms, scoping, depth + 1)
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }

    let mut fn_var_syms: HashSet<SymbolId> = HashSet::new();
    let mut builtin_var_syms: HashSet<SymbolId> = HashSet::new();
    let mut num_var_syms: HashSet<SymbolId> = HashSet::new();
    let mut non_num_assigned_syms: HashSet<SymbolId> = HashSet::new();
    let mut const_strings: HashMap<SymbolId, String> = HashMap::new();
    struct FnAndConstCollector<'a> {
        scoping: &'a Scoping,
        in_var_decl: bool,
        in_const_decl: bool,
        allowed_num_compound_spans: HashSet<(u32, u32)>,
        fn_syms: &'a mut HashSet<SymbolId>,
        builtin_syms: &'a mut HashSet<SymbolId>,
        num_syms: &'a mut HashSet<SymbolId>,
        non_num_assigned: &'a mut HashSet<SymbolId>,
        const_strings: &'a mut HashMap<SymbolId, String>,
    }
    impl<'a, 'b> Visit<'b> for FnAndConstCollector<'a> {
        fn visit_variable_declaration(&mut self, decl: &oxc_ast::ast::VariableDeclaration<'b>) {
            let prev_var = self.in_var_decl;
            let prev_const = self.in_const_decl;
            self.in_var_decl = decl.kind == oxc_ast::ast::VariableDeclarationKind::Var;
            self.in_const_decl = decl.kind == oxc_ast::ast::VariableDeclarationKind::Const;
            walk::walk_variable_declaration(self, decl);
            self.in_var_decl = prev_var;
            self.in_const_decl = prev_const;
        }
        fn visit_variable_declarator(&mut self, d: &oxc_ast::ast::VariableDeclarator<'b>) {
            if let Some(init) = &d.init {
                match &d.id {
                    BindingPattern::BindingIdentifier(id) => {
                        let inner = unwrap_seq_inner(init);
                        if matches!(
                            inner,
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        ) && let Some(sym) = id.symbol_id.get()
                        {
                            self.fn_syms.insert(sym);
                        } else if let Expression::Identifier(rid) = inner
                            && (BUILTIN_CTOR_IDENTS.contains(&rid.name.as_str())
                                || rid
                                    .reference_id
                                    .get()
                                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                                    .is_some_and(|s| self.builtin_syms.contains(&s)))
                            && let Some(sym) = id.symbol_id.get()
                        {
                            self.builtin_syms.insert(sym);
                        } else if !self.in_var_decl
                            && is_numeric_expr(init, None, self.scoping, 0)
                            && let Some(sym) = id.symbol_id.get()
                        {
                            // Only `const`/`let` initialized to a pure numeric expression (never `var`, never alias propagation!)
                            self.num_syms.insert(sym);
                        } else if self.in_const_decl
                            && let Some(s) =
                                eval_const_string(init, self.const_strings, self.scoping, 0)
                            && let Some(sym) = id.symbol_id.get()
                        {
                            // Round-23 P0-A: ONLY seed `const_strings` from immutable `const` declarators (never `let` or `var`!)
                            self.const_strings.insert(sym, s);
                        }
                    }
                    BindingPattern::ArrayPattern(ap) => {
                        if let Expression::ArrayExpression(arr) = init.get_inner_expression() {
                            for (pat, el) in ap.elements.iter().zip(arr.elements.iter()) {
                                if let oxc_ast::ast::ArrayPatternElement::BindingIdentifier(id) =
                                    pat
                                    && let Some(e) = el.as_expression()
                                    && matches!(
                                        unwrap_seq_inner(e),
                                        Expression::ArrowFunctionExpression(_)
                                            | Expression::FunctionExpression(_)
                                    )
                                    && let Some(sym) = id.symbol_id.get()
                                {
                                    self.fn_syms.insert(sym);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            walk::walk_variable_declarator(self, d);
        }
        fn visit_assignment_expression(&mut self, a: &oxc_ast::ast::AssignmentExpression<'b>) {
            if let oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
                if matches!(
                    a.operator,
                    oxc_ast::ast::AssignmentOperator::Addition
                        | oxc_ast::ast::AssignmentOperator::Subtraction
                ) && matches!(
                    a.right.get_inner_expression(),
                    Expression::NumericLiteral(_)
                ) {
                    self.allowed_num_compound_spans
                        .insert((id.span.start, id.span.end));
                }
                if let Some(sym) = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                {
                    let inner = unwrap_seq_inner(&a.right);
                    if matches!(
                        inner,
                        Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
                    ) {
                        self.fn_syms.insert(sym);
                    } else if let Expression::Identifier(rid) = inner
                        && (BUILTIN_CTOR_IDENTS.contains(&rid.name.as_str())
                            || rid
                                .reference_id
                                .get()
                                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                                .is_some_and(|s| self.builtin_syms.contains(&s)))
                    {
                        self.builtin_syms.insert(sym);
                    }
                }
            }
            walk::walk_assignment_expression(self, a);
        }
        fn visit_assignment_target(&mut self, target: &oxc_ast::ast::AssignmentTarget<'b>) {
            // ANY assignment to an identifier (including `i = ...`, `[i] = ...`, `for (i of ...)`, `for (i in ...)`)
            // disqualifies it from `num_syms`, EXCEPT `i += <num>` / `i -= <num>` (and `i++`/`i--` which uses SimpleAssignmentTarget)!
            if let oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(id) = target
                && !self
                    .allowed_num_compound_spans
                    .contains(&(id.span.start, id.span.end))
                && let Some(sym) = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
            {
                self.non_num_assigned.insert(sym);
            }
            walk::walk_assignment_target(self, target);
        }
        fn visit_assignment_target_property_identifier(
            &mut self,
            prop: &oxc_ast::ast::AssignmentTargetPropertyIdentifier<'b>,
        ) {
            // `({ i } = ...)` ALWAYS disqualifies `i` from `num_syms`!
            if let Some(sym) = prop
                .binding
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
            {
                self.non_num_assigned.insert(sym);
            }
            walk::walk_assignment_target_property_identifier(self, prop);
        }
        fn visit_function(
            &mut self,
            f: &oxc_ast::ast::Function<'b>,
            flags: oxc_semantic::ScopeFlags,
        ) {
            if let Some(id) = &f.id
                && let Some(sym) = id.symbol_id.get()
            {
                self.fn_syms.insert(sym);
            }
            walk::walk_function(self, f, flags);
        }
    }
    FnAndConstCollector {
        scoping,
        in_var_decl: false,
        in_const_decl: false,
        allowed_num_compound_spans: HashSet::new(),
        fn_syms: &mut fn_var_syms,
        builtin_syms: &mut builtin_var_syms,
        num_syms: &mut num_var_syms,
        non_num_assigned: &mut non_num_assigned_syms,
        const_strings: &mut const_strings,
    }
    .visit_program(program);
    for s in &non_num_assigned_syms {
        num_var_syms.remove(s);
        const_strings.remove(s);
    }

    /// Round-16 P1-2: POSITIVE ALLOWLIST for `globalThis.<prop>` / `globalThis["<prop>"]`!
    /// Blocks `globalThis.globalThis`, `globalThis.global`, `globalThis.window`, `globalThis.self`,
    /// `globalThis.process`, `globalThis.Reflect`, `globalThis.Object`, `globalThis.Function`, `globalThis.eval`, etc.!
    fn is_safe_global_prop(name: &str) -> bool {
        // Round-17..20 P1-1/P0: Positive allowlist of non-constructor Web globals + test harness hooks.
        // Never expose `Object`/`Array`/`Map`/`WeakMap`/`JSON`/etc. on `globalThis` (prevents `const A = globalThis.Array` aliasing).
        if name.starts_with("__premier_") || matches!(name, "__ambigLog" | "__retryHook") {
            return true;
        }
        matches!(
            name,
            "crypto"
                | "fetch"
                | "console"
                | "structuredClone"
                | "setTimeout"
                | "clearTimeout"
                | "atob"
                | "btoa"
        )
    }
    const FORBIDDEN_DESTRUCT_KEYS: &[&str] = &[
        "eval",
        "Function",
        "constructor",
        "__proto__",
        "__lookupGetter__",
        "__defineGetter__",
        "__lookupSetter__",
        "__defineSetter__",
        "prototype",
        "createRequire",
        "require",
        "getBuiltinModule",
        "defineRepository",
        "repo",
        "process",
        "storage",
        "globalThis",
        "global",
        "window",
        "self",
        "Reflect",
        "getOwnPropertyDescriptor",
        "getOwnPropertyDescriptors",
        "getPrototypeOf",
        "setPrototypeOf",
        "defineProperty",
        "defineProperties",
    ];

    struct DynRepoImportChecker<'a> {
        file: &'a Path,
        source: &'a str,
        line_index: &'a LineIndex,
        scoping: &'a Scoping,
        durable_ctx_syms: &'a HashSet<SymbolId>,
        fn_var_syms: &'a HashSet<SymbolId>,
        builtin_var_syms: &'a HashSet<SymbolId>,
        num_var_syms: &'a HashSet<SymbolId>,
        const_strings: &'a HashMap<SymbolId, String>,
        file_repo_exports: &'a HashMap<PathBuf, HashSet<String>>,
        has_any_repo_context: bool,
        in_step_depth: usize,
        class_depth: usize,
        allowed_process_env_spans: HashSet<(u32, u32)>,
        allowed_global_ident_spans: HashSet<(u32, u32)>,
        allowed_global_member_spans: HashSet<(u32, u32)>,
        allowed_builtin_ident_spans: HashSet<(u32, u32)>,
        allowed_reflect_ident_spans: HashSet<(u32, u32)>,
        allowed_gopd_spans: HashSet<(u32, u32)>,
        diagnostics: &'a mut Vec<PremierDiagnostic>,
    }
    impl<'a> DynRepoImportChecker<'a> {
        fn is_safe_test_global_hook(name: &str) -> bool {
            name.starts_with("__premier_") || matches!(name, "__ambigLog" | "__retryHook")
        }

        /// True iff `expr` is rooted at a built-in constructor/alias, `globalThis`/`window`/`self`/`global`,
        /// a `.prototype` chain, or a non-class `this`.
        fn is_protected_builtin_root<'b>(&self, mut expr: &'b Expression<'b>) -> bool {
            loop {
                match unwrap_seq_inner(expr) {
                    Expression::StaticMemberExpression(m) => {
                        if m.property.name == "prototype" {
                            return true;
                        }
                        expr = &m.object;
                    }
                    Expression::ComputedMemberExpression(cm) => {
                        if eval_const_string(&cm.expression, self.const_strings, self.scoping, 0)
                            .as_deref()
                            == Some("prototype")
                        {
                            return true;
                        }
                        expr = &cm.object;
                    }
                    Expression::Identifier(id) => {
                        if matches!(
                            id.name.as_str(),
                            "globalThis" | "window" | "self" | "global"
                        ) || BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
                        {
                            return true;
                        }
                        return id
                            .reference_id
                            .get()
                            .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            .is_some_and(|s| self.builtin_var_syms.contains(&s));
                    }
                    Expression::ThisExpression(_) => return self.class_depth == 0,
                    _ => return false,
                }
            }
        }

        fn is_forbidden_member_mutation<'b>(
            &self,
            obj: &'b Expression<'b>,
            prop_name: Option<&str>,
        ) -> bool {
            // Permit test harness globals `globalThis.__premier_*` / `__ambigLog` / `__retryHook`
            if let Expression::Identifier(id) = unwrap_seq_inner(obj)
                && id.name == "globalThis"
                && prop_name.is_some_and(Self::is_safe_test_global_hook)
            {
                return false;
            }
            prop_name == Some("prototype") || self.is_protected_builtin_root(obj)
        }

        fn check_undeclared_assign_ident(&mut self, id: &oxc_ast::ast::IdentifierReference<'_>) {
            let resolved = id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id());
            if resolved.is_none() {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    format!(
                        "Assigning to undeclared global identifier `{}` is forbidden in Premier modules",
                        id.name
                    ),
                    None,
                );
            }
        }
    }
    impl<'a, 'b> Visit<'b> for DynRepoImportChecker<'a> {
        fn visit_ts_import_equals_declaration(
            &mut self,
            ie: &oxc_ast::ast::TSImportEqualsDeclaration<'b>,
        ) {
            // Round-22 P1-1: Catch BOTH `import x = require(...)` AND `export import x = require(...)`!
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                ie.span,
                "TypeScript `import ... = require(...)` / `export import ... = require(...)` is forbidden in Premier ESM modules".into(),
                None,
            );
            walk::walk_ts_import_equals_declaration(self, ie);
        }

        fn visit_with_statement(&mut self, it: &oxc_ast::ast::WithStatement<'b>) {
            // Round-23 P0-B: Reject sloppy-mode `with (...)` dynamic scope injection!
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                it.span,
                "`with (...)` statements are forbidden in Premier modules".into(),
                None,
            );
            walk::walk_with_statement(self, it);
        }

        fn visit_ts_namespace_declaration(
            &mut self,
            md: &oxc_ast::ast::TSNamespaceDeclaration<'b>,
        ) {
            // Round-23 P0-B: Reject runtime TypeScript `namespace N { export let i = 0; }` (writable namespace property breaks lexical analysis)!
            if !md.declare && self.has_any_repo_context {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    md.span,
                    "Runtime TypeScript `namespace` declarations are forbidden in Premier modules with repositories/migrations; use ES modules".into(),
                    None,
                );
            }
            walk::walk_ts_namespace_declaration(self, md);
        }

        fn visit_class(&mut self, it: &oxc_ast::ast::Class<'b>) {
            // Round-20 P1: Per ECMAScript spec, `extends` and computed class element keys evaluate in the ENCLOSING scope
            // (where sloppy `this === globalThis`), NOT inside the strict class body!
            for d in &it.decorators {
                self.visit_decorator(d);
            }
            if let Some(h) = &it.heritage {
                if let Expression::Identifier(id) = h.expression.get_inner_expression()
                    && BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
                {
                    self.allowed_builtin_ident_spans
                        .insert((id.span.start, id.span.end));
                }
                self.visit_expression(&h.expression);
            }
            for el in &it.body.body {
                match el {
                    oxc_ast::ast::ClassElement::MethodDefinition(md) => {
                        for d in &md.decorators {
                            self.visit_decorator(d);
                        }
                        self.visit_property_key(&md.key);
                        self.class_depth += 1;
                        self.visit_function(&md.value, oxc_semantic::ScopeFlags::Function);
                        self.class_depth -= 1;
                    }
                    oxc_ast::ast::ClassElement::PropertyDefinition(pd) => {
                        for d in &pd.decorators {
                            self.visit_decorator(d);
                        }
                        self.visit_property_key(&pd.key);
                        self.class_depth += 1;
                        if let Some(v) = &pd.value {
                            self.visit_expression(v);
                        }
                        self.class_depth -= 1;
                    }
                    oxc_ast::ast::ClassElement::AccessorProperty(ap) => {
                        for d in &ap.decorators {
                            self.visit_decorator(d);
                        }
                        self.visit_property_key(&ap.key);
                        self.class_depth += 1;
                        if let Some(v) = &ap.value {
                            self.visit_expression(v);
                        }
                        self.class_depth -= 1;
                    }
                    oxc_ast::ast::ClassElement::StaticBlock(sb) => {
                        self.class_depth += 1;
                        self.visit_static_block(sb);
                        self.class_depth -= 1;
                    }
                    oxc_ast::ast::ClassElement::TSIndexSignature(_) => {}
                }
            }
        }

        fn visit_binary_expression(&mut self, expr: &oxc_ast::ast::BinaryExpression<'b>) {
            if expr.operator == oxc_ast::ast::BinaryOperator::Instanceof
                && let Expression::Identifier(id) = expr.right.get_inner_expression()
                && BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
            {
                self.allowed_builtin_ident_spans
                    .insert((id.span.start, id.span.end));
            }
            walk::walk_binary_expression(self, expr);
        }

        fn visit_this_expression(&mut self, it: &oxc_ast::ast::ThisExpression) {
            // Round-19 P1-2: ES6 class bodies are always strict; outside a class, `this` in sloppy `.js`/scripts aliases `globalThis`!
            if self.class_depth == 0 && self.has_any_repo_context {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    it.span,
                    "Using `this` outside a class body is forbidden in Premier modules with repositories/migrations (prevents sloppy-mode global poisoning)".into(),
                    None,
                );
            }
        }

        fn visit_assignment_target(&mut self, target: &oxc_ast::ast::AssignmentTarget<'b>) {
            // Round-19 P0-1 & P1-2: Covers `x = ...`, `[x] = ...`, `[WeakMap.prototype.get] = [f]`, `for (x of ...)`, `for (x in ...)`, `Array.isArray = ...`, `globalThis.WeakMap = ...`!
            match target {
                oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(id) => {
                    self.check_undeclared_assign_ident(id);
                }
                oxc_ast::ast::AssignmentTarget::StaticMemberExpression(m) => {
                    if self.is_forbidden_member_mutation(&m.object, Some(m.property.name.as_str()))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            m.span,
                            format!(
                                "Mutating built-in, prototype, or global property `.{}` is forbidden in Premier modules",
                                m.property.name
                            ),
                            None,
                        );
                    }
                }
                oxc_ast::ast::AssignmentTarget::ComputedMemberExpression(cm) => {
                    let k = eval_const_string(&cm.expression, self.const_strings, self.scoping, 0);
                    if self.is_forbidden_member_mutation(&cm.object, k.as_deref()) {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            cm.span,
                            "Mutating built-in, prototype, or global properties via computed assignment is forbidden in Premier modules".into(),
                            None,
                        );
                    }
                }
                _ => {}
            }
            walk::walk_assignment_target(self, target);
        }

        fn visit_simple_assignment_target(
            &mut self,
            target: &oxc_ast::ast::SimpleAssignmentTarget<'b>,
        ) {
            // Covers `UpdateExpression` (`sql++`, `WeakMap.prototype.get++`)!
            match target {
                oxc_ast::ast::SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
                    self.check_undeclared_assign_ident(id);
                }
                oxc_ast::ast::SimpleAssignmentTarget::StaticMemberExpression(m) => {
                    if self.is_forbidden_member_mutation(&m.object, Some(m.property.name.as_str()))
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            m.span,
                            format!(
                                "Mutating built-in, prototype, or global property `.{}` is forbidden in Premier modules",
                                m.property.name
                            ),
                            None,
                        );
                    }
                }
                oxc_ast::ast::SimpleAssignmentTarget::ComputedMemberExpression(cm) => {
                    let k = eval_const_string(&cm.expression, self.const_strings, self.scoping, 0);
                    if self.is_forbidden_member_mutation(&cm.object, k.as_deref()) {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            cm.span,
                            "Mutating built-in, prototype, or global properties via computed assignment is forbidden in Premier modules".into(),
                            None,
                        );
                    }
                }
                _ => {}
            }
            walk::walk_simple_assignment_target(self, target);
        }

        fn visit_unary_expression(&mut self, expr: &oxc_ast::ast::UnaryExpression<'b>) {
            if expr.operator == oxc_ast::ast::UnaryOperator::Typeof
                && let Expression::Identifier(id) = expr.argument.get_inner_expression()
                && BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
            {
                self.allowed_builtin_ident_spans
                    .insert((id.span.start, id.span.end));
            }
            if expr.operator == oxc_ast::ast::UnaryOperator::Delete {
                match expr.argument.get_inner_expression() {
                    Expression::StaticMemberExpression(m)
                        if self.is_forbidden_member_mutation(
                            &m.object,
                            Some(m.property.name.as_str()),
                        ) =>
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            expr.span,
                            format!(
                                "Deleting built-in, prototype, or global property `.{}` is forbidden in Premier modules",
                                m.property.name
                            ),
                            None,
                        );
                    }
                    Expression::ComputedMemberExpression(cm)
                        if self.is_forbidden_member_mutation(
                            &cm.object,
                            eval_const_string(&cm.expression, self.const_strings, self.scoping, 0)
                                .as_deref(),
                        ) =>
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            expr.span,
                            "Deleting built-in, prototype, or global properties is forbidden in Premier modules".into(),
                            None,
                        );
                    }
                    _ => {}
                }
            }
            walk::walk_unary_expression(self, expr);
        }

        fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'b>) {
            // Round-13..16 P1-2/P1-3: Positive allowlists on `process` (`process.env`), `globalThis` (safe Web APIs),
            // and `Reflect` (only direct `Reflect.get(target, safeStaticKey)`), plus unconditional ban on
            // `global`/`window`/`self`/`eval`/`Function`/`createRequire`/`require`/`getBuiltinModule`!
            if matches!(
                id.name.as_str(),
                "eval" | "Function" | "createRequire" | "require" | "getBuiltinModule" | "global"
            ) {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    format!(
                        "Referencing `{}` is forbidden in Premier modules because dynamic code/module loading bypasses static repository & tenant verification",
                        id.name
                    ),
                    None,
                );
            } else if id.name == "process"
                && !self
                    .allowed_process_env_spans
                    .contains(&(id.span.start, id.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    "Direct `process` references (outside `process.env`) are forbidden in Premier modules (prevents `process.getBuiltinModule` / `Reflect.get(process, ...)` loader bypasses)".into(),
                    None,
                );
            } else if matches!(id.name.as_str(), "globalThis" | "window" | "self")
                && !self
                    .allowed_global_ident_spans
                    .contains(&(id.span.start, id.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    format!(
                        "`{}` cannot be aliased, destructured, or used to access privileged globals (`globalThis.globalThis`, `process`, `Function`, `Reflect`, etc.)",
                        id.name
                    ),
                    None,
                );
            } else if id.name == "Reflect"
                && !self
                    .allowed_reflect_ident_spans
                    .contains(&(id.span.start, id.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    "`Reflect` cannot be aliased, destructured, or invoked dynamically; only direct `Reflect.get(target, \"safeKey\")` is permitted".into(),
                    None,
                );
            } else if self.has_any_repo_context
                && id.name != "Reflect"
                && BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
                && id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_none()
                && !self
                    .allowed_builtin_ident_spans
                    .contains(&(id.span.start, id.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    id.span,
                    format!(
                        "Built-in `{}` cannot be passed, boxed, returned, or aliased as a value in Premier modules with repositories/migrations; invoke it or its static methods directly",
                        id.name
                    ),
                    None,
                );
            }
            walk::walk_identifier_reference(self, id);
        }

        fn visit_binding_property(&mut self, prop: &oxc_ast::ast::BindingProperty<'b>) {
            match prop_key_name(&prop.key) {
                Some(k) if FORBIDDEN_DESTRUCT_KEYS.contains(&k.as_str()) => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        prop.span,
                        format!(
                            "Destructuring `{k}` is forbidden in Premier modules because it can alias dynamic loaders or repository constructors"
                        ),
                        None,
                    );
                }
                None => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        prop.span,
                        "Computed key destructuring is forbidden in Premier modules (prevents `const { [k]: Fn } = () => {}` constructor extraction)".into(),
                        None,
                    );
                }
                _ => {}
            }
            walk::walk_binding_property(self, prop);
        }

        fn visit_assignment_target_property_identifier(
            &mut self,
            prop: &oxc_ast::ast::AssignmentTargetPropertyIdentifier<'b>,
        ) {
            if FORBIDDEN_DESTRUCT_KEYS.contains(&prop.binding.name.as_str()) {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    prop.span,
                    format!(
                        "Shorthand assignment destructuring of `{}` is forbidden in Premier modules",
                        prop.binding.name
                    ),
                    None,
                );
            } else if prop
                .binding
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                .is_none()
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    prop.span,
                    format!(
                        "Assigning to undeclared global identifier `{}` via destructuring is forbidden in Premier modules",
                        prop.binding.name
                    ),
                    None,
                );
            }
            walk::walk_assignment_target_property_identifier(self, prop);
        }

        fn visit_assignment_target_property_property(
            &mut self,
            prop: &oxc_ast::ast::AssignmentTargetPropertyProperty<'b>,
        ) {
            match prop_key_name(&prop.name) {
                Some(k) if FORBIDDEN_DESTRUCT_KEYS.contains(&k.as_str()) => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        prop.span,
                        format!(
                            "Assignment destructuring of `{k}` is forbidden in Premier modules because it can extract `Function`/loader primitives"
                        ),
                        None,
                    );
                }
                None => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        prop.span,
                        "Computed key assignment destructuring is forbidden in Premier modules"
                            .into(),
                        None,
                    );
                }
                _ => {}
            }
            walk::walk_assignment_target_property_property(self, prop);
        }

        fn visit_static_member_expression(&mut self, m: &oxc_ast::ast::StaticMemberExpression<'b>) {
            // Allow chained access `globalThis.crypto.randomUUID` / `globalThis.console.log`
            if let Expression::StaticMemberExpression(inner_m) = m.object.get_inner_expression()
                && let Expression::Identifier(gid) = inner_m.object.get_inner_expression()
                && gid.name == "globalThis"
                && is_safe_global_prop(inner_m.property.name.as_str())
            {
                self.allowed_global_member_spans
                    .insert((inner_m.span.start, inner_m.span.end));
            }
            if let Expression::Identifier(id) = m.object.get_inner_expression() {
                if id.name == "process" && m.property.name == "env" {
                    self.allowed_process_env_spans
                        .insert((id.span.start, id.span.end));
                }
                if id.name == "globalThis"
                    && is_safe_global_prop(m.property.name.as_str())
                    && (!self.has_any_repo_context
                        || Self::is_safe_test_global_hook(m.property.name.as_str())
                        || self
                            .allowed_global_member_spans
                            .contains(&(m.span.start, m.span.end)))
                {
                    self.allowed_global_ident_spans
                        .insert((id.span.start, id.span.end));
                }
                if BUILTIN_CTOR_IDENTS.contains(&id.name.as_str()) && m.property.name != "prototype"
                {
                    self.allowed_builtin_ident_spans
                        .insert((id.span.start, id.span.end));
                }
            }
            if matches!(
                m.property.name.as_str(),
                "eval"
                    | "Function"
                    | "constructor"
                    | "__proto__"
                    | "__lookupGetter__"
                    | "__defineGetter__"
                    | "__lookupSetter__"
                    | "__defineSetter__"
                    | "createRequire"
                    | "getBuiltinModule"
                    | "getOwnPropertyDescriptors"
                    | "defineProperty"
                    | "defineProperties"
                    | "getPrototypeOf"
                    | "setPrototypeOf"
            ) || (self.has_any_repo_context && m.property.name == "prototype")
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    m.span,
                    format!(
                        "Accessing `.{}` is forbidden in Premier modules because dynamic code/prototype tampering bypasses static repository & tenant verification",
                        m.property.name
                    ),
                    None,
                );
            } else if m.property.name == "getOwnPropertyDescriptor"
                && !self
                    .allowed_gopd_spans
                    .contains(&(m.span.start, m.span.end))
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    m.span,
                    "`Object.getOwnPropertyDescriptor` cannot be aliased or called with dynamic/privileged keys (only direct `Object.getOwnPropertyDescriptor(target, \"safeStaticKey\")` is allowed)".into(),
                    None,
                );
            }
            walk::walk_static_member_expression(self, m);
        }

        fn visit_computed_member_expression(
            &mut self,
            cm: &oxc_ast::ast::ComputedMemberExpression<'b>,
        ) {
            let obj = cm.object.get_inner_expression();
            let resolved_key =
                eval_const_string(&cm.expression, self.const_strings, self.scoping, 0);
            if let Some(ref k) = resolved_key
                && FORBIDDEN_DESTRUCT_KEYS.contains(&k.as_str())
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    cm.span,
                    format!("Computed property access `[{k:?}]` is forbidden in Premier modules"),
                    None,
                );
            }
            let is_fn_or_builtin = matches!(
                unwrap_seq_inner(obj),
                Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
            ) || matches!(
                obj,
                Expression::Identifier(id)
                    if BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
                        || id
                            .reference_id
                            .get()
                            .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            .is_some_and(|s| self.fn_var_syms.contains(&s))
            );
            if is_fn_or_builtin {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    cm.span,
                    "Computed member access on a function or built-in constructor is forbidden (prevents `Function` constructor extraction)".into(),
                    None,
                );
            } else if let Expression::Identifier(id) = obj
                && id.name == "globalThis"
            {
                match static_string_value(&cm.expression).as_deref() {
                    Some(k)
                        if is_safe_global_prop(k)
                            && (!self.has_any_repo_context
                                || Self::is_safe_test_global_hook(k)) =>
                    {
                        self.allowed_global_ident_spans
                            .insert((id.span.start, id.span.end));
                    }
                    _ => {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            cm.span,
                            "Dynamic or non-allowlisted computed member access on `globalThis` is forbidden in Premier modules".into(),
                            None,
                        );
                    }
                }
            } else if self.has_any_repo_context
                && resolved_key.is_none()
                && !is_numeric_expr(&cm.expression, Some(self.num_var_syms), self.scoping, 0)
            {
                // Round-21 P0-1: In repo-context modules, computed member keys MUST be provably safe
                // (a static non-privileged string or a provably numeric index) — blocks `({})[CTOR]`, `new Set()[PROTO]`, `""[PROTO]`, `[].map[CTOR]`, etc.!
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    cm.span,
                    "Dynamic computed property access `obj[key]` is forbidden in Premier modules with repositories/migrations; use a static property, numeric index, or `Map.get(key)`".into(),
                    None,
                );
            }
            walk::walk_computed_member_expression(self, cm);
        }

        fn visit_new_expression(&mut self, expr: &oxc_ast::ast::NewExpression<'b>) {
            if let Expression::Identifier(id) = expr.callee.get_inner_expression()
                && BUILTIN_CTOR_IDENTS.contains(&id.name.as_str())
            {
                self.allowed_builtin_ident_spans
                    .insert((id.span.start, id.span.end));
            }
            let is_ctor_escape = match expr.callee.get_inner_expression() {
                Expression::Identifier(id) => id.name == "Function",
                Expression::StaticMemberExpression(m) => {
                    matches!(m.property.name.as_str(), "Function" | "constructor")
                }
                Expression::ComputedMemberExpression(cm) => {
                    matches!(
                        static_string_value(&cm.expression).as_deref(),
                        Some("Function" | "constructor")
                    )
                }
                _ => false,
            };
            if is_ctor_escape {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    expr.span,
                    "`new Function(...)` / `new (...).constructor(...)` is forbidden in Premier modules".into(),
                    None,
                );
            }
            walk::walk_new_expression(self, expr);
        }

        fn visit_call_expression(&mut self, call: &CallExpression<'b>) {
            // Round-20 P0: Allow direct `Builtin(...)` calls (`String(x)`, `Number(x)`, `fetch(...)`, etc.) and direct `globalThis.fetch(...)` calls!
            match call.callee.get_inner_expression() {
                Expression::Identifier(id) if BUILTIN_CTOR_IDENTS.contains(&id.name.as_str()) => {
                    self.allowed_builtin_ident_spans
                        .insert((id.span.start, id.span.end));
                }
                Expression::StaticMemberExpression(m)
                    if matches!(m.object.get_inner_expression(), Expression::Identifier(gid) if gid.name == "globalThis")
                        && is_safe_global_prop(m.property.name.as_str()) =>
                {
                    self.allowed_global_member_spans
                        .insert((m.span.start, m.span.end));
                }
                _ => {}
            }
            // Round-15/16 P1-2: Positive allowlist on `Reflect`: ONLY direct `Reflect.get(target, "<staticSafeKey>")` is allowed!
            if let Expression::StaticMemberExpression(rm) = &call.callee
                && rm.property.name == "get"
                && let Expression::Identifier(rid) = &rm.object
                && rid.name == "Reflect"
            {
                let safe_key = call
                    .arguments
                    .get(1)
                    .and_then(|a| a.as_expression())
                    .and_then(static_string_value)
                    .is_some_and(|k| !FORBIDDEN_DESTRUCT_KEYS.contains(&k.as_str()));
                if safe_key {
                    self.allowed_reflect_ident_spans
                        .insert((rid.span.start, rid.span.end));
                } else {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        call.span,
                        "`Reflect.get(...)` with a dynamic or privileged property key is forbidden in Premier modules".into(),
                        None,
                    );
                }
            }
            // Round-16/17 P1-1/P1-2: Positive allowlist on `Object.getOwnPropertyDescriptor` — ONLY direct calls with safe static key!
            if let Expression::StaticMemberExpression(om) = call.callee.get_inner_expression()
                && matches!(
                    om.property.name.as_str(),
                    "getOwnPropertyDescriptor" | "getOwnPropertyDescriptors"
                )
            {
                let safe_key = om.property.name == "getOwnPropertyDescriptor"
                    && matches!(om.object.get_inner_expression(), Expression::Identifier(id) if id.name == "Object")
                    && call
                        .arguments
                        .get(1)
                        .and_then(|a| a.as_expression())
                        .and_then(static_string_value)
                        .is_some_and(|k| !FORBIDDEN_DESTRUCT_KEYS.contains(&k.as_str()));
                if safe_key {
                    self.allowed_gopd_spans.insert((om.span.start, om.span.end));
                } else {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E507",
                        call.span,
                        "`Object.getOwnPropertyDescriptor(s)` with dynamic or privileged keys is forbidden (prevents `Function` constructor extraction)".into(),
                        None,
                    );
                }
            }
            // Round-19 P0-1: Reject `Object.assign(builtin / prototype / globalThis / this, ...)`!
            if let Expression::StaticMemberExpression(om) = call.callee.get_inner_expression()
                && om.property.name == "assign"
                && let Some(target_expr) = call.arguments.first().and_then(|a| a.as_expression())
                && self.is_protected_builtin_root(target_expr)
            {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    call.span,
                    "`Object.assign(...)` targeting a built-in constructor, prototype, `globalThis`, or non-class `this` is forbidden in Premier modules".into(),
                    None,
                );
            }
            // Catch `(() => {}).constructor(...)` dynamic Function constructor escape!
            let is_ctor_call = match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(m) => m.property.name == "constructor",
                Expression::ComputedMemberExpression(cm) => {
                    static_string_value(&cm.expression).as_deref() == Some("constructor")
                }
                _ => false,
            };
            if is_ctor_call {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    call.span,
                    "Calling `.constructor(...)` is forbidden in Premier modules (prevents dynamic `Function` construction)".into(),
                    None,
                );
            }
            // Only increment `in_step_depth` when the receiver is a verified durable `ctx` symbol (`<durableCtx>.step(...)`)!
            let is_verified_ctx_step = matches!(
                call.callee.get_inner_expression(),
                Expression::StaticMemberExpression(m)
                    if m.property.name == "step"
                        && matches!(
                            m.object.get_inner_expression(),
                            Expression::Identifier(id)
                                if id
                                    .reference_id
                                    .get()
                                    .and_then(|r| self.scoping.get_reference(r).symbol_id())
                                    .is_some_and(|s| self.durable_ctx_syms.contains(&s))
                        )
            );
            if is_verified_ctx_step {
                self.in_step_depth += 1;
                walk::walk_call_expression(self, call);
                self.in_step_depth -= 1;
            } else {
                walk::walk_call_expression(self, call);
            }
        }

        fn visit_import_expression(&mut self, it: &oxc_ast::ast::ImportExpression<'b>) {
            match static_string_value(&it.source) {
                Some(spec) => {
                    if is_forbidden_internal_specifier(&spec) || is_premier_package_specifier(&spec)
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            it.span,
                            format!(
                                "Dynamic import of Premier, internal, or non-canonical module `{spec}` is forbidden"
                            ),
                            None,
                        );
                    } else if let Some(target) = resolve_relative_ts_import(self.file, &spec)
                        && let Ok(canon) = std::fs::canonicalize(&target)
                        && self
                            .file_repo_exports
                            .get(&canon)
                            .is_some_and(|e| !e.is_empty())
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            it.span,
                            format!(
                                "Dynamic import of repository module `{spec}` is forbidden; use a static named import"
                            ),
                            None,
                        );
                    }
                }
                None => {
                    if self.has_any_repo_context || self.in_step_depth == 0 {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            it.span,
                            "Non-literal dynamic `import(...)` is forbidden at module scope and in modules with repositories".into(),
                            None,
                        );
                    }
                }
            }
            walk::walk_import_expression(self, it);
        }
    }
    let mut checker = DynRepoImportChecker {
        file,
        source,
        line_index,
        scoping,
        durable_ctx_syms,
        fn_var_syms: &fn_var_syms,
        builtin_var_syms: &builtin_var_syms,
        num_var_syms: &num_var_syms,
        const_strings: &const_strings,
        file_repo_exports,
        has_any_repo_context,
        in_step_depth: 0,
        class_depth: 0,
        allowed_process_env_spans: HashSet::new(),
        allowed_global_ident_spans: HashSet::new(),
        allowed_global_member_spans: HashSet::new(),
        allowed_builtin_ident_spans: HashSet::new(),
        allowed_reflect_ident_spans: HashSet::new(),
        allowed_gopd_spans: HashSet::new(),
        diagnostics,
    };
    checker.visit_program(program);
}

/// P1-A: Positive allowlist for `premier.repo(...)` / `defineRepository(...)` call positions:
/// only direct top-level `const x = premier.repo(...)`, `export const x = premier.repo(...)`,
/// `export default premier.repo(...)`, or standalone top-level `premier.repo(...);` statements are allowed.
/// Rejects factory functions (`mk()`), inline calls (`premier.repo(...).queries.q(...)`), and `let` reassignments!
fn collect_allowed_repo_def_call_spans(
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
fn collect_graph_repo_exports(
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

fn collect_repo_var_syms(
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

fn collect_durable_ctx_syms(program: &Program<'_>) -> HashSet<SymbolId> {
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

fn collect_durable_fn_syms(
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

struct RepoFileVisitor<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    aliases: &'a ImportedAliases,
    catalog: &'a SchemaCatalog,
    drizzle_tables: &'a HashMap<String, DrizzleTableInfo>,
    drizzle_table_syms: &'a HashMap<SymbolId, DrizzleTableInfo>,
    exported_name_counts: &'a HashMap<String, usize>,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    direct_repo_callee_spans: HashSet<(u32, u32)>,
    allowed_premier_ident_spans: HashSet<(u32, u32)>,
    allowed_premier_member_spans: HashSet<(u32, u32)>,
    repo_var_syms: HashSet<SymbolId>,
    durable_ctx_syms: HashSet<SymbolId>,
    durable_fn_syms: HashSet<SymbolId>,
    allowed_durable_ctx_spans: HashSet<(u32, u32)>,
    allowed_repo_var_spans: HashSet<(u32, u32)>,
    allowed_repo_def_call_spans: HashSet<(u32, u32)>,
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

enum HandlerBody<'a> {
    Arrow(&'a oxc_ast::ast::ArrowFunctionExpression<'a>),
    Func(&'a Function<'a>),
}

#[derive(Clone)]
enum SqlTemplatePart {
    Chunk(String),
    Param(usize),
}

#[derive(Clone)]
struct StaticSqlFrag {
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

struct RepoHandlerChecker<'a> {
    source: &'a str,
    line_index: &'a LineIndex,
    scoping: &'a Scoping,
    aliases: &'a ImportedAliases,
    catalog: &'a SchemaCatalog,
    drizzle_tables: &'a HashMap<String, DrizzleTableInfo>,
    drizzle_table_syms: &'a HashMap<SymbolId, DrizzleTableInfo>,
    exported_name_counts: &'a HashMap<String, usize>,
    diagnostics: &'a mut Vec<PremierDiagnostic>,
    mode: RepoMode,
    tenant_bound: bool,
    cell_global_tables: &'a HashSet<String>,
    has_column_contract: bool,
    ctx_symbol: Option<SymbolId>,
    ctx_name: String,
    tenant_symbols: HashSet<SymbolId>,
    const_sql_frags: HashMap<SymbolId, StaticSqlFrag>,
    any_sql_frag_syms: HashSet<SymbolId>,
    nested_fn_depth: usize,
    checked_drizzle_roots: HashSet<(u32, u32)>,
    allowed_ctx_ref_spans: HashSet<(u32, u32)>,
    allowed_ctx_sql_spans: HashSet<(u32, u32)>,
    allowed_ctx_db_spans: HashSet<(u32, u32)>,
    allowed_sql_ref_spans: HashSet<(u32, u32)>,
}

impl<'a> RepoHandlerChecker<'a> {
    fn mark_allowed_ctx_ident(&mut self, expr: &Expression<'_>) {
        if let Expression::Identifier(id) = expr.get_inner_expression()
            && self.is_ctx_ident(expr)
        {
            self.allowed_ctx_ref_spans
                .insert((id.span.start, id.span.end));
        }
    }

    fn mark_allowed_sql_tag_expr(&mut self, expr: &Expression<'_>) {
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
    fn ref_symbol(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
    }

    fn is_ctx_ident(&self, expr: &Expression<'_>) -> bool {
        let Expression::Identifier(id) = expr.get_inner_expression() else {
            return false;
        };
        if let Some(ctx_sym) = self.ctx_symbol {
            self.ref_symbol(id) == Some(ctx_sym)
        } else {
            !self.ctx_name.is_empty() && id.name.as_str() == self.ctx_name.as_str()
        }
    }

    fn is_ctx_member(&self, expr: &Expression<'_>, prop: &str) -> bool {
        matches!(
            expr.get_inner_expression(),
            Expression::StaticMemberExpression(m) if self.is_ctx_ident(&m.object) && m.property.name == prop
        )
    }

    fn is_tenant_id_expr(&self, expr: &Expression<'_>) -> bool {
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

    fn extract_sql_template(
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

    fn validate_parsed_sql(&mut self, sql: &str, tenant_params: &HashSet<usize>, span: Span) {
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

    fn check_drizzle_chain(&mut self, root_call: &CallExpression<'_>) {
        // Detect Drizzle relational query API (`ctx.db.query.<table>.findMany/findFirst(...)`)
        if let Expression::StaticMemberExpression(outer_m) = root_call.callee.get_inner_expression()
            && let Expression::StaticMemberExpression(tbl_m) = outer_m.object.get_inner_expression()
            && let Expression::StaticMemberExpression(query_m) = tbl_m.object.get_inner_expression()
            && query_m.property.name == "query"
            && self.is_ctx_member(&query_m.object, "db")
        {
            if let Expression::StaticMemberExpression(db_m) = query_m.object.get_inner_expression()
            {
                self.mark_allowed_ctx_ident(&db_m.object);
                self.allowed_ctx_db_spans
                    .insert((db_m.span.start, db_m.span.end));
            }
            if !self
                .checked_drizzle_roots
                .insert((root_call.span.start, root_call.span.end))
            {
                return;
            }
            let tbl_key = tbl_m.property.name.as_str();
            let phys = self
                .drizzle_tables
                .get(tbl_key)
                .map(|t| t.physical_table.clone())
                .unwrap_or_else(|| tbl_key.to_string());
            if self.tenant_bound && !self.cell_global_tables.contains(&phys.to_ascii_lowercase()) {
                // Fail closed: relational query builder `ctx.db.query.<tbl>.findMany(...)` must prove tenant isolation
                // and MUST NOT carry unscoped `with` relations or raw `sql` in `extras`!
                let ok = root_call
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .is_some_and(|arg| self.drizzle_relational_opts_prove_tenant(arg, tbl_key));
                if !ok {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E509",
                        root_call.span,
                        format!(
                            "Tenant-bound Drizzle relational query `ctx.db.query.{tbl_key}.{}` is missing provable `eq(..., ctx.tenantId)` isolation (or uses unverified `with`/`extras`)",
                            outer_m.property.name
                        ),
                        Some(
                            "Use `ctx.db.select().from(...).where(eq(tbl.tenantId, ctx.tenantId))` or a proven `where: (t, { eq }) => eq(t.tenantId, ctx.tenantId)` without unverified `with`/`extras`",
                        ),
                    );
                }
            }
            return;
        }

        // Walk from outermost call down the receiver chain to check if it roots at `<ctx>.db`
        let mut chain: Vec<(&str, &CallExpression<'_>)> = Vec::new();
        let mut cur: &Expression<'_> = root_call.callee.get_inner_expression();
        let mut current_call = root_call;
        let mut roots_at_db = false;
        let mut db_member_span: Option<(u32, u32)> = None;
        let mut db_ctx_span: Option<(u32, u32)> = None;

        while let Expression::StaticMemberExpression(m) = cur {
            chain.push((m.property.name.as_str(), current_call));
            if self.is_ctx_member(&m.object, "db") {
                roots_at_db = true;
                if let Expression::StaticMemberExpression(db_m) = m.object.get_inner_expression() {
                    db_member_span = Some((db_m.span.start, db_m.span.end));
                    if let Expression::Identifier(id) = db_m.object.get_inner_expression() {
                        db_ctx_span = Some((id.span.start, id.span.end));
                    }
                }
                break;
            }
            if let Expression::CallExpression(inner) = m.object.get_inner_expression() {
                current_call = inner;
                cur = inner.callee.get_inner_expression();
            } else {
                break;
            }
        }

        if !roots_at_db {
            return;
        }
        if let Some(s) = db_ctx_span {
            self.allowed_ctx_ref_spans.insert(s);
        }
        if let Some(s) = db_member_span {
            self.allowed_ctx_db_spans.insert(s);
        }

        for (_, c) in &chain {
            if !self
                .checked_drizzle_roots
                .insert((c.span.start, c.span.end))
            {
                return;
            }
        }

        chain.reverse();

        // P0-6(d): Reject split Drizzle chains (`const b = ctx.db.select()...; b.where(...).all()`)
        // and indirect `.call`/`.apply`/`.bind` on Drizzle builders!
        let last_method = chain.last().map(|(m, _)| *m).unwrap_or("");
        let is_terminal_method = matches!(
            last_method,
            "all" | "get" | "run" | "returning" | "execute" | "transaction" | "batch"
        );
        if !is_terminal_method {
            push_diag(
                self.diagnostics,
                self.source,
                self.line_index,
                DiagnosticSeverity::Error,
                "PREMIER_E507",
                root_call.span,
                format!(
                    "Drizzle query chain ending in `.{last_method}(...)` cannot be stored or split across statements; execute the complete chain directly with `.all()`, `.get()`, `.run()`, or `.returning()`"
                ),
                None,
            );
        }

        let mut is_write_chain = false;
        let mut is_insert_chain = false;
        let mut required_tables: Vec<(String, String, Option<DrizzleTableInfo>)> = Vec::new(); // (js_var_name, physical_table, verified_info)
        let mut join_scoped_tables: HashSet<String> = HashSet::new();
        let mut where_scoped_tables: HashSet<String> = HashSet::new();
        let mut join_eq_pairs: Vec<(String, String)> = Vec::new();
        let mut has_values_with_tenant = false;

        for (method, call) in &chain {
            if matches!(*method, "call" | "apply" | "bind") {
                push_diag(
                    self.diagnostics,
                    self.source,
                    self.line_index,
                    DiagnosticSeverity::Error,
                    "PREMIER_E507",
                    call.span,
                    format!(
                        "Indirect Drizzle invocation `.{method}(...)` is forbidden inside Premier repositories"
                    ),
                    None,
                );
                continue;
            }
            // P0-F: Fail closed on raw Drizzle `sql\`...\`` / `sql.raw(...)` anywhere inside a tenant-bound Drizzle chain!
            if self.tenant_bound {
                for arg in &call.arguments {
                    if let Some(e) = arg.as_expression()
                        && expr_contains_raw_sql_template(e)
                    {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            e.span(),
                            format!(
                                "Raw SQL template inside Drizzle `.{method}(...)` cannot be statically proven tenant-safe; use `ctx.sql` with `sql\\`...\\`` or Drizzle typed operators"
                            ),
                            None,
                        );
                    }
                }
            }

            match *method {
                "transaction" | "batch" => {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E510",
                        call.span,
                        format!(
                            "Drizzle `ctx.db.{method}(...)` is forbidden inside Premier repositories (Premier already wraps mutations in a single DO SQLite transactionSync)"
                        ),
                        Some(
                            "Execute queries directly on `ctx.db` or group multiple mutations with `ctx.mutateBatch`",
                        ),
                    );
                }
                "$dynamic" => {
                    if self.tenant_bound {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E507",
                            call.span,
                            "Drizzle `.$dynamic()` builder mutation cannot be statically verified for tenant isolation".into(),
                            None,
                        );
                    }
                }
                "insert" | "update" | "delete" => {
                    is_write_chain = true;
                    if *method == "insert" {
                        is_insert_chain = true;
                    }
                    if self.mode == RepoMode::Read {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E505",
                            call.span,
                            format!(
                                "Drizzle write `ctx.db.{method}(...)` is forbidden inside repository queries"
                            ),
                            Some("Move this write to `mutations`"),
                        );
                    }
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        match self.resolve_drizzle_table_arg(arg) {
                            Some(pair) => required_tables.push(pair),
                            None if self.tenant_bound => push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                format!(
                                    "Drizzle `.{method}(...)` target must be a static table identifier"
                                ),
                                None,
                            ),
                            None => {}
                        }
                    }
                }
                "from" => {
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        match self.resolve_drizzle_table_arg(arg) {
                            Some(pair) => required_tables.push(pair),
                            None if self.tenant_bound => push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                "Drizzle `.from(...)` target must be a static table identifier"
                                    .into(),
                                None,
                            ),
                            None => {}
                        }
                    }
                }
                "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin" => {
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        if let Some(pair) = self.resolve_drizzle_table_arg(arg) {
                            let joined_var = pair.0.clone();
                            required_tables.push(pair);
                            if let Some(on_arg) =
                                call.arguments.get(1).and_then(|a| a.as_expression())
                            {
                                let mut on_scoped = HashSet::new();
                                let mut on_pairs = Vec::new();
                                self.extract_drizzle_conjunctive_tenant_proof(
                                    on_arg,
                                    &mut on_scoped,
                                    &mut on_pairs,
                                    None,
                                    None,
                                    None,
                                );
                                if *method == "innerJoin" {
                                    join_scoped_tables.extend(on_scoped);
                                    join_eq_pairs.extend(on_pairs);
                                } else {
                                    if on_scoped.contains(&joined_var) {
                                        join_scoped_tables.insert(joined_var.clone());
                                    }
                                    for (a, b) in on_pairs {
                                        if a == joined_var || b == joined_var {
                                            join_eq_pairs.push((a, b));
                                        }
                                    }
                                }
                            }
                        } else if self.tenant_bound {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                format!(
                                    "Drizzle `.{method}(...)` target must be a statically verified `sqliteTable(...)` identifier"
                                ),
                                None,
                            );
                        }
                    }
                }
                "set" => {
                    let target_info = required_tables
                        .first()
                        .and_then(|(_, _, info)| info.as_ref());
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        let is_dynamic = self.check_drizzle_set_object(arg, target_info);
                        if is_dynamic && !self.has_column_contract {
                            push_diag(
                                self.diagnostics,
                                self.source,
                                self.line_index,
                                DiagnosticSeverity::Error,
                                "PREMIER_E507",
                                arg.span(),
                                "Dynamic Drizzle `.set(...)` object/spread requires an explicit `columns: { writes }` contract".into(),
                                Some("Pass an explicit object literal without spread or declare `columns: { writes: [...] }`"),
                            );
                        }
                    }
                }
                "onConflictDoUpdate" => {
                    let target_info = required_tables
                        .first()
                        .and_then(|(_, _, info)| info.as_ref());
                    let mut upsert_where_ok = false;
                    let mut upsert_has_opaque_prop = false;
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression())
                        && let Expression::ObjectExpression(obj) = arg.get_inner_expression()
                    {
                        for p in &obj.properties {
                            match p {
                                ObjectPropertyKind::ObjectProperty(op) => {
                                    match prop_key_name(&op.key).as_deref() {
                                        Some("set") => {
                                            let is_dynamic = self
                                                .check_drizzle_set_object(&op.value, target_info);
                                            if is_dynamic && !self.has_column_contract {
                                                push_diag(
                                                    self.diagnostics,
                                                    self.source,
                                                    self.line_index,
                                                    DiagnosticSeverity::Error,
                                                    "PREMIER_E507",
                                                    op.value.span(),
                                                    "Dynamic Drizzle `.onConflictDoUpdate({ set: ... })` requires an explicit `columns: { writes }` contract".into(),
                                                    None,
                                                );
                                            }
                                        }
                                        Some("where" | "setWhere") => {
                                            upsert_where_ok = false;
                                            let mut s = HashSet::new();
                                            let mut pairs = Vec::new();
                                            self.extract_drizzle_conjunctive_tenant_proof(
                                                &op.value, &mut s, &mut pairs, None, None, None,
                                            );
                                            if required_tables.iter().all(|(js_var, phys, _)| {
                                                self.cell_global_tables
                                                    .contains(&phys.to_ascii_lowercase())
                                                    || s.contains(js_var)
                                            }) && !s.is_empty()
                                            {
                                                upsert_where_ok = true;
                                            }
                                        }
                                        None => {
                                            upsert_has_opaque_prop = true;
                                        }
                                        _ => {}
                                    }
                                }
                                ObjectPropertyKind::SpreadProperty(_)
                                | ObjectPropertyKind::MethodProperty(_) => {
                                    upsert_has_opaque_prop = true;
                                }
                            }
                        }
                    } else {
                        upsert_has_opaque_prop = true;
                    }
                    if self.tenant_bound && (!upsert_where_ok || upsert_has_opaque_prop) {
                        push_diag(
                            self.diagnostics,
                            self.source,
                            self.line_index,
                            DiagnosticSeverity::Error,
                            "PREMIER_E509",
                            call.span,
                            "Tenant-bound Drizzle `.onConflictDoUpdate(...)` requires an inline object (no spreads/getters) with `where` / `setWhere: eq(tbl.tenantId, ctx.tenantId)` to prevent cross-tenant overwrites".into(),
                            None,
                        );
                    }
                }
                "where" => {
                    // P0-F: In Drizzle, calling `.where(...)` a second time REPLACES the first `.where(...)`!
                    where_scoped_tables.clear();
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        self.extract_drizzle_conjunctive_tenant_proof(
                            arg,
                            &mut where_scoped_tables,
                            &mut join_eq_pairs,
                            None,
                            None,
                            None,
                        );
                    }
                }
                "values" => {
                    let target_info = required_tables
                        .first()
                        .and_then(|(_, _, info)| info.as_ref());
                    if let Some(arg) = call.arguments.first().and_then(|a| a.as_expression()) {
                        has_values_with_tenant = self.drizzle_values_prove_tenant(arg, target_info);
                    }
                }
                _ => {}
            }
        }

        let mut scoped_js_tables: HashSet<String> = join_scoped_tables
            .union(&where_scoped_tables)
            .cloned()
            .collect();

        // Transitive propagation of `eq(a.tenantId, b.tenantId)`
        let mut changed = true;
        while changed {
            changed = false;
            for (a, b) in &join_eq_pairs {
                if scoped_js_tables.contains(a) && scoped_js_tables.insert(b.clone()) {
                    changed = true;
                }
                if scoped_js_tables.contains(b) && scoped_js_tables.insert(a.clone()) {
                    changed = true;
                }
            }
        }

        if self.tenant_bound {
            for (js_var, phys, _) in &required_tables {
                if self.cell_global_tables.contains(&phys.to_ascii_lowercase()) {
                    continue;
                }
                let ok = if is_insert_chain {
                    has_values_with_tenant
                } else {
                    scoped_js_tables.contains(js_var)
                };
                if !ok {
                    let verb = if is_insert_chain {
                        "INSERT .values({ tenantId: ctx.tenantId, ... })"
                    } else if is_write_chain {
                        "UPDATE/DELETE .where(eq(tbl.tenantId, ctx.tenantId))"
                    } else {
                        "SELECT .where(eq(tbl.tenantId, ctx.tenantId))"
                    };
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E509",
                        root_call.span,
                        format!(
                            "Tenant-bound Drizzle query on `{phys}` is missing provable tenant isolation in {verb}"
                        ),
                        Some(
                            "Use top-level conjunctive `eq(tbl.tenantId, ctx.tenantId)` or `and(eq(tbl.tenantId, ctx.tenantId), ...)`",
                        ),
                    );
                }
            }
        }
    }

    /// Resolve a Drizzle table identifier strictly by `oxc_semantic::SymbolId` (P0-C)!
    /// If `self.tenant_bound` is true, any unresolved/opaque table identifier (external package,
    /// handler parameter shadowing, factory call `mk("orders")`, dynamic `sqliteTable(nm, ...)`)
    /// returns `None` and FAILS CLOSED (`PREMIER_E507` / `PREMIER_E509`)!
    fn resolve_drizzle_table_info(
        &self,
        id: &oxc_ast::ast::IdentifierReference<'_>,
    ) -> Option<&DrizzleTableInfo> {
        // Round-5 P0 #2: NEVER fall back to unbound global name lookup!
        self.ref_symbol(id)
            .and_then(|sym| self.drizzle_table_syms.get(&sym))
    }

    /// Fix D (X8/X9) + P1-3 + P1-B: Resolve relational `ctx.db.query.<tbl_key>` ONLY when:
    ///   1. Exactly ONE export named `tbl_key` exists across the entire file + transitive import graph
    ///      (prevents an exported local decoy from overriding a spoofed `schema.ts` export!), AND
    ///   2. That unique table is a verified, untainted table in THIS file whose ORIGINAL export name
    ///      (NEVER a local import alias like `import { invoices as orders }`) equals `tbl_key`!
    fn is_drizzle_tenant_prop(&self, tbl_var: Option<&str>, prop: &str) -> bool {
        if let Some(tv) = tbl_var
            && self.exported_name_counts.get(tv).copied().unwrap_or(0) == 1
        {
            let matching: Vec<&DrizzleTableInfo> = self
                .drizzle_table_syms
                .values()
                .filter(|info| {
                    info.exported_or_imported && info.original_export_name.as_deref() == Some(tv)
                })
                .collect();
            if matching.len() == 1 {
                return Self::is_drizzle_tenant_prop_info(matching[0], prop);
            }
        }
        // Fail closed when tenant-bound: NEVER trust aliased, conflicted, tainted, or non-exported tables!
        if self.tenant_bound {
            return false;
        }
        matches!(prop, "tenantId" | "tenant_id")
    }

    fn is_drizzle_tenant_prop_info(info: &DrizzleTableInfo, prop: &str) -> bool {
        info.columns.iter().any(|(js_key, phys_col, _)| {
            js_key == prop && phys_col.eq_ignore_ascii_case("tenant_id")
        })
    }

    fn extract_drizzle_tenant_col_table(
        &self,
        expr: &Expression<'_>,
        rel_tbl_alias: Option<(&str, &str)>,
    ) -> Option<String> {
        let Expression::StaticMemberExpression(m) = expr.get_inner_expression() else {
            return None;
        };
        let prop = m.property.name.as_str();
        let Expression::Identifier(tbl_id) = m.object.get_inner_expression() else {
            return None;
        };
        if let Some((param_name, real_tbl_key)) = rel_tbl_alias
            && tbl_id.name == param_name
        {
            if self.is_drizzle_tenant_prop(Some(real_tbl_key), prop) {
                return Some(tbl_id.name.to_string());
            }
            return None;
        }
        // P0-C: Strict SymbolId resolution of the Drizzle table identifier!
        if let Some(info) = self.resolve_drizzle_table_info(tbl_id) {
            if Self::is_drizzle_tenant_prop_info(info, prop) {
                return Some(tbl_id.name.to_string());
            }
            return None;
        }
        None
    }

    /// Strict fail-closed Drizzle predicate parser: ONLY accepts top-level `eq(tbl.tenantId, ctx.tenantId)`
    /// or `and(..., eq(...), ...)` from genuine `drizzle-orm` imports (or relational callback ops) —
    /// NEVER `import { ne as eq }`, `or(...)`, `and(or(...))`, `obj.eq(...)`, or raw `sql`!
    #[allow(clippy::too_many_arguments)]
    fn extract_drizzle_conjunctive_tenant_proof(
        &self,
        expr: &Expression<'_>,
        scoped_tables: &mut HashSet<String>,
        eq_pairs: &mut Vec<(String, String)>,
        cb_eq_syms: Option<&HashSet<SymbolId>>,
        cb_and_syms: Option<&HashSet<SymbolId>>,
        rel_tbl_alias: Option<(&str, &str)>,
    ) {
        let Expression::CallExpression(call) = expr.get_inner_expression() else {
            return;
        };
        if self
            .aliases
            .is_drizzle_op(&call.callee, "and", Some(self.scoping), cb_and_syms)
        {
            for arg in &call.arguments {
                if let Some(e) = arg.as_expression() {
                    self.extract_drizzle_conjunctive_tenant_proof(
                        e,
                        scoped_tables,
                        eq_pairs,
                        cb_eq_syms,
                        cb_and_syms,
                        rel_tbl_alias,
                    );
                }
            }
        } else if self
            .aliases
            .is_drizzle_op(&call.callee, "eq", Some(self.scoping), cb_eq_syms)
        {
            if call.arguments.len() != 2 {
                return;
            }
            let Some(lhs) = call.arguments[0].as_expression() else {
                return;
            };
            let Some(rhs) = call.arguments[1].as_expression() else {
                return;
            };
            if let Some(tbl) = self.extract_drizzle_tenant_col_table(lhs, rel_tbl_alias)
                && self.is_tenant_id_expr(rhs)
            {
                scoped_tables.insert(tbl);
            } else if let Some(tbl) = self.extract_drizzle_tenant_col_table(rhs, rel_tbl_alias)
                && self.is_tenant_id_expr(lhs)
            {
                scoped_tables.insert(tbl);
            } else if let (Some(t1), Some(t2)) = (
                self.extract_drizzle_tenant_col_table(lhs, rel_tbl_alias),
                self.extract_drizzle_tenant_col_table(rhs, rel_tbl_alias),
            ) {
                eq_pairs.push((t1, t2));
            }
        }
    }

    fn drizzle_values_prove_tenant(
        &self,
        expr: &Expression<'_>,
        target_info: Option<&DrizzleTableInfo>,
    ) -> bool {
        match expr.get_inner_expression() {
            Expression::ObjectExpression(obj) => {
                // P0-6(a) + N4: Use the exact SymbolId-resolved DrizzleTableInfo (NEVER a name lookup!),
                // and reject spreads, getters, computed keys, and duplicate tenant keys!
                let mut tenant_ok: Option<bool> = None;
                for p in &obj.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(op) => {
                            let Some(k) = prop_key_name(&op.key) else {
                                return false;
                            };
                            let is_tenant = match target_info {
                                Some(info) => Self::is_drizzle_tenant_prop_info(info, &k),
                                None => {
                                    !self.tenant_bound
                                        && matches!(k.as_str(), "tenantId" | "tenant_id")
                                }
                            };
                            if is_tenant {
                                if tenant_ok.is_some() {
                                    // Duplicate tenantId key: later key overwrites earlier!
                                    return false;
                                }
                                tenant_ok = Some(self.is_tenant_id_expr(&op.value));
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(_)
                        | ObjectPropertyKind::MethodProperty(_) => {
                            return false;
                        }
                    }
                }
                tenant_ok == Some(true)
            }
            Expression::ArrayExpression(arr) => {
                !arr.elements.is_empty()
                    && arr.elements.iter().all(|el| {
                        el.as_expression()
                            .is_some_and(|e| self.drizzle_values_prove_tenant(e, target_info))
                    })
            }
            _ => false,
        }
    }

    fn check_drizzle_set_object(
        &mut self,
        arg: &Expression<'_>,
        target_info: Option<&DrizzleTableInfo>,
    ) -> bool {
        match arg.get_inner_expression() {
            Expression::ObjectExpression(obj) => {
                let mut is_dynamic = false;
                for p in &obj.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(op) => {
                            let key_name = prop_key_name(&op.key);
                            if key_name.is_none() {
                                is_dynamic = true;
                                if self.tenant_bound {
                                    push_diag(
                                        self.diagnostics,
                                        self.source,
                                        self.line_index,
                                        DiagnosticSeverity::Error,
                                        "PREMIER_E509",
                                        op.span,
                                        "Computed property keys in tenant-bound Drizzle `.set(...)` cannot be proven not to overwrite `tenantId`".into(),
                                        None,
                                    );
                                }
                            } else if self.tenant_bound
                                && key_name.as_deref().is_some_and(|k| match target_info {
                                    Some(info) => Self::is_drizzle_tenant_prop_info(info, k),
                                    None => matches!(k, "tenantId" | "tenant_id"),
                                })
                            {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E509",
                                    op.span,
                                    "Cannot overwrite `tenantId` / `tenant_id` in a tenant-bound Drizzle `.set(...)`".into(),
                                    None,
                                );
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(sp) => {
                            is_dynamic = true;
                            if self.tenant_bound {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E509",
                                    sp.span,
                                    "Spread in tenant-bound Drizzle `.set(...)` cannot be proven not to overwrite `tenantId`".into(),
                                    None,
                                );
                            }
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            is_dynamic = true;
                            if self.tenant_bound {
                                push_diag(
                                    self.diagnostics,
                                    self.source,
                                    self.line_index,
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E509",
                                    m.span,
                                    "Getter/method property in tenant-bound Drizzle `.set(...)` cannot be proven not to overwrite `tenantId`".into(),
                                    None,
                                );
                            }
                        }
                    }
                }
                is_dynamic
            }
            other => {
                if self.tenant_bound {
                    push_diag(
                        self.diagnostics,
                        self.source,
                        self.line_index,
                        DiagnosticSeverity::Error,
                        "PREMIER_E509",
                        other.span(),
                        "Non-literal object in tenant-bound Drizzle `.set(...)` cannot be proven not to overwrite `tenantId`".into(),
                        None,
                    );
                }
                true
            }
        }
    }

    fn drizzle_relational_opts_prove_tenant(&self, expr: &Expression<'_>, tbl_key: &str) -> bool {
        let Expression::ObjectExpression(obj) = expr.get_inner_expression() else {
            return false;
        };
        let mut where_ok = false;
        for p in &obj.properties {
            let ObjectPropertyKind::ObjectProperty(op) = p else {
                return false;
            };
            match prop_key_name(&op.key).as_deref() {
                // Fail closed on `with` (eager relation joins) and `extras` (raw sql expressions) on tenant-bound tables!
                Some("with" | "extras") => return false,
                Some("where") => {
                    if expr_contains_raw_sql_template(&op.value) {
                        return false;
                    }
                    let mut cb_eq_syms = HashSet::new();
                    let mut cb_and_syms = HashSet::new();
                    let mut rel_alias_name: Option<String> = None;
                    let where_expr = match op.value.get_inner_expression() {
                        Expression::ArrowFunctionExpression(a) => {
                            if let Some(p0) = a.params.items.first()
                                && let BindingPattern::BindingIdentifier(id) = &p0.pattern
                            {
                                rel_alias_name = Some(id.name.to_string());
                            }
                            if let Some(p1) = a.params.items.get(1)
                                && let BindingPattern::ObjectPattern(pat) = &p1.pattern
                            {
                                for prop in &pat.properties {
                                    let Some(k) = prop_key_name(&prop.key) else {
                                        continue;
                                    };
                                    if let BindingPattern::BindingIdentifier(id) = &prop.value
                                        && let Some(sym) = id.symbol_id.get()
                                    {
                                        if k == "eq" {
                                            cb_eq_syms.insert(sym);
                                        } else if k == "and" {
                                            cb_and_syms.insert(sym);
                                        }
                                    }
                                }
                            }
                            match &a.body {
                                oxc_ast::ast::ArrowFunctionBody::FunctionBody(_) => return false,
                                other => match other.as_expression() {
                                    Some(e) => e,
                                    None => return false,
                                },
                            }
                        }
                        other => other,
                    };
                    let mut scoped = HashSet::new();
                    let mut pairs = Vec::new();
                    let rel_pair = rel_alias_name.as_deref().map(|a| (a, tbl_key));
                    self.extract_drizzle_conjunctive_tenant_proof(
                        where_expr,
                        &mut scoped,
                        &mut pairs,
                        Some(&cb_eq_syms),
                        Some(&cb_and_syms),
                        rel_pair,
                    );
                    where_ok = !scoped.is_empty();
                }
                _ => {}
            }
        }
        where_ok
    }

    fn resolve_drizzle_table_arg(
        &self,
        expr: &Expression<'_>,
    ) -> Option<(String, String, Option<DrizzleTableInfo>)> {
        if let Expression::Identifier(id) = expr.get_inner_expression() {
            let js_var = id.name.to_string();
            if let Some(info) = self.resolve_drizzle_table_info(id) {
                return Some((js_var, info.physical_table.clone(), Some(info.clone())));
            }
            // P0-C: Fail closed when tenant-bound and the table identifier cannot be resolved to a verified `sqliteTable(...)`!
            if self.tenant_bound {
                return None;
            }
            return Some((js_var.clone(), js_var, None));
        }
        None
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

fn expr_contains_raw_sql_template(expr: &Expression<'_>) -> bool {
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
    fn expr_roots_at_ctx_db(&self, expr: &Expression<'_>) -> bool {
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

fn returns_promise_expr(expr: &Expression<'_>) -> bool {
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

fn prop_key_name(key: &PropertyKey<'_>) -> Option<String> {
    key.static_name().map(|k| k.display().to_string())
}

fn static_string_value(expr: &Expression<'_>) -> Option<String> {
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

fn check_sql_reserved_and_funcs(stmt: &SqlStatement) -> Result<(), (&'static str, String)> {
    struct Guard {
        err: Option<(&'static str, String)>,
    }
    impl Guard {
        fn check_name(&mut self, name: &ObjectName) -> ControlFlow<()> {
            if let Some(bad) = object_name_has_reserved(name) {
                self.err = Some((
                    "PREMIER_E303",
                    format!(
                        "Direct SQL access to reserved internal identifier `{bad}` is forbidden"
                    ),
                ));
                return ControlFlow::Break(());
            }
            let last = object_name_last(name);
            if is_pragma_tvf(&last) {
                self.err = Some((
                    "PREMIER_E506",
                    format!("SQLite pragma table-valued function `{last}` is forbidden in Premier"),
                ));
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        }
    }
    impl SqlVisitor for Guard {
        type Break = ();
        fn pre_visit_relation(&mut self, relation: &ObjectName) -> ControlFlow<()> {
            self.check_name(relation)
        }
        fn pre_visit_table_factor(&mut self, tf: &TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table { name, .. } = tf {
                return self.check_name(name);
            }
            ControlFlow::Continue(())
        }
        fn pre_visit_statement(&mut self, s: &SqlStatement) -> ControlFlow<()> {
            match s {
                SqlStatement::Insert(ins) => {
                    if let TableObject::TableName(n) = &ins.table {
                        self.check_name(n)?;
                    }
                }
                SqlStatement::CreateTable(ct) => {
                    self.check_name(&ct.name)?;
                    for col in &ct.columns {
                        for opt in &col.options {
                            if let sqlparser::ast::ColumnOption::ForeignKey(fk) = &opt.option {
                                self.check_name(&fk.foreign_table)?;
                            }
                        }
                    }
                    for c in &ct.constraints {
                        if let sqlparser::ast::TableConstraint::ForeignKey(fk) = c {
                            self.check_name(&fk.foreign_table)?;
                        }
                    }
                }
                SqlStatement::AlterTable(at) => {
                    self.check_name(&at.name)?;
                    for op in &at.operations {
                        match op {
                            AlterTableOperation::AddColumn { column_def, .. } => {
                                for opt in &column_def.options {
                                    if let sqlparser::ast::ColumnOption::ForeignKey(fk) =
                                        &opt.option
                                    {
                                        self.check_name(&fk.foreign_table)?;
                                    }
                                }
                            }
                            AlterTableOperation::AddConstraint {
                                constraint: sqlparser::ast::TableConstraint::ForeignKey(fk),
                                ..
                            } => {
                                self.check_name(&fk.foreign_table)?;
                            }
                            _ => {}
                        }
                    }
                }
                SqlStatement::CreateIndex(ci) => {
                    self.check_name(&ci.table_name)?;
                    if let Some(n) = &ci.name {
                        self.check_name(n)?;
                    }
                }
                SqlStatement::CreateView(cv) => self.check_name(&cv.name)?,
                SqlStatement::CreateTrigger(ct) => {
                    self.check_name(&ct.name)?;
                    self.check_name(&ct.table_name)?;
                }
                SqlStatement::Drop { names, .. } => {
                    for n in names {
                        self.check_name(n)?;
                    }
                }
                _ => {}
            }
            ControlFlow::Continue(())
        }
        fn pre_visit_expr(&mut self, expr: &SqlExpr) -> ControlFlow<()> {
            if matches!(
                expr,
                SqlExpr::BinaryOp {
                    op: BinaryOperator::Match,
                    ..
                }
            ) || matches!(expr, SqlExpr::Function(f) if object_name_last(&f.name) == "match")
            {
                self.err = Some((
                    "PREMIER_E518",
                    "Raw MATCH bypasses the search sanitizer. Use a registered search index".into(),
                ));
                return ControlFlow::Break(());
            }
            match expr {
                SqlExpr::Identifier(id) if is_reserved_internal_ident(&id.value) => {
                    self.err = Some((
                        "PREMIER_E303",
                        format!(
                            "Direct SQL access to reserved internal identifier `{}` is forbidden",
                            id.value
                        ),
                    ));
                    ControlFlow::Break(())
                }
                SqlExpr::CompoundIdentifier(ids) => {
                    for id in ids {
                        if is_reserved_internal_ident(&id.value) {
                            self.err = Some((
                                "PREMIER_E303",
                                format!(
                                    "Direct SQL access to reserved internal identifier `{}` is forbidden",
                                    id.value
                                ),
                            ));
                            return ControlFlow::Break(());
                        }
                    }
                    ControlFlow::Continue(())
                }
                SqlExpr::Function(f) => {
                    let fname = object_name_last(&f.name);
                    if fname == "load_extension" || is_pragma_tvf(&fname) {
                        self.err = Some((
                            "PREMIER_E506",
                            format!("SQLite function `{fname}` is forbidden in DO SQLite"),
                        ));
                        return ControlFlow::Break(());
                    }
                    self.check_name(&f.name)
                }
                _ => ControlFlow::Continue(()),
            }
        }
    }
    let mut g = Guard { err: None };
    let _ = stmt.visit(&mut g);
    if let Some(e) = g.err {
        return Err(e);
    }
    Ok(())
}

#[derive(Clone)]
enum ScopeCols {
    Known(HashSet<String>),
    Wildcard,
}

fn validate_stmt_schema(
    stmt: &SqlStatement,
    catalog: &SchemaCatalog,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    let check_catalog = !catalog.tables.is_empty() || !catalog.views.is_empty();
    match stmt {
        SqlStatement::Query(q) => {
            validate_query_schema(q, catalog, check_catalog, &HashMap::new(), out);
        }
        SqlStatement::Insert(ins) => {
            let tbl = match &ins.table {
                TableObject::TableName(n) => object_name_last(n),
                _ => return,
            };
            let mut scope: HashMap<String, ScopeCols> = HashMap::new();
            if check_catalog {
                match catalog.tables.get(&tbl) {
                    None => {
                        out.push((
                            DiagnosticSeverity::Error,
                            "PREMIER_E508",
                            format!("Unknown table `{tbl}` in INSERT statement (not found in migrations)"),
                        ));
                        return;
                    }
                    Some(cols) => {
                        for col in &ins.columns {
                            let cname = object_name_last(col);
                            if !cols.contains(&cname) {
                                out.push((
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E508",
                                    format!("Unknown column `{tbl}.{cname}` in INSERT statement"),
                                ));
                            }
                        }
                        scope.insert(tbl.clone(), ScopeCols::Known(cols.clone()));
                        scope.insert("excluded".to_string(), ScopeCols::Known(cols.clone()));
                    }
                }
            }
            if let Some(src) = &ins.source {
                validate_query_schema(src, catalog, check_catalog, &HashMap::new(), out);
            }
            if let Some(sqlparser::ast::OnInsert::OnConflict(oc)) = &ins.on
                && let sqlparser::ast::OnConflictAction::DoUpdate(du) = &oc.action
            {
                for assign in &du.assignments {
                    if check_catalog && let Some(cols) = catalog.tables.get(&tbl) {
                        for cname in assignment_target_columns(&assign.target) {
                            if !cols.contains(&cname) {
                                out.push((
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E508",
                                    format!(
                                        "Unknown column `{tbl}.{cname}` in ON CONFLICT DO UPDATE"
                                    ),
                                ));
                            }
                        }
                    }
                    if check_catalog {
                        validate_expr_columns(&assign.value, &scope, &HashSet::new(), catalog, out);
                    }
                }
                if let Some(sel) = &du.selection
                    && check_catalog
                {
                    validate_expr_columns(sel, &scope, &HashSet::new(), catalog, out);
                }
            }
            if let Some(ret) = &ins.returning {
                for item in ret {
                    validate_select_item(item, &scope, catalog, check_catalog, out);
                }
            }
        }
        SqlStatement::Update(upd) => {
            let mut scope: HashMap<String, ScopeCols> = HashMap::new();
            let mut target_tbl: Option<String> = None;
            if let TableFactor::Table { name, alias, .. } = &upd.table.relation {
                let tbl = object_name_last(name);
                target_tbl = Some(tbl.clone());
                let key = alias
                    .as_ref()
                    .map(|a| a.name.value.to_ascii_lowercase())
                    .unwrap_or_else(|| tbl.clone());
                if check_catalog {
                    match catalog.tables.get(&tbl) {
                        None => {
                            out.push((
                                DiagnosticSeverity::Error,
                                "PREMIER_E508",
                                format!("Unknown table `{tbl}` in UPDATE statement (not found in migrations)"),
                            ));
                            return;
                        }
                        Some(cols) => {
                            scope.insert(key, ScopeCols::Known(cols.clone()));
                        }
                    }
                }
            }
            if let Some(from) = &upd.from {
                let from_list = match from {
                    UpdateTableFromKind::BeforeSet(v) | UpdateTableFromKind::AfterSet(v) => v,
                };
                for twj in from_list {
                    register_table_factor(
                        &twj.relation,
                        catalog,
                        check_catalog,
                        &HashMap::new(),
                        &mut scope,
                        out,
                    );
                    for join in &twj.joins {
                        register_table_factor(
                            &join.relation,
                            catalog,
                            check_catalog,
                            &HashMap::new(),
                            &mut scope,
                            out,
                        );
                    }
                }
            }
            if let Some(ref tbl) = target_tbl
                && check_catalog
                && let Some(cols) = catalog.tables.get(tbl)
            {
                for assign in &upd.assignments {
                    for cname in assignment_target_columns(&assign.target) {
                        if !cols.contains(&cname) {
                            out.push((
                                DiagnosticSeverity::Error,
                                "PREMIER_E508",
                                format!("Unknown column `{tbl}.{cname}` in UPDATE SET"),
                            ));
                        }
                    }
                    validate_expr_columns(&assign.value, &scope, &HashSet::new(), catalog, out);
                }
            }
            if let Some(sel) = &upd.selection
                && check_catalog
            {
                validate_expr_columns(sel, &scope, &HashSet::new(), catalog, out);
            }
            if let Some(ret) = &upd.returning {
                for item in ret {
                    validate_select_item(item, &scope, catalog, check_catalog, out);
                }
            }
        }
        SqlStatement::Delete(del) => {
            let mut scope: HashMap<String, ScopeCols> = HashMap::new();
            let from_tables = match &del.from {
                sqlparser::ast::FromTable::WithFromKeyword(t)
                | sqlparser::ast::FromTable::WithoutKeyword(t) => t,
            };
            for twj in from_tables {
                if let TableFactor::Table { name, alias, .. } = &twj.relation {
                    let tbl = object_name_last(name);
                    let key = alias
                        .as_ref()
                        .map(|a| a.name.value.to_ascii_lowercase())
                        .unwrap_or_else(|| tbl.clone());
                    if check_catalog {
                        match catalog.tables.get(&tbl) {
                            None => {
                                out.push((
                                    DiagnosticSeverity::Error,
                                    "PREMIER_E508",
                                    format!("Unknown table `{tbl}` in DELETE statement (not found in migrations)"),
                                ));
                            }
                            Some(cols) => {
                                scope.insert(key, ScopeCols::Known(cols.clone()));
                            }
                        }
                    }
                }
            }
            if let Some(sel) = &del.selection
                && check_catalog
                && !scope.is_empty()
            {
                validate_expr_columns(sel, &scope, &HashSet::new(), catalog, out);
            }
            if let Some(ret) = &del.returning {
                for item in ret {
                    validate_select_item(item, &scope, catalog, check_catalog, out);
                }
            }
        }
        _ => {}
    }
}

fn assignment_target_columns(target: &AssignmentTarget) -> Vec<String> {
    match target {
        AssignmentTarget::ColumnName(cn) => vec![object_name_last(cn)],
        AssignmentTarget::Tuple(cols) => cols.iter().map(object_name_last).collect(),
    }
}

fn validate_query_schema(
    query: &SqlQuery,
    catalog: &SchemaCatalog,
    check_catalog: bool,
    outer_ctes: &HashMap<String, ScopeCols>,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    let mut ctes = outer_ctes.clone();
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            let cte_name = cte.alias.name.value.to_ascii_lowercase();
            let cols = if !cte.alias.columns.is_empty() {
                ScopeCols::Known(
                    cte.alias
                        .columns
                        .iter()
                        .map(|c| c.name.value.to_ascii_lowercase())
                        .collect(),
                )
            } else {
                ScopeCols::Wildcard
            };
            ctes.insert(cte_name, cols);
            validate_query_schema(&cte.query, catalog, check_catalog, &ctes, out);
        }
    }
    validate_set_expr(&query.body, catalog, check_catalog, &ctes, out);
}

fn validate_set_expr(
    body: &SetExpr,
    catalog: &SchemaCatalog,
    check_catalog: bool,
    ctes: &HashMap<String, ScopeCols>,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    match body {
        SetExpr::Select(sel) => validate_select_schema(sel, catalog, check_catalog, ctes, out),
        SetExpr::Query(q) => validate_query_schema(q, catalog, check_catalog, ctes, out),
        SetExpr::Insert(s) | SetExpr::Update(s) | SetExpr::Delete(s) => {
            validate_stmt_schema(s, catalog, out);
        }
        SetExpr::SetOperation { left, right, .. } => {
            validate_set_expr(left, catalog, check_catalog, ctes, out);
            validate_set_expr(right, catalog, check_catalog, ctes, out);
        }
        _ => {}
    }
}

fn validate_select_schema(
    sel: &Select,
    catalog: &SchemaCatalog,
    check_catalog: bool,
    ctes: &HashMap<String, ScopeCols>,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    let mut scope: HashMap<String, ScopeCols> = HashMap::new();
    for twj in &sel.from {
        register_table_factor(&twj.relation, catalog, check_catalog, ctes, &mut scope, out);
        for join in &twj.joins {
            register_table_factor(
                &join.relation,
                catalog,
                check_catalog,
                ctes,
                &mut scope,
                out,
            );
        }
    }

    let mut select_aliases: HashSet<String> = HashSet::new();
    for item in &sel.projection {
        if let SelectItem::ExprWithAlias { alias, .. } = item {
            select_aliases.insert(alias.value.to_ascii_lowercase());
        }
        validate_select_item(item, &scope, catalog, check_catalog, out);
    }

    if check_catalog && !scope.is_empty() {
        for twj in &sel.from {
            for join in &twj.joins {
                match &join.join_operator {
                    JoinOperator::Join(JoinConstraint::On(e))
                    | JoinOperator::Inner(JoinConstraint::On(e))
                    | JoinOperator::Left(JoinConstraint::On(e))
                    | JoinOperator::LeftOuter(JoinConstraint::On(e))
                    | JoinOperator::Right(JoinConstraint::On(e))
                    | JoinOperator::RightOuter(JoinConstraint::On(e))
                    | JoinOperator::FullOuter(JoinConstraint::On(e)) => {
                        validate_expr_columns(e, &scope, &HashSet::new(), catalog, out);
                    }
                    _ => {}
                }
            }
        }
        if let Some(w) = &sel.selection {
            validate_expr_columns(w, &scope, &HashSet::new(), catalog, out);
        }
        if let GroupByExpr::Expressions(exprs, _) = &sel.group_by {
            for e in exprs {
                validate_expr_columns(e, &scope, &select_aliases, catalog, out);
            }
        }
        if let Some(h) = &sel.having {
            validate_expr_columns(h, &scope, &select_aliases, catalog, out);
        }
    }
}

fn register_table_factor(
    tf: &TableFactor,
    catalog: &SchemaCatalog,
    check_catalog: bool,
    ctes: &HashMap<String, ScopeCols>,
    scope: &mut HashMap<String, ScopeCols>,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    match tf {
        TableFactor::Table { name, alias, .. } => {
            let tbl = object_name_last(name);
            let key = alias
                .as_ref()
                .map(|a| a.name.value.to_ascii_lowercase())
                .unwrap_or_else(|| tbl.clone());
            if matches!(tbl.as_str(), "json_each" | "json_tree" | "generate_series") {
                scope.insert(key, ScopeCols::Wildcard);
                return;
            }
            if let Some(cte_cols) = ctes.get(&tbl) {
                scope.insert(key, cte_cols.clone());
                return;
            }
            if let Some(vcols) = catalog.views.get(&tbl) {
                scope.insert(
                    key,
                    if vcols.is_empty() {
                        ScopeCols::Wildcard
                    } else {
                        ScopeCols::Known(vcols.clone())
                    },
                );
                return;
            }
            if check_catalog {
                match catalog.tables.get(&tbl) {
                    Some(cols) => {
                        scope.insert(key, ScopeCols::Known(cols.clone()));
                    }
                    None => {
                        out.push((
                            DiagnosticSeverity::Error,
                            "PREMIER_E508",
                            format!("Unknown table `{tbl}` in SQL query (not found in migrations)"),
                        ));
                    }
                }
            }
        }
        TableFactor::Derived {
            subquery, alias, ..
        } => {
            validate_query_schema(subquery, catalog, check_catalog, ctes, out);
            let key = alias
                .as_ref()
                .map(|a| a.name.value.to_ascii_lowercase())
                .unwrap_or_else(|| "__subquery".to_string());
            scope.insert(key, ScopeCols::Wildcard);
        }
        _ => {}
    }
}

fn validate_select_item(
    item: &SelectItem,
    scope: &HashMap<String, ScopeCols>,
    catalog: &SchemaCatalog,
    check_catalog: bool,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    match item {
        SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(_, _) => {
            out.push((
                DiagnosticSeverity::Warning,
                "PREMIER_W301",
                "Avoid `SELECT *` in repository queries; project explicit columns to keep replay frames stable across schema migrations".into(),
            ));
        }
        SelectItem::UnnamedExpr(e)
        | SelectItem::ExprWithAlias { expr: e, .. }
        | SelectItem::ExprWithAliases { expr: e, .. } => {
            if check_catalog && !scope.is_empty() {
                validate_expr_columns(e, scope, &HashSet::new(), catalog, out);
            }
        }
    }
}

fn validate_expr_columns(
    expr: &SqlExpr,
    scope: &HashMap<String, ScopeCols>,
    select_aliases: &HashSet<String>,
    catalog: &SchemaCatalog,
    out: &mut Vec<(DiagnosticSeverity, &'static str, String)>,
) {
    match expr {
        SqlExpr::Identifier(id) => {
            let col = id.value.to_ascii_lowercase();
            if matches!(
                col.as_str(),
                "rowid"
                    | "_rowid_"
                    | "oid"
                    | "true"
                    | "false"
                    | "null"
                    | "current_timestamp"
                    | "current_date"
                    | "current_time"
            ) || select_aliases.contains(&col)
            {
                return;
            }
            let has_wildcard = scope.values().any(|s| matches!(s, ScopeCols::Wildcard));
            let mut matches = 0usize;
            for (k, s) in scope {
                // In SQLite `ON CONFLICT DO UPDATE ... WHERE`, unqualified columns refer to the target table, NEVER `excluded`.
                if k == "excluded" {
                    continue;
                }
                if let ScopeCols::Known(cols) = s
                    && cols.contains(&col)
                {
                    matches += 1;
                }
            }
            if matches == 0 && !has_wildcard {
                out.push((
                    DiagnosticSeverity::Error,
                    "PREMIER_E508",
                    format!("Unknown column `{}` in SQL query", id.value),
                ));
            } else if matches > 1 {
                out.push((
                    DiagnosticSeverity::Error,
                    "PREMIER_E508",
                    format!(
                        "Ambiguous column `{}` across joined tables (qualify with table alias)",
                        id.value
                    ),
                ));
            }
        }
        SqlExpr::CompoundIdentifier(ids) if ids.len() >= 2 => {
            let qual = ids[ids.len() - 2].value.to_ascii_lowercase();
            let col = ids[ids.len() - 1].value.to_ascii_lowercase();
            if matches!(col.as_str(), "rowid" | "_rowid_" | "oid") {
                return;
            }
            match scope.get(&qual) {
                Some(ScopeCols::Known(cols)) => {
                    if !cols.contains(&col) {
                        out.push((
                            DiagnosticSeverity::Error,
                            "PREMIER_E508",
                            format!("Unknown column `{qual}.{col}` in SQL query"),
                        ));
                    }
                }
                Some(ScopeCols::Wildcard) => {}
                None => {
                    out.push((
                        DiagnosticSeverity::Error,
                        "PREMIER_E508",
                        format!("Unknown table alias `{qual}` in column reference `{qual}.{col}`"),
                    ));
                }
            }
        }
        SqlExpr::BinaryOp { left, right, .. } => {
            validate_expr_columns(left, scope, select_aliases, catalog, out);
            validate_expr_columns(right, scope, select_aliases, catalog, out);
        }
        SqlExpr::UnaryOp { expr: inner, .. }
        | SqlExpr::Nested(inner)
        | SqlExpr::IsNull(inner)
        | SqlExpr::IsNotNull(inner)
        | SqlExpr::Cast { expr: inner, .. } => {
            validate_expr_columns(inner, scope, select_aliases, catalog, out);
        }
        SqlExpr::Between {
            expr: e, low, high, ..
        } => {
            validate_expr_columns(e, scope, select_aliases, catalog, out);
            validate_expr_columns(low, scope, select_aliases, catalog, out);
            validate_expr_columns(high, scope, select_aliases, catalog, out);
        }
        SqlExpr::Subquery(q) | SqlExpr::Exists { subquery: q, .. } => {
            validate_query_schema(q, catalog, true, &HashMap::new(), out);
        }
        SqlExpr::Case {
            operand,
            conditions,
            else_result,
            ..
        } => {
            if let Some(op) = operand {
                validate_expr_columns(op, scope, select_aliases, catalog, out);
            }
            for cw in conditions {
                validate_expr_columns(&cw.condition, scope, select_aliases, catalog, out);
                validate_expr_columns(&cw.result, scope, select_aliases, catalog, out);
            }
            if let Some(er) = else_result {
                validate_expr_columns(er, scope, select_aliases, catalog, out);
            }
        }
        SqlExpr::Function(f) => {
            if let FunctionArguments::List(arg_list) = &f.args {
                for arg in &arg_list.args {
                    if let sqlparser::ast::FunctionArg::Unnamed(
                        sqlparser::ast::FunctionArgExpr::Expr(e),
                    )
                    | sqlparser::ast::FunctionArg::Named {
                        arg: sqlparser::ast::FunctionArgExpr::Expr(e),
                        ..
                    } = arg
                    {
                        validate_expr_columns(e, scope, select_aliases, catalog, out);
                    }
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Recursive Tenant-Bound SQL Proof (`PREMIER_E509`)
// ---------------------------------------------------------------------------

fn is_tenant_placeholder(expr: &SqlExpr, tenant_params: &HashSet<usize>) -> bool {
    match expr {
        SqlExpr::Nested(inner) => is_tenant_placeholder(inner, tenant_params),
        SqlExpr::Value(v) => match &v.value {
            Value::Placeholder(p) => {
                if let Some(num_str) = p.strip_prefix('?') {
                    if num_str.is_empty() {
                        false // bare `?` is ambiguous unless statically numbered
                    } else if let Ok(n) = num_str.parse::<usize>() {
                        tenant_params.contains(&n)
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            _ => false,
        },
        _ => false,
    }
}

fn extract_tenant_col_ref(expr: &SqlExpr) -> Option<Option<String>> {
    match expr {
        SqlExpr::Nested(inner) => extract_tenant_col_ref(inner),
        SqlExpr::Identifier(id) if id.value.eq_ignore_ascii_case("tenant_id") => Some(None),
        SqlExpr::CompoundIdentifier(ids)
            if ids.len() >= 2 && ids.last()?.value.eq_ignore_ascii_case("tenant_id") =>
        {
            Some(Some(ids[ids.len() - 2].value.to_ascii_lowercase()))
        }
        _ => None,
    }
}

fn collect_and_conjuncts<'a>(expr: &'a SqlExpr, out: &mut Vec<&'a SqlExpr>) {
    match expr {
        SqlExpr::Nested(inner) => collect_and_conjuncts(inner, out),
        SqlExpr::BinaryOp {
            left,
            op: BinaryOperator::And,
            right,
        } => {
            collect_and_conjuncts(left, out);
            collect_and_conjuncts(right, out);
        }
        other => out.push(other),
    }
}

/// Walk ANY `SqlExpr` (including scalar subqueries, `IN (SELECT ...)`, `EXISTS (SELECT ...)`, `CASE`, `HAVING`,
/// `UPDATE SET`, `RETURNING`) and prove EVERY nested `SqlQuery` is tenant-bound!
fn check_expr_subqueries_tenant_bound(
    expr: &SqlExpr,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    ctes: &HashSet<String>,
) -> Result<(), String> {
    struct SubqueryTenantGuard<'a> {
        tenant_params: &'a HashSet<usize>,
        cell_global_tables: &'a HashSet<String>,
        catalog: &'a SchemaCatalog,
        ctes: &'a HashSet<String>,
        err: Option<String>,
    }
    impl<'a> SqlVisitor for SubqueryTenantGuard<'a> {
        type Break = ();
        fn pre_visit_query(&mut self, query: &SqlQuery) -> ControlFlow<()> {
            if let Err(e) = check_query_tenant_bound(
                query,
                self.tenant_params,
                self.cell_global_tables,
                self.catalog,
                self.ctes,
            ) {
                self.err = Some(e);
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        }
    }
    let mut g = SubqueryTenantGuard {
        tenant_params,
        cell_global_tables,
        catalog,
        ctes,
        err: None,
    };
    let _ = expr.visit(&mut g);
    if let Some(e) = g.err {
        return Err(e);
    }
    Ok(())
}

fn check_where_scopes_tables(
    tables: &[(String, String)],
    where_expr: Option<&SqlExpr>,
    inner_join_conjuncts: &[&SqlExpr],
    right_only_join_conjuncts: &[(String, &SqlExpr)],
    using_tenant_pairs: &[(String, String)],
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
) -> Result<HashSet<String>, String> {
    let required: Vec<&(String, String)> = tables
        .iter()
        .filter(|(phys, _)| !cell_global_tables.contains(phys))
        .collect();
    if required.is_empty() {
        return Ok(HashSet::new());
    }
    let mut conjuncts: Vec<&SqlExpr> = Vec::new();
    if let Some(w) = where_expr {
        collect_and_conjuncts(w, &mut conjuncts);
    }
    for e in inner_join_conjuncts {
        collect_and_conjuncts(e, &mut conjuncts);
    }

    let mut scoped_aliases: HashSet<String> = HashSet::new();
    let mut unqualified_scoped = false;
    let mut eq_pairs: Vec<(String, String)> = using_tenant_pairs.to_vec();

    for c in conjuncts {
        let eq_sides: Option<(&SqlExpr, &SqlExpr)> = match c {
            SqlExpr::BinaryOp {
                left,
                op: BinaryOperator::Eq | BinaryOperator::Is | BinaryOperator::Spaceship,
                right,
            } => Some((left, right)),
            SqlExpr::IsNotDistinctFrom(left, right) => Some((left, right)),
            _ => None,
        };
        if let Some((left, right)) = eq_sides {
            if let Some(col_qual) = extract_tenant_col_ref(left)
                && is_tenant_placeholder(right, tenant_params)
            {
                match col_qual {
                    Some(a) => {
                        scoped_aliases.insert(a);
                    }
                    None => unqualified_scoped = true,
                }
            } else if let Some(col_qual) = extract_tenant_col_ref(right)
                && is_tenant_placeholder(left, tenant_params)
            {
                match col_qual {
                    Some(a) => {
                        scoped_aliases.insert(a);
                    }
                    None => unqualified_scoped = true,
                }
            } else if let (Some(Some(a)), Some(Some(b))) =
                (extract_tenant_col_ref(left), extract_tenant_col_ref(right))
            {
                eq_pairs.push((a, b));
            }
        }
    }

    if unqualified_scoped && tables.len() == 1 {
        scoped_aliases.insert(tables[0].1.clone());
    }

    // LEFT JOIN ON clauses can scope ONLY the right-side joined table (either `r.tenant_id = ?k` or `r.tenant_id = l.tenant_id` once `l` is scoped!)
    let mut right_only_links: Vec<(String, String)> = Vec::new(); // (target_right_alias, source_left_alias)
    for (right_alias, on_expr) in right_only_join_conjuncts {
        let mut r_conjs = Vec::new();
        collect_and_conjuncts(on_expr, &mut r_conjs);
        for c in r_conjs {
            if let SqlExpr::BinaryOp {
                left,
                op: BinaryOperator::Eq | BinaryOperator::Is | BinaryOperator::Spaceship,
                right,
            } = c
            {
                if let Some(Some(a)) = extract_tenant_col_ref(left)
                    && a == *right_alias
                    && is_tenant_placeholder(right, tenant_params)
                {
                    scoped_aliases.insert(right_alias.clone());
                } else if let Some(Some(a)) = extract_tenant_col_ref(right)
                    && a == *right_alias
                    && is_tenant_placeholder(left, tenant_params)
                {
                    scoped_aliases.insert(right_alias.clone());
                } else if let (Some(Some(a)), Some(Some(b))) =
                    (extract_tenant_col_ref(left), extract_tenant_col_ref(right))
                {
                    if a == *right_alias {
                        right_only_links.push((right_alias.clone(), b));
                    } else if b == *right_alias {
                        right_only_links.push((right_alias.clone(), a));
                    }
                }
            }
        }
    }

    // Fixed-point propagation of tenant scoping
    let mut changed = true;
    while changed {
        changed = false;
        for (a, b) in &eq_pairs {
            if scoped_aliases.contains(a) && scoped_aliases.insert(b.clone()) {
                changed = true;
            }
            if scoped_aliases.contains(b) && scoped_aliases.insert(a.clone()) {
                changed = true;
            }
        }
        for (target_right, source_left) in &right_only_links {
            if scoped_aliases.contains(source_left) && scoped_aliases.insert(target_right.clone()) {
                changed = true;
            }
        }
    }

    for (phys, alias) in required {
        if !scoped_aliases.contains(alias) {
            return Err(format!(
                "Tenant-bound SQL query on table `{phys}` is missing top-level conjunctive `tenant_id = ${{ctx.tenantId}}` predicate"
            ));
        }
    }
    Ok(scoped_aliases)
}

fn check_stmt_tenant_bound(
    stmt: &SqlStatement,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    ctes: &HashSet<String>,
) -> Result<(), String> {
    match stmt {
        SqlStatement::Query(q) => {
            check_query_tenant_bound(q, tenant_params, cell_global_tables, catalog, ctes)
        }
        SqlStatement::Update(upd) => {
            let mut tables = Vec::new();
            let mut inner_joins: Vec<&SqlExpr> = Vec::new();
            let mut right_joins: Vec<(String, &SqlExpr)> = Vec::new();
            let mut using_pairs: Vec<(String, String)> = Vec::new();
            let mut target_phys: Option<String> = None;

            if let TableFactor::Table { name, alias, .. } = &upd.table.relation {
                let phys = object_name_last(name);
                target_phys = Some(phys.clone());
                let al = alias
                    .as_ref()
                    .map(|a| a.name.value.to_ascii_lowercase())
                    .unwrap_or_else(|| phys.clone());
                // P0-A: SQLite UPDATE NEVER targets a CTE — ALWAYS require tenant scoping on the physical table!
                tables.push((phys, al));
            }
            // Include `UPDATE ... FROM ...` tables (SQLite >= 3.33)
            if let Some(from) = &upd.from {
                let from_list = match from {
                    UpdateTableFromKind::BeforeSet(v) | UpdateTableFromKind::AfterSet(v) => v,
                };
                for twj in from_list {
                    collect_twj_tables(
                        twj,
                        ctes,
                        &mut tables,
                        &mut inner_joins,
                        &mut right_joins,
                        &mut using_pairs,
                        tenant_params,
                        cell_global_tables,
                        catalog,
                    )?;
                }
            }
            // Reject ANY assignment targeting `tenant_id` on a non-global table, AND check subqueries in SET RHS!
            let target_is_tenant_bound = target_phys
                .as_ref()
                .is_some_and(|p| !cell_global_tables.contains(p));
            // P0-7: `UPDATE OR REPLACE` can silently delete another tenant's conflicting row!
            if target_is_tenant_bound
                && matches!(upd.or, Some(sqlparser::ast::SqliteOnConflict::Replace))
            {
                return Err(format!(
                    "Tenant-bound UPDATE OR REPLACE on `{}` can silently delete another tenant's row on key conflict",
                    target_phys.as_deref().unwrap_or("")
                ));
            }
            for assign in &upd.assignments {
                if target_is_tenant_bound {
                    for col in assignment_target_columns(&assign.target) {
                        if col == "tenant_id" {
                            return Err(format!(
                                "Tenant-bound UPDATE on `{}` cannot overwrite `tenant_id`",
                                target_phys.as_deref().unwrap_or("")
                            ));
                        }
                    }
                }
                check_expr_subqueries_tenant_bound(
                    &assign.value,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            if let Some(sel) = &upd.selection {
                check_expr_subqueries_tenant_bound(
                    sel,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            if let Some(ret) = &upd.returning {
                for item in ret {
                    check_select_item_subqueries(
                        item,
                        tenant_params,
                        cell_global_tables,
                        catalog,
                        ctes,
                    )?;
                }
            }
            check_where_scopes_tables(
                &tables,
                upd.selection.as_ref(),
                &inner_joins,
                &right_joins,
                &using_pairs,
                tenant_params,
                cell_global_tables,
            )?;
            Ok(())
        }
        SqlStatement::Delete(del) => {
            let mut tables = Vec::new();
            let from_tables = match &del.from {
                sqlparser::ast::FromTable::WithFromKeyword(t)
                | sqlparser::ast::FromTable::WithoutKeyword(t) => t,
            };
            for twj in from_tables {
                if let TableFactor::Table { name, alias, .. } = &twj.relation {
                    let phys = object_name_last(name);
                    let al = alias
                        .as_ref()
                        .map(|a| a.name.value.to_ascii_lowercase())
                        .unwrap_or_else(|| phys.clone());
                    // P0-A: SQLite DELETE NEVER targets a CTE — ALWAYS require tenant scoping on the physical table!
                    tables.push((phys, al));
                }
            }
            if let Some(sel) = &del.selection {
                check_expr_subqueries_tenant_bound(
                    sel,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            if let Some(ret) = &del.returning {
                for item in ret {
                    check_select_item_subqueries(
                        item,
                        tenant_params,
                        cell_global_tables,
                        catalog,
                        ctes,
                    )?;
                }
            }
            check_where_scopes_tables(
                &tables,
                del.selection.as_ref(),
                &[],
                &[],
                &[],
                tenant_params,
                cell_global_tables,
            )?;
            Ok(())
        }
        SqlStatement::Insert(ins) => {
            let phys = match &ins.table {
                TableObject::TableName(n) => object_name_last(n),
                _ => return Ok(()),
            };
            let is_global = cell_global_tables.contains(&phys);
            let tid_pos = ins
                .columns
                .iter()
                .position(|c| object_name_last(c) == "tenant_id");
            if !is_global {
                // P0-7: `REPLACE INTO` / `INSERT OR REPLACE` deletes a conflicting PK row belonging to ANY tenant!
                if ins.replace_into
                    || matches!(ins.or, Some(sqlparser::ast::SqliteOnConflict::Replace))
                {
                    return Err(format!(
                        "Tenant-bound REPLACE / INSERT OR REPLACE into `{phys}` can silently delete another tenant's row on key conflict; use `INSERT ... ON CONFLICT DO UPDATE ... WHERE {phys}.tenant_id = ${{ctx.tenantId}}`"
                    ));
                }
                if tid_pos.is_none() {
                    return Err(format!(
                        "Tenant-bound INSERT into `{phys}` must explicitly list `tenant_id` bound to `${{ctx.tenantId}}`"
                    ));
                }
                let pos = tid_pos.unwrap();
                let Some(src) = &ins.source else {
                    return Err(format!(
                        "Tenant-bound INSERT into `{phys}` must bind `tenant_id` to `${{ctx.tenantId}}`"
                    ));
                };
                match &*src.body {
                    SetExpr::Values(Values { rows, .. }) => {
                        if rows.is_empty() {
                            return Err(format!(
                                "Tenant-bound INSERT into `{phys}` has empty VALUES"
                            ));
                        }
                        for row in rows {
                            for expr in row.iter() {
                                check_expr_subqueries_tenant_bound(
                                    expr,
                                    tenant_params,
                                    cell_global_tables,
                                    catalog,
                                    ctes,
                                )?;
                            }
                            let Some(val_expr) = row.get(pos) else {
                                return Err(format!(
                                    "Tenant-bound INSERT into `{phys}` row is missing `tenant_id` value"
                                ));
                            };
                            if !is_tenant_placeholder(val_expr, tenant_params) {
                                return Err(format!(
                                    "Tenant-bound INSERT into `{phys}` must bind `tenant_id` directly to `${{ctx.tenantId}}`"
                                ));
                            }
                        }
                    }
                    _ => {
                        // `INSERT INTO tbl (..., tenant_id, ...) SELECT ...`:
                        // 1. Source query must be tenant-bound!
                        check_query_tenant_bound(
                            src,
                            tenant_params,
                            cell_global_tables,
                            catalog,
                            ctes,
                        )?;
                        // 2. Projected expression at `pos` in EVERY SELECT branch MUST be `<tenant_param>`!
                        check_insert_select_tenant_projection(
                            &src.body,
                            pos,
                            tenant_params,
                            &phys,
                        )?;
                    }
                }
                // `ON CONFLICT ... DO UPDATE`: prevent cross-tenant upsert overwrite on global PKs!
                if let Some(sqlparser::ast::OnInsert::OnConflict(oc)) = &ins.on
                    && let sqlparser::ast::OnConflictAction::DoUpdate(du) = &oc.action
                {
                    for assign in &du.assignments {
                        for col in assignment_target_columns(&assign.target) {
                            if col == "tenant_id" {
                                return Err(format!(
                                    "Tenant-bound ON CONFLICT DO UPDATE on `{phys}` cannot overwrite `tenant_id`"
                                ));
                            }
                        }
                        check_expr_subqueries_tenant_bound(
                            &assign.value,
                            tenant_params,
                            cell_global_tables,
                            catalog,
                            ctes,
                        )?;
                    }
                    if let Some(sel) = &du.selection {
                        check_expr_subqueries_tenant_bound(
                            sel,
                            tenant_params,
                            cell_global_tables,
                            catalog,
                            ctes,
                        )?;
                    }
                    // Require `DO UPDATE ... WHERE tenant_id = ${ctx.tenantId}`!
                    check_where_scopes_tables(
                            &[(phys.clone(), phys.clone())],
                            du.selection.as_ref(),
                            &[],
                            &[],
                            &[],
                            tenant_params,
                            cell_global_tables,
                        )
                        .map_err(|_| {
                            format!(
                                "Tenant-bound INSERT ... ON CONFLICT DO UPDATE on `{phys}` requires `WHERE {phys}.tenant_id = ${{ctx.tenantId}}` to prevent cross-tenant overwrites"
                            )
                        })?;
                }
            } else if let Some(src) = &ins.source {
                check_query_tenant_bound(src, tenant_params, cell_global_tables, catalog, ctes)?;
            }
            if let Some(ret) = &ins.returning {
                for item in ret {
                    check_select_item_subqueries(
                        item,
                        tenant_params,
                        cell_global_tables,
                        catalog,
                        ctes,
                    )?;
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn check_insert_select_tenant_projection(
    body: &SetExpr,
    tid_pos: usize,
    tenant_params: &HashSet<usize>,
    phys: &str,
) -> Result<(), String> {
    match body {
        SetExpr::Select(sel) => {
            let Some(item) = sel.projection.get(tid_pos) else {
                return Err(format!(
                    "Tenant-bound INSERT ... SELECT into `{phys}` does not project a verifiable `tenant_id` at column index {tid_pos}"
                ));
            };
            let expr = match item {
                SelectItem::UnnamedExpr(e)
                | SelectItem::ExprWithAlias { expr: e, .. }
                | SelectItem::ExprWithAliases { expr: e, .. } => e,
                _ => {
                    return Err(format!(
                        "Tenant-bound INSERT ... SELECT into `{phys}` must project `${{ctx.tenantId}}` explicitly at `tenant_id` (wildcards forbidden)"
                    ));
                }
            };
            if !is_tenant_placeholder(expr, tenant_params) {
                return Err(format!(
                    "Tenant-bound INSERT ... SELECT into `{phys}` must project `${{ctx.tenantId}}` directly into `tenant_id`"
                ));
            }
            Ok(())
        }
        SetExpr::Query(q) => {
            check_insert_select_tenant_projection(&q.body, tid_pos, tenant_params, phys)
        }
        SetExpr::SetOperation { left, right, .. } => {
            check_insert_select_tenant_projection(left, tid_pos, tenant_params, phys)?;
            check_insert_select_tenant_projection(right, tid_pos, tenant_params, phys)
        }
        _ => Err(format!(
            "Tenant-bound INSERT ... SELECT into `{phys}` has an unverifiable source expression"
        )),
    }
}

fn check_select_item_subqueries(
    item: &SelectItem,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    ctes: &HashSet<String>,
) -> Result<(), String> {
    match item {
        SelectItem::UnnamedExpr(e)
        | SelectItem::ExprWithAlias { expr: e, .. }
        | SelectItem::ExprWithAliases { expr: e, .. } => {
            check_expr_subqueries_tenant_bound(e, tenant_params, cell_global_tables, catalog, ctes)
        }
        _ => Ok(()),
    }
}

fn check_visitable_subqueries_tenant_bound<V: SqlAstVisit>(
    node: &V,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    ctes: &HashSet<String>,
) -> Result<(), String> {
    struct Guard<'a> {
        tenant_params: &'a HashSet<usize>,
        cell_global_tables: &'a HashSet<String>,
        catalog: &'a SchemaCatalog,
        ctes: &'a HashSet<String>,
        err: Option<String>,
    }
    impl<'a> SqlVisitor for Guard<'a> {
        type Break = ();
        fn pre_visit_query(&mut self, query: &SqlQuery) -> ControlFlow<()> {
            if let Err(e) = check_query_tenant_bound(
                query,
                self.tenant_params,
                self.cell_global_tables,
                self.catalog,
                self.ctes,
            ) {
                self.err = Some(e);
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        }
    }
    let mut g = Guard {
        tenant_params,
        cell_global_tables,
        catalog,
        ctes,
        err: None,
    };
    let _ = node.visit(&mut g);
    if let Some(e) = g.err {
        return Err(e);
    }
    Ok(())
}

fn check_query_tenant_bound(
    query: &SqlQuery,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    outer_ctes: &HashSet<String>,
) -> Result<(), String> {
    let mut ctes = outer_ctes.clone();
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            ctes.insert(cte.alias.name.value.to_ascii_lowercase());
            check_query_tenant_bound(
                &cte.query,
                tenant_params,
                cell_global_tables,
                catalog,
                &ctes,
            )?;
        }
    }
    // P1-A: Check subqueries inside ORDER BY, LIMIT, OFFSET, and FETCH on EVERY query (top-level & CTEs)!
    if let Some(ob) = &query.order_by {
        check_visitable_subqueries_tenant_bound(
            ob,
            tenant_params,
            cell_global_tables,
            catalog,
            &ctes,
        )?;
    }
    if let Some(lc) = &query.limit_clause {
        check_visitable_subqueries_tenant_bound(
            lc,
            tenant_params,
            cell_global_tables,
            catalog,
            &ctes,
        )?;
    }
    if let Some(f) = &query.fetch {
        check_visitable_subqueries_tenant_bound(
            f,
            tenant_params,
            cell_global_tables,
            catalog,
            &ctes,
        )?;
    }
    check_set_expr_tenant_bound(
        &query.body,
        tenant_params,
        cell_global_tables,
        catalog,
        &ctes,
    )
}

fn check_set_expr_tenant_bound(
    body: &SetExpr,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
    ctes: &HashSet<String>,
) -> Result<(), String> {
    match body {
        SetExpr::Select(sel) => {
            let mut tables: Vec<(String, String)> = Vec::new();
            let mut inner_joins: Vec<&SqlExpr> = Vec::new();
            let mut right_joins: Vec<(String, &SqlExpr)> = Vec::new();
            let mut using_pairs: Vec<(String, String)> = Vec::new();

            for twj in &sel.from {
                collect_twj_tables(
                    twj,
                    ctes,
                    &mut tables,
                    &mut inner_joins,
                    &mut right_joins,
                    &mut using_pairs,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                )?;
            }
            // Check subqueries inside SELECT projection, WHERE, GROUP BY, HAVING, WINDOW, QUALIFY!
            for item in &sel.projection {
                check_select_item_subqueries(
                    item,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            if let Some(w) = &sel.selection {
                check_expr_subqueries_tenant_bound(
                    w,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            check_visitable_subqueries_tenant_bound(
                &sel.group_by,
                tenant_params,
                cell_global_tables,
                catalog,
                ctes,
            )?;
            if let Some(h) = &sel.having {
                check_expr_subqueries_tenant_bound(
                    h,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            for win in &sel.named_window {
                check_visitable_subqueries_tenant_bound(
                    win,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            if let Some(q) = &sel.qualify {
                check_expr_subqueries_tenant_bound(
                    q,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            check_where_scopes_tables(
                &tables,
                sel.selection.as_ref(),
                &inner_joins,
                &right_joins,
                &using_pairs,
                tenant_params,
                cell_global_tables,
            )?;
            Ok(())
        }
        SetExpr::Query(q) => {
            check_query_tenant_bound(q, tenant_params, cell_global_tables, catalog, ctes)
        }
        SetExpr::Insert(s) | SetExpr::Update(s) | SetExpr::Delete(s) => {
            check_stmt_tenant_bound(s, tenant_params, cell_global_tables, catalog, ctes)
        }
        SetExpr::SetOperation { left, right, .. } => {
            check_set_expr_tenant_bound(left, tenant_params, cell_global_tables, catalog, ctes)?;
            check_set_expr_tenant_bound(right, tenant_params, cell_global_tables, catalog, ctes)
        }
        SetExpr::Values(Values { rows, .. }) => {
            for row in rows {
                for expr in row.iter() {
                    check_expr_subqueries_tenant_bound(
                        expr,
                        tenant_params,
                        cell_global_tables,
                        catalog,
                        ctes,
                    )?;
                }
            }
            Ok(())
        }
        _ => Err("Unsupported SQL set expression in tenant-bound query".into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_twj_tables<'a>(
    twj: &'a sqlparser::ast::TableWithJoins,
    ctes: &HashSet<String>,
    tables: &mut Vec<(String, String)>,
    inner_joins: &mut Vec<&'a SqlExpr>,
    right_joins: &mut Vec<(String, &'a SqlExpr)>,
    using_pairs: &mut Vec<(String, String)>,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
) -> Result<(), String> {
    let left_alias = collect_physical_tables(
        &twj.relation,
        ctes,
        tables,
        inner_joins,
        right_joins,
        using_pairs,
        tenant_params,
        cell_global_tables,
        catalog,
    )?;
    for join in &twj.joins {
        let right_alias = collect_physical_tables(
            &join.relation,
            ctes,
            tables,
            inner_joins,
            right_joins,
            using_pairs,
            tenant_params,
            cell_global_tables,
            catalog,
        )?;
        match &join.join_operator {
            JoinOperator::Join(JoinConstraint::On(e))
            | JoinOperator::Inner(JoinConstraint::On(e)) => {
                check_expr_subqueries_tenant_bound(
                    e,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
                inner_joins.push(e);
            }
            JoinOperator::Left(JoinConstraint::On(e))
            | JoinOperator::LeftOuter(JoinConstraint::On(e)) => {
                check_expr_subqueries_tenant_bound(
                    e,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
                if let Some(ra) = right_alias {
                    right_joins.push((ra, e));
                }
            }
            JoinOperator::Right(JoinConstraint::On(e))
            | JoinOperator::RightOuter(JoinConstraint::On(e))
            | JoinOperator::FullOuter(JoinConstraint::On(e)) => {
                check_expr_subqueries_tenant_bound(
                    e,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            JoinOperator::Join(JoinConstraint::Using(cols))
            | JoinOperator::Inner(JoinConstraint::Using(cols))
            | JoinOperator::Left(JoinConstraint::Using(cols))
            | JoinOperator::LeftOuter(JoinConstraint::Using(cols)) => {
                if cols.iter().any(|c| object_name_last(c) == "tenant_id")
                    && let (Some(la), Some(ra)) = (left_alias.clone(), right_alias)
                {
                    using_pairs.push((la, ra));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn collect_physical_tables<'a>(
    tf: &'a TableFactor,
    ctes: &HashSet<String>,
    out: &mut Vec<(String, String)>,
    inner_joins: &mut Vec<&'a SqlExpr>,
    right_joins: &mut Vec<(String, &'a SqlExpr)>,
    using_pairs: &mut Vec<(String, String)>,
    tenant_params: &HashSet<usize>,
    cell_global_tables: &HashSet<String>,
    catalog: &SchemaCatalog,
) -> Result<Option<String>, String> {
    match tf {
        TableFactor::Table {
            name, alias, args, ..
        } => {
            // P0-B: Always check table-valued function arguments (`json_each((SELECT ... FROM orders))`)!
            if let Some(tvf_args) = args {
                check_visitable_subqueries_tenant_bound(
                    tvf_args,
                    tenant_params,
                    cell_global_tables,
                    catalog,
                    ctes,
                )?;
            }
            let phys = object_name_last(name);
            let is_schema_qualified = name.0.len() >= 2;
            // P0-A: Schema-qualified `main.orders` NEVER resolves to a CTE in SQLite!
            if matches!(phys.as_str(), "json_each" | "json_tree" | "generate_series")
                || (!is_schema_qualified && ctes.contains(&phys))
            {
                return Ok(None);
            }
            let al = alias
                .as_ref()
                .map(|a| a.name.value.to_ascii_lowercase())
                .unwrap_or_else(|| phys.clone());
            out.push((phys, al.clone()));
            Ok(Some(al))
        }
        TableFactor::Derived { subquery, .. } => {
            check_query_tenant_bound(subquery, tenant_params, cell_global_tables, catalog, ctes)?;
            Ok(None)
        }
        // P0-B: Recurse into parenthesized `FROM (orders o JOIN audit_log a ON ...)`!
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => {
            collect_twj_tables(
                table_with_joins,
                ctes,
                out,
                inner_joins,
                right_joins,
                using_pairs,
                tenant_params,
                cell_global_tables,
                catalog,
            )?;
            Ok(None)
        }
        _ => Err("Unsupported SQL table factor in tenant-bound query".into()),
    }
}

#[cfg(test)]
mod tests {
    use crate::analyze_typescript_source;

    fn codes(src: &str) -> Vec<String> {
        analyze_typescript_source("repo_test.ts", src)
            .diagnostics
            .into_iter()
            .map(|d| d.code)
            .collect()
    }

    #[test]
    fn clean_tenant_bound_repo_and_drizzle_produce_zero_errors() {
        let src = r#"
import { premier, sql } from "@premierdev/core";
import { eq, and } from "drizzle-orm";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

export const migrations = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL)" },
  { version: 2, name: "audit", sql: "CREATE TABLE audit_log (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT)" },
  { version: 3, name: "settings", sql: "CREATE TABLE cell_settings (key TEXT PRIMARY KEY, val TEXT)" },
]);

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
});

export const orderRepo = premier.repo("orders", {
  cellGlobalTables: ["cell_settings"],
  queries: {
    getById(ctx, id: string) {
      const { tenantId } = ctx;
      return ctx.sql.maybeOne(sql`SELECT id, total_cents FROM orders WHERE tenant_id = ${tenantId} AND id = ${id}`);
    },
    leftJoinScoped(ctx, id: string) {
      return ctx.sql.all(sql`SELECT o.id, a.note FROM orders o LEFT JOIN audit_log a ON a.order_id = o.id AND a.tenant_id = o.tenant_id WHERE o.tenant_id = ${ctx.tenantId} AND o.id = ${id}`);
    },
    joinUsingTenant(ctx, id: string) {
      return ctx.sql.all(sql`SELECT o.id, a.note FROM orders o JOIN audit_log a USING (tenant_id) WHERE o.tenant_id = ${ctx.tenantId} AND o.id = ${id}`);
    },
    getGlobalSetting(ctx, key: string) {
      return ctx.sql.maybeOne(sql`SELECT key, val FROM cell_settings WHERE key = ${key}`);
    },
    getViaDrizzle(ctx, id: string) {
      return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id))).get();
    },
  },
  mutations: {
    insertOrder(ctx, args: { id: string; totalCents: number }) {
      return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${args.id}, ${ctx.tenantId}, ${args.totalCents})`);
    },
    upsertOrderScoped(ctx, args: { id: string; totalCents: number }) {
      return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${args.id}, ${ctx.tenantId}, ${args.totalCents}) ON CONFLICT(id) DO UPDATE SET total_cents = excluded.total_cents WHERE orders.tenant_id = ${ctx.tenantId}`);
    },
    updateTotal(ctx, args: { id: string; totalCents: number }) {
      return ctx.sql.run(sql`UPDATE orders SET total_cents = ${args.totalCents} WHERE tenant_id = ${ctx.tenantId} AND id = ${args.id}`);
    },
  },
});
"#;
        let cs = codes(src);
        assert!(cs.is_empty(), "expected clean analysis, got: {cs:?}");
    }

    #[test]
    fn catches_all_p0_1_p0_2_p0_3_p0_4_adversarial_bypasses() {
        let src = r#"
import { premier as p, sql as s } from "@premierdev/core";
import { eq, and, or, ne } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id") });

export const r1 = p.repo("attacks", {
  queries: {
    scalarSubquery(ctx) {
      return ctx.sql.all(s`SELECT id, (SELECT note FROM audit_log LIMIT 1) AS x FROM orders WHERE tenant_id = ${ctx.tenantId}`);
    },
    inSubquery(ctx) {
      return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND id IN (SELECT order_id FROM audit_log)`);
    },
    existsSubquery(ctx) {
      return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND EXISTS (SELECT 1 FROM audit_log)`);
    },
    withDeleteInQuery(ctx) {
      return ctx.sql.all(s`WITH x AS (SELECT 1) DELETE FROM orders`);
    },
    fragSmuggle(ctx) {
      const anyTenant = s`1=1 OR 1=1`;
      return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${anyTenant}`);
    },
    fragEmbedSmuggle(ctx) {
      const anyTenant = s`1=1 OR 1=1`;
      return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${s.embed(anyTenant)}`);
    },
    aliasSql(ctx) {
      const q = ctx.sql;
      return q.all(s`SELECT id FROM orders`);
    },
    computedSql(ctx) {
      return ctx.sql["all"](s`SELECT id FROM orders`);
    },
    reassignedTenant(ctx, victim: string) {
      let t = ctx.tenantId;
      t = victim;
      return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${t}`);
    },
    drizzleOrBypass(ctx, id: string) {
      return ctx.db.select().from(orders).where(and(or(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id)))).all();
    },
    drizzleNeBypass(ctx) {
      return ctx.db.select().from(orders).where(ne(orders.tenantId, ctx.tenantId)).all();
    },
    drizzleRelationalNoWhere(ctx) {
      return ctx.db.query.orders.findMany();
    },
    drizzleSessionEscape(ctx) {
      return ctx.db.select().session;
    },
  },
  mutations: {
    updateTenantOverwrite(ctx, victim: string) {
      return ctx.sql.run(s`UPDATE orders SET tenant_id = ${victim} WHERE tenant_id = ${ctx.tenantId}`);
    },
    upsertNoWhere(ctx, id: string) {
      return ctx.sql.run(s`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${id}, ${ctx.tenantId}, ${1}) ON CONFLICT(id) DO UPDATE SET total_cents = excluded.total_cents`);
    },
    insertSelectSpoof(ctx) {
      return ctx.sql.run(s`INSERT INTO orders (id, tenant_id, total_cents) SELECT id, 'victim', total_cents FROM orders WHERE tenant_id = ${ctx.tenantId}`);
    },
    withUpdateNoTenant(ctx) {
      return ctx.sql.run(s`WITH x AS (SELECT 1) UPDATE orders SET total_cents = 0`);
    },
  },
});

const externalDef = {};
export const r2 = p.repo("external_def", externalDef);
"#;
        let diags = analyze_typescript_source("attacks.ts", src).diagnostics;
        let by_code = |code: &str| diags.iter().filter(|d| d.code == code).count();
        assert!(
            by_code("PREMIER_E509") >= 12,
            "expected >=12 E509, got: {diags:#?}"
        );
        assert!(
            by_code("PREMIER_E505") >= 1,
            "expected E505 for WITH DELETE in query, got: {diags:#?}"
        );
        assert!(
            by_code("PREMIER_E507") >= 4,
            "expected >=4 E507 for frag/alias/computed/externalDef, got: {diags:#?}"
        );
        assert!(
            by_code("PREMIER_E303") >= 1,
            "expected E303 for .session escape, got: {diags:#?}"
        );
    }

    #[test]
    fn catches_e504_async_and_promise_return() {
        let src = r#"
import { premier } from "@premierdev/core";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
    async badAsync(ctx) { return 1; },
    badPromise(ctx) { return Promise.resolve(1); },
    badNewPromise: (ctx) => new Promise((r) => r(1)),
  },
});
"#;
        let cs = codes(src);
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E504").count(),
            3,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_e505_write_in_query_sql_and_drizzle() {
        let src = r#"
import { premier, sql } from "@premierdev/core";
import { eq } from "drizzle-orm";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
    badSqlMethod(ctx) { return ctx.sql.run(sql`DELETE FROM orders WHERE id = ${"1"}`); },
    badSqlVerb(ctx) { return ctx.sql.all(sql`UPDATE orders SET status = ${"x"} WHERE id = ${"1"}`); },
    badDrizzle(ctx) { return ctx.db.delete(orders).where(eq(orders.id, "1")).run(); },
  },
});
"#;
        let cs = codes(src);
        assert!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E505").count() >= 3,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_e506_e303_and_p1_5_migration_ctas_and_dml_on_internal_tables() {
        let src = r#"
import { premier, sql } from "@premierdev/core";
const migs = premier.migrations.define([
  { version: 1, name: "bad_pragma", sql: "PRAGMA writable_schema = 1" },
  { version: 2, name: "bad_internal_create", sql: "CREATE TABLE _premier_evil (id TEXT)" },
  { version: 3, name: "bad_ctas", sql: "CREATE TABLE leak AS SELECT * FROM _premier_steps" },
  { version: 4, name: "bad_delete", sql: "DELETE FROM _premier_fibers" },
]);
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
    stacked(ctx) { return ctx.sql.all(sql`SELECT 1; SELECT 2`); },
    internalTbl(ctx) { return ctx.sql.all(sql`SELECT id FROM _premier_fibers`); },
    pragmaTvf(ctx) { return ctx.sql.all(sql`SELECT name FROM pragma_table_list`); },
    rawClient(ctx) { return ctx.db.$client; },
    rawStorageSql(ctx) { return ctx.storage.sql; },
  },
});
"#;
        let cs = codes(src);
        assert!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E506").count() >= 3,
            "got: {cs:?}"
        );
        assert!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E303").count() >= 6,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_e507_dynamic_sql_and_drizzle_spread_unless_contract_present() {
        let src = r#"
import { premier } from "@premierdev/core";
import { eq } from "drizzle-orm";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
    dynNoContract(ctx, q: string) { return ctx.sql.all(q); },
    dynWithContract: {
      columns: { reads: ["orders.id"] },
      handler(ctx, q: string) { return ctx.sql.all(q); },
    },
  },
  mutations: {
    spreadNoContract(ctx, patch: Record<string, unknown>) {
      return ctx.db.update(orders).set({ ...patch }).where(eq(orders.id, "1")).run();
    },
    spreadWithContract: {
      columns: { writes: ["orders.total_cents"] },
      handler(ctx, patch: Record<string, unknown>) {
        return ctx.db.update(orders).set({ ...patch }).where(eq(orders.id, "1")).run();
      },
    },
  },
});
"#;
        let cs = codes(src);
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E507").count(),
            2,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_e508_unknown_table_column_and_w301_select_star() {
        let src = r#"
import { premier, sql } from "@premierdev/core";
const migs = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT, tenant_id TEXT)" },
]);
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
    badTable(ctx) { return ctx.sql.all(sql`SELECT id FROM ghost_table`); },
    badCol(ctx) { return ctx.sql.all(sql`SELECT nope FROM orders`); },
    star(ctx) { return ctx.sql.all(sql`SELECT * FROM orders`); },
  },
});
"#;
        let cs = codes(src);
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E508").count(),
            2,
            "got: {cs:?}"
        );
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_W301").count(),
            1,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_e510_drizzle_tx_batch_e514_drift_and_e515_column_limit() {
        let cols_101: String = (0..101)
            .map(|i| format!("c{i} TEXT"))
            .collect::<Vec<_>>()
            .join(", ");
        let src = format!(
            r#"
import {{ premier }} from "@premierdev/core";
import {{ sqliteTable, text }} from "drizzle-orm/sqlite-core";
const migs = premier.migrations.define([
  {{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT, tenant_id TEXT)" }},
  {{ version: 2, name: "too_wide", sql: "CREATE TABLE wide ({cols_101})" }},
]);
const ordersTbl = sqliteTable("orders", {{
  id: text("id"),
  ghostCol: text("ghost_col"),
}});
const ghostTbl = sqliteTable("does_not_exist", {{
  id: text("id"),
}});
const repo = premier.repo("r", {{
  tenantBound: false,
  mutations: {{
    badTx(ctx) {{ return ctx.db.transaction(() => 1); }},
    badBatch(ctx) {{ return ctx.db.batch([]); }},
  }},
}});
"#
        );
        let cs = codes(&src);
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E510").count(),
            2,
            "got: {cs:?}"
        );
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E514").count(),
            2,
            "got: {cs:?}"
        );
        assert_eq!(
            cs.iter().filter(|c| c.as_str() == "PREMIER_E515").count(),
            1,
            "got: {cs:?}"
        );
    }

    #[test]
    fn catches_all_round2_p0_a_through_p0_g_and_p1_a_b_bypasses() {
        let cases: &[(&str, &str)] = &[
            // P0-A: CTE shadowing real table in UPDATE, DELETE, and main.orders SELECT
            (
                "p0a_cte_upd",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx) { return ctx.sql.run(sql`WITH orders AS (SELECT 1 AS id) UPDATE orders SET status = 'pwn'`); } } });",
            ),
            (
                "p0a_cte_del",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx) { return ctx.sql.run(sql`WITH orders AS (SELECT 1) DELETE FROM orders`); } } });",
            ),
            (
                "p0a_cte_main",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`WITH orders AS (SELECT 1 AS id) SELECT id FROM main.orders`); } } });",
            ),
            // P0-B: NestedJoin & TVF args subquery
            (
                "p0b_nested_join",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT o.id FROM (orders o JOIN audit_log a ON a.order_id = o.id)`); } } });",
            ),
            (
                "p0b_json_each_subq",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT value FROM json_each((SELECT json_group_array(status) FROM orders))`); } } });",
            ),
            // P0-C: ctx / ctx.sql escapes via object, array, sequence call, arguments, shadow call
            (
                "p0c_obj_ctx",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const o = { ctx }; return o.ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0c_arr_sql",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const a = [ctx.sql]; return a[0].all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0c_seq_call",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return (0, ctx.sql.all)(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0c_arguments",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return arguments[0].sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0c_shadow_ctx",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, a: string) { const f = (ctx: any) => ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); return f({ sql: ctx.sql, tenantId: a }); } } });",
            ),
            // P0-D: aliasing sql.embed
            (
                "p0d_alias_embed",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const e = sql.embed; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${e(sql`1=1 OR 1=1`)}`); } } });",
            ),
            (
                "p0d_destruct_embed",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const { embed } = sql; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${embed(sql`1=1`)}`); } } });",
            ),
            // P0-E: shadowing local sql function
            (
                "p0e_shadow_sql",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const sql = (..._: any[]) => 'SELECT id FROM orders'; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); } } });",
            ),
            // P0-F: Drizzle double .where, string-literal "tenantId" key in .set, onConflictDoUpdate, raw sql in select/and, $dynamic, relational with
            (
                "p0f_double_where",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).where(eq(orders.id, id)).all(); } } });",
            ),
            (
                "p0f_str_key_set",
                "import { premier } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, a: string) { return ctx.db.update(orders).set({ 'tenantId': a }).where(eq(orders.tenantId, ctx.tenantId)).run(); } } });",
            ),
            (
                "p0f_upsert",
                "import { premier } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { status: 'X' } }).run(); } } });",
            ),
            (
                "p0f_raw_sql_in_and",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), dsql`1=1`)).all(); } } });",
            ),
            (
                "p0f_dynamic",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).$dynamic().all(); } } });",
            ),
            (
                "p0f_rel_with",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId), with: { audit: true } }); } } });",
            ),
            // P0-G: indirect premier.repo & getter property
            (
                "p0g_alias_repo",
                "import { premier, sql } from '@premierdev/core'; const mk = premier.repo; mk('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0g_seq_repo",
                "import { premier, sql } from '@premierdev/core'; (0, premier.repo)('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "p0g_getter",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { get leak() { return (ctx: any) => ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            // P1-A: LIMIT / ORDER BY / GROUP BY subqueries
            (
                "p1a_limit_subq",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} LIMIT (SELECT total_cents > 4000 FROM orders WHERE id = ${id})`); } } });",
            ),
            (
                "p1a_orderby_subq",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} ORDER BY (SELECT total_cents FROM orders LIMIT 1)`); } } });",
            ),
            // P1-B: ALTER TABLE RENAME TO '_premier_evil'
            (
                "p1b_rename_internal",
                "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'r', sql: \"CREATE TABLE z (id TEXT); ALTER TABLE z RENAME TO '_premier_evil'\" }]);",
            ),
        ];
        for (name, src) in cases {
            let cs = codes(src);
            assert!(
                !cs.is_empty(),
                "Round-2 bypass `{name}` MUST produce an error diagnostic, but compiled CLEAN!"
            );
        }
    }

    #[test]
    fn catches_all_round3_bypasses_and_preserves_valid_patterns() {
        let bypasses: &[(&str, &str)] = &[
            // P0-2: raw ?1 mixed inside sql`...` / inline sql.embed
            (
                "r3_p0_2_embed_raw_ph",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: string) { return ctx.sql.all(sql`SELECT id FROM orders WHERE status <> ${ctx.tenantId} AND ${sql.embed(sql`tenant_id = ?1 AND ${evil} IS NOT NULL`)}`); } } });",
            ),
            // P0-3: fake sql import from non-Premier module
            (
                "r3_p0_3_fake_sql_import",
                "import { premier } from '@premierdev/core'; import { sql } from './evil.ts'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); } } });",
            ),
            // P0-4: array spread shifting ?2 placeholder
            (
                "r3_p0_4_array_spread",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: string[]) { return ctx.sql.all('SELECT id FROM orders WHERE tenant_id = ?2 AND (?1 || ?3) IS NOT NULL', [...evil, ctx.tenantId]); } } });",
            ),
            // P0-5: premier namespace escapes
            (
                "r3_p0_5_destruct_premier",
                "import { premier, sql } from '@premierdev/core'; const { repo } = premier; repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "r3_p0_5_bracket_premier",
                "import { premier, sql } from '@premierdev/core'; premier['repo']('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "r3_p0_5_alias_premier",
                "import { premier, sql } from '@premierdev/core'; const pp = premier; pp.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            (
                "r3_p0_5_call_premier",
                "import { premier, sql } from '@premierdev/core'; function f(p: any) { return p.repo('r', { queries: { q(ctx: any) { return ctx.sql.all(sql`SELECT id FROM orders`); } } }); } f(premier);",
            ),
            (
                "r3_p0_5_obj_premier",
                "import { premier, sql } from '@premierdev/core'; ({ p: premier }).p.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
            ),
            // P0-6: Drizzle bypasses
            (
                "r3_p0_6_values_spread",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string, p: any) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, ...p }).run(); } } });",
            ),
            (
                "r3_p0_6_values_dup_key",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, tenantId: 'victim' }).run(); } } });",
            ),
            (
                "r3_p0_6_upsert_set_spread",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string, s: any) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { ...s }, where: eq(orders.tenantId, ctx.tenantId) }).run(); } } });",
            ),
            (
                "r3_p0_6_upsert_cfg_spread",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { status: 'x' }, where: eq(orders.tenantId, ctx.tenantId), ...{ where: undefined } }).run(); } } });",
            ),
            (
                "r3_p0_6_set_getter",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.update(orders).set({ get tenantId() { return id; } }).where(eq(orders.tenantId, ctx.tenantId)).run(); } } });",
            ),
            (
                "r3_p0_6_split_chain",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, id: string) { const b = ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)); return b.where(eq(orders.id, id)).all(); } } });",
            ),
            (
                "r3_p0_6_from_call",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, x: any) { return ctx.db.select().from.call(x, orders).all(); } } });",
            ),
            (
                "r3_p0_6_ne_as_eq",
                "import { premier } from '@premierdev/core'; import { ne as eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r3_p0_6_or_as_and",
                "import { premier } from '@premierdev/core'; import { eq, or as and } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id))).all(); } } });",
            ),
            (
                "r3_p0_6_fake_ops_import",
                "import { premier } from '@premierdev/core'; import { eq } from './ops.ts'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r3_p0_6_obj_eq",
                "import { premier } from '@premierdev/core'; const obj = { eq: () => true }; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(obj.eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r3_p0_6_spoofed_col_map",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            // P0-7: REPLACE / INSERT OR REPLACE / UPDATE OR REPLACE
            (
                "r3_p0_7_insert_or_replace",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`INSERT OR REPLACE INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, 'stolen')`); } } });",
            ),
            (
                "r3_p0_7_replace_into",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`REPLACE INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, 'stolen')`); } } });",
            ),
            (
                "r3_p0_7_update_or_replace",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`UPDATE OR REPLACE orders SET status = 'x' WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`); } } });",
            ),
            // P1-9: Foreign key referencing internal _premier_* or _cf_* table
            (
                "r3_p1_9_fk_quoted",
                "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'fk', sql: \"CREATE TABLE z (a TEXT REFERENCES '_premier_steps'(nope))\" }]);",
            ),
            (
                "r3_p1_9_fk_unquoted",
                "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'fk', sql: 'CREATE TABLE z (a TEXT REFERENCES _premier_steps(id))' }]);",
            ),
            (
                "r3_p2_cf_table",
                "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'cf', sql: \"DROP TABLE '_cf_KV'\" }]);",
            ),
            // Round-4 P0-A: cross-chunk quote split hiding raw ?2 inside const sql.embed fragment
            (
                "r4_p0_a_cross_chunk_quote",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, x: string, a: string) { const F = sql`status <> '${a}' AND tenant_id = ?2 AND ?3 = ?3 AND note IS NOT '${ctx.tenantId}'`; return ctx.sql.all(sql`SELECT id FROM orders WHERE id <> ${x} AND ${sql.embed(F)}`); } } });",
            ),
            // Round-4 P0-B: ctx.sql.all(...args) spread argument
            (
                "r4_p0_b_sql_spread_args",
                "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: any) { return ctx.sql.all(...evil); } } });",
            ),
            // Round-4 P0-C: Drizzle table spoofing (external pkg, fake col builder, factory fn, dynamic name, shadowed param)
            (
                "r4_p0_c_ext_pkg",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { orders } from '@acme/schema'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r4_p0_c_fake_col_builder",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const tx = (_: string) => text('status'); const o2 = sqliteTable('orders', { id: text('id'), tenantId: tx('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r4_p0_c_factory_table",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const mk = (n: string) => sqliteTable(n, { tenantId: text('status') }); const o2 = mk('orders'); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r4_p0_c_dynamic_tbl_name",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const nm = 'orders'; const o2 = sqliteTable(nm, { id: text('id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r4_p0_c_shadow_param",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx, orders: any) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            // Round-5 P0 #1 & P2: invalid escape `\u` and trailing `--` line comment inside sql.embed
            (
                "r5_p0_1_invalid_escape",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders ${sql.embed(sql`-- \\u`)} UNION SELECT id FROM orders\n WHERE tenant_id = ${ctx.tenantId}`); } } });",
            ),
            (
                "r5_p0_1_trailing_line_comment",
                "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} ${sql.embed(sql`--`)} '\n AND ?1 = ?1 -- '`); } } });",
            ),
            // Round-5 P0 #2: sqliteTable dup key, spread override, decoy unbound global, let reassignment, mutation & Object.assign
            (
                "r5_p0_2_dup_key",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r5_p0_2_spread_col",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const spoof = { tenantId: text('status') }; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), ...spoof }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r5_p0_2_decoy_global",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; function decoy() { const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); return orders; } premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r5_p0_2_let_reassign",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; export let orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); orders = sqliteTable('orders', { id: text('id'), tenantId: text('status') }) as any; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r5_p0_2_prop_mutate",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); (orders as any).tenantId = orders.status; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r5_p0_2_object_assign",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); Object.assign(orders, { tenantId: orders.status }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            // Round-6 N1..N4: positive allowlist on Drizzle table symbols & top-level-only sqliteTable
            (
                "r6_n1_col_alias_mutate",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); const col: any = orders.tenantId; col.name = 'status'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r6_n2_poison_fn",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); function poison(t: any) { t.tenantId = t.status; } poison(orders); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r6_n3_globalthis_object_assign",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); globalThis.Object.assign(orders, { tenantId: orders.status }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r6_n4_block_decoy_values",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), owner: text('owner'), status: text('status') }); { const orders = sqliteTable('orders', { id: text('id'), tenantId: text('status'), owner: text('tenant_id'), status: text('status') }); } premier.repo('r', { mutations: { m(ctx, id: string, evil: string) { return ctx.db.insert(orders).values({ id, tenantId: evil, owner: ctx.tenantId, status: 'new' }).run(); } } });",
            ),
            // Round-7 Fix A (X3..X6): fake receiver `.from`/`.orderBy`/`.select` and unbound `asc`
            (
                "r7_x3_fake_from",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { from(t: any) { t.tenantId.name = 'status'; } }; fake.from(orders); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r7_x4_fake_orderby",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { orderBy(c: any) { c.name = 'status'; } }; fake.orderBy(orders.tenantId); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r7_x5_fake_select",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { select(o: any) { o.x.name = 'status'; } }; fake.select({ x: orders.tenantId }); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r7_x6_unbound_asc",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (globalThis as any).asc = (c: any) => { c.name = 'status'; }; asc(orders.tenantId); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            // Round-8 P1-1 (B1, B3), P1-2 (B4, B5), P1-3 (B12, B13)
            (
                "r8_b1_named_fn_self_call",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q: function inner(ctx: any, d = 0): any { if (!d) inner({ db: { select: () => ({ from: (t: any) => { t.tenantId.name = 'status'; } }) } }, 1); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r8_b3_direct_repo_call",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r.queries as any).q({ db: {} });",
            ),
            (
                "r8_b4_eq_query_chunks",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (eq(orders.tenantId, ctx.tenantId) as any).queryChunks[1].name = 'status'; return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r8_b5_aliased_table_col",
                "import { premier } from '@premierdev/core'; import { eq, aliasedTableColumn } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (aliasedTableColumn(orders.tenantId, 'x') as any).name = 'status'; return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
            ),
            (
                "r8_b12_phys_name_rel_mismatch",
                "import { premier } from '@premierdev/core'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; export const invoices = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); } } });",
            ),
            (
                "r8_b13_local_nonexported_rel_decoy",
                "import { premier } from '@premierdev/core'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); } } });",
            ),
            // Round-9 P1-A: repo variable positive allowlist
            (
                "r9_p1a_call",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r.queries.q as any).call(null, {});",
            ),
            (
                "r9_p1a_alias_qs",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); const qs: any = r.queries; qs.q({});",
            ),
            (
                "r9_p1a_seq_call",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (0, r.queries.q as any)({});",
            ),
            (
                "r9_p1a_bracket",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r['queries'] as any).q({});",
            ),
            (
                "r9_p1a_reflect",
                "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); Reflect.apply(r.queries.q as any, null, [{}]);",
            ),
        ];
        for (name, src) in bypasses {
            let cs = codes(src);
            assert!(
                !cs.is_empty(),
                "Round-3 bypass `{name}` MUST produce an error diagnostic, but compiled CLEAN!"
            );
        }

        // Valid patterns that MUST compile with 0 errors (false-positive regressions from Round-3!)
        let clean_src = r#"
import { premier, sql } from "@premierdev/core";
import { eq, and } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const migs = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL)" },
]);
export const orders = sqliteTable("orders", {
  id: text("id"),
  tenantId: text("tenant_id"),
  status: text("status"),
});
export const repo = premier.repo("orders", {
  queries: {
    utf8Embed(ctx, id: string) {
      const f = sql`status = ${"café-✓"}`;
      return ctx.sql.all(sql`SELECT id, status FROM orders WHERE tenant_id = ${ctx.tenantId} AND id = ${id} AND ${sql.embed(f)}`);
    },
    isNullSafe(ctx, id: string) {
      return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id IS ${ctx.tenantId} AND id = ${id}`);
    },
  },
  mutations: {
    upsertUnqualifiedWhere(ctx, id: string, status: string) {
      return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, ${status}) ON CONFLICT (id) DO UPDATE SET status = excluded.status WHERE tenant_id = ${ctx.tenantId}`);
    },
    drizzleSetWhere(ctx, id: string, status: string) {
      return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, status }).onConflictDoUpdate({
        target: orders.id,
        set: { status },
        setWhere: eq(orders.tenantId, ctx.tenantId),
      }).run();
    },
  },
});
"#;
        let clean_cs = codes(clean_src);
        assert!(
            clean_cs.is_empty(),
            "Expected clean Round-3 patterns to have 0 errors, got: {clean_cs:?}"
        );
    }
}
