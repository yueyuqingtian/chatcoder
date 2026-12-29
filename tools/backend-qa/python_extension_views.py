"""临时扩展菜单与只读明细。仅合成条目，禁止调用扫描、安装、外部工具和在线服务。"""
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


LINKS = WORK / "offline_cards"
ROUTES = {
    "skills": "/api/skills", "names": "/api/skills?summary=true", "linked": "/api/skills?id=4",
    "gone": "/api/skills?id=32", "skill_menu": "/api/skills?summary=true&id=4",
    "skill_filter": "/api/skills?source=fixture", "wrong": "/api/skills?source=other&id=4",
    "tools": "/api/mcp-servers", "tool_names": "/api/mcp-servers?summary=true",
    "tool": "/api/mcp-servers?id=2", "tool_menu": "/api/mcp-servers?summary=true&id=2",
    "tool_filter": "/api/mcp-servers?source=fixture", "absent": "/api/mcp-servers?id=999",
    "tool_wrong": "/api/mcp-servers?source=other&id=2",
}
HOT = ("skills", "names", "linked", "tools", "tool_names", "tool")


def seed(s):
    from app.persistence.models.skill import McpServer, Skill

    LINKS.mkdir()
    for index in range(1, 129):
        linked = not index % 4
        target = LINKS / str(index) / "SKILL.md"
        if linked and index % 32:
            target.parent.mkdir()
            target.write_bytes(b"fixture" * 512 + b"\xff\r\n")
        s.add(Skill(id=index, name=f"item-{index:03d}", display_name=None if index % 2 else "说明",
                    source="other" if index % 3 == 0 else "fixture", description="离线合成",
                    path=target.relative_to(WORK).as_posix() if linked else None,
                    content=None if linked else "body" * 1024,
                    tools=["placeholder"], tags=["synthetic"], is_active=bool(index % 5),
                    meta={"market_icon_url": f"icon-{index}" if index % 2 else None, "unused": "x" * 2048}))
    for index in range(1, 65):
        s.add(McpServer(id=index, name=f"option-{index:03d}", display_name=f"选项 {index}",
                        description="仅本地占位", source="other" if index % 3 == 0 else "fixture",
                        transport="stdio", is_active=bool(index % 7), path="unused",
                        tools=[{"name": "placeholder", "description": "z" * 2048}],
                        meta={"market_icon_url": f"icon-{index}" if index % 2 else None}))
    s.commit()


def verify(key, result, sql, reads):
    assert result.status_code == 200
    data = result.json()
    menu = "summary=true" in ROUTES[key]
    skill = "/api/skills" in ROUTES[key]
    expected = {"wrong": 0, "tool_wrong": 0, "absent": 0, "skills": 128, "names": 128,
                "tools": 64, "tool_names": 64, "skill_filter": 86, "tool_filter": 43}
    assert len(data) == expected.get(key, 1), (key, len(data))
    assert [r["id"] for r in data] == [r["id"] for r in sorted(data, key=lambda v: (v["source"], v["name"]))]
    if menu:
        assert not reads
        assert all(x not in sql for x in (".content", ".path", ".tools", ".command", ".env"))
        for row in data:
            assert set(row) == {"id", "name", "description", "display_name", "source", "is_active", "meta",
                                "auto_load" if skill else "transport"}
            icon = f"icon-{row['id']}" if row["id"] % 2 else None
            assert row["meta"] == ({"market_icon_url": icon} if icon else None)
    else:
        assert (".created_at" in sql) == (VERSION == "A")
    if key == "linked":
        assert data[0]["id"] == 4 and data[0]["content"] == "fixture" * 512 + "\ufffd\n"
        assert len(reads) == 1
    if key == "gone":
        assert data[0]["content"] is None and not reads
    if key == "skills":
        assert len(reads) == 28
    if key == "tool":
        assert data[0]["id"] == 2 and data[0]["tools"][0]["name"] == "placeholder"


