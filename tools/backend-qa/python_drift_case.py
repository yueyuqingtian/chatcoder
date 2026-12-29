"""仅在临时库内比较漂移的读取；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-drift-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import workflows
    from app.orchestration.workflow import drift, isolation
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowNode, WorkflowRun

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    def seed(conn):
        session = Session(title="QA")
        conn.add(session)
        conn.flush()

        def create(kind="program", parent=None, record=None):
            item = WorkflowRun(session_id=session.id, kind=kind, workspace=str(REPO),
                               parent_run_id=parent, graph_json={"flows": [], "label": "x" * 75000},
                               fingerprint_json=record)
            conn.add(item)
            conn.flush()
            return item.id

        def node(flow, key, kind, scopes):
            item = WorkflowNode(run_id=flow, node_key=key, kind=kind, write_scope_json=scopes,
                                task="t" * 1024, output_json={"log": "x" * 4096})
            conn.add(item)

        directory = REPO / "笔记"
        directory.mkdir()
        for i in range(96):
            (directory / f"{i}.md").write_bytes(b"unchanged\n" * 40)
        (directory / "0.md").write_bytes(b"old\n")
        (directory / "1.md").write_bytes(b"removed\n")
        (directory / "2.md").write_bytes(b"large\n" * 7000)
        (REPO / "outside.txt").write_bytes(b"not in scope")
        patterns = ["笔记/**/*.md", "future.txt"]
        files = drift.snapshot_fingerprint(str(REPO), patterns)
        contents = drift.snapshot_contents(str(REPO), list(files))
        record = drift.fingerprint_record(files, contents, "a" * 40)
        pid = create(record=record)
        child = create("flow", pid)
        node(child, "edit", "execute", patterns)
        for i in range(96):
            node(child, f"review{i}", "review", ["outside.txt"])
        old = create(record=files)
        node(create("flow", old), "edit", "execute", patterns)
        no_record = create()
        no_scope = create(record=record)
        conn.commit()
        (directory / "0.md").write_bytes(b"new\n")
        (directory / "1.md").unlink()
        (directory / "2.md").write_bytes(b"large\n" * 7001)
        (directory / "added.md").write_bytes(b"created\n")
        (REPO / "future.txt").write_bytes(b"literal\n")
        return pid, child, old, no_record, no_scope

    pid, child, old, empty, no_scope = await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(workflows.router, prefix="/api")
    heads, digests, sql, outcomes = [], [], [], []
    checked_out = set()
    original = drift._digest

    def observe_digest(target):
        assert target.is_relative_to(REPO)
        assert not checked_out
        digests.append(target.name)
        return original(target)

    async def current_head(workspace):
        assert Path(workspace).resolve() == REPO
        heads.append(True)
        return "b" * 40

    isolation.head_of = current_head
    drift._digest = observe_digest
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: sql.append(args[2]))
        event.listen(engine, "checkout", lambda _, entry, proxy: checked_out.add(entry))
        event.listen(engine, "checkin", lambda _, entry: checked_out.discard(entry))
    timing = {}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key, rel=None, status=200, expected=None):
            heads.clear()
            digests.clear()
            sql.clear()
            uri = f"/api/workflows/{key}/drift" + ("/diff" if rel is not None else "")
            t = perf_counter_ns()
            response = await ac.get(uri, params={"path": rel} if rel is not None else None)
            ms = (perf_counter_ns() - t) / 1e6
            assert response.status_code == status, (key, rel, status, response.status_code)
            payload = response.json()
            if expected is not None:
                assert payload["status"] == expected, rel
            if status == 200 and rel == "笔记/0.md" and key == pid:
                assert "-old" in payload["diff"] and "+new" in payload["diff"]
            if status == 200 and rel == "笔记/2.md":
                assert payload["diff"] is None and payload["reason"]
            if key == pid and not rel:
                assert payload["head"] == {"from": "a"*40, "to": "b"*40}
                assert payload["files"] == sorted(["笔记/0.md", "笔记/1.md", "笔记/2.md",
                                                    "笔记/added.md", "future.txt"])
            assert sql, "计时须覆盖真实读取连接"
            if VERSION == "B":
                assert len(sql) <= 2 and not any("graph_json" in line or "output_json" in line for line in sql)
                if rel is not None:
                    assert not heads and len(digests) <= 1
            outcomes.append((status, hashlib.sha256(response.content).hexdigest()))
            return ms, len(sql), len(digests), len(heads)

        await check(pid)
        await check(pid, "笔记/0.md", expected="modified")
        await check(pid, "笔记/1.md", expected="deleted")
        await check(pid, "笔记/2.md", expected="modified")
        await check(pid, "笔记/added.md", expected="added")
        await check(pid, "future.txt", expected="added")
        await check(pid, "outside.txt", 409)
        await check(pid, "笔记/3.md", 409)
        await check(pid, "../other", 409)
        await check(old)
        await check(old, "笔记/0.md", expected="modified")
        await check(empty)
        await check(empty, "笔记/0.md", 409)
        await check(no_scope, "笔记/0.md", 409)
        await check(child, "笔记/0.md", 404)
        await check(9999, status=404)
        # 文件上限与排序会影响漂移清单，单文件路径也必须遵循它。
        limit = drift.MAX_FILES
        drift.MAX_FILES = 1
        try:
            await check(pid, "笔记/added.md", 409)
        finally:
            drift.MAX_FILES = limit
        for name, path in (("diff", "笔记/0.md"), ("report", None)):
            rows = [await check(pid, path) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(row[0] for row in rows)
            timing[name] = {"p50": round(statistics.median(samples), 3),
                            "p95": round(samples[math.ceil(len(samples)*.95)-1], 3),
                            "sql": rows[0][1], "digests":rows[0][2], "heads": rows[0][3]}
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
