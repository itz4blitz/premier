// SPDX-License-Identifier: MIT OR Apache-2.0
//! Standalone companion LSP (`premier-lsp`) speaking LSP 3.17 JSON-RPC over stdio (`ADR-0003`, `ADR-0024`).
//! Advertises only what it handles: full-text sync with diagnostics (`source: "premier"`) and
//! quick-fix code actions (plain LSP `TextEdit`s). Every other request is answered with -32601.

use premier_oxc::PremierDiagnostic;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};

#[derive(Default)]
pub struct LspState {
    docs: HashMap<String, String>,
}

impl LspState {
    pub fn new() -> Self {
        Self {
            docs: HashMap::new(),
        }
    }

    pub fn handle_message(&mut self, msg: &Value) -> Vec<Value> {
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => vec![json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "capabilities": {
                        "textDocumentSync": 1,
                        "codeActionProvider": { "codeActionKinds": ["quickfix"] }
                    },
                    "serverInfo": { "name": "premier-lsp", "version": "0.1.0" }
                }
            })],
            "textDocument/didOpen" => {
                let uri = params["textDocument"]["uri"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                let text = params["textDocument"]["text"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                self.docs.insert(uri.clone(), text.clone());
                vec![self.publish_diagnostics_notification(&uri, &text)]
            }
            "textDocument/didChange" => {
                let uri = params["textDocument"]["uri"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                if let Some(text) = params["contentChanges"]
                    .as_array()
                    .and_then(|a| a.last())
                    .and_then(|c| c["text"].as_str())
                {
                    self.docs.insert(uri.clone(), text.to_owned());
                    return vec![self.publish_diagnostics_notification(&uri, text)];
                }
                vec![]
            }
            "textDocument/codeAction" => {
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("");
                let actions = self
                    .docs
                    .get(uri)
                    .map(|src| build_quick_fixes(uri, src, &params["range"]))
                    .unwrap_or_default();
                vec![json!({ "jsonrpc": "2.0", "id": id, "result": actions })]
            }
            "shutdown" => vec![json!({ "jsonrpc": "2.0", "id": id, "result": Value::Null })],
            // A request must be answered or the client waits; notifications and replies have no answer.
            _ if id.is_some() && !method.is_empty() => vec![json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })],
            _ => vec![],
        }
    }

    fn publish_diagnostics_notification(&self, uri: &str, text: &str) -> Value {
        let lsp_diags: Vec<Value> = diagnostics(uri, text)
            .iter()
            .map(to_lsp_diagnostic)
            .collect();
        json!({
            "jsonrpc": "2.0",
            "method": "textDocument/publishDiagnostics",
            "params": {
                "uri": uri,
                "diagnostics": lsp_diags
            }
        })
    }
}

/// What `premier-compile compile` would report, minus "nothing to compile": most files an
/// editor opens are not Cells.
fn diagnostics(uri: &str, text: &str) -> Vec<PremierDiagnostic> {
    let mut all = premier_lower::compile_diagnostics(uri, text);
    all.retain(|d| d.message != premier_ir::NO_DURABLE_DECLARATION);
    all
}

fn to_lsp_diagnostic(d: &PremierDiagnostic) -> Value {
    json!({
        "range": {
            "start": { "line": d.start.line, "character": d.start.col_utf16 },
            "end": { "line": d.end.line, "character": d.end.col_utf16 }
        },
        "severity": 1,
        "code": d.code,
        "source": "premier",
        "message": d.message
    })
}

fn position(v: &Value) -> (u64, u64) {
    (
        v["line"].as_u64().unwrap_or(0),
        v["character"].as_u64().unwrap_or(0),
    )
}

