"""仅在临时库内只读比较工作流卡片与暂停程序摘要；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-panel-")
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
    from app.persistence.models.workflow import WorkflowNode, WorkflowRun

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()

    planned = {"flows": [
        {"key": f"key{i}", "nodes": [{"key": "k7"}, {"key": "k3"}]}
        for i in range(3)
    ]}

    def seed(conn):
        conn.add_all([Session(id=i, title=f"session {i}") for i in (1, 2, 3)])
        conn.flush()
        for pid in range(1, 18):
            conn.add(WorkflowRun(id=pid, session_id=1 if pid <= 16 else 2, kind="program",
                                 title=f"p{pid}", status="paused" if pid % 4 else "waiting_human",
                                 pause_kind="network", pause_reason=f"reason {pid}",
                                 paused_at="2026-12-16 12:01:02", graph_json={"flows": []} if pid % 4 else planned,
                                 fingerprint_json={"unused": "x" * 65536}))
        conn.flush()
        for pid in range(2, 18):
            sid = 1 if pid <= 16 else 2
            for i in range(3 if sid == 1 else 1):
                flow = 10 * pid + i
                conn.add(WorkflowRun(id=flow, session_id=sid, parent_run_id=pid, kind="flow",
                                     title=f"f{i}", package_key=f"key{i}", status="paused",
                                     graph_json={"unused": "g" * 65536}))
                conn.flush()
                for n in range(32 if sid == 1 else 1):
                    gate = not pid % 4 and n in (3, 7, 11, 15)
                    kind = {3: "review", 7: "gate", 11: "integration", 15: "scope_violation"}.get(n)
                    status = "waiting_human" if gate else ("done", "skipped", "running", "failed")[n % 4]
                    conn.add(WorkflowNode(run_id=flow, node_key=f"k{n}", kind="check",
                                          task="t" * 2048, output_json={"unused": "o" * 2048},
                                          conflict_json={"kind": kind} if gate else None,
                                          verdict_json={"issues": [{"hint": f"p{pid}"}]} if gate else None,
                                          rework_to="k0" if n == 3 and i == 0 else None, status=status))
        conn.commit()

    await db.run_write_locked(seed)
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
    app = FastAPI()
    app.include_router(workflows.session_router, prefix="/api")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def check(sid, limit):
            sql.clear()
            start = perf_counter_ns()
            if limit is None:
                response = await client.get(f"/api/sessions/{sid}/workflows")
                elapsed = (perf_counter_ns() - start) / 1e6
                assert response.status_code == 200
                payload, body = response.content, response.json()
            else:
                body = await store.list_paused_workflows(sid, limit)
                elapsed = (perf_counter_ns() - start) / 1e6
                payload = json.dumps(body, ensure_ascii=False).encode()
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            ids = list(range(16, 0, -1)) if sid == 1 else ([17] if sid == 2 else [])
            if limit is not None:
                ids = [pid for pid in ids if pid % 4][:limit]
            assert [item["id" if limit is None else "program_id"] for item in body] == ids
            for pid, item in zip(ids, body):
                expected = (0, 0) if pid == 1 else ((1, 1) if pid == 17 else (48, 96))
                assert item["progress"] == dict(zip(("done", "total"), expected))
                assert item["pause_reason"] == f"reason {pid}" and item["title"] == f"p{pid}"
                if limit is None:
                    assert item["graph"] == ({"flows": []} if pid % 4 else planned)
                else:
                    assert "goal" not in item and "graph" not in item
            if VERSION == "B":
                assert len(sql) == (2 if ids else 1)
                assert not any(field in q for q in sql for field in (
                    "fingerprint_json", "workflow_nodes.task", "workflow_nodes.output_json",
                ))
                if limit is not None:
                    assert "graph_json" not in sql[0] and "workflow_runs.goal" not in sql[0]
                if ids:
                    assert "GROUP BY" in sql[-1] and "sum(" in sql[-1].lower()
            outcomes.append(hashlib.sha256(payload).hexdigest())
            return elapsed, len(sql), len(payload)

        async def gates(sid, limit):
            sql.clear()
            start = perf_counter_ns()
            body = await store.list_pending_gates(sid, limit)
            elapsed = (perf_counter_ns() - start) / 1e6
            payload = json.dumps(body, ensure_ascii=False).encode()
            ids = [16, 12, 8, 4][:limit] if sid == 1 else []
            expected = [(pid, f"key{i}", f"k{n}") for pid in ids for i in range(3) for n in (7, 3, 11, 15)]
            assert [(a["program_id"], a["flow_key"], a["node_key"]) for a in body] == expected
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            if VERSION == "B":
                assert len(sql) == (2 if ids else 1)
                assert not any(field in q for q in sql for field in (
                    "fingerprint_json", "workflow_nodes.task", "output_json", "inputs_json",
                ))
            for gate in body:
                assert gate["flow_title"] in ("f0", "f1", "f2")
                if gate["kind"] == "review":
                    assert gate["issues"] == [{"hint": f"p{gate['program_id']}"}]
                    assert ("rework" in gate["options"]) == (gate["flow_key"] == "key0")
                else:
                    assert gate["issues"] == []
            outcomes.append(hashlib.sha256(payload).hexdigest())
            return elapsed, len(sql), len(payload)

        for sid in (1, 2, 3, 999):
            for limit in (None, 0, 1, 5, 20):
                await check(sid, limit)
            for limit in (0, 1, 3, 5):
                await gates(sid, limit)
        for label, sid, limit in [("one", 2, None), ("many", 1, None), ("paused1", 2, 5),
                                  ("paused5", 1, 5), ("empty", 3, 5), ("gates3", 1, 3)]:
            probe = gates if label == "gates3" else check
            rows = [await probe(sid, limit) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(r[0] for r in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(ROUNDS * .95) - 1], 3),
                             "sql": rows[0][1], "bytes": rows[0][2]}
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
