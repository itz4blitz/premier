// SPDX-License-Identifier: MIT OR Apache-2.0
//! Static dispatch metadata and a guarded evaluator for pure terminal steps.
//! The normal state machine remains authoritative for ordinary callbacks.

use oxc_allocator::Allocator;
use oxc_ast::AstKind;
use oxc_ast::ast::{BinaryOperator, Expression, ObjectPropertyKind, PropertyKey, Statement};
use oxc_ast_visit::Visit;
use oxc_parser::Parser;
use oxc_span::SourceType;
use premier_ir::{CfgFunction, CfgInstr, CfgTerminator, SuspendKind};
use std::fmt::Write as _;

// Only decoded frame data reaches this function. Do not invoke accessors, follow
// prototypes or let an operator coerce an object (e.g. via valueOf).
const READ: &str = r#"      function read(o: any, k: string, leaf = true): any {
        if (!o || typeof o !== "object") throw 0;
        const p = Object.getPrototypeOf(o);
        if (p !== Object.prototype && p !== null) throw 0;
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (!d || !Object.hasOwn(d, "value")) throw 0;
        const v = d.value;
        if (leaf && v !== null && typeof v !== "number" && typeof v !== "string" && typeof v !== "boolean") throw 0;
        return v;
      }
"#;

pub(super) fn emit(f: &CfgFunction, out: &mut String) {
    if f.argument_slots.is_some()
        || !f.compensations.is_empty()
        || !f.cell_slots.is_empty()
        || !f.ex_table.is_empty()
    {
        return;
    }
    let first = first_step(f);
    if let Some((label, pc)) = first {
        let _ = writeln!(
            out,
            "  firstStep: Object.freeze({{ label: {}, pc: {pc} }}),",
            quote(label)
        );
    }
    let mut dispatch = String::new();
    let mut guarded = String::new();
    let mut ordinary = Vec::new();
    let mut pure_captures = Vec::new();
    let mut any = false;
    for prior in &f.checkpoints {
        if !matches!(prior.kind, SuspendKind::WaitEvent | SuspendKind::Step) {
            continue;
        }
        let Some(step) = f.blocks.get(prior.resume_pc) else {
            continue;
        };
        let CfgTerminator::Suspend {
            kind: SuspendKind::Step,
            label,
            op_expr_js,
            used_slots,
            result_slot,
            resume_pc,
        } = &step.term
        else {
            continue;
        };
        let Some(ret) = f.blocks.get(*resume_pc) else {
            continue;
        };
        let alloc = Allocator::default();
        let Ok(op) = Parser::new(&alloc, op_expr_js, SourceType::ts()).parse_expression() else {
            continue;
        };
        let Some(argument) = step_argument(&op, &f.param_ctx, label) else {
            continue;
        };
        // A guarded update still runs in the ordinary switch. Only reserve
        // an intent if the runtime proves the assignment cannot call user
        // code or throw on these decoded operands. Keep old runtimes on
        // their generic path by using a separate descriptor. The runtime
        // passes the intrinsics so imports can't shadow them in the check.
        if !step
            .instrs
            .iter()
            .all(|i| matches!(i, CfgInstr::NullSlots(_)))
        {
            if matches!(argument, StepArgument::Plain(_))
                && prior.kind == SuspendKind::WaitEvent
                && let (Some(event), Some(result)) = (&prior.result_slot, result_slot)
                && ret.instrs.is_empty()
                && matches!(&ret.term, CfgTerminator::Return { expr_js: Some(js), .. } if js == &format!("$f.s.{result}"))
                && ret.dead_out.contains(result)
                && let Some((target, field)) = numeric_update(step, event)
            {
                // The guard only describes the switch on the frozen export.
                let name = &f.export_name;
                let param = if name == "step" { "$step" } else { "step" };
                let _ = writeln!(
                    guarded,
                    r#"    {}: Object.freeze({{ label: {}, pc: {resume_pc}, eventSlot: {input}, resultSlot: {},
      isOriginalStep({param}: unknown): boolean {{ return {param} === {name}.step; }},
      check(s: Record<string, any>, get: (o: any, k: string) => PropertyDescriptor | undefined, finite: (n: unknown) => boolean): boolean {{
        const target = get(s, {});
        const value = get(get(s, {input})?.value ?? {{}}, {})?.value;
        return !!target?.writable && typeof target.value === "number" && typeof value === "number" && finite(target.value + value);
      }}
    }}),"#,
                    prior.resume_pc,
                    quote(label),
                    quote(result),
                    quote(target),
                    field,
                    input = quote(event)
                );
            }
            continue;
        }
        // Awaiting a step for its effect only still requires an intent and
        // receipt. Preserve null on either side instead of inventing a slot.
        let _ = writeln!(
            dispatch,
            "    {}: Object.freeze({{ label: {}, pc: {resume_pc}, eventSlot: {}, resultSlot: {} }}),",
            prior.resume_pc,
            quote(label),
            serde_json::to_string(&prior.result_slot).unwrap(),
            serde_json::to_string(result_slot).unwrap(),
        );
        // Literal retries can reserve an intent, but the ordinary switch
        // must construct the options and let the driver apply the policy.
        let StepArgument::Plain(callback) = argument else {
            continue;
        };
        // The terminal evaluator needs both the event and the returned value.
        let (Some(input), Some(result)) = (&prior.result_slot, result_slot) else {
            continue;
        };
        // Match exactly what the switch would persist. The intermediate frame
        // has no deletions, and the return block leaves an empty frame.
        if prior.kind != SuspendKind::WaitEvent
            || !step.instrs.is_empty()
            || !step.dead_in.is_empty()
            || step.dead_out.iter().any(|s| !used_slots.contains(s))
            || !ret.instrs.is_empty()
            || !matches!(&ret.term, CfgTerminator::Return { expr_js: Some(js), .. } if js == &format!("$f.s.{result}"))
            || !ret.dead_out.contains(result)
            || used_slots
                .iter()
                .any(|s| s != result && !ret.dead_in.contains(s))
        {
            continue;
        }
        // The ordinary driver still invokes the original switch and callback.
        // It can supply a step-only context if the callback cannot observe it.
        let expr = if independent_of_context(callback, &f.param_ctx) {
            ordinary.push(prior.resume_pc);
            let zero_arg = matches!(callback, Expression::ArrowFunctionExpression(a)
                if !a.r#async && a.params.items.is_empty() && a.params.rest.is_none());
            let expr = evaluator(callback);
            let flags = (zero_arg as u8) | ((expr.is_some() as u8) << 1);
            if flags != 0 {
                pure_captures.push((prior.resume_pc, flags));
            }
            expr
        } else {
            evaluator(callback)
        };
        let Some(expr) = expr else {
            continue;
        };
        if !any {
            out.push_str("  terminalSteps: Object.freeze({\n");
            any = true;
        }
        let _ = writeln!(
            out,
            "    {}: Object.freeze({{ label: {}, pc: {resume_pc}, resultSlot: {}, eventSlot: {}, cleared: Object.freeze({}), run(s: Record<string, any>): unknown {{",
            prior.resume_pc,
            quote(label),
            quote(result),
            quote(input),
            serde_json::to_string(&ret.dead_in).unwrap()
        );
        if !used_slots.is_empty() {
            out.push_str(READ);
        }
        let _ = writeln!(out, "      return {expr};\n    }} }}),");
    }
    if any {
        out.push_str("  }),\n");
    }
    if !guarded.is_empty() {
        out.push_str("  guardedDispatchSteps: Object.freeze({\n");
        out.push_str(&guarded);
        out.push_str("  }),\n");
    }
    if first.is_some() || !dispatch.is_empty() {
        // A spread can keep every label but replace the reducer. Bind all
        // static sites to the original switch with one check per workflow.
        let name = &f.export_name;
        let param = if name == "step" { "$step" } else { "step" };
        let _ = writeln!(
            out,
            "  isOriginalStep({param}: unknown): boolean {{ return {param} === {name}.step; }},"
        );
    }
    if !dispatch.is_empty() {
        out.push_str("  dispatchSteps: Object.freeze({\n");
        out.push_str(&dispatch);
        out.push_str("  }),\n");
    }
    if !ordinary.is_empty() {
        // Compare with the original frozen export, never the receiver. A
        // spread overriding step must still execute its wrapper normally.
        let name = &f.export_name;
        let func = if name == "fn" { "$fn" } else { "fn" };
        let pc = if name == "pc" { "$pc" } else { "pc" };
        let sites = ordinary
            .iter()
            .map(|site| format!("{pc} === {site}"))
            .collect::<Vec<_>>()
            .join(" || ");
        let _ = writeln!(
            out,
            "  ordinaryTailV1({func}: unknown, {pc}: number): boolean {{ return {func} === {name}.step && ({sites}); }},"
        );
    }
    if !pure_captures.is_empty() {
        let name = &f.export_name;
        let func = if name == "fn" { "$fn" } else { "fn" };
        let pc = if name == "pc" { "$pc" } else { "pc" };
        let arms = pure_captures
            .iter()
            .rev()
            .fold(String::from("0"), |acc, (site, flags)| {
                format!("{pc} === {site} ? {flags} : {acc}")
            });
        let _ = writeln!(
            out,
            "  pureTailCapturesV1({func}: unknown, {pc}: number): number {{ return {func} === {name}.step ? ({arms}) : 0; }},"
        );
    }
}