/// Quick-fixes for the diagnostics that touch `range`; a request without a range gets all of them.
fn build_quick_fixes(uri: &str, src: &str, range: &Value) -> Vec<Value> {
    let wanted = range
        .is_object()
        .then(|| (position(&range["start"]), position(&range["end"])));
    let mut actions = Vec::new();
    for d in &diagnostics(uri, src) {
        let start = (u64::from(d.start.line), u64::from(d.start.col_utf16));
        let end = (u64::from(d.end.line), u64::from(d.end.col_utf16));
        if wanted.is_some_and(|(from, to)| end < from || to < start) {
            continue;
        }
        let replacement = if d.code == "PREMIER_E243" && d.message.contains("Date.now") {
            Some(("Replace Date.now() with await ctx.now()", "await ctx.now()"))
        } else if d.code == "PREMIER_E243" && d.message.contains("Math.random") {
            Some(("Replace Math.random() with ctx.random()", "ctx.random()"))
        } else if d.code == "PREMIER_E243" && d.message.contains("crypto.randomUUID") {
            Some(("Replace crypto.randomUUID() with ctx.uuid()", "ctx.uuid()"))
        } else {
            None
        };
        if let Some((title, new_text)) = replacement {
            actions.push(json!({
                "title": title,
                "kind": "quickfix",
                "edit": {
                    "changes": {
                        uri: [{
                            "range": {
                                "start": { "line": d.start.line, "character": d.start.col_utf16 },
                                "end": { "line": d.end.line, "character": d.end.col_utf16 }
                            },
                            "newText": new_text
                        }]
                    }
                }
            }));
        }
    }
    actions
}

fn main() {
    // Same reason as the compiler binary: analysis recurses once per nesting level.
    match std::thread::Builder::new()
        .stack_size(premier_oxc::COMPILER_STACK_BYTES)
        .spawn(serve)
    {
        Ok(thread) => {
            if thread.join().is_err() {
                std::process::exit(1);
            }
        }
        Err(_) => serve(), // the stack could not be reserved: ordinary documents still work
    }
}

