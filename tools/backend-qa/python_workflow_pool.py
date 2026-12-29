"""临时工作流 GET 的连接归还与条件借位，含合成差异文件。"""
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


PATHS = {
    "empty": "/api/workflows/1", "paused": "/api/workflows/2", "child": "/api/workflows/10",
    "unknown": "/api/workflows/999", "events": "/api/workflows/2/events?after_seq=201",
    "caught_up": "/api/workflows/2/events?after_seq=512", "gone": "/api/workflows/10/events",
    "list": "/api/sessions/1/workflows", "none": "/api/sessions/999/workflows",
    "drift": "/api/workflows/2/drift", "diff": "/api/workflows/2/drift/diff?path=notes.txt",
    "no_changes": "/api/workflows/1/drift", "no_record": "/api/workflows/1/drift/diff?path=notes.txt",
    "not_program": "/api/workflows/10/drift", "invalid": "/api/workflows/999/drift/diff?path=notes.txt",
}
N_SQL = {"empty": 2, "paused": 3, "list": 2, "drift": 2, "diff": 2}
HOT = ("empty", "paused", "events", "list", "drift", "diff")
SANDBOX = WORK / "workflow_root"
BASE_NS = (1794873600000000000,) * 2  # 指纹还包含 mtime_ns；还原验证必须同时还原文件时间。


def seed(s):
    from app.orchestration.workflow import drift
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowNode, WorkflowRun, WorkflowEvent

    SANDBOX.mkdir()
    path = SANDBOX / "notes.txt"
    path.write_bytes(b"before\n")
    os.utime(path, ns=BASE_NS)
    hashes = drift.snapshot_fingerprint(str(SANDBOX), ["notes.txt"])
    assert set(hashes) == {"notes.txt"}
    record = drift.fingerprint_record(hashes, {"notes.txt": "before\n"}, None)
    path.write_bytes(b"after\n")
    s.add(Session(id=1, title="fixture"))
    s.flush()
    s.add_all([
        WorkflowRun(id=1, session_id=1, status="running", graph_json={"flows": []}),
        WorkflowRun(id=2, session_id=1, status="paused", title="暂停中", workspace=SANDBOX.name,
                    fingerprint_json=record, graph_json={"flows": [{"key": "plan", "nodes": []}]}),
    ])
    s.flush()
    s.add(WorkflowRun(id=10, session_id=1, parent_run_id=2, package_key="plan", kind="flow"))
    s.flush()
    for n in range(12):
        s.add(WorkflowNode(run_id=10, node_key=f"k-{n}", kind="execute", title=f"任务 {n}",
                           status="done", write_scope_json=["notes.txt"]))
    for seq in range(1, 513):
        s.add(WorkflowEvent(run_id=2, seq=seq, type="fixture", payload_json={"i": seq},
                            created_at="2026-11-17 01:02:03"))
    s.commit()


