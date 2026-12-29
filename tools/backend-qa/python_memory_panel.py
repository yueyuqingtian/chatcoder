"""仅临时库合成记忆数据，核对管理列表和页签计数。"""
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


N = 16384
BASE = "/api/memories"
ROUTES = {
    "all": BASE,
    "scope": BASE + "?scope=project&include_candidate=false",
    "session": BASE + "?session_id=3",
    "project": BASE + "?scope=project&project_id=3",
    "keyword": BASE + "?q=%20needle%20",
    "needle": BASE + "?q=single-exact",
    "empty": BASE + "?q=missing",
    "wild": BASE + "?q=%25",
    "count": BASE + "/counts",
    "active": BASE + "/counts?include_candidate=false",
}
HOT = ("all", "scope", "keyword", "count", "active")


def seed(s):
    from app.persistence.models.memory import MemoryEntry
    from app.persistence.models.message import Session

    # 混合 @ 候选响应含会话创建与更新时间。不同隔离进程也必须逐字节一致。
    s.add_all(Session(id=i, title=f"synthetic-{i}", created_at="2026-01-01 00:00:00",
                      updated_at="2026-01-01 00:00:00") for i in range(1, 81))
    s.flush()
    for offset in range(0, N, 256):
        items = []
        for i in range(offset + 1, offset + 257):
            sid = (i * 17) % 79 + 1
            layer = ("session", "session", "project", "global")[i % 4] if i % 101 else "other"
            prefix = "single-exact" if i == N else "needle" if i % 239 == 0 else ""
            items.append(dict(
                id=i, session_id=None if layer == "global" else sid, turn_id=i % 211,
                text=f"{prefix} {i} " + "fixture " * 20, kind="fact",
                usage_count=0 if i == N else i % 9, scope=layer, candidate=i % 7 == 0,
                project_id=sid % 9 + 1 if layer == "project" else None,
                expires_at="2026-01-01" if i % 13 == 0 else None,
                superseded_by=3 if i % 17 == 0 else None,
                keywords='["' + 'tag' * 64 + '"]', origin="manual",
                generated_at=f"2026-11-{i % 3 + 1:02d} 10:20:00",
            ))
        s.execute(MemoryEntry.__table__.insert(), items)
    s.commit()


def verify(key, response, statement, counts):
    data = response.json()
    if key in ("count", "active"):
        assert data == counts[key], (data, counts[key])
        assert ("GROUP BY" in statement) == (VERSION == "A")
        return
    assert ("memory_entries.keywords" in statement) == (VERSION == "A")
    assert ("memory_entries.origin" in statement) == (VERSION == "A")
    assert b'"keywords"' not in response.content and b'"origin"' not in response.content
    assert len(data) <= 500
    ranks = [(r["usage_count"], r["generated_at"]) for r in data]
    assert ranks == sorted(ranks, reverse=True)
    if key in ("all", "wild"):
        assert len(data) == 500 and all(r["id"] != N for r in data)
    elif key == "scope":
        assert len(data) == 500 and all(r["scope"] == "project" and not r["candidate"] for r in data)
    elif key == "session":
        assert data and all(r["session_id"] == 3 for r in data)
    elif key == "project":
        assert data and all(r["project_id"] == 3 and r["scope"] == "project" for r in data)
    elif key == "keyword":
        assert len(data) == N // 239 and all("needle" in r["text"] for r in data)
    elif key == "needle":
        assert [r["id"] for r in data] == [N]
    elif key == "empty":
        assert not data


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import collaboration, memories, turns, usage
    from app.persistence import database as db
    from app.persistence.schema_catalog import _ensure_indexes

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    async with db.async_session_factory() as s:
        await _ensure_indexes(s)
        await _ensure_indexes(s)
    await db.run_write_locked(seed)
    counts = {}
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        for key, where in (("count", ""), ("active", " WHERE candidate IS 0")):
            layers = Counter(r[0] for r in conn.execute("SELECT scope FROM memory_entries" + where))
            counts[key] = {"global": layers["global"], "project": layers["project"],
                           "session": layers["session"] + layers["other"], "all": sum(layers.values())}

    app = FastAPI()
    for item in (collaboration, memories, turns, usage):
        app.include_router(item.router, prefix="/api")
    for name in ("promote_memory", "delete_memory", "update_memory", "list_memories", "count_memories"):
        scope = {"type": "http", "endpoint": getattr(memories, name), "method": "POST"}
        assert not db._borrow_panel_slot(scope)
    sql, outcomes, timing, plans, labels = [], [], {}, {}, {}
    events = Counter()
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
            event.listen(bind.sync_engine, op, mark)

        def trace(_conn, _cursor, statement, params, *_):
            sql.append((statement, params))
        event.listen(bind.sync_engine, "before_cursor_execute", trace)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key):
            sql.clear()
            events.clear()
            start = perf_counter_ns()
            res = await ac.get(ROUTES[key])
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == 200 and not db.engine.pool.checkedout()
            kind = "pooled" if VERSION == "B" else "io"
            assert events == {kind + "/checkout": 1, kind + "/checkin": 1}, events
            assert len(sql) == 1 and sql[0][0].startswith("SELECT")
            query, params = sql[0]
            if key not in plans:
                with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
                    plans[key] = [r[-1] for r in conn.execute("EXPLAIN QUERY PLAN " + query, params)]
            verify(key, res, query, counts)
            assert res.content == labels.setdefault(ROUTES[key], res.content)
            outcomes.append((key, sha256(res.content).hexdigest()))
            return ms

        for key in ROUTES:
            await check(key)
        for key in HOT:
            vals = sorted([await check(key) for _ in range(ROUNDS)])
            timing[key] = dict(p50=round(median(vals), 3), p95=round(vals[math.ceil(.95*ROUNDS)-1], 3),
                               sql=len(sql), size=len(labels[ROUTES[key]]))
        burst_counts = {}
        for first in (True, False):
            events.clear()
            other = ["/api/usage/records?start=2026-01-01&end=2026-01-01",
                     "/api/turns/sessions/1/revert_lock", "/api/collaboration/resources",
                     "/api/collaboration/session-candidates"] * 2
            mine = [ROUTES[k] for k in ("all", "scope", "count", "active") * 2]
            paths = (mine + other if first else other + mine) + ["/api/turns/sessions/1/audit"] * 4
            mixed = await asyncio.gather(*(ac.get(url) for url in paths))
            for url, res in zip(paths, mixed):
                assert res.status_code == 200 and res.content == labels.setdefault(url, res.content)
                outcomes.append((url, sha256(res.content).hexdigest()))
            assert events["pooled/checkout"] == events["pooled/checkin"] == 5, events
            assert events["io/checkout"] == events["io/checkin"] == 15, events
            assert db.engine.pool.checkedout() == 0
            burst_counts["ours-first" if first else "ours-last"] = dict(events)
    assert db.engine.pool.checkedout() == 0 and not list(REPO.iterdir())
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "receipts": {url: sha256(body).hexdigest() for url, body in labels.items()},
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "counts": counts,
            "plans": plans, "burst": burst_counts}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
