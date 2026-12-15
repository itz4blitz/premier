// SPDX-License-Identifier: MIT OR Apache-2.0
import { openNodeSqliteStorage } from "../../src/node-sqlite.ts";

const storage = openNodeSqliteStorage(process.argv[2]);
storage.transactionSync(() => {
  storage.kv.put("progress", "committed");
  storage.setAlarm(123);
});
storage.transactionSync(() => {
  storage.kv.put("progress", "interrupted");
  storage.setAlarm(456);
  process.exit(23);
});
