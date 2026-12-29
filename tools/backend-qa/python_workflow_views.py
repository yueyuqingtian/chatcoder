"""隔离合成程序、子流程、节点及漂移指纹。只跑快照 GET 和指纹读取，不执行任何流程。"""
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


PREFIX = "/api/workflows/"
IDS = {"empty": 1, "paused": 2, "wrong_kind": 10, "absent": 999,
       "pointer": 3, "null": 1, "empty_map": 4, "missing": 999, "child": 10}
PROGRAM = ("empty", "paused", "wrong_kind", "absent")
HOT = ("paused", "empty", "pointer", "null")
SQLS = {"empty": 2, "paused": 3}


def seed(s):
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowNode, WorkflowRun

    s.add(Session(id=1, title="fixture"))
    s.flush()
    flows = [{"key": f"p-{i}", "nodes": [{"key": f"s-{k}"} for k in range(12, 0, -1)]}
             for i in range(16)]
    s.add_all([
        WorkflowRun(id=1, session_id=1, status="running", graph_json={"flows": []}),
        WorkflowRun(id=2, session_id=1, status="paused", graph_json={"flows": flows},
                    token_budget=741852963, title="暂停中",
                    fingerprint_json={f"item-{i}": "x"*128 for i in range(16384)}),
        WorkflowRun(id=3, session_id=1, graph_json={"notes": "x"*2097152},
                    fingerprint_json={"fixture.txt": "sha"}),
        WorkflowRun(id=4, session_id=1, fingerprint_json={}),
    ])
    s.flush()
    for i in range(16):
        s.add(WorkflowRun(id=10 + i, session_id=1, parent_run_id=2, package_key=f"p-{i}",
                          kind="flow", graph_json={"seq": i},
                          fingerprint_json={"v": "q" * 131072}))
    s.flush()
    for i in range(16):
        for k in range(1, 17):
            s.add(WorkflowNode(run_id=10 + i, node_key=f"s-{k}", kind="check", title=f"步骤 {k}",
                               status="done", output_json={"fixture": i * 100 + k}))
    s.commit()


def verify(key, data):
    if key == "paused":
        assert data["run"]["id"] == 2 and data["run"]["token_budget"] != 741852963
        assert len(data["run"]["graph"]["flows"]) == 16
        assert [f["run"]["id"] for f in data["flows"]] == list(range(10, 26))
        for i, flow in enumerate(data["flows"]):
            assert flow["run"]["graph"] == {"seq": i} and flow["run"]["token_budget"] == 0
            order = [*range(12, 0, -1), 13, 14, 15, 16]
            assert [n["key"] for n in flow["nodes"]] == [f"s-{k}" for k in order]
            assert [n["output"]["fixture"] for n in flow["nodes"]] == [i * 100 + k for k in order]
    elif key == "empty":
        assert data["run"]["id"] == 1 and data["flows"] == []
    elif key == "pointer":
        assert data == {"fixture.txt": "sha"}
    elif key == "child":
        assert data == {"v": "q" * 131072}
    elif key not in PROGRAM:
        assert data is None


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import workflows
    from app.orchestration.workflow.store_view import load_fingerprint
    from app.persistence import database as db

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(workflows.router, prefix="/api")
    reads, marks, events = [], [], Counter()
    timing, examples, labels, outcomes = {}, {}, {}, []
    for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
                marks.append(perf_counter_ns())
            event.listen(bind.sync_engine, op, mark)
        event.listen(bind.sync_engine, "before_cursor_execute", lambda *a: reads.append(a[2:4]))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def call(key):
            t0 = perf_counter_ns()
            if key in PROGRAM:
                res = await ac.get(PREFIX + str(IDS[key]))
                ms = (perf_counter_ns() - t0) / 1e6
                assert res.status_code == (404 if key in ("wrong_kind", "absent") else 200)
                assert b"fingerprint_json" not in res.content
                body, data = res.content, res.json()
            else:
                data = await load_fingerprint(IDS[key])
                ms = (perf_counter_ns() - t0) / 1e6
                body = json.dumps(data).encode()
            verify(key, data)
            assert labels.setdefault(key, body) == body
            return ms

        async def trial(key):
            reads.clear()
            marks.clear()
            events.clear()
            ms = await call(key)
            assert events == {"io/checkout": 1, "io/checkin": 1} and len(marks) == 2, events
            assert len(reads) == SQLS.get(key, 1) and db.engine.pool.checkedout() == 0
            for stmt, params in reads:
                assert stmt.startswith("SELECT")
                if "FROM workflow_runs" in stmt:
                    assert ("fingerprint_json" in stmt) == (VERSION == "A" or key not in PROGRAM)
                    assert ("graph_json" in stmt) == (VERSION == "A" or key in PROGRAM)
            if key in ("paused", "pointer"):
                examples[key] = list(reads)
            outcomes.append((key, sha256(labels[key]).hexdigest()))
            return ms, (marks[1] - marks[0])/1e6

        for key in IDS:
            await trial(key)
        timings = {k: [] for k in HOT}
        for i in range(ROUNDS):
            cut = (i + POSITION) % len(HOT)
            for key in HOT[cut:] + HOT[:cut]:
                timings[key].append(await trial(key))
        for key, samples in timings.items():
            elapsed, held = zip(*samples)
            rank = math.ceil(.95*len(samples)) - 1
            timing[key] = {"p50": round(median(elapsed), 3), "p95": round(sorted(elapsed)[rank], 3),
                           "hold95": round(sorted(held)[rank], 3), "bytes": len(labels[key]),
                           "sql": SQLS.get(key, 1)}
        events.clear()
        keys = list(IDS) + ["paused", "empty", "null"]
        await asyncio.gather(*(call(key) for key in keys))
        assert events == {"io/checkout": len(keys), "io/checkin": len(keys)}
        assert db.engine.pool.checkedout() == 0
        receipts = {k: sha256(b).hexdigest() for k,b in labels.items()}
        outcomes.extend((key, receipts[key]) for key in keys)
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list(REPO.iterdir())
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("pragma integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("pragma foreign_key_check").fetchall()
        size = conn.execute("select sum(length(fingerprint_json)) from workflow_runs where id = 2 "
                            "or parent_run_id = 2").fetchone()[0]
        plans = {k: [[row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + stmt, params)]
                     for stmt, params in rows] for k, rows in examples.items()}
    if VERSION == "B":
        assert not any("TEMP B-TREE" in step for plan in plans["paused"] for step in plan), plans
    return {"version": VERSION, "contract": sha256(json.dumps(sorted(outcomes)).encode()).hexdigest(),
            "receipts": receipts, "rounds": ROUNDS, "cases": len(outcomes), "timing": timing,
            "plans": plans, "unused_json_bytes": size, "burst": dict(events)}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
