// SPDX-License-Identifier: MIT OR Apache-2.0
//! Native Rust `premier-compile` binary exposing structured `--json` (`schemaVersion: "2.0"`)
//! commands: `check`, `compile`, `inspect [--diff <previous>]`, and `lock-verify` (`ADR-0019`).
//! `inspect --diff` exits 1 when the file cannot resume what the previous build left in flight.

use premier_analyzer::analyze_typescript_source;
use premier_ir::{ReplayCompatVerdict, build_cfg_module, compare_replay_compatibility};
use premier_lock::verify_lockfile_integrity;
use premier_lower::lower_cfg_module;
use serde::Serialize;
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::process::ExitCode;
use std::time::Instant;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CliEnvelope {
    schema_version: &'static str,
    command: String,
    ok: bool,
    exit_code: i32,
    duration_ms: u128,
    data: Value,
    diagnostics: Value,
}

fn emit(
    cmd: &str,
    ok: bool,
    exit_code: i32,
    start: Instant,
    data: Value,
    diagnostics: Value,
    as_json: bool,
) -> ExitCode {
    if as_json {
        let env = CliEnvelope {
            schema_version: "2.0",
            command: cmd.to_owned(),
            ok,
            exit_code,
            duration_ms: start.elapsed().as_millis(),
            data,
            diagnostics,
        };
        println!("{}", serde_json::to_string_pretty(&env).unwrap());
    } else if ok {
        println!(
            "[premier-compile {cmd}] OK ({} ms)",
            start.elapsed().as_millis()
        );
    } else {
        eprintln!("[premier-compile {cmd}] FAILED (exit {exit_code})");
        if let Some(arr) = diagnostics.as_array() {
            for d in arr {
                // Positions are stored zero-based; people and editors count from one.
                match (
                    d["start"]["line"].as_u64(),
                    d["start"]["col_utf16"].as_u64(),
                ) {
                    (Some(line), Some(col)) => {
                        eprintln!(
                            "  - {}:{}: {}: {}",
                            line + 1,
                            col + 1,
                            d["code"],
                            d["message"]
                        );
                    }
                    _ => eprintln!("  - {}: {}", d["code"], d["message"]),
                }
                if let Some(fix) = d["suggested_fix"].as_str() {
                    eprintln!("      fix: {fix}");
                }
            }
        }
    }
    ExitCode::from(exit_code as u8)
}

fn main() -> ExitCode {
    // The parser and the lowering recurse once per nesting level, so run on a stack big enough
    // that `premier_oxc::MAX_NESTING_DEPTH` is reached (and reported) long before it overflows.
    match std::thread::Builder::new()
        .stack_size(premier_oxc::COMPILER_STACK_BYTES)
        .spawn(run)
    {
        Ok(thread) => thread.join().unwrap_or_else(|_| ExitCode::from(2)),
        Err(_) => run(), // the stack could not be reserved: ordinary sources still compile
    }
}