// Inspect defaults and nested functions too. After slot rewriting we have
// syntax, not symbol identities, so even a shadowed reference disqualifies.
fn independent_of_context(callback: &Expression<'_>, ctx: &str) -> bool {
    struct Scan<'s> {
        ctx: &'s str,
        found: bool,
    }
    impl<'a> Visit<'a> for Scan<'_> {
        fn enter_node(&mut self, kind: AstKind<'a>) {
            self.found |= match kind {
                AstKind::IdentifierReference(id) => {
                    id.name == self.ctx || matches!(id.name.as_str(), "eval" | "arguments")
                }
                AstKind::ThisExpression(_) | AstKind::Super(_) | AstKind::NewTarget(_) => true,
                _ => false,
            };
        }
    }
    let mut scan = Scan { ctx, found: false };
    scan.visit_expression(callback);
    !scan.found
}

// Starting a workflow can reserve this intent before running the switch.
// The stored input must already be the exact frame the callback will see.
fn first_step(f: &CfgFunction) -> Option<(&str, usize)> {
    let entry = f.blocks.first()?;
    let CfgTerminator::Suspend {
        kind: SuspendKind::Step,
        label,
        op_expr_js,
        used_slots,
        resume_pc,
        ..
    } = &entry.term
    else {
        return None;
    };
    if entry.pc != 0
        || !entry.instrs.is_empty()
        || !entry.dead_in.is_empty()
        || entry.dead_out.iter().any(|s| !used_slots.contains(s))
        || label.is_empty()
    {
        return None;
    }
    let alloc = Allocator::default();
    let op = Parser::new(&alloc, op_expr_js, SourceType::ts())
        .parse_expression()
        .ok()?;
    step_argument(&op, &f.param_ctx, label)?;
    Some((label, *resume_pc))
}

