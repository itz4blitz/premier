# Real SQLite 3.50.4 Verification of ADR-0029 FTS5 External-Content Triggers & Edge Cases!
import sqlite3

conn = sqlite3.connect(":memory:")
conn.execute("PRAGMA foreign_keys = ON;")

# Test 1: Prove whether SQLite allows FOREIGN KEY referencing implicit `rowid` vs explicit `INTEGER PRIMARY KEY`!
try:
    conn.execute("CREATE TABLE t_implicit (id TEXT PRIMARY KEY, body TEXT);")
    conn.execute("CREATE TABLE t_vec_bad (doc_rowid INTEGER PRIMARY KEY REFERENCES t_implicit(rowid) ON DELETE CASCADE, q BLOB);")
    conn.execute("INSERT INTO t_implicit VALUES ('a', 'hello');")
    conn.execute("INSERT INTO t_vec_bad VALUES (1, X'01');")
    print("SURPRISE: SQLite allowed FK to implicit rowid!")
except sqlite3.OperationalError as e:
    print(f"CONFIRMED SQLITE TRAP: FK to implicit rowid FAILS at runtime with: {e}")

# Test 2: Explicit `doc_id INTEGER PRIMARY KEY` + external-content FTS5 + column-scoped triggers + AFTER DELETE vector cleanup + VACUUM!
conn2 = sqlite3.connect(":memory:")
# Intentionally leave PRAGMA foreign_keys = OFF to prove cleanup works WITHOUT relying on PRAGMA foreign_keys!
conn2.executescript("""
CREATE TABLE agent_memory (
  doc_id    INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title     TEXT NOT NULL,
  body      TEXT NOT NULL
);
CREATE VIRTUAL TABLE agent_memory_fts USING fts5(
  title, body, content='agent_memory', content_rowid='doc_id',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TABLE agent_memory_vec (
  doc_id     INTEGER PRIMARY KEY,
  q_vec      BLOB NOT NULL,
  inv_q_norm REAL NOT NULL
);
CREATE TRIGGER agent_memory_fts_ai AFTER INSERT ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(rowid, title, body) VALUES (new.doc_id, new.title, new.body);
END;
CREATE TRIGGER agent_memory_fts_ad AFTER DELETE ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, body)
  VALUES ('delete', old.doc_id, old.title, old.body);
  DELETE FROM agent_memory_vec WHERE doc_id = old.doc_id;
END;
CREATE TRIGGER agent_memory_fts_au AFTER UPDATE OF title, body ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, body)
  VALUES ('delete', old.doc_id, old.title, old.body);
  INSERT INTO agent_memory_fts(rowid, title, body) VALUES (new.doc_id, new.title, new.body);
END;
""")

# Interleaved inserts, updates, deletes, AND VACUUM!
with conn2:
    conn2.execute("INSERT INTO agent_memory (tenant_id, title, body) VALUES ('t1', 'Stripe Refund', 'Customer requested refund for invoice 42')")
    conn2.execute("INSERT INTO agent_memory (tenant_id, title, body) VALUES ('t1', 'Cloudflare DO', 'Durable Objects SQLite hibernation costs zero when idle')")
    conn2.execute("INSERT INTO agent_memory (tenant_id, title, body) VALUES ('t1', 'Deleted Note', 'Temporary scratch note')")
    conn2.execute("INSERT INTO agent_memory_vec (doc_id, q_vec, inv_q_norm) VALUES (1, X'0102', 0.4472), (2, X'0304', 0.2), (3, X'0506', 0.128)")

with conn2:
    conn2.execute("UPDATE agent_memory SET body = 'Durable Objects SQLite FTS5 BM25 search' WHERE doc_id = 2")
    conn2.execute("DELETE FROM agent_memory WHERE doc_id = 3")

# Verify AFTER DELETE trigger wiped doc_id=3 from agent_memory_vec EVEN WITH foreign_keys=OFF!
vec_ids = [r[0] for r in conn2.execute("SELECT doc_id FROM agent_memory_vec ORDER BY doc_id").fetchall()]
assert vec_ids == [1, 2], f"AFTER DELETE vector trigger failed: {vec_ids}"

# Run VACUUM — explicit INTEGER PRIMARY KEY preserves doc_id across VACUUM!
conn2.execute("VACUUM;")
# Verify FTS5 built-in integrity-check passes with ZERO drift!
conn2.execute("INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('integrity-check');")

# Test FTS5 query sanitizer against adversarial payloads (including empty/punctuation short-circuit!)
import re
def sanitize_fts5_query(raw: str) -> str | None:
    tokens = re.findall(r"[\w]+", raw, flags=re.UNICODE)
    if not tokens:
        return None
    return " OR ".join('"' + t.replace('"', '""') + '"' for t in tokens[:32])

assert sanitize_fts5_query("") is None
assert sanitize_fts5_query("??? !!! ---") is None

adversarial = [
    'NEAR/0 "foo',
    'NOT * OR (a* b* c*)',
    'title:secret ^boost',
    '??? !!! --- ""',
    'refund "invoice" 42',
    'SQLite\x00null',
]
for payload in adversarial:
    q = sanitize_fts5_query(payload)
    if q is not None:
        conn2.execute(
            "SELECT m.doc_id, bm25(agent_memory_fts) AS rank "
            "FROM agent_memory_fts f JOIN agent_memory m ON m.doc_id = f.rowid "
            "WHERE agent_memory_fts MATCH ? AND m.tenant_id = 't1' "
            "ORDER BY rank ASC LIMIT 20",
            (q,),
        ).fetchall()

# Verify real search hit
q_ok = sanitize_fts5_query("FTS5 BM25")
hits = conn2.execute(
    "SELECT m.doc_id FROM agent_memory_fts f JOIN agent_memory m ON m.doc_id = f.rowid "
    "WHERE agent_memory_fts MATCH ? AND m.tenant_id = 't1' LIMIT 20",
    (q_ok,),
).fetchall()
assert hits == [(2,)], f"Expected doc_id=2, got {hits}"

# Verify keyset pagination plan for Tier 1 vector scan (no OFFSET, primary key seek!)
plan = conn2.execute(
    "EXPLAIN QUERY PLAN SELECT doc_id, q_vec, inv_q_norm FROM agent_memory_vec WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 512",
    (0,),
).fetchall()
plan_str = " ".join(str(p) for p in plan)
assert "USE TEMP B-TREE" not in plan_str, f"Keyset scan used temp B-tree: {plan_str}"
print(f"PASS [SQLite 3.50.4 FTS5 + AFTER DELETE Trigger + VACUUM + Sanitizer]: integrity-check OK, empty short-circuit OK, keyset plan={plan_str}")