fn run() -> ExitCode {
    let start = Instant::now();
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage: premier-compile <check|compile|inspect|lock-verify> <file> [options]");
        return ExitCode::from(2);
    }

    let cmd = args[1].as_str();
    let target = &args[2];
    let as_json = args.iter().any(|a| a == "--json");

    match cmd {
        "check" => {
            let source = match fs::read_to_string(target) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": e.to_string()}]),
                        as_json,
                    );
                }
            };
            let rep = analyze_typescript_source(target, &source);
            let diagnostics = premier_lower::compile_diagnostics(target, &source);
            let ok = diagnostics.is_empty();
            emit(
                cmd,
                ok,
                if ok { 0 } else { 1 },
                start,
                json!({ "file": target, "durableFunctionsFound": rep.durable_functions_found, "parseErrors": rep.parse_errors }),
                serde_json::to_value(&diagnostics).unwrap(),
                as_json,
            )
        }
        "compile" => {
            let source = match fs::read_to_string(target) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": e.to_string()}]),
                        as_json,
                    );
                }
            };
            let cfg = build_cfg_module(target, &source);
            if !cfg.diagnostics.is_empty() {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target }),
                    serde_json::to_value(&cfg.diagnostics).unwrap(),
                    as_json,
                );
            }
            let out_path = args
                .windows(2)
                .find(|w| w[0] == "-o" || w[0] == "--out")
                .map(|w| w[1].clone());
            let lowered = lower_cfg_module(&cfg, out_path.as_deref());
            if !lowered.diagnostics.is_empty() {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target }),
                    serde_json::to_value(&lowered.diagnostics).unwrap(),
                    as_json,
                );
            }
            if let Some(ref p) = out_path {
                if let Some(parent) = std::path::Path::new(p).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if let Err(e) = fs::write(p, &lowered.js_code) {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": e.to_string()}]),
                        as_json,
                    );
                }
            } else if !as_json {
                println!("{}", lowered.js_code);
            }
            emit(
                cmd,
                true,
                0,
                start,
                json!({
                    "file": target,
                    "outPath": out_path,
                    "functions": lowered.functions,
                    "jsCode": if out_path.is_none() { Value::String(lowered.js_code) } else { Value::Null }
                }),
                json!([]),
                as_json,
            )
        }
        "inspect" => {
            let source = match fs::read_to_string(target) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": e.to_string()}]),
                        as_json,
                    );
                }
            };
            let cfg = build_cfg_module(target, &source);
            let mut diagnostics = serde_json::to_value(&cfg.diagnostics).unwrap();
            let diff_target = args
                .windows(2)
                .find(|w| w[0] == "--diff")
                .map(|w| w[1].clone());

            let diff_val = if let Some(ref other_path) = diff_target {
                let other_src = match fs::read_to_string(other_path) {
                    Ok(s) => s,
                    Err(e) => {
                        return emit(
                            cmd,
                            false,
                            2,
                            start,
                            json!(null),
                            json!([{"code": "IO", "message": format!("{other_path}: {e}")}]),
                            as_json,
                        );
                    }
                };
                let other_cfg = build_cfg_module(other_path, &other_src);
                // A previous build that cannot be read proves nothing about its frames.
                if let Some(d) = other_cfg.diagnostics.first() {
                    diagnostics.as_array_mut().unwrap().push(json!({
                        "code": "PREMIER_E_VERSION_MISMATCH",
                        "message": format!("{other_path} does not compile ({}: {}), so compatibility with it cannot be checked", d.code, d.message),
                    }));
                }
                let mut changes = Vec::new();
                for f in &cfg.functions {
                    if let Some(prev) = other_cfg
                        .functions
                        .iter()
                        .find(|p| p.durable_name == f.durable_name)
                    {
                        let prev_labels: Vec<&str> =
                            prev.checkpoints.iter().map(|c| c.label.as_str()).collect();
                        let cur_labels: Vec<&str> =
                            f.checkpoints.iter().map(|c| c.label.as_str()).collect();
                        // Breaking means the runtime will block executions the other build left
                        // in flight (PREMIER_E_VERSION_MISMATCH), so the command fails.
                        let (class, breaking) = match compare_replay_compatibility(prev, f) {
                            ReplayCompatVerdict::Safe if prev.bundle_hash == f.bundle_hash => {
                                ("ClassA_Identical", Vec::new())
                            }
                            ReplayCompatVerdict::Safe => {
                                ("ClassA_Or_B_CompatibleCheckpoints", Vec::new())
                            }
                            ReplayCompatVerdict::BreakingReplay { changes } => {
                                ("ClassC_BreakingCheckpointChange", changes)
                            }
                        };
                        for (i, change) in breaking.iter().enumerate() {
                            diagnostics.as_array_mut().unwrap().push(json!({
                                "code": "PREMIER_E_VERSION_MISMATCH",
                                "message": format!("workflow `{}`: {change}", f.durable_name),
                                "suggested_fix": (i == 0).then_some("Executions in flight cannot resume on this build. Keep the checkpoints, their order and the variables alive across them as they were, or let those executions finish (or cancel them) on the previous build first"),
                            }));
                        }
                        changes.push(json!({
                            "durableName": f.durable_name,
                            "evolutionClass": class,
                            "breaking": !breaking.is_empty(),
                            "changes": breaking,
                            "previousCheckpoints": prev_labels,
                            "currentCheckpoints": cur_labels,
                        }));
                    } else {
                        changes.push(json!({
                            "durableName": f.durable_name,
                            "evolutionClass": "Added",
                            "breaking": false,
                            "changes": [],
                        }));
                    }
                }
                for prev in &other_cfg.functions {
                    if !cfg
                        .functions
                        .iter()
                        .any(|f| f.durable_name == prev.durable_name)
                    {
                        let change =
                            "was removed: its executions in flight have no code to resume on";
                        diagnostics.as_array_mut().unwrap().push(json!({
                            "code": "PREMIER_E_VERSION_MISMATCH",
                            "message": format!("workflow `{}` {change}", prev.durable_name),
                        }));
                        changes.push(json!({
                            "durableName": prev.durable_name,
                            "evolutionClass": "Removed",
                            "breaking": true,
                            "changes": [change],
                        }));
                    }
                }
                json!(changes)
            } else {
                Value::Null
            };

            let ok = diagnostics.as_array().is_some_and(|d| d.is_empty());
            emit(
                cmd,
                ok,
                if ok { 0 } else { 1 },
                start,
                json!({
                    "file": target,
                    "functions": cfg.functions.iter().map(|f| json!({
                        "exportName": f.export_name,
                        "durableName": f.durable_name,
                        "bundleHash": f.bundle_hash,
                        "replayPlanHash": f.replay_plan_hash,
                        "checkpoints": f.checkpoints,
                        "slots": f.slots,
                        "exTable": f.ex_table,
                    })).collect::<Vec<_>>(),
                    "diff": diff_val,
                }),
                diagnostics,
                as_json,
            )
        }
        "lock-verify" => {
            let raw = match fs::read_to_string(target) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": e.to_string()}]),
                        as_json,
                    );
                }
            };
            let doc: Value = match serde_json::from_str(&raw) {
                Ok(v) => v,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        1,
                        start,
                        json!(null),
                        json!([{"code": "JSON", "message": e.to_string()}]),
                        as_json,
                    );
                }
            };
            match verify_lockfile_integrity(&doc) {
                Ok(hash) => emit(
                    cmd,
                    true,
                    0,
                    start,
                    json!({ "file": target, "integrity": hash }),
                    json!([]),
                    as_json,
                ),
                Err(e) => emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target }),
                    json!([{"code": "LOCK_INTEGRITY", "message": e.to_string()}]),
                    as_json,
                ),
            }
        }
        other => emit(
            other,
            false,
            2,
            start,
            json!(null),
            json!([{"code": "CLI", "message": format!("Unknown command: {other}")}]),
            as_json,
        ),
    }
}
