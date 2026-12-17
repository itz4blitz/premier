// SPDX-License-Identifier: MIT OR Apache-2.0
//! Forbidden internal imports, re-exports, and runtime escape checks.

use super::*;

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

pub(super) fn collect_graph_exported_name_counts(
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

pub(super) const FORBIDDEN_REPO_INTERNALS: &[&str] = &[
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
pub(super) fn check_forbidden_repo_imports(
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
