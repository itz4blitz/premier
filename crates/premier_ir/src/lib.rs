// SPDX-License-Identifier: MIT OR Apache-2.0
//! Small CFG IR, Oxc AST-to-CFG builder, backward bitset liveness analysis, `EX_TABLE`
//! exception/finally regions, and `premier inspect --json` metadata (`ADR-0005`, `ADR-0018`).

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, BindingPattern, CallExpression, Expression, FunctionBody, ObjectPropertyKind,
    PropertyKey, Statement,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType, Span};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SuspendKind {
    Step,
    Mutate,
    Sleep,
    WaitEvent,
    Now,
    All,
    Race,
    Map,
    DurableGenerate,
    ContinueAsNew,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointMeta {
    pub pc: usize,
    pub resume_pc: usize,
    pub kind: SuspendKind,
    pub label: String,
    pub live_slots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExRegion {
    pub try_start_pc: usize,
    pub try_end_pc: usize,
    pub catch_pc: Option<usize>,
    pub catch_slot: Option<String>,
    pub finally_pc: Option<usize>,
    pub after_finally_pc: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum CfgInstr {
    /// Bind a local slot to an expression (with AST-level slot spans for clean JS rewrite).
    BindSlot {
        slot: String,
        expr_js: String,
        used_slots: Vec<String>,
    },
    /// Execute a non-suspending expression statement.
    ExecExpr {
        expr_js: String,
        used_slots: Vec<String>,
    },
    /// Null dead slots before suspension/exit.
    NullSlots(Vec<String>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum CfgTerminator {
    Jump {
        target_pc: usize,
        bump_loop: bool,
    },
    Branch {
        cond_js: String,
        used_slots: Vec<String>,
        then_pc: usize,
        else_pc: usize,
    },
    Suspend {
        kind: SuspendKind,
        label: String,
        op_expr_js: String,
        used_slots: Vec<String>,
        result_slot: Option<String>,
        resume_pc: usize,
    },
    Return {
        expr_js: Option<String>,
        used_slots: Vec<String>,
    },
    Throw {
        expr_js: String,
        used_slots: Vec<String>,
    },
    ContinueAsNew {
        input_js: String,
        used_slots: Vec<String>,
    },
    EndFinally,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgBlock {
    pub pc: usize,
    pub instrs: Vec<CfgInstr>,
    pub term: CfgTerminator,
    pub live_in: Vec<String>,
    pub live_out: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgFunction {
    pub export_name: String,
    pub durable_name: String,
    pub param_ctx: String,
    pub param_input: Option<String>,
    pub slots: Vec<String>,
    pub blocks: Vec<CfgBlock>,
    pub ex_table: Vec<ExRegion>,
    pub checkpoints: Vec<CheckpointMeta>,
    pub bundle_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgModule {
    pub filename: String,
    pub functions: Vec<CfgFunction>,
    pub diagnostics: Vec<premier_oxc::PremierDiagnostic>,
}

/// Parse a TypeScript source file, run `premier_analyzer`, and build Small CFG IR + liveness
/// for every `premier.durable(...)` export.
pub fn build_cfg_module(filename: &str, source: &str) -> CfgModule {
    let report = premier_analyzer::analyze_typescript_source(filename, source);
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();

    let mut functions = Vec::new();
    for stmt in &ret.program.body {
        extract_durable_from_stmt(stmt, source, &mut functions);
    }

    CfgModule {
        filename: filename.to_owned(),
        functions,
        diagnostics: report.diagnostics,
    }
}

fn extract_durable_from_stmt(stmt: &Statement<'_>, source: &str, out: &mut Vec<CfgFunction>) {
    let decls = match stmt {
        Statement::ExportDeclaration(exp) => match &exp.declaration {
            oxc_ast::ast::Declaration::VariableDeclaration(vd) => &vd.declarations,
            _ => return,
        },
        Statement::VariableDeclaration(vd) => &vd.declarations,
        _ => return,
    };

    for decl in decls {
        let (BindingPattern::BindingIdentifier(export_id), Some(Expression::CallExpression(call))) =
            (&decl.id, &decl.init)
        else {
            continue;
        };
        if !is_premier_durable_call(call) {
            continue;
        }
        let durable_name = extract_config_name(call)
            .unwrap_or_else(|| export_id.name.as_str().to_owned());

        let handler = call.arguments.iter().find_map(|arg| match arg {
            Argument::ArrowFunctionExpression(arrow) => match &arrow.body {
                oxc_ast::ast::ArrowFunctionBody::FunctionBody(body) => {
                    Some((&arrow.params, body.as_ref()))
                }
                _ => None,
            },
            _ => None,
        });
        let Some((params, body)) = handler else {
            continue;
        };
        let param_ctx = params
            .items
            .first()
            .and_then(|p| match &p.pattern {
                BindingPattern::BindingIdentifier(id) => Some(id.name.as_str().to_owned()),
                _ => None,
            })
            .unwrap_or_else(|| "ctx".to_owned());
        let param_input = params.items.get(1).and_then(|p| match &p.pattern {
            BindingPattern::BindingIdentifier(id) => Some(id.name.as_str().to_owned()),
            _ => None,
        });

        let mut builder = CfgBuilder::new(
            source,
            export_id.name.as_str().to_owned(),
            durable_name,
            param_ctx,
            param_input,
        );
        builder.lower_body(body);
        let cfg = builder.finish();
        out.push(cfg);
    }
}

fn is_premier_durable_call(call: &CallExpression<'_>) -> bool {
    match &call.callee {
        Expression::StaticMemberExpression(m) => {
            m.property.name == "durable"
                && matches!(&m.object, Expression::Identifier(id) if id.name == "premier")
        }
        _ => false,
    }
}

fn extract_config_name(call: &CallExpression<'_>) -> Option<String> {
    if let Some(Argument::ObjectExpression(obj)) = call.arguments.first() {
        for prop in &obj.properties {
            if let ObjectPropertyKind::ObjectProperty(p) = prop {
                if matches!(&p.key, PropertyKey::StaticIdentifier(id) if id.name == "name") {
                    if let Expression::StringLiteral(s) = &p.value {
                        return s.value.as_str().map(str::to_owned);
                    }
                }
            }
        }
    }
    None
}

/// Rewrite free identifier references matching `slots` inside `span` to `$f.s.<ident>`,
/// strictly respecting AST boundaries (never touches property names, string literals, or inner params!).
fn rewrite_expr_with_slots(
    source: &str,
    expr: &Expression<'_>,
    slots: &FxHashSet<String>,
) -> (String, Vec<String>) {
    let base_span = expr.span();
    let mut collector = FreeSlotCollector {
        slots,
        shadowed: FxHashSet::default(),
        hits: Vec::new(),
        used: FxHashSet::default(),
    };
    collector.visit_expression(expr);
    collector.hits.sort_by_key(|(s, _)| s.start);

    // Strip TypeScript `as const` / type assertions minimally from emitted JS expressions.
    let mut ts_strips: Vec<Span> = Vec::new();
    let mut strip_visitor = TsAssertionStripper { strips: &mut ts_strips };
    strip_visitor.visit_expression(expr);
    ts_strips.sort_by_key(|s| s.start);

    let mut out = String::with_capacity((base_span.end - base_span.start) as usize + 32);
    let mut cursor = base_span.start;

    // Combine identifier replacements and TS `as ...` removals cleanly by offset.
    enum Edit {
        Replace(Span, String),
        Remove(Span),
    }
    let mut edits: Vec<Edit> = Vec::new();
    for (sp, name) in collector.hits {
        edits.push(Edit::Replace(sp, format!("$f.s.{name}")));
    }
    for sp in ts_strips {
        edits.push(Edit::Remove(sp));
    }
    edits.sort_by_key(|e| match e {
        Edit::Replace(s, _) | Edit::Remove(s) => s.start,
    });

    for edit in edits {
        match edit {
            Edit::Replace(sp, rep) => {
                if sp.start >= cursor && sp.end <= base_span.end {
                    out.push_str(&source[cursor as usize..sp.start as usize]);
                    out.push_str(&rep);
                    cursor = sp.end;
                }
            }
            Edit::Remove(sp) => {
                if sp.start >= cursor && sp.end <= base_span.end {
                    out.push_str(&source[cursor as usize..sp.start as usize]);
                    cursor = sp.end;
                }
            }
        }
    }
    if cursor <= base_span.end {
        out.push_str(&source[cursor as usize..base_span.end as usize]);
    }

    let mut used_vec: Vec<String> = collector.used.into_iter().collect();
    used_vec.sort();
    (out, used_vec)
}

struct TsAssertionStripper<'a> {
    strips: &'a mut Vec<Span>,
}

impl<'a> Visit<'a> for TsAssertionStripper<'a> {
    fn visit_ts_as_expression(&mut self, expr: &oxc_ast::ast::TSAsExpression<'a>) {
        // Strip everything from end of inner expression to end of TSAsExpression (` as const`)
        self.strips.push(Span::new(expr.expression.span().end, expr.span.end));
        self.visit_expression(&expr.expression);
    }
}

struct FreeSlotCollector<'a> {
    slots: &'a FxHashSet<String>,
    shadowed: FxHashSet<String>,
    hits: Vec<(Span, String)>,
    used: FxHashSet<String>,
}

impl<'a> Visit<'a> for FreeSlotCollector<'a> {
    fn visit_arrow_function_expression(&mut self, arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>) {
        let mut added = Vec::new();
        for p in &arrow.params.items {
            collect_pattern_names(&p.pattern, &mut added);
        }
        for n in &added {
            self.shadowed.insert(n.clone());
        }
        walk::walk_arrow_function_expression(self, arrow);
        for n in added {
            self.shadowed.remove(&n);
        }
    }

    fn visit_object_property(&mut self, prop: &oxc_ast::ast::ObjectProperty<'a>) {
        if prop.shorthand {
            if let Expression::Identifier(id) = &prop.value {
                let name = id.name.as_str();
                if self.slots.contains(name) && !self.shadowed.contains(name) {
                    // Rewrite shorthand `{ holdId }` -> `{ holdId: $f.s.holdId }`
                    self.hits.push((id.span, format!("{name}: $f.s.{name}")));
                    self.used.insert(name.to_owned());
                    return;
                }
            }
        }
        // Visit computed key or value only (never static property key!)
        if !matches!(&prop.key, PropertyKey::StaticIdentifier(_) | PropertyKey::PrivateIdentifier(_)) {
            self.visit_property_key(&prop.key);
        }
        self.visit_expression(&prop.value);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        let name = id.name.as_str();
        if self.slots.contains(name) && !self.shadowed.contains(name) {
            self.hits.push((id.span, name.to_owned()));
            self.used.insert(name.to_owned());
        }
    }
}

fn collect_pattern_names(pat: &BindingPattern<'_>, out: &mut Vec<String>) {
    match pat {
        BindingPattern::BindingIdentifier(id) => out.push(id.name.as_str().to_owned()),
        BindingPattern::ObjectPattern(obj) => {
            for p in &obj.properties {
                collect_pattern_names(&p.value, out);
            }
            if let Some(ref rest) = obj.rest {
                collect_pattern_names(&rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in &arr.elements {
                if let Some(pat) = elem.as_binding_pattern() {
                    collect_pattern_names(pat, out);
                }
            }
        }
        BindingPattern::AssignmentPattern(ap) => collect_pattern_names(&ap.left, out),
    }
}

struct CfgBuilder<'a> {
    source: &'a str,
    export_name: String,
    durable_name: String,
    param_ctx: String,
    param_input: Option<String>,
    slots_order: Vec<String>,
    slots_set: FxHashSet<String>,
    blocks: Vec<CfgBlock>,
    ex_table: Vec<ExRegion>,
    current_pc: usize,
}

impl<'a> CfgBuilder<'a> {
    fn new(
        source: &'a str,
        export_name: String,
        durable_name: String,
        param_ctx: String,
        param_input: Option<String>,
    ) -> Self {
        let mut slots_order = Vec::new();
        let mut slots_set = FxHashSet::default();
        if let Some(ref inp) = param_input {
            slots_order.push(inp.clone());
            slots_set.insert(inp.clone());
        }
        let entry = CfgBlock {
            pc: 0,
            instrs: Vec::new(),
            term: CfgTerminator::Return {
                expr_js: None,
                used_slots: Vec::new(),
            },
            live_in: Vec::new(),
            live_out: Vec::new(),
        };
        Self {
            source,
            export_name,
            durable_name,
            param_ctx,
            param_input,
            slots_order,
            slots_set,
            blocks: vec![entry],
            ex_table: Vec::new(),
            current_pc: 0,
        }
    }

    fn declare_slot(&mut self, name: &str) {
        if self.slots_set.insert(name.to_owned()) {
            self.slots_order.push(name.to_owned());
        }
    }

    fn new_block(&mut self) -> usize {
        let pc = self.blocks.len();
        self.blocks.push(CfgBlock {
            pc,
            instrs: Vec::new(),
            term: CfgTerminator::Return {
                expr_js: None,
                used_slots: Vec::new(),
            },
            live_in: Vec::new(),
            live_out: Vec::new(),
        });
        pc
    }

    fn lower_body(&mut self, body: &FunctionBody<'_>) {
        // Pre-scan all local variable declarations so slot set is complete before expression rewrites.
        let mut decl_names = Vec::new();
        scan_decl_names(&body.statements, &mut decl_names);
        for n in decl_names {
            self.declare_slot(&n);
        }
        self.lower_stmts(&body.statements);
    }

    fn lower_stmts(&mut self, stmts: &[Statement<'_>]) {
        for stmt in stmts {
            self.lower_stmt(stmt);
        }
    }

    fn classify_suspend(&self, expr: &Expression<'_>) -> Option<(SuspendKind, String)> {
        let Expression::CallExpression(call) = expr else {
            return None;
        };
        match &call.callee {
            Expression::StaticMemberExpression(m) => {
                if !matches!(&m.object, Expression::Identifier(id) if id.name.as_str() == self.param_ctx) {
                    return None;
                }
                let kind = match m.property.name.as_str() {
                    "step" => SuspendKind::Step,
                    "mutate" => SuspendKind::Mutate,
                    "sleep" => SuspendKind::Sleep,
                    "waitEvent" => SuspendKind::WaitEvent,
                    "now" => SuspendKind::Now,
                    "all" => SuspendKind::All,
                    "race" => SuspendKind::Race,
                    "map" => SuspendKind::Map,
                    "continueAsNew" => SuspendKind::ContinueAsNew,
                    _ => return None,
                };
                let label = call
                    .arguments
                    .first()
                    .and_then(|a| match a {
                        Argument::StringLiteral(s) => s.value.as_str().map(str::to_owned),
                        _ => None,
                    })
                    .unwrap_or_else(|| format!("{}_{}", m.property.name, self.current_pc));
                Some((kind, label))
            }
            Expression::Identifier(id) if id.name == "durableGenerate" => {
                let label = call
                    .arguments
                    .get(1)
                    .and_then(|a| match a {
                        Argument::StringLiteral(s) => s.value.as_str().map(str::to_owned),
                        _ => None,
                    })
                    .unwrap_or_else(|| format!("ai_{}", self.current_pc));
                Some((SuspendKind::DurableGenerate, label))
            }
            _ => None,
        }
    }

    fn lower_stmt(&mut self, stmt: &Statement<'_>) {
        match stmt {
            Statement::VariableDeclaration(vd) => {
                for decl in &vd.declarations {
                    let BindingPattern::BindingIdentifier(id) = &decl.id else {
                        continue;
                    };
                    let slot = id.name.as_str().to_owned();
                    self.declare_slot(&slot);
                    let Some(ref init) = decl.init else {
                        continue;
                    };
                    if let Expression::AwaitExpression(aw) = init {
                        if let Some((kind, label)) = self.classify_suspend(&aw.argument) {
                            let (op_js, used) =
                                rewrite_expr_with_slots(self.source, &aw.argument, &self.slots_set);
                            let resume_pc = self.new_block();
                            self.blocks[self.current_pc].term = CfgTerminator::Suspend {
                                kind,
                                label,
                                op_expr_js: op_js,
                                used_slots: used,
                                result_slot: Some(slot),
                                resume_pc,
                            };
                            self.current_pc = resume_pc;
                            continue;
                        }
                    }
                    let (expr_js, used) =
                        rewrite_expr_with_slots(self.source, init, &self.slots_set);
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot,
                        expr_js,
                        used_slots: used,
                    });
                }
            }
            Statement::ExpressionStatement(es) => {
                if let Expression::AwaitExpression(aw) = &es.expression {
                    if let Some((kind, label)) = self.classify_suspend(&aw.argument) {
                        if kind == SuspendKind::ContinueAsNew {
                            let input_js = match &aw.argument {
                                Expression::CallExpression(c) => c
                                    .arguments
                                    .first()
                                    .map(|a| {
                                        let sp = a.span();
                                        self.source[sp.start as usize..sp.end as usize].to_owned()
                                    })
                                    .unwrap_or_else(|| "undefined".into()),
                                _ => "undefined".into(),
                            };
                            self.blocks[self.current_pc].term = CfgTerminator::ContinueAsNew {
                                input_js,
                                used_slots: Vec::new(),
                            };
                            self.current_pc = self.new_block();
                            return;
                        }
                        let (op_js, used) =
                            rewrite_expr_with_slots(self.source, &aw.argument, &self.slots_set);
                        let resume_pc = self.new_block();
                        self.blocks[self.current_pc].term = CfgTerminator::Suspend {
                            kind,
                            label,
                            op_expr_js: op_js,
                            used_slots: used,
                            result_slot: None,
                            resume_pc,
                        };
                        self.current_pc = resume_pc;
                        return;
                    }
                }
                let (expr_js, used) =
                    rewrite_expr_with_slots(self.source, &es.expression, &self.slots_set);
                self.blocks[self.current_pc].instrs.push(CfgInstr::ExecExpr {
                    expr_js,
                    used_slots: used,
                });
            }
            Statement::IfStatement(if_stmt) => {
                let (cond_js, used) =
                    rewrite_expr_with_slots(self.source, &if_stmt.test, &self.slots_set);
                let header_pc = self.current_pc;
                let then_pc = self.new_block();
                let else_pc = self.new_block();
                let merge_pc = self.new_block();

                self.blocks[header_pc].term = CfgTerminator::Branch {
                    cond_js,
                    used_slots: used,
                    then_pc,
                    else_pc,
                };

                self.current_pc = then_pc;
                self.lower_stmt(&if_stmt.consequent);
                if matches!(self.blocks[self.current_pc].term, CfgTerminator::Return { expr_js: None, .. }) {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: merge_pc,
                        bump_loop: false,
                    };
                }

                self.current_pc = else_pc;
                if let Some(ref alt) = if_stmt.alternate {
                    self.lower_stmt(alt);
                }
                if matches!(self.blocks[self.current_pc].term, CfgTerminator::Return { expr_js: None, .. }) {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: merge_pc,
                        bump_loop: false,
                    };
                }
                self.current_pc = merge_pc;
            }
            Statement::WhileStatement(wh) => {
                let cond_pc = self.new_block();
                let body_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: false,
                };
                let (cond_js, used) =
                    rewrite_expr_with_slots(self.source, &wh.test, &self.slots_set);
                self.blocks[cond_pc].term = CfgTerminator::Branch {
                    cond_js,
                    used_slots: used,
                    then_pc: body_pc,
                    else_pc: exit_pc,
                };

                self.current_pc = body_pc;
                self.lower_stmt(&wh.body);
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: true, // bumps $f.$loop++ on back-edge!
                };
                self.current_pc = exit_pc;
            }
            Statement::TryStatement(ts) => {
                let try_start_pc = self.new_block();
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: try_start_pc,
                    bump_loop: false,
                };
                self.current_pc = try_start_pc;
                self.lower_stmts(&ts.block.body);
                let try_end_pc = self.current_pc;

                let after_pc = self.new_block();
                let finally_pc = ts.finalizer.as_ref().map(|_| self.new_block());
                let normal_target = finally_pc.unwrap_or(after_pc);

                if matches!(self.blocks[try_end_pc].term, CfgTerminator::Return { expr_js: None, .. }) {
                    self.blocks[try_end_pc].term = CfgTerminator::Jump {
                        target_pc: normal_target,
                        bump_loop: false,
                    };
                }

                let (catch_pc, catch_slot) = if let Some(ref handler) = ts.handler {
                    let cpc = self.new_block();
                    let cslot = handler.param.as_ref().and_then(|p| match &p.pattern {
                        BindingPattern::BindingIdentifier(id) => {
                            let name = id.name.as_str().to_owned();
                            self.declare_slot(&name);
                            Some(name)
                        }
                        _ => None,
                    });
                    self.current_pc = cpc;
                    self.lower_stmts(&handler.body.body);
                    if matches!(self.blocks[self.current_pc].term, CfgTerminator::Return { expr_js: None, .. }) {
                        self.blocks[self.current_pc].term = CfgTerminator::Jump {
                            target_pc: normal_target,
                            bump_loop: false,
                        };
                    }
                    (Some(cpc), cslot)
                } else {
                    (None, None)
                };

                if let (Some(fpc), Some(fin)) = (finally_pc, &ts.finalizer) {
                    self.current_pc = fpc;
                    self.lower_stmts(&fin.body);
                    self.blocks[self.current_pc].term = CfgTerminator::EndFinally;
                }

                self.ex_table.push(ExRegion {
                    try_start_pc,
                    try_end_pc,
                    catch_pc,
                    catch_slot,
                    finally_pc,
                    after_finally_pc: after_pc,
                });
                self.current_pc = after_pc;
            }
            Statement::BlockStatement(bs) => self.lower_stmts(&bs.body),
            Statement::ReturnStatement(ret) => {
                let (expr_js, used) = match &ret.argument {
                    Some(arg) => {
                        let (js, u) = rewrite_expr_with_slots(self.source, arg, &self.slots_set);
                        (Some(js), u)
                    }
                    None => (None, Vec::new()),
                };
                self.blocks[self.current_pc].term = CfgTerminator::Return {
                    expr_js,
                    used_slots: used,
                };
            }
            Statement::ThrowStatement(th) => {
                let (expr_js, used) =
                    rewrite_expr_with_slots(self.source, &th.argument, &self.slots_set);
                self.blocks[self.current_pc].term = CfgTerminator::Throw {
                    expr_js,
                    used_slots: used,
                };
            }
            _ => {}
        }
    }

    fn finish(mut self) -> CfgFunction {
        // Real backward bitset liveness analysis across CFG + EX_TABLE edges!
        let n = self.blocks.len();
        let slot_to_idx: FxHashMap<String, usize> = self
            .slots_order
            .iter()
            .enumerate()
            .map(|(i, s)| (s.clone(), i))
            .collect();

        let mut uses: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        let mut defs: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        let mut succs: Vec<Vec<usize>> = vec![Vec::new(); n];

        for b in &self.blocks {
            let mut blk_def = FxHashSet::default();
            let mut blk_use = FxHashSet::default();
            for instr in &b.instrs {
                match instr {
                    CfgInstr::BindSlot { slot, used_slots, .. } => {
                        for u in used_slots {
                            if let Some(&idx) = slot_to_idx.get(u) {
                                if !blk_def.contains(&idx) {
                                    blk_use.insert(idx);
                                }
                            }
                        }
                        if let Some(&idx) = slot_to_idx.get(slot) {
                            blk_def.insert(idx);
                        }
                    }
                    CfgInstr::ExecExpr { used_slots, .. } => {
                        for u in used_slots {
                            if let Some(&idx) = slot_to_idx.get(u) {
                                if !blk_def.contains(&idx) {
                                    blk_use.insert(idx);
                                }
                            }
                        }
                    }
                    CfgInstr::NullSlots(_) => {}
                }
            }
            match &b.term {
                CfgTerminator::Jump { target_pc, .. } => succs[b.pc].push(*target_pc),
                CfgTerminator::Branch { used_slots, then_pc, else_pc, .. } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u) {
                            if !blk_def.contains(&idx) {
                                blk_use.insert(idx);
                            }
                        }
                    }
                    succs[b.pc].push(*then_pc);
                    succs[b.pc].push(*else_pc);
                }
                CfgTerminator::Suspend { used_slots, result_slot, resume_pc, .. } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u) {
                            if !blk_def.contains(&idx) {
                                blk_use.insert(idx);
                            }
                        }
                    }
                    if let Some(rs) = result_slot {
                        if let Some(&idx) = slot_to_idx.get(rs) {
                            // result_slot is defined on resume entry (before resume_pc runs)
                            defs[*resume_pc].insert(idx);
                        }
                    }
                    succs[b.pc].push(*resume_pc);
                }
                CfgTerminator::Return { used_slots, .. }
                | CfgTerminator::Throw { used_slots, .. }
                | CfgTerminator::ContinueAsNew { used_slots, .. } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u) {
                            if !blk_def.contains(&idx) {
                                blk_use.insert(idx);
                            }
                        }
                    }
                }
                CfgTerminator::EndFinally => {}
            }
            // Add EX_TABLE edges so variables used in catch/finally stay live!
            for ex in &self.ex_table {
                if b.pc >= ex.try_start_pc && b.pc <= ex.try_end_pc {
                    if let Some(cpc) = ex.catch_pc {
                        succs[b.pc].push(cpc);
                    }
                    if let Some(fpc) = ex.finally_pc {
                        succs[b.pc].push(fpc);
                    }
                }
            }
            uses[b.pc] = blk_use;
            defs[b.pc].extend(blk_def);
        }

        let mut live_in: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        let mut live_out: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        loop {
            let mut changed = false;
            for pc in (0..n).rev() {
                let mut new_out = FxHashSet::default();
                for &s in &succs[pc] {
                    new_out.extend(&live_in[s]);
                }
                let mut new_in = uses[pc].clone();
                for &v in &new_out {
                    if !defs[pc].contains(&v) {
                        new_in.insert(v);
                    }
                }
                if new_out != live_out[pc] || new_in != live_in[pc] {
                    live_out[pc] = new_out;
                    live_in[pc] = new_in;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        let mut checkpoints = Vec::new();
        for b in &mut self.blocks {
            let mut li: Vec<String> = live_in[b.pc]
                .iter()
                .map(|&i| self.slots_order[i].clone())
                .collect();
            let mut lo: Vec<String> = live_out[b.pc]
                .iter()
                .map(|&i| self.slots_order[i].clone())
                .collect();
            li.sort();
            lo.sort();
            b.live_in = li;
            b.live_out = lo.clone();

            if let CfgTerminator::Suspend {
                ref kind,
                ref label,
                resume_pc,
                ..
            } = b.term
            {
                let mut live_at_suspend: Vec<String> = live_in[resume_pc]
                    .iter()
                    .map(|&i| self.slots_order[i].clone())
                    .collect();
                live_at_suspend.sort();
                checkpoints.push(CheckpointMeta {
                    pc: b.pc,
                    resume_pc,
                    kind: kind.clone(),
                    label: label.clone(),
                    live_slots: live_at_suspend,
                });
            }
        }

        let digest = Sha256::digest(
            serde_json::to_string(&(&self.durable_name, &self.blocks, &self.ex_table))
                .unwrap()
                .as_bytes(),
        );
        let bundle_hash = format!("sha256:{}", hex::encode(digest));

        CfgFunction {
            export_name: self.export_name,
            durable_name: self.durable_name,
            param_ctx: self.param_ctx,
            param_input: self.param_input,
            slots: self.slots_order,
            blocks: self.blocks,
            ex_table: self.ex_table,
            checkpoints,
            bundle_hash,
        }
    }
}

fn scan_decl_names(stmts: &[Statement<'_>], out: &mut Vec<String>) {
    for stmt in stmts {
        match stmt {
            Statement::VariableDeclaration(vd) => {
                for decl in &vd.declarations {
                    collect_pattern_names(&decl.id, out);
                }
            }
            Statement::IfStatement(ifs) => {
                scan_decl_names(std::slice::from_ref(&ifs.consequent), out);
                if let Some(ref alt) = ifs.alternate {
                    scan_decl_names(std::slice::from_ref(alt), out);
                }
            }
            Statement::WhileStatement(wh) => {
                scan_decl_names(std::slice::from_ref(&wh.body), out);
            }
            Statement::BlockStatement(bs) => scan_decl_names(&bs.body, out),
            Statement::TryStatement(ts) => {
                scan_decl_names(&ts.block.body, out);
                if let Some(ref h) = ts.handler {
                    if let Some(ref p) = h.param {
                        collect_pattern_names(&p.pattern, out);
                    }
                    scan_decl_names(&h.body.body, out);
                }
                if let Some(ref f) = ts.finalizer {
                    scan_decl_names(&f.body, out);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_cfg_and_exact_liveness_for_hero_refund_agent() {
        let src = r#"
        export const RefundAgent = premier.durable({ name: "refund-agent" }, async (ctx, req) => {
            const txId = ctx.uuid();
            const stripeKey = ctx.secret("STRIPE_KEY");
            const risk = await durableGenerate(ctx, "assess-risk", { prompt: req.reason });
            const hold = await ctx.step("hold-funds", {
                run: ({ secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents),
                compensate: (h, { secret }) => stripe.release(secret(stripeKey), h.holdId),
            });
            const decision = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
            if (!decision.approved) throw new Error("Manager declined");
            await ctx.step("capture", ({ secret }) => stripe.capture(secret(stripeKey), hold.holdId));
            return { status: "refunded" as const, holdId: hold.holdId, riskScore: risk.score };
        });
        "#;
        let module = build_cfg_module("refund.cell.ts", src);
        assert!(module.diagnostics.is_empty(), "diagnostics: {:?}", module.diagnostics);
        assert_eq!(module.functions.len(), 1);
        let f = &module.functions[0];
        let labels: Vec<&str> = f.checkpoints.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["assess-risk", "hold-funds", "await-mgr", "capture"]);
        // At `capture`, `req` is dead and `hold`, `risk` are live!
        let cap = &f.checkpoints[3];
        assert!(cap.live_slots.contains(&"hold".to_owned()));
        assert!(cap.live_slots.contains(&"risk".to_owned()));
        assert!(!cap.live_slots.contains(&"req".to_owned()), "req should be dead at capture: {:?}", cap.live_slots);
    }
}
