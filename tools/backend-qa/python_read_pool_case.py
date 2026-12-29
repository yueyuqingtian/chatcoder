"""仅在临时库内只读比较短读池与工作流程序联查；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-short-read-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turn_history, workflows
    from app.orchestration import subagent
    from app.persistence import database as db
    from app.persistence.models.agent import Agent
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowAttempt, WorkflowNode, WorkflowRun

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.engine is not db.io_engine
    await db.init_db()

    def seed(conn):
        conn.add_all([Session(id=1, title="main"), Session(id=2, title="empty")])
        conn.flush()
        conn.add_all([
            WorkflowRun(id=i, session_id=1, kind="program", status=status, graph_json={"big": "x" * 65536})
            for i, status in enumerate(("running", "waiting_human", "paused", "draft"), start=1)
        ])
        conn.flush()
        conn.add(WorkflowRun(id=5, session_id=1, kind="flow", package_key="dev", parent_run_id=1,
                             status="running", fingerprint_json={"big": "y" * 65536}))
        conn.add_all([
            Agent(id=i, session_id=1, name=f"card {i}", kind="sub", created_at="2026-01-01 12:00:00")
            for i in range(1, 97)
        ])
        conn.flush()
        conn.add_all([
            WorkflowNode(id=i, run_id=5, node_key=key, kind="execute", inputs_json=["z" * 8192])
            for i, key in enumerate(("tiny", "busy", "never"), start=1)
        ])
        conn.flush()
        for node_id, total in [(1, 1), (2, 256)]:
            for pos in range(total):
                conn.add(WorkflowAttempt(node_id=node_id, attempt_no=total - pos,
                                         mode="manual" if pos % 2 else "fresh", status="done",
                                         tool_trace_json=[{"unused": "x" * 8192}]))
        conn.commit()

    await db.run_write_locked(seed)
    subagent.peek_subagent_manager = lambda _sid: None
    workflows.service.pool_snapshot = lambda: {"running": 2, "queued": 0}
    app = FastAPI()
    app.include_router(workflows.router, prefix="/api")
    app.get("/api/turns/sessions/{session_id}/subagents")(turn_history.list_session_subagents)
    sql, acquired, outcomes, timing = [], [], [], {}
    for pool, engine in [("pooled", db.engine), ("io", db.io_engine)]:
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
        event.listen(engine.sync_engine, "checkout", lambda *_, label=pool: acquired.append(label))
    routes = {
        "pool": "/api/workflows/pool",
        "empty": "/api/turns/sessions/2/subagents",
        "cards": "/api/turns/sessions/1/subagents",
        "tiny": "/api/workflows/1/nodes/dev/tiny/attempts",
        "busy": "/api/workflows/1/nodes/dev/busy/attempts",
        "never": "/api/workflows/1/nodes/dev/never/attempts",
        "no_node": "/api/workflows/1/nodes/dev/absent/attempts",
        "no_flow": "/api/workflows/1/nodes/absent/tiny/attempts",
        "no_program": "/api/workflows/404/nodes/dev/tiny/attempts",
        "flow_is_not_program": "/api/workflows/5/nodes/dev/tiny/attempts",
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def check(label):
            sql.clear()
            acquired.clear()
            start = perf_counter_ns()
            result = await client.get(routes[label])
            ms = (perf_counter_ns() - start) / 1e6
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            if VERSION == "B":
                assert acquired == ["pooled"], (label, acquired)
                expected = 2 if label in ("cards", "tiny", "busy", "never") else 1
                assert len(sql) == expected, (label, len(sql))
                assert not any(field in q for q in sql for field in (
                    "fingerprint_json", "tool_trace_json", "graph_json", "inputs_json", "learned_facts",
                ))
            assert db.engine.pool.checkedout() == 0
            body = result.json()
            missing_program = label in ("no_program", "flow_is_not_program")
            if label in ("no_node", "no_flow") or missing_program:
                assert result.status_code == 404
                assert body == {"detail": "工作流不存在" if missing_program else "节点不存在"}
            else:
                assert result.status_code == 200
                if label == "pool":
                    assert body == {"running": 2, "queued": 0, "programs": {"running": 2, "paused": 1}}
                elif label in ("never", "empty"):
                    assert body == []
                elif label == "cards":
                    assert [a["agent_id"] for a in body] == list(range(1, 97))
                else:
                    total = 1 if label == "tiny" else 256
                    assert [a["attempt_no"] for a in body] == list(range(total, 0, -1))
                    assert all("tool_trace_json" not in a for a in body)
            outcomes.append(hashlib.sha256(result.content).hexdigest())
            return ms, len(sql), len(acquired), len(result.content)

        for label in routes:
            await check(label)
        for label in ("pool", "empty", "cards", "tiny", "busy", "never"):
            rows = [await check(label) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(r[0] for r in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(ROUNDS * .95) - 1], 3),
                             "sql": rows[0][1], "connections": rows[0][2], "bytes": rows[0][3]}

        # 24 并发超过短读池的 4+12 总上限，须能归还连接，失败行不能泄漏池租约。
        batch = [list(routes)[i % len(routes)] for i in range(24)]
        results = await asyncio.gather(*(client.get(routes[label]) for label in batch))
        assert db.engine.pool.checkedout() == 0
        for label, response in zip(batch, results):
            want = outcomes[list(routes).index(label)]
            assert hashlib.sha256(response.content).hexdigest() == want
            outcomes.append(want)
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list(REPO.iterdir())
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
