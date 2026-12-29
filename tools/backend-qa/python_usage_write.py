"""仅用于 python_usage_case 的合成数据库快照，不接受命令行 DB 路径。"""
from contextlib import closing
from hashlib import sha256
import json
import math
from pathlib import Path
import sqlite3
import statistics
from time import perf_counter_ns

INDEX = "idx_rs_usage_prev"
DDL = f"CREATE INDEX IF NOT EXISTS {INDEX} ON usage_records(session_id,turn_id,agent_id,id,created_at)"
INSERT = """INSERT INTO usage_records(
    session_id, turn_id, agent_id, model_id, prompt_tokens, completion_tokens, created_at
) VALUES (1, ?, 2, 1, 120, 335, ?)"""


def _ms(start):
    return (perf_counter_ns() - start) / 1e6


def _summary(values):
    return {"p50": round(statistics.median(values), 4),
            "p95": round(sorted(values)[math.ceil(.95 * len(values)) - 1], 4)}


def exercise(database, version, sample, rounds):
    assert __debug__ and database.resolve() == Path.cwd() / "qa_bench.db"
    assert database.parents[2].name.startswith("chatcoder-synthetic-usage-")
    assert not database.is_symlink() and version in ("A", "B")
    sql, params = sample
    assert sql.lstrip().startswith("SELECT ") and "ORDER BY usage_records.id" in sql and 40 < len(params) <= 80
    path = database.with_name("check-write.sqlite")
    assert not path.exists() and not path.is_symlink()
    with closing(sqlite3.connect(path)) as conn:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as source:
            source.backup(conn)
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA wal_autocheckpoint=0")
        plans = sorted({r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + sql, params)
                        if "SEARCH " in r[3] or "SCAN " in r[3]})
        assert any(INDEX in p for p in plans) == (version == "B"), plans
        expected = conn.execute(sql, params).fetchall()
        assert expected
        reads, writes, updates = [], [], []
        for i in range(rounds + 2):
            before = perf_counter_ns()
            got = conn.execute(sql, params).fetchall()
            reads.append(_ms(before))
            assert got == expected
            stamp = f"2099-01-01 00:{i // 60:02d}:{i % 60:02d}"
            values = [(100000 + 32 * i + k, stamp) for k in range(32)]
            before = perf_counter_ns()
            with conn:
                conn.executemany(INSERT, values)
            writes.append(_ms(before))
            before = perf_counter_ns()
            with conn:
                conn.execute("UPDATE usage_records SET gen_ms=? WHERE id=last_insert_rowid()", (100 + i,))
            updates.append(_ms(before))
        populate = conn.execute("SELECT count(*) FROM usage_records").fetchone()[0]
        assert populate == 12330 + 32 * (rounds + 2)

        def size():
            return conn.execute("PRAGMA page_count").fetchone()[0] * conn.execute("PRAGMA page_size").fetchone()[0]

        old_size = size()
        before = perf_counter_ns()
        with conn:
            conn.execute(DDL)
        build = round(_ms(before), 4)
        change = size() - old_size
        assert change > 0 if version == "A" else change == 0
        assert conn.execute(sql, params).fetchall() == expected
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as check:
        assert check.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not check.execute("PRAGMA foreign_key_check").fetchall()
        assert check.execute(sql, params).fetchall() == expected
    return {"plan": plans, "history40": _summary(reads[2:]), "append32": _summary(writes[2:]),
            "update": _summary(updates[2:]), "rows_after": populate, "build_ms": build, "size_delta": change,
            "rows_returned": len(expected), "digest": sha256(json.dumps(expected).encode()).hexdigest()}

async def timeline(service, rounds):
    """固定 SQL 返回行，单测投影、时间解析和按代理查找；非 HTTP 或 SQLite 时延。"""
    from datetime import datetime, timedelta
    from types import SimpleNamespace

    result = {}
    for label, size, page in (("tiny", 1, 1), ("dense", 4096, 100)):
        base = datetime(2026, 4, 1, 12, 0)
        records, history, messages = [], [], []
        for i in range(1, size + 1):
            stamp = base + timedelta(seconds=i * 10)
            history.append((1, 2, i, i % 5, stamp))
            messages.append((1, 2, "agent", i % 5, str(stamp - timedelta(seconds=2))))
            if i > size - page:
                records.append(SimpleNamespace(session_id=1, turn_id=2, id=i, agent_id=i % 5, created_at=stamp))
        records.reverse()
        expected = {row.id: 2.0 for row in records}

        class Source:
            def __init__(self):
                self.calls = 0

            async def execute(self, _query):
                self.calls += 1
                return SimpleNamespace(all=lambda: messages if self.calls == 1 else history)

        samples = []
        for _ in range(rounds + 2):
            source = Source()
            start = perf_counter_ns()
            got = await service.estimate_elapsed_seconds(source, records)
            samples.append(_ms(start))
            assert source.calls == 2 and got == expected
        result[label] = _summary(samples[2:])
    return result
