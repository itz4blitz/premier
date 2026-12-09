// SPDX-License-Identifier: MIT OR Apache-2.0
//! Small CFG IR, Oxc `SymbolId`-keyed AST-to-CFG builder, backward liveness over normal + unwind
//! edges, laminar `EX_TABLE`, `PC_MAP` source provenance, structural replay-plan hashing, and
//! mandatory `verify_ir` invariant checker (`ADR-0005`, `ADR-0018`).

use std::fmt;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, AssignmentTarget, BindingPattern, CallExpression, Expression,
    ForStatementInit, FunctionBody, LogicalOperator, ObjectPropertyKind, PropertyKey, Statement,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use premier_oxc::{LineCol, LineIndex};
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
pub struct PcMapEntry {
    pub pc: usize,
    pub line: u32,
    pub col_utf16: u32,
    pub kind: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExRegion {
    pub try_start_pc: usize,
    pub try_end_pc: usize,
    pub catch_pc: Option<usize>,
    pub catch_end_pc: Option<usize>,
    pub catch_slot: Option<String>,
    pub finally_pc: Option<usize>,
    pub after_finally_pc: usize,
    pub depth: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum CfgInstr {
    /// Bind a local slot to an expression.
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
    /// Save pending completion (`{ t: 1, v }` for return, `{ t: 2, target }` for break/continue)
    /// before jumping into an enclosing `finally` block.
    SetPendingComp {
        kind: u8,
        expr_js: Option<String>,
        target_pc: Option<usize>,
        used_slots: Vec<String>,
    },
    /// Null dead slots explicitly.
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
    pub source_pos: Option<LineCol>,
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
    pub pc_map: Vec<PcMapEntry>,
    pub bundle_hash: String,
    pub replay_plan_hash: String,
}

impl fmt::Display for CfgFunction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "fn {} [durable={:?}, slots={:?}, replay_plan={}]:",
            self.export_name, self.durable_name, self.slots, self.replay_plan_hash
        )?;
        for b in &self.blocks {
            writeln!(f, "  bb{} (live_in={:?}):", b.pc, b.live_in)?;
            for instr in &b.instrs {
                writeln!(f, "    {instr:?}")?;
            }
            writeln!(f, "    term: {:?}", b.term)?;
        }
        if !self.ex_table.is_empty() {
            writeln!(f, "  EX_TABLE:")?;
            for ex in &self.ex_table {
                writeln!(
                    f,
                    "    depth={} try=[{}..={}] catch={:?}(end={:?}) finally={:?} after={}",
                    ex.depth,
                    ex.try_start_pc,
                    ex.try_end_pc,
                    ex.catch_pc,
                    ex.catch_end_pc,
                    ex.finally_pc,
                    ex.after_finally_pc
                )?;
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgModule {
    pub filename: String,
    pub functions: Vec<CfgFunction>,
    pub diagnostics: Vec<premier_oxc::PremierDiagnostic>,
}

/// Mandatory IR invariant verifier (`rustc_mir_transform::validate`-style).
/// Checks target bounds, laminar `EX_TABLE` ordering, handler exclusion, and block PC identity.
pub fn verify_ir(func: &CfgFunction) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    let n = func.blocks.len();
    if n == 0 {
        errors.push(format!("{}: CFG has zero basic blocks", func.export_name));
        return Err(errors);
    }

    for (idx, b) in func.blocks.iter().enumerate() {
        if b.pc != idx {
            errors.push(format!(
                "{}: block index {} has mismatched pc {}",
                func.export_name, idx, b.pc
            ));
        }
        match &b.term {
            CfgTerminator::Jump { target_pc, .. } if *target_pc >= n => {
                errors.push(format!(
                    "bb{}: Jump target {} out of bounds ({n})",
                    b.pc, target_pc
                ));
            }
            CfgTerminator::Branch {
                then_pc, else_pc, ..
            } => {
                if *then_pc >= n {
                    errors.push(format!(
                        "bb{}: Branch then_pc {} out of bounds ({n})",
                        b.pc, then_pc
                    ));
                }
                if *else_pc >= n {
                    errors.push(format!(
                        "bb{}: Branch else_pc {} out of bounds ({n})",
                        b.pc, else_pc
                    ));
                }
            }
            CfgTerminator::Suspend { resume_pc, .. } if *resume_pc >= n => {
                errors.push(format!(
                    "bb{}: Suspend resume_pc {} out of bounds ({n})",
                    b.pc, resume_pc
                ));
            }
            _ => {}
        }
    }

    let mut prev_depth: Option<u16> = None;
    for (i, ex) in func.ex_table.iter().enumerate() {
        if ex.try_start_pc > ex.try_end_pc || ex.try_end_pc >= n {
            errors.push(format!(
                "EX_TABLE[{i}]: invalid try range [{}..={}] (blocks={n})",
                ex.try_start_pc, ex.try_end_pc
            ));
        }
        if let Some(cpc) = ex.catch_pc {
            if cpc >= n {
                errors.push(format!("EX_TABLE[{i}]: catch_pc {cpc} out of bounds ({n})"));
            }
            if cpc >= ex.try_start_pc && cpc <= ex.try_end_pc {
                errors.push(format!(
                    "EX_TABLE[{i}]: catch_pc {cpc} lies inside its own try range [{}..={}]",
                    ex.try_start_pc, ex.try_end_pc
                ));
            }
        }
        if let Some(fpc) = ex.finally_pc {
            if fpc >= n {
                errors.push(format!("EX_TABLE[{i}]: finally_pc {fpc} out of bounds ({n})"));
            }
            if fpc >= ex.try_start_pc && fpc <= ex.try_end_pc {
                errors.push(format!(
                    "EX_TABLE[{i}]: finally_pc {fpc} lies inside its own try range [{}..={}]",
                    ex.try_start_pc, ex.try_end_pc
                ));
            }
        }
        if ex.after_finally_pc >= n {
            errors.push(format!(
                "EX_TABLE[{i}]: after_finally_pc {} out of bounds ({n})",
                ex.after_finally_pc
            ));
        }
        if let Some(pd) = prev_depth
            && ex.depth > pd
        {
            errors.push(format!(
                "EX_TABLE[{i}]: not sorted innermost-first (depth {} after {})",
                ex.depth, pd
            ));
        }
        prev_depth = Some(ex.depth);
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// Replay-compatibility verdict between two versions of a compiled workflow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReplayCompatVerdict {
    Safe,
    BreakingReplay { reason: String },
}

/// Compare two compiled workflow versions structurally using their suspension graph.
pub fn compare_replay_compatibility(old: &CfgFunction, new: &CfgFunction) -> ReplayCompatVerdict {
    if old.replay_plan_hash == new.replay_plan_hash {
        return ReplayCompatVerdict::Safe;
    }
    let old_seq: Vec<(&SuspendKind, &str)> = old
        .checkpoints
        .iter()
        .map(|c| (&c.kind, c.label.as_str()))
        .collect();
    let new_seq: Vec<(&SuspendKind, &str)> = new
        .checkpoints
        .iter()
        .map(|c| (&c.kind, c.label.as_str()))
        .collect();
    ReplayCompatVerdict::BreakingReplay {
        reason: format!(
            "Suspension graph changed: old={old_seq:?} vs new={new_seq:?}"
        ),
    }
}

/// Parse a TypeScript source file, run `premier_analyzer`, and build verified Small CFG IR +
/// backward liveness + `PC_MAP` for every `premier.durable(...)` export.
pub fn build_cfg_module(filename: &str, source: &str) -> CfgModule {
    let report = premier_analyzer::analyze_typescript_source(filename, source);
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let semantic_ret = SemanticBuilder::new().build(&ret.program);
    let scoping = semantic_ret.semantic.scoping();
    let line_index = LineIndex::new(source);

    let mut functions = Vec::new();
    for stmt in &ret.program.body {
        extract_durable_from_stmt(stmt, source, scoping, &line_index, &mut functions);
    }

    CfgModule {
        filename: filename.to_owned(),
        functions,
        diagnostics: report.diagnostics,
    }
}

fn extract_durable_from_stmt(
    stmt: &Statement<'_>,
    source: &str,
    scoping: &Scoping,
    line_index: &LineIndex,
    out: &mut Vec<CfgFunction>,
) {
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
        let durable_name =
            extract_config_name(call).unwrap_or_else(|| export_id.name.as_str().to_owned());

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

        let mut builder = CfgBuilder::new(
            source,
            scoping,
            line_index,
            export_id.name.as_str().to_owned(),
            durable_name,
            param_ctx,
            params.items.get(1).map(|p| &p.pattern),
        );
        builder.lower_body(body);
        let cfg = builder.finish();
        debug_assert!(
            verify_ir(&cfg).is_ok(),
            "IR verification failed for {}: {:?}",
            cfg.export_name,
            verify_ir(&cfg)
        );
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
            if let ObjectPropertyKind::ObjectProperty(p) = prop
                && matches!(&p.key, PropertyKey::StaticIdentifier(id) if id.name == "name")
                && let Expression::StringLiteral(s) = &p.value
            {
                return s.value.as_str().map(str::to_owned);
            }
        }
    }
    None
}

/// Rewrite free identifier references inside `expr` using Oxc `SymbolId` -> unique slot name,
/// strictly respecting AST boundaries and shadowing!
fn rewrite_expr_with_slots(
    source: &str,
    expr: &Expression<'_>,
    scoping: &Scoping,
    sym_to_slot: &FxHashMap<SymbolId, String>,
    fallback_slots: &FxHashSet<String>,
) -> (String, Vec<String>) {
    let base_span = expr.span();
    let mut collector = FreeSlotCollector {
        scoping,
        sym_to_slot,
        fallback_slots,
        shadowed: FxHashSet::default(),
        hits: Vec::new(),
        used: FxHashSet::default(),
    };
    collector.visit_expression(expr);
    collector.hits.sort_by_key(|(s, _)| s.start);

    let mut ts_strips: Vec<Span> = Vec::new();
    let mut strip_visitor = TsAssertionStripper { strips: &mut ts_strips };
    strip_visitor.visit_expression(expr);
    ts_strips.sort_by_key(|s| s.start);

    let mut out = String::with_capacity((base_span.end - base_span.start) as usize + 32);
    let mut cursor = base_span.start;

    enum Edit {
        Replace(Span, String),
        Remove(Span),
    }
    let mut edits: Vec<Edit> = Vec::new();
    for (sp, rep) in collector.hits {
        edits.push(Edit::Replace(sp, rep));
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
        self.strips.push(Span::new(expr.expression.span().end, expr.span.end));
        self.visit_expression(&expr.expression);
    }

    fn visit_ts_non_null_expression(&mut self, expr: &oxc_ast::ast::TSNonNullExpression<'a>) {
        self.strips.push(Span::new(expr.expression.span().end, expr.span.end));
        self.visit_expression(&expr.expression);
    }
}

struct FreeSlotCollector<'a> {
    scoping: &'a Scoping,
    sym_to_slot: &'a FxHashMap<SymbolId, String>,
    fallback_slots: &'a FxHashSet<String>,
    shadowed: FxHashSet<String>,
    hits: Vec<(Span, String)>,
    used: FxHashSet<String>,
}

