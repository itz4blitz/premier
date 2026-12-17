// SPDX-License-Identifier: MIT OR Apache-2.0
//! Small CFG IR, Oxc `SymbolId`-keyed AST-to-CFG builder, backward liveness over normal + unwind
//! edges, laminar `EX_TABLE`, `PC_MAP` source provenance, structural replay-plan hashing, and
//! mandatory `verify_ir` invariant checker (`ADR-0005`, `ADR-0018`).

use std::collections::BTreeMap;
use std::fmt;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrayExpressionElement, ArrowFunctionBody, AssignmentExpression, AssignmentOperator,
    AssignmentTarget, BindingPattern, CallExpression, ChainElement, ChainExpression, Declaration,
    Expression, ForStatementInit, FormalParameter, FunctionBody, LogicalOperator,
    ObjectPropertyKind, PropertyKey, SimpleAssignmentTarget, Statement, UnaryOperator,
    VariableDeclarationKind, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_semantic::{ScopeFlags, Scoping, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use premier_analyzer::oracle::IrLiteral;
use premier_analyzer::{
    PremierTypeIR, PremierTypeId, StorableBuiltinKind, TypeIrArena, TypeOracle, WireOpaqueKind,
};
use premier_oxc::{
    DURABLE_CTX_OPS, DURABLE_FREE_OPS, DiagnosticSeverity, LineCol, LineIndex, OpCtx,
    PremierDiagnostic, durable_call_name, durable_ctx, durable_op_name, is_premier_durable_call,
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SuspendKind {
    Call,
    Step,
    Query,
    QueryLive,
    Mutate,
    MutateBatch,
    Sleep,
    WaitEvent,
    Now,
    All,
    AllSettled,
    Race,
    Any,
    Map,
    Retry,
    DurableGenerate,
    ContinueAsNew,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum LabelKind {
    #[default]
    Explicit,
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointMeta {
    pub pc: usize,
    pub resume_pc: usize,
    pub kind: SuspendKind,
    pub label: String,
    #[serde(default)]
    pub label_kind: LabelKind,
    /// Slots the resume block reads from the stored frame.
    pub live_slots: Vec<String>,
    /// Slot the runtime writes the operation's result into before that block runs.
    #[serde(default)]
    pub result_slot: Option<String>,
    /// For a fan-out: the durable operations inside it, in source order, as `op(label)`. Their
    /// step rows are stored as each branch commits, keyed by branch position and label.
    #[serde(default)]
    pub branch_ops: Vec<String>,
    /// Active enclosing loop nesting descriptors at this suspend site (`loop#0:...`).
    #[serde(default)]
    pub enclosing_loops: Vec<String>,
    /// Active enclosing exception handler descriptors (`try#0:catch`, `try#1:finally`, ...).
    #[serde(default)]
    pub enclosing_handlers: Vec<String>,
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
    /// Slots the `catch` / `finally` block can still read when an exception enters it. The
    /// runtime checkpoints the frame there and keeps only these.
    #[serde(default)]
    pub catch_live: Vec<String>,
    #[serde(default)]
    pub finally_live: Vec<String>,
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
        opts_js: Option<String>,
        used_slots: Vec<String>,
    },
    /// End of a `finally` block. `comp_slot` holds the pc to continue at (the statement after
    /// the try, the next `finally` out, or the target of the return/break/continue that came
    /// through); it is `undefined` when an exception or a cancellation entered the block, and
    /// then the runtime carries on unwinding.
    EndFinally {
        comp_slot: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgBlock {
    pub pc: usize,
    pub instrs: Vec<CfgInstr>,
    pub term: CfgTerminator,
    pub live_in: Vec<String>,
    pub live_out: Vec<String>,
    /// Slots that can be in the frame when the block starts and that nothing reads again: the
    /// block deletes them first. A slot a closure may still read is not among them.
    #[serde(default)]
    pub dead_in: Vec<String>,
    /// Slots that can be in the frame when the block ends and are not live after it: deleted
    /// before the runtime gets the frame back.
    #[serde(default)]
    pub dead_out: Vec<String>,
    pub source_pos: Option<LineCol>,
    /// Where the terminator comes from when it is a suspend, return, throw or `continueAsNew`
    /// (the block may start several statements earlier, or be a resume block with no start).
    #[serde(default)]
    pub term_pos: Option<LineCol>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfgFunction {
    /// Present for a durable function, including a helper without arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_slots: Option<Vec<String>>,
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
    /// Compensation handlers lifted out of the frame: (handler id, `($c, $arg, $cctx) => ...`,
    /// sorted names of what it captures). A call site passes `{ $handler: id, $captures: {...} }`
    /// instead of the function.
    #[serde(default)]
    pub compensations: Vec<(String, String, Vec<String>)>,
    /// The zero-based source line each `compensations` entry was lifted from, by index (for
    /// source maps).
    #[serde(default)]
    pub compensation_lines: Vec<u32>,
    /// Slots held as `{ v }` cells in a stored frame (sorted).
    #[serde(default)]
    pub cell_slots: Vec<String>,
    /// Primitive STIR names or structural fingerprints of values read back from
    /// a suspended frame, keyed by lowered slot.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub slot_types: BTreeMap<String, String>,
    /// Values persisted separately from the frame, by handler id and capture name.
    /// The empty capture name denotes the receipt or explicit rollback argument.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rollback_types: BTreeMap<String, BTreeMap<String, String>>,
    /// Type aliases and interfaces declared in the handler, emitted in a scope around the whole
    /// compiled object (`step` and `compensations`) so the code that names them still type-checks.
    #[serde(default)]
    pub local_types: Vec<String>,
    /// The `premier.durable` config as written, when it has more than its `name`: (key, value
    /// source text) in source order, with `name` as a JSON string and `...` for a spread. The
    /// compiled object's `config` is built from it, so no key is lost.
    #[serde(default)]
    pub config_fields: Vec<(String, String)>,
    /// The handler's (input, output) TypeScript types as written, for the compiled object's
    /// type-only `$io` member; `None` when they cannot be named outside the handler.
    #[serde(default)]
    pub io_types: Option<(String, String)>,
    /// Whether the durable function calls `<ctx>.search(...)` anywhere in its body.
    #[serde(default)]
    pub uses_search: bool,
    /// Source text of the label argument for `<ctx>.onRollback(...)` calls missing a handler
    /// function (0/1-arg calls or explicit `undefined`/`null`/`void` second argument).
    #[serde(default)]
    pub bare_on_rollback: Vec<String>,
    pub bundle_hash: String,
    pub replay_plan_hash: String,
}

impl CfgFunction {
    /// Canonical `types.lock` v1 `fn1:<64-hex>` workflow contract digest (shared by `premier_lower` and `premier_lock`).
    pub fn function_hash(&self) -> String {
        let mut h = Sha256::new();
        h.update(b"fn1:");
        h.update(self.replay_plan_hash.as_bytes());
        format!("fn1:{}", hex::encode(h.finalize()))
    }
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
    /// Zero-based source line each `passthrough` entry starts on, by index (for source maps).
    #[serde(default)]
    pub passthrough_lines: Vec<u32>,
    pub diagnostics: Vec<PremierDiagnostic>,
    #[serde(default)]
    pub parse_errors: Vec<String>,
    #[serde(default)]
    pub durable_functions_found: usize,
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
    BreakingReplay { changes: Vec<String> },
}

/// Compare two builds of a workflow. `Safe` exactly when their `replay_plan_hash` is equal, which
/// is when a frame stored by one can be resumed by the other; otherwise say what differs.
pub fn compare_replay_compatibility(old: &CfgFunction, new: &CfgFunction) -> ReplayCompatVerdict {
    if old.replay_plan_hash == new.replay_plan_hash {
        return ReplayCompatVerdict::Safe;
    }
    let show = |c: &CheckpointMeta| {
        format!(
            "{:?} `{}` at pc {} resuming at pc {} with slots [{}] and its result in {}{}",
            c.kind,
            c.label,
            c.pc,
            c.resume_pc,
            c.live_slots.join(", "),
            c.result_slot.as_deref().unwrap_or("no slot"),
            if c.branch_ops.is_empty() {
                String::new()
            } else {
                format!(", running [{}]", c.branch_ops.join(", "))
            }
        )
    };
    let mut changes = Vec::new();
    for i in 0..old.checkpoints.len().max(new.checkpoints.len()) {
        match (old.checkpoints.get(i), new.checkpoints.get(i)) {
            (Some(o), Some(n)) if show(o) != show(n) => changes.push(format!(
                "checkpoint {} changed: was {}, now {}",
                i + 1,
                show(o),
                show(n)
            )),
            (Some(o), None) => changes.push(format!("checkpoint {} removed: {}", i + 1, show(o))),
            (None, Some(n)) => changes.push(format!("checkpoint {} added: {}", i + 1, show(n))),
            _ => {}
        }
    }
    if old.param_input != new.param_input {
        changes.push(format!(
            "input slot changed: was {:?}, now {:?}",
            old.param_input, new.param_input
        ));
    }
    for (slot, ty) in &old.slot_types {
        if new.slot_types.get(slot) != Some(ty) {
            changes.push(format!("stored type of slot `{slot}` changed"));
        }
    }
    for slot in new.slot_types.keys() {
        if !old.slot_types.contains_key(slot) {
            changes.push(format!("stored type of slot `{slot}` is now known"));
        }
    }
    if serde_json::to_string(&old.ex_table).unwrap()
        != serde_json::to_string(&new.ex_table).unwrap()
    {
        changes.push("try/catch/finally layout changed".to_owned());
    }
    let captures_of = |f: &CfgFunction, id: &str| -> Option<String> {
        f.compensations
            .iter()
            .find(|(i, ..)| i == id)
            .map(|(_, _, captures)| captures.join(", "))
    };
    for (id, _, _) in &old.compensations {
        match (captures_of(old, id), captures_of(new, id)) {
            (Some(o), Some(n)) if o != n => changes.push(format!(
                "compensation `{id}` changed its captures: was [{o}], now [{n}]"
            )),
            (_, None) => changes.push(format!("compensation `{id}` removed")),
            _ => {}
        }
    }
    for (id, _, _) in &new.compensations {
        if captures_of(old, id).is_none() {
            changes.push(format!("compensation `{id}` added"));
        }
    }
    if old.rollback_types != new.rollback_types {
        changes.push("stored compensation argument or capture type changed".to_owned());
    }
    for slot in &old.cell_slots {
        if !new.cell_slots.contains(slot) {
            changes.push(format!(
                "slot `{slot}` changed layout: was a cell `{{ v }}`, now a plain value"
            ));
        }
    }
    for slot in &new.cell_slots {
        if !old.cell_slots.contains(slot) {
            changes.push(format!(
                "slot `{slot}` changed layout: was a plain value, now a cell `{{ v }}`"
            ));
        }
    }
    if changes.is_empty() {
        // What is left of the hash: the workflow name, and where a finally block continues.
        changes.push("frame layout changed".to_owned());
    }
    ReplayCompatVerdict::BreakingReplay { changes }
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

/// Message of the diagnostic for a file with nothing to compile (an editor has no use for it).
pub const NO_DURABLE_DECLARATION: &str =
    "No `premier.durable(...)` declaration to compile in this file";

/// Parse a TypeScript source file, run `premier_analyzer`, and build verified Small CFG IR +
/// backward liveness + `PC_MAP` for every `premier.durable(...)` declaration. Every other
/// top-level statement is carried through, and every `premier.durable(...)` call that is not
/// lowered is refused with a diagnostic: a module with diagnostics must not be emitted.
pub fn build_cfg_module(filename: &str, source: &str) -> CfgModule {
    let oracle = premier_analyzer::ProjectTypeOracle::new(premier_analyzer::OracleMode::Strict);
    oracle.set_overlay(filename, source);
    build_cfg_module_with_oracle(
        filename,
        source,
        &oracle,
        premier_analyzer::EffectCheckOptions::default(),
    )
}

/// Build verified Small CFG IR using a caller-owned [`premier_analyzer::ProjectTypeOracle`]
/// (e.g., persistent LSP oracle with unsaved overlays or `--strict` CI checking).
pub fn build_cfg_module_with_oracle(
    filename: &str,
    source: &str,
    oracle: &premier_analyzer::ProjectTypeOracle,
    opts: premier_analyzer::EffectCheckOptions,
) -> CfgModule {
    let file_path = std::path::Path::new(filename);
    let report = premier_analyzer::analyze_typescript_with_oracle(file_path, source, oracle, opts);
    let has_parse_errors = !report.parse_errors.is_empty();
    let mut module = CfgModule {
        filename: filename.to_owned(),
        functions: Vec::new(),
        passthrough: Vec::new(),
        passthrough_lines: Vec::new(),
        diagnostics: report.diagnostics,
        parse_errors: report.parse_errors,
        durable_functions_found: report.durable_functions_found,
    };
    if has_parse_errors {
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
    let mut seen_durable_names: FxHashSet<String> = FxHashSet::default();
    let helpers = premier_oxc::durable_helpers(&ret.program, scoping);
    let mut lowered_schema_count = 0usize;
    for stmt in &ret.program.body {
        let (vd_opt, exported) = match stmt {
            Statement::ExportDeclaration(exp) => match &exp.declaration {
                Declaration::VariableDeclaration(vd) => (Some(vd.as_ref()), true),
                _ => (None, false),
            },
            Statement::VariableDeclaration(vd) => (Some(vd.as_ref()), false),
            _ => (None, false),
        };
        let durable = vd_opt.and_then(|vd| {
            vd.declarations.iter().find_map(|decl| match &decl.init {
                Some(Expression::CallExpression(call))
                    if is_premier_durable_call(call, Some(scoping)) =>
                {
                    Some((vd.kind, decl, call.as_ref(), vd.declarations.len()))
                }
                _ => None,
            })
        });
        let Some((kind, decl, call, declarators)) = durable else {
            let (rewritten, count, schema_diags) =
                lower_premier_schema_calls(stmt, source, file_path, oracle, &line_index);
            module.diagnostics.extend(schema_diags);
            lowered_schema_count += count;
            module.passthrough.push((module.functions.len(), rewritten));
            module
                .passthrough_lines
                .push(line_index.line_col(source, stmt.span().start).line);
            continue;
        };
        if declarators != 1 {
            // Left unhandled: every durable call in the statement gets the E104 below.
            continue;
        }
        handled.push(call.span);
        if kind != VariableDeclarationKind::Const {
            module.diagnostics.push(diag(
                source,
                &line_index,
                "PREMIER_E104",
                call.span,
                "This `premier.durable` use is not compiled: durable workflows must be declared with `const`",
                DURABLE_SHAPE_FIX,
            ));
            continue;
        }
        let cx = DeclCx {
            helpers: &helpers,
            file_path,
            oracle,
            strict_unknown: opts.strict_unknown,
            source,
            scoping,
            line_index: &line_index,
            exported,
        };
        match lower_durable_decl(&cx, decl, call) {
            Ok(func) => {
                if !seen_durable_names.insert(func.durable_name.clone()) {
                    module.diagnostics.push(diag(
                        source,
                        &line_index,
                        "PREMIER_E104",
                        call.span,
                        format!(
                            "Duplicate durable workflow name `{}` in the same module; every `premier.durable` declaration must have a unique name",
                            func.durable_name
                        ),
                        "Give each `premier.durable` declaration a distinct `{ name: \"...\" }`",
                    ));
                } else {
                    module.functions.push(func);
                }
            }
            Err(diagnostics) => module.diagnostics.extend(diagnostics),
        }
    }

    // A stored stack must be readable as a unit. Bind the root to its lexical
    // helper table, independent of declaration order and recursion depth.
    if !helpers.is_empty() {
        let mut plans = module
            .functions
            .iter()
            .filter_map(|f| {
                f.argument_slots
                    .as_ref()
                    .map(|args| (&f.export_name, &f.durable_name, args, &f.replay_plan_hash))
            })
            .collect::<Vec<_>>();
        plans.sort_unstable();
        let plans = serde_json::to_vec(&plans).unwrap();
        for f in module
            .functions
            .iter_mut()
            .filter(|f| f.argument_slots.is_none())
        {
            let digest = Sha256::new()
                .chain_update(&f.replay_plan_hash)
                .chain_update(&plans)
                .finalize();
            f.replay_plan_hash = format!("rplan:{}", hex::encode(&digest[..16]));
        }
    }
    let mut finder = UnloweredDurableFinder {
        scoping,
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
    if module.functions.is_empty() && lowered_schema_count == 0 && module.diagnostics.is_empty() {
        module.diagnostics.push(diag(
            source,
            &line_index,
            "PREMIER_E104",
            Span::new(0, 0),
            NO_DURABLE_DECLARATION,
            DURABLE_SHAPE_FIX,
        ));
    }
    module
}

/// Collect every zero-arg `premier.schema<T>()` call inside an AST node (`(call_span, type_arg_span)`).
struct SchemaCallFinder {
    edits: Vec<(Span, Span)>,
}

impl<'v> Visit<'v> for SchemaCallFinder {
    fn visit_call_expression(&mut self, call: &CallExpression<'v>) {
        if call.arguments.is_empty()
            && let Some(ta) = &call.type_arguments
            && ta.params.len() == 1
            && let Expression::StaticMemberExpression(m) = call.callee.get_inner_expression()
            && m.property.name == "schema"
            && let Expression::Identifier(id) = m.object.get_inner_expression()
            && id.name == "premier"
        {
            self.edits.push((call.span, ta.params[0].span()));
        }
        walk::walk_call_expression(self, call);
    }
}

/// Apply `premier.schema<T>()` lowering across a source slice starting at `base_start`.
fn apply_schema_call_edits(
    base_start: usize,
    base_text: &str,
    mut edits: Vec<(Span, Span)>,
    source: &str,
    file_path: &std::path::Path,
    oracle: &premier_analyzer::ProjectTypeOracle,
    line_index: &LineIndex,
) -> (String, usize, Vec<PremierDiagnostic>) {
    if edits.is_empty() {
        return (base_text.to_owned(), 0, Vec::new());
    }
    let mut out = base_text.to_owned();
    let mut diags = Vec::new();
    let count = edits.len();
    // Apply right-to-left so byte offsets remain valid
    edits.sort_by_key(|(call_span, _)| std::cmp::Reverse(call_span.end));
    for (call_span, ty_span) in edits {
        let close_paren = call_span.end.saturating_sub(1) as usize;
        let rel = close_paren.saturating_sub(base_start);
        if rel <= out.len() {
            let ty_text = ty_span.source_text(source);
            match oracle.lower_type_text_to_schema_json(file_path, ty_text) {
                Ok(schema_json) => {
                    out.insert_str(rel, &schema_json.to_string());
                }
                Err(err) => {
                    diags.push(diag(
                        source,
                        line_index,
                        "PREMIER_E301",
                        ty_span,
                        format!("Cannot lower `premier.schema<{ty_text}>()`: {err}"),
                        "Use a concrete Storable/Wire type (interfaces, primitives, unions, arrays, Date, URL, Uint8Array) or pass an explicit SchemaNode descriptor",
                    ));
                }
            }
        }
    }
    (out, count, diags)
}

/// Rewrite every zero-arg `premier.schema<T>()` call inside a passthrough statement into
/// `premier.schema<T>(<static SchemaNode JSON>)` using `ProjectTypeOracle` (ADR-0006 §2.3).
fn lower_premier_schema_calls(
    stmt: &Statement<'_>,
    source: &str,
    file_path: &std::path::Path,
    oracle: &premier_analyzer::ProjectTypeOracle,
    line_index: &LineIndex,
) -> (String, usize, Vec<PremierDiagnostic>) {
    let mut finder = SchemaCallFinder { edits: Vec::new() };
    finder.visit_statement(stmt);
    apply_schema_call_edits(
        stmt.span().start as usize,
        stmt.span().source_text(source),
        finder.edits,
        source,
        file_path,
        oracle,
        line_index,
    )
}

/// Rewrite every zero-arg `premier.schema<T>()` call inside an expression (e.g., `premier.durable` config).
fn lower_premier_schema_calls_in_expr(
    expr: &Expression<'_>,
    source: &str,
    file_path: &std::path::Path,
    oracle: &premier_analyzer::ProjectTypeOracle,
    line_index: &LineIndex,
) -> (String, Vec<PremierDiagnostic>) {
    let mut finder = SchemaCallFinder { edits: Vec::new() };
    finder.visit_expression(expr);
    let (out, _, diags) = apply_schema_call_edits(
        expr.span().start as usize,
        expr.span().source_text(source),
        finder.edits,
        source,
        file_path,
        oracle,
        line_index,
    );
    (out, diags)
}

struct DeclCx<'s> {
    helpers: &'s [SymbolId],
    file_path: &'s std::path::Path,
    oracle: &'s premier_analyzer::ProjectTypeOracle,
    strict_unknown: bool,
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
    let helper =
        matches!(&call.callee, Expression::StaticMemberExpression(m) if m.property.name == "fn");
    let handler = call.arguments.iter().find_map(|arg| match arg {
        Argument::ArrowFunctionExpression(arrow) => Some((
            &arrow.params,
            match &arrow.body {
                ArrowFunctionBody::FunctionBody(body) => Ok(body.as_ref()),
                other => Err(other.to_expression()),
            },
            (
                arrow.return_type.as_deref(),
                arrow.type_parameters.is_some(),
            ),
        )),
        Argument::FunctionExpression(func) if !func.generator => func.body.as_deref().map(|body| {
            (
                &func.params,
                Ok(body),
                (func.return_type.as_deref(), func.type_parameters.is_some()),
            )
        }),
        _ => None,
    });
    let Some((params, body, (return_type, generic))) = handler else {
        return refuse(
            call.span,
            "the handler must be an inline arrow function or (non-generator) function expression",
        );
    };
    if params.rest.is_some() || (!helper && params.items.len() > 2) {
        return refuse(params.span, "the handler takes exactly `(ctx, input)`");
    }
    let Ok(mut op_ctx) = durable_ctx(call, Some(cx.scoping)) else {
        return Err(Vec::new()); // destructured context parameter: Tier 1 already reported E107
    };

    let mut config_schema_diags = Vec::new();
    op_ctx.helpers = cx.helpers;
    let config = if helper {
        match call.arguments.as_slice() {
            [
                Argument::StringLiteral(name),
                Argument::ArrowFunctionExpression(_) | Argument::FunctionExpression(_),
            ] if name.value.as_str().is_some_and(|s| !s.is_empty()) => {
                Ok((name.value.as_str().unwrap().to_owned(), vec![]))
            }
            _ => {
                return refuse(
                    call.span,
                    "use premier.durable.fn with a literal name and an inline handler",
                );
            }
        }
    } else {
        extract_config(cx, call, &mut config_schema_diags)
    };
    let (durable_name, config_fields) = match config {
        Ok(config) => config,
        Err(None) => {
            return refuse(
                call.arguments.first().map_or(call.span, GetSpan::span),
                "the config's `name` must be a string literal written in the call, because the workflow is started and stored under it",
            );
        }
        Err(Some((span, why))) => return refuse(span, &why),
    };
    let mut builder = CfgBuilder::new(cx, export_id.name.as_str().to_owned(), durable_name, op_ctx);
    builder.helper = helper;
    builder.diagnostics.extend(config_schema_diags);
    builder.non_storable = premier_analyzer::non_storable_bindings_with_oracle(
        Some(cx.file_path),
        Some(cx.oracle),
        cx.source,
        cx.line_index,
        cx.scoping,
        Some(params),
        body,
        op_ctx,
        cx.strict_unknown,
    );
    builder.check_names_and_operations(params, &body);
    let mut arguments = Vec::new();
    for param in params.items.iter().skip(1) {
        builder.lower_input_param(param);
        arguments.push(builder.param_input.clone().unwrap());
        if helper {
            continue;
        }
        if let BindingPattern::BindingIdentifier(id) = &param.pattern
            && let Some(symbol) = id.symbol_id.get()
        {
            let mut reads = InputReads {
                scoping: cx.scoping,
                symbol,
                fields: Some(FxHashSet::default()),
            };
            match body {
                Ok(body) => reads.visit_function_body(body),
                Err(expr) => reads.visit_expression(expr),
            }
            builder.input_fields = reads.fields;
        }
    }
    match body {
        Ok(body) => builder.lower_body(body),
        Err(expr) => builder.lower_return(expr.span(), Some(expr)),
    }
    let io_types = (!generic)
        .then(|| {
            let text = |ty: Option<&oxc_ast::ast::TSTypeAnnotation<'_>>| {
                ty.map(|t| t.type_annotation.span().source_text(cx.source).to_owned())
            };
            let input = text(
                params
                    .items
                    .get(1)
                    .and_then(|p| p.type_annotation.as_deref()),
            );
            let output = text(return_type).map(|t| format!("Awaited<{t}>"));
            (input.is_some() || output.is_some()).then(|| {
                (
                    input.unwrap_or_else(|| "unknown".into()),
                    output.unwrap_or_else(|| "unknown".into()),
                )
            })
        })
        .flatten()
        // The compiled object sits in a scope with the handler's own types, which could shadow
        // the module types these name.
        .filter(|(i, o)| {
            !builder.local_types.iter().any(|(name, ..)| {
                [i, o].iter().any(|t| {
                    t.match_indices(name.as_str()).any(|(at, _)| {
                        let b = t.as_bytes();
                        !(at > 0 && is_ident_byte(b[at - 1]))
                            && !b.get(at + name.len()).is_some_and(|&c| is_ident_byte(c))
                    })
                })
            })
        });
    let (mut cfg, diagnostics) = builder.finish();
    cfg.exported = cx.exported;
    if helper {
        cfg.param_input = None;
        cfg.argument_slots = Some(arguments);
    }
    cfg.config_fields = config_fields;
    cfg.io_types = io_types;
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
    scoping: &'h Scoping,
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
        if is_premier_durable_call(call, Some(self.scoping)) && !self.handled.contains(&call.span) {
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

/// Config keys `premier.durable` accepts besides `name` (see `durable` in `@premierdev/core`).
const DURABLE_CONFIG_KEYS: &[&str] = &["jurisdiction"];

fn unsupported_config_key(span: Span, key: Option<String>) -> (Span, String) {
    let key = key.map_or_else(|| "a computed key".to_owned(), |k| format!("`{k}`"));
    let keys: Vec<String> = DURABLE_CONFIG_KEYS
        .iter()
        .map(|k| format!("`{k}`"))
        .collect();
    (
        span,
        format!(
            "the config key {key} is not supported (`premier.durable` takes `name` and {})",
            keys.join(", ")
        ),
    )
}

/// Config keys after the name, as (key, source text) in source order.
type ConfigFields = Vec<(String, String)>;

/// The workflow's name: what the inline config object's `name` is, when that is a string written
/// in the source, plus the other config keys as (key, source text). The compiled module carries
/// the name as a constant, so `Err(None)` (the name is only known once the config is evaluated)
/// must be refused, never replaced by a guess. `Err(Some(..))` is a config key the compiled object
/// cannot carry: it is refused rather than dropped.
fn extract_config(
    cx: &DeclCx<'_>,
    call: &CallExpression<'_>,
    schema_diags: &mut Vec<PremierDiagnostic>,
) -> Result<(String, ConfigFields), Option<(Span, String)>> {
    let source = cx.source;
    let Some(Expression::ObjectExpression(obj)) = call
        .arguments
        .first()
        .and_then(|a| a.as_expression())
        .map(|e| e.get_inner_expression())
    else {
        return Err(None);
    };
    let mut name = None;
    let mut fields: Vec<(String, String)> = Vec::new();
    for prop in &obj.properties {
        match prop {
            ObjectPropertyKind::ObjectProperty(p) if p.key.is_specific_static_name("name") => {
                fields.retain(|(k, _)| k != "name");
                fields.push(("name".into(), String::new()));
                name = Some(match p.value.get_inner_expression() {
                    Expression::StringLiteral(s) => s.value.as_str().ok_or(None)?.to_owned(),
                    Expression::TemplateLiteral(t) if t.expressions.is_empty() => t
                        .quasis
                        .first()
                        .and_then(|q| q.value.cooked.as_ref())
                        .and_then(|c| c.as_str())
                        .ok_or(None)?
                        .to_owned(),
                    _ => return Err(None),
                });
            }
            ObjectPropertyKind::ObjectProperty(p) => {
                let key = p.key.static_name().map(|k| k.display().to_string());
                match key {
                    Some(key) if DURABLE_CONFIG_KEYS.contains(&key.as_str()) => {
                        let (value, diags) = lower_premier_schema_calls_in_expr(
                            &p.value,
                            source,
                            cx.file_path,
                            cx.oracle,
                            cx.line_index,
                        );
                        schema_diags.extend(diags);
                        fields.retain(|(k, _)| *k != key);
                        fields.push((key, value));
                    }
                    _ => return Err(Some(unsupported_config_key(p.span, key))),
                }
            }
            ObjectPropertyKind::MethodProperty(m) => {
                let key = m.key.static_name().map(|k| k.display().to_string());
                return Err(Some(unsupported_config_key(m.span, key)));
            }
            // Carried into `config` as written; after the name it may replace the name.
            ObjectPropertyKind::SpreadProperty(sp) => {
                name = None;
                fields.push((
                    "...".into(),
                    sp.argument.span().source_text(source).to_owned(),
                ));
            }
        }
    }
    let name = name.ok_or(None)?;
    for (key, value) in &mut fields {
        if key == "name" {
            *value = serde_json::to_string(&name).unwrap_or_default();
        }
    }
    if fields.len() == 1 {
        fields.clear(); // the name alone: `config` adds nothing
    }
    Ok((name, fields))
}

/// Names the emitted `step` function and the lifted compensations declare for themselves. A
/// handler that used one of them would read the state machine's value, not its own.
const RESERVED_NAMES: &[&str] = &[
    "$f",
    "$op",
    "$ret",
    "$resumeVal",
    "$hasResume",
    "$c",
    "$arg",
    "$cctx",
];

/// Collects every `SymbolId` declared inside a nested function (parameter, local, catch param,
/// or function-expression name) so private names inside callbacks do not trip E114.
#[derive(Default)]
struct NestedBindingFinder {
    fn_depth: u32,
    nested: FxHashSet<SymbolId>,
}

impl<'a> Visit<'a> for NestedBindingFinder {
    fn visit_binding_identifier(&mut self, id: &oxc_ast::ast::BindingIdentifier<'a>) {
        if self.fn_depth > 0
            && let Some(sym) = id.symbol_id.get()
        {
            self.nested.insert(sym);
        }
    }

    fn visit_function(&mut self, func: &oxc_ast::ast::Function<'a>, flags: ScopeFlags) {
        let is_decl = matches!(
            func.r#type,
            oxc_ast::ast::FunctionType::FunctionDeclaration
                | oxc_ast::ast::FunctionType::TSDeclareFunction
        );
        if is_decl && let Some(id) = &func.id {
            self.visit_binding_identifier(id);
        }
        self.fn_depth += 1;
        if !is_decl && let Some(id) = &func.id {
            self.visit_binding_identifier(id);
        }
        self.visit_formal_parameters(&func.params);
        if let Some(body) = &func.body {
            self.visit_function_body(body);
        }
        self.fn_depth -= 1;
        let _ = flags;
    }

    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        self.fn_depth += 1;
        walk::walk_arrow_function_expression(self, arrow);
        self.fn_depth -= 1;
    }
}

/// Finds identifiers in a handler that the compiled function would give another meaning:
/// `RESERVED_NAMES`, and `arguments` (the compiled function is called with other arguments).
struct ReservedNameFinder<'s> {
    scoping: &'s Scoping,
    /// Bindings declared inside nested functions (safe for every reserved name except `$f`, and
    /// `$c` inside lifted compensations which is checked separately).
    nested: FxHashSet<SymbolId>,
    /// Functions entered that have an `arguments` of their own.
    own_arguments: u32,
    found: Vec<(Span, String)>,
}

impl ReservedNameFinder<'_> {
    fn is_private_nested(&self, sym: Option<SymbolId>, name: &str) -> bool {
        name != "$f" && sym.is_some_and(|s| self.nested.contains(&s))
    }
}

impl<'a> Visit<'a> for ReservedNameFinder<'_> {
    fn visit_binding_identifier(&mut self, id: &oxc_ast::ast::BindingIdentifier<'a>) {
        if RESERVED_NAMES.contains(&id.name.as_str())
            && !self.is_private_nested(id.symbol_id.get(), id.name.as_str())
        {
            self.found.push((id.span, id.name.to_string()));
        }
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        let sym = id
            .reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id());
        if (RESERVED_NAMES.contains(&id.name.as_str())
            && !self.is_private_nested(sym, id.name.as_str()))
            || (id.name == "arguments" && self.own_arguments == 0)
        {
            self.found.push((id.span, id.name.to_string()));
        }
    }

    fn visit_function(&mut self, func: &oxc_ast::ast::Function<'a>, flags: ScopeFlags) {
        self.own_arguments += 1;
        walk::walk_function(self, func, flags);
        self.own_arguments -= 1;
    }
}

/// Like `durable_call_name`, but also looks through parens, TS wrappers (`as`, `satisfies`, `!`),
/// and static string/template computed members (`ctx["step"]`) so floating operations written that
/// way are caught by `OpPlacement` (PREMIER_E112).
fn durable_call_name_loose<'b>(call: &'b CallExpression<'_>, ctx: OpCtx<'_>) -> Option<&'b str> {
    match call.callee.get_inner_expression() {
        Expression::StaticMemberExpression(m) => {
            let name = m.property.name.as_str();
            (ctx.is_ctx_expr(m.object.get_inner_expression()) && DURABLE_CTX_OPS.contains(&name))
                .then_some(name)
        }
        Expression::ComputedMemberExpression(m) => {
            if !ctx.is_ctx_expr(m.object.get_inner_expression()) {
                return None;
            }
            let name = match m.expression.get_inner_expression() {
                Expression::StringLiteral(s) => s.value.as_str()?,
                Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
                    t.quasis.first()?.value.cooked.as_ref()?.as_str()?
                }
                _ => return None,
            };
            DURABLE_CTX_OPS.contains(&name).then_some(name)
        }
        Expression::Identifier(_) => durable_call_name(call, ctx),
        _ => None,
    }
}

fn durable_op_name_loose<'b>(expr: &'b Expression<'_>, ctx: OpCtx<'_>) -> Option<&'b str> {
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return None;
    };
    durable_call_name_loose(call, ctx)
}

