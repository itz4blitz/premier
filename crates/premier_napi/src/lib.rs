// SPDX-License-Identifier: MIT OR Apache-2.0
//! Node-API bindings for the Premier compiler. No Node handles enter the compiler thread.
use napi::bindgen_prelude::{Buffer, BufferSlice};
use napi_derive::napi;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU32, Ordering},
    },
};

#[napi]
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[napi(object)]
pub struct CompileOutput {
    pub code: Buffer,
    pub source_map: Buffer,
    pub metadata: Buffer,
}

#[napi(object)]
pub struct SessionStats {
    pub compilations: u32,
    pub hits: u32,
    pub generation: u32,
}

#[derive(Hash, Eq, PartialEq)]
struct Key {
    file: String,
    hash: blake3::Hash,
    strict: bool,
}

struct Compilation {
    code: String,
    source_map: String,
    metadata: Vec<u8>,
    dependencies: Vec<PathBuf>,
}

fn compile(source: &str, file: &str, strict: bool) -> Compilation {
    let oracle = premier_analyzer::ProjectTypeOracle::new(premier_analyzer::OracleMode::Strict);
    oracle.set_overlay(file, source);
    let cfg = premier_ir::build_cfg_module_with_oracle(
        file,
        source,
        &oracle,
        premier_analyzer::EffectCheckOptions {
            strict_unknown: strict,
        },
    );
    let dependencies = if cfg.parse_errors.is_empty() {
        oracle
            .indexed_dependencies(Path::new(file))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut data = json!({ "file": file, "dependencies": dependencies });
    let mut code = String::new();
    let mut source_map = String::new();
    let diagnostics = if cfg.diagnostics.is_empty() {
        let lowered = premier_lower::lower_cfg_module(&cfg, None);
        if lowered.diagnostics.is_empty() {
            data["outPath"] = json!(null);
            data["functions"] = json!(lowered.functions);
            code = lowered.js_code;
            source_map = lowered.source_map;
        }
        json!(lowered.diagnostics)
    } else {
        json!(cfg.diagnostics)
    };
    let ok = diagnostics.as_array().is_some_and(Vec::is_empty);
    let metadata =
        json!({ "ok": ok, "exitCode": u8::from(!ok), "data": data, "diagnostics": diagnostics })
            .to_string()
            .into_bytes();
    Compilation {
        code,
        source_map,
        metadata,
        dependencies,
    }
}

fn verify_lockfile_bytes(bytes: &[u8]) -> Result<String, String> {
    let doc = serde_json::from_slice(bytes).map_err(|err| err.to_string())?;
    premier_lock::verify_lockfile_integrity(&doc).map_err(|err| err.to_string())
}

#[napi]
#[derive(Default)]
pub struct PremierCompilerSession {
    modules: Mutex<HashMap<Key, Arc<OnceLock<Compilation>>>>,
    compilations: AtomicU32,
    hits: AtomicU32,
    generation: AtomicU32,
}

impl PremierCompilerSession {
    fn get(
        &self,
        file: String,
        bytes: &[u8],
        strict: bool,
    ) -> Result<Arc<OnceLock<Compilation>>, String> {
        let source = std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
        let key = Key {
            file: file.clone(),
            hash: blake3::hash(bytes),
            strict,
        };
        // Hold the map guard only for lookup. Recursive imports and invalidation must never
        // wait on a guard that a compiler thread already holds.
        let slot = {
            let mut modules = self.modules.lock().unwrap_or_else(|e| e.into_inner());
            if !modules.contains_key(&key) {
                modules.retain(|other, _| other.file != file || other.strict != strict);
                if modules.len() >= 256 {
                    modules.clear();
                }
            }
            modules.entry(key).or_default().clone()
        };
        if slot.get().is_none() {
            let mut hit = true;
            std::thread::scope(|scope| {
                std::thread::Builder::new()
                    .stack_size(premier_oxc::COMPILER_STACK_BYTES)
                    .spawn_scoped(scope, || {
                        slot.get_or_init(|| {
                            hit = false;
                            self.compilations.fetch_add(1, Ordering::Relaxed);
                            compile(source, &file, strict)
                        });
                    })
                    .map_err(|err| err.to_string())?
                    .join()
                    .map_err(|_| "Premier compiler thread panicked".to_owned())
            })?;
            if hit {
                self.hits.fetch_add(1, Ordering::Relaxed);
            }
        } else {
            self.hits.fetch_add(1, Ordering::Relaxed);
        }
        Ok(slot)
    }
}

#[napi]
impl PremierCompilerSession {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn compile_source(
        &self,
        source: BufferSlice<'_>,
        file: String,
        strict: bool,
    ) -> napi::Result<CompileOutput> {
        let slot = self
            .get(file, &source, strict)
            .map_err(napi::Error::from_reason)?;
        let result = slot.get().expect("session lookup initialized the slot");
        // Each JS consumer owns mutable buffers. Never expose aliased cache bytes to V8.
        Ok(CompileOutput {
            code: Buffer::from(result.code.as_bytes().to_vec()),
            source_map: Buffer::from(result.source_map.as_bytes().to_vec()),
            metadata: Buffer::from(result.metadata.clone()),
        })
    }

    #[napi]
    pub fn verify_lockfile(&self, bytes: BufferSlice<'_>) -> napi::Result<String> {
        verify_lockfile_bytes(&bytes).map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn invalidate(&self, files: Option<Vec<String>>) {
        let mut modules = self.modules.lock().unwrap_or_else(|e| e.into_inner());
        self.generation.fetch_add(1, Ordering::Relaxed);
        if let Some(files) = files {
            let dirty: HashSet<_> = files.into_iter().map(PathBuf::from).collect();
            modules.retain(|key, slot| {
                !dirty.contains(Path::new(&key.file))
                    && slot.get().is_some_and(|c| {
                        c.dependencies
                            .iter()
                            .all(|dependency| !dirty.contains(dependency))
                    })
            });
        } else {
            modules.clear();
        }
    }

    #[napi]
    pub fn stats(&self) -> SessionStats {
        SessionStats {
            compilations: self.compilations.load(Ordering::Relaxed),
            hits: self.hits.load(Ordering::Relaxed),
            generation: self.generation.load(Ordering::Relaxed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn concurrent_transforms_share_the_same_compilation() {
        let s = PremierCompilerSession::new();
        let start = Barrier::new(4);
        let source = br#"export const Test = premier.durable({ name: "test" }, async (ctx, input: string) => {
            await ctx.sleep("wait", "1s");
            return input;
        });"#;
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        s.get("fixture.cell.ts".into(), source, false).unwrap()
                    })
                })
                .collect();
            let outputs: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
            assert!(!outputs[0].get().unwrap().code.is_empty());
            assert!(outputs.iter().all(|v| Arc::ptr_eq(v, &outputs[0])));
        });
        assert_eq!(s.stats().compilations, 1);
        assert_eq!(s.stats().hits, 3);
        s.invalidate(Some(vec!["fixture.cell.ts".into()]));
        s.get("fixture.cell.ts".into(), source, false).unwrap();
        assert_eq!(s.stats().compilations, 2);
    }

    #[test]
    fn verify_lockfile_bytes_accepts_valid_and_rejects_invalid_documents() {
        let mut doc = json!({
            "schemaVersion": "1.0",
            "modules": {
                "app.cell.ts": {
                    "exports": {}
                }
            }
        });
        let expected_hash =
            premier_lock::compute_lock_hash(&doc).expect("lock hash computation should succeed");
        doc["integrity"] = json!(expected_hash);

        let valid_bytes = serde_json::to_vec(&doc).unwrap();
        let verified = verify_lockfile_bytes(&valid_bytes).expect("valid lockfile must verify");
        assert_eq!(verified, expected_hash);

        // Tamper with payload after signing -> integrity mismatch
        let mut tampered = doc.clone();
        tampered["schemaVersion"] = json!("2.0");
        let tampered_bytes = serde_json::to_vec(&tampered).unwrap();
        assert!(verify_lockfile_bytes(&tampered_bytes).is_err());

        // Missing integrity field -> error
        let missing = json!({ "schemaVersion": "1.0" });
        assert!(verify_lockfile_bytes(&serde_json::to_vec(&missing).unwrap()).is_err());

        // Malformed JSON -> error
        assert!(verify_lockfile_bytes(b"{not valid json").is_err());
    }

    #[test]
    fn compile_and_session_handle_parse_diagnostic_and_utf8_errors() {
        let s = PremierCompilerSession::new();

        // Invalid UTF-8 bytes fail cleanly before compilation
        assert!(s.get("bad_utf8.ts".into(), &[0xff, 0xfe], false).is_err());

        // Syntax / parse error produces ok=false, exitCode=1, empty code & dependencies
        let syntax_err = b"export const broken = ( ;;;";
        let slot = s.get("broken.ts".into(), syntax_err, false).unwrap();
        let compiled = slot.get().unwrap();
        assert!(compiled.code.is_empty());
        assert!(compiled.dependencies.is_empty());
        let meta: serde_json::Value = serde_json::from_slice(&compiled.metadata).unwrap();
        assert_eq!(meta["ok"], json!(false));
        assert_eq!(meta["exitCode"], json!(1));
        assert!(
            meta["diagnostics"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty())
        );

        // Analyzer diagnostic error (E101 raw Promise await) produces ok=false with diagnostic code
        let e101_src = br#"
            declare function rawFetch(): Promise<string>;
            export const wf = premier.durable({ name: "wf" }, async (ctx) => {
                return await rawFetch();
            });
        "#;
        let slot = s.get("e101.cell.ts".into(), e101_src, false).unwrap();
        let compiled = slot.get().unwrap();
        assert!(compiled.code.is_empty());
        let meta: serde_json::Value = serde_json::from_slice(&compiled.metadata).unwrap();
        assert_eq!(meta["ok"], json!(false));
        assert_eq!(meta["exitCode"], json!(1));
        let codes: Vec<_> = meta["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|d| d["code"].as_str())
            .collect();
        assert!(
            codes.contains(&"PREMIER_E101"),
            "got diagnostics: {codes:?}"
        );

        // Full invalidation clears cache and increments generation
        let gen_before = s.stats().generation;
        s.invalidate(None);
        assert_eq!(s.stats().generation, gen_before + 1);
    }

    #[test]
    fn session_recovers_after_modules_mutex_poison() {
        let s = Arc::new(PremierCompilerSession::new());
        let poisoned = Arc::clone(&s);
        let handle = std::thread::spawn(move || {
            let _guard = poisoned.modules.lock().unwrap();
            panic!("simulated panic holding session map lock");
        });
        assert!(handle.join().is_err());
        assert!(s.modules.is_poisoned());

        let source = br#"export const x = 1;"#;
        let slot = s.get("recovered.ts".into(), source, false).unwrap();
        assert!(slot.get().is_some());
        s.invalidate(None);
        assert_eq!(s.stats().generation, 1);
    }
}
