// SPDX-License-Identifier: MIT OR Apache-2.0
//! Local single-file compiler for browser workers.

use premier_cde::{Profile, Value as CdeValue, encode_framed};
use premier_lock::{DiffOptions, GeneratedLockfile, LockSourceFile};
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, json};

const FILE: &str = "playground.cell.ts";
const MAX_SOURCE: usize = 64 * 1024;
const MAX_REQUEST: usize = 384 * 1024;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    source: String,
    baseline: Option<String>,
    #[serde(default)]
    syntax_only: bool,
    #[serde(default)]
    input: Option<Input>,
}

fn error(message: &str) -> Value {
    json!({"ok":false, "diagnostics":[{"code":"PLAYGROUND", "severity":"Error", "message": message}]})
}

fn lock(source: &str) -> Result<GeneratedLockfile, Value> {
    let lock = premier_lock::generate_lockfile(&[LockSourceFile {
        module_path: FILE.to_owned(),
        source: source.to_owned(),
    }])
    .map_err(|e| error(&e.to_string()))?;
    if lock.diagnostics.is_empty() {
        Ok(lock)
    } else {
        Err(json!({"ok":false,"diagnostics":lock.diagnostics}))
    }
}

// Read the supplied JSON in JS property order. Going through serde_json::Value
// here could sort the keys and change the StorageLocal bytes.
struct Input(CdeValue);

impl<'de> Deserialize<'de> for Input {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct InputVisitor;
        impl<'de> de::Visitor<'de> for InputVisitor {
            type Value = Input;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON input")
            }
            fn visit_unit<E>(self) -> Result<Input, E> {
                Ok(Input(CdeValue::Null))
            }
            fn visit_bool<E>(self, v: bool) -> Result<Input, E> {
                Ok(Input(CdeValue::Bool(v)))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Input, E> {
                self.visit_f64(v as f64)
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Input, E> {
                self.visit_f64(v as f64)
            }
            fn visit_f64<E>(self, v: f64) -> Result<Input, E> {
                Ok(Input(CdeValue::Number(v)))
            }
            fn visit_str<E>(self, v: &str) -> Result<Input, E> {
                Ok(Input(CdeValue::Text(v.to_owned())))
            }
            fn visit_seq<S: de::SeqAccess<'de>>(self, mut seq: S) -> Result<Input, S::Error> {
                let mut items = Vec::new();
                while let Some(Input(item)) = seq.next_element()? {
                    items.push(item);
                }
                Ok(Input(CdeValue::Array(items)))
            }
            fn visit_map<M: de::MapAccess<'de>>(self, mut map: M) -> Result<Input, M::Error> {
                let mut fields = Vec::new();
                while let Some((key, Input(value))) = map.next_entry()? {
                    fields.push((key, value));
                }
                Ok(Input(CdeValue::Object(fields)))
            }
        }
        d.deserialize_any(InputVisitor)
    }
}

fn compile(request: Request) -> Result<Value, Value> {
    let Request {
        source,
        baseline,
        syntax_only,
        input,
    } = request;
    if source.len() > MAX_SOURCE || baseline.as_ref().is_some_and(|s| s.len() > MAX_SOURCE) {
        return Err(error("Source exceeds 64 KiB"));
    }
    if syntax_only {
        let check = premier_oxc::check_typescript_source(FILE, &source);
        return Ok(
            json!({"ok":check.diagnostics.is_empty() && check.parse_errors.is_empty(),
            "diagnostics":check.diagnostics,"parseErrors":check.parse_errors}),
        );
    }
    let oracle = premier_analyzer::ProjectTypeOracle::new(premier_analyzer::OracleMode::Strict);
    oracle.set_overlay(FILE, &source);
    let cfg = premier_ir::build_cfg_module_with_oracle(FILE, &source, &oracle, Default::default());
    let lowered = premier_lower::lower_cfg_module(&cfg, None);
    if !lowered.diagnostics.is_empty() {
        return Err(json!({"ok":false,"diagnostics":lowered.diagnostics}));
    }
    let current = lock(&source)?;
    let diff = match baseline {
        Some(old) if old != source => {
            let baseline_lock = lock(&old).map_err(|_| error("Invalid baseline"))?;
            Some(premier_lock::diff_lockfiles(
                &baseline_lock.document,
                &current.document,
                DiffOptions::default(),
            ))
        }
        _ => None,
    };
    let mut frames = Vec::new();
    let input = input.map_or(CdeValue::Null, |v| v.0);
    let mut frame_bytes = 0usize;
    for function in &cfg.functions {
        let slots = function
            .param_input
            .iter()
            .map(|name| (name.clone(), input.clone()))
            .collect();
        let bytes = encode_framed(&CdeValue::Object(slots), Profile::StorageLocal)
            .map_err(|e| error(e.code))?;
        frame_bytes += bytes.len();
        if frame_bytes > MAX_RESPONSE / 4 {
            return Err(error("Entry frames exceed the playground limit"));
        }
        frames.push(bytes);
    }
    Ok(json!({
        "ok":true,
        "functions":lowered.functions,
        "jsCode":lowered.js_code,
        "sourceMap":lowered.source_map,
        "lock":current.document,
        "diff":diff,
        "entryFrames":frames,
        "diagnostics":[]
    }))
}

