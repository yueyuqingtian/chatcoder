"""仅 GET 顺序卡的离线 ASGI 比较；没有文件操作或实际撤销。"""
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


def seed(s):
    from app.persistence.models.message import Session
    from app.persistence.models.rollback import RollbackWrite

    s.add_all([Session(id=i, title=f"test {i}") for i in range(1, 7)])
    s.flush()
    rows = []

    def add(sid, tid, path, op, old=None, new=None, binary=False, before=None, after=None):
        rows.append(dict(session_id=sid, turn_id=tid, path=path, op=op, tool="fs_write",
                         old_content=old, new_content=new, binary=binary,
                         diff_before=before, diff_after=after))

    names = ("docs/a.txt", "./docs/a.txt", r"docs\a.txt", "docs//a.txt")
    for i in range(64):
        # 文件名有四种写法；跨轮同路径不能一起去重。
        for j in range(64):
            op = "create" if j == 0 else "delete" if j == 63 and i % 2 == 1 else "modify"
            add(1, i+1, names[j % 4], op, "a" * 2048 if j else None,
                None if op == "delete" else "b" * 2048)
    for i in range(2048):
        add(2, 101 + i // 128, f"p{i}.txt", "create", new="1")
    for i in range(64):
        add(4, i+1, names[i % 4], "create", new="1")
        add(4, i+1, names[(i+1) % 4], "delete", old="1")
    add(5, 407, "tiny", "modify", "a", "b")
    # 旧记录的空串、窗口、二进制、无 op 及大小写不相互合并。
    add(6, 7, "A", None, "", None)
    add(6, 8, "bin", None, binary=True)
    add(6, 9, "window", None, before="", after="")
    add(6, 10, "unknown", None)
    add(6, 11, "AA", "create")
    add(6, 11, "aa", "delete")
    add(6, 12, "x", "create")
    add(6, 12, "x", "delete")
    add(6, 13, "repeat", "create")
    add(6, 13, "other", "modify")
    add(6, 13, "repeat", "delete")
    s.execute(RollbackWrite.__table__.insert(), rows)
    s.commit()


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turns, usage
    from app.persistence import database as db
    from app.persistence.schema_catalog import _ensure_indexes
    from app.services.rollback_review import visible_change_turns

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.io_engine is not db.engine
    await db.init_db()
    async with db.async_session_factory() as s:
        await _ensure_indexes(s)
        await _ensure_indexes(s)
    await db.run_write_locked(seed)
    expected = {1: list(range(1, 65, 2)), 2: list(range(101, 117)), 3: [], 4: [],
                5: [407], 6: [7, 8, 9, 10, 11, 13]}
    # 只调用写入前的原始查询做对照，不执行撤销或任何用户操作。
    async with db.async_session_factory() as s:
        for sid, want in expected.items():
            assert await visible_change_turns(s, sid) == want, sid
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    app.include_router(usage.router, prefix="/api")
    sql, outcomes, timing = [], [], {}
    events, labels, samples = Counter(), {}, {}
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
            event.listen(bind.sync_engine, op, mark)

        def trace(_conn, _cursor, statement, params, *_):
            sql.append((statement, params))
        event.listen(bind.sync_engine, "before_cursor_execute", trace)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(sid):
            sql.clear()
            start = perf_counter_ns()
            res = await ac.get(f"/api/turns/sessions/{sid}/revert_lock")
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == 200 and len(sql) == 1
            statement, params = sql[0]
            assert statement.lstrip().startswith(("SELECT", "WITH"))
            assert " IS NOT NULL" in statement
            samples[sid] = sql[0]
            digest = sha256(res.content).hexdigest()
            assert labels.setdefault(sid, digest) == digest
            outcomes.append(digest)
            want = expected[sid]
            assert res.json() == {"pending_turn_ids": want, "latest_turn_id": want[-1] if want else None}
            return ms, len(res.content)

        for sid in expected:
            await check(sid)
        for label, sid in [("dense", 1), ("unique", 2), ("empty", 3), ("tiny", 5)]:
            rows = [await check(sid) for _ in range(ROUNDS)]
            values = sorted(row[0] for row in rows)
            timing[label] = {"p50": round(median(values), 3),
                             "p95": round(values[math.ceil(.95 * ROUNDS)-1], 3),
                             "sql": 1, "bytes": rows[0][1]}

        async def concurrent(sid):
            response = await ac.get(f"/api/turns/sessions/{sid}/revert_lock")
            digest = sha256(response.content).hexdigest()
            assert response.status_code == 200 and labels[sid] == digest
            return digest

        serial = len(outcomes)
        pooled = serial if VERSION == "B" else 0
        assert events["pooled/checkout"] == events["pooled/checkin"] == pooled, (events, pooled)
        outcomes.extend(await asyncio.gather(*(concurrent(sid) for sid in list(expected) * 2)))
        pooled += int(VERSION == "B")
        assert events["pooled/checkout"] == events["pooled/checkin"] == pooled, (events, pooled)
        assert not db.engine.pool.checkedout()

        # 用量明细与顺序卡共享一个非等待名额，普通审计卡四条连接仍走原短读池。
        async def ordinary(path):
            response = await ac.get(path)
            assert response.status_code == 200
            return sha256(response.content).hexdigest()

        for first in ("lock", "records"):
            users = [ordinary("/api/usage/records?start=2026-01-01&end=2026-01-01") for _ in range(8)]
            locks = [concurrent(i % 6 + 1) for i in range(8)]
            group = locks + users if first == "lock" else users + locks
            group.extend(ordinary("/api/turns/sessions/1/audit") for _ in range(4))
            outcomes.extend(await asyncio.gather(*group))
            # 基线已有 82 的单席明细；候选与顺序卡共用，不另加席位。
            pooled += 5
            assert events["pooled/checkout"] == events["pooled/checkin"] == pooled, (events, pooled)
            assert not db.engine.pool.checkedout()
    assert events["io/checkout"] == events["io/checkin"] == len(outcomes) - pooled
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list(REPO.iterdir())
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        plans = [r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + samples[1][0], samples[1][1])]
        counts = {k: len(conn.execute(q, args).fetchall()) for k, (q, args) in samples.items()}
        assert counts[1] == (512 if VERSION == "B" else 4096) and counts[2] == 2048
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "events": events,
            "plans": plans, "selected": counts}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
