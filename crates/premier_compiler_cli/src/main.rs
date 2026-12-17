// SPDX-License-Identifier: MIT OR Apache-2.0
//! Native Rust `premier-compile` binary exposing structured `--json` (`schemaVersion: "2.0"`)
//! commands: `check`, `compile`, `inspect [--diff <previous>]`, and `lock-verify` (`ADR-0019`).
//! `inspect --diff` exits 1 when the file cannot resume what the previous build left in flight.

use premier_ir::{ReplayCompatVerdict, build_cfg_module, compare_replay_compatibility};
use premier_lock::{
    DiffOptions, LockSourceFile, diff_lockfiles, fix_lockfile_integrity, generate_lockfile,
    verify_lockfile_integrity,
};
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

fn semantic_errors(
    oracle: &premier_analyzer::ProjectTypeOracle,
    file: &str,
) -> Option<(i32, Value)> {
    match oracle.semantic_diagnostics(std::path::Path::new(file)) {
        Ok(diagnostics) if diagnostics.is_empty() => None,
        Ok(diagnostics) => Some((1, Value::Array(diagnostics))),
        Err(error) => Some((
            2,
            json!([{"code":"PREMIER_E_TYPE_ORACLE","message":error.to_string()}]),
        )),
    }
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
        eprintln!(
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

#[derive(Default, Debug, PartialEq, Eq)]
struct ParsedOpts {
    as_json: bool,
    out_path: Option<String>,
    diff_path: Option<String>,
    /// `--sourcemap`: write `<out>.map` next to `-o <out>` and point the module at it.
    sourcemap: bool,
    /// `--strict`: fail closed on `any`/`unknown`/opaque types (`UnknownWire`) via `TypeOracle`.
    strict: bool,
}

fn parse_opts(args: &[String], allow_out: bool, allow_diff: bool) -> Result<ParsedOpts, String> {
    let mut opts = ParsedOpts::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => opts.as_json = true,
            "--strict" => opts.strict = true,
            opt @ ("-o" | "--out") if allow_out => {
                i += 1;
                let Some(val) = args.get(i) else {
                    return Err(format!("{opt} needs an output file"));
                };
                if val.is_empty() || val.starts_with('-') {
                    return Err(format!("{opt} needs an output file"));
                }
                opts.out_path = Some(val.clone());
            }
            "--sourcemap" if allow_out => opts.sourcemap = true,
            "--diff" if allow_diff => {
                i += 1;
                let Some(val) = args.get(i) else {
                    return Err("--diff needs the previous file".to_owned());
                };
                if val.starts_with('-') {
                    return Err("--diff needs the previous file".to_owned());
                }
                opts.diff_path = Some(val.clone());
            }
            other => return Err(format!("Unexpected argument: {other}")),
        }
        i += 1;
    }
    if opts.sourcemap && opts.out_path.is_none() {
        return Err(
            "--sourcemap needs -o <out> (without it the map is in the --json result)".to_owned(),
        );
    }
    Ok(opts)
}

fn validate_ts_out_path(p: &str) -> Result<(), String> {
    let ext = std::path::Path::new(p)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if matches!(ext.as_deref(), Some("ts" | "mts" | "tsx")) {
        Ok(())
    } else {
        Err(format!(
            "The compiled module is TypeScript, so `-o` must end in `.ts`, `.mts` or `.tsx` (got `{p}`)"
        ))
    }
}

