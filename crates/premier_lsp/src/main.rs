// SPDX-License-Identifier: MIT OR Apache-2.0
//! Standalone companion LSP (`premier-lsp`) speaking LSP 3.17 JSON-RPC over stdio (`ADR-0003`, `ADR-0024`).
//! Strict capability partitioning: advertises ONLY diagnostics (`source: "premier"`), code actions
//! (pure LSP `TextEdit` quick-fixes), and additive inlay hints - zero conflicts with `tsgo --lsp`!

use premier_analyzer::analyze_typescript_source;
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
                        "codeActionProvider": { "codeActionKinds": ["quickfix"] },
                        "inlayHintProvider": true
                    },
                    "serverInfo": { "name": "premier-lsp", "version": "0.1.0" }
                }
            })],
            "textDocument/didOpen" => {
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("").to_owned();
                let text = params["textDocument"]["text"].as_str().unwrap_or("").to_owned();
                self.docs.insert(uri.clone(), text.clone());
                vec![self.publish_diagnostics_notification(&uri, &text)]
            }
            "textDocument/didChange" => {
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("").to_owned();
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
                    .map(|src| build_quick_fixes(uri, src))
                    .unwrap_or_default();
                vec![json!({ "jsonrpc": "2.0", "id": id, "result": actions })]
            }
            "shutdown" => vec![json!({ "jsonrpc": "2.0", "id": id, "result": Value::Null })],
            _ => vec![],
        }
    }

    fn publish_diagnostics_notification(&self, uri: &str, text: &str) -> Value {
        let report = analyze_typescript_source(uri, text);
        let lsp_diags: Vec<Value> = report.diagnostics.iter().map(to_lsp_diagnostic).collect();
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

fn build_quick_fixes(uri: &str, src: &str) -> Vec<Value> {
    let report = analyze_typescript_source(uri, src);
    let mut actions = Vec::new();
    for d in &report.diagnostics {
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
        let init = lsp.handle_message(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}));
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
        assert_eq!(fixes[0]["edit"]["changes"][uri][0]["newText"], "await ctx.now()");
        assert_eq!(fixes[1]["edit"]["changes"][uri][0]["newText"], "ctx.uuid()");
    }
}
