"""仅在临时库内只读比较会话产物路径和首条删除历史；不启动执行节点、调度、Git 或外部服务。"""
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
    from sqlalchemy import event, insert

    from app.gateway.routers import turn_activity
    from app.persistence import database as db
    from app.persistence.models.message import Session
    from app.persistence.models.project import Project
    from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
    from app.persistence.models.turn import Turn

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    tree = REPO / "tree"
    tree.mkdir()
    marker = tree / "exists.md"
    marker.write_bytes(b"fixture")
    (REPO / "parent-only.md").write_bytes(b"parent")
    checkpoint = tree / "before.md"
    checkpoint.write_bytes(b"before")
    os.utime(checkpoint, (1700000000, 1700000000))
    large = [f"docs/f-{i}.txt" for i in range(64)]
    deleted = []

    def seed(conn):
        conn.add(Project(id=1, path=str(REPO), name="test", rules_docs=[{"body": "x" * 32768}]))
        conn.flush()
        conn.add_all([
            Session(id=1, title="large", project_id=1, fork_snapshot={"messages": ["a" * 2048] * 128}),
            Session(id=2, title="legacy", project_id=1, worktree_path=str(tree)),
            Session(id=3, title="first-delete", project_id=1),
            Session(id=4, title="no-workspace"),
            Session(id=5, title="tiny", project_id=1),
            Session(id=6, title="empty", project_id=1),
        ])
        conn.flush()
        conn.execute(insert(RollbackWrite), [
            dict(session_id=1, turn_id=100 + i % 32, tool="fs_write", op="modify",
                 path=large[i % 64].replace("/", "\\") if (i // 64) % 2 else "./" + large[i % 64],
                 old_content="x" * 4096, new_content="y" * 4096, diff_before="old", diff_after="new")
            for i in range(4096)
        ])

        def add(sid, tid, path, **fields):
            conn.add(RollbackWrite(session_id=sid, turn_id=tid, path=path, tool="fs_write", **fields))

        add(2, 20, "old-empty.md", old_content="")
        add(2, 20, "new-empty.md", new_content="")
        add(2, 20, "diff.md", diff_after="fragment")
        add(2, 20, "diff-empty.md", diff_after="")
        add(2, 20, "binary.dat", binary=True)
        add(2, 20, "exists.md")
        add(2, 20, "parent-only.md")
        add(2, 20, "./docs\\mixed.md", op="create")
        add(2, 20, "docs//mixed.md", op="delete")
        add(2, 20, "present.md", op="modify")
        add(5, 50, "one.md", op="create")
        for i in range(32):
            tid, path = 200 + i, f"f-{i}.md"
            start = ("2020-01-01 00:00:00", "2030-01-01 00:00:00", "bad", "2020-01-01T00:00:00+08:00")[i % 4]
            if i not in (0, 4):
                conn.add(Turn(id=tid, session_id=3, status="completed", started_at=start))
            if i != 4:
                conn.add(TurnSnapshot(session_id=3, turn_id=tid, file_list=[
                    {"path": path, "ckpt": str(checkpoint)}
                ]))
            add(3, tid, path, op="delete")
            add(3, tid, path, op="create")
            if i in (0, 4) or i % 4 in (1, 2):
                deleted.append(path)
        conn.commit()

    await db.run_write_locked(seed)
    app = FastAPI()
    app.get("/api/turns/sessions/{session_id}/products")(turn_activity.list_session_products)
    sql, outcomes, timing = [], [], {}
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        async def check(sid):
            sql.clear()
            start = perf_counter_ns()
            response = await client.get(f"/api/turns/sessions/{sid}/products")
            elapsed = (perf_counter_ns() - start) / 1e6
            assert response.status_code == 200
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            files = {
                1: large,
                2: ["new-empty.md", "diff.md", "binary.dat", "exists.md", "present.md"],
                3: deleted,
                5: ["one.md"],
            }.get(sid, [])
            assert response.json() == {"files": files}, sid
            if VERSION == "B":
                assert len(sql) == (1 if sid in (4, 999) else 3 if sid == 3 else 2), (sid, len(sql))
                assert not any(key in q for q in sql for key in (
                    "fork_snapshot", "rules_docs", "diff_before", "call_key", "new_files",
                    "rollback_writes.old_content,", "rollback_writes.new_content,",
                ))
                if sid not in (4, 999):
                    assert "old_content IS NOT NULL" in sql[1] and "new_content IS NOT NULL" in sql[1]
            outcomes.append(hashlib.sha256(response.content).hexdigest())
            return elapsed, len(sql), len(response.content)

        for sid in (1, 2, 3, 4, 5, 6, 999):
            await check(sid)
        for label, sid in [("tiny", 5), ("dense", 1), ("legacy", 2), ("deletions", 3), ("empty", 6)]:
            rows = [await check(sid) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(r[0] for r in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(ROUNDS * .95) - 1], 3),
                             "sql": rows[0][1], "bytes": rows[0][2]}
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert marker.read_bytes() == b"fixture" and (REPO / "parent-only.md").read_bytes() == b"parent"
    assert checkpoint.read_bytes() == b"before" and int(checkpoint.stat().st_mtime) == 1700000000
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
