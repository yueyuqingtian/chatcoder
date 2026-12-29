"""合成 SQLite 跨页工具：五种数据分布下对照现状、选择性提示和局部索引。

只在新建 WAL 上做脚本化对照，不连接应用目录或复制用户库。
"""

import argparse
import json
import runpy
import sqlite3
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
CORE = runpy.run_path(str(TOOLS / "bench-message-batch.py"))
CREATE = (
    "CREATE INDEX IF NOT EXISTS ix_messages_tool_calls ON messages"
    " (session_id, thread_id, deleted, msg_type, turn_id) "
    "WHERE msg_type='tool_call' AND deleted IS 0"
)
SQL = (
    "SELECT id, session_id, turn_id, thread_id, sender_type, sender_id, msg_type, content, "
    "token_usage, created_at FROM messages "
    "WHERE session_id=? AND thread_id IS ? AND deleted IS 0 "
    "AND msg_type=? AND turn_id IN (?) AND json_extract(content,?) IN (?) "
    "ORDER BY id LIMIT ?"
)
HINT = SQL.replace("msg_type=?", "unlikely(msg_type=?)")
RUST = (
    SQL.replace("msg_type=?", "msg_type='tool_call'")
    .replace("turn_id IN (?)", "turn_id IN (SELECT value FROM json_each(?))")
    .replace(
        "json_extract(content,?) IN (?)",
        "json_extract(content,'$.call_key') IN (SELECT value FROM json_each(?))",
    )
)
WRITE = """INSERT INTO messages (
        id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted,created_at
        ) VALUES (?,?,?,?,'agent',?,?,0,?,'2026-12-01')"""


def rows(shape, count, start=100000):
    """1=稀疏超长轮，2=工具密集分散轮，3=工具密集超长轮，4、5=对应主线程。"""
    payload = "x" * 160
    for i in range(count):
        call = i == 0 or (i % 5 == 0 if shape != 1 else False)
        data = (
            {
                "call_key": f"key-{i}" if start < 800000 else f"new-{start + i}",
                "args": {"demo": payload},
            }
            if call
            else {"text": payload}
        )
        yield (
            start + i,
            70000 + shape if shape > 3 else 1,
            10 + i // 20 if shape in (2, 4) else 10,
            None if shape in (1, 4, 5) else shape,
            "tool_call" if call else "text",
            json.dumps(data),
            int(i % 31 == 12),
        )


def open_db(stack, args, index):
    base = Path(
        stack.enter_context(tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-"))
    ).resolve()
    db, _ = stack.enter_context(CORE["make_db"](base, 2048, 0))
    conn = stack.enter_context(closing(sqlite3.connect(db)))
    assert db.parent == base and db.name == "fixture.db"
    # 此处仅重置本次创建的两份合成副本，确保两端开始时均为旧布局。
    conn.execute("DROP INDEX IF EXISTS ix_messages_tool_calls")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    assert conn.execute("PRAGMA journal_mode").fetchone() == ("wal",)
    assert not conn.execute("SELECT 1 FROM messages WHERE thread_id IN (1,2,3)").fetchall()
    with conn:
        conn.executemany(
            """INSERT INTO sessions (
            id, title, status, pinned, permission_mode, last_prompt_tokens,
            goal_status, goal_turns_used)
            VALUES(?,'fixture','active',0,'default',0,'none',0)""",
            [(70004,), (70005,)],
        )
        for shape in (1, 2, 3, 4, 5):
            conn.executemany(WRITE, rows(shape, args.rows, shape * 100000))
    count = conn.execute("PRAGMA page_count").fetchone()[0]
    start = perf_counter_ns()
    if index:
        with conn:
            conn.execute(CREATE)
    duration = round((perf_counter_ns() - start) / 1e6, 3)
    added = conn.execute("PRAGMA page_count").fetchone()[0] - count
    size = conn.execute("PRAGMA page_size").fetchone()[0]
    return conn, {"index_bytes": added * size, "build_ms": duration}


def bound(sql, shape):
    thread = None if shape in (1, 4, 5) else shape
    sid = 70000 + shape if shape > 3 else 1
    if sql == RUST:
        return sql, (sid, thread, "[10]", '["key-0"]', 200)
    # Match SQLAlchemy's two forms. A bound IS ? can pick a different SQLite plan.
    suffix = ("tool_call", 10, '$."call_key"', "key-0", 200)
    if thread is None:
        return sql.replace("thread_id IS ?", "thread_id IS NULL"), (sid, *suffix)
    return sql.replace("thread_id IS ?", "thread_id=?"), (1, thread, *suffix)


def explain(conn, sql, shape):
    statement, params = bound(sql, shape)
    return [row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + statement, params)]


def read(conn, sql, shape):
    sql, p = bound(sql, shape)
    start = perf_counter_ns()
    response = conn.execute(sql, p).fetchall()
    elapsed = (perf_counter_ns() - start) / 1e6
    assert len(response) == 1 and response[0][0] == shape * 100000
    return response, elapsed


def vm_steps(conn, sql, shape):
    steps = 0

    def each():
        nonlocal steps
        steps += 1
        return 0

    conn.set_progress_handler(each, 1)
    try:
        read(conn, sql, shape)
    finally:
        conn.set_progress_handler(None, 0)
    return steps


def run(args):
    with ExitStack() as stack:
        reference, baseline = open_db(stack, args, False)
        revised, upgrade = open_db(stack, args, True)
        tests = {
            "A": (reference, SQL),
            "H": (reference, HINT),
            "B": (revised, SQL),
            "R": (reference, RUST),
            "S": (revised, RUST),
        }
        timing = {}
        steps = {}
        plans = {}
        for shape in (1, 2, 3, 4, 5):
            expected = read(reference, SQL, shape)[0]
            plans[shape] = {k: explain(c, q, shape) for k, (c, q) in tests.items()}
            rounds = {k: [] for k in tests}
            for n in range(args.rounds):
                for tag in tuple(tests)[:: 1 if n % 2 == 0 else -1]:
                    conn, query = tests[tag]
                    data, ms = read(conn, query, shape)
                    assert data == expected, (
                        tag,
                        shape,
                        [i for i, v in enumerate(data[0]) if v != expected[0][i]],
                    )
                    rounds[tag].append(ms)
            timing[shape] = {k: CORE["summary"](r) for k, r in rounds.items()}
            steps[shape] = {k: vm_steps(c, q, shape) for k, (c, q) in tests.items()}
        writes = {"A": [], "B": []}
        for n in range(args.rounds):
            payload = list(rows(2, 200, 800000 + n * 200))
            for label, conn in (("A", reference), ("B", revised))[:: 1 if n % 2 == 0 else -1]:
                start = perf_counter_ns()
                with conn:
                    conn.executemany(WRITE, payload)
                writes[label].append((perf_counter_ns() - start) / 1e6)
        for c in (reference, revised):
            with c:
                c.execute("UPDATE messages SET deleted=1 WHERE id=100000")
                c.execute("UPDATE messages SET msg_type='tool_result' WHERE id=200000")
            for shape in (1, 2):
                assert not c.execute(*bound(SQL, shape)).fetchall()
            assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        return {
            "rows": args.rows,
            "version": sqlite3.sqlite_version,
            "baseline": baseline,
            "candidate": upgrade,
            "shape_ms": timing,
            "sqlite_steps": steps,
            "plans": plans,
            "writes": {k: CORE["summary"](v) for k, v in writes.items()},
        }


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, default=16384, choices=(1024, 8192, 16384, 32768))
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    print(json.dumps(run(parser.parse_args()), separators=(",", ":")))
