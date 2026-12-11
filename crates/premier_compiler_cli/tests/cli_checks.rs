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

#[test]
fn sourcemap_writes_the_map_next_to_the_output_and_needs_an_output() {
    let dir = std::env::temp_dir().join(format!("premier-cli-map-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let src = dir.join("w.ts");
    let out = dir.join("gen").join("w.compiled.ts");
    fs::write(
        &src,
        "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  return await ctx.step(\"a\", () => 1);\n});\n",
    )
    .unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_premier-compile"))
            .args(args)
            .output()
            .expect("run premier-compile")
    };
    let src_s = src.to_str().unwrap();
    let out_s = out.to_str().unwrap();

    // Without the flag: the module only, as before.
    assert!(run(&["compile", src_s, "-o", out_s]).status.success());
    assert!(
        !fs::read_to_string(&out)
            .unwrap()
            .contains("sourceMappingURL")
    );
    assert!(!dir.join("gen").join("w.compiled.ts.map").exists());

    assert!(
        run(&["compile", src_s, "-o", out_s, "--sourcemap"])
            .status
            .success()
    );
    let js = fs::read_to_string(&out).unwrap();
    assert!(
        js.ends_with("\n//# sourceMappingURL=w.compiled.ts.map\n"),
        "{js}"
    );
    let map: Value = serde_json::from_str(
        &fs::read_to_string(dir.join("gen").join("w.compiled.ts.map")).unwrap(),
    )
    .unwrap();
    assert_eq!(map["version"], 3);
    assert_eq!(map["file"], "w.compiled.ts");
    assert_eq!(map["sources"], serde_json::json!(["../w.ts"]));

    let without_out = run(&["compile", src_s, "--sourcemap"]);
    let _ = fs::remove_dir_all(&dir);
    assert_eq!(without_out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&without_out.stderr).contains("--sourcemap needs -o"));
}
