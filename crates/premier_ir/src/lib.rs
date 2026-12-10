// SPDX-License-Identifier: MIT OR Apache-2.0
//! Small CFG IR, Oxc `SymbolId`-keyed AST-to-CFG builder, backward liveness over normal + unwind
//! edges, laminar `EX_TABLE`, `PC_MAP` source provenance, structural replay-plan hashing, and
//! mandatory `verify_ir` invariant checker (`ADR-0005`, `ADR-0018`).

use std::fmt;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrayExpressionElement, ArrowFunctionBody, AssignmentExpression, AssignmentOperator,
    AssignmentTarget, BindingPattern, CallExpression, ChainElement, ChainExpression, Declaration,
    Expression, ForStatementInit, FormalParameter, FunctionBody, LogicalOperator,
    ObjectPropertyKind, PropertyKey, Statement, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use premier_oxc::{
    DiagnosticSeverity, LineCol, LineIndex, PremierDiagnostic, durable_ctx_name, durable_op_name,
    is_premier_durable_call,
};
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
    /// Whether the source declaration carried `export`.
    pub exported: bool,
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
    /// Every top-level statement that is not a durable declaration, verbatim, with the index of
    /// the function it precedes (`functions.len()` for trailing ones) so module order survives.
    pub passthrough: Vec<(usize, String)>,
    pub diagnostics: Vec<PremierDiagnostic>,
}

/// Mandatory IR invariant verifier (`rustc_mir_transform::validate`-style).
/// Checks target bounds, laminar `EX_TABLE` ordering, handler exclusion, block PC identity, and
/// that no branch or resume edge leaves the try/catch/finally region it starts in.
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
                errors.push(format!(
                    "EX_TABLE[{i}]: finally_pc {fpc} out of bounds ({n})"
                ));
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
        if let Some(cend) = ex.catch_end_pc
            && ex.catch_pc.is_none_or(|cpc| cend < cpc || cend >= n)
        {
            errors.push(format!("EX_TABLE[{i}]: invalid catch end {cend}"));
        }
    }

    // The runtime picks a handler by comparing `$pc` with these ranges, so a region must contain
    // every block lowered inside it. Only jumps, returns and throws leave a region: both ends of
    // a branch or a suspend/resume edge therefore sit in exactly the same regions.
    let regions_of = |pc: usize| -> Vec<(usize, u8)> {
        func.ex_table
            .iter()
            .enumerate()
            .filter_map(|(i, ex)| {
                if pc >= ex.try_start_pc && pc <= ex.try_end_pc {
                    Some((i, 0))
                } else if ex.catch_pc.is_some_and(|c| pc >= c)
                    && ex.catch_end_pc.is_some_and(|c| pc <= c)
                {
                    Some((i, 1))
                } else if ex.finally_pc.is_some_and(|f| pc >= f) && pc < ex.after_finally_pc {
                    Some((i, 2))
                } else {
                    None
                }
            })
            .collect()
    };
    for b in &func.blocks {
        let (succs, edge) = match &b.term {
            CfgTerminator::Branch {
                then_pc, else_pc, ..
            } => (vec![*then_pc, *else_pc], "branch"),
            CfgTerminator::Suspend { resume_pc, .. } => (vec![*resume_pc], "resume"),
            _ => continue,
        };
        for s in succs {
            if s < n && regions_of(b.pc) != regions_of(s) {
                errors.push(format!(
                    "bb{}: {edge} edge to bb{s} leaves its try/catch/finally region",
                    b.pc
                ));
            }
        }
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
        reason: format!("Suspension graph changed: old={old_seq:?} vs new={new_seq:?}"),
    }
}

const DURABLE_SHAPE_FIX: &str = "Write `export const Name = premier.durable({ name: \"...\" }, async (ctx, input) => { ... });`";

fn diag(
    source: &str,
    line_index: &LineIndex,
    code: &str,
    span: Span,
    message: impl Into<String>,
    fix: &str,
) -> PremierDiagnostic {
    PremierDiagnostic {
        code: code.to_owned(),
        severity: DiagnosticSeverity::Error,
        message: message.into(),
        start: line_index.line_col(source, span.start),
        end: line_index.line_col(source, span.end),
        suggested_fix: Some(fix.to_owned()),
    }
}

/// Parse a TypeScript source file, run `premier_analyzer`, and build verified Small CFG IR +
/// backward liveness + `PC_MAP` for every `premier.durable(...)` declaration. Every other
/// top-level statement is carried through, and every `premier.durable(...)` call that is not
/// lowered is refused with a diagnostic: a module with diagnostics must not be emitted.
pub fn build_cfg_module(filename: &str, source: &str) -> CfgModule {
    let report = premier_analyzer::analyze_typescript_source(filename, source);
    let mut module = CfgModule {
        filename: filename.to_owned(),
        functions: Vec::new(),
        passthrough: Vec::new(),
        diagnostics: report.diagnostics,
    };
    if !report.parse_errors.is_empty() {
        return module; // no sound AST to lower; the diagnostics already say why
    }
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::ts());
    let ret = Parser::new(&allocator, source, source_type).parse();
    let semantic_ret = SemanticBuilder::new().build(&ret.program);
    let scoping = semantic_ret.semantic.scoping();
    let line_index = LineIndex::new(source);

    // Calls that were lowered, or refused with their own diagnostic.
    let mut handled: Vec<Span> = Vec::new();
    for stmt in &ret.program.body {
        let (decls, exported) = match stmt {
            Statement::ExportDeclaration(exp) => match &exp.declaration {
                Declaration::VariableDeclaration(vd) => (Some(&vd.declarations), true),
                _ => (None, false),
            },
            Statement::VariableDeclaration(vd) => (Some(&vd.declarations), false),
            _ => (None, false),
        };
        let durable = decls.and_then(|decls| {
            decls.iter().find_map(|decl| match &decl.init {
                Some(Expression::CallExpression(call)) if is_premier_durable_call(call) => {
                    Some((decl, call.as_ref(), decls.len()))
                }
                _ => None,
            })
        });
        let Some((decl, call, declarators)) = durable else {
            module.passthrough.push((
                module.functions.len(),
                stmt.span().source_text(source).to_owned(),
            ));
            continue;
        };
        if declarators != 1 {
            // Left unhandled: every durable call in the statement gets the E104 below.
            continue;
        }
        handled.push(call.span);
        let cx = DeclCx {
            source,
            scoping,
            line_index: &line_index,
            exported,
        };
        match lower_durable_decl(&cx, decl, call) {
            Ok(func) => module.functions.push(func),
            Err(diagnostics) => module.diagnostics.extend(diagnostics),
        }
    }

    let mut finder = UnloweredDurableFinder {
        handled: &handled,
        found: Vec::new(),
    };
    finder.visit_program(&ret.program);
    for (span, why) in finder.found {
        module.diagnostics.push(diag(
            source,
            &line_index,
            "PREMIER_E104",
            span,
            format!("This `premier.durable` use is not compiled: {why}"),
            DURABLE_SHAPE_FIX,
        ));
    }
    if module.functions.is_empty() && module.diagnostics.is_empty() {
        module.diagnostics.push(diag(
            source,
            &line_index,
            "PREMIER_E104",
            Span::new(0, 0),
            "No `premier.durable(...)` declaration to compile in this file",
            DURABLE_SHAPE_FIX,
        ));
    }
    module
}

