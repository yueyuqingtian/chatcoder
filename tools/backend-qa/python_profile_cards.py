"""合成配置与成员档案的卡片读取；不运行智能体，不启动外部服务。"""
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


def seed(s):
    from app.persistence.models.config import ConfigProfile
    from app.persistence.models.project import Project
    from app.persistence.models.subagent_profile import SubagentProfile

    s.add(Project(id=1, name="synthetic", path=str(REPO)))
    s.flush()
    for i in range(1, 65):
        s.add(ConfigProfile(id=i, name=f"配置 {i}", scope="project" if i % 2 else "global",
                            project_id=1 if i % 2 else None, is_active=i == 1,
                            data={"n": i, "color": "蓝", "nested": {"key": None}}))
    for i in range(1, 257):
        s.add(SubagentProfile(id=i, name={1: "explore", 2: "general"}.get(i, f"member-{i}"),
                              display_name=f"用户 {i}" if i % 2 == 0 else None,
                              system_prompt="unread-prompt" * 1024,
                              tools_whitelist=["retired-tools" * 256, "hidden"],
                              description="自定义" if i % 3 else None, revision=i, is_active=i % 7 != 0,
                              reasoning_effort="high", execution_mode=None if i % 4 else "readonly"))
    s.commit()


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import profiles, subagents
    from app.persistence import database as db

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.io_engine is not db.engine
    await db.init_db()
    await db.run_write_locked(seed)
    app = FastAPI()
    for router in (profiles, subagents):
        app.include_router(router.router, prefix="/api")
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            scope = {"endpoint": router.list_profiles, "method": method}
            assert db._is_short_read(scope) == (method == "GET" and VERSION == "B")
    assert not db._is_short_read({"endpoint": subagents.get_profile, "method": "GET"})
    routes = {
        "all": "/api/profiles", "project": "/api/profiles?project_id=1",
        "empty": "/api/profiles?project_id=9999", "members": "/api/subagents",
        "detail404": "/api/subagents/9999",
    }
    sql, outcomes, timing = [], [], {}
    events, labels = Counter(), {}
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
            event.listen(bind.sync_engine, op, mark)

        event.listen(bind.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key):
            sql.clear()
            events.clear()
            start = perf_counter_ns()
            res = await ac.get(routes[key])
            ms = (perf_counter_ns() - start) / 1e6
            assert res.status_code == (404 if key == "detail404" else 200)
            kind = "pooled" if VERSION == "B" and key != "detail404" else "io"
            assert events == {kind + "/checkout": 1, kind + "/checkin": 1}, events
            assert len(sql) == 1 and sql[0].startswith("SELECT") and db.engine.pool.checkedout() == 0
            body = res.json()
            if key == "members":
                assert "system_prompt" not in sql[0]
                assert ("tools_whitelist" in sql[0]) == (VERSION == "A")
                assert len(body) == 256 and body[6]["is_active"] is False
                assert body[0]["builtin"] and body[1]["display_name"] == "用户 2"
                assert body[-1]["revision"] == 256 and body[-1]["execution_mode"] == "readonly"
                for field in (b"system_prompt", b"tools_whitelist", b"retired-tools", b"unread-prompt"):
                    assert field not in res.content
            elif key in ("all", "project", "empty"):
                ids = list(range(1, 65, 1 if key == "all" else 2)) if key != "empty" else []
                assert [p["id"] for p in body] == ids
                assert all(p["data"] == {"n": p["id"], "color": "蓝", "nested": {"key": None}} for p in body)
            digest = sha256(res.content).hexdigest()
            assert labels.setdefault(key, digest) == digest
            outcomes.append(digest)
            return ms, len(res.content)

        for key in routes:
            await check(key)
        for key in ("all", "project", "empty", "members"):
            rows = [await check(key) for _ in range(ROUNDS)]
            values = sorted(r[0] for r in rows)
            timing[key] = {"p50": round(median(values), 3),
                           "p95": round(values[math.ceil(.95 * ROUNDS)-1], 3),
                           "bytes": rows[0][1], "sql": 1}

        async def concurrent(key):
            res = await ac.get(routes[key])
            digest = sha256(res.content).hexdigest()
            assert res.status_code == 200 and labels[key] == digest
            return digest

        events.clear()
        group = ("all", "project", "empty", "members") * 6
        outcomes.extend(await asyncio.gather(*(concurrent(k) for k in group)))
        kind = "pooled" if VERSION == "B" else "io"
        assert events == {kind + "/checkout": len(group), kind + "/checkin": len(group)}
    assert db.engine.pool.checkedout() == 0 and not list(REPO.iterdir())
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "burst": events}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
