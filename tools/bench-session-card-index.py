"""会话建议与审计卡的局部索引代价。独立合成 SQLite，绝不接收用户数据库路径。"""
import argparse
from contextlib import closing
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import statistics
import tempfile
from time import perf_counter_ns

SQL = (Path(__file__).resolve().parents[1] / "server-rs/src/store.rs").read_text(encoding="utf-8-sig")
SUGGEST = "idx_rs_suggestion_pending"
AUDIT = "idx_rs_audit_session"
DDLS = {
    name: next(line.strip() for line in SQL.splitlines() if line.startswith("CREATE INDEX IF NOT EXISTS " + name + " "))
    for name in (SUGGEST, AUDIT)
}
assert DDLS == {
    SUGGEST: "CREATE INDEX IF NOT EXISTS idx_rs_suggestion_pending ON task_suggestions(session_id,id DESC) "
             "WHERE status IN ('pending','accepting');",
    AUDIT: "CREATE INDEX IF NOT EXISTS idx_rs_audit_session ON audit_logs(session_id,id DESC);",
}
PENDING = """
SELECT s.id, t.id, t.session_id, t.turn_id, t.status, t.decided_at, t.payload_json
FROM sessions AS s LEFT OUTER JOIN task_suggestions AS t ON t.id=(
    SELECT id FROM task_suggestions WHERE session_id=? AND status IN ('pending','accepting')
    ORDER BY id DESC LIMIT 1) WHERE s.id=?"""
AUDIT_200 = """SELECT id,session_id,turn_id,action,detail,created_at FROM audit_logs
WHERE session_id=? ORDER BY id DESC LIMIT 200"""
NEW_SUGGEST = """INSERT INTO task_suggestions(id,session_id,turn_id,status,payload_json)
VALUES (?, ?, ?, ?, ?)"""
NEW_AUDIT = """INSERT INTO audit_logs(id,session_id,turn_id,action,detail)
VALUES (?, ?, ?, 'fixture', ?)"""


def seed(db, rows):
    db.executescript("""
        PRAGMA foreign_keys = ON;
        CREATE TABLE sessions(id INTEGER PRIMARY KEY);
        INSERT INTO sessions VALUES(1),(2),(3),(4);
        CREATE TABLE task_suggestions(id INTEGER PRIMARY KEY,session_id INTEGER REFERENCES sessions,
            turn_id INTEGER,status TEXT NOT NULL,decided_at TEXT,payload_json TEXT);
        CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,session_id INTEGER REFERENCES sessions,
            turn_id INTEGER,action TEXT NOT NULL,detail TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    """)
    body = json.dumps({"fixture": "x" * 512})
    db.executemany(NEW_SUGGEST, (
        (i, 1 if i <= 256 else 2, i, "pending" if i == 1 or i == rows else
         "accepting" if i % 511 == 0 else "dismissed", body) for i in range(1, rows + 1)
    ))
    db.executemany(NEW_AUDIT, ((i, 1 if i <= 256 else 2, i, body) for i in range(1, rows + 1)))
    db.commit()
    return body


def elapsed(t):
    return (perf_counter_ns() - t) / 1e6


def stats(series):
    return {"p50": round(statistics.median(series), 4),
            "p95": round(sorted(series)[math.ceil(.95 * len(series)) - 1], 4)}


def lane(db, label, rounds, rows, body):
    assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    db.executescript("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0;")
    indexed = label.startswith("B")
    def size():
        return db.execute("PRAGMA page_count").fetchone()[0] * db.execute("PRAGMA page_size").fetchone()[0]

    changes = {}
    if indexed:
        for key, statement in DDLS.items():
            old = size()
            t = perf_counter_ns()
            db.execute(statement)
            db.commit()
            changes[key] = {"ms": round(elapsed(t), 4), "bytes": size() - old}

    def plan(sql, args):
        return [v[3] for v in db.execute("EXPLAIN QUERY PLAN " + sql, args)]

    queries = {}
    for name, sid in (("sparse", 1), ("busy", 2), ("empty", 3)):
        queries[name + "_suggest"] = (PENDING, (sid, sid))
        queries[name + "_audit"] = (AUDIT_200, (sid,))
    plans = {k: plan(*v) for k, v in queries.items()}
    for key, values in plans.items():
        index = SUGGEST if key.endswith("_suggest") else AUDIT
        assert any(index in detail for detail in values) == indexed
    if indexed:
        bind = PENDING.replace("('pending','accepting')", "(?,?)")
        plans["old_bound_predicate"] = plan(bind, (1, "pending", "accepting", 1))

    baseline = {k: db.execute(*v).fetchall() for k, v in queries.items()}
    assert baseline["sparse_suggest"][0][1] == 1 and baseline["busy_suggest"][0][1] == rows
    assert baseline["empty_suggest"][0][1] is None and not baseline["empty_audit"]
    assert len(baseline["sparse_audit"]) == len(baseline["busy_audit"]) == 200
    times = {k: [] for k in [*queries, "append_audit32", "append_suggest32", "close_suggest32"]}
    for n in range(rounds + 3):
        for name, pair in queries.items():
            t = perf_counter_ns()
            actual = db.execute(*pair).fetchall()
            delta = elapsed(t)
            assert actual == baseline[name]
            if n >= 3:
                times[name].append(delta)
        offset = rows + n * 32
        jobs = [
            ("append_audit32", NEW_AUDIT, [(offset + i, 4, i, body) for i in range(1, 33)]),
            ("append_suggest32", NEW_SUGGEST, [(offset + i, 4, i, "pending", body) for i in range(1, 33)]),
            ("close_suggest32", "UPDATE task_suggestions SET status='accepted' WHERE id=?",
             [(offset + i,) for i in range(1, 33)]),
        ]
        for name, stmt, params in jobs:
            t = perf_counter_ns()
            with db:
                db.executemany(stmt, params)
            delta = elapsed(t)
            if n >= 3:
                times[name].append(delta)
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert not db.execute("PRAGMA foreign_key_check").fetchall()
    return {"name": label, "cost": changes, "query_plans": plans,
            "digest": hashlib.sha256(json.dumps(baseline, sort_keys=True).encode()).hexdigest(),
            "ms": {key: stats(v) for key, v in times.items()}}


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, choices=[4096, 16384, 32768], default=32768)
    parser.add_argument("--rounds", type=int, choices=range(2, 101), default=40)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-card-index-") as root:
        results = []
        with closing(sqlite3.connect(":memory:")) as source:
            body = seed(source, args.rows)
            for label in ("A1", "B1", "B2", "A2"):
                file = Path(root) / (label + ".db")
                assert not file.exists() and not file.is_symlink()
                with closing(sqlite3.connect(file)) as db:
                    source.backup(db)
                    out = lane(db, label, args.rounds, args.rows, body)
                if results:
                    assert results[0]["digest"] == out["digest"]
                results.append(out)
                print(label, {k: v["p95"] for k, v in out["ms"].items()}, flush=True)
        print("CARD_INDEX_JSON=" + json.dumps({"rows": args.rows, "rounds": args.rounds,
                                              "sqlite": sqlite3.sqlite_version, "lanes": results}))


if __name__ == "__main__":
    main()
