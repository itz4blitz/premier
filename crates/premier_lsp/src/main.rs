// SPDX-License-Identifier: MIT OR Apache-2.0
//! Standalone companion LSP (`premier-lsp`) speaking LSP 3.17 JSON-RPC over stdio (`ADR-0003`, `ADR-0024`).
//! Advertises only what it handles: full-text sync with diagnostics (`source: "premier"`) and
//! quick-fix code actions (plain LSP `TextEdit`s). Every other request is answered with -32601.

use premier_analyzer::{EffectCheckOptions, OracleMode, ProjectTypeOracle};
use premier_oxc::{DiagnosticSeverity, LineCol, PremierDiagnostic};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::ExitCode;

const MAX_CONTENT_LENGTH: usize = 16 * 1024 * 1024;

type CtxRanges = Vec<(LineCol, LineCol, String)>;
/// Every function: (start, end, is_async).
type FnRanges = Vec<(LineCol, LineCol, bool)>;

struct CachedDoc {
    text: String,
    diagnostics: Vec<PremierDiagnostic>,
    /// What the quick fixes need besides the diagnostics. Parsed on the first code action that
    /// has a fix to offer, not on every keystroke.
    ranges: Option<(CtxRanges, FnRanges)>,
}

pub struct LspState {
    docs: HashMap<String, CachedDoc>,
    oracle: ProjectTypeOracle,
    shutdown_received: bool,
}

impl Default for LspState {
    fn default() -> Self {
        Self::new()
    }
}

impl LspState {
    pub fn new() -> Self {
        Self {
            docs: HashMap::new(),
            oracle: ProjectTypeOracle::new(OracleMode::DevLsp),
            shutdown_received: false,
        }
    }

    pub fn shutdown_received(&self) -> bool {
        self.shutdown_received
    }

