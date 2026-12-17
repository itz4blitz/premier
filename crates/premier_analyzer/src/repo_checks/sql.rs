// SPDX-License-Identifier: MIT OR Apache-2.0
//! Static SQLite AST reserved-identifier, function, and schema validation.

use super::*;

pub(super) fn check_sql_reserved_and_funcs(
    stmt: &SqlStatement,
) -> Result<(), (&'static str, String)> {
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

pub(super) fn validate_stmt_schema(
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

pub(super) fn assignment_target_columns(target: &AssignmentTarget) -> Vec<String> {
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