// Match exactly one update of a live accumulator from a static event
// field. Compare rewritten ASTs so imports and computed paths cannot pass.
fn numeric_update<'a>(step: &'a premier_ir::CfgBlock, event: &str) -> Option<(&'a str, String)> {
    let [
        CfgInstr::BindSlot {
            slot,
            expr_js,
            used_slots,
        },
    ] = step.instrs.as_slice()
    else {
        return None;
    };
    if event == slot
        || step.dead_in.iter().any(|s| s == slot || s == event)
        || !used_slots.contains(slot)
        || !used_slots.iter().any(|s| s == event)
    {
        return None;
    }
    let alloc = Allocator::default();
    let expr = Parser::new(&alloc, expr_js, SourceType::ts())
        .parse_expression()
        .ok()?;
    let Expression::BinaryExpression(add) = expr.get_inner_expression() else {
        return None;
    };
    let Expression::StaticMemberExpression(field) = add.right.get_inner_expression() else {
        return None;
    };
    if add.operator != BinaryOperator::Addition
        || field.optional
        || !slot_ref(&add.left, slot)
        || !slot_ref(&field.object, event)
    {
        return None;
    }
    Some((slot, key(field.property.name.as_str())?))
}

fn slot_ref(expr: &Expression<'_>, name: &str) -> bool {
    matches!(expr.get_inner_expression(), Expression::StaticMemberExpression(m)
        if !m.optional && m.property.name == name
            && matches!(&m.object, Expression::StaticMemberExpression(base)
                if !base.optional && base.property.name == "s"
                    && matches!(&base.object, Expression::Identifier(id) if id.name == "$f")))
}

fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

enum StepArgument<'a> {
    Plain(&'a Expression<'a>),
    Retry,
}

fn inline_callback(expr: &Expression<'_>) -> bool {
    matches!(expr, Expression::ArrowFunctionExpression(_))
        || matches!(expr, Expression::FunctionExpression(f) if !f.generator && f.body.is_some())
}

// Accept only unique, non-computed data properties. In particular, a
// spread or computed key could run user code before the intent exists.
fn literal_fields<'a>(
    expr: &'a Expression<'a>,
    names: [&str; 2],
) -> Option<[Option<&'a Expression<'a>>; 2]> {
    let Expression::ObjectExpression(obj) = expr else {
        return None;
    };
    let mut fields = [None, None];
    for property in &obj.properties {
        let ObjectPropertyKind::ObjectProperty(p) = property else {
            return None;
        };
        let i = names
            .iter()
            .position(|name| p.key.is_specific_literal_name(name))?;
        if p.shorthand || fields[i].replace(&p.value).is_some() {
            return None;
        }
    }
    Some(fields)
}

// Parse after slot rewriting, so references to external names cannot be
// confused with persisted locals. No source snippets are spliced into run.
fn step_argument<'a>(expr: &'a Expression<'a>, ctx: &str, label: &str) -> Option<StepArgument<'a>> {
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return None;
    };
    let Expression::StaticMemberExpression(method) = &call.callee else {
        return None;
    };
    if call.optional
        || method.optional
        || method.property.name != "step"
        || !matches!(&method.object, Expression::Identifier(id) if id.name == ctx)
        || call.arguments.len() != 2
        || !matches!(call.arguments[0].as_expression()?, Expression::StringLiteral(l) if l.value.as_str()? == label)
    {
        return None;
    }
    let arg = call.arguments[1].as_expression()?;
    if inline_callback(arg) {
        return Some(StepArgument::Plain(arg));
    }
    let [Some(run), Some(retry)] = literal_fields(arg, ["run", "retry"])? else {
        return None;
    };
    let [attempts, backoff] = literal_fields(retry, ["maxAttempts", "backoffMs"])?;
    if !inline_callback(run) || (attempts.is_none() && backoff.is_none()) {
        return None;
    }
    for (field, min) in [(attempts, 1.0), (backoff, 0.0)] {
        if let Some(value) = field
            && !matches!(value, Expression::NumericLiteral(n)
                if n.value.fract() == 0.0 && (min..=9_007_199_254_740_991.0).contains(&n.value))
        {
            return None;
        }
    }
    Some(StepArgument::Retry)
}

fn evaluator(callback: &Expression<'_>) -> Option<String> {
    let Expression::ArrowFunctionExpression(arrow) = callback else {
        return None;
    };
    if arrow.r#async || !arrow.params.items.is_empty() || arrow.params.rest.is_some() {
        return None;
    }
    let expr = if let Some(expr) = arrow.get_expression() {
        expr
    } else {
        let body = arrow.get_function_body()?;
        let [Statement::ReturnStatement(ret)] = body.statements.as_slice() else {
            return None;
        };
        if !body.directives.is_empty() {
            return None;
        }
        ret.argument.as_ref()?
    };
    value(expr, 16, true)
}

fn key(name: &str) -> Option<String> {
    (!matches!(name, "__proto__" | "prototype" | "constructor" | "then")).then(|| quote(name))
}

// A path starts at $f.s, with only static own properties beneath it.
fn path(expr: &Expression<'_>, depth: u8, leaf: bool) -> Option<String> {
    let Expression::StaticMemberExpression(m) = expr.get_inner_expression() else {
        return None;
    };
    if !leaf
        && m.property.name == "s"
        && matches!(&m.object, Expression::Identifier(id) if id.name == "$f")
    {
        return Some("s".into());
    }
    let base = path(&m.object, depth.checked_sub(1)?, false)?;
    let name = key(m.property.name.as_str())?;
    let flag = if leaf { "" } else { ", false" };
    Some(format!("read({base}, {name}{flag})"))
}

