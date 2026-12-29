"""ASGI 合成只读预览：工作区均为临时文件，不访问实际项目或运行中的库。"""
import asyncio
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import sqlite3
from statistics import median
import sys
from threading import get_ident
from time import perf_counter_ns

WORK = Path.cwd().resolve()
LANE = WORK.parent
REPO = LANE / "workspace"
VERSION, POSITION, ROUNDS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
assert LANE.parent.name.startswith("chatcoder-synthetic-preview-db-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


def tree():
    return sorted((str(p.relative_to(REPO)), p.stat().st_mtime_ns, sha256(p.read_bytes()).hexdigest())
                  for p in REPO.rglob("*") if p.is_file())


def seed(s):
    from app.persistence.models.message import Session
    from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
    from app.persistence.models.turn import Turn

    s.add_all([Session(id=i, title=f"test {i}", worktree_path=str(REPO) if i != 3 else None)
               for i in (1, 2, 3, 4, 5, 6)])
    s.flush()
    # 另一个会话里有 4096 笔无关记录，查同一工作区不能跨会话。
    s.execute(RollbackWrite.__table__.insert(), [
        dict(session_id=6, turn_id=i, path="noise.txt", tool="fs_write", op="modify",
             old_content="old", new_content="x" * 512) for i in range(1000, 5096)
    ])
    s.execute(TurnSnapshot.__table__.insert(), [
        dict(session_id=6, turn_id=i, file_list=[], new_files=[]) for i in range(1000, 5096)
    ])
    for tid in range(1, 33):
        path = f"doc{tid}.txt"
        file = REPO / f"checkpoint-{tid}"
        file.write_text(f"before {tid}", encoding="utf8")
        stamp = 1767225600 + (3600 if tid % 2 else -3600)
        os.utime(file, (stamp, stamp))
        # 相邻轮交替早于/晚于本轮开始。最后两轮检验畸形时刻、缺 Turn。
        if tid != 32:
            started = "invalid" if tid == 31 else "2026-01-01T00:00:00Z"
            s.add(Turn(id=tid, session_id=1, started_at=started, status="completed"))
        s.add(TurnSnapshot(session_id=1, turn_id=tid,
                           file_list=[{"path": path, "ckpt": str(file)}], new_files=[]))
        s.add(RollbackWrite(session_id=1, turn_id=tid, path=path, tool="fs_write", op="delete",
                            old_content=f"before {tid}", new_content=None))

    for sid, tid in [(2, 40), (3, 41), (4, 42), (5, 43), (5, 44)]:
        s.add(Turn(id=tid, session_id=sid, status="completed", inherited=tid == 43))
        if tid != 44:
            s.add(TurnSnapshot(session_id=sid, turn_id=tid, rolled_back=tid == 42,
                               file_list=[], new_files=["only.txt"] if tid == 40 else []))
    for path in ("live.txt", "manual.txt"):
        (REPO / path).write_bytes(b"current" if path == "live.txt" else b"manual")
        s.add(RollbackWrite(session_id=2, turn_id=40, path=path, op="modify", tool="fs_write",
                            old_content="previous", new_content="current"))
    s.commit()


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turns
    from app.persistence import database as db
    from app.services import rollback_actions as actions

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.io_engine is not db.engine
    await db.init_db()
    from app.persistence.schema_catalog import _ensure_indexes
    async with db.async_session_factory() as test_db:
        await _ensure_indexes(test_db)
        await _ensure_indexes(test_db)
    await db.run_write_locked(seed)
    untouched = tree()
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    sql, outcomes, timing = [], [], {}
    events, labels, samples = Counter(), {}, {}
    main_thread, planner = get_ident(), actions.build_plan

    def inspect(*args, **kwargs):
        # 包装仅计数；原规划函数、冲突与历史判定均真实执行。
        assert (get_ident() == main_thread) == (VERSION == "A")
        events["plans"] += 1
        return planner(*args, **kwargs)

    actions.build_plan = inspect
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
            event.listen(bind.sync_engine, op, mark)

        def trace(_conn, _cursor, statement, params, *_):
            sql.append((statement, params))
        event.listen(bind.sync_engine, "before_cursor_execute", trace)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(tid, status=200):
            sql.clear()
            start = perf_counter_ns()
            res = await ac.get(f"/api/turns/{tid}/rollback_preview")
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == status and sql, (tid, res.status_code)
            assert all(q.startswith("SELECT") for q, _ in sql)
            assert str(REPO).encode() not in res.content
            assert db.engine.pool.checkedout() == 0
            body = res.json()
            digest = sha256(res.content).hexdigest()
            assert labels.setdefault(tid, digest) == digest
            outcomes.append(digest)
            if tid == 1:
                assert body["ok"] and len(body["files"]) == 32
                assert {r["path"] for r in body["files"]} == {f"doc{i}.txt" for i in range(1, 33)}
                for q, params in sql:
                    if "FROM rollback_writes" in q:
                        samples["writes"] = (q, params)
                    if "turn_snapshots.file_list" in q and "turn_snapshots.turn_id >=" in q:
                        samples["snapshots"] = (q, params)
                if VERSION == "B":
                    assert len(sql) == 5 and "turns.started_at" in samples["snapshots"][0]
                    assert "turn_snapshots.git_head" not in samples["snapshots"][0]
                else:
                    assert len(sql) >= 67
            if tid == 40:
                paths = {r["path"]: r for r in body["files"]}
                assert paths["live.txt"]["after"] == "previous"
                assert paths["manual.txt"]["conflict"] and paths["only.txt"]["conflict"]
            if tid == 41:
                assert not body["files"] and not body["conflicts"]
            return ms, len(sql), len(res.content)

        for tid, status in ((1, 200), (31, 200), (32, 200), (40, 200), (41, 200),
                            (42, 400), (43, 409), (44, 404), (999, 404)):
            await check(tid, status)
        for label, tid in (("delete32", 1), ("ordinary", 40), ("orphan", 32)):
            rows = [await check(tid) for _ in range(ROUNDS)]
            assert len({row[1:] for row in rows}) == 1
            values = sorted(row[0] for row in rows)
            timing[label] = {"p50": round(median(values), 3),
                             "p95": round(values[math.ceil(.95 * ROUNDS) - 1], 3),
                             "sql": rows[0][1], "bytes": rows[0][2]}

        async def concurrent(tid):
            response = await ac.get(f"/api/turns/{tid}/rollback_preview")
            digest = sha256(response.content).hexdigest()
            assert response.status_code == 200 and labels[tid] == digest
            return digest

        outcomes.extend(await asyncio.gather(*(concurrent(tid) for tid in (1, 40, 41, 32) * 2)))
    assert events["io/checkout"] == events["io/checkin"] == len(outcomes)
    assert not events["pooled/checkout"] and not db.engine.pool.checkedout()
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert tree() == untouched
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        plans = {k: [r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + q, params)]
                 for k, (q, params) in samples.items()}
    assert any("ix_rollback_writes_session_turn" in x for x in plans["writes"]), plans
    assert any("ix_turn_snapshots_session" in x for x in plans["snapshots"]), plans
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "events": events, "plans": plans}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