struct DeclCx<'s> {
    source: &'s str,
    scoping: &'s Scoping,
    line_index: &'s LineIndex,
    exported: bool,
}

/// Lower one `const X = premier.durable(config, handler)` declarator, or say why it cannot be.
fn lower_durable_decl(
    cx: &DeclCx<'_>,
    decl: &VariableDeclarator<'_>,
    call: &CallExpression<'_>,
) -> Result<CfgFunction, Vec<PremierDiagnostic>> {
    let refuse = |span: Span, why: &str| {
        Err(vec![diag(
            cx.source,
            cx.line_index,
            "PREMIER_E104",
            span,
            format!("This `premier.durable` use is not compiled: {why}"),
            DURABLE_SHAPE_FIX,
        )])
    };
    let BindingPattern::BindingIdentifier(export_id) = &decl.id else {
        return refuse(decl.id.span(), "it must be bound to a plain identifier");
    };
    if !matches!(&call.callee, Expression::StaticMemberExpression(m) if m.property.name == "durable")
    {
        return refuse(
            call.callee.span(),
            "`premier.durable.fn` is not supported yet",
        );
    }
    let handler = call.arguments.iter().find_map(|arg| match arg {
        Argument::ArrowFunctionExpression(arrow) => Some((
            &arrow.params,
            match &arrow.body {
                ArrowFunctionBody::FunctionBody(body) => Ok(body.as_ref()),
                other => Err(other.to_expression()),
            },
        )),
        Argument::FunctionExpression(func) if !func.generator => {
            func.body.as_deref().map(|body| (&func.params, Ok(body)))
        }
        _ => None,
    });
    let Some((params, body)) = handler else {
        return refuse(
            call.span,
            "the handler must be an inline arrow function or (non-generator) function expression",
        );
    };
    if params.rest.is_some() || params.items.len() > 2 {
        return refuse(params.span, "the handler takes exactly `(ctx, input)`");
    }
    let Ok(ctx_name) = durable_ctx_name(call) else {
        return Err(Vec::new()); // destructured context parameter: Tier 1 already reported E107
    };

    let durable_name =
        extract_config_name(call).unwrap_or_else(|| export_id.name.as_str().to_owned());
    let mut builder = CfgBuilder::new(
        cx.source,
        cx.scoping,
        cx.line_index,
        export_id.name.as_str().to_owned(),
        durable_name,
        ctx_name.to_owned(),
    );
    if let Some(param) = params.items.get(1) {
        builder.lower_input_param(param);
    }
    match body {
        Ok(body) => builder.lower_body(body),
        Err(expr) => builder.lower_return(expr.span(), Some(expr)),
    }
    let (mut cfg, diagnostics) = builder.finish();
    cfg.exported = cx.exported;
    if !diagnostics.is_empty() {
        return Err(diagnostics);
    }
    // A CFG that breaks an invariant would run wrongly: refuse it in release builds too.
    if let Err(errors) = verify_ir(&cfg) {
        return Err(vec![diag(
            cx.source,
            cx.line_index,
            "PREMIER_E109",
            decl.span,
            format!(
                "Internal compiler error lowering `{}`: {}",
                cfg.export_name,
                errors.join("; ")
            ),
            "Please report this with the source; simplifying the control flow around try/catch may work around it",
        )]);
    }
    Ok(cfg)
}

/// Finds every use of `premier.durable` the module loop did not lower, so none is skipped silently.
struct UnloweredDurableFinder<'h> {
    handled: &'h [Span],
    found: Vec<(Span, &'static str)>,
}

impl UnloweredDurableFinder<'_> {
    fn is_premier(expr: &Expression<'_>) -> bool {
        match expr {
            Expression::Identifier(id) => id.name == "premier",
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "durable" | "fn") && Self::is_premier(&m.object)
            }
            _ => false,
        }
    }
}