/// Why a durable operation call is refused where it stands.
#[derive(Clone, Copy)]
enum Misplaced {
    /// A whole statement: nothing awaits it, so it would never run.
    Discarded,
    /// An `async` function as a fan-out branch or `map` callback.
    AsyncBranch,
    /// Kept in a variable, passed along, or created in a callback.
    Held,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BranchPos {
    /// Not in a branch-producing position.
    None,
    /// Expects a single `DurableOp` (element of `all`/`race`, return of `map` callback).
    Single,
    /// Expects a list of `DurableOp`s (direct arg of `all`/`race`, or spread in one).
    List,
}

/// Finds durable operations that are not awaited where they are created. One that nothing awaits
/// never runs; one kept in a variable is an object in the frame that no checkpoint can store.
struct OpPlacement<'c> {
    ctx: OpCtx<'c>,
    /// Functions entered since the handler.
    fn_depth: u32,
    /// Whether the current expression position is consumed as a branch or branch list.
    branch: BranchPos,
    /// Expected return branch position of each enclosing nested function.
    fn_return_branch: Vec<BranchPos>,
    /// Start of each operation call its parent consumes (`await`, a handler-level `return`).
    consumed: FxHashSet<u32>,
    /// Start of each operation call that is a whole statement.
    discarded: FxHashSet<u32>,
    /// Inside a function already reported: one diagnostic for it, not one more per operation.
    quiet: bool,
    found: Vec<(Span, Misplaced)>,
}

impl OpPlacement<'_> {
    /// Enter a function: one that is `async` cannot be a branch, and nothing in it is one.
    fn enter_fn(&mut self, is_async: bool, span: Span) -> (BranchPos, bool) {
        let saved = (self.branch, self.quiet);
        if self.branch != BranchPos::None && is_async {
            if !self.quiet {
                self.found.push((span, Misplaced::AsyncBranch));
            }
            (self.branch, self.quiet) = (BranchPos::None, true);
        }
        self.fn_depth += 1;
        saved
    }

    fn leave_fn(&mut self, saved: (BranchPos, bool)) {
        self.fn_depth -= 1;
        (self.branch, self.quiet) = saved;
    }

    fn with_branch<F: FnOnce(&mut Self)>(&mut self, pos: BranchPos, f: F) {
        let saved = self.branch;
        self.branch = pos;
        f(self);
        self.branch = saved;
    }
}

impl<'a> Visit<'a> for OpPlacement<'_> {
    fn visit_expression_statement(&mut self, stmt: &oxc_ast::ast::ExpressionStatement<'a>) {
        let mut expr = stmt.expression.get_inner_expression();
        while let Expression::UnaryExpression(u) = expr
            && matches!(u.operator, oxc_ast::ast::UnaryOperator::Void)
        {
            expr = u.argument.get_inner_expression();
        }
        if durable_op_name_loose(expr, self.ctx).is_some() {
            self.discarded.insert(expr.span().start);
        }
        self.with_branch(BranchPos::None, |s| {
            walk::walk_expression_statement(s, stmt)
        });
    }

    fn visit_await_expression(&mut self, aw: &oxc_ast::ast::AwaitExpression<'a>) {
        if self.fn_depth == 0 && durable_op_name_loose(&aw.argument, self.ctx).is_some() {
            self.consumed
                .insert(aw.argument.get_inner_expression().span().start);
        }
        self.with_branch(BranchPos::None, |s| walk::walk_await_expression(s, aw));
    }

    fn visit_return_statement(&mut self, ret: &oxc_ast::ast::ReturnStatement<'a>) {
        if let Some(arg) = &ret.argument {
            if self.fn_depth == 0 {
                if durable_op_name_loose(arg, self.ctx).is_some() {
                    self.consumed
                        .insert(arg.get_inner_expression().span().start);
                }
                self.with_branch(BranchPos::None, |s| s.visit_expression(arg));
            } else {
                let ret_pos = self
                    .fn_return_branch
                    .last()
                    .copied()
                    .unwrap_or(BranchPos::None);
                self.with_branch(ret_pos, |s| s.visit_expression(arg));
            }
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(name) = durable_call_name_loose(call, self.ctx) {
            let start = call.span.start;
            let discarded = self.discarded.contains(&start);
            let consumed =
                self.consumed.contains(&start) || (self.branch == BranchPos::Single && !discarded);
            if !consumed && !self.quiet {
                let why = if discarded {
                    Misplaced::Discarded
                } else {
                    Misplaced::Held
                };
                self.found.push((call.span, why));
            }
            for (idx, arg) in call.arguments.iter().enumerate() {
                let pos = if consumed
                    && matches!(name, "all" | "allSettled" | "race" | "any")
                    && idx == 0
                {
                    BranchPos::List
                } else if consumed && matches!(name, "map" | "retry") && idx == 1 {
                    BranchPos::Single
                } else {
                    BranchPos::None
                };
                self.with_branch(pos, |s| s.visit_argument(arg));
            }
            return;
        }
        let cur = self.branch;
        // Preserve branch position on the callee (handles IIFEs `(() => op)()` and method chains `ids.map(cb).filter(...)`).
        self.with_branch(cur, |s| s.visit_expression(&call.callee));
        let method_name = match call.callee.get_inner_expression() {
            Expression::StaticMemberExpression(m) => Some(m.property.name.as_str()),
            _ => None,
        };
        for arg in &call.arguments {
            let is_fn_arg = arg.as_expression().is_some_and(|e| {
                matches!(
                    e.get_inner_expression(),
                    Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
                )
            });
            let pos = if cur == BranchPos::List && is_fn_arg {
                match method_name {
                    Some(
                        "filter" | "forEach" | "some" | "every" | "find" | "findIndex" | "sort"
                        | "reduce" | "reduceRight",
                    ) => BranchPos::None,
                    Some("flatMap") => BranchPos::List,
                    _ => BranchPos::Single,
                }
            } else {
                BranchPos::None
            };
            self.with_branch(pos, |s| s.visit_argument(arg));
        }
    }

    fn visit_array_expression(&mut self, arr: &oxc_ast::ast::ArrayExpression<'a>) {
        let cur = self.branch;
        for elem in &arr.elements {
            let pos = if cur == BranchPos::List {
                match elem {
                    ArrayExpressionElement::SpreadElement(_) => BranchPos::List,
                    _ => BranchPos::Single,
                }
            } else {
                BranchPos::None
            };
            self.with_branch(pos, |s| s.visit_array_expression_element(elem));
        }
    }

    fn visit_conditional_expression(&mut self, cond: &oxc_ast::ast::ConditionalExpression<'a>) {
        let cur = self.branch;
        self.with_branch(BranchPos::None, |s| s.visit_expression(&cond.test));
        self.with_branch(cur, |s| s.visit_expression(&cond.consequent));
        self.with_branch(cur, |s| s.visit_expression(&cond.alternate));
    }

    fn visit_static_member_expression(
        &mut self,
        member: &oxc_ast::ast::StaticMemberExpression<'a>,
    ) {
        let pos = if self.branch == BranchPos::List {
            BranchPos::List
        } else {
            BranchPos::None
        };
        self.with_branch(pos, |s| s.visit_expression(&member.object));
    }

    fn visit_computed_member_expression(
        &mut self,
        member: &oxc_ast::ast::ComputedMemberExpression<'a>,
    ) {
        let pos = if self.branch == BranchPos::List {
            BranchPos::List
        } else {
            BranchPos::None
        };
        self.with_branch(pos, |s| s.visit_expression(&member.object));
        self.with_branch(BranchPos::None, |s| s.visit_expression(&member.expression));
    }

    fn visit_object_expression(&mut self, obj: &oxc_ast::ast::ObjectExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_object_expression(s, obj));
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_variable_declarator(s, decl));
    }

    fn visit_assignment_expression(&mut self, expr: &AssignmentExpression<'a>) {
        self.with_branch(BranchPos::None, |s| {
            walk::walk_assignment_expression(s, expr)
        });
    }

    fn visit_binary_expression(&mut self, expr: &oxc_ast::ast::BinaryExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_binary_expression(s, expr));
    }

    fn visit_logical_expression(&mut self, expr: &oxc_ast::ast::LogicalExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_logical_expression(s, expr));
    }

    fn visit_unary_expression(&mut self, expr: &oxc_ast::ast::UnaryExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_unary_expression(s, expr));
    }

    fn visit_new_expression(&mut self, expr: &oxc_ast::ast::NewExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_new_expression(s, expr));
    }

    fn visit_sequence_expression(&mut self, expr: &oxc_ast::ast::SequenceExpression<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_sequence_expression(s, expr));
    }

    fn visit_template_literal(&mut self, expr: &oxc_ast::ast::TemplateLiteral<'a>) {
        self.with_branch(BranchPos::None, |s| walk::walk_template_literal(s, expr));
    }

    fn visit_function(&mut self, func: &oxc_ast::ast::Function<'a>, flags: ScopeFlags) {
        let expected = self.branch;
        let saved = self.enter_fn(func.r#async, func.span);
        self.with_branch(BranchPos::None, |s| s.visit_formal_parameters(&func.params));
        let ret_pos = if func.r#async {
            BranchPos::None
        } else {
            expected
        };
        self.fn_return_branch.push(ret_pos);
        if let Some(body) = &func.body {
            self.with_branch(BranchPos::None, |s| s.visit_function_body(body));
        }
        self.fn_return_branch.pop();
        self.leave_fn(saved);
        let _ = flags;
    }

    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        let expected = self.branch;
        let saved = self.enter_fn(arrow.r#async, arrow.span);
        self.with_branch(BranchPos::None, |s| {
            s.visit_formal_parameters(&arrow.params)
        });
        let ret_pos = if arrow.r#async {
            BranchPos::None
        } else {
            expected
        };
        match &arrow.body {
            ArrowFunctionBody::FunctionBody(body) => {
                self.fn_return_branch.push(ret_pos);
                self.with_branch(BranchPos::None, |s| s.visit_function_body(body));
                self.fn_return_branch.pop();
            }
            other => {
                self.with_branch(ret_pos, |s| s.visit_expression(other.to_expression()));
            }
        }
        self.leave_fn(saved);
    }
}

/// JS for an expression plus the slots it reads.
type Lowered = (String, Vec<String>);

/// A sub-expression that was lowered separately: its source span and what replaces it.
type Replaced = (Span, String, Vec<String>);

/// `expr`'s source text with `replaced` and the identifier `hits` applied and TypeScript
/// assertions dropped, plus the slots the applied edits read.
fn splice(
    source: &str,
    expr: &Expression<'_>,
    replaced: Vec<Replaced>,
    hits: Vec<(Span, String, String)>,
) -> Lowered {
    let base_span = expr.span();
    let mut ts_strips: Vec<(Span, &'static str)> = Vec::new();
    TsAssertionStripper {
        source,
        strips: &mut ts_strips,
    }
    .visit_expression(expr);

    splice_span(source, base_span, replaced, hits, ts_strips)
}

fn splice_span(
    source: &str,
    base_span: Span,
    replaced: Vec<Replaced>,
    hits: Vec<(Span, String, String)>,
    ts_strips: Vec<(Span, &'static str)>,
) -> Lowered {
    // `replaced` goes first so the stable sort applies a spliced sub-expression before the
    // identifier hits inside it, which are then skipped as overlapping.
    let mut edits = replaced;
    edits.extend(
        hits.into_iter()
            .map(|(sp, text, slot)| (sp, text, vec![slot])),
    );
    edits.extend(
        ts_strips
            .into_iter()
            .map(|(sp, text)| (sp, text.to_owned(), Vec::new())),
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

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

struct TsAssertionStripper<'a> {
    source: &'a str,
    strips: &'a mut Vec<(Span, &'static str)>,
}

impl TsAssertionStripper<'_> {
    fn strip_gap(&self, span: Span) -> &'static str {
        let bytes = self.source.as_bytes();
        let prev_ident = (span.start as usize)
            .checked_sub(1)
            .and_then(|i| bytes.get(i))
            .is_some_and(|&b| is_ident_byte(b));
        let prev = (span.start as usize)
            .checked_sub(1)
            .and_then(|i| bytes.get(i));
        let next = bytes.get(span.end as usize);
        let next_ident = next.is_some_and(|&b| is_ident_byte(b));
        // `1!.x` must not become `1.x`, nor `a-<T>-b` the decrement `a--b` (or `/` a comment).
        let prev_digit = prev.is_some_and(u8::is_ascii_digit);
        let joins =
            matches!((prev, next), (Some(p), Some(n)) if p == n && matches!(p, b'+' | b'-' | b'/'));
        if (prev_ident && next_ident) || (prev_digit && next == Some(&b'.')) || joins {
            " "
        } else {
            ""
        }
    }
}

impl<'a> Visit<'a> for TsAssertionStripper<'a> {
    // Callbacks keep their TypeScript: their parameters stay typed, so an assertion there is load
    // bearing for the type checker, and nothing in their text is re-parented.
    fn visit_function(&mut self, _: &oxc_ast::ast::Function<'a>, _: ScopeFlags) {}

    fn visit_arrow_function_expression(&mut self, _: &oxc_ast::ast::ArrowFunctionExpression<'a>) {}

    fn visit_class(&mut self, _: &oxc_ast::ast::Class<'a>) {}

    fn visit_ts_as_expression(&mut self, expr: &oxc_ast::ast::TSAsExpression<'a>) {
        let sp = Span::new(expr.expression.span().end, expr.span.end);
        self.strips.push((sp, self.strip_gap(sp)));
        self.visit_expression(&expr.expression);
    }

    fn visit_ts_non_null_expression(&mut self, expr: &oxc_ast::ast::TSNonNullExpression<'a>) {
        let sp = Span::new(expr.expression.span().end, expr.span.end);
        self.strips.push((sp, self.strip_gap(sp)));
        self.visit_expression(&expr.expression);
    }

    fn visit_ts_satisfies_expression(&mut self, expr: &oxc_ast::ast::TSSatisfiesExpression<'a>) {
        let sp = Span::new(expr.expression.span().end, expr.span.end);
        self.strips.push((sp, self.strip_gap(sp)));
        self.visit_expression(&expr.expression);
    }

    fn visit_ts_type_assertion(&mut self, expr: &oxc_ast::ast::TSTypeAssertion<'a>) {
        let sp = Span::new(expr.span.start, expr.expression.span().start);
        self.strips.push((sp, self.strip_gap(sp)));
        self.visit_expression(&expr.expression);
    }
}

/// A name a lifted compensation reads from `$c`: (name, its value at the call site, the handler
/// binding when it is one).
type Capture = (String, String, Option<SymbolId>);

struct FreeSlotCollector<'a> {
    /// Bindings declared in a synchronous region stay lexical inside its native JS.
    native_scope: Option<Span>,
    scoping: &'a Scoping,
    sym_to_slot: &'a FxHashMap<SymbolId, String>,
    /// Set while collecting inside a compensation handler that is being lifted out of the frame
    /// (its span, and the durable handler's context name). Names are then read from the stored
    /// captures `$c`, and a binding of an enclosing callback (a `ctx.map` item) is one as well.
    lift: Option<(Span, &'a str)>,
    /// (span, replacement text, slot read)
    hits: Vec<(Span, String, String)>,
    captures: Vec<Capture>,
    /// Maps each captured symbol to its unique property name on `$c`.
    capture_keys: FxHashMap<SymbolId, String>,
    /// What makes the handler impossible to lift.
    problems: Vec<(Span, String)>,
    /// Set when rewriting handler code: the context name and the loop bindings, so that the
    /// functions the expression makes are told apart from the code that runs now.
    closures: Option<(OpCtx<'a>, &'a LoopBindings)>,
    /// Sub-expressions lowered on their own: their text is replaced, so nothing in them counts.
    skip: Vec<Span>,
    /// Inside a call on the context: its callbacks run while the frame is parked at that call.
    in_op: u32,
    /// The outermost function being walked.
    closure: Option<Span>,
    /// The loop bindings that function gets by value so far: (name as written, slot).
    by_value: Vec<(String, String)>,
    /// Slots a function reads from the frame whenever it is called.
    captured: Vec<String>,
    /// The by-value wrappers, as zero-width edits before and after each function.
    wraps: Vec<Replaced>,
    /// Functions that capture a loop binding which cannot be passed by value: (function, name, forward_ref).
    bad: Vec<(Span, String, bool)>,
    /// Bindings whose slot holds a cell `{ v }` (see `LoopBindings::cells`).
    cells: &'a FxHashSet<SymbolId>,
    /// `$c` bindings declared inside a lifted compensation handler (conflicts with lifted `$c`).
    reserved_c: Vec<Span>,
}

impl<'a> FreeSlotCollector<'a> {
    fn new(
        scoping: &'a Scoping,
        sym_to_slot: &'a FxHashMap<SymbolId, String>,
        cells: &'a FxHashSet<SymbolId>,
    ) -> Self {
        Self {
            native_scope: None,
            scoping,
            sym_to_slot,
            cells,
            lift: None,
            hits: Vec::new(),
            captures: Vec::new(),
            capture_keys: FxHashMap::default(),
            problems: Vec::new(),
            closures: None,
            skip: Vec::new(),
            in_op: 0,
            closure: None,
            by_value: Vec::new(),
            captured: Vec::new(),
            wraps: Vec::new(),
            bad: Vec::new(),
            reserved_c: Vec::new(),
        }
    }

    /// A handler binding read inside a function the handler makes. `false` when the function
    /// gets the binding by value, so the name stays as written.
    ///
    /// A binding declared in a loop is a new variable on every pass, and a function keeps the
    /// one of the pass that made it; the frame has one slot for all of them. Passing the value
    /// in when the function is made is the same thing as long as nothing assigns to the binding
    /// afterwards (a `for` head's own update runs on the next pass's copy, so it may). A binding
    /// that is assigned to lives in a cell instead, and the function is passed the cell.
    fn capture(&mut self, sym: SymbolId, name: &str, slot: &str) -> bool {
        let (Some((_, loops)), Some(closure)) = (self.closures, self.closure) else {
            return true;
        };
        let Some(&(decl_span, head)) = loops.declared.get(&sym) else {
            self.captured.push(slot.to_owned());
            return true;
        };
        let within =
            |outer: Span, inner: Span| outer.start <= inner.start && inner.end <= outer.end;
        let self_init = loops.self_refs.contains(&sym) && within(decl_span, closure);
        let early = closure.start < decl_span.end && !self_init;
        let writes = loops.writes.get(&sym).map_or(&[][..], Vec::as_slice);
        let fixed = !early
            && (self.cells.contains(&sym)
                || match head {
                    Some(head) if within(head, closure) => writes.is_empty(),
                    Some(head) => writes.iter().all(|w| within(head, *w)),
                    None => writes.is_empty(),
                });
        if !fixed {
            if !self
                .bad
                .iter()
                .any(|(at, n, _)| *at == closure && n == name)
            {
                self.bad.push((closure, name.to_owned(), early));
            }
            return true;
        }
        if !self.by_value.iter().any(|(_, s)| s == slot) {
            self.by_value.push((name.to_owned(), slot.to_owned()));
        }
        false
    }

    /// By symbol, never by name: a callback's own parameter, local or catch parameter that
    /// shares a handler variable's name is a different binding and stays as written.
    /// Gives what to write in place of the name, and the slot that reads.
    fn resolve_slot(
        &mut self,
        id: &oxc_ast::ast::IdentifierReference<'_>,
    ) -> Option<(String, String)> {
        let reference = self.scoping.get_reference(id.reference_id.get()?);
        // A type name (`(r: Row) => ..`) is no value to capture; local types stay in scope.
        if reference.flags().is_type_only() {
            return None;
        }
        let sym = reference.symbol_id()?;
        if let Some(scope) = self.native_scope {
            let decl = self.scoping.symbol_span(sym);
            if scope.start <= decl.start && decl.end <= scope.end {
                return None;
            }
        }
        let slot = self.sym_to_slot.get(&sym).cloned();
        let cell = if self.cells.contains(&sym) { ".v" } else { "" };
        let Some((lifted, ctx)) = self.lift else {
            let slot = slot?;
            let text = if self.capture(sym, id.name.as_str(), &slot) {
                format!("$f.s.{slot}{cell}")
            } else if cell.is_empty() {
                return None; // the wrapper's parameter has this name and this value
            } else {
                format!("{}{cell}", id.name) // the wrapper's parameter is the cell
            };
            return Some((text, slot));
        };
        let is_slot = slot.is_some();
        let base_name = match slot {
            Some(slot) => slot,
            None => {
                let decl = self.scoping.symbol_span(sym);
                if self.scoping.symbol_scope_id(sym) == self.scoping.root_scope_id()
                    || (decl.start >= lifted.start && decl.end <= lifted.end)
                {
                    return None; // module scope, or the lifted function's own parameters and locals
                }
                id.name.as_str().to_owned()
            }
        };
        if !is_slot && base_name == ctx {
            self.problems.push((
                id.span,
                format!("A compensation runs when the workflow is rolling back, so it cannot use `{ctx}`"),
            ));
        } else if reference.is_write() {
            self.problems.push((
                id.span,
                format!(
                    "A compensation gets a stored copy of `{}`, so assigning to it would be lost",
                    id.name
                ),
            ));
        }
        if let Some(existing) = self.capture_keys.get(&sym) {
            return Some((format!("$c.{existing}"), existing.clone()));
        }
        let mut cap_key = base_name.clone();
        let mut n = 0u32;
        while self.captures.iter().any(|(k, ..)| *k == cap_key) {
            n += 1;
            cap_key = format!("{base_name}${n}");
        }
        let at_site = if is_slot {
            format!("$f.s.{base_name}{cell}")
        } else {
            id.name.as_str().to_owned()
        };
        self.capture_keys.insert(sym, cap_key.clone());
        self.captures
            .push((cap_key.clone(), at_site, is_slot.then_some(sym)));
        Some((format!("$c.{cap_key}"), cap_key))
    }
}

impl<'a> Visit<'a> for FreeSlotCollector<'a> {
    fn visit_expression(&mut self, expr: &Expression<'a>) {
        let span = expr.span();
        if self
            .skip
            .iter()
            .any(|s| s.start <= span.start && span.end <= s.end)
        {
            return;
        }
        let makes_function = match expr {
            Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::ClassExpression(_) => true,
            Expression::ObjectExpression(obj) => obj
                .properties
                .iter()
                .any(|p| matches!(p, ObjectPropertyKind::MethodProperty(_))),
            _ => false,
        };
        if !makes_function || self.closures.is_none() || self.closure.is_some() || self.in_op > 0 {
            walk::walk_expression(self, expr);
            return;
        }
        self.closure = Some(span);
        walk::walk_expression(self, expr);
        self.closure = None;
        let by_value = std::mem::take(&mut self.by_value);
        if by_value.is_empty() {
            return;
        }
        let names: Vec<String> = by_value.iter().map(|(n, _)| format!("{n}: any")).collect();
        let slots: Vec<String> = by_value.into_iter().map(|(_, slot)| slot).collect();
        let values: Vec<String> = slots.iter().map(|s| format!("$f.s.{s}")).collect();
        self.wraps.push((
            Span::new(span.start, span.start),
            format!("(({}) => (", names.join(", ")),
            Vec::new(),
        ));
        self.wraps.push((
            Span::new(span.end, span.end),
            format!("))({})", values.join(", ")),
            slots,
        ));
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let on_ctx = self.closures.is_some_and(|(ctx, _)| {
            durable_call_name(call, ctx).is_some()
                || matches!(&call.callee, Expression::StaticMemberExpression(m)
                    if ctx.is_ctx_expr(&m.object))
        });
        self.in_op += u32::from(on_ctx);
        walk::walk_call_expression(self, call);
        self.in_op -= u32::from(on_ctx);
    }

    fn visit_object_property(&mut self, prop: &oxc_ast::ast::ObjectProperty<'a>) {
        if prop.shorthand
            && let Expression::Identifier(id) = &prop.value
        {
            // Already replaced as a spilled operand (`lower_expr_to_js` gives it its name).
            if self.skip.contains(&id.span) {
                return;
            }
            let Some((text, slot)) = self.resolve_slot(id) else {
                return;
            };
            self.hits
                .push((id.span, format!("{}: {text}", id.name), slot));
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
        if let Some((text, slot)) = self.resolve_slot(id) {
            self.hits.push((id.span, text, slot));
        }
    }

    fn visit_assignment_target_property_identifier(
        &mut self,
        prop: &oxc_ast::ast::AssignmentTargetPropertyIdentifier<'a>,
    ) {
        // `({ a } = v)`: a shorthand target must stay a property name, so spell out `a: <slot>`.
        if let Some((text, slot)) = self.resolve_slot(&prop.binding) {
            let name = prop.binding.name.as_str();
            self.hits
                .push((prop.binding.span, format!("{name}: {text}"), slot));
        }
        if let Some(init) = &prop.init {
            self.visit_expression(init);
        }
    }
    fn visit_binding_identifier(&mut self, id: &oxc_ast::ast::BindingIdentifier<'a>) {
        if self.lift.is_some() && id.name == "$c" {
            self.reserved_c.push(id.span);
        }
    }
}

/// A compensation handler at its call site: the value of `compensate:` in a `ctx.step` options
/// object, or the handler argument of `ctx.onRollback`.
struct CompSite {
    /// What the descriptor replaces: the handler expression, or a whole shorthand property.
    span: Span,
    shorthand: bool,
    /// Where the handler expression starts: one source function is one table entry.
    key: u32,
    kind: &'static str,
    label: String,
    /// Step operation (whose resolved result is stored) or explicit onRollback argument.
    argument: Option<Span>,
    /// The handler with every captured name read from `$c`.
    lifted_js: String,
    captures: Vec<Capture>,
    problems: Vec<(Span, String)>,
    reserved_c: Vec<Span>,
}

struct CompSiteFinder<'s> {
    source: &'s str,
    scoping: &'s Scoping,
    sym_to_slot: &'s FxHashMap<SymbolId, String>,
    cells: &'s FxHashSet<SymbolId>,
    ctx: OpCtx<'s>,
    sites: Vec<CompSite>,
}

impl CompSiteFinder<'_> {
    fn lift(
        &mut self,
        handler: &Expression<'_>,
        span: Span,
        shorthand: bool,
        kind: &'static str,
        label: &str,
        argument: Option<Span>,
    ) {
        match handler.get_inner_expression() {
            // The name of a handler registered with the runtime, or no compensation at all.
            Expression::StringLiteral(_) | Expression::NullLiteral(_) => return,
            Expression::Identifier(id) if id.name == "undefined" => return,
            _ => {}
        }
        let mut collector = FreeSlotCollector {
            lift: Some((handler.span(), self.ctx.name)),
            ..FreeSlotCollector::new(self.scoping, self.sym_to_slot, self.cells)
        };
        // Anything else is evaluated when the rollback runs, where it may no longer be a function.
        if !matches!(
            handler.get_inner_expression(),
            Expression::ArrowFunctionExpression(_)
                | Expression::FunctionExpression(_)
                | Expression::Identifier(_)
                | Expression::StaticMemberExpression(_)
        ) {
            collector.problems.push((
                handler.span(),
                "A compensation must be a function, a reference to one, or the name of a registered handler".into(),
            ));
        }
        collector.visit_expression(handler);
        let (lifted_js, _) = splice(self.source, handler, Vec::new(), collector.hits);
        self.sites.push(CompSite {
            span,
            shorthand,
            key: handler.span().start,
            kind,
            label: label.to_owned(),
            argument,
            lifted_js,
            captures: collector.captures,
            problems: collector.problems,
            reserved_c: collector.reserved_c,
        });
    }
}

