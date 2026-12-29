"""仅在临时库内只读比较会话子代理卡片；不启动执行节点、调度、Git 或外部服务。"""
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


COMPARE_REUSE = sys.argv[4:] == ["reuse"]
USE_WORKFLOW = COMPARE_REUSE or sys.argv[4:] == ["workflow"]


def seed_briefs(conn):
    from app.persistence.models.workflow import WorkflowAttempt, WorkflowNode, WorkflowRun

    # 每个卡片都对应真实工作流节点；保留同一流程中的多节点和独立流程两种形状。
    conn.add_all([
        WorkflowRun(id=i, session_id=1 if i == 1 else 3, title=f"program {i}",
                    goal="x" * 8192, graph_json={"nodes": ["p" * 2048] * 16})
        for i in (1, 2)
    ])
    conn.flush()
    conn.add_all([
        WorkflowRun(id=10 + i, parent_run_id=1 if i else 2, session_id=1 if i else 3,
                    kind="flow", title=f"flow {i}" if i % 2 else "", package_key=f"key{i}",
                    graph_json={"unused": ["f" * 4096] * 8}, fingerprint_json={"data": "z" * 8192})
        for i in range(17)
    ])
    conn.flush()
    ids = [2, *range(100, 356)]
    for nid in ids:
        kind = ("review", "explore", "execute", "check")[nid % 4]
        conn.add(WorkflowNode(id=nid, node_key=f"n{nid}", run_id=10 if nid == 2 else 11 + nid % 16,
                              kind=kind, title=f"node {nid}" if nid % 2 else "", task="a" * 4096,
                              inputs_json=["b" * 2048] * 2, status="done", attempt_no=3,
                              output_json={"text": "fallback", "summary": str(nid) if nid % 3 else "",
                                           "plan": ["plan"], "verification": ["check"]},
                              verdict_json={"decision": "accept", "issues": [
                                  "ignored", {"file": f"f{nid}", "problem": "ok", "line": 1}
                              ]}))
    conn.flush()
    for nid in ids:
        # 最大 ID 的 attempt_no 刻意较小，禁止改用 max(attempt_no) 判定最近一次。
        for k, mode in enumerate(("fresh", "checkpoint", "repair", "manual", "rework")):
            if nid % 7:
                conn.add(WorkflowAttempt(id=10 * nid + k, node_id=nid, attempt_no=5 - k, mode=mode,
                                         tool_trace_json=[{"ignored": "t" * 4096}]))
    conn.flush()


def check_brief(item, nid):
    i = 0 if nid == 2 else 1 + nid % 16
    assert item["node_id"] == nid
    assert item["mode"] == ("返工" if nid % 7 else "")
    assert item["node_title"] == (f"node {nid}" if nid % 2 else f"n{nid}")
    assert item["flow_title"] == (f"flow {i}" if i % 2 else f"key{i}")
    assert item["program_title"] == ("program 2" if nid == 2 else "program 1")
    assert item["summary"] == (str(nid) if nid % 3 else "fallback")
    if item["kind"] == "review":
        assert item["detail"]["issues"][0]["file"] == f"f{nid}"
    elif item["kind"] == "explore":
        assert item["detail"] == {"plan": ["plan"]}
    elif item["kind"] == "execute":
        assert item["detail"] == {"verification": ["check"]}
    else:
        assert item["detail"] == {}


