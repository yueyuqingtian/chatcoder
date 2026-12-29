"""仅在临时库内比较事件与节点历史的读取；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-events-")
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
    from app.orchestration.workflow import store
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowAttempt, WorkflowEvent, WorkflowNode, WorkflowRun

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    def seed(conn):
        session = Session(title="QA")
        conn.add(session)
        conn.flush()
        graph = {"flows": [], "label": "x" * 100_000}
        root = WorkflowRun(session_id=session.id, kind="program", graph_json=graph)
        empty = WorkflowRun(session_id=session.id, kind="program")
        conn.add_all([root, empty])
        conn.flush()
        child_id = None
        for ix in range(6):
            child = WorkflowRun(
                session_id=session.id, kind="flow", parent_run_id=root.id, package_key=f"f{ix}",
                graph_json=graph,
            )
            conn.add(child)
            conn.flush()
            child_id = child.id
            for j in range(10):
                node = WorkflowNode(
                    run_id=child.id, node_key=f"k{j}", kind="write", task="t"*1024,
                    write_scope_json=[], output_json={"log": "x" * 48_000},
                )
                conn.add(node)
                if ix == 0 and j == 0:
                    conn.flush()
                    for attempt in range(8):
                        conn.add(WorkflowAttempt(
                            node_id=node.id, attempt_no=attempt + 1, status="done", reason="qa",
                            tool_trace_json=[{"trace": "z" * 64_000}],
                        ))
        conn.add_all(WorkflowEvent(
            run_id=root.id, seq=n, type="node.progress", node_key="k0",
            payload_json=({"line": n, "message": "x" * 120} if n % 7 else None),
            created_at="2026-01-01 12:00:00",
        ) for n in range(1, 252))
        # 子流程即使意外存在同序号事件，也不能被当作根程序。
        conn.add(WorkflowEvent(run_id=child_id, seq=1, type="child", created_at="2026-01-01 12:00:00"))
        ids = root.id, empty.id, child_id
        conn.commit()
        return ids

    pid, empty, child = await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(workflows.router, prefix="/api")
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: sql.append(args[2]))

    def assert_event(payload, start):
        seqs = [row["seq"] for row in payload]
        assert seqs == list(range(max(1, start + 1), min(max(0, start) + 201, 252)))
        assert all(row["payload"] == {} for row in payload if row["seq"] % 7 == 0)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def check(key, tail, status=200):
            sql.clear()
            uri = f"/api/workflows/{key}/" + tail
            t = perf_counter_ns()
            if tail == "template":
                response = await ac.post(uri, json={"name": "no-plan"})
            else:
                response = await ac.get(uri)
            ms = (perf_counter_ns() - t) / 1e6
            assert response.status_code == status, (key, tail, response.status_code)
            assert sql and all(s.lstrip().upper().startswith("SELECT") for s in sql)
            data = response.json()
            if status == 200 and tail.startswith("events"):
                if key == empty:
                    assert data == []
                else:
                    assert_event(data, int(tail.split("=")[-1]) if "=" in tail else 0)
            if status == 200 and tail.endswith("/attempts"):
                ids = [row["attempt_no"] for row in data]
                assert ids == (list(range(1, 9)) if "k0" in tail else [])
            if VERSION == "B":
                assert not any("output_json" in s or "tool_trace_json" in s for s in sql)
                if tail != "template":
                    assert not any("graph_json" in s for s in sql)
                if tail.startswith("events") or tail == "template":
                    assert len(sql) == 1
                elif tail.endswith("/attempts"):
                    assert len(sql) <= 4
            outcomes.append((status, hashlib.sha256(response.content).hexdigest()))
            return ms, len(sql), len(response.content)

        for start in (-9, 0, 1, 9, 51, 137, 250, 251, 999):
            await check(pid, f"events?after_seq={start}")
        await check(pid, "events")
        await check(empty, "events")
        await check(child, "events", 404)
        await check(9999, "events", 404)
        await check(empty, "template", 409)
        await check(child, "template", 404)
        await check(9999, "template", 404)
        await check(pid, "nodes/f0/k0/attempts")
        await check(pid, "nodes/f0/k1/attempts")
        await check(pid, "nodes/f0/missing/attempts", 404)
        await check(pid, "nodes/missing/k0/attempts", 404)
        await check(child, "nodes/f0/k0/attempts", 404)
        for tag, tail in (("events", "events"), ("empty", "events?after_seq=251"),
                          ("attempts", "nodes/f0/k0/attempts")):
            rows = [await check(pid, tail) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(row[0] for row in rows)
            timing[tag] = {"p50": round(statistics.median(samples), 3),
                           "p95": round(samples[math.ceil(len(samples) * .95) - 1], 3),
                           "sql": rows[0][1], "bytes": rows[0][2]}
    assert [e["seq"] for e in await store.list_events(pid, 2, 3)] == [3, 4, 5]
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
