"""仅在临时库内只读比较回滚预览和审核；不启动执行节点、调度、Git 或外部服务。"""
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
assert LANE.parent.name.startswith("chatcoder-synthetic-rollback-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turns
    from app.persistence import database as db
    from app.persistence.models.message import Message, Session
    from app.persistence.models.project import Project
    from app.persistence.models.review import FileReview
    from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
    from app.persistence.models.turn import Turn

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    tree = REPO / "tree"
    tree.mkdir()
    marker = tree / "unchanged.txt"
    marker.write_bytes(b"fixture")

    def seed(conn):
        conn.add(Project(id=1, path=str(REPO), name="test", rules_docs=[{"body": "x" * 65536}]))
        conn.flush()
        conn.add_all([
            Session(id=1, title="changes", project_id=1),
            Session(id=2, title="detached"),
            Session(id=3, title="worktree", project_id=1, worktree_path=str(tree)),
            Session(id=4, title="project", project_id=1),
        ])
        conn.flush()
        for tid in range(1, 34):
            content = {"text": "user"}
            if 1 < tid <= 32:
                content[("workflow_wakeup", "goal_continuation", "subagent_wakeup")[tid % 3]] = True
            conn.add(Message(id=tid, session_id=1, turn_id=tid, sender_type="user",
                             msg_type="text", content=content))
            conn.add(Turn(id=tid, session_id=1, user_message_id=tid, status="completed"))
            conn.add(TurnSnapshot(session_id=1, turn_id=tid, file_list=[], new_files=[]))
            path = f"docs/file-{tid % 4}.md" if tid <= 32 else "ignore.md"
            conn.add(RollbackWrite(session_id=1, turn_id=tid, path=path, tool="fs_write", op="modify",
                                   old_content=f"old {tid}\n", new_content=f"new {tid}\n"))
            conn.add(FileReview(turn_id=tid, path=path.replace("/", "\\") if tid % 2 else path,
                                reviewed=tid == 29))
        for tid, sid in [(90, 2), (91, 2), (92, 2), (93, 3), (95, 4)]:
            conn.add(Turn(id=tid, session_id=sid, status="completed"))
            if tid != 92:
                # 无工作区历史快照无需提前反序列化；正常工作区在计划阶段仍会读取。
                paths = [{"path": f"docs/{i}.md"} for i in range(8192)] if tid == 90 else []
                conn.add(TurnSnapshot(session_id=sid, turn_id=tid, file_list=paths,
                                      new_files=[], rolled_back=tid == 91))
        conn.commit()

    await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def check(tid, changes=0, code=200):
            sql.clear()
            route = "changes" if changes else "rollback_preview"
            params = {}
            if changes > 1:
                ids = [*range(2, changes + 1), 33, 2, 99999, 1]
                params["turn_ids"] = ",".join([str(i) for i in ids] + ["invalid"])
            t0 = perf_counter_ns()
            res = await client.get(f"/api/turns/{tid}/{route}", params=params)
            ms = (perf_counter_ns() - t0) / 1e6
            assert res.status_code == code and sql, (tid, changes, res.status_code)
            assert all(line.lstrip().upper().startswith("SELECT") for line in sql)
            body = res.json()
            if code == 200 and changes:
                assert len(body) == min(4, changes)
                assert [r["path"] for r in body if r["reviewed"]] == (["docs/file-1.md"] if changes >= 29 else [])
                assert all(r["action"] == "modified" and "ignore" not in r["path"] for r in body)
                if VERSION == "B":
                    assert not any("turn_snapshots.file_list" in line or "projects.rules_docs" in line for line in sql)
                    flags = [line for line in sql if "file_reviews." in line]
                    assert len(flags) == 1 and "file_reviews.updated_at" not in flags[0]
            elif code == 200:
                assert body["ok"] and not body["files"] and not body["conflicts"]
            if VERSION == "B" and not changes:
                snap = [line for line in sql if "turn_snapshots." in line][0]
                assert "turn_snapshots.file_list" not in snap and "projects.rules_docs" not in snap
                assert "worktree_path" in snap and "projects.path" in snap
            assert str(REPO).encode() not in res.content
            outcomes.append(hashlib.sha256(res.content).hexdigest())
            return ms, len(sql), len(res.content)

        for tid in (90, 93, 95):
            await check(tid)
        await check(91, code=400)
        await check(92, code=404)
        for count in (1, 2, 4, 8, 28, 29, 32):
            await check(1, count)
        for label, tid, count in [("detached", 90, 0), ("project", 95, 0), ("worktree", 93, 0),
                                  ("one", 1, 1), ("merged32", 1, 32)]:
            rows = [await check(tid, count) for _ in range(ROUNDS)]
            assert len({row[1:] for row in rows}) == 1
            samples = sorted(row[0] for row in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(.95 * ROUNDS) - 1], 3),
                             "sql": rows[0][1], "bytes": rows[0][2]}
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert list(REPO.iterdir()) == [tree] and list(tree.iterdir()) == [marker]
    assert marker.read_bytes() == b"fixture"
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