impl<'a> Visit<'a> for CompSiteFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::StaticMemberExpression(m) = &call.callee
            && self.ctx.is_ctx_expr(&m.object)
        {
            let label = call
                .arguments
                .first()
                .and_then(label_text)
                .unwrap_or_else(|| "?".to_owned());
            match (m.property.name.as_str(), call.arguments.get(1)) {
                ("step", Some(Argument::ObjectExpression(opts))) => {
                    for prop in &opts.properties {
                        let is_comp = |key: &PropertyKey| match key {
                            PropertyKey::StaticIdentifier(k) => k.name == "compensate",
                            PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => {
                                s.value == "compensate"
                            }
                            _ => false,
                        };
                        match prop {
                            ObjectPropertyKind::ObjectProperty(p) if is_comp(&p.key) => {
                                let span = if p.shorthand { p.span } else { p.value.span() };
                                self.lift(
                                    &p.value,
                                    span,
                                    p.shorthand,
                                    "compensate",
                                    &label,
                                    Some(call.span),
                                );
                            }
                            ObjectPropertyKind::MethodProperty(p) if is_comp(&p.key) => {
                                self.sites.push(CompSite {
                                    span: p.span,
                                    shorthand: false,
                                    key: p.span.start,
                                    kind: "compensate",
                                    label: label.clone(),
                                    argument: Some(call.span),
                                    lifted_js: "undefined".into(),
                                    captures: Vec::new(),
                                    problems: vec![(
                                        p.span,
                                        "A compensation written as a method or accessor cannot be compiled".into(),
                                    )],
                                    reserved_c: Vec::new(),
                                });
                            }
                            _ => {}
                        }
                    }
                }
                ("onRollback", Some(arg)) => {
                    if let Some(handler) = arg.as_expression() {
                        self.lift(
                            handler,
                            handler.span(),
                            false,
                            "onRollback",
                            &label,
                            call.arguments
                                .get(2)
                                .and_then(|a| a.as_expression())
                                .map(GetSpan::span),
                        );
                    }
                }
                _ => {}
            }
        }
        walk::walk_call_expression(self, call);
    }
}

/// Returns the method name if `callee` accesses a method on the handler's `ctx` parameter
/// (`ctx.foo`, `ctx["foo"]`, `ctx[`foo`]`, or optional/parenthesized/TS-cast forms).
fn ctx_method_name<'a>(callee: &'a Expression<'a>, ctx: OpCtx<'_>) -> Option<&'a str> {
    match callee.get_inner_expression() {
        Expression::StaticMemberExpression(m) => ctx
            .is_ctx_expr(m.object.get_inner_expression())
            .then_some(m.property.name.as_str()),
        Expression::ComputedMemberExpression(m) => {
            if !ctx.is_ctx_expr(m.object.get_inner_expression()) {
                return None;
            }
            match m.expression.get_inner_expression() {
                Expression::StringLiteral(s) => s.value.as_str(),
                Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
                    t.quasis.first()?.value.cooked.as_ref()?.as_str()
                }
                _ => None,
            }
        }
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::StaticMemberExpression(m) => ctx
                .is_ctx_expr(m.object.get_inner_expression())
                .then_some(m.property.name.as_str()),
            ChainElement::ComputedMemberExpression(m) => {
                if !ctx.is_ctx_expr(m.object.get_inner_expression()) {
                    return None;
                }
                match m.expression.get_inner_expression() {
                    Expression::StringLiteral(s) => s.value.as_str(),
                    Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
                        t.quasis.first()?.value.cooked.as_ref()?.as_str()
                    }
                    _ => None,
                }
            }
            _ => None,
        },
        _ => None,
    }
}

/// Whether `expr` is explicitly missing/nullish (`undefined`, `null`, or `void ...`).
fn is_missing_handler(expr: &Expression<'_>) -> bool {
    match expr.get_inner_expression() {
        Expression::NullLiteral(_) => true,
        Expression::Identifier(id) if id.name == "undefined" => true,
        Expression::UnaryExpression(u) if u.operator == UnaryOperator::Void => true,
        _ => false,
    }
}

/// Detects non-checkpoint context calls that `createWorker` must reject at registration:
/// - `<ctx>.search(...)`
/// - `<ctx>.onRollback(...)` without a handler function (missing 2nd arg or explicit
///   `undefined` / `null` / `void ...` 2nd arg).
struct NonCheckpointOpFinder<'s> {
    source: &'s str,
    ctx: OpCtx<'s>,
    uses_search: bool,
    bare_on_rollback: Vec<String>,
}

impl<'a> Visit<'a> for NonCheckpointOpFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(method) = ctx_method_name(&call.callee, self.ctx) {
            match method {
                "search" => {
                    self.uses_search = true;
                }
                "onRollback" => {
                    let is_bare = match call.arguments.as_slice() {
                        [] => true,
                        [arg0] => !matches!(arg0, Argument::SpreadElement(_)),
                        [_, arg1, ..] => arg1.as_expression().is_some_and(is_missing_handler),
                    };
                    if is_bare {
                        let label = call
                            .arguments
                            .first()
                            .map(|arg| arg.span().source_text(self.source).trim().to_owned())
                            .unwrap_or_default();
                        self.bare_on_rollback.push(label);
                    }
                }
                _ => {}
            }
        }
        walk::walk_call_expression(self, call);
    }
}

/// The label an operation's argument writes: a string, or a template's fixed text (`` `charge` ``
/// is a plain label; `` `charge-${i}` `` keeps `charge-`, so renaming it is a change of
/// checkpoint like renaming a string label).
fn label_text(arg: &Argument<'_>) -> Option<String> {
    match arg.as_expression()?.get_inner_expression() {
        Expression::StringLiteral(s) => s.value.as_str().map(str::to_owned),
        Expression::TemplateLiteral(t) => {
            let quasis: Option<Vec<&str>> = t
                .quasis
                .iter()
                .map(|q| q.value.cooked.as_ref().and_then(|c| c.as_str()))
                .collect();
            quasis.map(|q| q.join("${…}"))
        }
        _ => None,
    }
}

/// Durable operations anywhere inside a fan-out operation, in source order: (span, operation,
/// label as written).
/// Whether an expression writes a member named `name` (`None`: any member). A method call
/// `o.m(await ...)` looks `o.m` up before its arguments run, but a function cannot wait in a
/// checkpoint, so a call whose arguments may replace the method is refused instead.
struct MemberWriteFinder<'n> {
    name: Option<&'n str>,
    found: bool,
}

impl MemberWriteFinder<'_> {
    fn check(&mut self, member: Option<&oxc_ast::ast::MemberExpression<'_>>) {
        if let Some(m) = member {
            // `xs[0]` names property "0" as surely as `xs["0"]` does.
            let numeric = match m {
                oxc_ast::ast::MemberExpression::ComputedMemberExpression(c) => {
                    match c.expression.get_inner_expression() {
                        Expression::NumericLiteral(n) => Some(n.value.to_string()),
                        _ => None,
                    }
                }
                _ => None,
            };
            let got = m
                .static_property_name()
                .and_then(|n| n.as_str().map(str::to_owned))
                .or(numeric);
            self.found |= match (self.name, got) {
                (Some(want), Some(got)) => got == want,
                _ => true,
            };
        }
    }
}

impl<'a> Visit<'a> for MemberWriteFinder<'_> {
    // A callback (`ctx.step("s", () => { m[k] = 1 })`) or closure does not run while the
    // arguments are evaluated, so its writes cannot replace the method first.
    fn visit_function(&mut self, _: &oxc_ast::ast::Function<'a>, _: ScopeFlags) {}

    fn visit_arrow_function_expression(&mut self, _: &oxc_ast::ast::ArrowFunctionExpression<'a>) {}

    // An IIFE does run during the arguments.
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        match call.callee.get_inner_expression() {
            Expression::ArrowFunctionExpression(f) => self.visit_arrow_function_body(&f.body),
            Expression::FunctionExpression(f) => {
                if let Some(body) = &f.body {
                    self.visit_function_body(body);
                }
            }
            _ => {}
        }
        walk::walk_call_expression(self, call);
    }

    // Every write target, including the leaves of `[o.m] = ...` and `({ f: o.m } = ...)`.
    fn visit_simple_assignment_target(&mut self, target: &SimpleAssignmentTarget<'a>) {
        self.check(target.as_member_expression());
        walk::walk_simple_assignment_target(self, target);
    }

    fn visit_update_expression(&mut self, expr: &oxc_ast::ast::UpdateExpression<'a>) {
        let member = expr.argument.as_member_expression();
        // `counts[i]++` stores a number under a computed key: taken as an index, not as the
        // method's name. shortcut: `o[k]++` with `k === "m"` slips through; track keys if that matters.
        let computed_index = member.is_some_and(|m| m.static_property_name().is_none())
            && self
                .name
                .is_some_and(|n| !n.chars().all(|c| c.is_ascii_digit()));
        if !computed_index {
            self.check(member);
        }
        // Not through `visit_simple_assignment_target`, which would check the target again.
        if let Some(m) = member {
            walk::walk_member_expression(self, m);
        }
    }

    fn visit_unary_expression(&mut self, expr: &oxc_ast::ast::UnaryExpression<'a>) {
        if expr.operator == UnaryOperator::Delete {
            self.check(expr.argument.get_inner_expression().as_member_expression());
        }
        walk::walk_unary_expression(self, expr);
    }
}

struct BranchOpFinder<'c> {
    ctx: OpCtx<'c>,
    source: &'c str,
    found: Vec<(Span, String, String)>,
}

impl<'a> Visit<'a> for BranchOpFinder<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // `ctx.step(label, ..)` has its label first, `durableGenerate(ctx, label, ..)` second.
        // Loose: `ctx["continueAsNew"]` and `(ctx).sleep` are the same operations, and a local
        // `durableGenerate` is not one.
        let op = durable_call_name_loose(call, self.ctx)
            .map(|name| (name, usize::from(DURABLE_FREE_OPS.contains(&name))));
        if let Some((name, label_at)) = op {
            // A nested group has no label; its first argument is its branches.
            let label = match call.arguments.get(label_at) {
                Some(arg)
                    if !matches!(
                        name,
                        "all" | "allSettled" | "race" | "any" | "map" | "retry"
                    ) =>
                {
                    match arg {
                        Argument::StringLiteral(s) => {
                            serde_json::to_string(s.value.as_str().unwrap_or("")).unwrap()
                        }
                        Argument::TemplateLiteral(t) if t.expressions.is_empty() => t
                            .quasis
                            .first()
                            .and_then(|q| q.value.cooked)
                            .and_then(|s| s.as_str())
                            .map(|s| serde_json::to_string(s).unwrap())
                            .unwrap_or_else(|| arg.span().source_text(self.source).to_owned()),
                        _ => arg.span().source_text(self.source).to_owned(),
                    }
                }
                _ => String::new(),
            };
            self.found.push((call.span, name.to_owned(), label));
        }
        walk::walk_call_expression(self, call);
    }
}

/// A native iterator must never escape the invocation that created it. Keep operations,
/// closure conversion, function-scoped declarations and nonlocal jumps on the CFG path.
struct NativeIteration<'s> {
    ctx: OpCtx<'s>,
    needs_cfg: bool,
    returns: bool,
    bindings: Vec<(SymbolId, String)>,
    continues: Vec<Span>,
}

impl<'s> NativeIteration<'s> {
    fn new(ctx: OpCtx<'s>) -> Self {
        Self {
            ctx,
            needs_cfg: false,
            returns: false,
            bindings: Vec::new(),
            continues: Vec::new(),
        }
    }
}

impl<'a> Visit<'a> for NativeIteration<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.needs_cfg |=
            durable_call_name_loose(call, self.ctx).is_some() || call.type_arguments.is_some();
        walk::walk_call_expression(self, call);
    }

    fn visit_binding_identifier(&mut self, id: &oxc_ast::ast::BindingIdentifier<'a>) {
        if let Some(sym) = id.symbol_id.get() {
            self.bindings.push((sym, id.name.to_string()));
        } else {
            self.needs_cfg = true;
        }
    }

    fn visit_statement(&mut self, stmt: &Statement<'a>) {
        match stmt {
            Statement::BlockStatement(_)
            | Statement::IfStatement(_)
            | Statement::ExpressionStatement(_)
            | Statement::EmptyStatement(_)
            | Statement::ThrowStatement(_)
            | Statement::VariableDeclaration(_) => {}
            Statement::BreakStatement(b) if b.label.is_none() => {}
            Statement::ContinueStatement(c) if c.label.is_none() => self.continues.push(c.span),
            Statement::ReturnStatement(_) => self.returns = true,
            _ => self.needs_cfg = true,
        }
        walk::walk_statement(self, stmt);
    }

    fn visit_variable_declaration(&mut self, decl: &oxc_ast::ast::VariableDeclaration<'a>) {
        self.needs_cfg |= !matches!(
            decl.kind,
            VariableDeclarationKind::Const | VariableDeclarationKind::Let
        );
        walk::walk_variable_declaration(self, decl);
    }

    fn visit_expression(&mut self, expr: &Expression<'a>) {
        self.needs_cfg |= matches!(
            expr,
            Expression::AwaitExpression(_)
                | Expression::ArrowFunctionExpression(_)
                | Expression::FunctionExpression(_)
                | Expression::ClassExpression(_)
        );
        if !self.needs_cfg {
            walk::walk_expression(self, expr);
        }
    }

    fn visit_function(&mut self, _: &oxc_ast::ast::Function<'a>, _: ScopeFlags) {
        self.needs_cfg = true;
    }
}

/// Counts the durable awaits an expression suspends on, and notes whether evaluating it can
/// change what another expression reads (a write or a call, including inside inline callbacks).
struct OperandScan<'c> {
    ctx: OpCtx<'c>,
    fn_depth: u32,
    in_op: u32,
    awaits: usize,
    effects: bool,
    /// It makes a durable operation that it does not await itself (a branch of a group).
    holds_op: bool,
}

impl<'a> Visit<'a> for OperandScan<'_> {
    fn visit_template_literal(&mut self, template: &oxc_ast::ast::TemplateLiteral<'a>) {
        // Even a nested substitution of a plain identifier can call user-defined toString.
        self.effects |= !template.expressions.is_empty();
        walk::walk_template_literal(self, template);
    }

    fn visit_spread_element(&mut self, spread: &oxc_ast::ast::SpreadElement<'a>) {
        // A nested spread can run user code even when its source is just an identifier.
        self.effects = true;
        walk::walk_spread_element(self, spread);
    }

    fn visit_await_expression(&mut self, aw: &oxc_ast::ast::AwaitExpression<'a>) {
        if self.fn_depth == 0 && durable_op_name(&aw.argument, self.ctx).is_some() {
            self.awaits += 1;
            if let Expression::CallExpression(call) = aw.argument.get_inner_expression() {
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

    fn visit_unary_expression(&mut self, expr: &oxc_ast::ast::UnaryExpression<'a>) {
        if expr.operator == UnaryOperator::Delete {
            self.effects = true;
        }
        walk::walk_unary_expression(self, expr);
    }

    fn visit_call_expression(&mut self, expr: &CallExpression<'a>) {
        self.effects = true;
        // An awaited operation never gets here: `visit_await_expression` walks its arguments only.
        if self.fn_depth == 0 && self.in_op == 0 && durable_call_name(expr, self.ctx).is_some() {
            self.holds_op = true;
        }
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

/// What must be evaluated before advancing to the next operand. A spread consumes its
/// source now. A method reference checks its receiver after the key, before any argument.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OperandKind<'e> {
    Value,
    Callee,
    SpreadElements,
    SpreadProperties,
    TemplateSubstitution,
    Method(&'e str),
    ComputedMethodKey,
    ObjectKey,
}

type Operand<'e, 'x> = (&'e Expression<'x>, OperandKind<'e>);

/// The strict operands of `expr`, in evaluation order.
fn operands_of<'e, 'x>(expr: &'e Expression<'x>) -> Option<Vec<Operand<'e, 'x>>> {
    use OperandKind::*;
    fn args<'e, 'x>(ops: &mut Vec<Operand<'e, 'x>>, arguments: &'e [Argument<'x>]) {
        for arg in arguments {
            ops.push(match arg {
                Argument::SpreadElement(spread) => (&spread.argument, SpreadElements),
                other => (other.to_expression(), Value),
            });
        }
    }
    let mut ops = Vec::new();
    match expr {
        Expression::ParenthesizedExpression(e) => ops.push((&e.expression, Value)),
        Expression::TSAsExpression(e) => ops.push((&e.expression, Value)),
        Expression::TSSatisfiesExpression(e) => ops.push((&e.expression, Value)),
        Expression::TSNonNullExpression(e) => ops.push((&e.expression, Value)),
        Expression::TSTypeAssertion(e) => ops.push((&e.expression, Value)),
        Expression::UnaryExpression(e) => ops.push((&e.argument, Value)),
        Expression::BinaryExpression(e) => {
            ops.push((&e.left, Value));
            ops.push((&e.right, Value));
        }
        Expression::SequenceExpression(e) => ops.extend(e.expressions.iter().map(|x| (x, Value))),
        Expression::TemplateLiteral(e) => {
            ops.extend(e.expressions.iter().map(|x| (x, TemplateSubstitution)))
        }
        Expression::ArrayExpression(e) => {
            for element in &e.elements {
                match element {
                    ArrayExpressionElement::SpreadElement(spread) => {
                        ops.push((&spread.argument, SpreadElements))
                    }
                    ArrayExpressionElement::Elision(_) => {}
                    other => ops.push((other.to_expression(), Value)),
                }
            }
        }
        Expression::ObjectExpression(e) => {
            for prop in &e.properties {
                match prop {
                    // A shorthand `{ a }` is an operand too; `lower_expr_to_js` spells a spilled one `a: <tmp>`.
                    ObjectPropertyKind::ObjectProperty(p) => {
                        if let Some(key) = p.key.as_expression() {
                            ops.push((key, ObjectKey));
                        }
                        ops.push((&p.value, Value));
                    }
                    // A method's computed key runs in order; its function is made in place.
                    ObjectPropertyKind::MethodProperty(m) => {
                        if let Some(key) = m.key.as_expression() {
                            ops.push((key, ObjectKey));
                        }
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        ops.push((&spread.argument, SpreadProperties))
                    }
                }
            }
        }
        Expression::StaticMemberExpression(e) => ops.push((&e.object, Value)),
        Expression::PrivateFieldExpression(e) => ops.push((&e.object, Value)),
        Expression::ComputedMemberExpression(e) => {
            ops.push((&e.object, Value));
            ops.push((&e.expression, Value));
        }
        Expression::CallExpression(e) => {
            match &e.callee {
                Expression::StaticMemberExpression(m) => {
                    ops.push((&m.object, Method(m.property.name.as_str())))
                }
                Expression::ComputedMemberExpression(m) => {
                    ops.push((&m.object, Value));
                    ops.push((&m.expression, ComputedMethodKey));
                }
                callee => ops.push((callee, Callee)),
            }
            args(&mut ops, &e.arguments);
        }
        Expression::NewExpression(e) => {
            ops.push((&e.callee, Callee));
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
        "call" => SuspendKind::Call,
        "step" | "search" => SuspendKind::Step,
        "query" => SuspendKind::Query,
        "queryLive" => SuspendKind::QueryLive,
        "mutate" => SuspendKind::Mutate,
        "mutateBatch" => SuspendKind::MutateBatch,
        "sleep" | "sleepUntil" => SuspendKind::Sleep,
        "waitEvent" => SuspendKind::WaitEvent,
        "now" => SuspendKind::Now,
        "all" => SuspendKind::All,
        "allSettled" => SuspendKind::AllSettled,
        "race" => SuspendKind::Race,
        "any" => SuspendKind::Any,
        "map" => SuspendKind::Map,
        "retry" => SuspendKind::Retry,
        "continueAsNew" => SuspendKind::ContinueAsNew,
        "durableGenerate" => SuspendKind::DurableGenerate,
        _ => return None,
    })
}

#[derive(Debug, Clone)]
enum ControlFrame {
    Loop {
        labels: Vec<String>,
        break_pc: usize,
        continue_pc: usize,
        bump_loop_on_continue: bool,
    },
    Switch {
        labels: Vec<String>,
        break_pc: usize,
    },
    LabeledBlock {
        label: String,
        break_pc: usize,
    },
    TryFinally {
        exits: Vec<FinallyExit>,
    },
}

/// Where a return, break, continue or continueAsNew ends up once every `finally` on the way has run.
#[derive(Debug, Clone)]
enum ExitDest {
    Jump(usize),
    /// Return the value parked in this slot (`None`: plain `return;`).
    Return(Option<String>),
    /// ContinueAsNew with the input (and optional options object) parked in slots.
    ContinueAsNew(String, Option<String>),
}

/// A return/break/continue that leaves through a `finally` that is not lowered yet.
#[derive(Debug, Clone)]
struct FinallyExit {
    from_pc: usize,
    /// Index of the control frame the destination belongs to; frames above it are left.
    stop_idx: usize,
    dest: ExitDest,
    bump_loop: bool,
}

/// An unused optional request property may be added without changing the accepted
/// input frame. If the whole value escapes or is indexed dynamically, keep its full type.
struct InputReads<'s> {
    scoping: &'s Scoping,
    symbol: SymbolId,
    fields: Option<FxHashSet<String>>,
}

impl InputReads<'_> {
    fn is_input(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> bool {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
            == Some(self.symbol)
    }
}

impl<'a> Visit<'a> for InputReads<'_> {
    fn visit_static_member_expression(
        &mut self,
        member: &oxc_ast::ast::StaticMemberExpression<'a>,
    ) {
        if let Expression::Identifier(id) = member.object.get_inner_expression()
            && self.is_input(id)
        {
            if let Some(fields) = &mut self.fields {
                fields.insert(member.property.name.to_string());
            }
            return;
        }
        walk::walk_static_member_expression(self, member);
    }

    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        if self.is_input(id) {
            self.fields = None;
        }
    }
}

/// Project-local type IDs change when an unrelated module is opened. Number the
/// reachable graph from the binding instead. Each node is visited once, even for
/// cyclic aliases. The digest deliberately contains no filenames or source spans.
fn slot_type_fingerprint(
    arena: &TypeIrArena,
    root: PremierTypeId,
    fields: Option<&FxHashSet<String>>,
    require_known_children: bool,
) -> Option<String> {
    match arena.get(root) {
        PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(_)) => return None,
        PremierTypeIR::Boolean => return Some("boolean".into()),
        PremierTypeIR::Number => return Some("number".into()),
        PremierTypeIR::String => return Some("string".into()),
        PremierTypeIR::BigInt => return Some("bigint".into()),
        PremierTypeIR::Null => return Some("null".into()),
        PremierTypeIR::Undefined => return Some("undefined".into()),
        _ => {}
    }
    let mut ids = FxHashMap::default();
    ids.insert(root, PremierTypeId(0));
    let mut pending = vec![root];
    let mut nodes = Vec::new();
    while nodes.len() < pending.len() {
        let mut node = arena.get(pending[nodes.len()]).clone();
        let mut remap = |id: &mut PremierTypeId| {
            *id = *ids.entry(*id).or_insert_with(|| {
                let local = PremierTypeId(pending.len() as u32);
                pending.push(*id);
                local
            });
        };
        match &mut node {
            PremierTypeIR::WireOpaque(WireOpaqueKind::UnknownWire(_)) if require_known_children => {
                return None;
            }
            PremierTypeIR::Object {
                props, index_sig, ..
            } => {
                if nodes.is_empty()
                    && let Some(fields) = fields
                {
                    *props = std::mem::take(props)
                        .into_vec()
                        .into_iter()
                        .filter(|p| !p.optional || fields.contains(p.name.as_ref()))
                        .collect();
                }
                props.sort_by(|a, b| a.name.cmp(&b.name));
                for prop in props {
                    remap(&mut prop.ty);
                }
                if let Some(ty) = index_sig {
                    remap(ty);
                }
            }
            PremierTypeIR::Tuple(elements)
            | PremierTypeIR::Union(elements)
            | PremierTypeIR::Intersection(elements) => {
                for elem in elements {
                    remap(elem);
                }
            }
            PremierTypeIR::StorableBuiltin(StorableBuiltinKind::Map { key, value }) => {
                remap(key);
                remap(value);
            }
            PremierTypeIR::Array { elem, .. }
            | PremierTypeIR::RecursiveRef(elem)
            | PremierTypeIR::StorableBuiltin(
                StorableBuiltinKind::Set(elem)
                | StorableBuiltinKind::InternalDurableRef(elem)
                | StorableBuiltinKind::SealedRef(elem)
                | StorableBuiltinKind::Redacted(elem)
                | StorableBuiltinKind::DurableDisposable(elem)
                | StorableBuiltinKind::DurablePromise(elem),
            )
            | PremierTypeIR::WireOpaque(
                WireOpaqueKind::Secret(elem) | WireOpaqueKind::Promise(elem),
            ) => remap(elem),
            _ => {}
        }
        nodes.push(node);
    }
    Some(hex::encode(Sha256::digest(
        serde_json::to_vec(&nodes).unwrap(),
    )))
}

struct CfgBuilder<'a> {
    helper: bool,
    file_path: &'a std::path::Path,
    oracle: &'a premier_analyzer::ProjectTypeOracle,
    source: &'a str,
    scoping: &'a Scoping,
    line_index: &'a LineIndex,
    export_name: String,
    durable_name: String,
    param_ctx: String,
    op_ctx: OpCtx<'a>,
    param_input: Option<String>,
    input_slots: Vec<String>,
    /// The entry input and unnamed await results have no corresponding live symbol.
    stored_values: BTreeMap<String, Span>,
    /// Compiler-created storage, keyed by allocated identity (user names can start with $__).
    temp_kinds: BTreeMap<String, &'static str>,
    /// Unreassigned data bindings whose methods come from the durable value's prototype.
    data_receivers: FxHashSet<SymbolId>,
    /// An array literal has native methods even when an element is opaque.
    array_receivers: FxHashSet<SymbolId>,
    input_fields: Option<FxHashSet<String>>,
    rollback_types: BTreeMap<String, BTreeMap<String, String>>,
    slots_order: Vec<String>,
    slots_set: FxHashSet<String>,
    sym_to_slot: FxHashMap<SymbolId, String>,
    temp_counter: u32,
    diagnostics: Vec<PremierDiagnostic>,
    blocks: Vec<CfgBlock>,
    ex_table: Vec<ExRegion>,
    control_stack: Vec<ControlFrame>,
    pending_labels: Vec<String>,
    try_depth: u16,
    finally_extra_succs: FxHashMap<usize, Vec<usize>>,
    /// Handler bindings that may hold a value no checkpoint can store, and why.
    non_storable: FxHashMap<SymbolId, String>,
    /// Where the runtime checkpoints the frame: when the block at this pc suspends, or (`Some`)
    /// when an exception enters the `catch` or `finally` block starting there.
    persist_points: Vec<(usize, Span, Option<&'static str>)>,
    /// By suspend block: the durable operations inside a fan-out (see `CheckpointMeta::branch_ops`).
    branch_ops: FxHashMap<usize, Vec<String>>,
    /// By suspend block: semantic label kind (`Explicit` | `Auto`) and enclosing loop stack.
    suspend_meta: FxHashMap<usize, (LabelKind, Vec<String>)>,
    compensations: Vec<(String, String, Vec<String>)>,
    compensation_lines: Vec<u32>,
    /// Handler ids already given out, by where the handler expression starts.
    lifted: FxHashMap<u32, String>,
    /// Pre-lifted compensation replacements waiting to be spliced into their enclosing expression.
    pending_comp_sites: FxHashMap<Span, (String, Vec<String>)>,
    /// Compensation site spans already prepared so nested passes do not re-lift them.
    prepared_comp_spans: FxHashSet<Span>,
    loops: LoopBindings,
    /// Slots a closure reads when it is called, not when it is made (see `finish`).
    /// (name, source text, is an interface).
    local_types: Vec<(String, String, bool)>,
    captured: FxHashSet<String>,
    uses_search: bool,
    bare_on_rollback: Vec<String>,
    current_pc: usize,
    current_terminated: bool,
}