async def run():
    from types import SimpleNamespace
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turn_history
    from app.orchestration import subagent
    from app.orchestration.workflow import store
    from app.persistence import database as db
    from app.persistence.models.agent import Agent
    from app.persistence.models.message import Message, Session
    from app.persistence.models.task import Task
    from app.persistence.models.turn import Turn

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    stamp = "2026-04-10 10:00:00"
    inherited = [{"agent_id": 10000 + i, "turn_id": 1 + i % 4, "name": f"copy {i}"} for i in range(8)]

    def seed(conn):
        conn.add_all([
            Session(id=1, title="dense", fork_snapshot={"agents": inherited, "messages": ["x" * 768] * 1024}),
            Session(id=2, title="empty"),
            Session(id=3, title="tiny"),
            Session(id=4, title="only-fork", fork_snapshot={"agents": inherited}),
        ])
        conn.flush()
        if USE_WORKFLOW:
            seed_briefs(conn)
        conn.add_all([Turn(id=i, session_id=1, status="completed") for i in range(1, 5)])
        conn.add(Agent(id=1, session_id=1, kind="main", name="not in cards", created_at=stamp))
        conn.add(Agent(id=2, session_id=3, kind="sub", name="tiny", created_at=stamp,
                       workflow_node_id=2 if USE_WORKFLOW else None))
        for i in range(256):
            aid, tid = 100 + i, 1 + i % 4
            spec = {"subagent_profile_name": f"mock {i}"}
            if i % 5 == 0:
                spec.update(subagent_role="planning", subagent_mode="readonly")
            conn.add(Agent(id=aid, session_id=1, turn_id=tid, kind="sub", name=f"a{i}",
                           workflow_node_id=aid if USE_WORKFLOW or i % 13 == 0 else None,
                           subagent_mode="edit" if i % 23 == 0 else None,
                           subagent_role="custom" if i % 23 == 0 else None,
                           status="paused" if i % 11 == 0 else "running",
                           checkpoint_json={"spec": spec, "large": "x" * 4096},
                           learned_facts=["y" * 512] * 8, created_at=stamp))
            if i % 5:
                conn.add(Task(id=aid, agent_id=aid, session_id=1, turn_id=tid, title=f"t{i}",
                              status="failed" if i % 11 == 0 else "done", description="d" * 8192,
                              token_usage=i, created_at=stamp, updated_at=stamp))
            for j in range(i % 4):
                conn.add(Message(id=aid * 10 + j, session_id=1, turn_id=tid, thread_id=aid,
                                 msg_type="text", sender_type="agent", content={"text": "y"}, deleted=j == 1))
        conn.commit()

    await db.run_write_locked(seed)
    # 避免注册或启动任务；只提供固定别名、工作流头和一个活跃记录。
    fake = SimpleNamespace(status="running", files_touched=["a", "b"], run_spec={"subagent_role": "live"})
    subagent.peek_subagent_manager = lambda sid: {101: fake} if sid == 1 else None

    async def briefs(ids, *, session=None):
        return {i: {"id": i, "kind": "review", "summary": "synthetic"} for i in ids}

    if not USE_WORKFLOW:
        store.node_briefs = briefs
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
    from collections import Counter

    events, snapshots = Counter(), {}
    if COMPARE_REUSE:
        assert db.engine is not db.io_engine
        for kind, bind in (("pooled", db.engine), ("io", db.io_engine)):
            for event_name in ("checkout", "checkin"):
                def mark(*_, k=kind, op=event_name):
                    events[k, op] += 1

                event.listen(bind.sync_engine, event_name, mark)
    app = FastAPI()
    app.get("/api/turns/sessions/{session_id}/subagents")(turn_history.list_session_subagents)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def check(sid, tid):
            sql.clear()
            events.clear()
            start = perf_counter_ns()
            response = await client.get(f"/api/turns/sessions/{sid}/subagents",
                                        params={"turn_id": tid} if tid is not None else {})
            ms = (perf_counter_ns() - start) / 1e6
            assert response.status_code == 200
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            data = response.json()
            if VERSION == "B":
                active = (sid == 1 and tid in (None, 1, 2, 3, 4)) or (sid == 3 and tid is None)
                expected = (3 if USE_WORKFLOW else 2) if active else 1
                assert len(sql) == expected, (sid, tid, len(sql))
                if USE_WORKFLOW and active:
                    statement = next(q for q in sql if "FROM workflow_nodes" in q)
                    assert "ORDER BY workflow_attempts.id DESC" in statement
                    assert not any(field in statement for field in (
                        "tool_trace_json", "graph_json", "fingerprint_json", "workflow_nodes.task",
                        "inputs_json", "workspace", "conflict_json",
                    ))
                assert not any(field in q for q in sql for field in (
                    "tasks.description", "tasks.depends_on", "agents.learned_facts", "messages.content",
                ))
            if sid == 1:
                want = [i for i in range(256) if tid is None or 1 + i % 4 == tid]
                assert [card["agent_id"] for card in data[:len(want)]] == [100 + i for i in want]
                assert data[len(want):] == [a for a in inherited if tid is None or a["turn_id"] == tid]
                for i, card in zip(want, data):
                    assert card["message_count"] == i % 4 and card["turn_status"] == "completed"
                    assert card["spawn_message_id"] == ((100 + i) * 10 if i % 4 else None)
                    if USE_WORKFLOW:
                        check_brief(card["workflow"], 100 + i)
                    else:
                        assert bool(card["workflow"]) == (i % 13 == 0)
                    if i == 1:
                        assert card["files_count"] == 2 and card["subagent_role"] == "live"
                        assert card["status"] == "running"
                    else:
                        assert card["subagent_profile_name"] == f"mock {i}"
            elif sid == 3 and tid is None:
                assert len(data) == 1 and data[0]["name"] == "tiny" and not data[0]["task_id"]
                if USE_WORKFLOW:
                    check_brief(data[0]["workflow"], 2)
            elif sid == 4:
                assert data == [a for a in inherited if tid is None or a["turn_id"] == tid]
            else:
                assert data == []
            digest = hashlib.sha256(response.content).hexdigest()
            if COMPARE_REUSE:
                assert snapshots.setdefault((sid, tid), digest) == digest
                assert events["pooled", "checkout"] == events["pooled", "checkin"] == 1
                expected_io = int(VERSION == "A" and len(sql) == 3)
                assert events["io", "checkout"] == events["io", "checkin"] == expected_io
                assert db.engine.pool.checkedout() == 0
            outcomes.append(digest)
            return ms, len(sql), len(response.content)

        for sid in (1, 2, 3, 4, 999):
            for tid in (None, 1, 2, 3, 4, 999):
                await check(sid, tid)
        for label, sid, tid in [("empty", 2, None), ("tiny", 3, None), ("dense", 1, None),
                                ("turn", 1, 2), ("fork", 4, None)]:
            rows = [await check(sid, tid) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(row[0] for row in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(ROUNDS * .95) - 1], 3),
                             "sql": rows[0][1], "bytes": rows[0][2]}
        if COMPARE_REUSE:
            events.clear()

            async def probe(sid, tid):
                response = await client.get(f"/api/turns/sessions/{sid}/subagents",
                                            params={"turn_id": tid} if tid is not None else {})
                assert response.status_code == 200
                digest = hashlib.sha256(response.content).hexdigest()
                assert digest == snapshots[sid, tid]
                return digest

            batch = [(1, None), (3, None), (1, 3), (2, None), (4, None), (999, None)] * 4
            outcomes.extend(await asyncio.gather(*(probe(sid, tid) for sid, tid in batch)))
            assert events["pooled", "checkout"] == events["pooled", "checkin"] == len(batch)
            expected_io = 12 if VERSION == "A" else 0
            assert events["io", "checkout"] == events["io", "checkin"] == expected_io
            assert db.engine.pool.checkedout() == 0
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list(REPO.iterdir())
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing,
            "burst": {"/".join(k): v for k, v in events.items()}}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