impl<'a> Visit<'a> for UnloweredDurableFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_premier_durable_call(call) && !self.handled.contains(&call.span) {
            self.found.push((
                call.span,
                "it must be the only declarator of a top-level `const`, optionally exported",
            ));
        } else if matches!(&call.callee, Expression::ComputedMemberExpression(m) if Self::is_premier(&m.object))
        {
            self.found.push((
                call.span,
                "call it as `premier.durable(...)`, not through a computed member",
            ));
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        if decl.init.as_ref().is_some_and(Self::is_premier) {
            self.found.push((
                decl.span,
                "`premier` must be used under its own name, not through an alias",
            ));
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_import_specifier(&mut self, spec: &oxc_ast::ast::ImportSpecifier<'a>) {
        if spec.imported.name() == "premier" && spec.local.name != "premier" {
            self.found.push((
                spec.span,
                "`premier` must be imported under its own name, not an alias",
            ));
        }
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

/// JS for an expression plus the slots it reads.
type Lowered = (String, Vec<String>);

/// A sub-expression that was lowered separately: its source span and what replaces it.
type Replaced = (Span, String, Vec<String>);

/// Copy `expr`'s source text, rewriting free identifier references to their slots (Oxc
/// `SymbolId` -> unique slot name, strictly respecting AST boundaries and shadowing) and
/// splicing in the `replaced` sub-expressions.
fn rewrite_expr_with_slots(
    source: &str,
    expr: &Expression<'_>,
    scoping: &Scoping,
    sym_to_slot: &FxHashMap<SymbolId, String>,
    fallback_slots: &FxHashSet<String>,
    replaced: Vec<Replaced>,
) -> Lowered {
    let base_span = expr.span();
    let mut collector = FreeSlotCollector {
        scoping,
        sym_to_slot,
        fallback_slots,
        shadowed: FxHashSet::default(),
        hits: Vec::new(),
    };
    collector.visit_expression(expr);

    let mut ts_strips: Vec<Span> = Vec::new();
    TsAssertionStripper {
        strips: &mut ts_strips,
    }
    .visit_expression(expr);

    // `replaced` goes first so the stable sort applies a spliced sub-expression before the
    // identifier hits inside it, which are then skipped as overlapping.
    let mut edits = replaced;
    edits.extend(
        collector
            .hits
            .into_iter()
            .map(|(sp, text, slot)| (sp, text, vec![slot])),
    );
    edits.extend(
        ts_strips
            .into_iter()
            .map(|sp| (sp, String::new(), Vec::new())),
    );
    edits.sort_by_key(|(sp, ..)| sp.start);

    let mut out = String::with_capacity((base_span.end - base_span.start) as usize + 32);
    let mut used: FxHashSet<String> = FxHashSet::default();
    let mut cursor = base_span.start;
    for (sp, text, slots) in edits {
        if sp.start >= cursor && sp.end <= base_span.end {
            out.push_str(&source[cursor as usize..sp.start as usize]);
            out.push_str(&text);
            used.extend(slots);
            cursor = sp.end;
        }
    }
    out.push_str(&source[cursor as usize..base_span.end as usize]);

    let mut used_vec: Vec<String> = used.into_iter().collect();
    used_vec.sort();
    (out, used_vec)
}

struct TsAssertionStripper<'a> {
    strips: &'a mut Vec<Span>,
}

impl<'a> Visit<'a> for TsAssertionStripper<'a> {
    fn visit_ts_as_expression(&mut self, expr: &oxc_ast::ast::TSAsExpression<'a>) {
        self.strips
            .push(Span::new(expr.expression.span().end, expr.span.end));
        self.visit_expression(&expr.expression);
    }

    fn visit_ts_non_null_expression(&mut self, expr: &oxc_ast::ast::TSNonNullExpression<'a>) {
        self.strips
            .push(Span::new(expr.expression.span().end, expr.span.end));
        self.visit_expression(&expr.expression);
    }
}

struct FreeSlotCollector<'a> {
    scoping: &'a Scoping,
    sym_to_slot: &'a FxHashMap<SymbolId, String>,
    fallback_slots: &'a FxHashSet<String>,
    shadowed: FxHashSet<String>,
    /// (span, replacement text, slot read)
    hits: Vec<(Span, String, String)>,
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
            self.hits
                .push((id.span, format!("{prop_name}: $f.s.{slot}"), slot));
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
            self.hits.push((id.span, format!("$f.s.{slot}"), slot));
        }
    }

    fn visit_assignment_target_property_identifier(
        &mut self,
        prop: &oxc_ast::ast::AssignmentTargetPropertyIdentifier<'a>,
    ) {
        // `({ a } = v)`: a shorthand target must stay a property name, so spell out `a: <slot>`.
        if let Some(slot) = self.resolve_slot(&prop.binding) {
            let name = prop.binding.name.as_str();
            self.hits
                .push((prop.binding.span, format!("{name}: $f.s.{slot}"), slot));
        }
        if let Some(init) = &prop.init {
            self.visit_expression(init);
        }
    }
}

/// Counts the durable awaits an expression suspends on, and notes whether evaluating it can
/// change what another expression reads (a write or a call, including inside inline callbacks).
struct OperandScan<'c> {
    ctx: &'c str,
    fn_depth: u32,
    in_op: u32,
    awaits: usize,
    effects: bool,
}

impl<'a> Visit<'a> for OperandScan<'_> {
    fn visit_await_expression(&mut self, aw: &oxc_ast::ast::AwaitExpression<'a>) {
        if self.fn_depth == 0 && durable_op_name(&aw.argument, self.ctx).is_some() {
            self.awaits += 1;
            if let Expression::CallExpression(call) = &aw.argument {
                // Building the operation has no effect of its own, and its callbacks run under
                // the runtime, where they cannot change handler state.
                self.in_op += 1;
                for arg in &call.arguments {
                    self.visit_argument(arg);
                }
                self.in_op -= 1;
                return;
            }
        }
        walk::walk_await_expression(self, aw);
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        self.effects = true;
        walk::walk_assignment_expression(self, expr);
    }

    fn visit_update_expression(&mut self, expr: &oxc_ast::ast::UpdateExpression<'a>) {
        self.effects = true;
        walk::walk_update_expression(self, expr);
    }

    fn visit_call_expression(&mut self, expr: &CallExpression<'a>) {
        self.effects = true;
        walk::walk_call_expression(self, expr);
    }

    fn visit_new_expression(&mut self, expr: &oxc_ast::ast::NewExpression<'a>) {
        self.effects = true;
        walk::walk_new_expression(self, expr);
    }

    fn visit_tagged_template_expression(
        &mut self,
        expr: &oxc_ast::ast::TaggedTemplateExpression<'a>,
    ) {
        self.effects = true;
        walk::walk_tagged_template_expression(self, expr);
    }

    fn visit_function_body(&mut self, body: &FunctionBody<'a>) {
        if self.in_op == 0 {
            self.fn_depth += 1;
            walk::walk_function_body(self, body);
            self.fn_depth -= 1;
        }
    }

    // An expression-bodied arrow has no `FunctionBody`.
    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        if self.in_op == 0 {
            self.fn_depth += 1;
            walk::walk_arrow_function_expression(self, arrow);
            self.fn_depth -= 1;
        }
    }
}

