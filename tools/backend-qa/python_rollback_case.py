"""仅在临时库内只读比较回滚影响数；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-rollback-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from sqlalchemy import event
    from app.persistence import database as db
    from app.persistence.models.message import Message, Session
    from app.persistence.models.task import Task
    from app.services import rollback_service as rollback

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    def seed(conn):
        sessions = [Session(title=f"qa-{n}") for n in range(2)]
        conn.add_all(sessions)
        conn.flush()
        tasks, messages = [], []
        for i in range(1536):
            sid = sessions[int(i % 13 == 0)].id
            turn = i // 3 if i % 31 else None
            status = ("pending", "proposed", "running", "done", "cancelled", "failed")[i % 6]
            tasks.append(dict(session_id=sid, turn_id=turn, status=status, title="QA",
                              is_hidden=i % 11 == 0, description="d" * 1400))
        for i in range(8192):
            sid = sessions[int(i % 13 == 0)].id
            turn = i // 16 if i % 31 else None
            messages.append(dict(session_id=sid, turn_id=turn, thread_id=7 if i % 11 else None,
                                 sender_type="user", msg_type="text", deleted=i % 8 == 0,
                                 content={"text": "x" * 2048}))
        conn.execute(Task.__table__.insert(), tasks)
        conn.execute(Message.__table__.insert(), messages)
        ids = [s.id for s in sessions]
        conn.commit()
        return ids, [(r["session_id"], r["turn_id"], r["status"]) for r in tasks], [
            (r["session_id"], r["turn_id"], r["deleted"]) for r in messages
        ]

    ids, tasks, messages = await db.run_write_locked(seed)
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: sql.append(args[2]))

    async def check(sid, turn):
        expected = {
            "tasks": sum(s == sid and status in ("proposed", "pending", "running") and (t or 0) >= turn
                         for s, t, status in tasks),
            "messages": sum(s == sid and not deleted and t is not None and t >= turn
                            for s, t, deleted in messages),
        }
        async with db.async_session_factory() as session:
            sql.clear()
            t = perf_counter_ns()
            actual = await rollback.count_rollback_affected(session, sid, turn)
            ms = (perf_counter_ns() - t) / 1e6
            assert actual == expected, (sid, turn, actual, expected)
            assert sql and all(statement.lstrip().upper().startswith("SELECT") for statement in sql)
            if VERSION == "B":
                assert len(sql) == 1 and sql[0].lower().count("count(") == 2
                assert "messages.content" not in sql[0] and "tasks.description" not in sql[0]
            outcomes.append(actual)
            return ms, len(sql)

    for sid in [*ids, 99999]:
        for turn in (-1, 0, 1, 178, 450, 511, 99999):
            await check(sid, turn)
    for key, turn in (("history", 1), ("tail", 511)):
        rows = [await check(ids[0], turn) for _ in range(ROUNDS)]
        assert len({row[1] for row in rows}) == 1
        samples = sorted(row[0] for row in rows)
        timing[key] = {"p50": round(statistics.median(samples), 3),
                       "p95": round(samples[math.ceil(len(samples) * .95)-1], 3),
                       "sql": rows[0][1]}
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
