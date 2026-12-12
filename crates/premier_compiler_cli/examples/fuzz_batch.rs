// SPDX-License-Identifier: MIT OR Apache-2.0
//! Test-only compiler driver for batches of independent, import-free generated programs.
//! A fresh oracle per source preserves the isolation of separate CLI invocations.
use premier_analyzer::{EffectCheckOptions, OracleMode, ProjectTypeOracle};
use premier_ir::build_cfg_module_with_oracle;
use premier_lower::lower_cfg_module;
use serde_json::json;
use std::io::{self, BufRead};

fn main() {
    let target = "source.ts";
    for line in io::stdin().lock().lines() {
        let source: String =
            serde_json::from_str(&line.expect("read program")).expect("JSON string");
        let oracle = ProjectTypeOracle::new(OracleMode::Strict);
        oracle.set_overlay(target, &source);
        let cfg = build_cfg_module_with_oracle(
            target,
            &source,
            &oracle,
            EffectCheckOptions {
                strict_unknown: false,
            },
        );
        if !cfg.diagnostics.is_empty() {
            println!("{}", json!({ "diagnostics": cfg.diagnostics }));
            continue;
        }
        let module = lower_cfg_module(&cfg, Some("source.compiled.ts"));
        println!(
            "{}",
            json!({ "diagnostics": module.diagnostics, "code": module.js_code, "wireSlots":
                cfg.functions.iter().flat_map(|f| &f.checkpoints)
                    .find(|p| p.label == "wire-cut").map(|p| &p.live_slots) })
        );
    }
}