    fn update_doc(&mut self, uri: String, text: &str) -> Value {
        let path = uri_to_path(&uri);
        // The same text (a save, an undo back to it) is not compiled again.
        let doc = match self.docs.remove(&uri) {
            Some(doc) if doc.text == text => doc,
            _ => {
                self.oracle.set_overlay(&path, text);
                CachedDoc {
                    text: text.to_owned(),
                    diagnostics: diagnostics_with_oracle(&path, text, &self.oracle),
                    ranges: None,
                }
            }
        };
        let lsp_diags: Vec<Value> = doc.diagnostics.iter().map(to_lsp_diagnostic).collect();
        self.docs.insert(uri.clone(), doc);
        json!({
            "jsonrpc": "2.0",
            "method": "textDocument/publishDiagnostics",
            "params": {
                "uri": uri,
                "diagnostics": lsp_diags
            }
        })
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
                        "diagnosticProvider": {
                            "interFileDependencies": true,
                            "workspaceDiagnostics": false
                        },
                        "codeActionProvider": { "codeActionKinds": ["quickfix"] }
                    },
                    "serverInfo": { "name": "premier-lsp", "version": env!("CARGO_PKG_VERSION") }
                }
            })],
            "textDocument/didOpen" => {
                let uri = params["textDocument"]["uri"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                let text = params["textDocument"]["text"].as_str().unwrap_or("");
                vec![self.update_doc(uri, text)]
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
                    return vec![self.update_doc(uri, text)];
                }
                vec![]
            }
            "textDocument/didClose" => {
                let uri = params["textDocument"]["uri"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned();
                self.docs.remove(&uri);
                self.oracle.remove_overlay(uri_to_path(&uri));
                vec![json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/publishDiagnostics",
                    "params": {
                        "uri": uri,
                        "diagnostics": []
                    }
                })]
            }
            "textDocument/diagnostic" => {
                // LSP 3.17 Pull Diagnostics (`ADR-0003 §2.3`), re-evaluating against live cross-file oracle overlays!
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("");
                let items: Vec<Value> = if let Some(doc) = self.docs.get_mut(uri) {
                    let path = uri_to_path(uri);
                    doc.diagnostics = diagnostics_with_oracle(&path, &doc.text, &self.oracle);
                    doc.diagnostics.iter().map(to_lsp_diagnostic).collect()
                } else {
                    Vec::new()
                };
                vec![json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "kind": "full",
                        "items": items
                    }
                })]
            }
            "textDocument/codeAction" => {
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("");
                let actions = self
                    .docs
                    .get_mut(uri)
                    .map(|doc| {
                        if doc.ranges.is_none()
                            && doc.diagnostics.iter().any(|d| {
                                matches!(
                                    d.code.as_str(),
                                    "PREMIER_E243" | "PREMIER_E101" | "PREMIER_E210"
                                )
                            })
                        {
                            doc.ranges = Some((
                                premier_oxc::durable_handler_ctx_ranges(uri, &doc.text),
                                premier_oxc::function_ranges(uri, &doc.text),
                            ));
                        }
                        let (ctx_ranges, fn_ranges) = doc
                            .ranges
                            .as_ref()
                            .map_or((&[][..], &[][..]), |(c, f)| (c.as_slice(), f.as_slice()));
                        build_quick_fixes(
                            uri,
                            &doc.text,
                            &doc.diagnostics,
                            ctx_ranges,
                            fn_ranges,
                            &params["range"],
                        )
                    })
                    .unwrap_or_default();
                vec![json!({ "jsonrpc": "2.0", "id": id, "result": actions })]
            }
            "shutdown" => {
                self.shutdown_received = true;
                vec![json!({ "jsonrpc": "2.0", "id": id, "result": Value::Null })]
            }
            // A request must be answered or the client waits; notifications and replies have no answer.
            _ if id.is_some() && !method.is_empty() => vec![json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })],
            _ => vec![],
        }
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn uri_to_path(uri: &str) -> PathBuf {
    let rest = if let Some(r) = uri.strip_prefix("file://localhost") {
        r
    } else if let Some(r) = uri.strip_prefix("file://") {
        r
    } else {
        uri
    };
    let decoded = percent_decode(rest);
    // Windows `file:///C:/foo/bar.ts` or `file:///c%3A/foo%20bar/main.ts` -> `C:/foo bar/main.ts`
    let cleaned = if decoded.starts_with('/') && decoded.as_bytes().get(2) == Some(&b':') {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    PathBuf::from(cleaned)
}

/// What `premier-compile compile` would report using the shared cross-file `ProjectTypeOracle`,
/// minus "nothing to compile": most files an editor opens are not Cells.
fn diagnostics_with_oracle(
    path: &std::path::Path,
    text: &str,
    oracle: &ProjectTypeOracle,
) -> Vec<PremierDiagnostic> {
    let path_str = path.to_string_lossy();
    let cfg = premier_ir::build_cfg_module_with_oracle(
        &path_str,
        text,
        oracle,
        EffectCheckOptions::default(),
    );
    let mut all = premier_lower::lower_cfg_module(&cfg, None).diagnostics;
    all.retain(|d| d.message != premier_ir::NO_DURABLE_DECLARATION);
    all
}

#[cfg(test)]
fn diagnostics(uri: &str, text: &str) -> Vec<PremierDiagnostic> {
    let path = uri_to_path(uri);
    let oracle = ProjectTypeOracle::new(OracleMode::DevLsp);
    oracle.set_overlay(&path, text);
    diagnostics_with_oracle(&path, text, &oracle)
}

fn to_lsp_diagnostic(d: &PremierDiagnostic) -> Value {
    let severity = match d.severity {
        DiagnosticSeverity::Error => 1,
        DiagnosticSeverity::Warning => 2,
    };
    json!({
        "range": {
            "start": { "line": d.start.line, "character": d.start.col_utf16 },
            "end": { "line": d.end.line, "character": d.end.col_utf16 }
        },
        "severity": severity,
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

/// Whether `await ctx.now()` may replace code at `pos`: the innermost function body around it is
/// a durable handler's own body (an `async` one). A nested closure, even an `async` one, runs
/// outside the handler's checkpoints, and a parameter default is not in any body.
fn can_await_at(
    fn_ranges: &[(LineCol, LineCol, bool)],
    ctx_ranges: &[(LineCol, LineCol, String)],
    pos: LineCol,
) -> bool {
    let p = (pos.line, pos.col_utf16);
    let key = |l: &LineCol| (l.line, l.col_utf16);
    fn_ranges
        .iter()
        .filter(|(s, e, _)| key(s) <= p && p <= key(e))
        .max_by_key(|(s, _, _)| key(s))
        .is_some_and(|(s, e, is_async)| {
            *is_async
                && ctx_ranges
                    .iter()
                    .any(|(cs, ce, _)| key(cs) == key(s) && key(ce) == key(e))
        })
}

fn ctx_name_at(ctx_ranges: &[(LineCol, LineCol, String)], pos: LineCol) -> &str {
    let p = (pos.line, pos.col_utf16);
    ctx_ranges
        .iter()
        .filter(|(s, e, _)| (s.line, s.col_utf16) <= p && p <= (e.line, e.col_utf16))
        .min_by_key(|(s, e, _)| (e.line.saturating_sub(s.line), e.col_utf16))
        .map(|(_, _, name)| name.as_str())
        .unwrap_or("ctx")
}

/// Quick-fixes for the cached diagnostics that touch `range`; a request without a range gets all
/// of them. Uses each enclosing durable handler's actual context parameter name.
fn build_quick_fixes(
    uri: &str,
    text: &str,
    diags: &[PremierDiagnostic],
    ctx_ranges: &[(LineCol, LineCol, String)],
    fn_ranges: &[(LineCol, LineCol, bool)],
    range: &Value,
) -> Vec<Value> {
    let wanted = range
        .is_object()
        .then(|| (position(&range["start"]), position(&range["end"])));
    let mut actions = Vec::new();
    for d in diags {
        let start = (u64::from(d.start.line), u64::from(d.start.col_utf16));
        let end = (u64::from(d.end.line), u64::from(d.end.col_utf16));
        if wanted.is_some_and(|(from, to)| end < from || to < start) {
            continue;
        }
        let ctx = ctx_name_at(ctx_ranges, d.start);
        let replacement = if d.code == "PREMIER_E243"
            && d.message.contains("Date.now")
            && can_await_at(fn_ranges, ctx_ranges, d.start)
        {
            // `await` binds looser than what can follow a call: `(await ctx.now()).toString()`.
            let after = text_after(text, d.end).trim_start();
            let wrap = after.starts_with(['.', '[', '(', '`'])
                || after.starts_with("?.")
                || after.starts_with("**")
                || (after.starts_with('!') && !after.starts_with("!="));
            Some((
                format!("Replace Date.now() with await {ctx}.now()"),
                if wrap {
                    format!("(await {ctx}.now())")
                } else {
                    format!("await {ctx}.now()")
                },
            ))
        } else if d.code == "PREMIER_E243" && d.message.contains("Math.random") {
            Some((
                format!("Replace Math.random() with {ctx}.random()"),
                format!("{ctx}.random()"),
            ))
        } else if d.code == "PREMIER_E243" && d.message.contains("crypto.randomUUID") {
            Some((
                format!("Replace crypto.randomUUID() with {ctx}.uuid()"),
                format!("{ctx}.uuid()"),
            ))
        } else if d.code == "PREMIER_E101" {
            let slice = text_slice(text, d.start, d.end).trim();
            slice.strip_prefix("await").map(|rest| {
                let expr = rest.trim();
                (
                    format!("Wrap raw await in await {ctx}.step(...)"),
                    format!("await {ctx}.step(\"step\", async () => {expr})"),
                )
            })
        } else if d.code == "PREMIER_E210" {
            let slice = text_slice(text, d.start, d.end).trim();
            if !slice.is_empty() {
                Some((
                    "Materialize iterable with Array.from(...)".to_owned(),
                    format!("Array.from({slice})"),
                ))
            } else {
                None
            }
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

/// Extract the exact UTF-8 slice between two LSP (line, UTF-16 col) positions.
fn text_slice(text: &str, start: LineCol, end: LineCol) -> &str {
    fn byte_offset(text: &str, pos: LineCol) -> Option<usize> {
        let mut offset = 0usize;
        for (line_idx, line) in text.split_inclusive('\n').enumerate() {
            if line_idx == pos.line as usize {
                let mut units = 0u32;
                for (i, ch) in line.char_indices() {
                    if units >= pos.col_utf16 {
                        return Some(offset + i);
                    }
                    units += ch.len_utf16() as u32;
                }
                return Some(offset + line.len());
            }
            offset += line.len();
        }
        None
    }
    match (byte_offset(text, start), byte_offset(text, end)) {
        (Some(s), Some(e)) if s <= e && e <= text.len() => &text[s..e],
        _ => "",
    }
}

/// The text of the document from an LSP position (line, UTF-16 column) on.
fn text_after(text: &str, pos: LineCol) -> &str {
    let Some(line) = text.split_inclusive('\n').nth(pos.line as usize) else {
        return "";
    };
    let mut units = 0;
    for (i, ch) in line.char_indices() {
        if units >= pos.col_utf16 {
            return &line[i..];
        }
        units += ch.len_utf16() as u32;
    }
    ""
}

fn parse_content_length(line: &str) -> Option<usize> {
    let (name, value) = line.split_once(':')?;
    if name.trim().eq_ignore_ascii_case("content-length") {
        value.trim().parse::<usize>().ok()
    } else {
        None
    }
}

fn main() -> ExitCode {
    // Same reason as the compiler binary: analysis recurses once per nesting level.
    match std::thread::Builder::new()
        .stack_size(premier_oxc::COMPILER_STACK_BYTES)
        .spawn(serve)
    {
        Ok(thread) => thread.join().unwrap_or_else(|_| ExitCode::from(1)),
        Err(_) => serve(), // the stack could not be reserved: ordinary documents still work
    }
}

fn serve() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    serve_io(&mut BufReader::new(stdin.lock()), &mut stdout.lock())
}

/// The JSON-RPC loop. The input ending between messages is a normal end (an editor that closed
/// the pipe); ending inside one (headers without their body, or a short body) is a failure.
fn serve_io(reader: &mut impl BufRead, out: &mut impl Write) -> ExitCode {
    let mut state = LspState::new();

    loop {
        let mut content_len: usize = 0;
        let mut in_headers = false;
        let mut line = String::new();
        loop {
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n == 0 {
                return if in_headers {
                    ExitCode::from(1)
                } else {
                    ExitCode::SUCCESS
                };
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            in_headers = true;
            if let Some(len) = parse_content_length(trimmed) {
                content_len = len;
            }
        }
        if content_len == 0 {
            continue;
        }
        if content_len > MAX_CONTENT_LENGTH {
            return ExitCode::from(1);
        }
        let mut buf = vec![0u8; content_len];
        if reader.read_exact(&mut buf).is_err() {
            return ExitCode::from(1); // the body was cut short
        }
        if let Ok(msg) = serde_json::from_slice::<Value>(&buf) {
            if msg.get("method").and_then(Value::as_str) == Some("exit") {
                return if state.shutdown_received() {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(1)
                };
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
        assert_eq!(
            names,
            [
                "codeActionProvider",
                "diagnosticProvider",
                "textDocumentSync"
            ]
        );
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

    #[test]
    fn did_close_warning_severity_header_case_and_custom_ctx_quickfix() {
        let mut lsp = LspState::new();
        let uri = "file:///app/custom.cell.ts";
        let src = "export const W = premier.durable({ name: \"w\" }, async (c) => {\n  const ts = Date.now();\n  return ts;\n});";
        let open_notifs = open(&mut lsp, uri, src);
        assert_eq!(
            open_notifs[0]["params"]["diagnostics"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let actions = lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "textDocument/codeAction",
            "params": { "textDocument": { "uri": uri } }
        }));
        let fixes = actions[0]["result"].as_array().unwrap();
        assert_eq!(fixes.len(), 1);
        assert_eq!(
            fixes[0]["edit"]["changes"][uri][0]["newText"],
            "await c.now()"
        );

        let close_notifs = lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "method": "textDocument/didClose",
            "params": { "textDocument": { "uri": uri } }
        }));
        assert_eq!(close_notifs.len(), 1);
        assert!(
            close_notifs[0]["params"]["diagnostics"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        // After didClose, codeAction finds no document
        let after_close = lsp.handle_message(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "textDocument/codeAction",
            "params": { "textDocument": { "uri": uri } }
        }));
        assert!(after_close[0]["result"].as_array().unwrap().is_empty());

        // Case-insensitive Content-Length parsing
        assert_eq!(parse_content_length("content-length: 42"), Some(42));
        assert_eq!(parse_content_length("CONTENT-LENGTH: 100"), Some(100));
        assert_eq!(parse_content_length("Content-Type: application/json"), None);

        // DiagnosticSeverity::Warning maps to LSP severity 2
        let warn_diag = PremierDiagnostic {
            code: "PREMIER_W001".into(),
            severity: DiagnosticSeverity::Warning,
            message: "warn".into(),
            start: LineCol {
                line: 0,
                col_utf16: 0,
            },
            end: LineCol {
                line: 0,
                col_utf16: 1,
            },
            suggested_fix: None,
        };
        assert_eq!(to_lsp_diagnostic(&warn_diag)["severity"], 2);
    }

    #[test]
    fn date_now_fix_is_not_offered_where_await_is_not_allowed() {
        let src = "export const W = premier.durable({ name: \"w\" }, async (ctx, input: any) => {\n  const f = () => Date.now();\n  return f();\n});";
        let diags = diagnostics("file:///w.ts", src);
        assert!(
            diags.iter().any(|d| d.message.contains("Date.now")),
            "{diags:?}"
        );
        let fixes = build_quick_fixes(
            "file:///w.ts",
            src,
            &diags,
            &premier_oxc::durable_handler_ctx_ranges("file:///w.ts", src),
            &premier_oxc::function_ranges("file:///w.ts", src),
            &Value::Null,
        );
        assert!(
            fixes
                .iter()
                .all(|f| !f["title"].as_str().unwrap().contains("await")),
            "{fixes:?}"
        );
    }

    fn await_fix_offered(src: &str) -> bool {
        let diags = diagnostics("file:///w.ts", src);
        assert!(
            diags.iter().any(|d| d.message.contains("Date.now")),
            "{diags:?}"
        );
        build_quick_fixes(
            "file:///w.ts",
            src,
            &diags,
            &premier_oxc::durable_handler_ctx_ranges("file:///w.ts", src),
            &premier_oxc::function_ranges("file:///w.ts", src),
            &Value::Null,
        )
        .iter()
        .any(|f| f["title"].as_str().unwrap().contains("await"))
    }

    #[test]
    fn date_now_fix_is_offered_only_in_the_handler_body_itself() {
        assert!(await_fix_offered(
            "export const W = premier.durable({ name: \"w\" }, async (ctx, input: any) => {\n  const t = Date.now();\n  return t;\n});"
        ));
        // A nested async closure has no checkpoints of the handler.
        assert!(!await_fix_offered(
            "export const W = premier.durable({ name: \"w\" }, async (ctx, input: any) => {\n  const f = async () => Date.now();\n  return f;\n});"
        ));
        // A parameter default is outside the handler body, and nested function parameter defaults cannot use await either.
        assert!(!await_fix_offered(
            "export const W = premier.durable({ name: \"w\" }, async (ctx, input: any, t = Date.now()) => {\n  return t;\n});"
        ));
        assert!(!await_fix_offered(
            "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  const f = (t = Date.now()) => t;\n  return f();\n});"
        ));
    }

    fn framed(msgs: &[Value]) -> Vec<u8> {
        msgs.iter()
            .flat_map(|m| {
                let body = m.to_string();
                format!("Content-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
            })
            .collect()
    }

    fn run(input: &[u8]) -> (ExitCode, String) {
        let mut out = Vec::new();
        let code = serve_io(&mut io::Cursor::new(input), &mut out);
        (code, String::from_utf8(out).unwrap())
    }

    #[test]
    fn exit_codes_follow_shutdown_and_a_cut_off_message_is_a_failure() {
        let shutdown = json!({ "jsonrpc": "2.0", "id": 1, "method": "shutdown", "params": null });
        let exit = json!({ "jsonrpc": "2.0", "method": "exit" });
        let (code, out) = run(&framed(&[shutdown.clone(), exit.clone()]));
        assert_eq!(code, ExitCode::SUCCESS);
        assert!(out.contains("\"id\":1"), "shutdown is answered: {out}");
        assert_eq!(
            run(&framed(&[exit])).0,
            ExitCode::from(1),
            "exit without shutdown"
        );
        assert_eq!(
            run(b"").0,
            ExitCode::SUCCESS,
            "the editor closed the pipe between messages"
        );
        let whole = framed(&[shutdown]);
        assert_eq!(
            run(&whole[..whole.len() - 3]).0,
            ExitCode::from(1),
            "a body cut short"
        );
        assert_eq!(
            run(b"Content-Length: 10\r\n").0,
            ExitCode::from(1),
            "headers without a body"
        );
    }

    #[test]
    fn did_change_republishes_and_unchanged_text_is_not_compiled_again() {
        let mut lsp = LspState::new();
        let uri = "file:///app/w.cell.ts";
        let bad = "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  return Date.now();\n});";
        let good = "export const W = premier.durable({ name: \"w\" }, async (ctx) => {\n  return await ctx.now();\n});";
        let change = |lsp: &mut LspState, text: &str| {
            lsp.handle_message(&json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didChange",
                "params": { "textDocument": { "uri": uri, "version": 2 }, "contentChanges": [{ "text": text }] }
            }))
        };
        let count = |notifs: &[Value]| notifs[0]["params"]["diagnostics"].as_array().unwrap().len();
        assert_eq!(count(&open(&mut lsp, uri, bad)), 1);
        assert_eq!(count(&change(&mut lsp, good)), 0);
        assert_eq!(count(&change(&mut lsp, bad)), 1);
        // A fix asks for the ranges once; the same text keeps them.
        let actions = |lsp: &mut LspState| {
            lsp.handle_message(&json!({
                "jsonrpc": "2.0", "id": 9, "method": "textDocument/codeAction",
                "params": { "textDocument": { "uri": uri } }
            }))[0]["result"]
                .as_array()
                .unwrap()
                .len()
        };
        assert_eq!(actions(&mut lsp), 1);
        assert!(lsp.docs[uri].ranges.is_some());
        assert_eq!(count(&change(&mut lsp, bad)), 1);
        assert!(
            lsp.docs[uri].ranges.is_some(),
            "same text: nothing recomputed"
        );
        assert_eq!(count(&change(&mut lsp, good)), 0);
        assert!(lsp.docs[uri].ranges.is_none());
        // No change content leaves the document as it was.
        assert!(
            lsp.handle_message(&json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didChange",
                "params": { "textDocument": { "uri": uri }, "contentChanges": [] }
            }))
            .is_empty()
        );
    }

    /// Apply each quick fix to the source and compile the result again.
    fn fixed(src: &str) -> Vec<String> {
        let mut lsp = LspState::new();
        let uri = "file:///app/fix.cell.ts";
        open(&mut lsp, uri, src);
        let out = lsp.handle_message(&json!({
            "jsonrpc": "2.0", "id": 2, "method": "textDocument/codeAction",
            "params": { "textDocument": { "uri": uri } }
        }));
        let edits = out[0]["result"].as_array().unwrap();
        assert_eq!(edits.len(), 1, "{edits:?}");
        let edit = &edits[0]["edit"]["changes"][uri][0];
        let offset = |pos: &Value| -> usize {
            let (line, col) = position(pos);
            let start: usize = src
                .split_inclusive('\n')
                .take(line as usize)
                .map(str::len)
                .sum();
            start + col as usize // ASCII sources only
        };
        let (from, to) = (
            offset(&edit["range"]["start"]),
            offset(&edit["range"]["end"]),
        );
        let text = format!(
            "{}{}{}",
            &src[..from],
            edit["newText"].as_str().unwrap(),
            &src[to..]
        );
        assert!(
            diagnostics(uri, &text).is_empty(),
            "{text}\n{:?}",
            diagnostics(uri, &text)
        );
        vec![edit["newText"].as_str().unwrap().to_owned(), text]
    }

    #[test]
    fn date_now_fix_is_parenthesized_where_a_bare_await_would_change_the_meaning() {
        let src = |expr: &str| {
            format!(
                "export const W = premier.durable({{ name: \"w\" }}, async (ctx) => {{\n  const t = {expr};\n  return t;\n}});"
            )
        };
        assert_eq!(fixed(&src("Date.now().toString()"))[0], "(await ctx.now())");
        assert_eq!(fixed(&src("Date.now() ** 2"))[0], "(await ctx.now())");
        assert_eq!(
            fixed(&src("Date.now()[\"valueOf\"]()"))[0],
            "(await ctx.now())"
        );
        assert_eq!(fixed(&src("Date.now() + 1"))[0], "await ctx.now()");
        assert_eq!(fixed(&src("Date.now()"))[0], "await ctx.now()");
    }
}
