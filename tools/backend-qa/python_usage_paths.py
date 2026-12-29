"""plan-20261217-db：在合成副本中权衡覆盖索引、仅优化计划和写入成本。"""
from contextlib import closing
from pathlib import Path
import sqlite3
from statistics import median
from time import perf_counter_ns

INDEX = "idx_qa_usage_summary"
DDL = f"""CREATE INDEX IF NOT EXISTS {INDEX} ON usage_records(
    created_at, first_token_ms, gen_ms, completion_tokens
)"""


def _ms(start):
    return round((perf_counter_ns() - start) / 1e6, 4)


def _measure(conn, sql, binds, expected, rounds):
    assert sql.lstrip().startswith("SELECT ")
    plan = sorted({r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + sql, binds)})
    readings = []
    for _ in range(rounds + 2):
        start = perf_counter_ns()
        rows = conn.execute(sql, binds).fetchall()
        readings.append(_ms(start))
        assert rows == expected
    return {"plan": plan, "p50_ms": round(median(readings[2:]), 4)}


def _size(conn):
    return conn.execute("PRAGMA page_count").fetchone()[0] * conn.execute("PRAGMA page_size").fetchone()[0]


def _writes(conn, rounds):
    timings = []
    for batch in range(rounds + 2):
        rows = [(batch * 32 + k, f"2099-01-01 00:{batch // 60:02}:{batch % 60:02}") for k in range(32)]
        start = perf_counter_ns()
        with conn:
            conn.executemany("""INSERT INTO usage_records
                (session_id, turn_id, agent_id, model_id, prompt_tokens, completion_tokens, created_at)
                VALUES (1, ?, 2, 1, 4, 335, ?)""", rows)
        timings.append(_ms(start))
    assert conn.execute("SELECT count(*) FROM usage_records").fetchone()[0] == 12330 + 32 * (rounds + 2)
    assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return round(median(timings[2:]), 4)


def _legacy_plans(source, sql, params):
    # 四种历史布局：会话单索引、两个单索引、复合索引并存、极旧无索引。
    # 在内存重建投影，不在源表上删除或改动索引。
    columns = "id,session_id,turn_id,agent_id,created_at"
    data = source.execute("SELECT " + columns + " FROM usage_records").fetchall()
    cases = {
        "session": ("session_id",),
        "split": ("session_id", "turn_id"),
        "both": ("session_id", "turn_id", "session_id,turn_id,agent_id,id,created_at"),
        "legacy": (),
    }
    expected = source.execute(sql, params).fetchall()
    plans = {}
    for label, indices in cases.items():
        with closing(sqlite3.connect(":memory:")) as temp:
            temp.execute("""CREATE TABLE usage_records(id INTEGER PRIMARY KEY, session_id INTEGER,
                turn_id INTEGER, agent_id INTEGER, created_at TEXT)""")
            temp.executemany("INSERT INTO usage_records VALUES (?,?,?,?,?)", data)
            for fields in indices:
                idx = "ix_" + fields.replace(",", "_")
                temp.execute(f"CREATE INDEX {idx} ON usage_records({fields})")
            assert temp.execute(sql, params).fetchall() == expected
            plans[label] = sorted({row[3] for row in temp.execute("EXPLAIN QUERY PLAN " + sql, params)
                                   if row[3].startswith(("SCAN ", "SEARCH "))})
            if indices:
                assert plans[label] and all(row.startswith("SEARCH ") for row in plans[label]), plans
            assert temp.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    return plans


def assess(database, profile, rounds):
    assert __debug__ and database.resolve() == Path.cwd() / "qa_bench.db"
    assert database.parents[2].name.startswith("chatcoder-synthetic-usage-") and not database.is_symlink()
    summary, binds, _ = profile["stats#2"]
    stmt, params, _ = profile["records100#4"]
    assert "ORDER BY usage_records.id" in stmt and len(params) == 44
    result = {}
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as source:
        expected = source.execute(summary, binds).fetchall()
        prior = source.execute(stmt, params).fetchall()
        assert prior and len(expected) == 1
        for kind in ("base", "cover"):
            target = database.with_name(f"profile-{kind}.db")
            assert not target.exists() and not target.is_symlink()
            with closing(sqlite3.connect(target)) as conn:
                source.backup(conn)
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute("PRAGMA synchronous=FULL")
                conn.execute("PRAGMA foreign_keys=ON")
                if kind == "base":
                    result["history"] = _measure(conn, stmt, params, prior, rounds)
                    hinted = stmt.replace("usage_records.session_id = ?",
                                          "likelihood(usage_records.session_id = ?, 0.001)")
                    assert hinted != stmt
                    result["hint"] = _measure(conn, hinted, params, prior, rounds)
                    result["history_indexes"] = _legacy_plans(conn, hinted, params)
                else:
                    before = _size(conn)
                    start = perf_counter_ns()
                    with conn:
                        conn.execute(DDL)
                    result["build_ms"] = _ms(start)
                    result["extra_bytes"] = _size(conn) - before
                    conn.execute(DDL)
                    assert _size(conn) - before == result["extra_bytes"] > 0
                result[kind] = _measure(conn, summary, binds, expected, rounds)
                result[kind]["write32_p50_ms"] = _writes(conn, rounds)
    return result