/// The sub-expressions of `expr` in evaluation order, all of which always run, each with whether
/// its value may be parked in a slot (a bare callee is a function, which no slot can hold).
/// `None` for expression kinds with no such strict operand list.
fn operands_of<'e, 'x>(expr: &'e Expression<'x>) -> Option<Vec<(&'e Expression<'x>, bool)>> {
    fn args<'e, 'x>(ops: &mut Vec<(&'e Expression<'x>, bool)>, arguments: &'e [Argument<'x>]) {
        for arg in arguments {
            ops.push(match arg {
                Argument::SpreadElement(spread) => (&spread.argument, true),
                other => (other.to_expression(), true),
            });
        }
    }
    let mut ops = Vec::new();
    match expr {
        Expression::ParenthesizedExpression(e) => ops.push((&e.expression, true)),
        Expression::TSAsExpression(e) => ops.push((&e.expression, true)),
        Expression::TSSatisfiesExpression(e) => ops.push((&e.expression, true)),
        Expression::TSNonNullExpression(e) => ops.push((&e.expression, true)),
        Expression::TSTypeAssertion(e) => ops.push((&e.expression, true)),
        Expression::UnaryExpression(e) => ops.push((&e.argument, true)),
        Expression::BinaryExpression(e) => {
            ops.push((&e.left, true));
            ops.push((&e.right, true));
        }
        Expression::SequenceExpression(e) => ops.extend(e.expressions.iter().map(|x| (x, true))),
        Expression::TemplateLiteral(e) => ops.extend(e.expressions.iter().map(|x| (x, true))),
        Expression::ArrayExpression(e) => {
            for element in &e.elements {
                match element {
                    ArrayExpressionElement::SpreadElement(spread) => {
                        ops.push((&spread.argument, true))
                    }
                    ArrayExpressionElement::Elision(_) => {}
                    other => ops.push((other.to_expression(), true)),
                }
            }
        }
        Expression::ObjectExpression(e) => {
            for prop in &e.properties {
                match prop {
                    // A shorthand `{ a }` is rewritten to `a: <slot>` as a whole, never spliced.
                    ObjectPropertyKind::ObjectProperty(p) if !p.shorthand => {
                        if let Some(key) = p.key.as_expression() {
                            ops.push((key, true));
                        }
                        ops.push((&p.value, true));
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        ops.push((&spread.argument, true))
                    }
                    _ => {}
                }
            }
        }
        Expression::StaticMemberExpression(e) => ops.push((&e.object, true)),
        Expression::PrivateFieldExpression(e) => ops.push((&e.object, true)),
        Expression::ComputedMemberExpression(e) => {
            ops.push((&e.object, true));
            ops.push((&e.expression, true));
        }
        Expression::CallExpression(e) => {
            match &e.callee {
                // `this` for the call: the receiver is an ordinary value operand.
                Expression::StaticMemberExpression(m) => ops.push((&m.object, true)),
                Expression::ComputedMemberExpression(m) => {
                    ops.push((&m.object, true));
                    ops.push((&m.expression, true));
                }
                callee => ops.push((callee, false)),
            }
            args(&mut ops, &e.arguments);
        }
        Expression::NewExpression(e) => {
            ops.push((&e.callee, false));
            args(&mut ops, &e.arguments);
        }
        _ => return None,
    }
    Some(ops)
}

/// The part of an optional chain that always runs: its leftmost object.
fn chain_head<'e, 'x>(chain: &'e ChainExpression<'x>) -> &'e Expression<'x> {
    let mut cur = match &chain.expression {
        ChainElement::CallExpression(c) => &c.callee,
        ChainElement::TSNonNullExpression(t) => &t.expression,
        ChainElement::StaticMemberExpression(m) => &m.object,
        ChainElement::ComputedMemberExpression(m) => &m.object,
        ChainElement::PrivateFieldExpression(m) => &m.object,
    };
    loop {
        cur = match cur {
            Expression::CallExpression(c) => &c.callee,
            Expression::TSNonNullExpression(t) => &t.expression,
            Expression::StaticMemberExpression(m) => &m.object,
            Expression::ComputedMemberExpression(m) => &m.object,
            Expression::PrivateFieldExpression(m) => &m.object,
            head => return head,
        };
    }
}

