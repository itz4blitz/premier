// SPDX-License-Identifier: MIT OR Apache-2.0
//! A deeply nested document gets a diagnostic from the real `premier-lsp` binary, and the server
//! keeps answering afterwards: it must not overflow its stack while someone is typing.

use serde_json::json;
use std::io::{Read, Write};
use std::process::{Command, Stdio};

fn did_open(uri: &str, text: &str) -> Vec<u8> {
    let body = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": { "textDocument": { "uri": uri, "text": text } }
    })
    .to_string();
    format!("Content-Length: {}\r\n\r\n{}", body.len(), body).into_bytes()
}

#[test]
fn deeply_nested_document_gets_a_diagnostic_and_the_server_keeps_running() {
    let handler = |body: &str| {
        format!(
            "export const W = premier.durable({{ name: \"w\" }}, async (ctx, input) => {{\n{body}\n}});\n"
        )
    };
    let brackets = handler(&format!(
        "  return {}1{};",
        "[".repeat(100_000),
        "]".repeat(100_000)
    ));
    // No bracket nesting at all, so this one goes through the parser and every later pass.
    let ladder = handler(
        &(0..5_000)
            .map(|i| {
                format!(
                    "  {}if (input.n === {i}) return {i};",
                    if i == 0 { "" } else { "else " }
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let ordinary = handler("  return Date.now();");

    let mut server = Command::new(env!("CARGO_BIN_EXE_premier-lsp"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start premier-lsp");
    let mut stdin = server.stdin.take().unwrap();
    for (uri, text) in [
        ("file:///a.ts", &brackets),
        ("file:///b.ts", &ladder),
        ("file:///c.ts", &ordinary),
    ] {
        // A server that died on an earlier document closes the pipe; the asserts below report it.
        let _ = stdin.write_all(&did_open(uri, text));
    }
    drop(stdin);
    let mut out = String::new();
    server
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut out)
        .unwrap();
    let status = server.wait().unwrap();

    assert!(status.success(), "premier-lsp exited with {status}");
    assert_eq!(
        out.matches("PREMIER_E108").count(),
        2,
        "one nesting diagnostic per deep document"
    );
    assert!(
        out.rfind("PREMIER_E243") > out.rfind("PREMIER_E108"),
        "the document opened after the deep ones is still analysed"
    );
}

#[test]
fn exit_before_shutdown_exits_with_code_1_and_after_shutdown_exits_0() {
    let frame = |msg: serde_json::Value| -> Vec<u8> {
        let body = msg.to_string();
        format!("content-length: {}\r\n\r\n{}", body.len(), body).into_bytes()
    };

    // exit before shutdown -> exit code 1
    let mut s1 = Command::new(env!("CARGO_BIN_EXE_premier-lsp"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start premier-lsp");
    s1.stdin
        .take()
        .unwrap()
        .write_all(&frame(json!({ "jsonrpc": "2.0", "method": "exit" })))
        .unwrap();
    let status1 = s1.wait().unwrap();
    assert_eq!(status1.code(), Some(1), "exit before shutdown must exit 1");

    // shutdown then exit -> exit code 0
    let mut s2 = Command::new(env!("CARGO_BIN_EXE_premier-lsp"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start premier-lsp");
    {
        let mut stdin = s2.stdin.take().unwrap();
        stdin
            .write_all(&frame(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "shutdown", "params": null }),
            ))
            .unwrap();
        stdin
            .write_all(&frame(json!({ "jsonrpc": "2.0", "method": "exit" })))
            .unwrap();
    }
    let status2 = s2.wait().unwrap();
    assert!(
        status2.success(),
        "shutdown followed by exit must exit 0, got {status2}"
    );
}