def verify(name, result):
    if name in ("child", "unknown", "gone", "not_program", "invalid"):
        assert result.status_code == 404
        return
    if name == "no_record":
        assert result.status_code == 409
        return
    assert result.status_code == 200
    body = result.json()
    if name == "empty":
        assert body["run"]["id"] == 1 and not body["flows"]
    if name == "paused":
        assert len(body["flows"][0]["nodes"]) == 12 and body["run"]["id"] == 2
    if name == "events":
        assert [ev["seq"] for ev in body] == list(range(202, 402))
    if name in ("caught_up", "none"):
        assert body == []
    if name == "list":
        assert [r["id"] for r in body] == [2, 1]
        assert body[0]["progress"] == {"done": 12, "total": 12}
    if name == "drift":
        assert body == {"files": ["notes.txt"], "head": None}
    if name == "no_changes":
        assert body == {"files": [], "head": None}
    if name == "diff":
        assert body["status"] == "modified" and "+after" in body["diff"] and "-before" in body["diff"]


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import workflows, turns, usage
    from app.orchestration.workflow import drift
    from app.persistence import database as db

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(workflows.router, prefix="/api")
    app.include_router(workflows.session_router, prefix="/api")
    spec = sha256(json.dumps(app.openapi(), sort_keys=True).encode()).hexdigest()
    for router in (turns, usage):
        app.include_router(router.router, prefix="/api")
    sql, marks, checkpoints, events = [], [], [], Counter()
    outcomes, receipts, timing = [], {}, {}
    for kind, engine in (("pooled", db.engine), ("io", db.io_engine)):
        for op in ("checkout", "checkin"):
            def mark(*_, k=kind, o=op):
                events[k + "/" + o] += 1
                marks.append(perf_counter_ns())
            event.listen(engine.sync_engine, op, mark)
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))

    def wrap(fn):
        def observe(*args, **kwargs):
            assert Path(args[0]).resolve() == SANDBOX
            assert len(marks) == 2 and db.engine.pool.checkedout() == 0
            assert db._PANEL_SLOT.acquire(blocking=False)
            db._PANEL_SLOT.release()
            checkpoints.append(fn.__name__)
            return fn(*args, **kwargs)
        return observe

    original = drift.snapshot_fingerprint, drift.file_fingerprint
    drift.snapshot_fingerprint, drift.file_fingerprint = map(wrap, original)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        def receipt(name, res):
            if name in PATHS:
                verify(name, res)
            else:
                assert res.status_code == 200
            digest = sha256(res.content).hexdigest()
            assert receipts.setdefault(name, digest) == digest
            outcomes.append((name, digest))

        async def check(key):
            events.clear()
            marks.clear()
            sql.clear()
            start = perf_counter_ns()
            response = await ac.get(PATHS[key])
            elapsed = (perf_counter_ns() - start) / 1e6
            receipt(key, response)
            kind = "pooled" if VERSION == "B" else "io"
            assert events == {kind+"/checkout": 1, kind+"/checkin": 1}, events
            assert db.engine.pool.checkedout() == 0
            assert len(sql) == N_SQL.get(key, 1) and all(q.startswith("SELECT") for q in sql), (key, len(sql))
            return elapsed, (marks[-1] - marks[0])/1e6, len(response.content)

        for name in PATHS:
            await check(name)
        samples = {k: [] for k in HOT}
        for i in range(ROUNDS):
            cut = (i + POSITION) % len(HOT)
            for key in HOT[cut:] + HOT[:cut]:
                samples[key].append(await check(key))
        for key, values in samples.items():
            total, held, sizes = zip(*values)
            rank = math.ceil(.95 * ROUNDS) - 1
            timing[key] = {"p50": round(median(total), 3), "p95": round(sorted(total)[rank], 3),
                           "hold95": round(sorted(held)[rank], 3), "bytes": sizes[0], "sql": N_SQL.get(key, 1)}
        assert Counter(checkpoints)=={"snapshot_fingerprint": ROUNDS+1, "file_fingerprint": ROUNDS+1}
        drift.snapshot_fingerprint, drift.file_fingerprint = original
        burst = {}
        for first in (True, False):
            events.clear()
            our = list(HOT) * 2
            other = ["/api/usage/records?start=2026-01-01&end=2026-01-01",
                     "/api/turns/sessions/1/revert_lock"] * 2
            keys = (our + other if first else other + our) + ["/api/turns/sessions/1/audit"] * 4
            responses = await asyncio.gather(*(ac.get(PATHS.get(k, k)) for k in keys))
            for key, res in zip(keys, responses):
                receipt(key, res)
            assert events["pooled/checkout"] == events["pooled/checkin"] == 5, events
            assert events["io/checkout"] == events["io/checkin"] == 15, events
            assert db.engine.pool.checkedout() == 0
            burst["first" if first else "last"] = dict(events)
        (SANDBOX / "notes.txt").write_bytes(b"before\n")
        os.utime(SANDBOX / "notes.txt", ns=BASE_NS)
        unchanged = await ac.get(PATHS["diff"])
        assert unchanged.status_code == 409
        outcomes.append(("restored", sha256(unchanged.content).hexdigest()))
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list(REPO.iterdir())
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("pragma integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("pragma foreign_key_check").fetchall()
    return {"version": VERSION, "contract": sha256(json.dumps(sorted(outcomes)).encode()).hexdigest(),
            "receipts": receipts, "spec": spec, "rounds": ROUNDS, "cases": len(outcomes),
            "timing": timing, "released_before_io": len(checkpoints), "burst": burst}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
