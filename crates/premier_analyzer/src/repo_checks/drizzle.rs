// SPDX-License-Identifier: MIT OR Apache-2.0
//! Drizzle query-builder and relational-API tenant/schema checks.

use super::*;

impl<'a> RepoHandlerChecker<'a> {
    pub(super) fn check_drizzle_chain(&mut self, root_call: &CallExpression<'_>) {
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
