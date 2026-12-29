"""仅在临时空白库生成协作卡片数据，执行真实 GET，不调工具、网络或服务。"""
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


MODE = sys.argv[4]


def seed_chats(s):
    from app.persistence.models.collaboration import Room
    from app.persistence.models.message import Message, Session
    from app.persistence.models.project import Project

    for i in range(1, 5):
        s.add(Project(id=i, name=f"工作区 {i}", path=str(REPO / str(i)), archived=i == 4))
    s.flush()
    for i in range(1, 513):
        s.add(Session(id=i, title=f"Chat {i}" if i % 7 else None,
                      project_id=i % 4 + 1 if i % 11 else None,
                      side_kind="bot" if i % 9 == 0 else "side" if i % 5 == 0 else None,
                      status="archived" if i % 13 == 0 else "active",
                      created_at="2026-01-01 00:00:00", updated_at="2026-03-01 00:00:00"))
    s.flush()
    for i in range(1, 65):
        s.add(Room(id=i, project_id=i % 4 + 1, title=f"协作 {i}" if i % 10 else "",
                   archived=i % 8 == 0, updated=1730000000000 + i * 10,
                   members=[{"agent": "chatcoder"}, {"agent": "codex"}] if i % 3 else [],
                   contexts={"unused": "x" * 65536}, roles_config={"draft": "z" * 8192}))
    s.flush()
    for j in range(64):
        s.execute(Message.__table__.insert(), [
            dict(session_id=i, deleted=(j == 63 or i % 17 == 0), sender_type="agent",
                 thread_id=(j + 7) if j % 3 else None, msg_type="text", content={"v": "unused" * 8},
                 created_at=f"2026-05-{(i % 27) + 1:02d} 10:{j // 60:02d}:{j % 60:02d}")
            for i in range(1, 513)
        ])
    s.commit()


CHAT = "/api/collaboration/session-candidates"
ROUTES = {
    "all": CHAT + "?limit=60",
    "one": CHAT + "?project_id=1&room_id=60",
    "find": CHAT + "?query=ChAT%205&all_projects=true&project_id=2",
    "none": CHAT + "?query=missing",
    "closed": CHAT + "?include_archived=true&project_id=4",
    "archived": CHAT + "?project_id=4",
    "wild": CHAT + "?query=%25&limit=3",
    "invalid": CHAT + "?limit=61",
}


def check_chat(key, body):
    if key in ("none", "archived"):
        assert not body
    elif key == "closed":
        assert body and all(r["project_id"] == 4 for r in body)
    elif key == "one":
        assert body and all(r["project_id"] == 1 and not r["archived"] for r in body)
        assert not any(r["kind"] == "collaboration" and r["id"] == 60 for r in body)
    elif key == "find":
        assert len(body) > 0 and all(r["title"].startswith("Chat 5") for r in body)
        assert all(r["id"] % 9 and r["id"] % 13 and r["project_id"] != 4 for r in body)
        assert not any(r["updated_at"].endswith("01:03") for r in body)
    elif key == "all":
        assert len(body) == 60 and {r["kind"] for r in body} == {"chat", "collaboration"}
    elif key == "wild":
        assert len(body) == 3


def seed_catalog(s):
    from app.persistence.models.skill import McpServer, Skill

    for i in range(1, 129):
        opt = i % 4
        s.add(Skill(id=i, name=f"s-{i:03d}", display_name=f"速查 {i}" if i % 2 else None,
                    description="unused" * (64 if i < 9 else 512), is_active=i % 8 != 0,
                    content=("write notes " * 256) if opt == 1 else ("z" * 12001 if opt == 2 else None),
                    path="examples/SKILL.md" if opt == 3 else None,
                    tools=["unused" * 32], tags=["unused" * 24],
                    meta={"annotation": "unused" * (32 if i < 9 else 2048)}))
    for i in range(1, 65):
        s.add(McpServer(id=i, name=f"m-{i:03d}", display_name=f"成员 {i}" if i % 2 else None,
                        description="unused" * (64 if i < 9 else 1024), is_active=i % 8 != 0,
                        transport="stdio", tools=[{"name": "placeholder", "description": "unused" * 128}]
                        if i % 2 else [], meta={"annotation": "unused" * 12}))
    s.commit()


def reduce_catalog(s):
    from sqlalchemy import update
    from app.persistence.models.skill import McpServer, Skill

    for model in (Skill, McpServer):
        s.execute(update(model).where(model.id > 8).values(is_active=False))
    s.commit()