/// `SuspendKind` for a name from `premier_oxc::DURABLE_CTX_OPS` / `DURABLE_FREE_OPS`.
fn suspend_kind(op_name: &str) -> Option<SuspendKind> {
    Some(match op_name {
        "step" => SuspendKind::Step,
        "mutate" => SuspendKind::Mutate,
        "sleep" => SuspendKind::Sleep,
        "waitEvent" => SuspendKind::WaitEvent,
        "now" => SuspendKind::Now,
        "all" => SuspendKind::All,
        "race" => SuspendKind::Race,
        "map" => SuspendKind::Map,
        "continueAsNew" => SuspendKind::ContinueAsNew,
        "durableGenerate" => SuspendKind::DurableGenerate,
        _ => return None,
    })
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
    temp_counter: u32,
    diagnostics: Vec<PremierDiagnostic>,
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
        Self {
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
            temp_counter: 0,
            diagnostics: Vec::new(),
            blocks: vec![entry],
            ex_table: Vec::new(),
            control_stack: Vec::new(),
            pending_label: None,
            try_depth: 0,
            finally_extra_succs: FxHashMap::default(),
            current_pc: 0,
            current_terminated: false,
        }
    }

    /// Bind the handler's input parameter (identifier or pattern, with an optional default).
    fn lower_input_param(&mut self, param: &FormalParameter<'_>) {
        let slot = match &param.pattern {
            BindingPattern::BindingIdentifier(id) => self.declare_binding_ident(id),
            pat => {
                self.register_pattern_symbols(pat);
                self.alloc_temp("input")
            }
        };
        self.param_input = Some(slot.clone());
        if let Some(default) = &param.initializer {
            self.lower_default(&slot, default);
        }
        self.lower_binding_pattern(&param.pattern, &slot);
    }

    fn refuse(&mut self, code: &str, span: Span, message: &str, fix: &str) {
        self.diagnostics
            .push(diag(self.source, self.line_index, code, span, message, fix));
    }

    /// Refuse a durable `await` that no lowering rule covers; it must never be emitted as-is.
    fn refuse_await(&mut self, span: Span) -> Lowered {
        self.refuse(
            "PREMIER_E105",
            span,
            "`await` of a durable operation is not supported in this position",
            "Await it into a `const` first and use the value: `const value = await ctx.step(...);`",
        );
        ("undefined".into(), Vec::new())
    }

    fn declare_raw_slot(&mut self, name: &str) -> String {
        if self.slots_set.insert(name.to_owned()) {
            self.slots_order.push(name.to_owned());
        }
        name.to_owned()
    }

    /// A new slot named `base`, or `base$N` when taken. Every binding and temp gets its own
    /// slot, so a user identifier that looks like a generated name (`e$1`, `$__t_1`) cannot
    /// end up sharing one.
    fn unique_slot(&mut self, base: &str) -> String {
        let mut name = base.to_owned();
        let mut n = 0u32;
        while !self.slots_set.insert(name.clone()) {
            n += 1;
            name = format!("{base}${n}");
        }
        self.slots_order.push(name.clone());
        name
    }

    fn alloc_temp(&mut self, prefix: &str) -> String {
        self.temp_counter += 1;
        self.unique_slot(&format!("$__{prefix}_{}", self.temp_counter))
    }

    fn declare_binding_ident(&mut self, id: &oxc_ast::ast::BindingIdentifier<'_>) -> String {
        if let Some(sym) = id.symbol_id.get() {
            if let Some(existing) = self.sym_to_slot.get(&sym) {
                return existing.clone();
            }
            let slot_name = self.unique_slot(id.name.as_str());
            self.sym_to_slot.insert(sym, slot_name.clone());
            return slot_name;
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

    fn rewrite(&self, expr: &Expression<'_>, replaced: Vec<Replaced>) -> Lowered {
        rewrite_expr_with_slots(
            self.source,
            expr,
            self.scoping,
            &self.sym_to_slot,
            &self.slots_set,
            replaced,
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
        let name = durable_op_name(expr, &self.param_ctx)?;
        let kind = suspend_kind(name)?;
        let Expression::CallExpression(call) = expr else {
            return None;
        };
        let (label_arg, fallback) = if kind == SuspendKind::DurableGenerate {
            (1, "ai")
        } else {
            (0, name)
        };
        let label = call
            .arguments
            .get(label_arg)
            .and_then(|a| match a {
                Argument::StringLiteral(s) => s.value.as_str().map(str::to_owned),
                _ => None,
            })
            .unwrap_or_else(|| format!("{fallback}_{}", self.current_pc));
        Some((kind, label))
    }

    /// (durable awaits, has effects) of `expr`; see `OperandScan`.
    fn scan(&self, expr: &Expression<'_>) -> (usize, bool) {
        let mut scan = OperandScan {
            ctx: &self.param_ctx,
            fn_depth: 0,
            in_op: 0,
            awaits: 0,
            effects: false,
        };
        scan.visit_expression(expr);
        (scan.awaits, scan.effects)
    }

    fn has_durable_await(&self, expr: &Expression<'_>) -> bool {
        self.scan(expr).0 > 0
    }

    fn slot_of(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> Option<String> {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
            .and_then(|s| self.sym_to_slot.get(&s).cloned())
    }

    /// End the current block by suspending on the durable op call `op`; lowering continues in
    /// the resume block, where `result_slot` (if any) holds the op's result.
    fn lower_suspend(
        &mut self,
        op: &Expression<'_>,
        pos: Span,
        kind: SuspendKind,
        label: String,
        result_slot: Option<String>,
    ) {
        if kind == SuspendKind::ContinueAsNew {
            let (input_js, used_slots) = match op {
                Expression::CallExpression(c) => c
                    .arguments
                    .first()
                    .and_then(|a| a.as_expression())
                    .map(|e| self.lower_expr_to_js(e)),
                _ => None,
            }
            .unwrap_or_else(|| ("undefined".into(), Vec::new()));
            self.set_pos(pos);
            self.blocks[self.current_pc].term = CfgTerminator::ContinueAsNew {
                input_js,
                used_slots,
            };
            // continueAsNew never resumes: whatever follows is lowered into an unreachable block.
            self.current_pc = self.new_block();
            self.current_terminated = false;
            return;
        }
        // The op's own arguments may await as well, so they go through the same lowering.
        let (op_expr_js, used_slots) = self.lower_expr_to_js(op);
        let resume_pc = self.new_block();
        self.set_pos(pos);
        self.blocks[self.current_pc].term = CfgTerminator::Suspend {
            kind,
            label,
            op_expr_js,
            used_slots,
            result_slot,
            resume_pc,
        };
        self.current_pc = resume_pc;
        self.current_terminated = false;
    }

    /// Can `expr` be left as source text and read after a later suspend instead of before it?
    /// True when it reads the same thing at both points: literals, bindings outside the handler
    /// (module state is not allowed to change) and, unless something evaluated in between has
    /// effects, handler variables and their properties. Callables stay text because no slot can
    /// hold a function.
    fn is_stable(&self, expr: &Expression<'_>, later_effects: bool) -> bool {
        match expr {
            Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::StringLiteral(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::ClassExpression(_) => true,
            Expression::TemplateLiteral(t) => t.expressions.is_empty(),
            Expression::Identifier(id) => !(later_effects && self.slot_of(id).is_some()),
            Expression::StaticMemberExpression(m) => {
                !m.optional && self.is_stable(&m.object, later_effects)
            }
            Expression::ParenthesizedExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSAsExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSNonNullExpression(e) => self.is_stable(&e.expression, later_effects),
            _ => false,
        }
    }

    /// Lower an operand that runs before a later operand's suspend. `None` leaves its source
    /// text in place (see `is_stable`); otherwise it is evaluated now, into a temp slot.
    fn lower_early(
        &mut self,
        expr: &Expression<'_>,
        spillable: bool,
        later_effects: bool,
    ) -> Option<Lowered> {
        let awaits = self.has_durable_await(expr);
        if !awaits && self.is_stable(expr, later_effects) {
            return None;
        }
        let (js, used) = self.lower_expr_to_js(expr);
        let mut inner = expr;
        while let Expression::ParenthesizedExpression(p) = inner {
            inner = &p.expression;
        }
        if awaits
            && matches!(
                inner,
                Expression::AwaitExpression(_)
                    | Expression::LogicalExpression(_)
                    | Expression::ConditionalExpression(_)
            )
        {
            return Some((js, used)); // already just a read of its own temp slot
        }
        if !spillable {
            self.refuse(
                "PREMIER_E105",
                expr.span(),
                "A computed callee cannot be held across a later `await` of a durable operation",
                "Await the argument into a `const` first, then make the call",
            );
            return Some((js, used));
        }
        let tmp = self.alloc_temp("t");
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: tmp.clone(),
                expr_js: js,
                used_slots: used,
            });
        Some((format!("$f.s.{tmp}"), vec![tmp]))
    }

    /// Lower operands given in evaluation order so each still runs exactly once and in that
    /// order: whatever runs before the last suspend is settled first, the rest stays in place.
    fn lower_operands(&mut self, ops: &[(&Expression<'_>, bool)]) -> Vec<Replaced> {
        let scans: Vec<(usize, bool)> = ops.iter().map(|(e, _)| self.scan(e)).collect();
        let Some(last_await) = scans.iter().rposition(|s| s.0 > 0) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (i, (expr, spillable)) in ops.iter().enumerate() {
            let lowered = if i < last_await {
                let later_effects = scans[i + 1..=last_await].iter().any(|s| s.1);
                self.lower_early(expr, *spillable, later_effects)
            } else if i == last_await {
                Some(self.lower_expr_to_js(expr))
            } else {
                None
            };
            if let Some((js, used)) = lowered {
                out.push((expr.span(), js, used));
            }
        }
        out
    }

    /// Lower an arbitrary expression that may `await ctx.*` in any position into a pure JS
    /// expression over slots, emitting the suspends (and short-circuit branches) it needs.
    fn lower_expr_to_js(&mut self, expr: &Expression<'_>) -> Lowered {
        if !self.has_durable_await(expr) {
            return self.rewrite(expr, Vec::new());
        }
        match expr {
            Expression::AwaitExpression(aw) => {
                let Some((kind, label)) = self.classify_suspend(&aw.argument) else {
                    return self.refuse_await(aw.span);
                };
                let tmp = self.alloc_temp("t");
                self.lower_suspend(&aw.argument, aw.span, kind, label, Some(tmp.clone()));
                (format!("$f.s.{tmp}"), vec![tmp])
            }
            Expression::LogicalExpression(log) => {
                let res_slot = self.alloc_temp("log");
                let (left_js, left_used) = self.lower_expr_to_js(&log.left);
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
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
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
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
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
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
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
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
            Expression::AssignmentExpression(assign) => self.lower_assignment(expr, assign),
            Expression::ChainExpression(chain) => {
                // Only the head of an optional chain always runs; an await behind a `?.` would
                // need a branch, so it is refused.
                let head = chain_head(chain);
                if self.scan(head).0 != self.scan(expr).0 {
                    return self.refuse_await(chain.span);
                }
                let replaced = self.lower_operands(&[(head, true)]);
                self.rewrite(expr, replaced)
            }
            _ => match operands_of(expr) {
                Some(ops) => {
                    let replaced = self.lower_operands(&ops);
                    self.rewrite(expr, replaced)
                }
                None => self.refuse_await(expr.span()),
            },
        }
    }

    /// An assignment whose target or right side awaits a durable op.
    fn lower_assignment(
        &mut self,
        expr: &Expression<'_>,
        assign: &AssignmentExpression<'_>,
    ) -> Lowered {
        let mut ops: Vec<(&Expression<'_>, bool)> = match &assign.left {
            AssignmentTarget::AssignmentTargetIdentifier(_) => Vec::new(),
            AssignmentTarget::StaticMemberExpression(m) => vec![(&m.object, true)],
            AssignmentTarget::ComputedMemberExpression(m) => {
                vec![(&m.object, true), (&m.expression, true)]
            }
            // A destructuring target only binds; an await in one of its defaults has no rule.
            AssignmentTarget::ObjectAssignmentTarget(_)
            | AssignmentTarget::ArrayAssignmentTarget(_)
                if self.scan(expr).0 == self.scan(&assign.right).0 =>
            {
                Vec::new()
            }
            _ => return self.refuse_await(assign.span),
        };
        if assign.operator == AssignmentOperator::Assign {
            ops.push((&assign.right, true));
            let replaced = self.lower_operands(&ops);
            return self.rewrite(expr, replaced);
        }
        // `&&=`, `||=` and `??=` evaluate the right side conditionally.
        let Some(binop) = assign.operator.to_binary_operator() else {
            return self.refuse_await(assign.span);
        };
        // `a op= b` reads `a` before evaluating `b`, so capture the old value ahead of any
        // suspend in `b` and write `a = old op b` afterwards.
        let rhs_effects = self.scan(&assign.right).1;
        let effects: Vec<bool> = ops.iter().map(|(e, _)| self.scan(e).1).collect();
        let mut parts: Vec<Lowered> = Vec::with_capacity(ops.len());
        for (i, (operand, spillable)) in ops.iter().enumerate() {
            let later_effects = rhs_effects || effects[i + 1..].contains(&true);
            let part = self.lower_early(operand, *spillable, later_effects);
            parts.push(part.unwrap_or_else(|| self.rewrite(operand, Vec::new())));
        }
        let (target_js, mut used) = match (&assign.left, parts.as_slice()) {
            (AssignmentTarget::AssignmentTargetIdentifier(id), _) => match self.slot_of(id) {
                Some(slot) => (format!("$f.s.{slot}"), vec![slot]),
                None => (id.name.as_str().to_owned(), Vec::new()),
            },
            (AssignmentTarget::StaticMemberExpression(m), [(obj, obj_used)]) => {
                (format!("({obj}).{}", m.property.name), obj_used.clone())
            }
            (_, [(obj, obj_used), (key, key_used)]) => (
                format!("({obj})[{key}]"),
                [obj_used.as_slice(), key_used.as_slice()].concat(),
            ),
            _ => return self.refuse_await(assign.span),
        };
        let old = self.alloc_temp("t");
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: old.clone(),
                expr_js: target_js.clone(),
                used_slots: used.clone(),
            });
        let (rhs_js, rhs_used) = self.lower_expr_to_js(&assign.right);
        used.push(old.clone());
        used.extend(rhs_used);
        used.sort();
        used.dedup();
        (
            format!("({target_js} = ($f.s.{old} {} ({rhs_js})))", binop.as_str()),
            used,
        )
    }

    /// `slot = <default>` when `slot` is `undefined`, as blocks so the default may suspend.
    fn lower_default(&mut self, slot: &str, default: &Expression<'_>) {
        let def_pc = self.new_block();
        let join_pc = self.new_block();
        self.blocks[self.current_pc].term = CfgTerminator::Branch {
            cond_js: format!("$f.s.{slot} === undefined"),
            used_slots: vec![slot.to_owned()],
            then_pc: def_pc,
            else_pc: join_pc,
        };
        self.current_pc = def_pc;
        self.current_terminated = false;
        let (def_js, def_used) = self.lower_expr_to_js(default);
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: slot.to_owned(),
                expr_js: def_js,
                used_slots: def_used,
            });
        self.blocks[self.current_pc].term = CfgTerminator::Jump {
            target_pc: join_pc,
            bump_loop: false,
        };
        self.current_pc = join_pc;
        self.current_terminated = false;
    }

    fn lower_binding_pattern(&mut self, pat: &BindingPattern<'_>, rhs_slot: &str) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                let target_slot = self.declare_binding_ident(id);
                if target_slot != rhs_slot {
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
                            slot: target_slot,
                            expr_js: format!("$f.s.{rhs_slot}"),
                            used_slots: vec![rhs_slot.to_owned()],
                        });
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                let val_slot = self.alloc_temp("def");
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot: val_slot.clone(),
                        expr_js: format!("$f.s.{rhs_slot}"),
                        used_slots: vec![rhs_slot.to_owned()],
                    });
                self.lower_default(&val_slot, &ap.right);
                self.lower_binding_pattern(&ap.left, &val_slot);
            }
            BindingPattern::ObjectPattern(obj) => {
                let mut excluded_keys: Vec<String> = Vec::new();
                for prop in &obj.properties {
                    let (prop_access, mut used) = match &prop.key {
                        PropertyKey::StaticIdentifier(k) => {
                            excluded_keys.push(serde_json::to_string(k.name.as_str()).unwrap());
                            (
                                format!("$f.s.{rhs_slot}.{}", k.name),
                                vec![rhs_slot.to_owned()],
                            )
                        }
                        PropertyKey::StringLiteral(s) => {
                            let lit =
                                serde_json::to_string(s.value.as_str().unwrap_or("")).unwrap();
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
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot,
                                expr_js: prop_access,
                                used_slots: used,
                            });
                    } else {
                        let tmp = self.alloc_temp("prop");
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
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
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot,
                                expr_js: elem_access,
                                used_slots: vec![rhs_slot.to_owned()],
                            });
                    } else {
                        let tmp = self.alloc_temp("elem");
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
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
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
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
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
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
                    self.lower_suspend(&aw.argument, decl.span, kind, label, Some(slot));
                    continue;
                }
                let (expr_js, used) = self.lower_expr_to_js(init);
                self.set_pos(decl.span);
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot,
                        expr_js,
                        used_slots: used,
                    });
            } else {
                let pat_slot = self.alloc_temp("pat");
                if let Expression::AwaitExpression(aw) = init
                    && let Some((kind, label)) = self.classify_suspend(&aw.argument)
                {
                    self.lower_suspend(
                        &aw.argument,
                        decl.span,
                        kind,
                        label,
                        Some(pat_slot.clone()),
                    );
                } else {
                    let (expr_js, used) = self.lower_expr_to_js(init);
                    self.set_pos(decl.span);
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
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
        if let ControlFrame::TryFinally { pending_jumps, .. } =
            &mut self.control_stack[finally_frame_idx]
        {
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
                    self.lower_suspend(&aw.argument, es.span, kind, label, None);
                    return;
                }
                // Handle `x = await ctx.step(...)` assignment!
                if let Expression::AssignmentExpression(assign) = &es.expression
                    && assign.operator == oxc_ast::ast::AssignmentOperator::Assign
                    && self.has_durable_await(&assign.right)
                    && let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
                    && let Some(target_slot) = self.slot_of(id)
                {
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
                    // An IIFE so the iterable expression is evaluated exactly once.
                    expr_js: format!("((v) => (Array.isArray(v) ? v : Array.from(v)))({rhs_js})"),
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
                        let item_js = format!("$f.s.{cur_item_slot}");
                        let instr = match self.slot_of(id) {
                            Some(slot) => CfgInstr::BindSlot {
                                slot,
                                expr_js: item_js,
                                used_slots: vec![cur_item_slot],
                            },
                            // Not a handler variable (module scope): assign it by name.
                            None => CfgInstr::ExecExpr {
                                expr_js: format!("{} = {item_js}", id.name),
                                used_slots: vec![cur_item_slot],
                            },
                        };
                        self.blocks[self.current_pc].instrs.push(instr);
                    }
                    other => self.refuse(
                        "PREMIER_E106",
                        other.span(),
                        "This `for..of` loop target is not supported inside a durable handler",
                        "Declare the loop variable: `for (const item of items) { ... }`",
                    ),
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
                } else {
                    self.refuse(
                        "PREMIER_E106",
                        brk.span,
                        "`break` has no enclosing loop, switch or label to leave",
                        "Remove it, or put it inside the loop it should leave",
                    );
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
                } else {
                    self.refuse(
                        "PREMIER_E106",
                        cont.span,
                        "`continue` has no enclosing loop to continue",
                        "Remove it, or put it inside the loop it should continue",
                    );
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
                // Every block allocated while lowering the body belongs to the try range, not
                // only those up to the fallthrough block: if/loops allocate their merge block
                // before the resume blocks created inside them.
                let try_end_pc = self.blocks.len() - 1;
                let try_fallthrough_pc = if !self.current_terminated {
                    Some(self.current_pc)
                } else {
                    None
                };

                // Allocate catch blocks strictly AFTER try_end_pc!
                let mut catch_fallthrough_pc = None;
                let (catch_pc, catch_end_pc, catch_slot) = if let Some(ref handler) = ts.handler {
                    let cpc = self.new_block();
                    // A destructured `catch ({ message })` binds from a temp holding the error.
                    let cslot = handler.param.as_ref().map(|p| match &p.pattern {
                        BindingPattern::BindingIdentifier(id) => self.declare_binding_ident(id),
                        _ => self.alloc_temp("catch"),
                    });
                    self.current_pc = cpc;
                    self.current_terminated = false;
                    if let (Some(param), Some(slot)) = (&handler.param, &cslot) {
                        self.lower_binding_pattern(&param.pattern, slot);
                    }
                    self.lower_stmts(&handler.body.body);
                    let cend = self.blocks.len() - 1; // same rule as try_end_pc
                    if !self.current_terminated {
                        catch_fallthrough_pc = Some(self.current_pc);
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
            Statement::ReturnStatement(ret) => self.lower_return(ret.span, ret.argument.as_ref()),
            Statement::ThrowStatement(th) => {
                self.set_pos(th.span);
                let (expr_js, used) = self.lower_expr_to_js(&th.argument);
                self.blocks[self.current_pc].term = CfgTerminator::Throw {
                    expr_js,
                    used_slots: used,
                };
                self.current_terminated = true;
            }
            // Types only: nothing to run.
            Statement::EmptyStatement(_)
            | Statement::TSTypeAliasDeclaration(_)
            | Statement::TSInterfaceDeclaration(_) => {}
            Statement::FunctionDeclaration(_)
            | Statement::ClassDeclaration(_)
            | Statement::TSEnumDeclaration(_) => self.refuse(
                "PREMIER_E106",
                stmt.span(),
                "A function, class or enum declared inside a durable handler is not compiled",
                "Move the declaration to module scope, above the `premier.durable(...)` declaration",
            ),
            other => self.refuse(
                "PREMIER_E106",
                other.span(),
                "This statement is not supported inside a durable handler",
                "Move it into a `ctx.step(...)` callback or a module-level helper function",
            ),
        }
    }

    fn lower_return(&mut self, span: Span, arg: Option<&Expression<'_>>) {
        self.set_pos(span);
        let (expr_js, used) = match arg {
            None => (None, Vec::new()),
            Some(arg) => {
                let (js, used) = match self.classify_suspend(arg) {
                    // An async function awaits a returned thenable, so returning a durable op
                    // suspends on it. Inside a try that await would also catch, unlike the source.
                    Some(_) if self.try_depth > 0 => {
                        self.refuse(
                            "PREMIER_E105",
                            arg.span(),
                            "Returning an un-awaited durable operation from inside `try` is not supported",
                            "Write `return await ctx.step(...)`",
                        );
                        ("undefined".into(), Vec::new())
                    }
                    Some((kind, label)) => {
                        let tmp = self.alloc_temp("t");
                        self.lower_suspend(arg, span, kind, label, Some(tmp.clone()));
                        (format!("$f.s.{tmp}"), vec![tmp])
                    }
                    None => self.lower_expr_to_js(arg),
                };
                (Some(js), used)
            }
        };
        if let Some(fin_idx) = self.innermost_finally_frame_above(0) {
            self.blocks[self.current_pc]
                .instrs
                .push(CfgInstr::SetPendingComp {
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

    fn finish(mut self) -> (CfgFunction, Vec<PremierDiagnostic>) {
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
                    CfgInstr::BindSlot {
                        slot, used_slots, ..
                    } => {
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
                CfgTerminator::Suspend {
                    kind,
                    label,
                    resume_pc,
                    ..
                } => {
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

        let func = CfgFunction {
            export_name: self.export_name,
            exported: false,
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
        };
        (func, self.diagnostics)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_ir_rejects_a_try_range_that_misses_a_block_lowered_inside_it() {
        let src = r#"export const W = premier.durable({ name: "w" }, async (ctx, n) => {
            try { if (n > 0) { await ctx.step("a", () => 1); } } catch (e) { return 0; }
            return 1;
        });"#;
        let module = build_cfg_module("w.ts", src);
        assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
        let mut func = module.functions[0].clone();
        assert_eq!(verify_ir(&func), Ok(()));
        // The range the builder used to emit: it stopped before the step's resume block.
        func.ex_table[0].try_end_pc -= 1;
        let errors = verify_ir(&func).unwrap_err();
        assert!(
            errors
                .iter()
                .any(|e| e.contains("leaves its try/catch/finally region")),
            "{errors:?}"
        );
    }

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
        assert!(
            module.diagnostics.is_empty(),
            "diagnostics: {:?}",
            module.diagnostics
        );
        assert_eq!(module.functions.len(), 1);
        let f = &module.functions[0];
        assert!(verify_ir(f).is_ok());
        let labels: Vec<&str> = f.checkpoints.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(
            labels,
            vec!["assess-risk", "hold-funds", "await-mgr", "capture"]
        );
        let cap = &f.checkpoints[3];
        assert!(cap.live_slots.contains(&"hold".to_owned()));
        assert!(cap.live_slots.contains(&"risk".to_owned()));
        assert!(!cap.live_slots.contains(&"req".to_owned()));
        assert!(
            !f.pc_map.is_empty(),
            "pc_map should capture UTF-16 source provenance"
        );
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
        assert!(
            module.diagnostics.is_empty(),
            "diagnostics: {:?}",
            module.diagnostics
        );
        let f = &module.functions[0];
        assert!(verify_ir(f).is_ok(), "verify_ir failed: {:?}", verify_ir(f));
        // Outer `e` and catch `e` MUST receive distinct slots (`e` and `e$1`)!
        assert!(f.slots.contains(&"e".to_owned()));
        assert!(
            f.slots.contains(&"e$1".to_owned()),
            "shadowed catch(e) must get distinct slot: {:?}",
            f.slots
        );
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
        assert_eq!(
            compare_replay_compatibility(f1, f2),
            ReplayCompatVerdict::Safe
        );
        assert!(matches!(
            compare_replay_compatibility(f1, f3),
            ReplayCompatVerdict::BreakingReplay { .. }
        ));
    }
}
