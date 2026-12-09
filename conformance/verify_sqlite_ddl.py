import sqlite3
from pathlib import Path

sql_path = Path(__file__).resolve().parent.parent / "docs" / "specs" / "AUTHORITATIVE_SQLITE_SCHEMA.sql"
ddl = sql_path.read_text(encoding="utf-8")

assert "PRAGMA user_version" not in ddl.split("-- =============================================================================")[-1], "PRAGMA user_version found in DDL!"

conn = sqlite3.connect(":memory:")
conn.executescript(ddl)
# Execute twice to prove 100% idempotency!
conn.executescript(ddl)

tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_premier_%' ORDER BY name").fetchall()]
indexes = conn.execute("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name").fetchall()
integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]

max_cols = 0
for t in tables:
    cols = conn.execute(f"PRAGMA table_info({t})").fetchall()
    max_cols = max(max_cols, len(cols))
    assert len(cols) <= 100, f"{t} exceeds 100 cols: {len(cols)}"

non_partial = [n for n, _, s in indexes if "WHERE" not in (s or "").upper()]
print(f"SQLite version: {sqlite3.sqlite_version}")
print(f"Integrity check: {integrity}")
print(f"System tables verified: {len(tables)} (expected 21)")
print(f"Explicit partial indexes verified: {len(indexes)} (non-partial: {len(non_partial)})")
print(f"Max columns on any table: {max_cols} (CF limit: 100)")
assert len(tables) == 21
assert len(indexes) == 17
assert len(non_partial) == 0
assert integrity == "ok"
print("ALL SQLITE DDL CHECKS PASSED 100%!")
