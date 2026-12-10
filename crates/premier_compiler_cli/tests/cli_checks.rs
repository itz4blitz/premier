// SPDX-License-Identifier: MIT OR Apache-2.0
use serde_json::Value;
use std::fs;
use std::process::Command;

#[test]
fn inspect_diff_fails_cleanly_when_previous_file_has_compile_errors() {
    let dir = std::env::temp_dir().join(format!("premier-cli-test-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let cur = dir.join("cur.ts");
    let prev = dir.join("prev.ts");
    fs::write(
        &cur,
        r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
            return await ctx.step("a", () => 1);
        });"#,
    )
    .unwrap();
    fs::write(
        &prev,
        r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
            const bad = ;
            return bad;
        });"#,
    )
    .unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_premier-compile"))
        .args([
            "inspect",
            cur.to_str().unwrap(),
            "--diff",
            prev.to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("run premier-compile");

    let _ = fs::remove_dir_all(&dir);

    assert_eq!(out.status.code(), Some(1));
    let body: Value = serde_json::from_slice(&out.stdout).expect("valid json output");
    assert_eq!(body["ok"], false);
    assert!(
        body["data"]["diff"].is_null(),
        "must not emit bogus Added diffs when previous file fails to compile: {body}"
    );
    let diags = body["diagnostics"].as_array().unwrap();
    assert!(
        diags.iter().any(|d| d["message"]
            .as_str()
            .unwrap_or("")
            .contains("does not compile")),
        "expected clear compile error diagnostic: {diags:?}"
    );
}

#[test]
fn check_command_reports_durable_functions_and_deduplicated_diagnostics() {
    let dir = std::env::temp_dir().join(format!("premier-cli-check-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let ok_file = dir.join("ok.ts");
    fs::write(
        &ok_file,
        r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
            return await ctx.step("a", () => 1);
        });"#,
    )
    .unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_premier-compile"))
        .args(["check", ok_file.to_str().unwrap(), "--json"])
        .output()
        .expect("run premier-compile check");

    let _ = fs::remove_dir_all(&dir);

    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let body: Value = serde_json::from_slice(&out.stdout).expect("valid json output");
    assert_eq!(body["ok"], true);
    assert_eq!(body["data"]["durableFunctionsFound"], 1);
    assert!(body["diagnostics"].as_array().unwrap().is_empty());
}