// Only compare a checked primitive from the frame with another primitive.
// In particular, neither side can invoke a user-defined coercion.
fn condition(expr: &Expression<'_>, depth: u8) -> Option<String> {
    let Expression::BinaryExpression(b) = expr.get_inner_expression() else {
        return path(expr, depth, true);
    };
    let equality = matches!(
        b.operator,
        BinaryOperator::StrictEquality | BinaryOperator::StrictInequality
    );
    if !equality && !b.operator.is_compare() {
        return None;
    }
    let next = depth.checked_sub(1)?;
    let left = path(&b.left, next, true)?;
    let right = match b.right.get_inner_expression() {
        Expression::NumericLiteral(n) if n.value.is_finite() => n.value.to_string(),
        Expression::StringLiteral(s) => quote(s.value.as_str()?),
        Expression::BooleanLiteral(b) if equality => b.value.to_string(),
        Expression::NullLiteral(_) if equality => "null".into(),
        other => path(other, next, true)?,
    };
    Some(format!("({left} {} {right})", b.operator.as_str()))
}

fn value(expr: &Expression<'_>, depth: u8, projection: bool) -> Option<String> {
    let next = depth.checked_sub(1)?;
    match expr.get_inner_expression() {
        Expression::NumericLiteral(n) if n.value.is_finite() => Some(n.value.to_string()),
        Expression::BooleanLiteral(b) if projection => Some(b.value.to_string()),
        Expression::NullLiteral(_) if projection => Some("null".into()),
        Expression::StringLiteral(s) if projection => Some(quote(s.value.as_str()?)),
        Expression::StaticMemberExpression(_) => path(expr, next, true),
        Expression::BinaryExpression(b) if b.operator.is_numeric_or_string_binary_operator() => {
            let left = value(&b.left, next, false)?;
            let right = value(&b.right, next, false)?;
            Some(format!("({left} {} {right})", b.operator.as_str()))
        }
        Expression::BinaryExpression(_) if projection => condition(expr, depth),
        Expression::ConditionalExpression(c) if projection => {
            let test = condition(&c.test, next)?;
            let yes = value(&c.consequent, next, true)?;
            let no = value(&c.alternate, next, true)?;
            Some(format!("({test} ? {yes} : {no})"))
        }
        Expression::ObjectExpression(o) if projection => {
            let mut fields = Vec::new();
            for prop in &o.properties {
                let ObjectPropertyKind::ObjectProperty(p) = prop else {
                    return None;
                };
                let name = match &p.key {
                    PropertyKey::StaticIdentifier(k) => key(k.name.as_str())?,
                    PropertyKey::StaticStringLiteral(k) => key(k.value.as_str()?)?,
                    _ => return None,
                };
                fields.push(format!("{name}: {}", value(&p.value, next, true)?));
            }
            Some(format!("{{{}}}", fields.join(", ")))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn emit_for(src: &str) -> String {
        let module = premier_ir::build_cfg_module("terminal_test.ts", src);
        assert!(
            module.diagnostics.is_empty(),
            "unexpected diagnostics: {:?}",
            module.diagnostics
        );
        let mut out = String::new();
        emit(&module.functions[0], &mut out);
        out
    }

    #[test]
    fn emits_terminal_and_dispatch_for_pure_wait_then_step() {
        let out = emit_for(
            r#"
export const Approve = premier.durable({ name: "approve" }, async (ctx, input: { base: number }) => {
  const ev = await ctx.waitEvent<{ delta: number; ok: boolean }>("go");
  return await ctx.step("finish", () => ({
    sum: input.base + ev.delta,
    status: ev.ok === true ? "yes" : "no",
  }));
});
"#,
        );
        assert!(out.contains("terminalSteps: Object.freeze({"), "{out}");
        assert!(out.contains("dispatchSteps: Object.freeze({"), "{out}");
        assert!(
            out.contains("isOriginalStep(step: unknown): boolean"),
            "{out}"
        );
        assert!(
            out.contains("ordinaryTailV1(fn: unknown, pc: number): boolean"),
            "{out}"
        );
        // Bit 1 (zero-arg arrow) | Bit 2 (pure evaluator) == 3.
        assert!(
            out.contains("pureTailCapturesV1(fn: unknown, pc: number): number"),
            "{out}"
        );
        assert!(out.contains("? 3 : 0"), "{out}");
        assert!(
            out.contains("function read(o: any, k: string, leaf = true)"),
            "{out}"
        );
        assert!(!out.contains("firstStep:"), "{out}");
        assert!(!out.contains("guardedDispatchSteps:"), "{out}");
    }

    #[test]
    fn emits_terminal_for_block_body_single_return_and_constant_evaluator() {
        let out = emit_for(
            r#"
export const BlockBody = premier.durable({ name: "blockBody" }, async (ctx) => {
  const ev = await ctx.waitEvent<{ code: string }>("go");
  return await ctx.step("done", () => { return ev.code; });
});
"#,
        );
        assert!(out.contains("terminalSteps: Object.freeze({"), "{out}");
        assert!(
            out.contains(r#"return read(read(s, "ev", false), "code");"#),
            "{out}"
        );

        // Direct unit check on `evaluator` for a constant block-body arrow (no frame reads).
        let alloc = Allocator::default();
        let cb = Parser::new(&alloc, r#"() => { return "ok"; }"#, SourceType::ts())
            .parse_expression()
            .unwrap();
        assert_eq!(evaluator(&cb).as_deref(), Some(r#""ok""#));

        // Directives or multiple statements inside the block body disqualify `evaluator`.
        let multi = Parser::new(
            &alloc,
            r#"() => { const x = 1; return x; }"#,
            SourceType::ts(),
        )
        .parse_expression()
        .unwrap();
        assert_eq!(evaluator(&multi), None);
    }

    #[test]
    fn skips_emission_for_helpers_compensations_try_catch_and_loop_cells() {
        // 1. Durable helper (`argument_slots.is_some()`).
        let helper = emit_for(
            r#"
const H = premier.durable.fn("h", async (ctx, x: number) => await ctx.step("s", () => x));
"#,
        );
        assert!(helper.is_empty(), "helper must emit nothing:\n{helper}");

        // 2. Compensation handler (`!compensations.is_empty()`).
        let comp = emit_for(
            r#"
declare function undo(v: unknown): void;
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("s", { run: () => ev, compensate: (v) => undo(v) });
});
"#,
        );
        assert!(
            comp.is_empty(),
            "workflow with compensations must emit nothing:\n{comp}"
        );

        // 3. `try`/`catch` (`!ex_table.is_empty()`).
        let try_catch = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  try {
    const ev = await ctx.waitEvent<number>("go");
    return await ctx.step("s", () => ev);
  } catch {
    return 0;
  }
});
"#,
        );
        assert!(
            try_catch.is_empty(),
            "workflow with ex_table must emit nothing:\n{try_catch}"
        );

        // 4. Loop cell slot (`!cell_slots.is_empty()`): loop-local mutable binding captured by a closure.
        let loop_cell_src = r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  let sum = 0;
  for (let i = 0; i < 2; i++) {
    let cur = i;
    cur = cur + 1;
    sum += await ctx.step("iter", () => cur);
  }
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("s", () => ev + sum);
});
"#;
        let loop_mod = premier_ir::build_cfg_module("loop_cell.ts", loop_cell_src);
        assert!(
            loop_mod.diagnostics.is_empty(),
            "{:?}",
            loop_mod.diagnostics
        );
        assert!(
            !loop_mod.functions[0].cell_slots.is_empty(),
            "test setup must produce at least one cell_slot"
        );
        let mut loop_cell = String::new();
        emit(&loop_mod.functions[0], &mut loop_cell);
        assert!(
            loop_cell.is_empty(),
            "workflow with cell_slots must emit nothing:\n{loop_cell}"
        );
    }

    #[test]
    fn first_step_eligibility_and_retry_options() {
        let direct = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx, n: number) => {
  return await ctx.step("first", () => n + 1);
});
"#,
        );
        assert!(
            direct.contains(r#"firstStep: Object.freeze({ label: "first", pc:"#),
            "{direct}"
        );
        assert!(direct.contains("isOriginalStep("), "{direct}");

        let retry = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx, n: number) => {
  return await ctx.step("first", { run: () => n + 1, retry: { maxAttempts: 3, backoffMs: 100 } });
});
"#,
        );
        assert!(
            retry.contains(r#"firstStep: Object.freeze({ label: "first", pc:"#),
            "{retry}"
        );

        // Pre-step work disqualifies `firstStep`.
        let with_work = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx, n: number) => {
  const doubled = n * 2;
  return await ctx.step("first", () => doubled);
});
"#,
        );
        assert!(!with_work.contains("firstStep:"), "{with_work}");

        // Dynamic template label disqualifies `firstStep`.
        let dynamic_label = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx, n: number) => {
  return await ctx.step(`step-${n}`, () => n);
});
"#,
        );
        assert!(!dynamic_label.contains("firstStep:"), "{dynamic_label}");
    }

    #[test]
    fn dispatch_only_when_prior_is_step_or_retry_or_non_terminal_or_effect_only() {
        // Step -> Step -> Return: eligible for `firstStep` and `dispatchSteps`, not `terminalSteps`.
        let step_then_step = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx, n: number) => {
  const a = await ctx.step("s1", () => n + 1);
  return await ctx.step("s2", () => a + 1);
});
"#,
        );
        assert!(step_then_step.contains("firstStep:"), "{step_then_step}");
        assert!(
            step_then_step.contains("dispatchSteps:"),
            "{step_then_step}"
        );
        assert!(
            !step_then_step.contains("terminalSteps:"),
            "{step_then_step}"
        );

        // WaitEvent -> Retry Step -> Return: eligible for `dispatchSteps`, not `terminalSteps`.
        let wait_then_retry = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("s", { run: () => ev, retry: { maxAttempts: 2 } });
});
"#,
        );
        assert!(
            wait_then_retry.contains("dispatchSteps:"),
            "{wait_then_retry}"
        );
        assert!(
            !wait_then_retry.contains("terminalSteps:"),
            "{wait_then_retry}"
        );

        // WaitEvent -> Step -> another Step -> Return: middle step is not terminal.
        let multi_await = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  const a = await ctx.step("mid", () => ev + 1);
  return await ctx.step("last", () => a + 1);
});
"#,
        );
        assert!(multi_await.contains("dispatchSteps:"), "{multi_await}");
        assert!(!multi_await.contains("terminalSteps:"), "{multi_await}");

        // Effect-only step (result discarded) keeps `resultSlot: null` in `dispatchSteps`, no `terminalSteps`.
        let effect_only = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  await ctx.waitEvent("go");
  await ctx.step("ping", () => 1);
  return true;
});
"#,
        );
        assert!(
            effect_only.contains("eventSlot: null, resultSlot: null"),
            "{effect_only}"
        );
        assert!(!effect_only.contains("terminalSteps:"), "{effect_only}");
    }

    #[test]
    fn impure_context_dependent_async_and_forbidden_keys_disqualify_terminal_evaluator() {
        // Impure zero-arg arrow independent of `ctx`: gets `ordinaryTailV1` + flag `1` (not `3`), no `terminalSteps`.
        let impure = emit_for(
            r#"
declare function externalFn(x: number): number;
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("call", () => externalFn(ev));
});
"#,
        );
        assert!(!impure.contains("terminalSteps:"), "{impure}");
        assert!(impure.contains("ordinaryTailV1("), "{impure}");
        assert!(impure.contains("? 1 : 0"), "{impure}");

        // Async callback: gets `ordinaryTailV1`, neither `terminalSteps` nor `pureTailCapturesV1`.
        let async_cb = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("async", async () => ev);
});
"#,
        );
        assert!(!async_cb.contains("terminalSteps:"), "{async_cb}");
        assert!(async_cb.contains("ordinaryTailV1("), "{async_cb}");
        assert!(!async_cb.contains("pureTailCapturesV1("), "{async_cb}");

        // Callback referencing `ctx` (even shadowed) or `this`: disqualifies `ordinaryTailV1`, `pureTailCapturesV1`, and `terminalSteps`.
        let uses_ctx = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("ctxref", () => {
    const f = (ctx: number) => ctx + ev;
    return f(1);
  });
});
"#,
        );
        assert!(!uses_ctx.contains("terminalSteps:"), "{uses_ctx}");
        assert!(!uses_ctx.contains("ordinaryTailV1("), "{uses_ctx}");
        assert!(!uses_ctx.contains("pureTailCapturesV1("), "{uses_ctx}");

        // Forbidden thenable/prototype property read disqualifies `terminalSteps`.
        let forbidden = emit_for(
            r#"
export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ev = await ctx.waitEvent<{ then: string }>("go");
  return await ctx.step("proto", () => ev.then);
});
"#,
        );
        assert!(!forbidden.contains("terminalSteps:"), "{forbidden}");
        for bad in ["__proto__", "prototype", "constructor", "then"] {
            assert_eq!(key(bad), None, "key({bad:?}) must be rejected");
        }
        assert_eq!(key("ok").as_deref(), Some(r#""ok""#));
    }

    #[test]
    fn guarded_dispatch_for_single_numeric_accumulator_update() {
        let guarded = emit_for(
            r#"
export const Acc = premier.durable({ name: "acc" }, async (ctx, input: number) => {
  let total = input;
  const ev = await ctx.waitEvent<{ amount: number }>("add");
  total = total + ev.amount;
  return await ctx.step("save", () => total);
});
"#,
        );
        assert!(
            guarded.contains("guardedDispatchSteps: Object.freeze({"),
            "{guarded}"
        );
        assert!(guarded.contains(r#"label: "save""#), "{guarded}");
        assert!(
            guarded.contains(r#"finite(target.value + value)"#),
            "{guarded}"
        );
        assert!(
            guarded.contains("isOriginalStep(step: unknown): boolean"),
            "{guarded}"
        );
        assert!(!guarded.contains("dispatchSteps:"), "{guarded}");
        assert!(!guarded.contains("terminalSteps:"), "{guarded}");

        // Non-addition update (e.g. multiplication) is not eligible for `guardedDispatchSteps`.
        let mul = emit_for(
            r#"
export const Mul = premier.durable({ name: "mul" }, async (ctx, input: number) => {
  let total = input;
  const ev = await ctx.waitEvent<{ amount: number }>("mul");
  total = total * ev.amount;
  return await ctx.step("save", () => total);
});
"#,
        );
        assert!(!mul.contains("guardedDispatchSteps:"), "{mul}");

        // Forbidden property name (`then`) is not eligible for `guardedDispatchSteps`.
        let then_prop = emit_for(
            r#"
export const ThenProp = premier.durable({ name: "thenProp" }, async (ctx, input: number) => {
  let total = input;
  const ev = await ctx.waitEvent<{ then: number }>("add");
  total = total + ev.then;
  return await ctx.step("save", () => total);
});
"#,
        );
        assert!(!then_prop.contains("guardedDispatchSteps:"), "{then_prop}");
    }

    #[test]
    fn avoids_parameter_shadowing_when_export_is_named_step_fn_or_pc() {
        let step_named = emit_for(
            r#"
export const step = premier.durable({ name: "step" }, async (ctx, n: number) => {
  return await ctx.step("a", () => n);
});
"#,
        );
        assert!(
            step_named.contains(
                "isOriginalStep($step: unknown): boolean { return $step === step.step; }"
            ),
            "{step_named}"
        );

        let fn_named = emit_for(
            r#"
export const fn = premier.durable({ name: "fn" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("a", () => ev + 1);
});
"#,
        );
        assert!(
            fn_named.contains(
                "ordinaryTailV1($fn: unknown, pc: number): boolean { return $fn === fn.step"
            ),
            "{fn_named}"
        );
        assert!(
            fn_named.contains(
                "pureTailCapturesV1($fn: unknown, pc: number): number { return $fn === fn.step"
            ),
            "{fn_named}"
        );

        let pc_named = emit_for(
            r#"
export const pc = premier.durable({ name: "pc" }, async (ctx) => {
  const ev = await ctx.waitEvent<number>("go");
  return await ctx.step("a", () => ev + 1);
});
"#,
        );
        assert!(
            pc_named.contains(
                "ordinaryTailV1(fn: unknown, $pc: number): boolean { return fn === pc.step"
            ),
            "{pc_named}"
        );
    }
}
