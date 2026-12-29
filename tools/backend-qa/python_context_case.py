"""仅在临时库内只读比较历史窗口；不启动执行节点、调度、Git 或外部服务。"""
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import sys
from time import perf_counter_ns

WORK = Path.cwd().resolve()
LANE = WORK.parent
REPO = LANE / "workspace"
VERSION, POSITION, ROUNDS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
assert LANE.parent.name.startswith("chatcoder-synthetic-history-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from sqlalchemy import event
    from app.persistence import database as db
    from app.persistence.models.message import Message, Session
    from app.persistence.models.turn import Turn
    from app.orchestration import context_manager as context

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    def seed(conn):
        sessions = [Session(title=f"qa-{n}") for n in range(3)]
        conn.add_all(sessions)
        conn.flush()
        ids = [s.id for s in sessions]
        turns = []
        for n in range(147):
            turns.append(dict(id=n+1, session_id=ids[0],
                              status="completed" if n < 144 else ("running", "failed", "cancelled")[n-144],
                              summary="s" * 8192))
        turns.append(dict(id=148, session_id=ids[1], status="completed", summary="single"))
        conn.execute(Turn.__table__.insert(), turns)
        for turn_id in range(1, 149):
            rows = []
            for i in range(56 if turn_id != 148 else 6):
                index = i % 8
                text = f"t{turn_id}/{i}/" + "文" * (i*7)
                rows.append(dict(
                    session_id=ids[int(turn_id == 148)], turn_id=turn_id,
                    thread_id=10 if index == 5 else None,
                    sender_type=("user", "agent", "assistant", "user", "agent", "user", "agent", "user")[index],
                    msg_type="tool_result" if index == 4 else "text",
                    content=({"text": "  "} if index == 7 else text if index == 3 else
                             {"text": text, "unneeded": "x" * 1500}),
                    deleted=index == 6,
                ))
            conn.execute(Message.__table__.insert(), rows)
        conn.commit()
        return ids

    pid, single, empty = await db.run_write_locked(seed)
    sql, timing, outcomes = [], {}, []
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: sql.append(args[2]))

    async def check(sid, **options):
        async with db.async_session_factory() as session:
            sql.clear()
            t = perf_counter_ns()
            data = await context._load_completed_turns_rows(session, sid, **options)
            ms = (perf_counter_ns() - t) / 1e6
            if sid and VERSION == "B":
                assert len(sql) == 1
                assert "turns.summary" not in sql[0] and "messages.token_usage" not in sql[0]
                assert all(stmt.lstrip().upper().startswith("SELECT") for stmt in sql)
            if data:
                assert data[0][1] == "User"
                assert all(t <= 144 or t == 148 for t, _, _ in data)
            if sid == pid and not options:
                assert data and data[-1][0] == 144
                assert any(role == "Assistant" for _, role, _ in data)
            if sid == single and not options:
                assert [role for _, role, _ in data] == ["User", "Assistant", "Assistant", "User"]
            if sid in (None, empty):
                assert not data
            outcomes.append(hashlib.sha256(json.dumps(data, ensure_ascii=False).encode()).hexdigest())
            return ms, len(sql), len(data)

    await check(None)
    await check(single)
    await check(empty)
    await check(pid)
    for options in (
        {"max_turns": 0}, {"max_turns": 1}, {"max_turns": 3, "max_messages": 3},
        {"max_messages": 0}, {"max_messages": -4}, {"max_messages": 1},
        {"max_messages": 2}, {"max_messages": 7, "per_message_chars": 5},
        {"max_chars": 0}, {"max_chars": 43}, {"max_chars": 2200},
        {"max_messages": 9999, "max_chars": 30000}, {"per_message_chars": 0},
    ):
        await check(pid, **options)
    for key, sid in (("long", pid), ("short", single)):
        rows = [await check(sid) for _ in range(ROUNDS)]
        assert len({r[1:] for r in rows}) == 1
        samples = sorted(row[0] for row in rows)
        timing[key] = {"p50": round(statistics.median(samples), 3),
                       "p95": round(samples[math.ceil(len(samples) * .95) - 1], 3),
                       "sql": rows[0][1], "entries": rows[0][2]}
    await db.engine.dispose()
    await db.io_engine.dispose()
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
