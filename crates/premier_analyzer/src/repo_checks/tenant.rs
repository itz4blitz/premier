// SPDX-License-Identifier: MIT OR Apache-2.0
//! Recursive SQLite AST tenant-isolation proof (`PREMIER_E509`).

use super::*;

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

pub(super) fn check_stmt_tenant_bound(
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
