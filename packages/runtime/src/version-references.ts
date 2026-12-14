// SPDX-License-Identifier: MIT OR Apache-2.0
export const TERMINAL = "('COMPLETED','CANCELLED','FAILED','FORCE_CANCELLED')";
export const UNDO = "('PENDING','LOSER','FAILED')";
export const REPORT = "premier:version:presence";

// Fibers and undo rows inherit the execution hash. Keep an outbox pin beyond execution retention.
// The scheduler's "version" column is a coalescing counter. Only explicit deferred-work pins count.
export function versionReferencesSql(installed: boolean) {
  return `SELECT bundle_hash,'executions' AS kind FROM _premier_executions WHERE status NOT IN ${TERMINAL}
    UNION ALL SELECT e.bundle_hash,'fibers' FROM _premier_fibers f JOIN _premier_executions e USING(execution_id)
      WHERE f.status NOT IN ${TERMINAL}
    UNION ALL SELECT e.bundle_hash,'compensations' FROM _premier_compensations c JOIN _premier_executions e USING(execution_id)
      WHERE c.status IN ${UNDO}
    UNION ALL SELECT e.bundle_hash,'schedules' FROM _premier_schedules s JOIN _premier_executions e
      ON e.execution_id=s.active_run_id WHERE s.state=1
    UNION ALL ${installed
      ? "SELECT bundle_hash,kind FROM _premier_version_pins"
      : `SELECT e.bundle_hash,'outbox' FROM _premier_outbox o JOIN _premier_executions e USING(execution_id)
          WHERE NOT (o.target_kind='registry_sync' AND o.target_ref='${REPORT}')`}`;
}