pub fn process_message(bytes: &[u8]) -> Vec<u8> {
    let result = if bytes.len() > MAX_REQUEST {
        error("Request exceeds 384 KiB")
    } else {
        serde_json::from_slice(bytes)
            .map_err(|_| error("Invalid compiler request"))
            .and_then(compile)
            .unwrap_or_else(|e| e)
    };
    serde_json::to_vec(&result)
        .ok()
        .filter(|out| out.len() <= MAX_RESPONSE)
        .unwrap_or_else(|| {
            br#"{"ok":false,"diagnostics":[{"message":"Compiler result too large"}]}"#.to_vec()
        })
}

// One worker owns one instance. The host writes into a Rust-owned buffer and
// reads the replacement immediately after compile. Neither side frees a foreign pointer.
#[cfg(target_arch = "wasm32")]
mod abi {
    use std::cell::RefCell;

    thread_local! {
        static MESSAGE: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn request(len: usize) -> *mut u8 {
        MESSAGE.with_borrow_mut(|buf| {
            buf.clear();
            if len == 0 || len > super::MAX_REQUEST {
                return std::ptr::null_mut();
            }
            buf.resize(len, 0);
            buf.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn compile() -> *const u8 {
        MESSAGE.with_borrow_mut(|buf| {
            *buf = super::process_message(buf);
            buf.as_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn response_len() -> usize {
        MESSAGE.with_borrow(Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCE: &str = r#"
        import { premier } from "@premierdev/core";
        export const reminder = premier.durable({ name: "reminder" },
            async (ctx, input: { id: string }) => {
                await ctx.sleep("wait", "2h");
                return input.id;
            }
        );"#;

    fn run(request: Value) -> Value {
        serde_json::from_slice(&process_message(request.to_string().as_bytes())).unwrap()
    }

    #[test]
    fn real_checkpoint_and_lock_diff() {
        let request = json!({
            "source":SOURCE, "baseline":SOURCE.replace("2h", "3h"), "input":{"id":"abc"}
        });
        let result = run(request.clone());
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["functions"][0]["checkpoints"][0]["kind"], "Sleep");
        assert!(result["jsCode"].as_str().unwrap().contains("switch"));
        assert!(result["diff"]["overallClass"].is_string());
        assert_eq!(run(request), result);
    }

    #[test]
    fn storage_preserves_input_order_and_nested_values() {
        let Input(value) = serde_json::from_str(r#"{"z":[1,null,false],"a":-2.5}"#).unwrap();
        assert_eq!(
            value,
            CdeValue::Object(vec![
                (
                    "z".into(),
                    CdeValue::Array(vec![
                        CdeValue::Number(1.),
                        CdeValue::Null,
                        CdeValue::Bool(false)
                    ])
                ),
                ("a".into(), CdeValue::Number(-2.5)),
            ])
        );
    }

    #[test]
    fn rejects_invalid_messages_and_oversize_source() {
        for bytes in [b"{}".to_vec(), vec![0; MAX_REQUEST + 1]] {
            let result: Value = serde_json::from_slice(&process_message(&bytes)).unwrap();
            assert_eq!(result["ok"], false);
        }
        let result = run(json!({"source":"a".repeat(MAX_SOURCE+1)}));
        assert_eq!(result["ok"], false);
        assert!(
            result["diagnostics"][0]["message"]
                .as_str()
                .unwrap()
                .contains("64 KiB")
        );
    }
}