fn serve() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut out = stdout.lock();
    let mut state = LspState::new();

    loop {
        let mut content_len: usize = 0;
        let mut line = String::new();
        loop {
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n == 0 {
                return;
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            if let Some(rest) = trimmed.strip_prefix("Content-Length:") {
                content_len = rest.trim().parse().unwrap_or(0);
            }
        }
        if content_len == 0 {
            continue;
        }
        let mut buf = vec![0u8; content_len];
        if reader.read_exact(&mut buf).is_err() {
            return;
        }
        if let Ok(msg) = serde_json::from_slice::<Value>(&buf) {
            if msg.get("method").and_then(Value::as_str) == Some("exit") {
                return;
            }
            for resp in state.handle_message(&msg) {
                let body = serde_json::to_string(&resp).unwrap();
                let _ = write!(out, "Content-Length: {}\r\n\r\n{}", body.len(), body);
                let _ = out.flush();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsp_publishes_premier_diagnostics_and_quickfix_text_edits() {
        let mut lsp = LspState::new();
        let init = lsp.handle_message(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
        );
        assert_eq!(init[0]["result"]["serverInfo"]["name"], "premier-lsp");

        let uri = "file:///app/order.cell.ts";
        let src = r#"export const W = premier.durable({ name: "w" }, async (ctx) => {
  const ts = Date.now();
  const id = crypto.randomUUID();
  return { ts, id };
});"#;
        let notifs = lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "text": src } }
        }));
        let diags = notifs[0]["params"]["diagnostics"].as_array().unwrap();
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0]["code"], "PREMIER_E243");
        assert_eq!(diags[0]["source"], "premier");

        let actions = lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "textDocument/codeAction",
            "params": { "textDocument": { "uri": uri } }
        }));
        let fixes = actions[0]["result"].as_array().unwrap();
        assert_eq!(fixes.len(), 2);
        assert_eq!(
            fixes[0]["edit"]["changes"][uri][0]["newText"],
            "await ctx.now()"
        );
        assert_eq!(fixes[1]["edit"]["changes"][uri][0]["newText"], "ctx.uuid()");
    }

    fn open(lsp: &mut LspState, uri: &str, src: &str) -> Vec<Value> {
        lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "text": src } }
        }))
    }

    #[test]
    fn publishes_what_compile_reports_and_nothing_for_a_file_without_a_cell() {
        let mut lsp = LspState::new();
        let codes = |notifs: Vec<Value>| -> Vec<String> {
            notifs[0]["params"]["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d["code"].as_str().unwrap().to_owned())
                .collect()
        };
        for (expected, body) in [
            // Reported by the lowering, not by the analysis the server used to stop at.
            (
                "PREMIER_E105",
                r#"const o = { v: 1 }; o.v ||= await ctx.step("a", () => 2); return o.v;"#,
            ),
            (
                "PREMIER_E301",
                r#"const fmt = () => 1; await ctx.sleep("p", "1s"); return fmt();"#,
            ),
            (
                "PREMIER_E506",
                r#"await ctx.mutate("m", (db) => { db.exec("VACUUM"); }); return 1;"#,
            ),
        ] {
            let src = format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx) => {{ {body} }});"
            );
            let published = codes(open(&mut lsp, "file:///app/w.cell.ts", &src));
            assert_eq!(published, [expected], "{body}");
            assert_eq!(
                published,
                premier_lower::compile_diagnostics("file:///app/w.cell.ts", &src)
                    .iter()
                    .map(|d| d.code.clone())
                    .collect::<Vec<_>>()
            );
        }
        let plain = open(&mut lsp, "file:///app/util.ts", "export const answer = 42;");
        assert!(codes(plain).is_empty());
    }

    #[test]
    fn initialize_advertises_only_what_is_handled() {
        let init = LspState::new().handle_message(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
        );
        let caps = init[0]["result"]["capabilities"].as_object().unwrap();
        let mut names: Vec<&str> = caps.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, ["codeActionProvider", "textDocumentSync"]);
    }

    #[test]
    fn unhandled_request_with_an_id_gets_method_not_found() {
        let mut lsp = LspState::new();
        for (id, method) in [
            (json!(7), "textDocument/inlayHint"),
            (json!("h-1"), "textDocument/hover"),
        ] {
            let out = lsp.handle_message(
                &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": {}}),
            );
            assert_eq!(out.len(), 1, "{method} must be answered");
            assert_eq!(out[0]["id"], id);
            assert_eq!(out[0]["error"]["code"], -32601);
            assert!(out[0].get("result").is_none());
        }
        // A notification, and a client's reply to a request, carry nothing to answer.
        assert!(
            lsp.handle_message(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))
                .is_empty()
        );
        assert!(
            lsp.handle_message(&json!({"jsonrpc": "2.0", "id": 3, "result": null}))
                .is_empty()
        );
    }

    #[test]
    fn parse_error_is_published_as_a_diagnostic() {
        let mut lsp = LspState::new();
        let src = "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  const ts = Date.now();\n  const bad = ;\n  return ts;\n});";
        let notifs = open(&mut lsp, "file:///app/broken.cell.ts", src);
        let diags = notifs[0]["params"]["diagnostics"].as_array().unwrap();
        assert_eq!(diags.len(), 1, "{diags:?}");
        assert_eq!(diags[0]["code"], "PREMIER_E103");
        assert_eq!(diags[0]["range"]["start"]["line"], 2);
        assert_eq!(diags[0]["source"], "premier");
    }

    #[test]
    fn code_actions_are_limited_to_the_requested_range() {
        let mut lsp = LspState::new();
        let uri = "file:///app/order.cell.ts";
        let src = "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  const ts = Date.now();\n  const id = crypto.randomUUID();\n  return { ts, id };\n});";
        open(&mut lsp, uri, src);
        let mut titles_in = |sl: u32, sc: u32, el: u32, ec: u32| -> Vec<String> {
            let out = lsp.handle_message(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "textDocument/codeAction",
                "params": {
                    "textDocument": { "uri": uri },
                    "range": { "start": { "line": sl, "character": sc }, "end": { "line": el, "character": ec } }
                }
            }));
            out[0]["result"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| a["title"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(
            titles_in(2, 0, 2, 40),
            ["Replace crypto.randomUUID() with ctx.uuid()"]
        );
        assert_eq!(
            titles_in(1, 18, 1, 18),
            ["Replace Date.now() with await ctx.now()"],
            "a cursor inside the call"
        );
        assert_eq!(titles_in(1, 0, 2, 40).len(), 2);
        assert!(titles_in(3, 0, 4, 2).is_empty());
        assert!(
            titles_in(1, 0, 1, 5).is_empty(),
            "same line, before the call"
        );
    }
}
