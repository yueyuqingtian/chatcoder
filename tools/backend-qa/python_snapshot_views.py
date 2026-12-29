"""快照历史与单条只读卡片的 ASGI 对照。临时数据，不打开检查点或工作区。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-short-read-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


BASE = "/api/turns/"
ROUTES = {
    "one": "1/snapshot", "huge": "2/snapshot", "legacy": "3/snapshot",
    "null": "4/snapshot", "missing": "600000/snapshot",
    "zero": "sessions/3/snapshots", "mixed": "sessions/1/snapshots", "dense": "sessions/2/snapshots",
    "small": "sessions/4/snapshots",
}
HOT = ("one", "huge", "small", "mixed", "dense", "zero")


def seed(s):
    from app.persistence.models.message import Session
    from app.persistence.models.rollback import TurnSnapshot

    s.add_all(Session(id=i, title=f"synthetic-{i}") for i in (1, 2, 3, 4))
    s.flush()
    rows = []
    for i in [1, 2, 3, 4, 5, 6, 7, *range(100, 484)]:
        if i == 3:
            files = ["路径.txt", "路径.txt", "", "folder/file.csv", {}, None, False, 5,
                     {"path": "a.txt", "ckpt": "never-publish"}, {"path": 0}, {"path": ""},
                     {"nested": {"path": "ignored"}}]
        elif i == 4:
            files = None
        else:
            count = 2048 if i == 2 else 16 if i >= 100 else 1
            files = [{"path": f"目录/{i}-{k}.txt", "ckpt": "never-publish" * 12} for k in range(count)]
        rows.append(dict(id=i, turn_id=i, user_message_id=i + 9 if i % 2 else None,
                         session_id=1 if i < 5 else 4 if i < 100 else 2, git_head="f" * 40 if i % 2 else None,
                         file_list=files, new_files=None if i == 4 else [f"新建 {i}.txt"],
                         rolled_back=i % 5 == 0, created_at="2026-12-01 10:01:02"))
    s.execute(TurnSnapshot.__table__.insert(), rows)
    s.commit()


def verify(key, res):
    assert res.status_code == (404 if key == "missing" else 200)
    assert b"never-publish" not in res.content and b"ckpt" not in res.content
    data = res.json()
    if key == "one":
        assert data["file_list"] == ["目录/1-0.txt"]
    if key == "legacy":
        assert data["file_list"] == ["路径.txt", "路径.txt", "", "folder/file.csv", "a.txt"]
    if key == "huge":
        assert len(data["file_list"]) == 2048 and data["file_list"][-1] == "目录/2-2047.txt"
    if key == "null":
        assert data["file_list"] is None and data["new_files"] is None
    if key == "zero":
        assert data == []
    if key == "small":
        assert [x["turn_id"] for x in data] == [7, 6, 5]
    if key in ("mixed", "dense"):
        want = range(4, 0, -1) if key == "mixed" else range(483, 99, -1)
        assert [x["turn_id"] for x in data] == list(want)
    if key == "missing":
        assert data == {"detail": "该 turn 无快照"}


def stats(values):
    return dict(p50=round(median(values), 3), p95=round(sorted(values)[math.ceil(.95 * len(values)) - 1], 3))


async def run():
    import threading
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import snapshot_views, turns, usage
    from app.persistence import database as db
    from app.persistence.schema_catalog import _ensure_indexes

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    async with db.async_session_factory() as s:
        await _ensure_indexes(s)
        await _ensure_indexes(s)
    await db.run_write_locked(seed)
    app = FastAPI()
    for item in (turns, usage):
        app.include_router(item.router, prefix="/api")
    assert not db._borrow_panel_slot({"type": "http", "method": "POST", "endpoint": turns.get_snapshot})
    sql, outcomes, timing, plans, labels = [], [], {}, {}, {}
    events, points, threads = Counter(), [], []
    ident = threading.get_ident()
    original = snapshot_views._view_rows

    def watch(rows):
        threads.append((ident == threading.get_ident(), db.engine.pool.checkedout()))
        return original(rows)

    snapshot_views._view_rows = watch
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
                points.append(perf_counter_ns())
            event.listen(bind.sync_engine, op, mark)

        def trace(_conn, _cursor, statement, params, *_):
            sql.append((statement, params))
        event.listen(bind.sync_engine, "before_cursor_execute", trace)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key):
            sql.clear()
            events.clear()
            points.clear()
            threads.clear()
            start = perf_counter_ns()
            res = await ac.get(BASE + ROUTES[key])
            ms = (perf_counter_ns() - start) / 1e6
            kind = "pooled" if VERSION == "B" or "/snapshots" in ROUTES[key] else "io"
            assert events == {kind + "/checkout": 1, kind + "/checkin": 1}, events
            assert len(points) == 2 and db.engine.pool.checkedout() == 0
            if VERSION == "B":
                assert threads == [(key not in ("mixed", "dense", "huge"), 0)], (key, threads)
            assert len(sql) == 1 and sql[0][0].startswith("SELECT")
            if key not in plans:
                with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
                    plans[key] = [r[-1] for r in conn.execute("EXPLAIN QUERY PLAN " + sql[0][0], sql[0][1])]
            verify(key, res)
            assert res.content == labels.setdefault(ROUTES[key], res.content)
            outcomes.append((key, sha256(res.content).hexdigest()))
            return ms, (points[1] - points[0])/1e6

        for key in ROUTES:
            await check(key)
        # 轮换首项与方向，避免空列表总在连续 20 个超长列表完成后采样。
        series = {k: [] for k in HOT}
        for i in range(ROUNDS):
            offset = i % len(HOT)
            order = HOT[offset:] + HOT[:offset]
            for key in order if i % 2 == 0 else reversed(order):
                series[key].append(await check(key))
        for key, times in series.items():
            timing[key] = {**stats([a for a, _ in times]), "held": stats([b for _, b in times]),
                           "sql": len(sql), "size": len(labels[ROUTES[key]])}
        burst_counts = {}
        for first in (True, False):
            events.clear()
            other = ["/api/usage/records?start=2026-01-01&end=2026-01-01",
                     "/api/turns/sessions/1/revert_lock"] * 4
            mine = [BASE + ROUTES[k] for k in ("one", "huge", "null", "legacy") * 2]
            paths = (mine + other if first else other + mine) + ["/api/turns/sessions/1/audit"] * 4
            mixed = await asyncio.gather(*(ac.get(url) for url in paths))
            for url, res in zip(paths, mixed):
                assert res.status_code == 200 and res.content == labels.setdefault(url, res.content)
                outcomes.append((url, sha256(res.content).hexdigest()))
            assert events["pooled/checkout"] == events["pooled/checkin"] == 5, events
            assert events["io/checkout"] == events["io/checkin"] == 15, events
            assert db.engine.pool.checkedout() == 0
            burst_counts["ours-first" if first else "ours-last"] = dict(events)
    assert not list(REPO.iterdir())
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "receipts": {url: sha256(body).hexdigest() for url, body in labels.items()},
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "plans": plans, "burst": burst_counts}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
