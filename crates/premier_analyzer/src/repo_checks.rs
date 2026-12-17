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

mod aliases;
mod drizzle;
mod handler;
mod imports;
mod migrations;
mod search;
mod sql;
mod taint;
mod tenant;
mod visitor;

#[cfg(test)]
mod tests;

use aliases::{
    ImportedAliases, has_path_segment, is_genuine_premier_specifier, is_premier_core_package_file,
};
use handler::{
    HandlerBody, RepoHandlerChecker, expr_contains_raw_sql_template, prop_key_name,
    returns_promise_expr, static_string_value,
};
use imports::{
    FORBIDDEN_REPO_INTERNALS, check_forbidden_repo_imports, collect_graph_exported_name_counts,
};
use migrations::{
    collect_file_schemas, collect_imported_schemas, is_pragma_tvf, is_reserved_internal_ident,
    object_name_has_reserved, object_name_last,
};
use sql::{assignment_target_columns, check_sql_reserved_and_funcs, validate_stmt_schema};
use taint::{
    build_drizzle_table_syms, collect_cross_module_tainted_origins,
    find_mutated_or_escaped_table_syms,
};
use tenant::check_stmt_tenant_bound;
use visitor::{
    RepoFileVisitor, collect_allowed_repo_def_call_spans, collect_durable_ctx_syms,
    collect_durable_fn_syms, collect_graph_repo_exports, collect_repo_var_syms,
};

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