/// What the builder knows about the handler's `let` / `const` bindings declared inside a loop.
/// JavaScript gives each pass of the loop its own copy of such a binding; the frame has one slot.
#[derive(Default)]
struct LoopBindings {
    /// By binding: its full declarator span, and the `for (...)` head it is declared in, if any
    /// (the head's test and update run on the next pass's copy).
    declared: FxHashMap<SymbolId, (Span, Option<Span>)>,
    /// Every assignment to a handler binding, by binding.
    writes: FxHashMap<SymbolId, Vec<Span>>,
    /// Plain `BindingIdentifier` declarators with an initializer in a loop (including `for` head).
    plain_inits: FxHashSet<SymbolId>,
    /// Subset of `plain_inits` referenced inside a function within their own declarator (e.g. recursive arrows).
    self_refs: FxHashSet<SymbolId>,
    /// Bindings a function reads that are assigned to after their declaration (or are self-referencing).
    /// Each pass of the loop makes a new cell `{ v }` for one and puts it in the slot; every use is `.v`
    /// of it, and a function is passed the cell, so it keeps the variable of the pass that made it.
    cells: FxHashSet<SymbolId>,
}

/// Collects every write reference in a handler body, and what its nested functions refer to.
struct WriteFinder<'s> {
    scoping: &'s Scoping,
    fn_depth: u32,
    writes: FxHashMap<SymbolId, Vec<Span>>,
    in_functions: FxHashMap<SymbolId, Vec<Span>>,
}

impl<'a> Visit<'a> for WriteFinder<'_> {
    fn visit_identifier_reference(&mut self, id: &oxc_ast::ast::IdentifierReference<'a>) {
        let Some(reference) = id.reference_id.get().map(|r| self.scoping.get_reference(r)) else {
            return;
        };
        let Some(sym) = reference.symbol_id() else {
            return;
        };
        if reference.is_write() {
            self.writes.entry(sym).or_default().push(id.span);
        }
        if self.fn_depth > 0 {
            self.in_functions.entry(sym).or_default().push(id.span);
        }
    }

    fn visit_function(&mut self, func: &oxc_ast::ast::Function<'a>, flags: ScopeFlags) {
        self.fn_depth += 1;
        walk::walk_function(self, func, flags);
        self.fn_depth -= 1;
    }

    fn visit_arrow_function_expression(
        &mut self,
        arrow: &oxc_ast::ast::ArrowFunctionExpression<'a>,
    ) {
        self.fn_depth += 1;
        walk::walk_arrow_function_expression(self, arrow);
        self.fn_depth -= 1;
    }
}

impl<'a> CfgBuilder<'a> {
    fn new(cx: &DeclCx<'a>, export_name: String, durable_name: String, op_ctx: OpCtx<'a>) -> Self {
        let DeclCx {
            file_path,
            oracle,
            source,
            scoping,
            line_index,
            ..
        } = *cx;
        let entry = CfgBlock {
            pc: 0,
            instrs: Vec::new(),
            term: CfgTerminator::Return {
                expr_js: None,
                used_slots: Vec::new(),
            },
            live_in: Vec::new(),
            live_out: Vec::new(),
            dead_in: Vec::new(),
            dead_out: Vec::new(),
            source_pos: None,
            term_pos: None,
        };
        Self {
            file_path,
            oracle,
            source,
            scoping,
            line_index,
            export_name,
            durable_name,
            param_ctx: op_ctx.name.to_owned(),
            helper: false,
            op_ctx,
            param_input: None,
            input_slots: Vec::new(),
            stored_values: BTreeMap::new(),
            temp_kinds: BTreeMap::new(),
            data_receivers: FxHashSet::default(),
            array_receivers: FxHashSet::default(),
            input_fields: None,
            rollback_types: BTreeMap::new(),
            slots_order: Vec::new(),
            // A slot is a property of a plain object, so these names would reach its prototype
            // (or be refused by the checkpoint codec): taken, they make `unique_slot` rename.
            slots_set: [
                "__proto__",
                "constructor",
                "prototype",
                "hasOwnProperty",
                "isPrototypeOf",
                "propertyIsEnumerable",
                "toLocaleString",
                "toString",
                "valueOf",
                "__defineGetter__",
                "__defineSetter__",
                "__lookupGetter__",
                "__lookupSetter__",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
            sym_to_slot: FxHashMap::default(),
            temp_counter: 0,
            diagnostics: Vec::new(),
            blocks: vec![entry],
            ex_table: Vec::new(),
            control_stack: Vec::new(),
            pending_labels: Vec::new(),
            try_depth: 0,
            finally_extra_succs: FxHashMap::default(),
            non_storable: FxHashMap::default(),
            persist_points: Vec::new(),
            branch_ops: FxHashMap::default(),
            suspend_meta: FxHashMap::default(),
            compensations: Vec::new(),
            compensation_lines: Vec::new(),
            lifted: FxHashMap::default(),
            pending_comp_sites: FxHashMap::default(),
            prepared_comp_spans: FxHashSet::default(),
            loops: LoopBindings::default(),
            local_types: Vec::new(),
            captured: FxHashSet::default(),
            uses_search: false,
            bare_on_rollback: Vec::new(),
            current_pc: 0,
            current_terminated: false,
        }
    }

    /// Bind the handler's input parameter (identifier or pattern, with an optional default).
    fn lower_input_param(&mut self, param: &FormalParameter<'_>) {
        let slot = match &param.pattern {
            BindingPattern::BindingIdentifier(id) => self.declare_binding_ident(id),
            pat => {
                self.register_pattern_symbols(pat, None);
                self.alloc_temp("input")
            }
        };
        self.param_input = Some(slot.clone());
        self.input_slots.push(slot.clone());
        // startExecution durably accepts the initial frame before the first turn runs.
        self.stored_values
            .insert(slot.clone(), param.pattern.span());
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

    fn alloc_temp(&mut self, prefix: &'static str) -> String {
        self.temp_counter += 1;
        let slot = self.unique_slot(&format!("$__{prefix}_{}", self.temp_counter));
        self.temp_kinds.insert(slot.clone(), prefix);
        slot
    }

    fn value_temp(&mut self, prefix: &'static str, span: Span) -> String {
        let slot = self.alloc_temp(prefix);
        self.stored_values.insert(slot.clone(), span);
        slot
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

    /// `per_pass`: set for a binding that is a new variable on every pass of a loop (see
    /// `LoopBindings::declared`).
    fn register_pattern_symbols(
        &mut self,
        pat: &BindingPattern<'_>,
        per_pass: Option<(Span, Option<Span>)>,
    ) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                self.declare_binding_ident(id);
                if let (Some(info), Some(sym)) = (per_pass, id.symbol_id.get()) {
                    self.loops.declared.insert(sym, info);
                }
            }
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    self.register_pattern_symbols(&prop.value, per_pass);
                }
                if let Some(ref rest) = obj.rest {
                    self.register_pattern_symbols(&rest.argument, per_pass);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in &arr.elements {
                    if let Some(inner) = elem.as_binding_pattern() {
                        self.register_pattern_symbols(inner, per_pass);
                    }
                }
                if let Some(ref rest) = arr.rest {
                    self.register_pattern_symbols(&rest.argument, per_pass);
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                self.register_pattern_symbols(&ap.left, per_pass);
            }
        }
    }