async def run():
    import threading
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import skills_mcp, turns, usage
    from app.persistence import database as db

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    await db.run_write_locked(seed)
    app = FastAPI()
    for item in (skills_mcp, turns, usage):
        app.include_router(item.router, prefix="/api")
    for ep in (skills_mcp.list_skills, skills_mcp.list_mcp, skills_mcp.create_skill, skills_mcp.update_mcp):
        assert not db._borrow_panel_slot({"type": "http", "method": "POST", "endpoint": ep})
    sql, outcomes, timing, labels = [], [], {}, {}
    events, points, reads = Counter(), [], []
    owner = threading.get_ident()
    original = Path.read_text

    def tracked(path, *args, **kwargs):
        if path.name == "SKILL.md":
            assert path.resolve().is_relative_to(LINKS)
            reads.append((threading.get_ident() == owner, len(points)))
        return original(path, *args, **kwargs)

    Path.read_text = tracked
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
                points.append(perf_counter_ns())
            event.listen(bind.sync_engine, op, mark)
        event.listen(bind.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key):
            sql.clear()
            events.clear()
            points.clear()
            reads.clear()
            start = perf_counter_ns()
            res = await ac.get(ROUTES[key])
            ms = (perf_counter_ns() - start) / 1e6
            kind = "pooled" if VERSION == "B" else "io"
            assert events == {kind + "/checkout": 1, kind + "/checkin": 1}, events
            assert len(points) == 2 and db.engine.pool.checkedout() == 0
            assert len(sql) == 1 and sql[0].startswith("SELECT")
            assert all(event == ((True, 1) if VERSION == "A" else (False, 2)) for event in reads)
            verify(key, res, sql[0], reads)
            assert res.content == labels.setdefault(ROUTES[key], res.content)
            outcomes.append((key, sha256(res.content).hexdigest()))
            return ms, (points[1] - points[0])/1e6

        for key in ROUTES:
            await check(key)
        series = {k: [] for k in HOT}
        for i in range(ROUNDS):
            offset = i % len(HOT)
            order = HOT[offset:] + HOT[:offset]
            for key in order if i % 2 == 0 else reversed(order):
                series[key].append(await check(key))
        for key, times in series.items():
            elapsed, held = [a for a, _ in times], [b for _, b in times]
            timing[key] = {"p50": round(median(elapsed), 3),
                           "p95": round(sorted(elapsed)[math.ceil(.95 * ROUNDS) - 1], 3),
                           "held_p95": round(sorted(held)[math.ceil(.95 * ROUNDS) - 1], 3),
                           "sql": 1, "size": len(labels[ROUTES[key]])}
        burst_counts = {}
        for first in (True, False):
            events.clear()
            other = ["/api/usage/records?start=2026-01-01&end=2026-01-01",
                     "/api/turns/sessions/1/revert_lock"] * 4
            mine = [ROUTES[k] for k in ("linked", "names", "tool_names", "tool") * 2]
            paths = (mine + other if first else other + mine) + ["/api/turns/sessions/1/audit"] * 4
            mixed = await asyncio.gather(*(ac.get(url) for url in paths))
            for url, res in zip(paths, mixed):
                assert res.status_code == 200 and res.content == labels.setdefault(url, res.content)
                outcomes.append((url, sha256(res.content).hexdigest()))
            assert events["pooled/checkout"] == events["pooled/checkin"] == 5, events
            assert events["io/checkout"] == events["io/checkin"] == 15, events
            assert db.engine.pool.checkedout() == 0
            burst_counts["ours-first" if first else "ours-last"] = dict(events)
        old = labels[ROUTES["linked"]]
        (LINKS / "4/SKILL.md").write_text("改后", encoding="utf8")
        fresh = await ac.get(ROUTES["linked"])
        assert fresh.status_code == 200 and fresh.content != old and fresh.json()[0]["content"] == "改后"
        outcomes.append(("changed", sha256(fresh.content).hexdigest()))
    Path.read_text = original
    assert not list(REPO.iterdir())
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(outcomes).encode()).hexdigest(),
            "receipts": {url: sha256(body).hexdigest() for url, body in labels.items()},
            "rounds": ROUNDS, "cases": len(outcomes), "timing": timing, "burst": burst_counts}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
