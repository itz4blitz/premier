// SPDX-License-Identifier: MIT OR Apache-2.0
//! Three-Class `types.lock` v1 Evolution Classifier (`Class A / B / C`), Expand-and-Contract DB
//! Gate (`PREMIER_E404` / `PREMIER_W302`), and CI Security Gate (`PREMIER_E301` / `PREMIER_E306`)
//! (`ADR-0008 §2.2–§2.3`, `ADR-0018 §2.2`).

use crate::stir::{
    SubtypeError, SubtypeMode, TypeArena, TypeId, check_storable, check_wire,
    import_lock_types_registry, is_subtype,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EvolutionClass {
    #[serde(rename = "ClassA_AutoUpgrade")]
    ClassA,
    #[serde(rename = "ClassB_LensResolved")]
    ClassBResolved,
    #[serde(rename = "ClassB_TransformRequired")]
    ClassB,
    #[serde(rename = "ClassC_ControlFlowBreaking")]
    ClassC,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockDiffDiagnostic {
    pub code: String,
    pub severity: String, // "error" | "warning"
    pub registry: String,
    pub symbol: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_fix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDiffEntry {
    pub registry: String,
    pub symbol: String,
    pub evolution_class: EvolutionClass,
    pub breaking: bool,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DiffOptions {
    pub check_db: bool,
    pub check_security: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockDiffReport {
    pub overall_class: EvolutionClass,
    pub ok: bool,
    pub entries: Vec<SymbolDiffEntry>,
    pub diagnostics: Vec<LockDiffDiagnostic>,
}

fn worst_class(a: EvolutionClass, b: EvolutionClass) -> EvolutionClass {
    let rank = |c: EvolutionClass| match c {
        EvolutionClass::ClassA => 0,
        EvolutionClass::ClassBResolved => 1,
        EvolutionClass::ClassB => 2,
        EvolutionClass::ClassC => 3,
    };
    if rank(b) > rank(a) { b } else { a }
}

fn empty_map() -> Map<String, Value> {
    Map::new()
}

fn obj_of<'a>(doc: &'a Value, key: &str) -> &'a Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    doc.get(key)
        .and_then(Value::as_object)
        .unwrap_or_else(|| EMPTY.get_or_init(empty_map))
}

fn str_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

struct MigrationIndex {
    /// `(registry, targetSymbol, fromHash, toHash) -> phase`
    exact: HashMap<(String, String, String, String), String>,
    /// Active expand/dual migrations for warning checks
    active_non_contract: Vec<(String, String, String)>,
}

fn index_migrations(new_doc: &Value) -> MigrationIndex {
    let mut exact = HashMap::new();
    let mut active_non_contract = Vec::new();
    if let Some(arr) = new_doc.get("migrations").and_then(Value::as_array) {
        for item in arr {
            let reg = item["registry"].as_str().unwrap_or("").to_owned();
            let sym = item["targetSymbol"].as_str().unwrap_or("").to_owned();
            let from = item["fromHash"].as_str().unwrap_or("").to_owned();
            let to = item["toHash"].as_str().unwrap_or("").to_owned();
            let phase = item["phase"].as_str().unwrap_or("expand").to_owned();
            if phase == "expand" || phase == "dual" {
                active_non_contract.push((reg.clone(), sym.clone(), phase.clone()));
            }
            exact.insert((reg, sym, from, to), phase);
        }
    }
    MigrationIndex {
        exact,
        active_non_contract,
    }
}

fn subtype_hashes(
    arena: &TypeArena,
    old_map: &HashMap<String, TypeId>,
    new_map: &HashMap<String, TypeId>,
    sub_hash: &str,
    sup_hash: &str,
    sub_from_old: bool,
    sup_from_old: bool,
) -> Result<bool, SubtypeError> {
    let sub_tid = if sub_from_old {
        old_map.get(sub_hash)
    } else {
        new_map.get(sub_hash)
    };
    let sup_tid = if sup_from_old {
        old_map.get(sup_hash)
    } else {
        new_map.get(sup_hash)
    };
    let Some(&a) = sub_tid else {
        return Err(SubtypeError::Poisoned(format!(
            "missing type hash {sub_hash}"
        )));
    };
    let Some(&b) = sup_tid else {
        return Err(SubtypeError::Poisoned(format!(
            "missing type hash {sup_hash}"
        )));
    };
    is_subtype(a, b, arena, SubtypeMode::LockStrict)
}

/// Compare two `types.lock` v1 documents (`old_doc` -> `new_doc`), classifying every change into
/// Class A / B / C and running optional `--db` (Expand-and-Contract) and `--security` gates.
pub fn diff_lockfiles(old_doc: &Value, new_doc: &Value, opts: DiffOptions) -> LockDiffReport {
    let mut arena = TypeArena::new();
    let old_types = import_lock_types_registry(obj_of(old_doc, "types"), &mut arena);
    let new_types = import_lock_types_registry(obj_of(new_doc, "types"), &mut arena);
    let migrations = index_migrations(new_doc);

    let mut overall = EvolutionClass::ClassA;
    let mut entries: Vec<SymbolDiffEntry> = Vec::new();
    let mut diagnostics: Vec<LockDiffDiagnostic> = Vec::new();

    // =========================================================================
    // 1. Workflows (Operational Soundness Theorem, ADR-0008 §2.2 & ADR-0018 §2.2)
    // =========================================================================
    let old_wfs = obj_of(old_doc, "workflows");
    let new_wfs = obj_of(new_doc, "workflows");

    for (wf_name, old_wf) in old_wfs {
        let Some(new_wf) = new_wfs.get(wf_name) else {
            let msg = format!(
                "workflow `{wf_name}` was removed while in-flight executions may still exist"
            );
            overall = worst_class(overall, EvolutionClass::ClassC);
            entries.push(SymbolDiffEntry {
                registry: "workflows".into(),
                symbol: wf_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg.clone()],
            });
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "workflows".into(),
                symbol: wf_name.clone(),
                message: msg,
                suggested_fix: Some("Keep the workflow pinned via `pinVersion` until all in-flight executions drain".into()),
            });
            continue;
        };

        let mut wf_class = EvolutionClass::ClassA;
        let mut wf_reasons: Vec<String> = Vec::new();
        let old_fn_hash = old_wf["functionHash"].as_str().unwrap_or("");
        let new_fn_hash = new_wf["functionHash"].as_str().unwrap_or("");
        let wf_level_lens = old_fn_hash != new_fn_hash
            && migrations.exact.contains_key(&(
                "workflows".into(),
                wf_name.clone(),
                old_fn_hash.to_owned(),
                new_fn_hash.to_owned(),
            ));

        // Invariant 5: Covariant workflow return type `Return(V2) <: Return(V1)`.
        if let (Some(old_ret), Some(new_ret)) = (
            old_wf["returnTypeHash"].as_str(),
            new_wf["returnTypeHash"].as_str(),
        ) {
            match subtype_hashes(
                &arena, &old_types, &new_types, new_ret, old_ret, false, true,
            ) {
                Ok(true) => {}
                Ok(false) => {
                    wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                    let msg = format!(
                        "workflow `{wf_name}` return type is no longer a subtype of the previous return type"
                    );
                    wf_reasons.push(msg.clone());
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E403".into(),
                        severity: "error".into(),
                        registry: "workflows".into(),
                        symbol: wf_name.clone(),
                        message: msg,
                        suggested_fix: Some(
                            "Preserve return type covariance or pin the previous version".into(),
                        ),
                    });
                }
                Err(SubtypeError::Poisoned(why)) => {
                    wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                    let msg = format!(
                        "workflow `{wf_name}` return type failed strict subtype check: {why}"
                    );
                    wf_reasons.push(msg.clone());
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E403".into(),
                        severity: "error".into(),
                        registry: "workflows".into(),
                        symbol: wf_name.clone(),
                        message: msg,
                        suggested_fix: Some(
                            "Replace `any`/unresolved types with concrete Storable types".into(),
                        ),
                    });
                }
            }
        }

        // Check every active suspension point L in V1.
        let old_sps = obj_of(old_wf, "suspensionPoints");
        let new_sps = obj_of(new_wf, "suspensionPoints");

        // Build alias lookup: `aliasOf -> newLabel` and enforce 1:1 injectivity.
        let mut alias_targets: HashMap<String, Vec<String>> = HashMap::new();
        for (new_lbl, new_sp) in new_sps {
            if let Some(alias) = new_sp.get("aliasOf").and_then(Value::as_str) {
                alias_targets
                    .entry(alias.to_owned())
                    .or_default()
                    .push(new_lbl.clone());
            }
        }

        for (old_lbl, old_sp) in old_sps {
            // Invariant 1: Label preservation (exact match or injective `aliasOf`).
            let matched: Option<(&str, &Value)> = if let Some(sp) = new_sps.get(old_lbl) {
                Some((old_lbl.as_str(), sp))
            } else if let Some(targets) = alias_targets.get(old_lbl) {
                if targets.len() == 1 {
                    let t = &targets[0];
                    new_sps.get(t).map(|sp| (t.as_str(), sp))
                } else {
                    // Non-injective split of one old label into multiple new labels -> Class C!
                    wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                    let msg = format!(
                        "workflow `{wf_name}` checkpoint `{old_lbl}` was split non-injectively across [{}]",
                        targets.join(", ")
                    );
                    wf_reasons.push(msg.clone());
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E403".into(),
                        severity: "error".into(),
                        registry: "workflows".into(),
                        symbol: format!("{wf_name}.{old_lbl}"),
                        message: msg,
                        suggested_fix: Some(
                            "Use a 1:1 injective `aliasOf` or pin the previous version".into(),
                        ),
                    });
                    continue;
                }
            } else {
                None
            };

            let Some((_, new_sp)) = matched else {
                wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                let auto_hint = if old_sp["labelKind"].as_str() == Some("auto") {
                    " (auto-labeled checkpoint shifted or removed)"
                } else {
                    ""
                };
                let msg = format!(
                    "workflow `{wf_name}` checkpoint `{old_lbl}` was removed or shifted{auto_hint}"
                );
                wf_reasons.push(msg.clone());
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E403".into(),
                    severity: "error".into(),
                    registry: "workflows".into(),
                    symbol: format!("{wf_name}.{old_lbl}"),
                    message: msg,
                    suggested_fix: Some(
                        "Give checkpoints explicit stable labels, add an injective `aliasOf`, or pin the previous build with `pinVersion`".into(),
                    ),
                });
                continue;
            };

            // Auto-label shift guard for manually-named auto labels: if an auto label exists and
            // new suspension points were added without explicit alias, warn/flag if unanchored.
            let old_kind = old_sp["kind"].as_str().unwrap_or("");
            let new_kind = new_sp["kind"].as_str().unwrap_or("");
            let old_loops = str_vec(old_sp.get("enclosingLoops"));
            let new_loops = str_vec(new_sp.get("enclosingLoops"));
            let old_handlers = str_vec(old_sp.get("enclosingHandlers"));
            let new_handlers = str_vec(new_sp.get("enclosingHandlers"));

            // Invariant 2: Control-flow & handler stack identity.
            if old_kind != new_kind || old_loops != new_loops || old_handlers != new_handlers {
                wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                let mut detail = Vec::new();
                if old_kind != new_kind {
                    detail.push(format!("kind changed ({old_kind} -> {new_kind})"));
                }
                if old_loops != new_loops {
                    detail.push(format!(
                        "enclosingLoops changed ({old_loops:?} -> {new_loops:?})"
                    ));
                }
                if old_handlers != new_handlers {
                    detail.push(format!(
                        "enclosingHandlers changed ({old_handlers:?} -> {new_handlers:?})"
                    ));
                }
                let msg = format!(
                    "workflow `{wf_name}` checkpoint `{old_lbl}` control-flow/handler skeleton changed: {}",
                    detail.join("; ")
                );
                wf_reasons.push(msg.clone());
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E403".into(),
                    severity: "error".into(),
                    registry: "workflows".into(),
                    symbol: format!("{wf_name}.{old_lbl}"),
                    message: msg,
                    suggested_fix: Some(
                        "Pin the previous workflow version via `pinVersion`".into(),
                    ),
                });
                continue;
            }

            // Invariant 3 & 4: Covariant frame subtyping `Frame(V1, L) <: Frame(V2, L)` and
            // covariant await result `AwaitResult(V1, L) <: AwaitResult(V2, L)`.
            let old_slots = obj_of(old_sp, "liveSlots");
            let new_slots = obj_of(new_sp, "liveSlots");
            let mut frame_issues: Vec<String> = Vec::new();
            let mut poisoned = false;

            for (slot_name, new_slot) in new_slots {
                let new_req = new_slot["required"].as_bool().unwrap_or(true);
                let new_th = new_slot["typeHash"].as_str().unwrap_or("");
                if let Some(old_slot) = old_slots.get(slot_name) {
                    let old_req = old_slot["required"].as_bool().unwrap_or(true);
                    let old_th = old_slot["typeHash"].as_str().unwrap_or("");
                    if !old_req && new_req {
                        frame_issues.push(format!(
                            "live slot `{slot_name}` tightened from optional to required"
                        ));
                    }
                    match subtype_hashes(
                        &arena, &old_types, &new_types, old_th, new_th, true, false,
                    ) {
                        Ok(true) => {}
                        Ok(false) => {
                            frame_issues.push(format!(
                                "live slot `{slot_name}` type is incompatible (`{old_th}` </: `{new_th}`)"
                            ));
                        }
                        Err(SubtypeError::Poisoned(why)) => {
                            poisoned = true;
                            frame_issues.push(format!(
                                "live slot `{slot_name}` failed strict subtype check: {why}"
                            ));
                        }
                    }
                } else if new_req {
                    frame_issues.push(format!(
                        "new required live slot `{slot_name}` missing from V1 frame"
                    ));
                }
            }

            if let (Some(old_aw), Some(new_aw)) = (
                old_sp["awaitResultHash"].as_str(),
                new_sp["awaitResultHash"].as_str(),
            ) {
                match subtype_hashes(&arena, &old_types, &new_types, old_aw, new_aw, true, false) {
                    Ok(true) => {}
                    Ok(false) => {
                        frame_issues.push(format!(
                            "awaitResultHash incompatible (`{old_aw}` </: `{new_aw}`)"
                        ));
                    }
                    Err(SubtypeError::Poisoned(why)) => {
                        poisoned = true;
                        frame_issues.push(format!(
                            "awaitResultHash failed strict subtype check: {why}"
                        ));
                    }
                }
            }

            if !frame_issues.is_empty() {
                if poisoned {
                    wf_class = worst_class(wf_class, EvolutionClass::ClassC);
                    let msg = format!(
                        "workflow `{wf_name}` checkpoint `{old_lbl}` poisoned under LockStrict: {}",
                        frame_issues.join("; ")
                    );
                    wf_reasons.push(msg.clone());
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E403".into(),
                        severity: "error".into(),
                        registry: "workflows".into(),
                        symbol: format!("{wf_name}.{old_lbl}"),
                        message: msg,
                        suggested_fix: Some(
                            "Eliminate `any` / unresolved types before upgrading".into(),
                        ),
                    });
                } else {
                    // The runtime selects a migration chain by workflow hash before
                    // inspecting individual frames. A frame-only lens cannot unblock it.
                    if wf_level_lens {
                        wf_class = worst_class(wf_class, EvolutionClass::ClassBResolved);
                        wf_reasons.push(format!(
                            "checkpoint `{old_lbl}` frame change resolved by workflow upgrade lens ({})",
                            frame_issues.join("; ")
                        ));
                    } else {
                        wf_class = worst_class(wf_class, EvolutionClass::ClassB);
                        let msg = format!(
                            "workflow `{wf_name}` checkpoint `{old_lbl}` requires a forward frame upgrade lens: {}",
                            frame_issues.join("; ")
                        );
                        wf_reasons.push(msg.clone());
                        diagnostics.push(LockDiffDiagnostic {
                            code: "PREMIER_E402".into(),
                            severity: "error".into(),
                            registry: "workflows".into(),
                            symbol: format!("{wf_name}.{old_lbl}"),
                            message: msg,
                            suggested_fix: Some(format!(
                                "Register `premier.upgrade({{ workflow: \"{wf_name}\", from: \"{old_fn_hash}\", to: \"{new_fn_hash}\" }}, (oldState) => ...)`"
                            )),
                        });
                    }
                }
            }
        }

        // The runtime can only resume a different replay plan through a registered
        // forward lens. This includes a pre-typed plan whose STIR annotations were
        // already correct, and inferred types that the lock represented as unknown.
        if wf_class == EvolutionClass::ClassA && old_fn_hash != new_fn_hash {
            if wf_level_lens {
                wf_class = EvolutionClass::ClassBResolved;
                wf_reasons
                    .push("replay plan changed with a registered workflow upgrade lens".into());
            } else {
                wf_class = EvolutionClass::ClassB;
                let msg = format!(
                    "workflow `{wf_name}` has a different replay plan and requires an upgrade lens"
                );
                wf_reasons.push(msg.clone());
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E402".into(),
                    severity: "error".into(),
                    registry: "workflows".into(),
                    symbol: wf_name.clone(),
                    message: msg,
                    suggested_fix: Some(format!(
                        "Register a workflow lens from `{old_fn_hash}` to `{new_fn_hash}`. Use an identity lens only after verifying the stored values and resume locations are compatible"
                    )),
                });
            }
        }
        overall = worst_class(overall, wf_class);
        entries.push(SymbolDiffEntry {
            registry: "workflows".into(),
            symbol: wf_name.clone(),
            evolution_class: wf_class,
            breaking: matches!(wf_class, EvolutionClass::ClassB | EvolutionClass::ClassC),
            reasons: wf_reasons,
        });
    }

    // =========================================================================
    // 2. Cells (Jurisdiction immutability check — ADR-0008 §2.1 & ADR-0021)
    // =========================================================================
    let old_cells = obj_of(old_doc, "cells");
    let new_cells = obj_of(new_doc, "cells");
    for (cell_name, old_cell) in old_cells {
        let Some(new_cell) = new_cells.get(cell_name) else {
            let msg = format!("cell `{cell_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            entries.push(SymbolDiffEntry {
                registry: "cells".into(),
                symbol: cell_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg.clone()],
            });
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "cells".into(),
                symbol: cell_name.clone(),
                message: msg,
                suggested_fix: Some(
                    "Retain the cell until all state is migrated and drained".into(),
                ),
            });
            continue;
        };
        let old_jur = old_cell.get("jurisdiction").and_then(Value::as_str);
        let new_jur = new_cell.get("jurisdiction").and_then(Value::as_str);
        if old_jur != new_jur {
            let msg = format!(
                "cell `{cell_name}` changed jurisdiction ({old_jur:?} -> {new_jur:?}); jurisdiction changes are a hard Class C breaking change"
            );
            overall = worst_class(overall, EvolutionClass::ClassC);
            entries.push(SymbolDiffEntry {
                registry: "cells".into(),
                symbol: cell_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg.clone()],
            });
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "cells".into(),
                symbol: cell_name.clone(),
                message: msg,
                suggested_fix: Some(
                    "Create a new cell in the target jurisdiction and migrate data explicitly"
                        .into(),
                ),
            });
        }
    }

    // =========================================================================
    // 3. RPC Contracts (Invariant 6: Contravariant Params, Covariant Return & Errors)
    // =========================================================================
    let old_rpcs = obj_of(old_doc, "rpc");
    let new_rpcs = obj_of(new_doc, "rpc");
    for (rpc_name, old_rpc) in old_rpcs {
        let Some(new_rpc) = new_rpcs.get(rpc_name) else {
            let msg = format!("RPC `{rpc_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "rpc".into(),
                symbol: rpc_name.clone(),
                message: msg.clone(),
                suggested_fix: Some("Deprecate RPC endpoints before removing them".into()),
            });
            entries.push(SymbolDiffEntry {
                registry: "rpc".into(),
                symbol: rpc_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
            continue;
        };
        let om = &old_rpc["method"];
        let nm = &new_rpc["method"];
        let mut rpc_issues = Vec::new();
        // Contravariant params: oldParams <: newParams
        if let (Some(op), Some(np)) = (om["paramsHash"].as_str(), nm["paramsHash"].as_str()) {
            match subtype_hashes(&arena, &old_types, &new_types, op, np, true, false) {
                Ok(true) => {}
                Ok(false) => rpc_issues
                    .push("RPC params broke contravariance (Params_V1 </: Params_V2)".into()),
                Err(SubtypeError::Poisoned(w)) => {
                    rpc_issues.push(format!("RPC params poisoned: {w}"))
                }
            }
        }
        // Covariant return: newReturn <: oldReturn
        if let (Some(or), Some(nr)) = (om["returnTypeHash"].as_str(), nm["returnTypeHash"].as_str())
        {
            match subtype_hashes(&arena, &old_types, &new_types, nr, or, false, true) {
                Ok(true) => {}
                Ok(false) => rpc_issues
                    .push("RPC return type broke covariance (Return_V2 </: Return_V1)".into()),
                Err(SubtypeError::Poisoned(w)) => {
                    rpc_issues.push(format!("RPC return poisoned: {w}"))
                }
            }
        }
        // Covariant errors: newErrors <: oldErrors
        if let (Some(oe), Some(ne)) = (om["errorUnionHash"].as_str(), nm["errorUnionHash"].as_str())
        {
            match subtype_hashes(&arena, &old_types, &new_types, ne, oe, false, true) {
                Ok(true) => {}
                Ok(false) => rpc_issues
                    .push("RPC error union broke covariance (Errors_V2 </: Errors_V1)".into()),
                Err(SubtypeError::Poisoned(w)) => {
                    rpc_issues.push(format!("RPC error union poisoned: {w}"))
                }
            }
        }
        if !rpc_issues.is_empty() {
            overall = worst_class(overall, EvolutionClass::ClassC);
            let msg = format!(
                "RPC `{rpc_name}` breaking wire change: {}",
                rpc_issues.join("; ")
            );
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "rpc".into(),
                symbol: rpc_name.clone(),
                message: msg.clone(),
                suggested_fix: Some(
                    "Add a new versioned RPC endpoint or widen parameters / narrow returns".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "rpc".into(),
                symbol: rpc_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: rpc_issues,
            });
        }
    }

    // =========================================================================
    // 3b. Events, Errors, Schedules & Limiters Registries (ADR-0008 / ADR-0023)
    // =========================================================================
    for (ev_name, old_ev) in obj_of(old_doc, "events") {
        let Some(new_ev) = obj_of(new_doc, "events").get(ev_name) else {
            let msg = format!("event `{ev_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "events".into(),
                symbol: ev_name.clone(),
                message: msg.clone(),
                suggested_fix: Some(
                    "Keep event contract registered until waiting workflows drain".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "events".into(),
                symbol: ev_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
            continue;
        };
        if let (Some(op), Some(np)) = (
            old_ev["payloadTypeHash"].as_str(),
            new_ev["payloadTypeHash"].as_str(),
        ) {
            match subtype_hashes(&arena, &old_types, &new_types, op, np, true, false) {
                Ok(true) => {}
                Ok(false) | Err(_) => {
                    let msg = format!("event `{ev_name}` payload type broke compatibility");
                    overall = worst_class(overall, EvolutionClass::ClassC);
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E403".into(),
                        severity: "error".into(),
                        registry: "events".into(),
                        symbol: ev_name.clone(),
                        message: msg.clone(),
                        suggested_fix: Some(
                            "Widen event payloads additively or version the event name".into(),
                        ),
                    });
                    entries.push(SymbolDiffEntry {
                        registry: "events".into(),
                        symbol: ev_name.clone(),
                        evolution_class: EvolutionClass::ClassC,
                        breaking: true,
                        reasons: vec![msg],
                    });
                }
            }
        }
    }

    for (err_name, old_err) in obj_of(old_doc, "errors") {
        let Some(new_err) = obj_of(new_doc, "errors").get(err_name) else {
            let msg = format!("registered error `{err_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "errors".into(),
                symbol: err_name.clone(),
                message: msg.clone(),
                suggested_fix: Some(
                    "Keep registered errors until existing executions finish".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "errors".into(),
                symbol: err_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
            continue;
        };
        if let (Some(op), Some(np)) = (
            old_err["payloadTypeHash"].as_str(),
            new_err["payloadTypeHash"].as_str(),
        ) && !matches!(
            subtype_hashes(&arena, &old_types, &new_types, np, op, false, true),
            Ok(true)
        ) {
            let msg = format!("registered error `{err_name}` payload type broke covariance");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "errors".into(),
                symbol: err_name.clone(),
                message: msg.clone(),
                suggested_fix: Some("Keep error payloads backward-compatible".into()),
            });
            entries.push(SymbolDiffEntry {
                registry: "errors".into(),
                symbol: err_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
        }
    }

    for (sched_name, old_sc) in obj_of(old_doc, "schedules") {
        let Some(new_sc) = obj_of(new_doc, "schedules").get(sched_name) else {
            let msg = format!("schedule `{sched_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "schedules".into(),
                symbol: sched_name.clone(),
                message: msg.clone(),
                suggested_fix: Some(
                    "Pause or delete schedules explicitly before removing their contract".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "schedules".into(),
                symbol: sched_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
            continue;
        };
        let mut issues = Vec::new();
        if old_sc["targetWorkflow"] != new_sc["targetWorkflow"] {
            issues.push(format!(
                "targetWorkflow changed ({} -> {})",
                old_sc["targetWorkflow"], new_sc["targetWorkflow"]
            ));
        }
        if old_sc["placement"] != new_sc["placement"] {
            issues.push("placement scope/jurisdiction changed".into());
        }
        if !issues.is_empty() {
            let msg = format!(
                "schedule `{sched_name}` breaking change: {}",
                issues.join("; ")
            );
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "schedules".into(),
                symbol: sched_name.clone(),
                message: msg,
                suggested_fix: Some(
                    "Create a new schedule name when changing target workflow or placement".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "schedules".into(),
                symbol: sched_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: issues,
            });
        }
    }

    for (lim_name, old_lim) in obj_of(old_doc, "limiters") {
        let Some(new_lim) = obj_of(new_doc, "limiters").get(lim_name) else {
            let msg = format!("limiter `{lim_name}` was removed");
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "limiters".into(),
                symbol: lim_name.clone(),
                message: msg.clone(),
                suggested_fix: Some(
                    "Drain active leases before removing a limiter contract".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "limiters".into(),
                symbol: lim_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: vec![msg],
            });
            continue;
        };
        let mut issues = Vec::new();
        if old_lim["strategy"] != new_lim["strategy"] {
            issues.push(format!(
                "strategy changed ({} -> {})",
                old_lim["strategy"], new_lim["strategy"]
            ));
        }
        if old_lim["scope"] != new_lim["scope"] {
            issues.push(format!(
                "scope changed ({} -> {})",
                old_lim["scope"], new_lim["scope"]
            ));
        }
        if !issues.is_empty() {
            let msg = format!(
                "limiter `{lim_name}` breaking change: {}",
                issues.join("; ")
            );
            overall = worst_class(overall, EvolutionClass::ClassC);
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_E403".into(),
                severity: "error".into(),
                registry: "limiters".into(),
                symbol: lim_name.clone(),
                message: msg,
                suggested_fix: Some(
                    "Use a new limiter name when changing strategy or sharding scope".into(),
                ),
            });
            entries.push(SymbolDiffEntry {
                registry: "limiters".into(),
                symbol: lim_name.clone(),
                evolution_class: EvolutionClass::ClassC,
                breaking: true,
                reasons: issues,
            });
        }
    }

    // =========================================================================
    // 4. Expand-and-Contract DB Gate (`--db`, ADR-0008 §2.3)
    // =========================================================================
    if opts.check_db {
        let old_tables = obj_of(old_doc, "tables");
        let new_tables = obj_of(new_doc, "tables");
        let contracted_tables: HashSet<String> = new_doc
            .get("migrations")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|m| {
                m["registry"].as_str() == Some("tables") && m["phase"].as_str() == Some("contract")
            })
            .filter_map(|m| m["targetSymbol"].as_str().map(str::to_owned))
            .collect();

        for (tbl_name, old_tbl) in old_tables {
            let Some(new_tbl) = new_tables.get(tbl_name) else {
                if !contracted_tables.contains(tbl_name) {
                    overall = worst_class(overall, EvolutionClass::ClassC);
                    let msg = format!(
                        "table `{tbl_name}` was dropped without a verified Expand-and-Contract retirement"
                    );
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E404".into(),
                        severity: "error".into(),
                        registry: "tables".into(),
                        symbol: tbl_name.clone(),
                        message: msg.clone(),
                        suggested_fix: Some("Complete expand/dual phases and drain pinned versions before dropping tables".into()),
                    });
                    entries.push(SymbolDiffEntry {
                        registry: "tables".into(),
                        symbol: tbl_name.clone(),
                        evolution_class: EvolutionClass::ClassC,
                        breaking: true,
                        reasons: vec![msg],
                    });
                }
                continue;
            };

            let mut tbl_violations = Vec::new();
            if str_vec(old_tbl.get("primaryKey")) != str_vec(new_tbl.get("primaryKey")) {
                tbl_violations.push("primaryKey changed".to_owned());
            }
            if old_tbl["tenantBound"].as_bool() == Some(true)
                && new_tbl["tenantBound"].as_bool() != Some(true)
            {
                tbl_violations.push("tenantBound weakened from true to false".to_owned());
            }

            let old_cols = obj_of(old_tbl, "columns");
            let new_cols = obj_of(new_tbl, "columns");
            for (col_name, old_col) in old_cols {
                let col_sym = format!("{tbl_name}.{col_name}");
                let Some(new_col) = new_cols.get(col_name) else {
                    if !contracted_tables.contains(&col_sym)
                        && !contracted_tables.contains(tbl_name)
                    {
                        tbl_violations.push(format!("column `{col_name}` was dropped/renamed"));
                    }
                    continue;
                };
                if old_col["sqliteType"] != new_col["sqliteType"] {
                    tbl_violations.push(format!(
                        "column `{col_name}` sqliteType changed ({} -> {})",
                        old_col["sqliteType"], new_col["sqliteType"]
                    ));
                }
                let old_null = old_col["nullable"].as_bool().unwrap_or(false);
                let new_null = new_col["nullable"].as_bool().unwrap_or(false);
                if old_null && !new_null {
                    tbl_violations.push(format!(
                        "column `{col_name}` narrowed from nullable to NOT NULL"
                    ));
                }
                let old_def = old_col["hasDefault"].as_bool().unwrap_or(false);
                let new_def = new_col["hasDefault"].as_bool().unwrap_or(false);
                if !new_null && old_def && !new_def {
                    tbl_violations.push(format!(
                        "NOT NULL column `{col_name}` dropped its DEFAULT value"
                    ));
                }
                if let (Some(oth), Some(nth)) =
                    (old_col["typeHash"].as_str(), new_col["typeHash"].as_str())
                {
                    match subtype_hashes(&arena, &old_types, &new_types, oth, nth, true, false) {
                        Ok(true) => {}
                        Ok(false) => tbl_violations.push(format!(
                            "column `{col_name}` type narrowed (`{oth}` </: `{nth}`)"
                        )),
                        Err(SubtypeError::Poisoned(w)) => {
                            tbl_violations.push(format!("column `{col_name}` poisoned: {w}"))
                        }
                    }
                }
            }
            // Newly added columns MUST be nullable or have a default (Expand rule!).
            for (col_name, new_col) in new_cols {
                if !old_cols.contains_key(col_name) {
                    let nullable = new_col["nullable"].as_bool().unwrap_or(false);
                    let has_default = new_col["hasDefault"].as_bool().unwrap_or(false);
                    if !nullable && !has_default {
                        tbl_violations.push(format!(
                            "new column `{col_name}` is NOT NULL without DEFAULT (violates Expand-and-Contract)"
                        ));
                    }
                }
            }

            if !tbl_violations.is_empty() {
                overall = worst_class(overall, EvolutionClass::ClassC);
                let msg = format!(
                    "table `{tbl_name}` Expand-and-Contract violation: {}",
                    tbl_violations.join("; ")
                );
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E404".into(),
                    severity: "error".into(),
                    registry: "tables".into(),
                    symbol: tbl_name.clone(),
                    message: msg,
                    suggested_fix: Some("Use Expand-and-Contract: add nullable/defaulted columns, dual-write, drain legacy pins, then contract".into()),
                });
                entries.push(SymbolDiffEntry {
                    registry: "tables".into(),
                    symbol: tbl_name.clone(),
                    evolution_class: EvolutionClass::ClassC,
                    breaking: true,
                    reasons: tbl_violations,
                });
            }
        }

        // Emit PREMIER_W302 warning for active expand/dual migrations awaiting final contraction.
        for (reg, sym, phase) in &migrations.active_non_contract {
            diagnostics.push(LockDiffDiagnostic {
                code: "PREMIER_W302".into(),
                severity: "warning".into(),
                registry: reg.clone(),
                symbol: sym.clone(),
                message: format!("migration for `{sym}` is in `{phase}` phase and still awaits final contraction"),
                suggested_fix: Some("Once legacy versions drain to 0 active frames, advance migration phase to `contract`".into()),
            });
        }
    }

    // =========================================================================
    // 5. Security Gate (`--security`, ADR-0008 §2.3 & ADR-0018 §2.2)
    // =========================================================================
    if opts.check_security {
        // 5a. Every workflow live slot must satisfy `Storable` (no `Secret<T>` across yields -> E301).
        for (wf_name, wf) in new_wfs {
            for (lbl, sp) in obj_of(wf, "suspensionPoints") {
                for (slot_name, slot) in obj_of(sp, "liveSlots") {
                    if let Some(th) = slot["typeHash"].as_str()
                        && let Some(&tid) = new_types.get(th)
                        && let Err(v) = check_storable(tid, &arena)
                    {
                        overall = worst_class(overall, EvolutionClass::ClassC);
                        diagnostics.push(LockDiffDiagnostic {
                            code: "PREMIER_E301".into(),
                            severity: "error".into(),
                            registry: "workflows".into(),
                            symbol: format!("{wf_name}.{lbl}.{slot_name}"),
                            message: format!(
                                "non-Storable value live across `{lbl}` at `{}`: {}",
                                v.path, v.reason
                            ),
                            suggested_fix: Some("Hold a `SecretRef` or re-read inside `ctx.step` instead of storing across suspension".into()),
                        });
                    }
                }
            }
        }
        // 5b. Every RPC must declare `authScope` and pass `Wire` checks on params/return/errors (E306).
        for (rpc_name, rpc) in new_rpcs {
            if rpc
                .get("authScope")
                .and_then(|a| a.get("mode"))
                .and_then(Value::as_str)
                .is_none()
            {
                overall = worst_class(overall, EvolutionClass::ClassC);
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E306".into(),
                    severity: "error".into(),
                    registry: "rpc".into(),
                    symbol: rpc_name.clone(),
                    message: format!("RPC `{rpc_name}` is missing a default-deny `authScope` policy"),
                    suggested_fix: Some("Declare `authScope: { mode: \"tenant\" | \"authenticated\" | \"internal\" | \"public\" }`".into()),
                });
            }
            let m = &rpc["method"];
            for field in ["paramsHash", "returnTypeHash", "errorUnionHash"] {
                if let Some(th) = m[field].as_str()
                    && let Some(&tid) = new_types.get(th)
                    && let Err(v) = check_wire(tid, &arena)
                {
                    overall = worst_class(overall, EvolutionClass::ClassC);
                    diagnostics.push(LockDiffDiagnostic {
                        code: "PREMIER_E306".into(),
                        severity: "error".into(),
                        registry: "rpc".into(),
                        symbol: format!("{rpc_name}.{field}"),
                        message: format!(
                            "RPC `{rpc_name}` leaks non-Wire type in `{field}` at `{}`: {}",
                            v.path, v.reason
                        ),
                        suggested_fix: Some("Use `SealedRef<T>` or strip `Secret`/`Redacted`/`InternalDurableRef` before returning over RPC".into()),
                    });
                }
            }
        }
        // 5c. Every table must be tenant-bound (`tenantBound: true`) (E306).
        for (tbl_name, tbl) in obj_of(new_doc, "tables") {
            if tbl["tenantBound"].as_bool() != Some(true) {
                overall = worst_class(overall, EvolutionClass::ClassC);
                diagnostics.push(LockDiffDiagnostic {
                    code: "PREMIER_E306".into(),
                    severity: "error".into(),
                    registry: "tables".into(),
                    symbol: tbl_name.clone(),
                    message: format!("SQLite table `{tbl_name}` is missing a `tenant_id` column (`tenantBound: false`)"),
                    suggested_fix: Some("Add `tenant_id TEXT NOT NULL` to enforce tenant isolation".into()),
                });
            }
        }
    }

    let ok = diagnostics.iter().all(|d| d.severity != "error");
    LockDiffReport {
        overall_class: overall,
        ok,
        entries,
        diagnostics,
    }
}