    /// `in_loop`: the statements run once per pass of an enclosing loop.
    fn scan_and_register_symbols(&mut self, stmts: &[Statement<'_>], in_loop: bool) {
        // `var` is one variable for the whole handler wherever it is written.
        let block_scoped = |vd: &oxc_ast::ast::VariableDeclaration<'_>| {
            !matches!(vd.kind, oxc_ast::ast::VariableDeclarationKind::Var)
        };
        for stmt in stmts {
            match stmt {
                Statement::VariableDeclaration(vd) => {
                    for decl in &vd.declarations {
                        let per_pass = (in_loop && block_scoped(vd)).then_some((decl.span, None));
                        self.register_pattern_symbols(&decl.id, per_pass);
                        if decl.init.is_some()
                            && let (Some(_), BindingPattern::BindingIdentifier(id)) =
                                (per_pass, &decl.id)
                            && let Some(sym) = id.symbol_id.get()
                        {
                            self.loops.plain_inits.insert(sym);
                        }
                    }
                }
                Statement::IfStatement(ifs) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&ifs.consequent), in_loop);
                    if let Some(ref alt) = ifs.alternate {
                        self.scan_and_register_symbols(std::slice::from_ref(alt), in_loop);
                    }
                }
                Statement::WhileStatement(wh) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&wh.body), true);
                }
                Statement::DoWhileStatement(dw) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&dw.body), true);
                }
                Statement::ForStatement(fs) => {
                    if let Some(ForStatementInit::VariableDeclaration(vd)) = &fs.init {
                        let head = Span::new(fs.span.start, fs.body.span().start);
                        for decl in &vd.declarations {
                            let per_pass = block_scoped(vd).then_some((decl.span, Some(head)));
                            self.register_pattern_symbols(&decl.id, per_pass);
                            if decl.init.is_some()
                                && let (Some(_), BindingPattern::BindingIdentifier(id)) =
                                    (per_pass, &decl.id)
                                && let Some(sym) = id.symbol_id.get()
                            {
                                self.loops.plain_inits.insert(sym);
                            }
                        }
                    }
                    self.scan_and_register_symbols(std::slice::from_ref(&fs.body), true);
                }
                Statement::ForOfStatement(fo) => {
                    if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(vd) = &fo.left {
                        for decl in &vd.declarations {
                            let per_pass = block_scoped(vd).then_some((decl.span, None));
                            self.register_pattern_symbols(&decl.id, per_pass);
                        }
                    }
                    self.scan_and_register_symbols(std::slice::from_ref(&fo.body), true);
                }
                Statement::SwitchStatement(sw) => {
                    for case in &sw.cases {
                        self.scan_and_register_symbols(&case.consequent, in_loop);
                    }
                }
                Statement::LabeledStatement(ls) => {
                    self.scan_and_register_symbols(std::slice::from_ref(&ls.body), in_loop);
                }
                Statement::BlockStatement(bs) => self.scan_and_register_symbols(&bs.body, in_loop),
                Statement::TryStatement(ts) => {
                    self.scan_and_register_symbols(&ts.block.body, in_loop);
                    if let Some(ref h) = ts.handler {
                        if let Some(ref p) = h.param {
                            let per_pass = in_loop.then_some((p.span, None));
                            self.register_pattern_symbols(&p.pattern, per_pass);
                        }
                        self.scan_and_register_symbols(&h.body.body, in_loop);
                    }
                    if let Some(ref f) = ts.finalizer {
                        self.scan_and_register_symbols(&f.body, in_loop);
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
            dead_in: Vec::new(),
            dead_out: Vec::new(),
            source_pos: None,
            term_pos: None,
        });
        pc
    }

    fn set_pos(&mut self, span: Span) {
        if self.blocks[self.current_pc].source_pos.is_none() {
            self.blocks[self.current_pc].source_pos =
                Some(self.line_index.line_col(self.source, span.start));
        }
    }

    /// The current block's terminator comes from `span` (see `CfgBlock::term_pos`).
    fn set_term_pos(&mut self, span: Span) {
        let pos = self.line_index.line_col(self.source, span.start);
        let block = &mut self.blocks[self.current_pc];
        block.term_pos = Some(pos);
        block.source_pos.get_or_insert(pos);
    }

    fn rewrite(&mut self, expr: &Expression<'_>, mut replaced: Vec<Replaced>) -> Lowered {
        self.prepare_compensations(expr);
        let base = expr.span();
        let matching: Vec<Span> = self
            .pending_comp_sites
            .keys()
            .copied()
            .filter(|sp| sp.start >= base.start && sp.end <= base.end)
            .collect();
        for sp in matching {
            if let Some((descriptor, slots)) = self.pending_comp_sites.remove(&sp) {
                replaced.push((sp, descriptor, slots));
            }
        }
        // Lower any zero-arg `premier.schema<T>()` calls inside durable bodies (ADR-0006 §2.3)!
        let mut schema_finder = SchemaCallFinder { edits: Vec::new() };
        schema_finder.visit_expression(expr);
        for (call_span, ty_span) in schema_finder.edits {
            if replaced
                .iter()
                .any(|(sp, ..)| call_span.start >= sp.start && call_span.end <= sp.end)
            {
                continue;
            }
            let ty_text = ty_span.source_text(self.source);
            match self
                .oracle
                .lower_type_text_to_schema_json(self.file_path, ty_text)
            {
                Ok(schema_json) => {
                    replaced.push((
                        call_span,
                        format!("premier.schema<{ty_text}>({schema_json})"),
                        Vec::new(),
                    ));
                }
                Err(err) => {
                    self.refuse(
                        "PREMIER_E301",
                        ty_span,
                        &format!("Cannot lower `premier.schema<{ty_text}>()`: {err}"),
                        "Use a concrete Storable/Wire type (interfaces, primitives, unions, arrays, Date, URL, Uint8Array) or pass an explicit SchemaNode descriptor",
                    );
                }
            }
        }
        let mut collector = FreeSlotCollector {
            closures: Some((self.op_ctx, &self.loops)),
            skip: replaced.iter().map(|(span, ..)| *span).collect(),
            ..FreeSlotCollector::new(self.scoping, &self.sym_to_slot, &self.loops.cells)
        };
        collector.visit_expression(expr);
        let FreeSlotCollector {
            hits,
            captured,
            wraps,
            bad,
            ..
        } = collector;
        self.captured.extend(captured);
        for (span, name, early) in bad {
            if early {
                self.refuse(
                    "PREMIER_E113",
                    span,
                    &format!("This function uses `{name}`, which is declared later in the loop body"),
                    &format!("Declare `{name}` above this function in the loop body, or move it to module scope or before the loop"),
                );
            } else {
                self.refuse(
                    "PREMIER_E113",
                    span,
                    &format!("This function captures `{name}`, which is declared inside a loop and changes: JavaScript gives each pass of the loop its own `{name}`, a compiled workflow keeps one"),
                    &format!("Declare `{name}` before the loop and reset it at the top of the loop body, or copy the value into a `const` inside the loop and use that in the function"),
                );
            }
        }
        replaced.extend(wraps);
        splice(self.source, expr, replaced, hits)
    }

    fn persisted_type(
        &self,
        span: Span,
        argument: bool,
        fields: Option<&FxHashSet<String>>,
        generated: bool,
    ) -> Option<String> {
        let ty = self.oracle.type_of_span(self.file_path, span).ok()?;
        self.oracle.with_arena(|arena| {
            let ty = match arena.get(ty) {
                PremierTypeIR::StorableBuiltin(StorableBuiltinKind::DurablePromise(inner)) => {
                    *inner
                }
                // Changing a literal rollback argument does not change its primitive layout.
                PremierTypeIR::Literal(lit) if argument => {
                    return Some(
                        match lit {
                            IrLiteral::NumberBits(_) => "number",
                            IrLiteral::String(_) => "string",
                            IrLiteral::Bool(_) => "boolean",
                            IrLiteral::BigInt(_) => "bigint",
                        }
                        .into(),
                    );
                }
                _ => ty,
            };
            slot_type_fingerprint(arena, ty, fields, generated)
        })
    }

    /// Lift the compensation handlers in `expr` out of the frame. A closure lives only in the
    /// isolate that created it, and a cold start between a step and its rollback is the normal
    /// case. So each handler becomes an entry of the workflow's `compensations` table that reads
    /// the handler variables it uses from `$c`, and its call site passes
    /// `{ $handler, $captures }` instead: the runtime stores the captures with the step.
    fn prepare_compensations(&mut self, expr: &Expression<'_>) {
        let mut finder = CompSiteFinder {
            source: self.source,
            scoping: self.scoping,
            sym_to_slot: &self.sym_to_slot,
            cells: &self.loops.cells,
            ctx: self.op_ctx,
            sites: Vec::new(),
        };
        finder.visit_expression(expr);
        let sites = finder.sites;

        for site in sites {
            if !self.prepared_comp_spans.insert(site.span) {
                continue;
            }
            let id = match self.lifted.get(&site.key) {
                Some(id) => id.clone(),
                None => {
                    for (span, message) in &site.problems {
                        self.refuse(
                            "PREMIER_E111",
                            *span,
                            message,
                            "Write the compensation as an arrow function that only reads handler variables (it gets the step's result as its argument), or pass the name of a handler registered with the runtime",
                        );
                    }
                    for span in &site.reserved_c {
                        self.refuse(
                            "PREMIER_E114",
                            *span,
                            "`$c` is a name a lifted compensation uses for its captured variables, so it cannot be declared inside a compensation handler",
                            "Rename `$c` (any name that does not start with `$` is free)",
                        );
                    }
                    // A `ctx.step` is covered by the suspend's own E301 check on the slots it reads.
                    for (name, _, sym) in &site.captures {
                        if site.kind == "onRollback"
                            && let Some(reason) =
                                sym.and_then(|s| self.non_storable.get(&s)).cloned()
                        {
                            self.refuse(
                                "PREMIER_E301",
                                site.span,
                                &format!("Binding `{name}` of {reason} cannot be captured by a rollback handler: captured values are stored"),
                                "Capture Storable data or a `ctx.secret(...)` SecretRef instead, and build the rest inside the handler",
                            );
                        }
                    }
                    let mut base = format!("{}:{}", site.kind, site.label);
                    if self.helper {
                        base = format!(
                            "fn:{}:{}:{base}",
                            self.durable_name.len(),
                            self.durable_name
                        );
                    }
                    let mut id = base.clone();
                    let mut n = 1;
                    while self.compensations.iter().any(|(taken, ..)| *taken == id) {
                        n += 1;
                        id = format!("{base}#{n}");
                    }
                    let mut captured: Vec<String> = site
                        .captures
                        .iter()
                        .map(|(name, ..)| name.clone())
                        .collect();
                    captured.sort();
                    // A captured value can be dead as far as the main frame is concerned
                    // but still be used days later by a compensation on another build.
                    let mut types = BTreeMap::new();
                    for (name, _, sym) in &site.captures {
                        if let Some(ty) = sym.and_then(|s| {
                            self.persisted_type(self.scoping.symbol_span(s), false, None, false)
                        }) {
                            types.insert(name.clone(), ty);
                        }
                    }
                    if let Some(ty) = site
                        .argument
                        .and_then(|span| self.persisted_type(span, true, None, false))
                    {
                        types.insert(String::new(), ty);
                    }
                    if !types.is_empty() {
                        self.rollback_types.insert(id.clone(), types);
                    }
                    self.compensations.push((
                        id.clone(),
                        format!(
                            // Variadic for strict tsc: `(r: Row) => ..` takes fewer arguments,
                            // and an unannotated `(r) => ..` gets `any` from the cast.
                            "($c: any, $arg: any, $cctx: any) => (({}) as (...a: any[]) => unknown)($arg, $cctx)",
                            site.lifted_js
                        ),
                        captured,
                    ));
                    self.compensation_lines
                        .push(self.line_index.line_col(self.source, site.key).line);
                    self.lifted.insert(site.key, id.clone());
                    id
                }
            };
            let captures: Vec<String> = site
                .captures
                .iter()
                .map(|(name, at_site, _)| format!("{name}: {at_site}"))
                .collect();
            // `as never`: the context type wants a function here, and what the runtime gets is this descriptor.
            let descriptor = format!(
                "{}{{ $handler: {}, $captures: {{ {} }} }} as never",
                if site.shorthand { "compensate: " } else { "" },
                serde_json::to_string(&id).unwrap(),
                captures.join(", ")
            );
            let slots = site
                .captures
                .into_iter()
                .filter_map(|(_, at_site, sym)| {
                    // A loop cell reads `$f.s.<slot>.v`; liveness tracks `<slot>`.
                    sym.and_then(|_| at_site.strip_prefix("$f.s."))
                        .map(|s| s.strip_suffix(".v").unwrap_or(s).to_owned())
                })
                .collect();
            self.pending_comp_sites
                .insert(site.span, (descriptor, slots));
        }
    }

    fn lower_body(&mut self, body: &FunctionBody<'_>) {
        self.scan_and_register_symbols(&body.statements, false);
        let mut finder = WriteFinder {
            scoping: self.scoping,
            fn_depth: 0,
            writes: FxHashMap::default(),
            in_functions: FxHashMap::default(),
        };
        finder.visit_function_body(body);
        let within =
            |outer: Span, inner: Span| outer.start <= inner.start && inner.end <= outer.end;
        let mut cells = FxHashSet::default();
        let mut self_refs = FxHashSet::default();
        for (&sym, &(decl_span, head)) in &self.loops.declared {
            let Some(refs) = finder.in_functions.get(&sym) else {
                continue;
            };
            let writes = finder.writes.get(&sym).map_or(&[][..], Vec::as_slice);
            let is_self_ref =
                self.loops.plain_inits.contains(&sym) && refs.iter().any(|r| within(decl_span, *r));
            let needs_cell_for_writes = match head {
                None => !writes.is_empty(),
                Some(head_span) => {
                    writes.iter().any(|w| !within(head_span, *w))
                        || (!writes.is_empty() && refs.iter().any(|r| within(head_span, *r)))
                }
            };
            if is_self_ref {
                self_refs.insert(sym);
                cells.insert(sym);
            } else if needs_cell_for_writes {
                cells.insert(sym);
            }
        }
        self.loops.cells = cells;
        self.loops.self_refs = self_refs;
        self.loops.writes = finder.writes;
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
        let name = durable_op_name(expr, self.op_ctx)?;
        let kind = suspend_kind(name)?;
        let Expression::CallExpression(call) = expr.get_inner_expression() else {
            return None;
        };
        if kind == SuspendKind::Call
            && let Expression::Identifier(id) = &call.callee
        {
            return Some((kind, format!("call:{}:{}", id.name, self.current_pc)));
        }
        let (label_arg, fallback) = if kind == SuspendKind::DurableGenerate {
            (Some(1), "ai")
        } else if kind == SuspendKind::QueryLive {
            (None, "queryLive")
        } else {
            (Some(0), name)
        };
        let label = label_arg
            .and_then(|idx| call.arguments.get(idx))
            .and_then(label_text)
            .unwrap_or_else(|| format!("{fallback}_{}", self.current_pc));
        Some((kind, label))
    }

    /// (durable awaits, has effects, makes an operation it does not await) of `expr`; see
    /// `OperandScan`.
    fn scan_all(&self, expr: &Expression<'_>) -> (usize, bool, bool) {
        let mut scan = OperandScan {
            ctx: self.op_ctx,
            fn_depth: 0,
            in_op: 0,
            awaits: 0,
            effects: false,
            holds_op: false,
        };
        scan.visit_expression(expr);
        (scan.awaits, scan.effects, scan.holds_op)
    }

    fn scan(&self, expr: &Expression<'_>) -> (usize, bool) {
        let (awaits, effects, _) = self.scan_all(expr);
        (awaits, effects)
    }

    /// Refuse what the emitted function would give another meaning (E114), and durable
    /// operations that are not awaited where they are made (E112).
    fn check_names_and_operations(
        &mut self,
        params: &oxc_ast::ast::FormalParameters<'_>,
        body: &Result<&FunctionBody<'_>, &Expression<'_>>,
    ) {
        let ctx = self.op_ctx;
        let mut nested_finder = NestedBindingFinder::default();
        nested_finder.visit_formal_parameters(params);
        match body {
            Ok(body) => nested_finder.visit_function_body(body),
            Err(expr) => nested_finder.visit_expression(expr),
        }
        let mut names = ReservedNameFinder {
            scoping: self.scoping,
            nested: nested_finder.nested,
            own_arguments: 0,
            found: Vec::new(),
        };
        let mut ops = OpPlacement {
            ctx,
            fn_depth: 0,
            branch: BranchPos::None,
            fn_return_branch: Vec::new(),
            consumed: FxHashSet::default(),
            discarded: FxHashSet::default(),
            quiet: false,
            found: Vec::new(),
        };
        let mut non_cp = NonCheckpointOpFinder {
            source: self.source,
            ctx,
            uses_search: false,
            bare_on_rollback: Vec::new(),
        };
        names.visit_formal_parameters(params);
        non_cp.visit_formal_parameters(params);
        match body {
            Ok(body) => {
                names.visit_function_body(body);
                ops.visit_function_body(body);
                non_cp.visit_function_body(body);
            }
            Err(expr) => {
                names.visit_expression(expr);
                non_cp.visit_expression(expr);
                // `async (ctx) => ctx.step(...)` returns the operation, like `return ctx.step(...)`.
                if durable_op_name_loose(expr, ctx).is_some() {
                    ops.consumed
                        .insert(expr.get_inner_expression().span().start);
                }
                ops.visit_expression(expr);
            }
        }
        self.uses_search = non_cp.uses_search;
        self.bare_on_rollback = non_cp.bare_on_rollback;
        for (span, name) in names.found {
            let (message, fix) = if name == "arguments" {
                (
                    "`arguments` is not the handler's arguments once compiled: the state machine is called with its own".to_owned(),
                    "Use the handler's named parameters `(ctx, input)`".to_owned(),
                )
            } else {
                (
                    format!(
                        "`{name}` is a name the compiled state machine uses for itself, so it cannot be used in a durable handler"
                    ),
                    format!("Rename `{name}` (any name that does not start with `$` is free)"),
                )
            };
            self.refuse("PREMIER_E114", span, &message, &fix);
        }
        for (span, why) in ops.found {
            let (message, fix) = match why {
                Misplaced::Discarded => (
                    "This durable operation is never awaited, so it would not run".to_owned(),
                    format!("Write `await {ctx}.step(...)`; an operation only runs when it is awaited"),
                ),
                Misplaced::AsyncBranch => (
                    format!("An `async` function cannot be a branch of `{ctx}.all`, `{ctx}.race` or `{ctx}.map`: each branch must be one durable operation, and an `await` inside the function has no checkpoint"),
                    format!("Drop `async` and return the operation: `await {ctx}.map(items, (item) => {ctx}.step(\"label\", () => work(item)))`; for several steps per item use a `for (const item of items)` loop"),
                ),
                Misplaced::Held => (
                    "A durable operation must be awaited where it is created: one kept in a variable, passed along or made in a callback is not in any checkpoint".to_owned(),
                    format!("Write `await {ctx}.step(...)`; to run several at once put them inline: `await {ctx}.all([{ctx}.step(...), {ctx}.step(...)])` or `await {ctx}.map(items, (item) => {ctx}.step(...))`"),
                ),
            };
            self.refuse("PREMIER_E112", span, &message, &fix);
        }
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

    /// Whether the binding `id` names is kept in a cell (see `LoopBindings::cells`).
    fn in_cell(&self, id: &oxc_ast::ast::IdentifierReference<'_>) -> bool {
        id.reference_id
            .get()
            .and_then(|r| self.scoping.get_reference(r).symbol_id())
            .is_some_and(|s| self.loops.cells.contains(&s))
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
            let (input_js, mut used_slots, opts_pair) = match op.get_inner_expression() {
                Expression::CallExpression(c) => {
                    let (in_js, in_used) = c
                        .arguments
                        .first()
                        .and_then(|a| a.as_expression())
                        .map(|e| self.lower_expr_to_js(e))
                        .unwrap_or_else(|| ("undefined".into(), Vec::new()));
                    let opts_pair = c
                        .arguments
                        .get(1)
                        .and_then(|a| a.as_expression())
                        .map(|e| self.lower_expr_to_js(e));
                    (in_js, in_used, opts_pair)
                }
                _ => ("undefined".into(), Vec::new(), None),
            };
            self.set_term_pos(pos);
            if self.innermost_finally_frame_above(0).is_some() {
                let can_slot = self.alloc_temp("can");
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot: can_slot.clone(),
                        expr_js: input_js,
                        used_slots,
                    });
                let opts_slot = opts_pair.map(|(opts_js, opts_used)| {
                    let s = self.alloc_temp("canOpts");
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
                            slot: s.clone(),
                            expr_js: opts_js,
                            used_slots: opts_used,
                        });
                    s
                });
                let ctx_name = &self.param_ctx;
                let preflight_expr = opts_slot
                    .as_ref()
                    .map(|s| format!("{ctx_name}.__preflightContinueAsNew?.($f.s.{s})"))
                    .unwrap_or_else(|| format!("{ctx_name}.__preflightContinueAsNew?.(undefined)"));
                let preflight_used = opts_slot.iter().cloned().collect();
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::ExecExpr {
                        expr_js: preflight_expr,
                        used_slots: preflight_used,
                    });
                self.lower_exit(0, ExitDest::ContinueAsNew(can_slot, opts_slot), false);
            } else {
                let opts_js = opts_pair.map(|(oj, ou)| {
                    used_slots.extend(ou);
                    oj
                });
                self.blocks[self.current_pc].term = CfgTerminator::ContinueAsNew {
                    input_js,
                    opts_js,
                    used_slots,
                };
            }
            // continueAsNew never resumes: whatever follows is lowered into an unreachable block.
            self.current_pc = self.new_block();
            self.current_terminated = false;
            return;
        }
        let mut branch_ops = Vec::new();
        if matches!(
            kind,
            SuspendKind::All
                | SuspendKind::AllSettled
                | SuspendKind::Race
                | SuspendKind::Any
                | SuspendKind::Map
                | SuspendKind::Retry
        ) {
            let mut inner = BranchOpFinder {
                ctx: self.op_ctx,
                source: self.source,
                found: Vec::new(),
            };
            inner.visit_expression(op);
            for (span, name, label) in inner.found {
                if name == "continueAsNew" {
                    let ctx = self.param_ctx.clone();
                    self.refuse(
                        "PREMIER_E110",
                        span,
                        &format!("`{ctx}.continueAsNew` cannot run inside `{ctx}.all`, `{ctx}.allSettled`, `{ctx}.race`, `{ctx}.any`, `{ctx}.map` or `{ctx}.retry`: it ends the whole workflow, which a branch cannot do"),
                        "Await the group first, then call `ctx.continueAsNew(...)` on its own",
                    );
                }
                branch_ops.push(format!("{name}({label})"));
            }
        }
        // The op's own arguments may await as well, so they go through the same lowering.
        let (op_expr_js, used_slots) = self.lower_expr_to_js(op);
        let resume_pc = self.new_block();
        self.set_term_pos(pos);
        self.persist_points.push((self.current_pc, pos, None));
        self.branch_ops.insert(self.current_pc, branch_ops);
        if let Some(slot) = &result_slot {
            self.stored_values
                .insert(slot.clone(), op.get_inner_expression().span());
        }
        let label_kind = match op.get_inner_expression() {
            Expression::CallExpression(call) => match kind {
                SuspendKind::Sleep => {
                    if call.arguments.len() >= 2
                        && call.arguments.first().and_then(label_text).is_some()
                    {
                        LabelKind::Explicit
                    } else {
                        LabelKind::Auto
                    }
                }
                SuspendKind::DurableGenerate => {
                    if call.arguments.get(1).and_then(label_text).is_some() {
                        LabelKind::Explicit
                    } else {
                        LabelKind::Auto
                    }
                }
                SuspendKind::Step
                | SuspendKind::Query
                | SuspendKind::Mutate
                | SuspendKind::MutateBatch
                | SuspendKind::WaitEvent => {
                    if call.arguments.first().and_then(label_text).is_some() {
                        LabelKind::Explicit
                    } else {
                        LabelKind::Auto
                    }
                }
                _ => LabelKind::Auto,
            },
            _ => LabelKind::Auto,
        };
        let mut enclosing_loops = Vec::new();
        let mut loop_idx = 0usize;
        for frame in &self.control_stack {
            if let ControlFrame::Loop { labels, .. } = frame {
                if let Some(lbl) = labels.first() {
                    enclosing_loops.push(format!("loop#{loop_idx}:{lbl}"));
                } else {
                    enclosing_loops.push(format!("loop#{loop_idx}:loop"));
                }
                loop_idx += 1;
            }
        }
        self.suspend_meta
            .insert(self.current_pc, (label_kind, enclosing_loops));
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
            | Expression::FunctionExpression(_) => true,
            // A class runs code when it is made (`extends`, static blocks and fields, computed
            // keys, decorators): only one that runs none may be made later.
            Expression::ClassExpression(c) => {
                c.heritage.is_none()
                    && c.decorators.is_empty()
                    && c.body.body.iter().all(|el| match el {
                        oxc_ast::ast::ClassElement::MethodDefinition(m) => {
                            !m.key.is_computed() && m.decorators.is_empty()
                        }
                        oxc_ast::ast::ClassElement::PropertyDefinition(p) => {
                            !p.key.is_computed() && p.decorators.is_empty() && !p.r#static
                        }
                        oxc_ast::ast::ClassElement::TSIndexSignature(_) => true,
                        _ => false,
                    })
            }
            Expression::TemplateLiteral(t) => t.expressions.is_empty(),
            Expression::Identifier(id) => !(later_effects && self.slot_of(id).is_some()),
            Expression::ParenthesizedExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSAsExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSNonNullExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSSatisfiesExpression(e) => self.is_stable(&e.expression, later_effects),
            Expression::TSTypeAssertion(e) => self.is_stable(&e.expression, later_effects),
            _ => false,
        }
    }

    /// A method value cannot itself be checkpointed. Only defer lookup on plain
    /// data, the durable context and unshadowed intrinsics. In particular an
    /// import can have an accessor even if its declared type is a plain method.
    fn data_receiver(&self, expr: &Expression<'_>) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                let sym = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id());
                sym.is_some_and(|s| self.data_receivers.contains(&s))
                    || self
                        .slot_of(id)
                        .is_some_and(|slot| self.input_slots.contains(&slot))
            }
            Expression::StaticMemberExpression(m) => self.data_receiver(&m.object),
            Expression::ComputedMemberExpression(m) => self.data_receiver(&m.object),
            Expression::ArrayExpression(arr) => arr.elements.iter().all(|element| match element {
                ArrayExpressionElement::SpreadElement(spread) => {
                    self.data_receiver(&spread.argument)
                }
                ArrayExpressionElement::Elision(_) => true,
                other => self.data_receiver(other.to_expression()),
            }),
            Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::TemplateLiteral(_)
            | Expression::AwaitExpression(_) => true,
            Expression::ObjectExpression(obj) => obj.properties.iter().all(|prop| match prop {
                ObjectPropertyKind::ObjectProperty(p) => self.data_receiver(&p.value),
                ObjectPropertyKind::SpreadProperty(p) => self.data_receiver(&p.argument),
                ObjectPropertyKind::MethodProperty(_) => false,
            }),
            _ => false,
        }
    }

    fn stable_method_receiver(&self, expr: &Expression<'_>) -> bool {
        let expr = expr.get_inner_expression();
        self.op_ctx.is_ctx_expr(expr)
            || matches!(expr, Expression::ArrayExpression(_))
            || self.data_receiver(expr)
            || matches!(expr, Expression::Identifier(id)
                if id.reference_id.get().and_then(|r| self.scoping.get_reference(r).symbol_id())
                    .is_some_and(|sym| self.array_receivers.contains(&sym)))
            || matches!(expr, Expression::Identifier(id)
                if matches!(id.name.as_str(), "Math" | "JSON" | "Object" | "Array" | "Number" | "String" | "Boolean" | "BigInt" | "Reflect")
                && id.reference_id.get().is_some_and(|r| self.scoping.get_reference(r).symbol_id().is_none()))
    }

    /// Lower an operand that runs before a later operand's suspend. `None` leaves its source
    /// text in place (see `is_stable`); otherwise it is evaluated now, into a temp slot.
    fn lower_early(
        &mut self,
        expr: &Expression<'_>,
        kind: OperandKind<'_>,
        later_effects: bool,
    ) -> Option<Lowered> {
        let awaits = self.has_durable_await(expr);
        let snapshot = matches!(
            kind,
            OperandKind::SpreadElements
                | OperandKind::SpreadProperties
                | OperandKind::ObjectKey
                | OperandKind::TemplateSubstitution
        );
        if !snapshot && !awaits && self.is_stable(expr, later_effects) {
            return None;
        }
        if kind != OperandKind::TemplateSubstitution
            && matches!(expr.get_inner_expression(), Expression::ClassExpression(_))
        {
            // No slot can hold a class, and leaving it in place would run its code late.
            self.refuse(
                "PREMIER_E105",
                expr.span(),
                "A class that runs code when it is defined cannot be held across a later `await` of a durable operation",
                "Define the class before this expression (or at module scope) and pass it by name",
            );
            return None;
        }
        let (js, used) = self.lower_expr_to_js(expr);
        let mut inner = expr;
        while let Expression::ParenthesizedExpression(p) = inner {
            inner = &p.expression;
        }
        if !snapshot
            && awaits
            && matches!(
                inner,
                Expression::AwaitExpression(_)
                    | Expression::LogicalExpression(_)
                    | Expression::ConditionalExpression(_)
            )
        {
            return Some((js, used)); // already just a read of its own temp slot
        }
        if self.scan_all(expr).2 {
            // Parked in a temp slot it would be in the checkpoint the later `await` takes.
            self.refuse(
                "PREMIER_E105",
                expr.span(),
                "A durable operation cannot be held across a later `await` of another one",
                "Await the later value into a `const` before this expression, so every operation here is created after it",
            );
            return Some((js, used));
        }
        if kind == OperandKind::Callee {
            self.refuse(
                "PREMIER_E105",
                expr.span(),
                "A computed callee cannot be held across a later `await` of a durable operation",
                "Await the argument into a `const` first, then make the call",
            );
            return Some((js, used));
        }
        // Keeping the operand itself would defer iteration, getters and conversion errors until resume.
        // Spreads copy only the container so its values still alias their original objects.
        // Live temp names are part of the replay hash. A snapshot must not resume as
        // a raw operand or a different kind of snapshot at the same slot index.
        let (prefix, js) = match kind {
            OperandKind::SpreadElements => ("spread_elements", format!("[...({js})]")),
            OperandKind::SpreadProperties => ("spread_properties", format!("{{...({js})}}")),
            // ToPropertyKey must precede the value expression, even when coercion throws.
            OperandKind::ObjectKey => {
                ("object_key", format!("Reflect.ownKeys({{[({js})]: 0}})[0]"))
            }
            // Native template conversion has the string hint and throws on symbols.
            OperandKind::TemplateSubstitution => ("template_string", format!("`${{({js})}}`")),
            _ => ("t", js),
        };
        let tmp = self.value_temp(prefix, expr.span());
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
    fn lower_operands(&mut self, ops: &[Operand<'_, '_>]) -> Vec<Replaced> {
        let scans: Vec<(usize, bool)> = ops
            .iter()
            .map(|(expr, kind)| {
                let (awaits, effects) = self.scan(expr);
                // The operation around the expression can also invoke an iterator,
                // property getter or coercion before the next operand.
                let implicit_effects = matches!(
                    kind,
                    OperandKind::SpreadElements
                        | OperandKind::SpreadProperties
                        | OperandKind::ObjectKey
                        | OperandKind::TemplateSubstitution
                        | OperandKind::ComputedMethodKey
                );
                (awaits, effects || implicit_effects)
            })
            .collect();
        let Some(last_await) = scans.iter().rposition(|s| s.0 > 0) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (i, &(expr, kind)) in ops.iter().enumerate() {
            if self.pending_comp_sites.contains_key(&expr.span()) {
                // A lifted handler is left for its descriptor to be built after the operands:
                // native closures read their captures by reference, so a later assignment in
                // the same call must still be seen by the handler.
                continue;
            }
            let lowered = if i < last_await {
                let later_effects = scans[i + 1..=last_await].iter().any(|s| s.1);
                let value = self.lower_early(expr, kind, later_effects);
                match kind {
                    OperandKind::Method(name) => {
                        // A nullish receiver throws on property access, even if the arguments
                        // would have suspended. A missing/non-callable method on a *present*
                        // receiver instead throws after its arguments have been evaluated.
                        let (receiver, used_slots) =
                            value.unwrap_or_else(|| self.rewrite(expr, Vec::new()));
                        let key = serde_json::to_string(name).unwrap();
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::ExecExpr {
                                expr_js: format!(
                                    "((v: any) => v == null && v[{key}])(({receiver}))"
                                ),
                                used_slots: used_slots.clone(),
                            });
                        Some((receiver, used_slots))
                    }
                    OperandKind::ComputedMethodKey => {
                        // Evaluate the key expression even for null, but ToPropertyKey only for
                        // a present receiver. A computed property performs that conversion once.
                        let (receiver, mut used_slots) = self.rewrite(ops[0].0, out.clone());
                        let (key, key_slots) =
                            value.unwrap_or_else(|| self.rewrite(expr, Vec::new()));
                        used_slots.extend(key_slots);
                        let slot = self.alloc_temp("key");
                        self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                            slot: slot.clone(),
                            expr_js: format!("((v: any, k: any) => v == null ? v[k] : Reflect.ownKeys({{[k]: 0}})[0])(({receiver}), ({key}))"),
                            used_slots,
                        });
                        Some((format!("$f.s.{slot}"), vec![slot]))
                    }
                    _ => value,
                }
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
        self.prepare_compensations(expr);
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
                let res_slot = self.value_temp("log", log.span);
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
                let res_slot = self.value_temp("cond", cond.span);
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
                let replaced = self.lower_operands(&[(head, OperandKind::Value)]);
                self.rewrite(expr, replaced)
            }
            _ => match operands_of(expr) {
                Some(ops) => {
                    if let Expression::CallExpression(call) = expr
                        && let Some(member) =
                            call.callee.get_inner_expression().as_member_expression()
                    {
                        if !self.stable_method_receiver(member.object())
                            && call.arguments.iter().any(|arg| {
                                self.has_durable_await(match arg {
                                    Argument::SpreadElement(spread) => &spread.argument,
                                    other => other.to_expression(),
                                })
                            })
                        {
                            self.refuse(
                                "PREMIER_E105",
                                call.callee.span(),
                                "A method lookup can run a getter before its arguments, and the resulting function cannot be kept across a durable await",
                                "Validate the receiver before the step. If lookup may safely happen later, await the argument into a const first, then call the method",
                            );
                            return ("undefined".into(), Vec::new());
                        }
                        let mut writes = MemberWriteFinder {
                            name: member.static_property_name().and_then(|n| n.as_str()),
                            found: false,
                        };
                        for arg in &call.arguments {
                            writes.visit_argument(arg);
                        }
                        if writes.found {
                            self.refuse(
                                "PREMIER_E105",
                                call.span,
                                "The arguments of this method call can replace the method before it is called, across an `await` of a durable operation",
                                "Await the argument into a `const` before the call, then make the call with that value",
                            );
                            return ("undefined".into(), Vec::new());
                        }
                    }
                    let mut replaced = self.lower_operands(&ops);
                    // A spilled shorthand `{ a }` must keep its property name: `{ a: <tmp> }`.
                    if let Expression::ObjectExpression(obj) = expr {
                        for prop in &obj.properties {
                            if let ObjectPropertyKind::ObjectProperty(p) = prop
                                && p.shorthand
                                && let Expression::Identifier(id) = &p.value
                                && let Some(r) = replaced.iter_mut().find(|r| r.0 == id.span)
                            {
                                r.1 = format!("{}: {}", id.name, r.1);
                            }
                        }
                    }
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
        let mut ops: Vec<Operand<'_, '_>> = match &assign.left {
            AssignmentTarget::AssignmentTargetIdentifier(_) => Vec::new(),
            AssignmentTarget::StaticMemberExpression(m) => vec![(&m.object, OperandKind::Value)],
            AssignmentTarget::ComputedMemberExpression(m) => {
                vec![
                    (&m.object, OperandKind::Value),
                    (&m.expression, OperandKind::Value),
                ]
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
            ops.push((&assign.right, OperandKind::Value));
            let replaced = self.lower_operands(&ops);
            return self.rewrite(expr, replaced);
        }
        // `a op= b` reads `a` before evaluating `b`, so capture the old value ahead of any
        // suspend in `b` and write `a = old op b` afterwards.
        let rhs_effects = self.scan(&assign.right).1;
        let effects: Vec<bool> = ops.iter().map(|(e, _)| self.scan(e).1).collect();
        let mut parts: Vec<Lowered> = Vec::with_capacity(ops.len());
        for (i, (operand, kind)) in ops.iter().enumerate() {
            let later_effects = rhs_effects || effects[i + 1..].contains(&true);
            let part = self.lower_early(operand, *kind, later_effects);
            parts.push(part.unwrap_or_else(|| self.rewrite(operand, Vec::new())));
        }
        let (target_js, mut used) = match (&assign.left, parts.as_slice()) {
            (AssignmentTarget::AssignmentTargetIdentifier(id), _) => match self.slot_of(id) {
                Some(slot) if self.in_cell(id) => (format!("$f.s.{slot}.v"), vec![slot]),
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
        // Assignment targets are not expression nodes in the type oracle. The
        // saved accumulator has the binding's type, including in shadowed scopes.
        let previous_span = match &assign.left {
            AssignmentTarget::AssignmentTargetIdentifier(id) => id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                .map(|symbol| self.scoping.symbol_span(symbol))
                .unwrap_or(id.span),
            target => target.span(),
        };
        let old = self.value_temp("t", previous_span);
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: old.clone(),
                expr_js: target_js.clone(),
                used_slots: used.clone(),
            });
        // Logical assignment also skips the write on its short-circuit path.
        // The captured value doubles as the expression result at the join.
        let Some(binop) = assign.operator.to_binary_operator() else {
            let cond_js = match assign.operator.as_str() {
                "&&=" => format!("$f.s.{old}"),
                "||=" => format!("!$f.s.{old}"),
                "??=" => format!("($f.s.{old} === null || $f.s.{old} === undefined)"),
                _ => return self.refuse_await(assign.span),
            };
            let rhs = self.new_block();
            let join = self.new_block();
            self.blocks[self.current_pc].term = CfgTerminator::Branch {
                cond_js,
                used_slots: vec![old.clone()],
                then_pc: rhs,
                else_pc: join,
            };
            self.current_pc = rhs;
            self.current_terminated = false;
            let (value, reads) = self.lower_expr_to_js(&assign.right);
            used.extend(reads);
            self.blocks[self.current_pc]
                .instrs
                .push(CfgInstr::BindSlot {
                    slot: old.clone(),
                    expr_js: format!("({target_js} = ({value}))"),
                    used_slots: used,
                });
            self.blocks[self.current_pc].term = CfgTerminator::Jump {
                target_pc: join,
                bump_loop: false,
            };
            self.current_pc = join;
            self.current_terminated = false;
            return (format!("$f.s.{old}"), vec![old]);
        };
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

    fn is_cell_binding(&self, id: &oxc_ast::ast::BindingIdentifier<'_>) -> bool {
        id.symbol_id
            .get()
            .is_some_and(|s| self.loops.cells.contains(&s))
    }

    fn collect_pattern_cell_slots(&self, pat: &BindingPattern<'_>, out: &mut Vec<String>) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                if let Some(sym) = id.symbol_id.get()
                    && self.loops.cells.contains(&sym)
                    && let Some(slot) = self.sym_to_slot.get(&sym)
                {
                    out.push(slot.clone());
                }
            }
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    self.collect_pattern_cell_slots(&prop.value, out);
                }
                if let Some(ref rest) = obj.rest {
                    self.collect_pattern_cell_slots(&rest.argument, out);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in &arr.elements {
                    if let Some(inner) = elem.as_binding_pattern() {
                        self.collect_pattern_cell_slots(inner, out);
                    }
                }
                if let Some(ref rest) = arr.rest {
                    self.collect_pattern_cell_slots(&rest.argument, out);
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                self.collect_pattern_cell_slots(&ap.left, out);
            }
        }
    }

    /// Let JS interleave next(), default expressions and nested getters. A separate
    /// projection step publishes the resulting lexical bindings to the durable frame.
    fn native_array_pattern(&mut self, pat: &BindingPattern<'_>, rhs_slot: &str) -> bool {
        let mut scan = NativeIteration::new(self.op_ctx);
        scan.visit_binding_pattern(pat);
        if scan.needs_cfg
            || scan
                .bindings
                .iter()
                .any(|(sym, _)| !self.sym_to_slot.contains_key(sym))
        {
            return false;
        }
        let mut collector = FreeSlotCollector {
            native_scope: Some(pat.span()),
            ..FreeSlotCollector::new(self.scoping, &self.sym_to_slot, &self.loops.cells)
        };
        collector.visit_binding_pattern(pat);
        let mut strips = Vec::new();
        TsAssertionStripper {
            source: self.source,
            strips: &mut strips,
        }
        .visit_binding_pattern(pat);
        let (pattern, mut used_slots) =
            splice_span(self.source, pat.span(), vec![], collector.hits, strips);
        used_slots.push(rhs_slot.to_owned());
        let values = scan
            .bindings
            .iter()
            .map(|(_, name)| name.as_str())
            .collect::<Vec<_>>()
            .join(",");
        let result = self.alloc_temp("arr");
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: result.clone(),
                expr_js: format!(
                    "(() => {{ let {pattern} = $f.s.{rhs_slot}; return [{values}]; }})()"
                ),
                used_slots,
            });
        for (idx, (sym, _)) in scan.bindings.into_iter().enumerate() {
            let value = format!("$f.s.{result}[{idx}]");
            self.blocks[self.current_pc]
                .instrs
                .push(CfgInstr::BindSlot {
                    slot: self.sym_to_slot[&sym].clone(),
                    expr_js: if self.loops.cells.contains(&sym) {
                        format!("{{ v: {value} }}")
                    } else {
                        value
                    },
                    used_slots: vec![result.clone()],
                });
        }
        true
    }

    fn lower_binding_pattern(&mut self, pat: &BindingPattern<'_>, rhs_slot: &str) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                let target_slot = self.declare_binding_ident(id);
                if self.is_cell_binding(id) {
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
                            slot: target_slot,
                            expr_js: format!("{{ v: $f.s.{rhs_slot} }}"),
                            used_slots: vec![rhs_slot.to_owned()],
                        });
                } else if target_slot != rhs_slot {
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
                // Empty patterns have no property read to reject a nullish source.
                // For computed keys the check must also precede key evaluation.
                if obj
                    .properties
                    .first()
                    .is_none_or(|p| p.key.as_expression().is_some())
                {
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::ExecExpr {
                            expr_js: format!("(({{}}: any) => {{}})($f.s.{rhs_slot})"),
                            used_slots: vec![rhs_slot.to_owned()],
                        });
                }
                let mut excluded_keys: Vec<String> = Vec::new();
                let mut excluded_used_slots: Vec<String> = Vec::new();
                for prop in &obj.properties {
                    let (prop_access, mut used) = match &prop.key {
                        PropertyKey::StaticIdentifier(k) => {
                            excluded_keys.push(serde_json::to_string(k.name.as_str()).unwrap());
                            (
                                format!("$f.s.{rhs_slot}.{}", k.name),
                                vec![rhs_slot.to_owned()],
                            )
                        }
                        PropertyKey::StaticStringLiteral(s) | PropertyKey::StringLiteral(s) => {
                            let lit =
                                serde_json::to_string(s.value.as_str().unwrap_or("")).unwrap();
                            excluded_keys.push(lit.clone());
                            (format!("$f.s.{rhs_slot}[{lit}]"), vec![rhs_slot.to_owned()])
                        }
                        PropertyKey::StaticNumericLiteral(n) | PropertyKey::NumericLiteral(n) => {
                            let raw = n.value.to_string();
                            excluded_keys.push(format!("String({raw})"));
                            (format!("$f.s.{rhs_slot}[{raw}]"), vec![rhs_slot.to_owned()])
                        }
                        other => {
                            if let Some(expr) = other.as_expression() {
                                let (k_js, mut k_used) = self.lower_expr_to_js(expr);
                                if obj.rest.is_some() {
                                    let key_slot = self.alloc_temp("key");
                                    self.blocks[self.current_pc]
                                        .instrs
                                        .push(CfgInstr::BindSlot {
                                            slot: key_slot.clone(),
                                            // Let JS apply ToPropertyKey exactly once, including symbols.
                                            expr_js: format!(
                                                "Reflect.ownKeys({{ [({k_js})]: 0 }})[0]"
                                            ),
                                            used_slots: k_used,
                                        });
                                    excluded_keys.push(format!("$f.s.{key_slot}"));
                                    excluded_used_slots.push(key_slot.clone());
                                    (
                                        format!("$f.s.{rhs_slot}[$f.s.{key_slot}]"),
                                        vec![rhs_slot.to_owned(), key_slot],
                                    )
                                } else {
                                    k_used.push(rhs_slot.to_owned());
                                    (format!("$f.s.{rhs_slot}[{k_js}]"), k_used)
                                }
                            } else {
                                ("undefined".into(), Vec::new())
                            }
                        }
                    };
                    used.sort();
                    used.dedup();
                    if let BindingPattern::BindingIdentifier(id) = &prop.value {
                        let slot = self.declare_binding_ident(id);
                        let expr_js = if self.is_cell_binding(id) {
                            format!("{{ v: ({prop_access}) }}")
                        } else {
                            prop_access
                        };
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot,
                                expr_js,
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
                    let mut rest_used = vec![rhs_slot.to_owned()];
                    rest_used.extend(excluded_used_slots);
                    rest_used.sort();
                    rest_used.dedup();
                    self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                        slot: rest_tmp.clone(),
                        expr_js: format!(
                            // CopyDataProperties skips excluded keys before invoking getters.
                            // Check enumerability in order as a getter can change later keys.
                            "((src: any, omit: Set<PropertyKey>) => {{ const out = {{}}; for (const k of Reflect.ownKeys(Object(src))) {{ if (!omit.has(k) && Object.prototype.propertyIsEnumerable.call(src, k)) Object.defineProperty(out, k, {{ value: src[k], enumerable: true, writable: true, configurable: true }}); }} return out; }})($f.s.{rhs_slot}, new Set<PropertyKey>([{excl}]))"
                        ),
                        used_slots: rest_used,
                    });
                    self.lower_binding_pattern(&rest.argument, &rest_tmp);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                // Let JS advance and close an iterator exactly as far as a flat
                // binding requires. Elisions skip reads and rest produces a dense array.
                // Nested/default bindings can suspend and still need the source in the frame.
                let flat = arr.elements.iter().all(|e| {
                    matches!(
                        e.as_binding_pattern(),
                        None | Some(BindingPattern::BindingIdentifier(_))
                    )
                });
                if !flat && self.native_array_pattern(pat, rhs_slot) {
                    return;
                }
                let arr_slot = self.alloc_temp("arr");
                // A default can suspend, but a generator cannot be serialized. Snapshot
                // only the requested prefix in that case, leaving ordinary arrays live
                // so a default can still mutate an element before it is read.
                let mut pattern = String::new();
                let mut values = String::new();
                for (idx, elem) in arr.elements.iter().enumerate() {
                    if elem.as_binding_pattern().is_some() {
                        let name = format!("v{idx}");
                        pattern.push_str(&name);
                        values.push_str(&name);
                    }
                    pattern.push(',');
                    values.push(',');
                }
                if arr.rest.is_some() {
                    pattern.push_str("...tail");
                    values.push_str(if flat { "tail" } else { "...tail" });
                }
                let extract = format!("(([{pattern}]: any) => [{values}])");
                let source = if flat {
                    format!("{extract}($f.s.{rhs_slot})")
                } else {
                    format!(
                        "((v: unknown) => (Array.isArray(v) ? v : {extract}(v)))($f.s.{rhs_slot})"
                    )
                };
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot: arr_slot.clone(),
                        expr_js: source,
                        used_slots: vec![rhs_slot.to_owned()],
                    });
                for (idx, elem) in arr.elements.iter().enumerate() {
                    let Some(inner) = elem.as_binding_pattern() else {
                        continue;
                    };
                    let elem_access = format!("$f.s.{arr_slot}[{idx}]");
                    if let BindingPattern::BindingIdentifier(id) = inner {
                        let slot = self.declare_binding_ident(id);
                        let expr_js = if self.is_cell_binding(id) {
                            format!("{{ v: ({elem_access}) }}")
                        } else {
                            elem_access
                        };
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot,
                                expr_js,
                                used_slots: vec![arr_slot.clone()],
                            });
                    } else {
                        let tmp = self.alloc_temp("elem");
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot: tmp.clone(),
                                expr_js: elem_access,
                                used_slots: vec![arr_slot.clone()],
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
                            expr_js: if flat {
                                format!("$f.s.{arr_slot}[{start}]")
                            } else {
                                format!("[...$f.s.{arr_slot}.slice({start})]")
                            },
                            used_slots: vec![arr_slot],
                        });
                    self.lower_binding_pattern(&rest.argument, &rest_tmp);
                }
            }
        }
    }

    /// `using` disposes at scope exit, which a frame that suspends and resumes elsewhere cannot do.
    fn refuse_using(&mut self, vd: &oxc_ast::ast::VariableDeclaration<'_>) -> bool {
        let using = matches!(
            vd.kind,
            VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing
        );
        if using {
            self.refuse(
                "PREMIER_E104",
                vd.span,
                "`using` and `await using` declarations are not supported inside a durable handler: their disposal would not survive a suspension",
                "Release the resource explicitly in `try { ... } finally { ... }`, or register the undo with `ctx.onRollback(...)`",
            );
        }
        using
    }

    fn lower_var_decl(&mut self, vd: &oxc_ast::ast::VariableDeclaration<'_>) {
        if self.refuse_using(vd) {
            return;
        }
        for decl in &vd.declarations {
            if vd.kind == VariableDeclarationKind::Const
                && let BindingPattern::BindingIdentifier(id) = &decl.id
                && let Some(sym) = id.symbol_id.get()
                && let Some(init) = &decl.init
            {
                if self.data_receiver(init) {
                    self.data_receivers.insert(sym);
                } else if matches!(init.get_inner_expression(), Expression::ArrayExpression(_)) {
                    self.array_receivers.insert(sym);
                }
            }
            let Some(ref init) = decl.init else {
                // Explicitly reset uninitialized `let x;` to `undefined` so loop iterations never
                // leak prior values; uninitialized `var x;` preserves any prior value per JS spec.
                if let BindingPattern::BindingIdentifier(id) = &decl.id {
                    let slot = self.declare_binding_ident(id);
                    if vd.kind != VariableDeclarationKind::Var {
                        let cell = id
                            .symbol_id
                            .get()
                            .is_some_and(|s| self.loops.cells.contains(&s));
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot,
                                expr_js: if cell {
                                    "{ v: undefined }"
                                } else {
                                    "undefined"
                                }
                                .into(),
                                used_slots: Vec::new(),
                            });
                    }
                }
                continue;
            };
            if let BindingPattern::BindingIdentifier(id) = &decl.id {
                let slot = self.declare_binding_ident(id);
                let sym = id.symbol_id.get();
                let cell = sym.is_some_and(|s| self.loops.cells.contains(&s));
                if sym.is_some_and(|s| self.loops.self_refs.contains(&s)) {
                    self.set_pos(decl.span);
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
                            slot: slot.clone(),
                            expr_js: "{ v: undefined }".into(),
                            used_slots: Vec::new(),
                        });
                    let (expr_js, mut used) = self.lower_expr_to_js(init);
                    used.push(slot.clone());
                    used.sort();
                    used.dedup();
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::ExecExpr {
                            expr_js: format!("$f.s.{slot}.v = ({expr_js})"),
                            used_slots: used,
                        });
                    continue;
                }
                if !cell
                    && let Expression::AwaitExpression(aw) = init
                    && let Some((kind, label)) = self.classify_suspend(&aw.argument)
                {
                    self.lower_suspend(&aw.argument, decl.span, kind, label, Some(slot));
                    continue;
                }
                let (mut expr_js, used) = self.lower_expr_to_js(init);
                if cell {
                    expr_js = format!("{{ v: ({expr_js}) }}");
                }
                self.set_pos(decl.span);
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot,
                        expr_js,
                        used_slots: used,
                    });
            } else {
                let pat_slot = self.value_temp("pat", init.span());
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

    /// End the current block by leaving for `dest`, which lies outside every control frame from
    /// `stop_idx` up. Each `finally` in between runs first, innermost first, as in JavaScript:
    /// the block is handed to the innermost one, which finishes it once its own blocks exist.
    fn lower_exit(&mut self, stop_idx: usize, dest: ExitDest, bump_loop: bool) {
        let from_pc = self.current_pc;
        if let Some(fin_idx) = self.innermost_finally_frame_above(stop_idx)
            && let ControlFrame::TryFinally { exits } = &mut self.control_stack[fin_idx]
        {
            exits.push(FinallyExit {
                from_pc,
                stop_idx,
                dest,
                bump_loop,
            });
        } else {
            self.blocks[from_pc].term = match dest {
                ExitDest::Jump(target_pc) => CfgTerminator::Jump {
                    target_pc,
                    bump_loop,
                },
                ExitDest::Return(slot) => CfgTerminator::Return {
                    expr_js: slot.as_ref().map(|s| format!("$f.s.{s}")),
                    used_slots: slot.into_iter().collect(),
                },
                ExitDest::ContinueAsNew(slot, opts_slot) => {
                    let mut used = vec![slot.clone()];
                    let opts_js = opts_slot.map(|os| {
                        used.push(os.clone());
                        format!("$f.s.{os}")
                    });
                    CfgTerminator::ContinueAsNew {
                        input_js: format!("$f.s.{slot}"),
                        opts_js,
                        used_slots: used,
                    }
                }
            };
        }
        self.current_terminated = true;
    }

    /// In a synchronous loop the JS engine owns IteratorClose, including break,
    /// return and throw. Only references outside the loop need frame slots.
    fn native_for_of(&mut self, fo: &oxc_ast::ast::ForOfStatement<'_>) -> bool {
        if fo.r#await
            || !self.pending_labels.is_empty()
            || !matches!(
                fo.left,
                oxc_ast::ast::ForStatementLeft::VariableDeclaration(_)
                    | oxc_ast::ast::ForStatementLeft::AssignmentTargetIdentifier(_)
            )
        {
            return false;
        }
        let mut scan = NativeIteration::new(self.op_ctx);
        scan.visit_for_of_statement(fo);
        if scan.needs_cfg {
            return false;
        }
        let mut collector = FreeSlotCollector {
            native_scope: Some(fo.span),
            ..FreeSlotCollector::new(self.scoping, &self.sym_to_slot, &self.loops.cells)
        };
        collector.visit_for_of_statement(fo);
        let mut strips = Vec::new();
        TsAssertionStripper {
            source: self.source,
            strips: &mut strips,
        }
        .visit_for_of_statement(fo);
        // Keep the loop counter used in later step keys identical to CFG back-edges.
        let span = fo.body.span();
        let bump = "$f.$loop = ($f.$loop || 0) + 1;";
        let mut edits = vec![
            (Span::new(span.start, span.start), "{".into(), vec![]),
            (
                Span::new(span.end, span.end),
                format!("\n;{bump}}}"),
                vec![],
            ),
        ];
        for jump in scan.continues {
            edits.push((jump, format!("{{ {bump} continue; }}"), vec![]));
        }
        let (body, used_slots) = splice_span(self.source, fo.span, edits, collector.hits, strips);
        if !scan.returns {
            self.blocks[self.current_pc]
                .instrs
                .push(CfgInstr::ExecExpr {
                    expr_js: format!("(() => {{ {body}\n}})()"),
                    used_slots,
                });
            return true;
        }
        // The private frame is an unreachable return value, so it distinguishes
        // fallthrough from an explicit `return undefined` without a user-visible tag.
        let slot = self.alloc_temp("ret");
        self.blocks[self.current_pc]
            .instrs
            .push(CfgInstr::BindSlot {
                slot: slot.clone(),
                expr_js: format!("(() => {{ {body}\nreturn $f; }})()"),
                used_slots,
            });
        let ret_pc = self.new_block();
        let next_pc = self.new_block();
        self.blocks[self.current_pc].term = CfgTerminator::Branch {
            cond_js: format!("$f.s.{slot} !== $f"),
            used_slots: vec![slot.clone()],
            then_pc: ret_pc,
            else_pc: next_pc,
        };
        self.current_pc = ret_pc;
        self.lower_exit(0, ExitDest::Return(Some(slot)), false);
        self.current_pc = next_pc;
        self.current_terminated = false;
        true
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
                // Handle simple identifier assignments `x = expr;` (with or without await on RHS)
                // as `BindSlot` so backward liveness accurately records the DEF of `x`.
                if let Expression::AssignmentExpression(assign) = &es.expression
                    && assign.operator == oxc_ast::ast::AssignmentOperator::Assign
                    && let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left
                    && !self.in_cell(id)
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
                let mut inner = &ls.body;
                while let Statement::LabeledStatement(nested) = inner {
                    inner = &nested.body;
                }
                match inner {
                    Statement::WhileStatement(_)
                    | Statement::DoWhileStatement(_)
                    | Statement::ForStatement(_)
                    | Statement::ForOfStatement(_)
                    | Statement::SwitchStatement(_) => {
                        self.pending_labels.push(lbl);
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
                let labels = std::mem::take(&mut self.pending_labels);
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
                    labels,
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
                let labels = std::mem::take(&mut self.pending_labels);
                let body_pc = self.new_block();
                let cond_pc = self.new_block();
                let exit_pc = self.new_block();

                self.blocks[self.current_pc].term = CfgTerminator::Jump {
                    target_pc: body_pc,
                    bump_loop: false,
                };
                self.control_stack.push(ControlFrame::Loop {
                    labels,
                    break_pc: exit_pc,
                    continue_pc: cond_pc,
                    // Like falling off the end of the body: the next pass is a new iteration for step keys.
                    bump_loop_on_continue: true,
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
                let labels = std::mem::take(&mut self.pending_labels);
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
                    labels,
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
                if let Some(ForStatementInit::VariableDeclaration(vd)) = &fs.init
                    && !matches!(vd.kind, oxc_ast::ast::VariableDeclarationKind::Var)
                {
                    let mut head_cells = Vec::new();
                    for decl in &vd.declarations {
                        self.collect_pattern_cell_slots(&decl.id, &mut head_cells);
                    }
                    for slot in head_cells {
                        self.blocks[self.current_pc]
                            .instrs
                            .push(CfgInstr::BindSlot {
                                slot: slot.clone(),
                                expr_js: format!("{{ v: $f.s.{slot}.v }}"),
                                used_slots: vec![slot],
                            });
                    }
                }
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
                self.set_pos(fo.span);
                if self.native_for_of(fo) { return; }
                // A loop that can suspend needs a serializable array and integer cursor.
                let labels = std::mem::take(&mut self.pending_labels);
                let items_slot = self.value_temp("it", fo.right.span());
                let idx_slot = self.alloc_temp("idx");
                let (rhs_js, rhs_used) = self.lower_expr_to_js(&fo.right);
                self.blocks[self.current_pc].instrs.push(CfgInstr::BindSlot {
                    slot: items_slot.clone(),
                    // An IIFE so the iterable expression is evaluated exactly once.
                    expr_js: format!("((v: unknown) => (Array.isArray(v) ? v : [...(v as Iterable<unknown>)]))({rhs_js})"),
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
                        self.refuse_using(vd);
                        if let Some(decl) = vd.declarations.first() {
                            self.lower_binding_pattern(&decl.id, &cur_item_slot);
                        }
                    }
                    oxc_ast::ast::ForStatementLeft::AssignmentTargetIdentifier(id) => {
                        let item_js = format!("$f.s.{cur_item_slot}");
                        let instr = match self.slot_of(id) {
                            Some(slot) if self.in_cell(id) => CfgInstr::ExecExpr {
                                expr_js: format!("$f.s.{slot}.v = {item_js}"),
                                used_slots: vec![slot, cur_item_slot],
                            },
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
                    labels,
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
                let labels = std::mem::take(&mut self.pending_labels);
                self.set_pos(sw.span);
                let disc_slot = self.value_temp("sw", sw.discriminant.span());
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
                    labels,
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
                        ControlFrame::Loop {
                            labels, break_pc, ..
                        }
                        | ControlFrame::Switch { labels, break_pc } => {
                            if target_label.is_none()
                                || target_label.is_some_and(|t| labels.iter().any(|l| l == t))
                            {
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
                    self.lower_exit(frame_idx, ExitDest::Jump(break_pc), false);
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
                            labels,
                            continue_pc,
                            bump_loop_on_continue,
                            ..
                        } => {
                            if target_label.is_none()
                                || target_label.is_some_and(|t| labels.iter().any(|l| l == t))
                            {
                                Some((idx, *continue_pc, *bump_loop_on_continue))
                            } else {
                                None
                            }
                        }
                        _ => None,
                    });
                if let Some((frame_idx, continue_pc, bump)) = found {
                    self.lower_exit(frame_idx, ExitDest::Jump(continue_pc), bump);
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
                // Set on every way into the finally except an exception or a cancellation: the
                // runtime jumps there itself and must get control back when the block ends.
                let comp_slot = ts.finalizer.as_ref().map(|_| {
                    let slot = self.alloc_temp("fin");
                    self.blocks[self.current_pc]
                        .instrs
                        .push(CfgInstr::BindSlot {
                            slot: slot.clone(),
                            expr_js: "undefined".into(),
                            used_slots: Vec::new(),
                        });
                    self.control_stack
                        .push(ControlFrame::TryFinally { exits: Vec::new() });
                    slot
                });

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
                    self.persist_points.push((cpc, handler.span, Some("catch")));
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

                let exits = match (&comp_slot, self.control_stack.last()) {
                    (Some(_), Some(ControlFrame::TryFinally { .. })) => {
                        match self.control_stack.pop() {
                            Some(ControlFrame::TryFinally { exits }) => exits,
                            _ => Vec::new(),
                        }
                    }
                    _ => Vec::new(),
                };

                // Allocate finally strictly AFTER try and catch!
                let finally_pc = if let (Some(fin), Some(slot)) = (&ts.finalizer, &comp_slot) {
                    let fpc = self.new_block();
                    self.persist_points.push((fpc, fin.span, Some("finally")));
                    self.current_pc = fpc;
                    self.current_terminated = false;
                    self.lower_stmts(&fin.body);
                    let end_fin_pc = self.current_pc;
                    if !self.current_terminated {
                        self.blocks[end_fin_pc].term = CfgTerminator::EndFinally {
                            comp_slot: slot.clone(),
                        };
                    }
                    Some((fpc, end_fin_pc, !self.current_terminated))
                } else {
                    None
                };

                // Allocate after_pc strictly AFTER try, catch, and finally!
                let after_pc = self.new_block();
                let normal_target = finally_pc.map(|(fpc, _, _)| fpc).unwrap_or(after_pc);

                for pc in [try_fallthrough_pc, catch_fallthrough_pc]
                    .into_iter()
                    .flatten()
                {
                    if let Some(slot) = &comp_slot {
                        self.blocks[pc].instrs.push(CfgInstr::BindSlot {
                            slot: slot.clone(),
                            expr_js: after_pc.to_string(),
                            used_slots: Vec::new(),
                        });
                    }
                    self.blocks[pc].term = CfgTerminator::Jump {
                        target_pc: normal_target,
                        bump_loop: false,
                    };
                }
                if let (Some((fpc, end_fin_pc, falls_out)), Some(slot)) = (finally_pc, &comp_slot)
                {
                    let mut continuations = vec![after_pc];
                    for exit in exits {
                        // What follows this finally: the destination itself, or a block (outside
                        // this try statement) that goes on to the next finally out or returns.
                        let next = self.innermost_finally_frame_above(exit.stop_idx);
                        let cont_pc = match exit.dest {
                            ExitDest::Jump(pc) if next.is_none() && !exit.bump_loop => pc,
                            dest => {
                                self.current_pc = self.new_block();
                                self.lower_exit(exit.stop_idx, dest, exit.bump_loop);
                                self.current_pc
                            }
                        };
                        self.blocks[exit.from_pc].instrs.push(CfgInstr::BindSlot {
                            slot: slot.clone(),
                            expr_js: cont_pc.to_string(),
                            used_slots: Vec::new(),
                        });
                        self.blocks[exit.from_pc].term = CfgTerminator::Jump {
                            target_pc: fpc,
                            bump_loop: false,
                        };
                        continuations.push(cont_pc);
                    }
                    if falls_out {
                        self.finally_extra_succs.insert(end_fin_pc, continuations);
                    }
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
                    catch_live: Vec::new(),
                    finally_live: Vec::new(),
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
                self.set_term_pos(th.span);
                self.blocks[self.current_pc].term = CfgTerminator::Throw {
                    expr_js,
                    used_slots: used,
                };
                self.current_terminated = true;
            }
            // Types only: nothing to run, but kept for code that names them (see `local_types`).
            Statement::EmptyStatement(_) => {}
            Statement::TSTypeAliasDeclaration(t) => self.keep_local_type(&t.id.name, stmt, false),
            Statement::TSInterfaceDeclaration(t) => self.keep_local_type(&t.id.name, stmt, true),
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

    /// A type that reads a handler value (`typeof x`) cannot leave the handler; it is dropped as before.
    fn keep_local_type(&mut self, name: &str, decl: &Statement<'_>, is_interface: bool) {
        struct TypeQuery(bool);
        impl<'a> Visit<'a> for TypeQuery {
            fn visit_ts_type_query(&mut self, _: &oxc_ast::ast::TSTypeQuery<'a>) {
                self.0 = true;
            }
        }
        let mut query = TypeQuery(false);
        query.visit_statement(decl);
        if !query.0 {
            let text = decl.span().source_text(self.source);
            self.local_types
                .push((name.to_owned(), text.to_owned(), is_interface));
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
        self.set_term_pos(span);
        if self.innermost_finally_frame_above(0).is_some() {
            // The value is fixed now; the finally blocks run before it is returned.
            let slot = expr_js.map(|expr_js| {
                let slot = self.alloc_temp("ret");
                self.blocks[self.current_pc]
                    .instrs
                    .push(CfgInstr::BindSlot {
                        slot: slot.clone(),
                        expr_js,
                        used_slots: used,
                    });
                slot
            });
            self.lower_exit(0, ExitDest::Return(slot), false);
        } else {
            self.blocks[self.current_pc].term = CfgTerminator::Return {
                expr_js,
                used_slots: used,
            };
            self.current_terminated = true;
        }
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
        // Every slot a block reads or writes, whatever the order.
        let mut touched: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        let mut succs: Vec<Vec<usize>> = vec![Vec::new(); n];
        // Exception edges: (handler pc, the catch parameter the runtime binds on the way in).
        let mut unwind: Vec<Vec<(usize, Option<usize>)>> = vec![Vec::new(); n];

        // The runtime writes a suspend's result before the resume block runs, so that block
        // starts with the slot defined: reading it there is not a use of an older value.
        let mut resume_def: FxHashMap<usize, usize> = FxHashMap::default();
        for b in &self.blocks {
            if let CfgTerminator::Suspend {
                result_slot: Some(rs),
                resume_pc,
                ..
            } = &b.term
                && let Some(&idx) = slot_to_idx.get(rs)
            {
                resume_def.insert(*resume_pc, idx);
            }
        }

        for b in &self.blocks {
            let mut blk_def: FxHashSet<usize> =
                resume_def.get(&b.pc).copied().into_iter().collect();
            let mut blk_use = FxHashSet::default();
            let mut blk_read = FxHashSet::default();
            let mut read = |used_slots: &[String], blk_def: &FxHashSet<usize>| {
                for u in used_slots {
                    if let Some(&idx) = slot_to_idx.get(u) {
                        blk_read.insert(idx);
                        if !blk_def.contains(&idx) {
                            blk_use.insert(idx);
                        }
                    }
                }
            };
            for instr in &b.instrs {
                match instr {
                    CfgInstr::BindSlot {
                        slot, used_slots, ..
                    } => {
                        read(used_slots, &blk_def);
                        if let Some(&idx) = slot_to_idx.get(slot) {
                            blk_def.insert(idx);
                        }
                    }
                    CfgInstr::ExecExpr { used_slots, .. } => read(used_slots, &blk_def),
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
                    read(used_slots, &blk_def);
                    succs[b.pc].push(*then_pc);
                    succs[b.pc].push(*else_pc);
                }
                CfgTerminator::Suspend {
                    used_slots,
                    resume_pc,
                    ..
                } => {
                    read(used_slots, &blk_def);
                    succs[b.pc].push(*resume_pc);
                }
                CfgTerminator::Return { used_slots, .. }
                | CfgTerminator::Throw { used_slots, .. }
                | CfgTerminator::ContinueAsNew { used_slots, .. } => read(used_slots, &blk_def),
                CfgTerminator::EndFinally { comp_slot } => {
                    read(std::slice::from_ref(comp_slot), &blk_def);
                    if let Some(targets) = self.finally_extra_succs.get(&b.pc) {
                        succs[b.pc].extend(targets.iter().copied());
                    }
                }
            }
            // An exception goes from `try` to catch (a cancellation: straight to finally), and
            // from `catch` to finally.
            for ex in &self.ex_table {
                if b.pc >= ex.try_start_pc && b.pc <= ex.try_end_pc {
                    if let Some(cpc) = ex.catch_pc {
                        let caught = ex.catch_slot.as_ref().and_then(|s| slot_to_idx.get(s));
                        unwind[b.pc].push((cpc, caught.copied()));
                    }
                    if let Some(fpc) = ex.finally_pc {
                        unwind[b.pc].push((fpc, None));
                    }
                } else if let (Some(cpc), Some(cend), Some(fpc)) =
                    (ex.catch_pc, ex.catch_end_pc, ex.finally_pc)
                    && b.pc >= cpc
                    && b.pc <= cend
                {
                    unwind[b.pc].push((fpc, None));
                }
            }
            blk_read.extend(&blk_def);
            touched[b.pc] = blk_read;
            uses[b.pc] = blk_use;
            defs[b.pc] = blk_def;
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
                // An exception can leave the block before any of its definitions has run, so
                // what a handler reads is live on entry whatever the block defines.
                for &(handler, caught) in &unwind[pc] {
                    for &v in &live_in[handler] {
                        if Some(v) != caught {
                            new_in.insert(v);
                            new_out.insert(v);
                        }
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

        // Liveness sees a function's read of a variable where the function is made, not where
        // it is called. So a slot a function captures is kept ("pinned") from every block that
        // uses it onwards. No function outlives a checkpoint (it cannot be stored), so the pin
        // ends at the next suspend.
        let captured: FxHashSet<usize> = self
            .captured
            .iter()
            .filter_map(|s| slot_to_idx.get(s).copied())
            .collect();
        let mut pinned_in: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        // What can be in the frame when a block starts: only that ever needs deleting.
        let mut present_in: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n];
        present_in[0].extend(self.input_slots.iter().filter_map(|s| slot_to_idx.get(s)));
        // A block first deletes what is in the frame and neither read again nor pinned. (The
        // entry block keeps the input; a resume block keeps the result it was resumed with.)
        let stays = |pc: usize, slot: usize, pinned: &FxHashSet<usize>| {
            pc == 0
                || live_in[pc].contains(&slot)
                || pinned.contains(&slot)
                || resume_def.get(&pc) == Some(&slot)
        };
        // The frame once a block has done that and run.
        let frame_after = |pc: usize, present: &FxHashSet<usize>, pinned: &FxHashSet<usize>| {
            let mut frame: FxHashSet<usize> = present
                .iter()
                .copied()
                .filter(|s| stays(pc, *s, pinned))
                .collect();
            frame.extend(&touched[pc]);
            frame
        };
        loop {
            let mut changed = false;
            for pc in 0..n {
                let frame = frame_after(pc, &present_in[pc], &pinned_in[pc]);
                let mut pins = pinned_in[pc].clone();
                pins.extend(touched[pc].intersection(&captured));
                // A suspend hands the frame to the runtime: what is dead is deleted first, except
                // what the operation's callbacks read, and the result is written before resuming.
                let parked: Option<Vec<usize>> = match &self.blocks[pc].term {
                    CfgTerminator::Suspend {
                        used_slots,
                        result_slot,
                        ..
                    } => Some(
                        used_slots
                            .iter()
                            .chain(result_slot)
                            .filter_map(|s| slot_to_idx.get(s).copied())
                            .collect(),
                    ),
                    _ => None,
                };
                for &s in &succs[pc] {
                    let before = (present_in[s].len(), pinned_in[s].len());
                    match &parked {
                        Some(kept) => {
                            present_in[s].extend(frame.intersection(&live_out[pc]));
                            present_in[s].extend(kept);
                        }
                        None => {
                            present_in[s].extend(&frame);
                            pinned_in[s].extend(&pins);
                        }
                    }
                    changed |= before != (present_in[s].len(), pinned_in[s].len());
                }
                for &(handler, caught) in &unwind[pc] {
                    let before = (present_in[handler].len(), pinned_in[handler].len());
                    present_in[handler].extend(&frame);
                    present_in[handler].extend(caught);
                    pinned_in[handler].extend(&pins);
                    changed |= before != (present_in[handler].len(), pinned_in[handler].len());
                }
            }
            if !changed {
                break;
            }
        }

        let slots_order = &self.slots_order;
        let live_at = |pc: Option<usize>| {
            let mut live: Vec<String> = pc
                .into_iter()
                .flat_map(|pc| live_in[pc].iter().map(|&i| slots_order[i].clone()))
                .collect();
            live.sort();
            live
        };
        for ex in &mut self.ex_table {
            ex.catch_live = live_at(ex.catch_pc);
            ex.finally_live = live_at(ex.finally_pc);
        }

        // PREMIER_E301 on the liveness the state machine itself uses: a binding that cannot be
        // stored must not be in the frame where the runtime checkpoints it. One diagnostic per
        // binding, at the first such point.
        let mut suspect: Vec<(usize, SymbolId, &String)> = self
            .non_storable
            .iter()
            .filter_map(|(sym, reason)| {
                let slot = slot_to_idx.get(self.sym_to_slot.get(sym)?)?;
                Some((*slot, *sym, reason))
            })
            .collect();
        suspect.sort_by_key(|(slot, ..)| *slot);
        self.persist_points.sort_by_key(|(_, span, _)| span.start);
        for (slot, sym, reason) in suspect {
            let held_at = self.persist_points.iter().find(|&&(pc, _, handler_entry)| {
                match &self.blocks[pc].term {
                    _ if handler_entry.is_some() => live_in[pc].contains(&slot),
                    // The operation's callbacks run after the frame is encoded, so what they
                    // read is in it too.
                    CfgTerminator::Suspend { used_slots, .. } => {
                        live_out[pc].contains(&slot) || used_slots.contains(&self.slots_order[slot])
                    }
                    _ => false,
                }
            });
            if let Some(&(_, span, handler_entry)) = held_at {
                let name = self.scoping.symbol_name(sym);
                let whence = match handler_entry {
                    Some(block) => format!(
                        "into a `{block}` block (the frame is checkpointed when an exception enters it)"
                    ),
                    None => "across durable suspension point".to_owned(),
                };
                self.diagnostics.push(diag(
                    self.source,
                    self.line_index,
                    "PREMIER_E301",
                    span,
                    format!("Binding `{name}` of {reason} cannot remain live {whence}"),
                    &format!(
                        "Move `{name}` inside `ctx.step(...)` or extract Storable data / `ctx.secret(...)` SecretRef before suspending"
                    ),
                ));
            }
        }

        let unstorable: FxHashSet<usize> = self
            .non_storable
            .keys()
            .filter_map(|sym| slot_to_idx.get(self.sym_to_slot.get(sym)?).copied())
            .collect();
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

            let names = |slots: &mut dyn Iterator<Item = usize>| {
                let mut names: Vec<String> = slots.map(|i| self.slots_order[i].clone()).collect();
                names.sort();
                names
            };
            let frame = frame_after(b.pc, &present_in[b.pc], &pinned_in[b.pc]);
            b.dead_in = names(
                &mut present_in[b.pc]
                    .iter()
                    .copied()
                    .filter(|s| !stays(b.pc, *s, &pinned_in[b.pc])),
            );
            // Only these terminators give the frame back to the runtime. A suspend ends every
            // function made so far (none can be stored); the value a return, `continueAsNew` or
            // pending completion hands over is read by the runtime after the block, so what a
            // getter or method in it captured stays until then (unless it cannot be stored).
            let hands_value = matches!(
                b.term,
                CfgTerminator::Return { .. }
                    | CfgTerminator::ContinueAsNew { .. }
                    | CfgTerminator::EndFinally { .. }
            );
            if hands_value || matches!(b.term, CfgTerminator::Suspend { .. }) {
                let held = |s: &usize| {
                    hands_value
                        && !unstorable.contains(s)
                        && (pinned_in[b.pc].contains(s)
                            || (touched[b.pc].contains(s) && captured.contains(s)))
                };
                b.dead_out = names(
                    &mut frame
                        .iter()
                        .copied()
                        .filter(|s| !live_out[b.pc].contains(s) && !held(s)),
                );
            }

            let (kind_str, lbl_opt) = match &b.term {
                CfgTerminator::Suspend {
                    kind,
                    label,
                    resume_pc,
                    result_slot,
                    ..
                } => {
                    let mut live_at_suspend: Vec<String> = live_in[*resume_pc]
                        .iter()
                        .map(|&i| self.slots_order[i].clone())
                        .collect();
                    live_at_suspend.sort();
                    let (label_kind, enclosing_loops) = self
                        .suspend_meta
                        .remove(&b.pc)
                        .unwrap_or((LabelKind::Explicit, Vec::new()));
                    let mut handler_pairs: Vec<(u16, String)> = self
                        .ex_table
                        .iter()
                        .filter_map(|ex| {
                            if b.pc >= ex.try_start_pc && b.pc <= ex.try_end_pc {
                                let tag = match (ex.catch_pc.is_some(), ex.finally_pc.is_some()) {
                                    (true, true) => format!("try#{}:catch+finally", ex.depth),
                                    (true, false) => format!("try#{}:catch", ex.depth),
                                    (false, true) => format!("try#{}:finally", ex.depth),
                                    (false, false) => format!("try#{}:try", ex.depth),
                                };
                                Some((ex.depth, tag))
                            } else if ex.finally_pc.is_some()
                                && ex.catch_pc.is_some_and(|c| b.pc >= c)
                                && ex.catch_end_pc.is_some_and(|ce| b.pc <= ce)
                            {
                                Some((ex.depth, format!("catch#{}:finally", ex.depth)))
                            } else {
                                None
                            }
                        })
                        .collect();
                    handler_pairs.sort_by_key(|(d, _)| *d);
                    let enclosing_handlers: Vec<String> =
                        handler_pairs.into_iter().map(|(_, h)| h).collect();
                    checkpoints.push(CheckpointMeta {
                        pc: b.pc,
                        resume_pc: *resume_pc,
                        kind: kind.clone(),
                        label: label.clone(),
                        label_kind,
                        live_slots: live_at_suspend,
                        result_slot: result_slot.clone(),
                        branch_ops: self.branch_ops.remove(&b.pc).unwrap_or_default(),
                        enclosing_loops,
                        enclosing_handlers,
                    });
                    (format!("{kind:?}"), Some(label.clone()))
                }
                CfgTerminator::Branch { .. } => ("Branch".into(), None),
                CfgTerminator::Return { .. } => ("Return".into(), None),
                CfgTerminator::Throw { .. } => ("Throw".into(), None),
                CfgTerminator::ContinueAsNew { .. } => ("ContinueAsNew".into(), None),
                CfgTerminator::EndFinally { .. } => ("EndFinally".into(), None),
                CfgTerminator::Jump { .. } => ("Jump".into(), None),
            };
            if let Some(pos) = b.term_pos.or(b.source_pos) {
                pc_map.push(PcMapEntry {
                    pc: b.pc,
                    line: pos.line + 1,
                    col_utf16: pos.col_utf16,
                    kind: kind_str,
                    label: lbl_opt,
                });
            }
        }

        let hash_blocks: Vec<_> = self
            .blocks
            .iter()
            .map(|b| (&b.pc, &b.instrs, &b.term, &b.live_in, &b.live_out))
            .collect();
        let digest = Sha256::digest(
            serde_json::to_string(&(
                &self.durable_name,
                &hash_blocks,
                &self.ex_table,
                &self.compensations,
            ))
            .unwrap()
            .as_bytes(),
        );
        let bundle_hash = format!("sha256:{}", hex::encode(digest));

        // Replay-compatibility hash: everything a stored execution is read back with, and nothing
        // else. A frame holds a pc (0, a resume pc, a catch or finally entry, or a finally
        // continuation kept in a slot) and its slots by name; a step row is keyed by pc and
        // label; a compensation row holds a handler id and its captures by name. Two builds
        // with the same hash can exchange frames, so the runtime resumes on no other.
        let mut finally_exits: Vec<(&usize, &Vec<usize>)> =
            self.finally_extra_succs.iter().collect();
        finally_exits.sort();
        let mut comp_sig: Vec<(&String, &Vec<String>)> = self
            .compensations
            .iter()
            .map(|(id, _, captures)| (id, captures))
            .collect();
        comp_sig.sort_by(|a, b| a.0.cmp(b.0));
        let mut stored_slots: FxHashSet<&str> = FxHashSet::default();
        for cp in &checkpoints {
            stored_slots.extend(cp.live_slots.iter().map(String::as_str));
            // The runtime writes the receipt into the resume slot. This definition is
            // intentionally absent from live_in, but a cold resume can still read it.
            stored_slots.extend(cp.result_slot.as_deref());
        }
        for ex in &self.ex_table {
            stored_slots.extend(ex.catch_live.iter().map(String::as_str));
            stored_slots.extend(ex.finally_live.iter().map(String::as_str));
        }
        // Match by Oxc symbol, not source spelling. Shadowed bindings and destructured
        // values can have different stored types even when their source names coincide.
        let mut slot_types = BTreeMap::new();
        for (sym, slot) in &self.sym_to_slot {
            if stored_slots.contains(slot.as_str())
                && let Ok(ty) = self
                    .oracle
                    .type_of_span(self.file_path, self.scoping.symbol_span(*sym))
                && let Some(fingerprint) = self
                    .oracle
                    .with_arena(|arena| slot_type_fingerprint(arena, ty, None, false))
            {
                slot_types.insert(slot.clone(), fingerprint);
            }
        }
        for (slot, span) in &self.stored_values {
            let input = self.param_input.as_ref() == Some(slot);
            let fields = if input {
                self.input_fields.as_ref()
            } else {
                None
            };
            if (input || stored_slots.contains(slot.as_str()))
                && !slot_types.contains_key(slot)
                && let Some(ty) = self.persisted_type(
                    *span,
                    false,
                    fields,
                    !input && self.temp_kinds.contains_key(slot),
                )
            {
                slot_types.insert(slot.clone(), ty);
            }
        }
        // A generated slot has no binding for the symbol walk above. Distinguish the
        // representation from the source type (an array snapshot and a raw value
        // can have the same source type). Without a resolved type, conservatively
        // bind the plan to this source revision instead of declaring edits safe.
        let mut temp_types = BTreeMap::new();
        let mut source_fingerprint = None;
        for (slot, &kind) in &self.temp_kinds {
            if !stored_slots.contains(slot.as_str()) || self.param_input.as_ref() == Some(slot) {
                continue;
            }
            let shape = match kind {
                "idx" | "fin" => "number".to_owned(),
                "template_string" => "string".to_owned(),
                "key" | "object_key" => "property-key".to_owned(),
                _ => slot_types.get(slot).cloned().unwrap_or_else(|| {
                    source_fingerprint
                        .get_or_insert_with(|| {
                            format!(
                                "opaque:{}",
                                hex::encode(Sha256::digest(self.source.as_bytes()))
                            )
                        })
                        .clone()
                }),
            };
            let ty = format!("{kind}:{shape}");
            temp_types.insert(slot.clone(), ty.clone());
            slot_types.insert(slot.clone(), ty);
        }
        for b in &self.blocks {
            if let CfgTerminator::Suspend { used_slots, .. } = &b.term {
                stored_slots.extend(used_slots.iter().map(String::as_str));
            }
        }
        let mut cell_slots: Vec<String> = self
            .loops
            .cells
            .iter()
            .filter_map(|sym| self.sym_to_slot.get(sym))
            .filter(|slot| stored_slots.contains(slot.as_str()))
            .cloned()
            .collect();
        cell_slots.sort();
        cell_slots.dedup();
        let replay_payload = if cell_slots.is_empty() {
            serde_json::to_string(&(
                &self.durable_name,
                &self.param_input,
                &checkpoints,
                &self.ex_table,
                &comp_sig,
                &finally_exits,
            ))
            .unwrap()
        } else {
            serde_json::to_string(&(
                &self.durable_name,
                &self.param_input,
                &checkpoints,
                &self.ex_table,
                &comp_sig,
                &finally_exits,
                &cell_slots,
            ))
            .unwrap()
        };
        let mut replay = Sha256::new();
        replay.update(replay_payload.as_bytes());
        // Keep historical hashes byte-for-byte for plans with no resolved live types.
        // Earlier typed plans can be upgraded explicitly from their old rplan or fn1.
        if !slot_types.is_empty() {
            replay.update(b"\0premier:slot-types:v1\0");
            replay.update(serde_json::to_vec(&slot_types).unwrap());
        }
        if !temp_types.is_empty() {
            replay.update(b"\0premier:generated-slots:v1\0");
            replay.update(serde_json::to_vec(&temp_types).unwrap());
        }
        if !self.rollback_types.is_empty() {
            replay.update(b"\0premier:rollback-types:v1\0");
            replay.update(serde_json::to_vec(&self.rollback_types).unwrap());
        }
        let replay_digest = replay.finalize();
        let replay_plan_hash = format!("rplan:{}", hex::encode(&replay_digest[..16]));
        // Two block-scoped types of one name cannot share one scope: both stay dropped. Interfaces
        // of one name merge, as they would in one block.
        let local_types = self
            .local_types
            .iter()
            .filter(|(n, _, _)| {
                let mut same = self.local_types.iter().filter(|(m, _, _)| m == n);
                same.clone().count() == 1 || same.all(|(_, _, interface)| *interface)
            })
            .map(|(_, text, _)| text.clone())
            .collect();

        let func = CfgFunction {
            argument_slots: None,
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
            compensations: self.compensations,
            compensation_lines: self.compensation_lines,
            cell_slots,
            slot_types,
            rollback_types: self.rollback_types,
            local_types,
            config_fields: Vec::new(),
            io_types: None,
            uses_search: self.uses_search,
            bare_on_rollback: self.bare_on_rollback,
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
    fn non_storable_binding_live_across_a_suspension_is_e301_by_liveness() {
        let e301 = |src: &str| -> Vec<String> {
            build_cfg_module("w.ts", src)
                .diagnostics
                .into_iter()
                .filter(|d| d.code == "PREMIER_E301")
                .map(|d| d.message)
                .collect()
        };
        let secret = e301(
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
                const rawSecret = new Secret("sk_live_123");
                await ctx.sleep("wait", "1m");
                return rawSecret.expose();
            });"#,
        );
        assert!(
            secret.len() == 1 && secret[0].contains("rawSecret"),
            "{secret:?}"
        );
        let wire = e301(
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
                const doubler = (x: number) => x * 2;
                const body = new ReadableStream();
                const n = await ctx.step("fetch", () => 21);
                return { out: doubler(n), stream: body };
            });"#,
        );
        assert_eq!(wire.len(), 2, "{wire:?}");
        assert!(wire[0].contains("doubler") && wire[0].contains("Function"));
        assert!(wire[1].contains("body") && wire[1].contains("ReadableStream"));

        // Dead by the suspension, or only a reference to a secret: nothing to report.
        for fine in [
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
                const doubler = (x: number) => x * 2;
                const twice = doubler(2);
                const n = await ctx.step("fetch", () => 21);
                return n + twice;
            });"#,
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
                const stripeKey = ctx.secret("STRIPE_KEY");
                await ctx.sleep("wait", "1m");
                return await ctx.step("charge", ({ secret }) => chargeApi(secret(stripeKey)));
            });"#,
        ] {
            let module = build_cfg_module("w.ts", fine);
            assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
        }
    }

    #[test]
    fn a_slot_a_function_captures_is_not_deleted_while_the_function_can_run() {
        let module = build_cfg_module(
            "w.ts",
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input) => {
                const rate = input.rate;
                const price = (n: number) => n * rate;
                let total = 0;
                if (input.n > 0) { total = price(input.n); }
                await ctx.step("x", () => 1);
                return total;
            });"#,
        );
        assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
        let f = &module.functions[0];
        // `rate` is read for the last time where `price` is made, as far as liveness can tell.
        assert!(
            f.blocks
                .iter()
                .all(|b| !b.dead_in.contains(&"rate".to_owned()))
        );
        let suspend = f
            .blocks
            .iter()
            .find(|b| matches!(b.term, CfgTerminator::Suspend { .. }))
            .unwrap();
        // It goes when the frame is handed back: no function is left that could read it.
        assert!(suspend.dead_out.contains(&"rate".to_owned()), "{suspend:?}");
    }

    #[test]
    fn misplaced_operations_reserved_names_and_computed_workflow_names_are_refused() {
        let codes = |body: &str, config: &str| -> Vec<String> {
            let src = format!(
                "export const W = premier.durable({config}, async (ctx, input) => {{\n{body}\n}});"
            );
            build_cfg_module("w.ts", &src)
                .diagnostics
                .into_iter()
                .map(|d| d.code)
                .collect()
        };
        let named = r#"{ name: "w" }"#;
        for (body, code) in [
            (r#"ctx.step("a", () => 1); return 1;"#, "PREMIER_E112"),
            (
                r#"const p = ctx.step("a", () => 1); return await p;"#,
                "PREMIER_E112",
            ),
            (
                r#"return await ctx.map(input.xs, async (x) => await ctx.step("a", () => x));"#,
                "PREMIER_E112",
            ),
            // C3: extra ops in map/all/race branches and wrapped floating callees
            (
                r#"return await ctx.map(input.xs, (x) => { const audit = ctx.step("a", () => x); return ctx.step("b", () => x); });"#,
                "PREMIER_E112",
            ),
            (
                r#"return await ctx.all([[ctx.step("a", () => 1)], ctx.step("b", () => 2)]);"#,
                "PREMIER_E112",
            ),
            (
                r#"return await ctx.all([ctx.step("a", () => 1), keep(ctx.step("b", () => 2))]);"#,
                "PREMIER_E112",
            ),
            (
                r#"return await ctx.all(input.xs.reduce((acc, x) => { acc.push(ctx.step("a", () => x)); return acc; }, []));"#,
                "PREMIER_E112",
            ),
            (
                r#"(ctx as any).step("a", () => 1); return 1;"#,
                "PREMIER_E112",
            ),
            (r#"ctx!.step("a", () => 1); return 1;"#, "PREMIER_E112"),
            (r#"(ctx.step)("a", () => 1); return 1;"#, "PREMIER_E112"),
            (r#"ctx["step"]("a", () => 1); return 1;"#, "PREMIER_E112"),
            (
                r#"(ctx satisfies any).step("a", () => 1); return 1;"#,
                "PREMIER_E112",
            ),
            // C7: forward reference in loop body
            (
                r#"for (const x of input.xs) { const run = () => twice(x); const twice = (n) => n * 2; run(); } return 1;"#,
                "PREMIER_E113",
            ),
            ("const $ret = 1; return $ret;", "PREMIER_E114"),
            // C6: `$f` at any depth and `$c` inside a compensation stay refused
            (
                r#"return await ctx.step("a", () => { const $f = 1; return $f; });"#,
                "PREMIER_E114",
            ),
            (
                r#"const tag = 1; await ctx.step("a", { run: () => 1, compensate: ($c) => tag + $c }); return 1;"#,
                "PREMIER_E114",
            ),
        ] {
            assert!(codes(body, named).iter().any(|c| c == code), "{body}");
        }
        // C7: forward-ref E113 says `declared later`, not `changes`.
        let fwd_diags = build_cfg_module(
            "w.ts",
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input) => {
                for (const x of input.xs) { const run = () => twice(x); const twice = (n) => n * 2; run(); }
                return 1;
            });"#,
        )
        .diagnostics;
        assert!(
            fwd_diags.iter().any(|d| d.code == "PREMIER_E113"
                && d.message.contains("declared later")
                && !d.message.contains("changes")),
            "{fwd_diags:?}"
        );
        assert_eq!(codes("return 1;", "{ name: NAME }"), ["PREMIER_E104"]);
        assert_eq!(codes("return 1;", "CONFIG"), ["PREMIER_E104"]);
        // C5: TS wrappers around a literal workflow name or config object are accepted.
        for cfg in [
            r#"{ name: "w" as const }"#,
            r#"{ name: ("w") }"#,
            r#"{ name: "w" } as any"#,
            r#"{ name: "w" } satisfies { name: string }"#,
            r#"{ name: "w" }!"#,
        ] {
            assert_eq!(codes("return 1;", cfg), [] as [&str; 0], "{cfg}");
        }
        for fine in [
            r#"return await ctx.all([ctx.step("a", () => 1), ctx.step("b", () => 2)]);"#,
            r#"return ctx.step("a", () => 1);"#,
            r#"const f = []; for (const x of input.xs) { let y = x; y += 1; f.push(() => y); } return f.length;"#,
            // C2: reassigned for..of binding now uses a cell and compiles cleanly.
            r#"const f = []; for (let x of input.xs) { x += 1; f.push(() => x); } return f.length;"#,
            // C6: private reserved-looking names in nested callbacks (except $f and compensation $c) are allowed.
            r#"return await ctx.step("a", () => { const $arg = 1; const $op = 2; const $c = 3; return $arg + $op + $c; });"#,
        ] {
            assert_eq!(codes(fine, named), [] as [&str; 0], "{fine}");
        }
    }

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
    fn replay_compatibility_is_safe_only_when_a_stored_frame_reads_back_the_same() {
        let build = |body: &str| -> CfgFunction {
            let src = format!(
                r#"export const Wf = premier.durable({{ name: "compat" }}, async (ctx, req) => {{ {body} }});"#
            );
            let module = build_cfg_module("w.ts", &src);
            assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
            module.functions[0].clone()
        };
        let changes = |old: &CfgFunction, new: &CfgFunction| -> Vec<String> {
            match compare_replay_compatibility(old, new) {
                ReplayCompatVerdict::Safe => Vec::new(),
                ReplayCompatVerdict::BreakingReplay { changes } => {
                    assert!(!changes.is_empty());
                    changes
                }
            }
        };
        let v1 = build(
            r#"const a = await ctx.step("one", () => 1);
               const b = await ctx.step("two", () => a + 1);
               return b;"#,
        );

        // Only what runs between checkpoints changed: the same frames fit.
        let body_only = build(
            r#"const a = await ctx.step("one", () => 100);
               const b = await ctx.step("two", () => a + 2);
               return b * 2;"#,
        );
        assert_ne!(v1.bundle_hash, body_only.bundle_hash);
        assert_eq!(changes(&v1, &body_only), Vec::<String>::new());

        // A frame stores its slots by name, so the old frame's `a` is not the new build's `firstVal`.
        let renamed = build(
            r#"const firstVal = await ctx.step("one", () => 1);
               const b = await ctx.step("two", () => firstVal + 1);
               return b;"#,
        );
        let diff = changes(&v1, &renamed);
        assert!(
            diff.iter()
                .any(|c| c.contains("`one`") && c.contains("firstVal")),
            "{diff:?}"
        );

        let inserted = build(
            r#"const a = await ctx.step("one", () => 1);
               await ctx.step("audit", () => a);
               const b = await ctx.step("two", () => a + 1);
               return b;"#,
        );
        let diff = changes(&v1, &inserted);
        assert!(diff.iter().any(|c| c.contains("`audit`")), "{diff:?}");

        // Same labels, same slots, other pcs: a pure branch before a checkpoint moves it.
        let moved = build(
            r#"const a = await ctx.step("one", () => 1);
               if (a > 5) { log(a); }
               const b = await ctx.step("two", () => a + 1);
               return b;"#,
        );
        assert!(!changes(&v1, &moved).is_empty());

        let reordered = build(
            r#"const b = await ctx.step("two", () => 2);
               const a = await ctx.step("one", () => b + 1);
               return a;"#,
        );
        assert!(!changes(&v1, &reordered).is_empty());

        // A just-started execution holds only its input, under the input slot's name.
        let input_a = build(r#"await ctx.sleep("s", "1m"); return 1;"#);
        let input_b = build(r#"await ctx.sleep("s", "1m"); return req;"#);
        assert_eq!(changes(&input_a, &input_a.clone()), Vec::<String>::new());
        assert!(!changes(&input_a, &input_b).is_empty());

        // A compensation row stores a handler id and its captures by name.
        let comp = |handler: &str| -> CfgFunction {
            build(&format!(
                r#"const a = await ctx.step("one", () => 1);
                   await ctx.step("hold", {{ run: () => 2, compensate: {handler} }});
                   await ctx.sleep("s", "1m");
                   return a;"#
            ))
        };
        let c1 = comp("(h) => undo(h, a)");
        assert_ne!(
            c1.bundle_hash,
            comp("(h) => undoAgain(a, h)").bundle_hash,
            "other compensation code is another bundle"
        );
        assert_eq!(
            changes(&c1, &comp("(h) => undoAgain(a, h)")),
            Vec::<String>::new()
        );
        let diff = changes(&c1, &comp("(h) => undo(h)"));
        assert!(
            diff.iter().any(|c| c.contains("compensate:hold")),
            "{diff:?}"
        );
        let diff = changes(&c1, &comp("\"registered-by-name\""));
        assert!(
            diff.iter().any(|c| c.contains("compensate:hold")),
            "{diff:?}"
        );

        // Where a throw resumes is part of the frame's meaning too.
        let tried = build(
            r#"let a = 0;
               try { a = await ctx.step("one", () => 1); } catch (e) { a = -1; }
               return a;"#,
        );
        let tried_finally = build(
            r#"let a = 0;
               try { a = await ctx.step("one", () => 1); } catch (e) { a = -1; } finally { log(a); }
               return a;"#,
        );
        assert!(!changes(&tried, &tried_finally).is_empty());

        // A fan-out is one checkpoint, but its branches' step rows are stored as each commits,
        // keyed by branch position and label: a turn cut short there re-reads them by those.
        let group = |ops: &str| -> CfgFunction {
            build(&format!(
                "const r = await ctx.all([{ops}]); await ctx.sleep(\"s\", \"1m\"); return r;"
            ))
        };
        let g1 = group(r#"ctx.step("a", () => 1), ctx.step("b", () => 2)"#);
        assert_eq!(
            changes(
                &g1,
                &group(r#"ctx.step("a", () => 10), ctx.step("b", () => 20)"#)
            ),
            Vec::<String>::new()
        );
        for other in [
            r#"ctx.step("b", () => 2), ctx.step("a", () => 1)"#,
            r#"ctx.step("a", () => 1), ctx.step("b2", () => 2)"#,
            r#"ctx.step("a", () => 1), ctx.step("b", () => 2), ctx.step("c", () => 3)"#,
        ] {
            let diff = changes(&g1, &group(other));
            assert!(diff.iter().any(|c| c.contains("step(\"a\")")), "{diff:?}");
        }

        // C1: flipping a loop variable between plain value and `{ v }` cell changes the replay hash.
        let plain_loop = build(
            r#"for (const item of req.items) {
                let attempts = 0;
                await ctx.sleep("wait", "1m");
                attempts += 1;
                await ctx.step("charge", () => charge(item));
                log(attempts);
            }"#,
        );
        let cell_loop = build(
            r#"for (const item of req.items) {
                let attempts = 0;
                await ctx.sleep("wait", "1m");
                attempts += 1;
                await ctx.step("charge", () => charge(item, attempts));
                log(attempts);
            }"#,
        );
        assert_ne!(plain_loop.replay_plan_hash, cell_loop.replay_plan_hash);
        let cell_diff = changes(&plain_loop, &cell_loop);
        assert!(
            cell_diff.iter().any(|c| c.contains("attempts")),
            "{cell_diff:?}"
        );
    }

    #[test]
    fn do_while_continue_bumps_loop_counter_and_stacked_labels_work() {
        let src = r#"
        export const W = premier.durable({ name: "dw" }, async (ctx) => {
            let i = 0;
            a: b: do {
                await ctx.step("s", () => i);
                i = i + 1;
                if (i < 2) continue a;
            } while (i < 3);
            return i;
        });
        "#;
        let m = build_cfg_module("dw.ts", src);
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let f = &m.functions[0];
        let bump_jumps = f
            .blocks
            .iter()
            .filter(|b| {
                matches!(
                    b.term,
                    CfgTerminator::Jump {
                        bump_loop: true,
                        ..
                    }
                )
            })
            .count();
        assert!(
            bump_jumps >= 2,
            "both normal fallthrough and `continue a` in do..while must set bump_loop: true (found {bump_jumps})"
        );
    }

    #[test]
    fn compensate_lifted_with_sibling_await_string_key_and_capture_collision() {
        let src = r#"
        export const W = premier.durable({ name: "comp_sib" }, async (ctx, a: number) => {
            const r1 = await ctx.step("hold", {
                run: () => 1,
                timeout: await ctx.step("cfg", () => 5),
                compensate: (h) => undo(h, a),
            });
            const r2 = await ctx.step("hold2", {
                "compensate": (h) => undo2(h, a),
                run: () => 2,
                timeout: await ctx.step("cfg2", () => 6),
            });
            return r1 + r2;
        });
        "#;
        let m = build_cfg_module("comp_sib.ts", src);
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let f = &m.functions[0];
        assert_eq!(
            f.compensations.len(),
            2,
            "comps={:?}\nblocks={:?}",
            f.compensations,
            f.blocks
        );
        let step_ops: Vec<&str> = f
            .blocks
            .iter()
            .filter_map(|b| match &b.term {
                CfgTerminator::Suspend { op_expr_js, .. } => Some(op_expr_js.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            step_ops
                .iter()
                .any(|s| s.contains("\"$handler\": \"compensate:hold\"")
                    || s.contains("$handler: \"compensate:hold\"")),
            "compensate descriptor must not be dropped by splice: {step_ops:?}"
        );
        assert!(
            step_ops
                .iter()
                .any(|s| s.contains("$handler: \"compensate:hold2\"")),
            "string-keyed compensate must be lifted too: {step_ops:?}"
        );

        // Capture name collision between a deduplicated handler slot (`x$1`) and a callback param (`x$1`)
        let col_src = r#"
        export const W = premier.durable({ name: "cap_col" }, async (ctx, items: number[]) => {
            const x = 1;
            {
                const x = 2;
                await ctx.map(items, (x$1) =>
                    ctx.step("s", {
                        run: () => x + x$1,
                        compensate: () => undo(x, x$1),
                    })
                );
            }
            return x;
        });
        "#;
        let cm = build_cfg_module("cap_col.ts", col_src);
        assert!(cm.diagnostics.is_empty(), "{:?}", cm.diagnostics);
        let cf = &cm.functions[0];
        assert_eq!(cf.compensations.len(), 1);
        assert_eq!(
            cf.compensations[0].2.len(),
            2,
            "both handler slot and callback param must be distinct captures: {:?}",
            cf.compensations[0]
        );
        assert!(
            cf.compensations[0].1.contains("$c.x$1") && cf.compensations[0].1.contains("$c.x$1$1"),
            "distinct capture keys expected in lifted compensation: {}",
            cf.compensations[0].1
        );
    }

    #[test]
    fn reserved_idents_duplicate_names_and_non_const_durable_rejected() {
        let res_src = r#"
        export const W = premier.durable({ name: "res" }, async (ctx, $f) => {
            const $c = 1;
            return $f + $c;
        });
        "#;
        let m1 = build_cfg_module("res.ts", res_src);
        assert!(
            m1.diagnostics.iter().any(|d| d.code == "PREMIER_E114"),
            "expected E114 for compiler-reserved bindings: {:?}",
            m1.diagnostics
        );

        let dup_src = r#"
        export const A = premier.durable({ name: "same" }, async (ctx) => 1);
        export const B = premier.durable({ name: "same" }, async (ctx) => 2);
        "#;
        let m2 = build_cfg_module("dup.ts", dup_src);
        assert!(
            m2.diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E104" && d.message.contains("Duplicate")),
            "expected duplicate durable_name diagnostic: {:?}",
            m2.diagnostics
        );

        let let_src = r#"
        export let A = premier.durable({ name: "nonconst" }, async (ctx) => 1);
        "#;
        let m3 = build_cfg_module("let.ts", let_src);
        assert!(
            m3.diagnostics
                .iter()
                .any(|d| d.code == "PREMIER_E104" && d.message.contains("const")),
            "expected non-const diagnostic: {:?}",
            m3.diagnostics
        );
    }

    #[test]
    fn plain_assignment_liveness_var_uninit_destructuring_eval_order_ts_strip_and_continue_as_new()
    {
        // Plain assignment `s = "ok"` kills prior `new Secret(...)` so `s` is NOT live across sleep
        let assign_src = r#"
        export const W = premier.durable({ name: "assign_live" }, async (ctx) => {
            let s: any = new Secret("sk_live");
            await ctx.sleep("w", "1s");
            s = "safe";
            return s;
        });
        "#;
        let m_assign = build_cfg_module("assign.ts", assign_src);
        assert!(
            m_assign.diagnostics.is_empty(),
            "overwriting dead Secret via plain assignment must kill liveness before sleep: {:?}",
            m_assign.diagnostics
        );

        // Uninitialized `var x;` does NOT overwrite `x = 1` with `undefined`
        let var_src = r#"
        export const W = premier.durable({ name: "var_uninit" }, async (ctx) => {
            var x = 1;
            var x;
            return x;
        });
        "#;
        let m_var = build_cfg_module("var.ts", var_src);
        assert!(m_var.diagnostics.is_empty(), "{:?}", m_var.diagnostics);
        let has_undef_reset = m_var.functions[0].blocks.iter().any(|b| {
            b.instrs.iter().any(|i| {
                matches!(i, CfgInstr::BindSlot { slot, expr_js, .. } if slot == "x" && expr_js == "undefined")
            })
        });
        assert!(
            !has_undef_reset,
            "uninitialized `var x;` must not reset x to undefined"
        );

        // ArrayPattern follows native iterator consumption; ObjectPattern rest tracks computed keys
        let arr_src = r#"
        export const W = premier.durable({ name: "arr" }, async (ctx, input: any) => {
            const [h, ...t] = "abc";
            return { h, t };
        });
        "#;
        let m_arr = build_cfg_module("arr.ts", arr_src);
        assert!(m_arr.diagnostics.is_empty(), "{:?}", m_arr.diagnostics);
        let arr_dump: String = m_arr.functions[0]
            .blocks
            .iter()
            .flat_map(|b| b.instrs.iter())
            .map(|i| format!("{i:?}"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            arr_dump.contains("[v0,...tail]") && arr_dump.contains("[v0,tail]"),
            "ArrayPattern must use iterator bindings for the head and rest: {arr_dump}"
        );
        // Dynamic computed-key destructuring lowers rest exclusions in IR while ADR-0017 repo_checks flags PREMIER_E507
        let destr_src = r#"
        export const W = premier.durable({ name: "destr" }, async (ctx, input: any) => {
            const { obj, k } = input;
            const { [k]: picked, ...rest } = obj;
            return { picked, rest };
        });
        "#;
        let m_destr = build_cfg_module("destr.ts", destr_src);
        assert!(
            m_destr.diagnostics.iter().all(|d| d.code == "PREMIER_E507"),
            "{:?}",
            m_destr.diagnostics
        );
        let instr_dump: String = m_destr.functions[0]
            .blocks
            .iter()
            .flat_map(|b| b.instrs.iter())
            .map(|i| format!("{i:?}"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            instr_dump.contains("Reflect.ownKeys(")
                && instr_dump.contains("new Set<PropertyKey>([$f.s.$__key_"),
            "ObjectPattern rest must exclude evaluated computed keys: {instr_dump}"
        );

        // StaticMemberExpression not deferred across await, and `delete` marks effects
        let eval_src = r#"
        export const W = premier.durable({ name: "eval" }, async (ctx, obj: any) => {
            const a = obj.x + (await ctx.step("s", () => 1));
            const b = (obj) + ((delete obj.x), await ctx.step("s2", () => 2));
            return [a, b];
        });
        "#;
        let m_eval = build_cfg_module("eval.ts", eval_src);
        assert!(m_eval.diagnostics.is_empty(), "{:?}", m_eval.diagnostics);
        // `obj.x` must be spilled into a temp slot BEFORE the first suspend block!
        let b0_instrs = format!("{:?}", m_eval.functions[0].blocks[0].instrs);
        assert!(
            b0_instrs.contains("$f.s.obj.x"),
            "obj.x must be evaluated before the await: {b0_instrs}"
        );

        // TsAssertionStripper: space for `x!in obj` & `x!instanceof Foo`, plus `satisfies` & `<T>x`
        let ts_src = r#"
        export const W = premier.durable({ name: "ts_strip" }, async (ctx, input: any) => {
            const x = input.x;
            const obj = input.obj;
            const a = x!in obj;
            const b = x!instanceof Object;
            const c = x satisfies number;
            const d = <number>x;
            return [a, b, c, d];
        });
        "#;
        let m_ts = build_cfg_module("ts_strip.ts", ts_src);
        assert!(m_ts.diagnostics.is_empty(), "{:?}", m_ts.diagnostics);
        let ts_dump = format!("{:?}", m_ts.functions[0].blocks);
        assert!(ts_dump.contains("$f.s.x in $f.s.obj"), "{ts_dump}");
        assert!(ts_dump.contains("$f.s.x instanceof Object"), "{ts_dump}");
        assert!(!ts_dump.contains("satisfies"), "{ts_dump}");
        assert!(!ts_dump.contains("<number>"), "{ts_dump}");

        // `continueAsNew` inside `try/finally` routes through `finally`!
        let can_src = r#"
        export const W = premier.durable({ name: "can_fin" }, async (ctx, n: number) => {
            try {
                await ctx.continueAsNew(n + 1);
            } finally {
                await ctx.step("cleanup", () => "ok");
            }
        });
        "#;
        let m_can = build_cfg_module("can_fin.ts", can_src);
        assert!(m_can.diagnostics.is_empty(), "{:?}", m_can.diagnostics);
        let f_can = &m_can.functions[0];
        assert!(
            f_can
                .blocks
                .iter()
                .any(|b| matches!(b.term, CfgTerminator::ContinueAsNew { .. })),
            "ContinueAsNew terminator must exist after finally"
        );
        // The try block itself must jump to finally (not directly terminate with ContinueAsNew)
        let try_region = &f_can.ex_table[0];
        let fin_pc = try_region.finally_pc.expect("finally pc");
        assert!(
            f_can.blocks[try_region.try_start_pc..=try_region.try_end_pc]
                .iter()
                .any(|b| matches!(b.term, CfgTerminator::Jump { target_pc, .. } if target_pc == fin_pc)),
            "continueAsNew inside try/finally must jump to finally first"
        );
    }

    #[test]
    fn replay_fingerprints_inferred_step_and_mutation_results() {
        let build = |op: &str| {
            let source = format!(
                r#"export const W = premier.durable({{ name: "quote" }}, async (ctx) => {{
                    const price = await ctx.{op};
                    await ctx.sleep("hold", "1h");
                    return price;
                }});"#
            );
            let m = build_cfg_module("typed.ts", &source);
            assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
            m.functions.into_iter().next().unwrap().replay_plan_hash
        };
        assert_eq!(
            build("step('quote', () => 1)"),
            build("step('quote', () => 99)")
        );
        assert_ne!(
            build("step('quote', () => 1)"),
            build("step('quote', () => '1')")
        );
        assert_ne!(
            build("step('quote', { run: async () => { return 1; } })"),
            build("step('quote', { run: async () => { return '1'; } })")
        );
        assert_ne!(
            build("mutate('quote', (db) => Number(db.get('SELECT price FROM prices')?.price))"),
            build("mutate('quote', (db) => String(db.get('SELECT price FROM prices')?.price))")
        );
    }

    #[test]
    fn replay_checks_live_slot_types_by_symbol_across_recursive_aliases() {
        let build = |prefix: &str, ty: &str, unused: &str| {
            let source = format!(
                r#"{prefix}
                interface Node {{ value: {ty}; next?: Node }}
                export const W = premier.durable({{ name: "typed" }}, async (ctx, input: Node) => {{
                    const tmp = {unused};
                    const stored = input;
                    await ctx.sleep("hold", "1h");
                    return stored.value;
                }});"#
            );
            let m = build_cfg_module("typed.ts", &source);
            assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
            m.functions.into_iter().next().unwrap()
        };
        let a = build("", "number", "0");
        let b = build("type Unrelated = { a: string };", "number", "'unused'");
        let c = build("", "string", "0");
        assert_eq!(a.slot_types.keys().collect::<Vec<_>>(), ["input", "stored"]);
        assert_eq!(a.replay_plan_hash, b.replay_plan_hash);
        assert_ne!(a.replay_plan_hash, c.replay_plan_hash);
        assert_ne!(a.function_hash(), c.function_hash());
        let ReplayCompatVerdict::BreakingReplay { changes } = compare_replay_compatibility(&a, &c)
        else {
            panic!("a stored number cannot be read back as a string");
        };
        assert!(
            changes
                .iter()
                .any(|s| s.contains("stored type of slot `stored`"))
        );
    }

    #[test]
    fn bundle_hash_and_replay_plan_hash_ignore_comments_quotes_and_comp_order() {
        let v1 = build_cfg_module(
            "a.ts",
            r#"export const W = premier.durable({ name: "h" }, async (ctx) => {
                const r = await ctx.all([ctx.step("a", () => 1), ctx.step("b", () => 2)]);
                return r;
            });"#,
        );
        let v2 = build_cfg_module(
            "a.ts",
            r#"// Leading comment
            export const W = premier.durable({ name: "h" }, async (ctx) => {
                // Another comment

                const r = await ctx.all([ctx.step('a', () => 1), ctx.step('b', () => 2)]);
                return r;
            });"#,
        );
        assert!(v1.diagnostics.is_empty() && v2.diagnostics.is_empty());
        assert_eq!(
            v1.functions[0].replay_plan_hash, v2.functions[0].replay_plan_hash,
            "comments, blank lines, and quote style must not change replay_plan_hash"
        );

        let c1 = build_cfg_module(
            "b.ts",
            r#"export const W = premier.durable({ name: "hb" }, async (ctx) => {
                const x = await ctx.step("s", () => 1);
                return x;
            });"#,
        );
        let c2 = build_cfg_module(
            "b.ts",
            r#"// Added comment and blank lines


            export const W = premier.durable({ name: "hb" }, async (ctx) => {
                const x = await ctx.step("s", () => 1);
                return x;
            });"#,
        );
        assert_eq!(
            c1.functions[0].bundle_hash, c2.functions[0].bundle_hash,
            "adding comments/blank lines must keep bundle_hash identical"
        );
    }

    fn codes_of(body: &str) -> Vec<String> {
        let src = format!(
            "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
        );
        build_cfg_module("w.ts", &src)
            .diagnostics
            .into_iter()
            .map(|d| d.code)
            .collect()
    }

    #[test]
    fn using_continue_as_new_in_a_group_and_a_replaceable_method_are_refused() {
        for (body, code) in [
            ("using r = input.res; return 1;", "PREMIER_E104"),
            ("await using r = input.res; return 1;", "PREMIER_E104"),
            (
                "for (using r of input.rs) { await ctx.sleep(\"s\", \"1s\"); } return 1;",
                "PREMIER_E104",
            ),
            (
                r#"return await ctx.all([ctx.step("a", () => 1), ctx.continueAsNew(input)]);"#,
                "PREMIER_E110",
            ),
            (
                r#"const o = input.o; return o.m(((o.m = input.f), await ctx.step("s", () => 1)));"#,
                "PREMIER_E105",
            ),
        ] {
            assert!(
                codes_of(body).contains(&code.to_owned()),
                "{body}: {:?}",
                codes_of(body)
            );
        }
        // An argument that does not touch the method keeps working.
        assert!(
            codes_of(
                r#"const xs: number[] = []; xs.push(await ctx.step("s", () => 1)); return xs;"#
            )
            .is_empty()
        );
    }

    #[test]
    fn method_replacement_is_found_in_patterns_and_iifes_but_not_in_callbacks_or_counters() {
        let e105 = |body: &str| codes_of(body).iter().any(|c| c == "PREMIER_E105");
        for body in [
            r#"const o = input.o; return o.m(([o.m] = [input.f], await ctx.step("s", () => 1)));"#,
            r#"const o = input.o; return o.m((({ f: o.m } = input), await ctx.step("s", () => 1)));"#,
            r#"const o = input.o; return o.m((o[input.k] = input.f, await ctx.step("s", () => 1)));"#,
            r#"const o = input.o; return o.m((() => { o.m = input.f; })(), await ctx.step("s", () => 1));"#,
            r#"const o = input.o; return o.m(o.m++, await ctx.step("s", () => 1));"#,
        ] {
            assert!(e105(body), "{body}: {:?}", codes_of(body));
        }
        for body in [
            r#"const xs: number[] = []; const counts = [0]; xs.push(counts[0]++, await ctx.step("s", () => 1)); return xs;"#,
            r#"const xs: number[] = []; const m: any = {}; const k = input.k; xs.push(await ctx.step("s", () => { m[k] = 1; return 1; })); return xs;"#,
            r#"const xs: any[] = []; xs.push(await ctx.step("s", function () { xs.push = input.f; return 1; })); return xs;"#,
        ] {
            assert!(!e105(body), "{body}: {:?}", codes_of(body));
        }
    }

    #[test]
    fn continue_as_new_in_a_group_is_refused_and_branch_waits_are_allowed() {
        for body in [
            r#"return await ctx.all([ctx.step("a", () => 1), ctx["continueAsNew"](input)]);"#,
            r#"return await ctx.race([ctx.step("a", () => 1), (ctx).continueAsNew(input)]);"#,
            r#"return await ctx.allSettled([ctx.step("a", () => 1), ctx.continueAsNew(input)]);"#,
            r#"return await ctx.any([ctx.step("a", () => 1), ctx.continueAsNew(input)]);"#,
        ] {
            assert!(
                codes_of(body).contains(&"PREMIER_E110".to_owned()),
                "{body}: {:?}",
                codes_of(body)
            );
        }
        // ADR-0014: durable sleep and waitEvent inside combinators lower cleanly via durable child fibers.
        for body in [
            r#"return await ctx.all([ctx.step("a", () => 1), ctx.sleep("z", "1s")]);"#,
            r#"return await ctx.race([ctx.waitEvent("ev", "approved"), ctx.sleep("timeout", "7d")]);"#,
            r#"return await ctx.allSettled([ctx.step("a", () => 1), ctx.sleep("z", "1s")]);"#,
            r#"return await ctx.any([ctx.step("a", () => 1), ctx.waitEvent("b", "ready")]);"#,
        ] {
            assert!(
                codes_of(body).is_empty(),
                "expected branch wait to compile cleanly: {body}: {:?}",
                codes_of(body)
            );
        }
    }

    #[test]
    fn local_types_keep_typeof_lookalikes_and_merged_interfaces() {
        let types = |body: &str| {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
            );
            let m = build_cfg_module("w.ts", &src);
            assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
            m.functions[0].local_types.clone()
        };
        let kept = types(
            r#"type Ev = { typeofEvent: string }; type Kind = "typeof"; const x = input.x; type T = typeof x;
            interface Foo { a: number } interface Foo { b: string }
            const f: Foo = { a: 1, b: "b" }; const e: Ev = { typeofEvent: "k" }; const k: Kind = "typeof";
            return [f, e, k, await ctx.step("s", () => 1)];"#,
        );
        assert_eq!(kept.len(), 4, "{kept:?}");
        assert!(kept.iter().all(|t| !t.contains("type T")), "{kept:?}");
        // Two aliases of one name in different blocks still cannot share a scope.
        let dup = types(
            r#"if (input.a) { type R = number; const r: R = 1; } else { type R = string; const r: R = ""; }
            return await ctx.step("s", () => 1);"#,
        );
        assert!(dup.is_empty(), "{dup:?}");
    }

    #[test]
    fn a_shadowed_ctx_or_local_durable_generate_is_not_a_durable_operation() {
        let module = build_cfg_module(
            "w.ts",
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
                const a = input.xs.map((ctx: any) => ctx.step("x", 1));
                let b = 0;
                { const ctx = { sleep: (n: number) => n + 1 }; b = ctx.sleep(1); }
                const durableGenerate = (_c: any, l: string) => l;
                const g = durableGenerate({ fake: 1 }, "x");
                return [a, b, g, await ctx.step("real", () => 2)];
            });"#,
        );
        assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
        let labels: Vec<_> = module.functions[0]
            .checkpoints
            .iter()
            .map(|c| c.label.clone())
            .collect();
        assert_eq!(labels, ["real"]);
        // Passing real `ctx` to a local `durableGenerate` MUST be rejected with PREMIER_E203 (ctx escape).
        let escaped = build_cfg_module(
            "w_escape.ts",
            r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
                const durableGenerate = (_c: any, l: string) => l;
                return durableGenerate(ctx, "x");
            });"#,
        );
        assert!(
            escaped.diagnostics.iter().any(|d| d.code == "PREMIER_E203"),
            "expected PREMIER_E203 for passing real ctx to local durableGenerate: {:?}",
            escaped.diagnostics
        );
    }

    #[test]
    fn spilled_shorthand_and_computed_method_keys_keep_their_order() {
        let module = build_cfg_module(
            "w.ts",
            r#"export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
                let a = 1;
                let i = 0;
                const o = { a, b: (a = 2) + (await ctx.step("s", () => 3)) };
                // Objects with methods cannot be stored (E301), so only their keys outlive a suspend.
                const p = { [String(++i)]() { return 1; }, b: await ctx.step("t", () => i) };
                const pk = Object.keys(p);
                const q = { [await ctx.step("k", () => "key")]() { return 2; } };
                const qk = Object.keys(q);
                type Local = { n: number };
                interface Shape { k: string }
                const xs: Local[] = [];
                return [o, pk, qk, xs];
            });"#,
        );
        assert!(module.diagnostics.is_empty(), "{:?}", module.diagnostics);
        let f = &module.functions[0];
        let dump = format!("{f}");
        // `a` is read before `b` assigns it, and keeps its property name.
        assert!(dump.contains("{ a: $f.s.$__t_1, b:"), "{dump}");
        assert!(dump.contains("Reflect.ownKeys("), "{dump}");
        assert!(
            dump.contains("[$f.s.$__object_key_4]() { return 1; }"),
            "{dump}"
        );
        assert!(dump.contains("[$f.s.$__t_6]() { return 2; }"), "{dump}");
        assert_eq!(
            f.local_types,
            [
                "type Local = { n: number };",
                "interface Shape { k: string }"
            ]
        );
    }

    fn module_of(body: &str) -> CfgModule {
        build_cfg_module(
            "w.ts",
            &format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input: any) => {{\n{body}\n}});"
            ),
        )
    }

    fn instrs_and_terms(f: &CfgFunction) -> String {
        f.blocks
            .iter()
            .map(|b| format!("{:?}\n{:?}", b.instrs, b.term))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn ts_assertions_in_callbacks_are_kept_and_stripped_ones_leave_valid_tokens() {
        let m = module_of(
            r#"const n = 1!.toString();
            const d = input.a-<number>-input.b;
            const p = input.a+<number>+input.b;
            const k = await ctx.step("s", (sc: unknown) => (sc as { attempt: number }).attempt);
            const o = await ctx.step("o", () => ({ get v() { return input.a as number; }, m() { return input.b!; } }).v);
            const c = await ctx.step("c", { run: () => 1, compensate: (r: unknown) => undo(r as number) });
            const xs = await ctx.map(input.xs, (x: unknown) => ctx.step("m", () => (x as string).length));
            return [n, d, p, k, o, c, xs];"#,
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let f = &m.functions[0];
        let dump = instrs_and_terms(f);
        // `1.toString()` and `a--b` would be a syntax error and a decrement.
        assert!(dump.contains("\"1 .toString()\""), "{dump}");
        assert!(dump.contains("$f.s.input.a- -$f.s.input.b"), "{dump}");
        assert!(dump.contains("$f.s.input.a+ +$f.s.input.b"), "{dump}");
        // Callbacks keep the assertions their typed parameters need.
        assert!(
            dump.contains("(sc as { attempt: number }).attempt"),
            "{dump}"
        );
        assert!(dump.contains("return $f.s.input.a as number;"), "{dump}");
        assert!(dump.contains("return $f.s.input.b!;"), "{dump}");
        assert!(dump.contains("(x as string).length"), "{dump}");
        assert!(
            f.compensations[0].1.contains("undo(r as number)"),
            "{:?}",
            f.compensations
        );
    }

    #[test]
    fn durable_config_keys_are_carried_or_refused_and_io_types_are_kept() {
        let m = build_cfg_module(
            "w.ts",
            r#"const BASE = {};
            export const W = premier.durable({ ...BASE, name: "w", jurisdiction: "eu" }, async (ctx, input: { a: number }): Promise<string> => {
                return await ctx.step("s", () => String(input.a));
            });"#,
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let f = &m.functions[0];
        assert_eq!(
            f.config_fields,
            [
                ("...".to_owned(), "BASE".to_owned()),
                ("name".to_owned(), "\"w\"".to_owned()),
                ("jurisdiction".to_owned(), "\"eu\"".to_owned())
            ]
        );
        assert_eq!(
            f.io_types,
            Some((
                "{ a: number }".to_owned(),
                "Awaited<Promise<string>>".to_owned()
            ))
        );
        // A name-only config adds nothing.
        let plain = module_of("return 1;");
        assert!(plain.functions[0].config_fields.is_empty());

        let refused = |config: &str| -> Vec<PremierDiagnostic> {
            build_cfg_module(
                "w.ts",
                &format!("export const W = premier.durable({config}, async (ctx) => 1);"),
            )
            .diagnostics
        };
        for (config, key) in [
            (r#"{ name: "w", retries: 3 }"#, "`retries`"),
            (r#"{ name: "w", [KEY]: 3 }"#, "a computed key"),
            (r#"{ name: "w", get version() { return 1; } }"#, "`version`"),
        ] {
            let d = refused(config);
            assert!(
                d.iter()
                    .any(|d| d.code == "PREMIER_E104" && d.message.contains(key)),
                "{config}: {d:?}"
            );
        }
        // A generic handler's types cannot be named outside it; a local type would shadow the module's.
        let generic = build_cfg_module(
            "w.ts",
            "export const W = premier.durable({ name: \"w\" }, async <T,>(ctx, input: T): Promise<T> => input);",
        );
        assert_eq!(generic.functions[0].io_types, None);
        let shadowed = build_cfg_module(
            "w.ts",
            "type Row = { a: number };\nexport const W = premier.durable({ name: \"w\" }, async (ctx, input: Row) => { type Row = string; const r: Row = \"x\"; return r; });",
        );
        assert_eq!(shadowed.functions[0].io_types, None);
    }

    #[test]
    fn only_step_callbacks_are_step_scope_so_label_and_options_errors_are_reported() {
        let codes = codes_of(r#"return await ctx.step(String(Date.now()), () => 1);"#);
        assert!(codes.contains(&"PREMIER_E243".to_owned()), "{codes:?}");
        let codes = codes_of(r#"return await ctx.step(await fetch("https://x"), () => 1);"#);
        assert!(
            codes.contains(&"PREMIER_E221".to_owned())
                && codes.contains(&"PREMIER_E101".to_owned()),
            "{codes:?}"
        );
        assert!(!codes.contains(&"PREMIER_E109".to_owned()), "{codes:?}");
        let codes = codes_of(
            r#"return await ctx.step("s", { run: () => Date.now(), retry: { maxAttempts: Math.random() } });"#,
        );
        assert_eq!(
            codes,
            ["PREMIER_E243"],
            "only `retry` runs outside the step"
        );
        let codes = codes_of(r#"ctx.onRollback("r", () => Date.now(), Math.random()); return 1;"#);
        assert_eq!(
            codes,
            ["PREMIER_E243"],
            "only the args run outside the rollback"
        );
        // The callbacks themselves still run as step code.
        assert!(
            codes_of(r#"return await ctx.step("s", { run() { return Date.now(); } });"#).is_empty()
        );
    }

    #[test]
    fn a_getter_or_method_keeps_its_captures_until_the_returned_value_is_read() {
        let m = module_of(
            r#"const x = input.a;
            const o = { get v() { return x; }, m() { return x; } };
            return o;"#,
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let ret = m.functions[0]
            .blocks
            .iter()
            .find(|b| matches!(b.term, CfgTerminator::Return { .. }))
            .unwrap();
        assert!(!ret.dead_out.contains(&"x".to_owned()), "{ret:?}");
        // Across a suspension such an object is a function, not data.
        let codes = codes_of(
            r#"const o = { get v() { return 1; } }; await ctx.sleep("z", 1); return o.v;"#,
        );
        assert_eq!(codes, ["PREMIER_E301"]);
        let codes = codes_of(
            r#"const o = { m() { return 1; } }; return await ctx.step("s", () => o.m());"#,
        );
        assert_eq!(codes, ["PREMIER_E301"]);
    }

    #[test]
    fn classes_wrapped_ops_and_compensation_captures_keep_native_order() {
        let codes =
            codes_of(r#"return keep(class extends Base {}, await ctx.step("a", () => 1));"#);
        assert_eq!(codes, ["PREMIER_E105"]);
        let codes =
            codes_of(r#"return keep(class { static n = log(); }, await ctx.step("a", () => 1));"#);
        assert_eq!(codes, ["PREMIER_E105"]);
        assert!(
            codes_of(r#"return keep(class { m() {} }, await ctx.step("a", () => 1));"#).is_empty()
        );

        // Wrapped in parentheses and TypeScript, an operation is still one, for every pass.
        let m = module_of(
            r#"const r = await (ctx.step("a", () => 1) as Promise<number>);
            const q = await (ctx.step("b", () => 2))!;
            const s = await (<Promise<number>>ctx.step("c", () => 3));
            return r + q + s;"#,
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let labels: Vec<_> = m.functions[0]
            .checkpoints
            .iter()
            .map(|c| c.label.as_str())
            .collect();
        assert_eq!(labels, ["a", "b", "c"]);
        assert!(
            codes_of(r#"await (ctx.continueAsNew(input) as Promise<never>); return 1;"#).is_empty()
        );

        // A native rollback closure reads `x` by reference, so it must see `x = 2` from the
        // same call: its captures are taken after the operands, not before them.
        let m = module_of(
            r#"let x = input.a;
            ctx.onRollback("r", () => undo(x), (x = 2, await ctx.step("a", () => 1)));
            return x;"#,
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let dump = instrs_and_terms(&m.functions[0]);
        let captured = dump.find("$captures: { x: $f.s.x }").expect(&dump);
        let assigned = dump.find("$f.s.x = 2").expect(&dump);
        assert!(assigned < captured, "{dump}");
    }

    #[test]
    fn typed_loop_and_accumulator_resolve_every_saved_temp() {
        let m = build_cfg_module(
            "w.ts",
            r#"
            export const Batch = premier.durable({ name: "deploy-batch" }, async (ctx, req: { xs: number[] }) => {
              let total = 0;
              for (const i of req.xs) { total += await ctx.step(`item-${i}`, () => i * 2); }
              return total;
            });
        "#,
        );
        let slots = &m.functions[0].slot_types;
        assert!(
            !slots.values().any(|shape| shape.contains("opaque:")),
            "{slots:?}"
        );
    }

    #[test]
    fn generated_iterator_and_early_operand_track_element_shape() {
        let build = |body: &str| {
            let m = module_of(body);
            assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
            m.functions.into_iter().next().unwrap()
        };
        for (kind, body) in [
            (
                "$__it_",
                r#"for (const item of VALUES) { await ctx.waitEvent("go", "go"); }"#,
            ),
            (
                "$__t_",
                r#"return [VALUES, await ctx.waitEvent("go", "go")];"#,
            ),
        ] {
            let numbers = build(&body.replace("VALUES", "[12, 34]"));
            let strings = build(&body.replace("VALUES", r#"["12", "34"]"#));
            let (slot, shape) = numbers
                .slot_types
                .iter()
                .find(|(k, _)| k.starts_with(kind))
                .unwrap();
            assert!(!shape.contains("opaque:"), "{slot} should resolve: {shape}");
            assert_ne!(Some(shape), strings.slot_types.get(slot));
            assert_ne!(numbers.replay_plan_hash, strings.replay_plan_hash);
        }
        let opaque = build(
            r#"for (const x of (input.values as unknown[])) { await ctx.waitEvent("go", "go"); }"#,
        );
        assert!(
            opaque
                .slot_types
                .iter()
                .any(|(slot, shape)| { slot.starts_with("$__it_") && shape.contains("opaque:") }),
            "{:?}",
            opaque.slot_types
        );
    }

    #[test]
    fn template_labels_are_checkpoint_labels_and_their_text_is_in_the_replay_plan() {
        let hash = |label: &str| {
            module_of(&format!(
                "for (const i of [1, 2]) {{ await ctx.step({label}, () => i); }} return 1;"
            ))
            .functions[0]
                .replay_plan_hash
                .clone()
        };
        let m = module_of(r#"return await ctx.step(`charge`, () => 1);"#);
        assert_eq!(m.functions[0].checkpoints[0].label, "charge");
        assert_eq!(hash("`charge`"), hash("\"charge\""));
        assert_ne!(hash("`v1-${i}`"), hash("`v2-${i}`"));
        assert_eq!(
            hash("`v1-${i}`"),
            hash("`v1-${i + 0}`"),
            "only the fixed text counts"
        );
        let m = module_of(
            r#"for (const i of input.xs) { await ctx.step(`v1-${i}`, () => i); } return 1;"#,
        );
        assert_eq!(m.functions[0].checkpoints[0].label, "v1-${…}");
    }

    #[test]
    fn pc_map_points_at_the_terminator_not_the_first_statement_of_its_block() {
        let m = module_of(
            "const a = 1;\nconst b = 2;\nawait ctx.sleep(\"z\", 1);\nif (input.bad) throw new Error(\"x\");\nreturn a + b;",
        );
        assert!(m.diagnostics.is_empty(), "{:?}", m.diagnostics);
        let f = &m.functions[0];
        let line_of = |kind: &str| -> Vec<u32> {
            f.pc_map
                .iter()
                .filter(|e| e.kind == kind)
                .map(|e| e.line)
                .collect()
        };
        // Lines are 1-based and the handler starts on line 1.
        assert_eq!(line_of("Sleep"), [4]);
        assert_eq!(line_of("Throw"), [5]);
        assert_eq!(line_of("Return"), [6]);
        // A resume block that only returns has an entry of its own.
        let m = module_of("const a = 1;\nreturn await ctx.step(\"s\", () => a);");
        let kinds: Vec<_> = m.functions[0]
            .pc_map
            .iter()
            .map(|e| (e.kind.as_str(), e.line))
            .collect();
        assert_eq!(kinds, [("Step", 3), ("Return", 3)]);
    }

    #[test]
    fn premier_schema_lowers_recursive_dag_durable_body_and_fails_closed_on_unresolved() {
        // 1. Recursive Tree emits `defs` + `$d0` ref (never degrades to `{k:"unknown"}`).
        let tree_src = r#"
interface Tree { val: number; kids: Tree[]; }
export const TreeSchema = premier.schema<Tree>();
"#;
        let tree_mod = build_cfg_module("tree.ts", tree_src);
        assert!(
            tree_mod.diagnostics.is_empty(),
            "{:?}",
            tree_mod.diagnostics
        );
        let passthrough_js = &tree_mod.passthrough[1].1;
        assert!(
            passthrough_js.contains(r#""k":"ref""#),
            "expected recursive ref: {passthrough_js}"
        );
        assert!(
            passthrough_js.contains(r#""defs":{"$d0""#),
            "expected defs table: {passthrough_js}"
        );

        // 2. Shared diamond DAG (20 levels) lowers in linear time without exponential blowup.
        let mut diamond = String::from("interface L0 { x: string; }\n");
        for i in 1..=20 {
            diamond.push_str(&format!(
                "interface L{i} {{ a: L{}; b: L{}; }}\n",
                i - 1,
                i - 1
            ));
        }
        diamond.push_str("export const D = premier.schema<L20>();\n");
        let t0 = std::time::Instant::now();
        let d_mod = build_cfg_module("diamond.ts", &diamond);
        assert!(d_mod.diagnostics.is_empty(), "{:?}", d_mod.diagnostics);
        assert!(
            t0.elapsed().as_millis() < 500,
            "diamond lowering took {:?}",
            t0.elapsed()
        );

        // 3. `premier.schema<T>()` inside a durable body (both variable init and inline `waitEvent` option) is lowered.
        let durable_src = r#"
interface Ev { ok: boolean; }
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const s = premier.schema<Ev>();
  const ev = await ctx.waitEvent("go", { schema: premier.schema<Ev>() });
  return { s, ev };
});
"#;
        let d2 = build_cfg_module("durable_schema.ts", durable_src);
        assert!(d2.diagnostics.is_empty(), "{:?}", d2.diagnostics);
        let rendered = instrs_and_terms(&d2.functions[0]);
        assert!(
            rendered.matches(r#"\"k\":\"object\""#).count() >= 2,
            "expected both durable-body premier.schema<Ev>() calls lowered, got:\n{rendered}"
        );

        // 4. Unresolved / unsupported / Secret types MUST fail closed with PREMIER_E301 (never emit accept-all unknown).
        for bad in [
            "export const S = premier.schema<DoesNotExist>();",
            "export const S = premier.schema<ReturnType<() => number>>();",
            "export const S = premier.schema<Secret<string>>();",
        ] {
            let m = build_cfg_module("bad.ts", bad);
            assert!(
                m.diagnostics.iter().any(|d| d.code == "PREMIER_E301"),
                "expected PREMIER_E301 for `{bad}`, got {:?}",
                m.diagnostics
            );
        }
    }

    #[test]
    fn tracks_uses_search_and_bare_on_rollback_metadata() {
        let src = r#"
declare const index: { search(q: string): number };
declare function getLabel(): string;

export const clean = premier.durable({ name: "clean" }, async (ctx, n: number) => {
  ctx.onRollback("ok", () => {});
  return await ctx.step("a", () => index.search("q") + n);
});

export const shadowedCtx = premier.durable({ name: "shadowedCtx" }, async (ctx, n: number) => {
  return await ctx.step("a", () => {
    const helper = (ctx: { search(q: string): number; onRollback(s: string): void }) => {
      ctx.onRollback("inner");
      return ctx.search("q");
    };
    return helper({ search: () => n, onRollback: () => {} });
  });
});

export const directSearch = premier.durable({ name: "directSearch" }, async (ctx, q: string) =>
  ctx.search("find", { index: "docs", query: q, limit: 3 }),
);

export const renamedCtxSearch = premier.durable({ name: "renamedCtxSearch" }, async (c, q: string) => {
  return await c.search("find", { index: "docs", query: q, limit: 5 });
});

const searchHelper = premier.durable.fn("searchHelper", async (ctx, q: string) =>
  ctx.search("find", { index: "docs", query: q, limit: 3 }),
);

export const bareRollbacks = premier.durable({ name: "bareRollbacks" }, async (ctx, x: string) => {
  ctx.onRollback("plain");
  ctx.onRollback(`tmpl-${x}`);
  ctx.onRollback(getLabel());
  ctx.onRollback("undef", undefined);
  ctx.onRollback("nul", null as any);
  ctx.onRollback("has-fn", () => {});
  return await ctx.step("a", () => x);
});
"#;
        let m = build_cfg_module("meta_ops.ts", src);
        assert!(
            m.diagnostics.is_empty(),
            "unexpected diagnostics: {:?}",
            m.diagnostics
        );
        let by_name = |name: &str| {
            m.functions
                .iter()
                .find(|f| f.durable_name == name)
                .unwrap_or_else(|| panic!("missing function {name}"))
        };

        let clean = by_name("clean");
        assert!(!clean.uses_search);
        assert!(clean.bare_on_rollback.is_empty());

        let shadowed = by_name("shadowedCtx");
        assert!(!shadowed.uses_search);
        assert!(shadowed.bare_on_rollback.is_empty());

        assert!(by_name("directSearch").uses_search);
        assert!(by_name("renamedCtxSearch").uses_search);
        assert!(by_name("searchHelper").uses_search);

        let bare = by_name("bareRollbacks");
        assert!(!bare.uses_search);
        assert_eq!(
            bare.bare_on_rollback,
            vec![
                "\"plain\"",
                "`tmpl-${x}`",
                "getLabel()",
                "\"undef\"",
                "\"nul\"",
            ]
        );
    }
}