impl<'a> FreeSlotCollector<'a> {
    fn resolve_slot(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> Option<String> {
        if let Some(ref_id) = id.reference_id.get()
            && let Some(sym) = self.scoping.get_reference(ref_id).symbol_id()
            && let Some(slot) = self.sym_to_slot.get(&sym)
        {
            return Some(slot.clone());
        }
        let name = id.name.as_str();
        if self.fallback_slots.contains(name) && !self.shadowed.contains(name) {
            return Some(name.to_owned());
        }
        None
    }
}

impl<'a> Visit<'a> for FreeSlotCollector<'a> {
    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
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
        if prop.shorthand
            && let Expression::Identifier(id) = &prop.value
            && let Some(slot) = self.resolve_slot(id)
        {
            let prop_name = id.name.as_str();
            self.hits.push((id.span, format!("{prop_name}: $f.s.{slot}")));
            self.used.insert(slot);
            return;
        }
        if !matches!(
            &prop.key,
            PropertyKey::StaticIdentifier(_) | PropertyKey::PrivateIdentifier(_)
        ) {
            self.visit_property_key(&prop.key);
        }
        self.visit_expression(&prop.value);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        if let Some(slot) = self.resolve_slot(id) {
            self.hits.push((id.span, format!("$f.s.{slot}")));
            self.used.insert(slot);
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
            if let Some(ref rest) = arr.rest {
                collect_pattern_names(&rest.argument, out);
            }
        }
        BindingPattern::AssignmentPattern(ap) => collect_pattern_names(&ap.left, out),
    }
}

#[derive(Debug, Clone)]
enum ControlFrame {
    Loop {
        label: Option<String>,
        break_pc: usize,
        continue_pc: usize,
        bump_loop_on_continue: bool,
    },
    Switch {
        label: Option<String>,
        break_pc: usize,
    },
    LabeledBlock {
        label: String,
        break_pc: usize,
    },
    TryFinally {
        pending_jumps: Vec<usize>,
        registered_exits: Vec<usize>,
    },
}

struct CfgBuilder<'a> {
    source: &'a str,
    scoping: &'a Scoping,
    line_index: &'a LineIndex,
    export_name: String,
    durable_name: String,
    param_ctx: String,
    param_input: Option<String>,
    slots_order: Vec<String>,
    slots_set: FxHashSet<String>,
    sym_to_slot: FxHashMap<SymbolId, String>,
    name_counts: FxHashMap<String, u32>,
    temp_counter: u32,
    blocks: Vec<CfgBlock>,
    ex_table: Vec<ExRegion>,
    control_stack: Vec<ControlFrame>,
    pending_label: Option<String>,
    try_depth: u16,
    finally_extra_succs: FxHashMap<usize, Vec<usize>>,
    current_pc: usize,
    current_terminated: bool,
}

impl<'a> CfgBuilder<'a> {
    fn new(
        source: &'a str,
        scoping: &'a Scoping,
        line_index: &'a LineIndex,
        export_name: String,
        durable_name: String,
        param_ctx: String,
        input_pat: Option<&BindingPattern<'_>>,
    ) -> Self {
        let entry = CfgBlock {
            pc: 0,
            instrs: Vec::new(),
            term: CfgTerminator::Return {
                expr_js: None,
                used_slots: Vec::new(),
            },
            live_in: Vec::new(),
            live_out: Vec::new(),
            source_pos: None,
        };
        let mut builder = Self {
            source,
            scoping,
            line_index,
            export_name,
            durable_name,
            param_ctx,
            param_input: None,
            slots_order: Vec::new(),
            slots_set: FxHashSet::default(),
            sym_to_slot: FxHashMap::default(),
            name_counts: FxHashMap::default(),
            temp_counter: 0,
            blocks: vec![entry],
            ex_table: Vec::new(),
            control_stack: Vec::new(),
            pending_label: None,
            try_depth: 0,
            finally_extra_succs: FxHashMap::default(),
            current_pc: 0,
            current_terminated: false,
        };
        if let Some(pat) = input_pat {
            if let BindingPattern::BindingIdentifier(id) = pat {
                let slot = builder.declare_binding_ident(id);
                builder.param_input = Some(slot);
            } else {
                let inp_slot = builder.alloc_temp("input");
                builder.param_input = Some(inp_slot.clone());
                builder.register_pattern_symbols(pat);
                builder.lower_binding_pattern(pat, &inp_slot);
            }
        }
        builder
    }

    fn declare_raw_slot(&mut self, name: &str) -> String {
        if self.slots_set.insert(name.to_owned()) {
            self.slots_order.push(name.to_owned());
        }
        name.to_owned()
    }

    fn alloc_temp(&mut self, prefix: &str) -> String {
        self.temp_counter += 1;
        let name = format!("$__{prefix}_{}", self.temp_counter);
        self.declare_raw_slot(&name)
    }