def check_catalog(key, body, sql):
    assert len(sql) == 2
    skill, mcp = (x[0] for x in sql)
    for field in ("skills.meta", "skills.tags", "skills.description", "skills.tools"):
        assert (field in skill) == (VERSION == "A")
    for field in ("mcp_servers.description", "mcp_servers.path"):
        assert (field in mcp) == (VERSION == "A")
    for field in ("command", "args", "env", "url", "transport", "meta", "tools"):
        assert "mcp_servers." + field in mcp
    assert [r["name"] for r in body] == [
        f"{kind}-{i:03d}" for kind, end in (("s", 128), ("m", 64))
        for i in range(1, (end if key == "dense" else 8) + 1) if i % 8
    ]
    for row in body:
        assert set(row) == {"name", "kind", "label", "agents", "hint"}
        i = int(row["name"][-3:])
        expected = ["chatcoder"] if i % 2 else []
        if row["kind"] == "skill":
            expected = ["chatcoder", "codex", "antigravity"] if i % 2 else ["chatcoder"] if i % 4 else []
        assert row["agents"] == expected
    assert "unused" not in str(body)


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event, text
    from app.gateway.routers import collaboration, turns, usage
    from app.persistence import database as db
    from app.persistence.schema_catalog import _ensure_indexes

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    async with db.async_session_factory() as s:
        await _ensure_indexes(s)
        await _ensure_indexes(s)
    if MODE == "candidates":
        await db.run_write_locked(seed_chats)
        routes, hot = ROUTES, ("all", "one", "find", "none")
    else:
        assert MODE == "catalog"
        await db.run_write_locked(seed_catalog)
        routes, hot = {"dense": "/api/collaboration/resources"}, ("dense",)
    app = FastAPI()
    for item in (collaboration, turns, usage):
        app.include_router(item.router, prefix="/api")
    for endpoint, method in ((collaboration.session_candidates, "POST"),
                             (collaboration.history, "GET"),
                             (collaboration.resources, "POST")):
        assert not db._borrow_panel_slot({"type": "http", "endpoint": endpoint, "method": method})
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
        async def check(key, legacy=False):
            sql.clear()
            events.clear()
            start = perf_counter_ns()
            res = await ac.get(routes[key])
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == (422 if key == "invalid" else 200), (key, res.status_code)
            for pool in ("pooled", "io"):
                assert events[pool + "/checkout"] == events[pool + "/checkin"]
            assert not db.engine.pool.checkedout()
            assert all(q.startswith("SELECT") for q, _ in sql)
            if key != "invalid":
                kind = "pooled" if VERSION == "B" else "io"
                assert events[kind + "/checkout"] == 1
            if MODE == "catalog":
                check_catalog(key, res.json(), sql)
            elif key != "invalid":
                assert len(sql) == (3 if VERSION == "B" else 2), sql
                check_chat(key, res.json())
                assert ("contexts" in sql[-1][0]) == (VERSION == "A")
                assert ("roles_config" in sql[-1][0]) == (VERSION == "A")
                assert "messages.content" not in sql[-2][0]
                if key == "all":
                    label = "legacy" if legacy else "indexed"
                    if label not in plans:
                        query, params = sql[-2]
                        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
                            plan = [r[-1] for r in conn.execute("EXPLAIN QUERY PLAN " + query, params)]
                        plans[label] = plan
                        if VERSION == "B" and not legacy:
                            assert any("SEARCH messages USING COVERING INDEX idx_rs_sessions_activity" in p
                                       for p in plan), plan
                        else:
                            assert any("MATERIALIZE" in p for p in plan), plan
            assert res.content == labels.setdefault(key, res.content)
            outcomes.append((key, sha256(res.content).hexdigest()))
            return ms

        for key in routes:
            await check(key)
        async def measure(key):
            vals = sorted([await check(key) for _ in range(ROUNDS)])
            timing[key] = dict(p50=round(median(vals), 3), p95=round(vals[math.ceil(.95*ROUNDS)-1], 3),
                               sql=len(sql), size=len(labels[key]))
        for key in hot:
            await measure(key)
        group = list(hot) * (8 // len(hot))
        events.clear()
        burst = await asyncio.gather(*(ac.get(routes[k]) for k in group))
        for key, res in zip(group, burst):
            assert res.status_code == 200 and res.content == labels[key]
            outcomes.append((key, sha256(res.content).hexdigest()))
        borrowed = 1 if VERSION == "B" else 0
        assert events["pooled/checkout"] == events["pooled/checkin"] == borrowed, events
        assert events["io/checkout"] == events["io/checkin"] == len(group) - borrowed, events
        burst_counts = {"alone": dict(events)}
        for first in (True, False):
            # 与 82、92 的 GET 共享一个额外席位；原审计卡四路仍走短读。
            events.clear()
            other = ["/api/usage/records?start=2026-01-01&end=2026-01-01",
                     "/api/turns/sessions/1/revert_lock"] * 4
            mine = [routes[k] for k in group]
            paths = (mine + other if first else other + mine) + ["/api/turns/sessions/1/audit"] * 4
            mixed = await asyncio.gather(*(ac.get(url) for url in paths))
            for url, res in zip(paths, mixed):
                assert res.status_code == 200
                assert res.content == labels.setdefault(url, res.content)
                outcomes.append((url, sha256(res.content).hexdigest()))
            assert events["pooled/checkout"] == events["pooled/checkin"] == 5, events
            assert events["io/checkout"] == events["io/checkin"] == 15, events
            assert db.engine.pool.checkedout() == 0
            burst_counts["ours-first" if first else "ours-last"] = dict(events)
        if MODE == "catalog":
            await db.run_write_locked(reduce_catalog)
            routes["small"] = routes["dense"]
            await check("small")
            await measure("small")
        else:
            async with db.async_session_factory() as s:
                await s.execute(text("DROP INDEX idx_rs_sessions_activity"))
                await s.commit()
            for key in routes:
                await check(key, legacy=True)
            async with db.async_session_factory() as s:
                await _ensure_indexes(s)
                await _ensure_indexes(s)
            await check("all")
    assert db.engine.pool.checkedout() == 0 and not list(REPO.iterdir())
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing,
            "plans": plans, "burst": burst_counts}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
