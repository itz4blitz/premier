// SPDX-License-Identifier: MIT OR Apache-2.0
//! A guarded evaluator for the last step after an event. The normal state machine
//! remains authoritative, including when a runtime value fails a guard.

use oxc_allocator::Allocator;
use oxc_ast::ast::{Expression, ObjectPropertyKind, PropertyKey};
use oxc_parser::Parser;
use oxc_span::SourceType;
use premier_ir::{CfgFunction, CfgTerminator, SuspendKind};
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
    let mut any = false;
    for wait in &f.checkpoints {
        if wait.kind != SuspendKind::WaitEvent || wait.result_slot.is_none() {
            continue;
        }
        let Some(step) = f.blocks.get(wait.resume_pc) else {
            continue;
        };
        let CfgTerminator::Suspend {
            kind: SuspendKind::Step,
            label,
            op_expr_js,
            used_slots,
            result_slot: Some(result),
            resume_pc,
        } = &step.term
        else {
            continue;
        };
        let Some(ret) = f.blocks.get(*resume_pc) else {
            continue;
        };
        // Match exactly what the switch would persist. The intermediate frame
        // has no deletions, and the return block leaves an empty frame.
        if !step.instrs.is_empty()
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
        let Some(expr) = evaluator(op_expr_js, &f.param_ctx, label) else {
            continue;
        };
        if !any {
            out.push_str("  terminalSteps: Object.freeze({\n");
            any = true;
        }
        let _ = writeln!(
            out,
            "    {}: Object.freeze({{ label: {}, pc: {resume_pc}, resultSlot: {}, eventSlot: {}, cleared: Object.freeze({}), run(s: Record<string, any>): unknown {{",
            wait.resume_pc,
            quote(label),
            quote(result),
            serde_json::to_string(&wait.result_slot).unwrap(),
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
}

fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

// Parse after slot rewriting, so references to external names cannot be
// confused with persisted locals. No source snippets are spliced into run.
fn evaluator(op: &str, ctx: &str, label: &str) -> Option<String> {
    let alloc = Allocator::default();
    let expr = Parser::new(&alloc, op, SourceType::ts())
        .parse_expression()
        .ok()?;
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return None;
    };
    let Expression::StaticMemberExpression(method) = &call.callee else {
        return None;
    };
    if method.property.name != "step"
        || !matches!(&method.object, Expression::Identifier(id) if id.name == ctx)
        || call.arguments.len() != 2
        || !matches!(call.arguments[0].as_expression()?, Expression::StringLiteral(l) if l.value.as_str()? == label)
    {
        return None;
    }
    let Expression::ArrowFunctionExpression(arrow) = call.arguments[1].as_expression()? else {
        return None;
    };
    if arrow.r#async || !arrow.params.items.is_empty() || arrow.params.rest.is_some() {
        return None;
    }
    value(arrow.get_expression()?, 16, true)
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

fn value(expr: &Expression<'_>, depth: u8, allow_object: bool) -> Option<String> {
    let next = depth.checked_sub(1)?;
    match expr.get_inner_expression() {
        Expression::NumericLiteral(n) if n.value.is_finite() => Some(n.value.to_string()),
        Expression::BooleanLiteral(b) if allow_object => Some(b.value.to_string()),
        Expression::NullLiteral(_) if allow_object => Some("null".into()),
        Expression::StringLiteral(s) if allow_object => Some(quote(s.value.as_str()?)),
        Expression::StaticMemberExpression(_) => path(expr, next, true),
        Expression::BinaryExpression(b) if b.operator.is_numeric_or_string_binary_operator() => {
            let left = value(&b.left, next, false)?;
            let right = value(&b.right, next, false)?;
            Some(format!("({left} {} {right})", b.operator.as_str()))
        }
        Expression::ObjectExpression(o) if allow_object => {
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