fn run() -> ExitCode {
    let start = Instant::now();
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!(
            "Usage: premier-compile <check|compile|inspect|lock-gen|lock-diff|lock-fix|lock-verify> <file> [options]"
        );
        return ExitCode::from(2);
    }

    let cmd = args[1].as_str();
    let as_json = args.iter().any(|a| a == "--json");
    // Allow flags like `--strict` or `--json` before OR after the target file for single-target commands!
    let mut target_owned = args[2].clone();
    let mut rest_owned: Vec<String> = args[3..].to_vec();
    if matches!(
        cmd,
        "check" | "compile" | "inspect" | "lock-verify" | "lock-fix" | "lock-diff"
    ) && target_owned.starts_with('-')
        && let Some(pos) = args[2..].iter().enumerate().find_map(|(idx, a)| {
            if a.starts_with('-') {
                return None;
            }
            // Skip value arguments of flags like `-o <out>` or `--diff <prev>`
            if idx > 0 && matches!(args[2 + idx - 1].as_str(), "-o" | "--out" | "--diff") {
                return None;
            }
            Some(2 + idx)
        })
    {
        target_owned = args[pos].clone();
        rest_owned = args[2..]
            .iter()
            .enumerate()
            .filter(|(idx, _)| 2 + *idx != pos)
            .map(|(_, a)| a.clone())
            .collect();
    }
    let target = &target_owned;
    let rest = rest_owned.as_slice();

    match cmd {
        "check" => {
            let parsed_opts = match parse_opts(rest, false, false) {
                Ok(o) => o,
                Err(msg) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "CLI", "message": msg}]),
                        as_json,
                    );
                }
            };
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
            let cfg = if parsed_opts.strict || env::var_os("PREMIER_TSGO_PROJECT").is_some() {
                let oracle = premier_analyzer::ProjectTypeOracle::for_compiler();
                oracle.set_overlay(target, &source);
                let cfg = premier_ir::build_cfg_module_with_oracle(
                    target,
                    &source,
                    &oracle,
                    premier_analyzer::EffectCheckOptions {
                        strict_unknown: parsed_opts.strict,
                    },
                );
                if let Some((code, diagnostics)) = semantic_errors(&oracle, target) {
                    return emit(
                        cmd,
                        false,
                        code,
                        start,
                        json!({"file": target}),
                        diagnostics,
                        as_json,
                    );
                }
                cfg
            } else {
                build_cfg_module(target, &source)
            };
            let lowered = lower_cfg_module(&cfg, None);
            let diagnostics = lowered.diagnostics;
            let ok = diagnostics.is_empty();
            emit(
                cmd,
                ok,
                if ok { 0 } else { 1 },
                start,
                json!({
                    "file": target,
                    "durableFunctionsFound": cfg.durable_functions_found,
                    "parseErrors": cfg.parse_errors
                }),
                serde_json::to_value(&diagnostics).unwrap(),
                as_json,
            )
        }
        "compile" => {
            let parsed_opts = match parse_opts(rest, true, false) {
                Ok(o) => o,
                Err(msg) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "CLI", "message": msg}]),
                        as_json,
                    );
                }
            };
            if let Some(ref p) = parsed_opts.out_path
                && let Err(msg) = validate_ts_out_path(p)
            {
                return emit(
                    cmd,
                    false,
                    2,
                    start,
                    json!(null),
                    json!([{"code": "CLI", "message": msg}]),
                    as_json,
                );
            }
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
            let oracle = premier_analyzer::ProjectTypeOracle::for_compiler();
            oracle.set_overlay(target, &source);
            let cfg = premier_ir::build_cfg_module_with_oracle(
                target,
                &source,
                &oracle,
                premier_analyzer::EffectCheckOptions {
                    strict_unknown: parsed_opts.strict,
                },
            );
            // Vite needs these even when a dependency makes the entry fail compilation.
            let dependencies = if as_json && cfg.parse_errors.is_empty() {
                oracle
                    .indexed_dependencies(std::path::Path::new(target))
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            if let Some((code, diagnostics)) = semantic_errors(&oracle, target) {
                return emit(
                    cmd,
                    false,
                    code,
                    start,
                    json!({"file": target, "dependencies": dependencies}),
                    diagnostics,
                    as_json,
                );
            }
            if !cfg.diagnostics.is_empty() {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target, "dependencies": dependencies }),
                    serde_json::to_value(&cfg.diagnostics).unwrap(),
                    as_json,
                );
            }
            let out_path = parsed_opts.out_path;
            let mut lowered = lower_cfg_module(&cfg, out_path.as_deref());
            if !lowered.diagnostics.is_empty() {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target, "dependencies": dependencies }),
                    serde_json::to_value(&lowered.diagnostics).unwrap(),
                    as_json,
                );
            }
            if let Some(ref p) = out_path {
                if let Some(parent) = std::path::Path::new(p).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let map_path = format!("{p}.map");
                if parsed_opts.sourcemap {
                    let map_name = std::path::Path::new(&map_path)
                        .file_name()
                        .map_or_else(|| map_path.clone(), |n| n.to_string_lossy().into_owned());
                    if !lowered.js_code.ends_with('\n') {
                        lowered.js_code.push('\n');
                    }
                    lowered
                        .js_code
                        .push_str(&format!("//# sourceMappingURL={map_name}\n"));
                }
                let written = fs::write(p, &lowered.js_code).and_then(|()| {
                    if parsed_opts.sourcemap {
                        fs::write(&map_path, &lowered.source_map)
                    } else {
                        Ok(())
                    }
                });
                if let Err(e) = written {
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
                    "dependencies": dependencies,
                    "functions": lowered.functions,
                    "jsCode": if out_path.is_none() { Value::String(lowered.js_code) } else { Value::Null },
                    "sourceMap": lowered.source_map
                }),
                json!([]),
                as_json,
            )
        }
        "inspect" => {
            let parsed_opts = match parse_opts(rest, false, true) {
                Ok(o) => o,
                Err(msg) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "CLI", "message": msg}]),
                        as_json,
                    );
                }
            };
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
            // The lowering's own checks too: a file that cannot be emitted cannot be deployed.
            let mut diagnostics =
                serde_json::to_value(lower_cfg_module(&cfg, None).diagnostics).unwrap();
            let diff_target = parsed_opts.diff_path;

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
                // A previous build that does not compile proves nothing about its frames: fail
                // immediately instead of diffing against an empty function list.
                let other_diagnostics = lower_cfg_module(&other_cfg, None).diagnostics;
                if !other_diagnostics.is_empty() {
                    for d in &other_diagnostics {
                        diagnostics.as_array_mut().unwrap().push(json!({
                            "code": "PREMIER_E_VERSION_MISMATCH",
                            "message": format!("{other_path} does not compile ({}: {}), so compatibility with it cannot be checked", d.code, d.message),
                        }));
                    }
                    return emit(
                        cmd,
                        false,
                        1,
                        start,
                        json!({
                            "file": target,
                            "previousFile": other_path,
                            "diff": Value::Null,
                        }),
                        diagnostics,
                        as_json,
                    );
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
        "lock-gen" => {
            // `premier-compile lock-gen <file1> [file2 ...] [-o types.lock] [--json]`
            let mut input_files = vec![target.clone()];
            let mut out_path: Option<String> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--json" => {}
                    opt @ ("-o" | "--out") => {
                        i += 1;
                        let Some(val) = rest.get(i) else {
                            return emit(
                                cmd,
                                false,
                                2,
                                start,
                                json!(null),
                                json!([{"code": "CLI", "message": format!("{opt} needs an output file")}]),
                                as_json,
                            );
                        };
                        if val.is_empty() || val.starts_with('-') {
                            return emit(
                                cmd,
                                false,
                                2,
                                start,
                                json!(null),
                                json!([{"code": "CLI", "message": format!("{opt} needs an output file")}]),
                                as_json,
                            );
                        }
                        out_path = Some(val.clone());
                    }
                    other if other.starts_with('-') => {
                        return emit(
                            cmd,
                            false,
                            2,
                            start,
                            json!(null),
                            json!([{"code": "CLI", "message": format!("Unexpected argument: {other}")}]),
                            as_json,
                        );
                    }
                    file_arg => input_files.push(file_arg.to_owned()),
                }
                i += 1;
            }
            let cwd = env::current_dir().ok();
            let mut sources = Vec::with_capacity(input_files.len());
            for path_str in &input_files {
                let rel_module = {
                    let p = std::path::Path::new(path_str);
                    if p.is_absolute() {
                        cwd.as_ref()
                            .and_then(|base| p.strip_prefix(base).ok())
                            .map(|r| r.to_string_lossy().into_owned())
                            .unwrap_or_else(|| {
                                p.file_name()
                                    .map(|f| f.to_string_lossy().into_owned())
                                    .unwrap_or_else(|| path_str.clone())
                            })
                    } else {
                        path_str.clone()
                    }
                };
                match fs::read_to_string(path_str) {
                    Ok(source) => sources.push(LockSourceFile {
                        module_path: rel_module,
                        source,
                    }),
                    Err(e) => {
                        return emit(
                            cmd,
                            false,
                            2,
                            start,
                            json!(null),
                            json!([{"code": "IO", "message": format!("{path_str}: {e}")}]),
                            as_json,
                        );
                    }
                }
            }
            let generated = if env::var_os("PREMIER_TSGO_PROJECT").is_some() {
                let oracle = premier_analyzer::ProjectTypeOracle::for_compiler();
                premier_lock::generate_lockfile_with_oracle(&sources, Some(&oracle))
            } else {
                generate_lockfile(&sources)
            };
            match generated {
                Ok(generated) => {
                    if !generated.diagnostics.is_empty() {
                        return emit(
                            cmd,
                            false,
                            1,
                            start,
                            json!({ "files": input_files }),
                            Value::Array(generated.diagnostics),
                            as_json,
                        );
                    }
                    if let Some(ref out) = out_path {
                        if let Some(parent) = std::path::Path::new(out).parent()
                            && !parent.as_os_str().is_empty()
                        {
                            let _ = fs::create_dir_all(parent);
                        }
                        if let Err(e) = fs::write(out, &generated.canonical_json) {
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
                        print!("{}", generated.canonical_json);
                    }
                    emit(
                        cmd,
                        true,
                        0,
                        start,
                        json!({
                            "files": input_files,
                            "outPath": out_path,
                            "integrity": generated.integrity,
                            "lockfile": generated.document,
                        }),
                        json!([]),
                        as_json,
                    )
                }
                Err(e) => emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "files": input_files }),
                    json!([{"code": "LOCK_GEN", "message": e.to_string()}]),
                    as_json,
                ),
            }
        }
        "lock-diff" => {
            // `premier-compile lock-diff <new.lock> --diff <old.lock> [--db] [--security] [--json]`
            let mut old_path: Option<String> = None;
            let mut opts = DiffOptions::default();
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--json" => {}
                    "--db" => opts.check_db = true,
                    "--security" => opts.check_security = true,
                    "--diff" => {
                        i += 1;
                        let Some(val) = rest.get(i) else {
                            return emit(
                                cmd,
                                false,
                                2,
                                start,
                                json!(null),
                                json!([{"code": "CLI", "message": "--diff needs the previous lockfile"}]),
                                as_json,
                            );
                        };
                        if val.is_empty() || val.starts_with('-') {
                            return emit(
                                cmd,
                                false,
                                2,
                                start,
                                json!(null),
                                json!([{"code": "CLI", "message": "--diff needs the previous lockfile"}]),
                                as_json,
                            );
                        }
                        old_path = Some(val.clone());
                    }
                    other => {
                        return emit(
                            cmd,
                            false,
                            2,
                            start,
                            json!(null),
                            json!([{"code": "CLI", "message": format!("Unexpected argument: {other}")}]),
                            as_json,
                        );
                    }
                }
                i += 1;
            }
            let Some(prev_path) = old_path else {
                return emit(
                    cmd,
                    false,
                    2,
                    start,
                    json!(null),
                    json!([{"code": "CLI", "message": "lock-diff requires --diff <previous.lock>"}]),
                    as_json,
                );
            };
            let new_raw = match fs::read_to_string(target) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": format!("{target}: {e}")}]),
                        as_json,
                    );
                }
            };
            let old_raw = match fs::read_to_string(&prev_path) {
                Ok(s) => s,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "IO", "message": format!("{prev_path}: {e}")}]),
                        as_json,
                    );
                }
            };
            let new_doc: Value = match serde_json::from_str(&new_raw) {
                Ok(v) => v,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        1,
                        start,
                        json!(null),
                        json!([{"code": "JSON", "message": format!("{target}: {e}")}]),
                        as_json,
                    );
                }
            };
            let old_doc: Value = match serde_json::from_str(&old_raw) {
                Ok(v) => v,
                Err(e) => {
                    return emit(
                        cmd,
                        false,
                        1,
                        start,
                        json!(null),
                        json!([{"code": "JSON", "message": format!("{prev_path}: {e}")}]),
                        as_json,
                    );
                }
            };
            // Fail closed if either lockfile's integrity hash has been tampered with.
            if let Err(e) = verify_lockfile_integrity(&old_doc) {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "previousFile": prev_path }),
                    json!([{"code": "LOCK_INTEGRITY", "message": format!("{prev_path}: {e}")}]),
                    as_json,
                );
            }
            if let Err(e) = verify_lockfile_integrity(&new_doc) {
                return emit(
                    cmd,
                    false,
                    1,
                    start,
                    json!({ "file": target }),
                    json!([{"code": "LOCK_INTEGRITY", "message": format!("{target}: {e}")}]),
                    as_json,
                );
            }
            let report = diff_lockfiles(&old_doc, &new_doc, opts);
            let diags = serde_json::to_value(&report.diagnostics).unwrap();
            emit(
                cmd,
                report.ok,
                if report.ok { 0 } else { 1 },
                start,
                json!({
                    "file": target,
                    "previousFile": prev_path,
                    "overallClass": report.overall_class,
                    "entries": report.entries,
                }),
                diags,
                as_json,
            )
        }
        "lock-fix" => {
            let parsed_opts = match parse_opts(rest, true, false) {
                Ok(o) => o,
                Err(msg) => {
                    return emit(
                        cmd,
                        false,
                        2,
                        start,
                        json!(null),
                        json!([{"code": "CLI", "message": msg}]),
                        as_json,
                    );
                }
            };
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
            match fix_lockfile_integrity(&doc) {
                Ok((_updated, formatted, integrity)) => {
                    let dest = parsed_opts.out_path.as_deref().unwrap_or(target.as_str());
                    if let Err(e) = fs::write(dest, &formatted) {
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
                    emit(
                        cmd,
                        true,
                        0,
                        start,
                        json!({ "file": dest, "integrity": integrity }),
                        json!([]),
                        as_json,
                    )
                }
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
        "lock-verify" => {
            if let Err(msg) = parse_opts(rest, false, false) {
                return emit(
                    cmd,
                    false,
                    2,
                    start,
                    json!(null),
                    json!([{"code": "CLI", "message": msg}]),
                    as_json,
                );
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn rejects_missing_diff_or_out_values_and_unknown_options() {
        assert!(parse_opts(&v(&["--diff"]), false, true).is_err());
        assert!(parse_opts(&v(&["--diff", "--json"]), false, true).is_err());
        assert!(parse_opts(&v(&["--diff=prev.ts"]), false, true).is_err());
        assert!(parse_opts(&v(&["--dif", "prev.ts"]), false, true).is_err());
        assert!(parse_opts(&v(&["-o"]), true, false).is_err());
        assert!(parse_opts(&v(&["-o", ""]), true, false).is_err());
        assert!(parse_opts(&v(&["--out", "--json"]), true, false).is_err());
        assert_eq!(
            parse_opts(&v(&["--json", "--diff", "prev.ts"]), false, true).unwrap(),
            ParsedOpts {
                as_json: true,
                out_path: None,
                diff_path: Some("prev.ts".to_owned()),
                sourcemap: false,
                strict: false,
            }
        );
        // Empty string after --diff is passed through so inspect fails closed on IO.
        assert_eq!(
            parse_opts(&v(&["--diff", ""]), false, true)
                .unwrap()
                .diff_path
                .as_deref(),
            Some("")
        );
    }

    #[test]
    fn enforces_typescript_extension_for_compile_output() {
        for ok in ["out.ts", "dir/out.mts", "dir/out.tsx", "OUT.TS"] {
            assert!(validate_ts_out_path(ok).is_ok(), "{ok}");
        }
        for bad in ["out.js", "out.mjs", "out.jsx", "out"] {
            assert!(validate_ts_out_path(bad).is_err(), "{bad}");
        }
    }
}