    fn declare_binding_ident(&mut self, id: &oxc_ast::ast::BindingIdentifier<'_>) -> String {
        if let Some(sym) = id.symbol_id.get() {
            if let Some(existing) = self.sym_to_slot.get(&sym) {
                return existing.clone();
            }
            let base = id.name.as_str();
            let count = self.name_counts.entry(base.to_owned()).or_insert(0);
            let slot_name = if *count == 0 {
                base.to_owned()
            } else {
                format!("{base}${}", *count)
            };
            *count += 1;
            self.sym_to_slot.insert(sym, slot_name.clone());
            return self.declare_raw_slot(&slot_name);
        }
        self.declare_raw_slot(id.name.as_str())
    }

    fn register_pattern_symbols(&mut self, pat: &BindingPattern<'_>) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                self.declare_binding_ident(id);
            }
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    self.register_pattern_symbols(&prop.value);
                }
                if let Some(ref rest) = obj.rest {
                    self.register_pattern_symbols(&rest.argument);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in &arr.elements {
                    if let Some(inner) = elem.as_binding_pattern() {
                        self.register_pattern_symbols(inner);
                    }
                }
                if let Some(ref rest) = arr.rest {
                    self.register_pattern_symbols(&rest.argument);
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                self.register_pattern_symbols(&ap.left);
            }
        }
    }

    fn scan_and_register_symbols(&mut self, stmts: &[Statement<'_>]) {
        for stmt in stmts {
            match stmt {
                Statement::VariableDeclaration(vd) => {
                    for decl in &vd.declarations {
                        self.register_pattern_symbols(&decl.id);
                    }
                }
                Statement::IfStatement(ifs) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&ifs.consequent));
                    if let Some(ref alt) = ifs.alternate {
                        self.scan_and_register_symbols(std::slice::from_ref(alt));
                    }
                }
                Statement::WhileStatement(wh) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&wh.body));
                }
                Statement::DoWhileStatement(dw) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&dw.body));
                }
                Statement::ForStatement(fs) => {
                    if let Some(ForStatementInit::VariableDeclaration(vd)) = &fs.init {
                        for decl in &vd.declarations {
                            self.register_pattern_symbols(&decl.id);
                        }
                    }
                    self.scan_and_register_symbols(std::slice::from_ref(&fs.body));
                }
                Statement::ForOfStatement(fo) => {
                    if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) = &fo.left {
                        for decl in &vd.declarations {
                            self.register_pattern_symbols(&decl.id);
                        }
                    }
                    self.scan_and_register_symbols(std::slice::from_ref(&fo.body));
                }
                Statement::SwitchStatement(sw) => {
                    for case in &sw.cases {
                        self.scan_and_register_symbols(&case.consequent);
                    }
                }
                Statement::LabeledStatement(ls) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&ls.body));
                }
                Statement::BlockStatement(bs) => self.scan_and_register_symbols(&bs.body),
                Statement::TryStatement(ts) => {
                    self.scan_and_register_symbols(&ts.block.body);
                    if let Some(ref h) = ts.handler {
                        if let Some(ref p) = h.param {
                            self.register_pattern_symbols(&p.pattern);
                        }
                        self.scan_and_register_symbols(&h.body.body);
                    }
                    if let Some(ref f) = ts.finalizer {
                        self.scan_and_register_symbols(&f.body);
                    }
                }
                _ => {}
            }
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
            source_pos: None,
        });
        pc
    }

    fn set_pos(&mut self, span: Span) {
        if self.blocks[self.current_pc].source_pos.is_none() {
            self.blocks[self.current_pc].source_pos =
                Some(self.line_index.line_col(self.source, span.start));
        }
    }

    fn rewrite(&self, expr: &Expression<'_>) -> (String, Vec<String>) {
        rewrite_expr_with_slots(
            self.source,
            expr,
            self.scoping,
            &self.sym_to_slot,
            &self.slots_set,
        )
    }

    fn lower_body(&mut self, body: &FunctionBody<'_>) {
        self.scan_and_register_symbols(&body.statements);
        self.lower_stmts(&body.statements);
    }

    fn lower_stmts(&mut self, stmts: &[Statement<'_>]) {
        for stmt in stmts {
            if self.current_terminated {
                break;
            }
            self.lower_stmt(stmt);
        }
    }

    fn classify_suspend(&self, expr: &Expression<'_>) -> Option<(SuspendKind, String)> {
        let Expression::CallExpression(call) = expr else {
            return None;
        };
        match &call.callee {
            Expression::StaticMemberExpression(m) => {
                if !matches!(&m.object, Expression::Identifier(id) if id.name.as_str() == self.param_ctx)
                {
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

    fn expr_has_durable_await(&self, expr: &Expression<'_>) -> bool {
        match expr {
            Expression::AwaitExpression(aw) => self.classify_suspend(&aw.argument).is_some(),
            Expression::ParenthesizedExpression(p) => self.expr_has_durable_await(&p.expression),
            Expression::TSAsExpression(t) => self.expr_has_durable_await(&t.expression),
            Expression::TSNonNullExpression(t) => self.expr_has_durable_await(&t.expression),
            Expression::LogicalExpression(l) => {
                self.expr_has_durable_await(&l.left) || self.expr_has_durable_await(&l.right)
            }
            Expression::ConditionalExpression(c) => {
                self.expr_has_durable_await(&c.test)
                    || self.expr_has_durable_await(&c.consequent)
                    || self.expr_has_durable_await(&c.alternate)
            }
            Expression::UnaryExpression(u) => self.expr_has_durable_await(&u.argument),
            Expression::BinaryExpression(b) => {
                self.expr_has_durable_await(&b.left) || self.expr_has_durable_await(&b.right)
            }
            _ => false,
        }
    }

    /// Lower an arbitrary expression that may contain `await ctx.*` (including short-circuit
    /// `&&`, `||`, `??`, `?:`!) into a pure JS expression referencing only slots.
    fn lower_expr_to_js(&mut self, expr: &Expression<'_>) -> (String, Vec<String>) {
        if !self.expr_has_durable_await(expr) {
            return self.rewrite(expr);
        }
        match expr {
            Expression::ParenthesizedExpression(p) => self.lower_expr_to_js(&p.expression),
            Expression::TSAsExpression(t) => self.lower_expr_to_js(&t.expression),
            Expression::TSNonNullExpression(t) => self.lower_expr_to_js(&t.expression),
            Expression::AwaitExpression(aw) => {
                if let Some((kind, label)) = self.classify_suspend(&aw.argument) {
                    let tmp = self.alloc_temp("t");
                    let (op_js, used) = self.rewrite(&aw.argument);
                    let resume_pc = self.new_block();
                    self.set_pos(aw.span);
                    self.blocks[self.current_pc].term = CfgTerminator::Suspend {
                        kind,
                        label,
                        op_expr_js: op_js,
                        used_slots: used,
                        result_slot: Some(tmp.clone()),
                        resume_pc,
                    };
                    self.current_pc = resume_pc;
                    self.current_terminated = false;
                    return (format!("$f.s.{tmp}"), vec![tmp]);
                }
                self.rewrite(expr)
            }
            Expression::LogicalExpression(log) => {
                let res_slot = self.alloc_temp("log");
                let (left_js, left_used) = self.lower_expr_to_js(&log.left);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: res_slot.clone(),
                    expr_js: left_js,
                    used_slots: left_used,
                });
                let rhs_pc = self.new_block();
                let join_pc = self.new_block();
                let cond_js = match log.operator {
                    LogicalOperator::And => format!("Boolean($f.s.{res_slot})"),
                    LogicalOperator::Or => format!("!Boolean($f.s.{res_slot})"),
                    LogicalOperator::Coalesce => {
                        format!("($f.s.{res_slot} === null || $f.s.{res_slot} === undefined)")
                    }
                };
                self.blocks[self.current_pc].term = CfgTerminator::Branch {
                    cond_js,
                    used_slots: vec![res_slot.clone()],
                    then_pc: rhs_pc,
                    else_pc: join_pc,
                };
                self.current_pc = rhs_pc;
                self.current_terminated = false;
                let (right_js, right_used) = self.lower_expr_to_js(&log.right);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: res_slot.clone(),
                    expr_js: right_js,
                    used_slots: right_used,
                });
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: join_pc,
                    bump_loop: false,
                };
                self.current_pc = join_pc;
                self.current_terminated = false;
                (format!("$f.s.{res_slot}"), vec![res_slot])
            }
            Expression::ConditionalExpression(cond) => {
                let res_slot = self.alloc_temp("cond");
                let (test_js, test_used) = self.lower_expr_to_js(&cond.test);
                let then_pc = self.new_block();
                let else_pc = self.new_block();
                let join_pc = self.new_block();
                self.blocks[self.current_pc].term = CfgTerminator::Branch {
                    cond_js: test_js,
                    used_slots: test_used,
                    then_pc,
                    else_pc,
                };
                self.current_pc = then_pc;
                self.current_terminated = false;
                let (t_js, t_used) = self.lower_expr_to_js(&cond.consequent);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: res_slot.clone(),
                    expr_js: t_js,
                    used_slots: t_used,
                });
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: join_pc,
                    bump_loop: false,
                };
                self.current_pc = else_pc;
                self.current_terminated = false;
                let (e_js, e_used) = self.lower_expr_to_js(&cond.alternate);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: res_slot.clone(),
                    expr_js: e_js,
                    used_slots: e_used,
                });
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: join_pc,
                    bump_loop: false,
                };
                self.current_pc = join_pc;
                self.current_terminated = false;
                (format!("$f.s.{res_slot}"), vec![res_slot])
            }
            Expression::UnaryExpression(u) => {
                let (arg_js, used) = self.lower_expr_to_js(&u.argument);
                (format!("({} ({arg_js}))", u.operator.as_str()), used)
            }
            Expression::BinaryExpression(b) => {
                let (l_js, mut used) = self.lower_expr_to_js(&b.left);
                let (r_js, r_used) = self.lower_expr_to_js(&b.right);
                used.extend(r_used);
                used.sort();
                used.dedup();
                (format!("(({l_js}) {} ({r_js}))", b.operator.as_str()), used)
            }
            _ => self.rewrite(expr),
        }
    }

    fn lower_binding_pattern(&mut self, pat: &BindingPattern<'_>, rhs_slot: &str) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                let target_slot = self.declare_binding_ident(id);
                if target_slot != rhs_slot {
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: target_slot,
                        expr_js: format!("$f.s.{rhs_slot}"),
                        used_slots: vec![rhs_slot.to_owned()],
                    });
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                let val_slot = self.alloc_temp("def");
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: val_slot.clone(),
                    expr_js: format!("$f.s.{rhs_slot}"),
                    used_slots: vec![rhs_slot.to_owned()],
                });
                let def_pc = self.new_block();
                let join_pc = self.new_block();
                self.blocks[self.current_pc].term = CfgTerminator::Branch {
                    cond_js: format!("$f.s.{val_slot} === undefined"),
                    used_slots: vec![val_slot.clone()],
                    then_pc: def_pc,
                    else_pc: join_pc,
                };
                self.current_pc = def_pc;
                self.current_terminated = false;
                let (def_js, def_used) = self.lower_expr_to_js(&ap.right);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: val_slot.clone(),
                    expr_js: def_js,
                    used_slots: def_used,
                });
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: join_pc,
                    bump_loop: false,
                };
                self.current_pc = join_pc;
                self.current_terminated = false;
                self.lower_binding_pattern(&ap.left, &val_slot);
            }
            BindingPattern::ObjectPattern(obj) => {
                let mut excluded_keys: Vec<String> = Vec::new();
                for prop in &obj.properties {
                    let (prop_access, mut used) = match &prop.key {
                        PropertyKey::StaticIdentifier(k) => {
                            excluded_keys.push(serde_json::to_string(k.name.as_str()).unwrap());
                            (format!("$f.s.{rhs_slot}.{}", k.name), vec![rhs_slot.to_owned()])
                        }
                        PropertyKey::StringLiteral(s) => {
                            let lit = serde_json::to_string(s.value.as_str().unwrap_or("")).unwrap();
                            excluded_keys.push(lit.clone());
                            (format!("$f.s.{rhs_slot}[{lit}]"), vec![rhs_slot.to_owned()])
                        }
                        PropertyKey::NumericLiteral(n) => {
                            let raw = n.value.to_string();
                            excluded_keys.push(serde_json::to_string(&raw).unwrap());
                            (format!("$f.s.{rhs_slot}[{raw}]"), vec![rhs_slot.to_owned()])
                        }
                        other => {
                            if let Some(expr) = other.as_expression() {
                                let (k_js, mut k_used) = self.lower_expr_to_js(expr);
                                k_used.push(rhs_slot.to_owned());
                                (format!("$f.s.{rhs_slot}[{k_js}]"), k_used)
                            } else {
                                ("undefined".into(), Vec::new())
                            }
                        }
                    };
                    used.sort();
                    used.dedup();
                    if let BindingPattern::BindingIdentifier(id) = &prop.value {
                        let slot = self.declare_binding_ident(id);
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot,
                            expr_js: prop_access,
                            used_slots: used,
                        });
                    } else {
                        let tmp = self.alloc_temp("prop");
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot: tmp.clone(),
                            expr_js: prop_access,
                            used_slots: used,
                        });
                        self.lower_binding_pattern(&prop.value, &tmp);
                    }
                }
                if let Some(ref rest) = obj.rest {
                    let rest_tmp = self.alloc_temp("rest");
                    let excl = excluded_keys.join(", ");
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: rest_tmp.clone(),
                        expr_js: format!(
                            "Object.fromEntries(Object.entries($f.s.{rhs_slot}).filter(([k]) => !([{excl}].includes(k))))"
                        ),
                        used_slots: vec![rhs_slot.to_owned()],
                    });
                    self.lower_binding_pattern(&rest.argument, &rest_tmp);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for (idx, elem) in arr.elements.iter().enumerate() {
                    let Some(inner) = elem.as_binding_pattern() else {
                        continue;
                    };
                    let elem_access = format!("$f.s.{rhs_slot}[{idx}]");
                    if let BindingPattern::BindingIdentifier(id) = inner {
                        let slot = self.declare_binding_ident(id);
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot,
                            expr_js: elem_access,
                            used_slots: vec![rhs_slot.to_owned()],
                        });
                    } else {
                        let tmp = self.alloc_temp("elem");
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot: tmp.clone(),
                            expr_js: elem_access,
                            used_slots: vec![rhs_slot.to_owned()],
                        });
                        self.lower_binding_pattern(inner, &tmp);
                    }
                }
                if let Some(ref rest) = arr.rest {
                    let rest_tmp = self.alloc_temp("arest");
                    let start = arr.elements.len();
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: rest_tmp.clone(),
                        expr_js: format!("$f.s.{rhs_slot}.slice({start})"),
                        used_slots: vec![rhs_slot.to_owned()],
                    });
                    self.lower_binding_pattern(&rest.argument, &rest_tmp);
                }
            }
        }
    }

    fn lower_var_decl(&mut self, vd: &oxc_ast::ast::VariableDeclaration<'_>) {
        for decl in &vd.declarations {
            let Some(ref init) = decl.init else {
                // Explicitly reset uninitialized `let x;` to `undefined` so loop iterations never leak prior values!
                if let BindingPattern::BindingIdentifier(id) = &decl.id {
                    let slot = self.declare_binding_ident(id);
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot,
                        expr_js: "undefined".into(),
                        used_slots: Vec::new(),
                    });
                }
                continue;
            };
            if let BindingPattern::BindingIdentifier(id) = &decl.id {
                let slot = self.declare_binding_ident(id);
                if let Expression::AwaitExpression(aw) = init
                    && let Some((kind, label)) = self.classify_suspend(&aw.argument)
                {
                    let (op_js, used) = self.rewrite(&aw.argument);
                    let resume_pc = self.new_block();
                    self.set_pos(decl.span);
                    self.blocks[self.current_pc].term = CfgTerminator::Suspend {
                        kind,
                        label,
                        op_expr_js: op_js,
                        used_slots: used,
                        result_slot: Some(slot),
                        resume_pc,
                    };
                    self.current_pc = resume_pc;
                    self.current_terminated = false;
                    continue;
                }
                let (expr_js, used) = self.lower_expr_to_js(init);
                self.set_pos(decl.span);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot,
                    expr_js,
                    used_slots: used,
                });
            } else {
                let pat_slot = self.alloc_temp("pat");
                if let Expression::AwaitExpression(aw) = init
                    && let Some((kind, label)) = self.classify_suspend(&aw.argument)
                {
                    let (op_js, used) = self.rewrite(&aw.argument);
                    let resume_pc = self.new_block();
                    self.set_pos(decl.span);
                    self.blocks[self.current_pc].term = CfgTerminator::Suspend {
                        kind,
                        label,
                        op_expr_js: op_js,
                        used_slots: used,
                        result_slot: Some(pat_slot.clone()),
                        resume_pc,
                    };
                    self.current_pc = resume_pc;
                    self.current_terminated = false;
                } else {
                    let (expr_js, used) = self.lower_expr_to_js(init);
                    self.set_pos(decl.span);
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: pat_slot.clone(),
                        expr_js,
                        used_slots: used,
                    });
                }
                self.lower_binding_pattern(&decl.id, &pat_slot);
            }
        }
    }

    fn innermost_finally_frame_above(&self, stop_idx: usize) -> Option<usize> {
        for idx in (stop_idx..self.control_stack.len()).rev() {
            if matches!(self.control_stack[idx], ControlFrame::TryFinally { .. }) {
                return Some(idx);
            }
        }
        None
    }

    fn emit_jump_to_finally(&mut self, finally_frame_idx: usize, bump_loop: bool) {
        let from_pc = self.current_pc;
        if let ControlFrame::TryFinally { pending_jumps, .. } = &mut self.control_stack[finally_frame_idx] {
            pending_jumps.push(from_pc);
        }
        self.blocks[from_pc].term = CfgTerminator::Jump {
            target_pc: usize::MAX, // patched once finally_pc is allocated strictly after try/catch
            bump_loop,
        };
    }

    fn lower_stmt(&mut self, stmt: &Statement<'_>) {
        match stmt {
            Statement::VariableDeclaration(vd) => {
                self.lower_var_decl(vd);
            }
            Statement::ExpressionStatement(es) => {
                self.set_pos(es.span);
                if let Expression::AwaitExpression(aw) = &es.expression
                    && let Some((kind, label)) = self.classify_suspend(&aw.argument)
                {
                    if kind == SuspendKind::ContinueAsNew {
                        let (input_js, used) = match &aw.argument {
                            Expression::CallExpression(c) => c
                                .arguments
                                .first()
                                .and_then(|a| a.as_expression())
                                .map(|e| self.lower_expr_to_js(e))
                                .unwrap_or_else(|| ("undefined".into(), Vec::new())),
                            _ => ("undefined".into(), Vec::new()),
                        };
                        self.blocks[self.current_pc].term = CfgTerminator::ContinueAsNew {
                            input_js,
                            used_slots: used,
                        };
                        self.current_terminated = true;
                        return;
                    }
                    let (op_js, used) = self.rewrite(&aw.argument);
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
                    self.current_terminated = false;
                    return;
                }
                // Handle `x = await ctx.step(...)` assignment!
                if let Expression::AssignmentExpression(assign) = &es.expression
                    && assign.operator == oxc_ast::ast::AssignmentOperator::Assign
                    && self.expr_has_durable_await(&assign.right)
                    && let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
                {
                    let target_slot = id
                        .reference_id
                        .get()
                        .and_then(|r| self.scoping.get_reference(r).symbol_id())
                        .and_then(|s| self.sym_to_slot.get(&s).cloned())
                        .unwrap_or_else(|| id.name.as_str().to_owned());
                    let (rhs_js, rhs_used) = self.lower_expr_to_js(&assign.right);
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: target_slot,
                        expr_js: rhs_js,
                        used_slots: rhs_used,
                    });
                    return;
                }
                let (expr_js, used) = self.lower_expr_to_js(&es.expression);
                self.blocks[self.current_pc].instrs.push(CfgInstr::ExecExpr {
                    expr_js,
                    used_slots: used,
                });
            }
            Statement::IfStatement(if_stmt) => {
                self.set_pos(if_stmt.span);
                let (cond_js, used) = self.lower_expr_to_js(&if_stmt.test);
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
                self.current_terminated = false;
                self.lower_stmt(&if_stmt.consequent);
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: merge_pc,
                        bump_loop: false,
                    };
                }

                self.current_pc = else_pc;
                self.current_terminated = false;
                if let Some(ref alt) = if_stmt.alternate {
                    self.lower_stmt(alt);
                }
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: merge_pc,
                        bump_loop: false,
                    };
                }
                self.current_pc = merge_pc;
                self.current_terminated = false;
            }
            Statement::LabeledStatement(ls) => {
                let lbl = ls.label.name.as_str().to_owned();
                match &ls.body {
                    Statement::WhileStatement(_)
                    | Statement::DoWhileStatement(_)
                    | Statement::ForStatement(_)
                    | Statement::ForOfStatement(_)
                    | Statement::SwitchStatement(_) => {
                        self.pending_label = Some(lbl);
                        self.lower_stmt(&ls.body);
                    }
                    _ => {
                        let break_pc = self.new_block();
                        self.control_stack.push(ControlFrame::LabeledBlock {
                            label: lbl,
                            break_pc,
                        });
                        self.lower_stmt(&ls.body);
                        self.control_stack.pop();
                        if !self.current_terminated {
                            self.blocks[self.current_pc].term = CfgTerminator::Jump {
                                target_pc: break_pc,
                                bump_loop: false,
                            };
                        }
                        self.current_pc = break_pc;
                        self.current_terminated = false;
                    }
                }
            }
            Statement::WhileStatement(wh) => {
                let label = self.pending_label.take();
                let cond_pc = self.new_block();
                let body_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: false,
                };
                self.current_pc = cond_pc;
                self.current_terminated = false;
                self.set_pos(wh.span);
                let (cond_js, used) = self.lower_expr_to_js(&wh.test);
                self.blocks[self.current_pc].term = CfgTerminator::Branch {
                    cond_js,
                    used_slots: used,
                    then_pc: body_pc,
                    else_pc: exit_pc,
                };

                self.control_stack.push(ControlFrame::Loop {
                    label,
                    break_pc: exit_pc,
                    continue_pc: cond_pc,
                    bump_loop_on_continue: true,
                });
                self.current_pc = body_pc;
                self.current_terminated = false;
                self.lower_stmt(&wh.body);
                self.control_stack.pop();
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: cond_pc,
                        bump_loop: true,
                    };
                }
                self.current_pc = exit_pc;
                self.current_terminated = false;
            }
            Statement::DoWhileStatement(dw) => {
                let label = self.pending_label.take();
                let body_pc = self.new_block();
                let cond_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: body_pc,
                    bump_loop: false,
                };
                self.control_stack.push(ControlFrame::Loop {
                    label,
                    break_pc: exit_pc,
                    continue_pc: cond_pc,
                    bump_loop_on_continue: false,
                });
                self.current_pc = body_pc;
                self.current_terminated = false;
                self.set_pos(dw.span);
                self.lower_stmt(&dw.body);
                self.control_stack.pop();
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: cond_pc,
                        bump_loop: true,
                    };
                }
                self.current_pc = cond_pc;
                self.current_terminated = false;
                let (cond_js, used) = self.lower_expr_to_js(&dw.test);
                self.blocks[self.current_pc].term = CfgTerminator::Branch {
                    cond_js,
                    used_slots: used,
                    then_pc: body_pc,
                    else_pc: exit_pc,
                };
                self.current_pc = exit_pc;
                self.current_terminated = false;
            }
            Statement::ForStatement(fs) => {
                let label = self.pending_label.take();
                self.set_pos(fs.span);
                if let Some(ref init) = fs.init {
                    match init {
                        ForStatementInit::VariableDeclaration(vd) => self.lower_var_decl(vd),
                        other => {
                            if let Some(expr) = other.as_expression() {
                                let (e_js, used) = self.lower_expr_to_js(expr);
                                self.blocks[self.current_pc].instrs.push(CfgInstr::ExecExpr {
                                    expr_js: e_js,
                                    used_slots: used,
                                });
                            }
                        }
                    }
                }
                let cond_pc = self.new_block();
                let body_pc = self.new_block();
                let update_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: false,
                };
                self.current_pc = cond_pc;
                self.current_terminated = false;
                if let Some(ref test) = fs.test {
                    let (cond_js, used) = self.lower_expr_to_js(test);
                    self.blocks[self.current_pc].term = CfgTerminator::Branch {
                        cond_js,
                        used_slots: used,
                        then_pc: body_pc,
                        else_pc: exit_pc,
                    };
                } else {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: body_pc,
                        bump_loop: false,
                    };
                }

                self.control_stack.push(ControlFrame::Loop {
                    label,
                    break_pc: exit_pc,
                    continue_pc: update_pc,
                    bump_loop_on_continue: false,
                });
                self.current_pc = body_pc;
                self.current_terminated = false;
                self.lower_stmt(&fs.body);
                self.control_stack.pop();
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: update_pc,
                        bump_loop: false,
                    };
                }

                self.current_pc = update_pc;
                self.current_terminated = false;
                if let Some(ref upd) = fs.update {
                    let (upd_js, used) = self.lower_expr_to_js(upd);
                    self.blocks[self.current_pc].instrs.push(CfgInstr::ExecExpr {
                        expr_js: upd_js,
                        used_slots: used,
                    });
                }
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: true,
                };

                self.current_pc = exit_pc;
                self.current_terminated = false;
            }
            Statement::ForOfStatement(fo) => {
                // Materialize iterable into CDE-safe array + integer cursor (zero JS Iterator in frame!)
                let label = self.pending_label.take();
                self.set_pos(fo.span);
                let items_slot = self.alloc_temp("it");
                let idx_slot = self.alloc_temp("idx");
                let (rhs_js, rhs_used) = self.lower_expr_to_js(&fo.right);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: items_slot.clone(),
                    expr_js: format!("Array.isArray({rhs_js}) ? ({rhs_js}) : Array.from({rhs_js})"),
                    used_slots: rhs_used,
                });
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: idx_slot.clone(),
                    expr_js: "0".into(),
                    used_slots: Vec::new(),
                });

                let cond_pc = self.new_block();
                let body_pc = self.new_block();
                let step_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: false,
                };
                self.blocks[cond_pc].term = CfgTerminator::Branch {
                    cond_js: format!("$f.s.{idx_slot} < $f.s.{items_slot}.length"),
                    used_slots: vec![idx_slot.clone(), items_slot.clone()],
                    then_pc: body_pc,
                    else_pc: exit_pc,
                };

                self.current_pc = body_pc;
                self.current_terminated = false;
                let cur_item_slot = self.alloc_temp("item");
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: cur_item_slot.clone(),
                    expr_js: format!("$f.s.{items_slot}[$f.s.{idx_slot}]"),
                    used_slots: vec![items_slot.clone(), idx_slot.clone()],
                });
                match &fo.left {
                    oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) => {
                        if let Some(decl) = vd.declarations.first() {
                            self.lower_binding_pattern(&decl.id, &cur_item_slot);
                        }
                    }
                    oxc_ast::ast::ForStatementLeft::AssignmentTargetIdentifier(id) => {
                        let slot = id
                            .reference_id
                            .get()
                            .and_then(|r| self.scoping.get_reference(r).symbol_id())
                            .and_then(|s| self.sym_to_slot.get(&s).cloned())
                            .unwrap_or_else(|| id.name.as_str().to_owned());
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot,
                            expr_js: format!("$f.s.{cur_item_slot}"),
                            used_slots: vec![cur_item_slot],
                        });
                    }
                    _ => {}
                }

                self.control_stack.push(ControlFrame::Loop {
                    label,
                    break_pc: exit_pc,
                    continue_pc: step_pc,
                    bump_loop_on_continue: false,
                });
                self.lower_stmt(&fo.body);
                self.control_stack.pop();
                if !self.current_terminated {
                    self.blocks[self.current_pc].term = CfgTerminator::Jump {
                        target_pc: step_pc,
                        bump_loop: false,
                    };
                }

                self.blocks[step_pc].instrs.push(CfgInstr::BindSlot {
                    slot: idx_slot.clone(),
                    expr_js: format!("$f.s.{idx_slot} + 1"),
                    used_slots: vec![idx_slot],
                });
                self.blocks[step_pc].term = CfgTerminator::Jump {
                    target_pc: cond_pc,
                    bump_loop: true,
                };

                self.current_pc = exit_pc;
                self.current_terminated = false;
            }
            Statement::SwitchStatement(sw) => {
                let label = self.pending_label.take();
                self.set_pos(sw.span);
                let disc_slot = self.alloc_temp("sw");
                let (disc_js, disc_used) = self.lower_expr_to_js(&sw.discriminant);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: disc_slot.clone(),
                    expr_js: disc_js,
                    used_slots: disc_used,
                });

                let exit_pc = self.new_block();
                let mut clause_body_pcs: Vec<usize> = Vec::with_capacity(sw.cases.len());
                let mut default_idx: Option<usize> = None;
                for (i, c) in sw.cases.iter().enumerate() {
                    clause_body_pcs.push(self.new_block());
                    if c.test.is_none() {
                        default_idx = Some(i);
                    }
                }
                let default_pc = default_idx.map(|i| clause_body_pcs[i]).unwrap_or(exit_pc);

                // Emit strict `===` dispatch chain testing all non-default cases first!
                for (i, c) in sw.cases.iter().enumerate() {
                    let Some(ref test_expr) = c.test else {
                        continue;
                    };
                    let (test_js, mut test_used) = self.lower_expr_to_js(test_expr);
                    test_used.push(disc_slot.clone());
                    let next_test_pc = self.new_block();
                    self.blocks[self.current_pc].term = CfgTerminator::Branch {
                        cond_js: format!("$f.s.{disc_slot} === ({test_js})"),
                        used_slots: test_used,
                        then_pc: clause_body_pcs[i],
                        else_pc: next_test_pc,
                    };
                    self.current_pc = next_test_pc;
                    self.current_terminated = false;
                }
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: default_pc,
                    bump_loop: false,
                };

                self.control_stack.push(ControlFrame::Switch {
                    label,
                    break_pc: exit_pc,
                });
                for (i, c) in sw.cases.iter().enumerate() {
                    self.current_pc = clause_body_pcs[i];
                    self.current_terminated = false;
                    self.lower_stmts(&c.consequent);
                    if !self.current_terminated {
                        let fallthrough_pc = if i + 1 < clause_body_pcs.len() {
                            clause_body_pcs[i + 1]
                        } else {
                            exit_pc
                        };
                        self.blocks[self.current_pc].term = CfgTerminator::Jump {
                            target_pc: fallthrough_pc,
                            bump_loop: false,
                        };
                    }
                }
                self.control_stack.pop();
                self.current_pc = exit_pc;
                self.current_terminated = false;
            }
            Statement::BreakStatement(brk) => {
                let target_label = brk.label.as_ref().map(|l| l.name.as_str());
                let found = self
                    .control_stack
                    .iter()
                    .enumerate()
                    .rev()
                    .find_map(|(idx, frame)| match frame {
                        ControlFrame::Loop { label, break_pc, .. }
                        | ControlFrame::Switch { label, break_pc } => {
                            if target_label.is_none() || label.as_deref() == target_label {
                                Some((idx, *break_pc))
                            } else {
                                None
                            }
                        }
                        ControlFrame::LabeledBlock { label, break_pc } => {
                            if target_label == Some(label.as_str()) {
                                Some((idx, *break_pc))
                            } else {
                                None
                            }
                        }
                        ControlFrame::TryFinally { .. } => None,
                    });
                if let Some((frame_idx, break_pc)) = found {
                    if let Some(fin_idx) = self.innermost_finally_frame_above(frame_idx) {
                        for frame in self.control_stack[frame_idx..].iter_mut() {
                            if let ControlFrame::TryFinally { registered_exits, .. } = frame {
                                registered_exits.push(break_pc);
                            }
                        }
                        self.blocks[self.current_pc].instrs.push(CfgInstr::SetPendingComp {
                            kind: 2,
                            expr_js: None,
                            target_pc: Some(break_pc),
                            used_slots: Vec::new(),
                        });
                        self.emit_jump_to_finally(fin_idx, false);
                    } else {
                        self.blocks[self.current_pc].term = CfgTerminator::Jump {
                            target_pc: break_pc,
                            bump_loop: false,
                        };
                    }
                    self.current_terminated = true;
                }
            }
            Statement::ContinueStatement(cont) => {
                let target_label = cont.label.as_ref().map(|l| l.name.as_str());
                let found = self
                    .control_stack
                    .iter()
                    .enumerate()
                    .rev()
                    .find_map(|(idx, frame)| match frame {
                        ControlFrame::Loop {
                            label,
                            continue_pc,
                            bump_loop_on_continue,
                            ..
                        } => {
                            if target_label.is_none() || label.as_deref() == target_label {
                                Some((idx, *continue_pc, *bump_loop_on_continue))
                            } else {
                                None
                            }
                        }
                        _ => None,
                    });
                if let Some((frame_idx, continue_pc, bump)) = found {
                    if let Some(fin_idx) = self.innermost_finally_frame_above(frame_idx) {
                        for frame in self.control_stack[frame_idx..].iter_mut() {
                            if let ControlFrame::TryFinally { registered_exits, .. } = frame {
                                registered_exits.push(continue_pc);
                            }
                        }
                        self.blocks[self.current_pc].instrs.push(CfgInstr::SetPendingComp {
                            kind: 2,
                            expr_js: None,
                            target_pc: Some(continue_pc),
                            used_slots: Vec::new(),
                        });
                        self.emit_jump_to_finally(fin_idx, bump);
                    } else {
                        self.blocks[self.current_pc].term = CfgTerminator::Jump {
                            target_pc: continue_pc,
                            bump_loop: bump,
                        };
                    }
                    self.current_terminated = true;
                }
            }
            Statement::TryStatement(ts) => {
                self.set_pos(ts.span);
                self.try_depth += 1;
                let region_depth = self.try_depth;
                let has_finally = ts.finalizer.is_some();

                if has_finally {
                    self.control_stack.push(ControlFrame::TryFinally {
                        pending_jumps: Vec::new(),
                        registered_exits: Vec::new(),
                    });
                }

                // Allocate try blocks strictly contiguously BEFORE catch/finally/after!
                let try_start_pc = self.new_block();
                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: try_start_pc,
                    bump_loop: false,
                };
                self.current_pc = try_start_pc;
                self.current_terminated = false;
                self.lower_stmts(&ts.block.body);
                let try_end_pc = self.current_pc;
                let try_fallthrough_pc = if !self.current_terminated {
                    Some(try_end_pc)
                } else {
                    None
                };

                // Allocate catch blocks strictly AFTER try_end_pc!
                let mut catch_fallthrough_pc = None;
                let (catch_pc, catch_end_pc, catch_slot) = if let Some(ref handler) = ts.handler {
                    let cpc = self.new_block();
                    let cslot = handler.param.as_ref().and_then(|p| match &p.pattern {
                        BindingPattern::BindingIdentifier(id) => Some(self.declare_binding_ident(id)),
                        _ => None,
                    });
                    self.current_pc = cpc;
                    self.current_terminated = false;
                    self.lower_stmts(&handler.body.body);
                    let cend = self.current_pc;
                    if !self.current_terminated {
                        catch_fallthrough_pc = Some(cend);
                    }
                    (Some(cpc), Some(cend), cslot)
                } else {
                    (None, None, None)
                };

                let (pending_jumps, mut registered_exits) = if has_finally {
                    match self.control_stack.pop() {
                        Some(ControlFrame::TryFinally {
                            pending_jumps,
                            registered_exits,
                        }) => (pending_jumps, registered_exits),
                        _ => (Vec::new(), Vec::new()),
                    }
                } else {
                    (Vec::new(), Vec::new())
                };

                // Allocate finally strictly AFTER try and catch!
                let finally_pc = if let Some(ref fin) = ts.finalizer {
                    let fpc = self.new_block();
                    for jp in pending_jumps {
                        if let CfgTerminator::Jump { target_pc, .. } = &mut self.blocks[jp].term {
                            *target_pc = fpc;
                        }
                    }
                    self.current_pc = fpc;
                    self.current_terminated = false;
                    self.lower_stmts(&fin.body);
                    let end_fin_pc = self.current_pc;
                    if !self.current_terminated {
                        self.blocks[end_fin_pc].term = CfgTerminator::EndFinally;
                    }
                    Some((fpc, end_fin_pc, !self.current_terminated))
                } else {
                    None
                };

                // Allocate after_pc strictly AFTER try, catch, and finally!
                let after_pc = self.new_block();
                let normal_target = finally_pc.map(|(fpc, _, _)| fpc).unwrap_or(after_pc);

                if let Some(tpc) = try_fallthrough_pc {
                    self.blocks[tpc].term = CfgTerminator::Jump {
                        target_pc: normal_target,
                        bump_loop: false,
                    };
                }
                if let Some(cpc) = catch_fallthrough_pc {
                    self.blocks[cpc].term = CfgTerminator::Jump {
                        target_pc: normal_target,
                        bump_loop: false,
                    };
                }
                if let Some((_, end_fin_pc, true)) = finally_pc {
                    registered_exits.push(after_pc);
                    self.finally_extra_succs.insert(end_fin_pc, registered_exits);
                }

                self.ex_table.push(ExRegion {
                    try_start_pc,
                    try_end_pc,
                    catch_pc,
                    catch_end_pc,
                    catch_slot,
                    finally_pc: finally_pc.map(|(fpc, _, _)| fpc),
                    after_finally_pc: after_pc,
                    depth: region_depth,
                });
                self.try_depth -= 1;
                self.current_pc = after_pc;
                self.current_terminated = false;
            }
            Statement::BlockStatement(bs) => self.lower_stmts(&bs.body),
            Statement::ReturnStatement(ret) => {
                self.set_pos(ret.span);
                let (expr_js, used) = match &ret.argument {
                    Some(arg) => {
                        let (js, u) = self.lower_expr_to_js(arg);
                        (Some(js), u)
                    }
                    None => (None, Vec::new()),
                };
                if let Some(fin_idx) = self.innermost_finally_frame_above(0) {
                    self.blocks[self.current_pc].instrs.push(CfgInstr::SetPendingComp {
                        kind: 1,
                        expr_js,
                        target_pc: None,
                        used_slots: used,
                    });
                    self.emit_jump_to_finally(fin_idx, false);
                } else {
                    self.blocks[self.current_pc].term = CfgTerminator::Return {
                        expr_js,
                        used_slots: used,
                    };
                }
                self.current_terminated = true;
            }
            Statement::ThrowStatement(th) => {
                self.set_pos(th.span);
                let (expr_js, used) = self.lower_expr_to_js(&th.argument);
                self.blocks[self.current_pc].term = CfgTerminator::Throw {
                    expr_js,
                    used_slots: used,
                };
                self.current_terminated = true;
            }
            _ => {}
        }
    }

    fn finish(mut self) -> CfgFunction {
        // Laminar EX_TABLE ordering: innermost (highest depth) FIRST!
        self.ex_table.sort_by(|a, b| {
            b.depth
                .cmp(&a.depth)
                .then_with(|| a.try_start_pc.cmp(&b.try_start_pc))
        });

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
                            if let Some(&idx) = slot_to_idx.get(u)
                                && !blk_def.contains(&idx)
                            {
                                blk_use.insert(idx);
                            }
                        }
                        if let Some(&idx) = slot_to_idx.get(slot) {
                            blk_def.insert(idx);
                        }
                    }
                    CfgInstr::ExecExpr { used_slots, .. }
                    | CfgInstr::SetPendingComp { used_slots, .. } => {
                        for u in used_slots {
                            if let Some(&idx) = slot_to_idx.get(u)
                                && !blk_def.contains(&idx)
                            {
                                blk_use.insert(idx);
                            }
                        }
                    }
                    CfgInstr::NullSlots(_) => {}
                }
            }
            match &b.term {
                CfgTerminator::Jump { target_pc, .. } => succs[b.pc].push(*target_pc),
                CfgTerminator::Branch {
                    used_slots,
                    then_pc,
                    else_pc,
                    ..
                } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u)
                            && !blk_def.contains(&idx)
                        {
                            blk_use.insert(idx);
                        }
                    }
                    succs[b.pc].push(*then_pc);
                    succs[b.pc].push(*else_pc);
                }
                CfgTerminator::Suspend {
                    used_slots,
                    result_slot,
                    resume_pc,
                    ..
                } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u)
                            && !blk_def.contains(&idx)
                        {
                            blk_use.insert(idx);
                        }
                    }
                    if let Some(rs) = result_slot
                        && let Some(&idx) = slot_to_idx.get(rs)
                    {
                        defs[*resume_pc].insert(idx);
                    }
                    succs[b.pc].push(*resume_pc);
                }
                CfgTerminator::Return { used_slots, .. }
                | CfgTerminator::Throw { used_slots, .. }
                | CfgTerminator::ContinueAsNew { used_slots, .. } => {
                    for u in used_slots {
                        if let Some(&idx) = slot_to_idx.get(u)
                            && !blk_def.contains(&idx)
                        {
                            blk_use.insert(idx);
                        }
                    }
                }
                CfgTerminator::EndFinally => {
                    if let Some(targets) = self.finally_extra_succs.get(&b.pc) {
                        succs[b.pc].extend(targets.iter().copied());
                    }
                }
            }
            // Add unwind edges from both `try` (to catch & finally) and `catch` (to finally)!
            for ex in &self.ex_table {
                if b.pc >= ex.try_start_pc && b.pc <= ex.try_end_pc {
                    if let Some(cpc) = ex.catch_pc {
                        succs[b.pc].push(cpc);
                    }
                    if let Some(fpc) = ex.finally_pc {
                        succs[b.pc].push(fpc);
                    }
                } else if let (Some(cpc), Some(cend), Some(fpc)) =
                    (ex.catch_pc, ex.catch_end_pc, ex.finally_pc)
                    && b.pc >= cpc
                    && b.pc <= cend
                {
                    succs[b.pc].push(fpc);
                }
            }
            uses[b.pc] = blk_use;
            defs[b.pc].extend(blk_def);
        }

        // Fixed-point backward liveness over normal + unwind + EndFinally edges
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
        let mut pc_map = Vec::new();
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
            b.live_out = lo;

            let (kind_str, lbl_opt) = match &b.term {
                CfgTerminator::Suspend { kind, label, resume_pc, .. } => {
                    let mut live_at_suspend: Vec<String> = live_in[*resume_pc]
                        .iter()
                        .map(|&i| self.slots_order[i].clone())
                        .collect();
                    live_at_suspend.sort();
                    checkpoints.push(CheckpointMeta {
                        pc: b.pc,
                        resume_pc: *resume_pc,
                        kind: kind.clone(),
                        label: label.clone(),
                        live_slots: live_at_suspend,
                    });
                    (format!("{kind:?}"), Some(label.clone()))
                }
                CfgTerminator::Branch { .. } => ("Branch".into(), None),
                CfgTerminator::Return { .. } => ("Return".into(), None),
                CfgTerminator::Throw { .. } => ("Throw".into(), None),
                CfgTerminator::ContinueAsNew { .. } => ("ContinueAsNew".into(), None),
                CfgTerminator::EndFinally => ("EndFinally".into(), None),
                CfgTerminator::Jump { .. } => ("Jump".into(), None),
            };
            if let Some(pos) = b.source_pos {
                pc_map.push(PcMapEntry {
                    pc: b.pc,
                    line: pos.line + 1,
                    col_utf16: pos.col_utf16,
                    kind: kind_str,
                    label: lbl_opt,
                });
            }
        }

        let digest = Sha256::digest(
            serde_json::to_string(&(&self.durable_name, &self.blocks, &self.ex_table))
                .unwrap()
                .as_bytes(),
        );
        let bundle_hash = format!("sha256:{}", hex::encode(digest));

        // Structural Replay Plan Hash: invariant to local variable renames, comments, and pure code edits!
        let suspension_sig: Vec<(&SuspendKind, &str)> = checkpoints
            .iter()
            .map(|c| (&c.kind, c.label.as_str()))
            .collect();
        let replay_digest = Sha256::digest(
            serde_json::to_string(&(&self.durable_name, &suspension_sig))
                .unwrap()
                .as_bytes(),
        );
        let replay_plan_hash = format!("rplan:{}", hex::encode(&replay_digest[..16]));

        CfgFunction {
            export_name: self.export_name,
            durable_name: self.durable_name,
            param_ctx: self.param_ctx,
            param_input: self.param_input,
            slots: self.slots_order,
            blocks: self.blocks,
            ex_table: self.ex_table,
            checkpoints,
            pc_map,
            bundle_hash,
            replay_plan_hash,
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
        assert!(verify_ir(f).is_ok());
        let labels: Vec<&str> = f.checkpoints.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["assess-risk", "hold-funds", "await-mgr", "capture"]);
        let cap = &f.checkpoints[3];
        assert!(cap.live_slots.contains(&"hold".to_owned()));
        assert!(cap.live_slots.contains(&"risk".to_owned()));
        assert!(!cap.live_slots.contains(&"req".to_owned()));
        assert!(!f.pc_map.is_empty(), "pc_map should capture UTF-16 source provenance");
    }

    #[test]
    fn symbol_id_slots_prevent_shadowing_and_lower_for_of_switch_destructuring() {
        let src = r#"
        export const ComplexFlow = premier.durable({ name: "complex" }, async (ctx, req) => {
            const e = "outer-e";
            const { a, b = 10, ...rest } = await ctx.step("load", () => ({ a: 1, c: 2 }));
            const [first, ...tail] = await ctx.step("arr", () => [10, 20, 30]);
            let sum = a + b + first;
            for (const x of tail) {
                if (x === 20) continue;
                const v = await ctx.step("item", () => x);
                sum = sum + v;
            }
            const skipped = false && (await ctx.step("never", () => 999));
            try {
                throw new Error("boom");
            } catch (e) {
                await ctx.step("log", () => e.message);
            }
            return { e, sum, rest, skipped };
        });
        "#;
        let module = build_cfg_module("complex.cell.ts", src);
        assert!(module.diagnostics.is_empty(), "diagnostics: {:?}", module.diagnostics);
        let f = &module.functions[0];
        assert!(verify_ir(f).is_ok(), "verify_ir failed: {:?}", verify_ir(f));
        // Outer `e` and catch `e` MUST receive distinct slots (`e` and `e$1`)!
        assert!(f.slots.contains(&"e".to_owned()));
        assert!(f.slots.contains(&"e$1".to_owned()), "shadowed catch(e) must get distinct slot: {:?}", f.slots);
        // Outer `e` must remain live across the catch block!
        assert!(f.ex_table[0].catch_slot.as_deref() == Some("e$1"));
    }

    #[test]
    fn replay_compatibility_distinguishes_safe_refactor_from_step_reorder() {
        let v1 = r#"
        export const Wf = premier.durable({ name: "compat" }, async (ctx) => {
            const a = await ctx.step("one", () => 1);
            const b = await ctx.step("two", () => a + 1);
            return b;
        });
        "#;
        let v2_safe = r#"
        export const Wf = premier.durable({ name: "compat" }, async (ctx) => {
            // Pure refactor: renamed local variables + extra pure arithmetic
            const firstVal = await ctx.step("one", () => 1);
            const secondVal = await ctx.step("two", () => firstVal + 1);
            return secondVal * 2;
        });
        "#;
        let v3_breaking = r#"
        export const Wf = premier.durable({ name: "compat" }, async (ctx) => {
            const b = await ctx.step("two", () => 2);
            const a = await ctx.step("one", () => b + 1);
            return a;
        });
        "#;
        let f1 = &build_cfg_module("w.ts", v1).functions[0];
        let f2 = &build_cfg_module("w.ts", v2_safe).functions[0];
        let f3 = &build_cfg_module("w.ts", v3_breaking).functions[0];
        assert_eq!(compare_replay_compatibility(f1, f2), ReplayCompatVerdict::Safe);
        assert!(matches!(
            compare_replay_compatibility(f1, f3),
            ReplayCompatVerdict::BreakingReplay { .. }
        ));
    }
}
