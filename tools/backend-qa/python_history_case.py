"""仅在临时库内只读比较摘要与建议只读卡片；不启动执行节点、调度、Git 或外部服务。"""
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

    from app.core.enums import MsgType, SenderType
    from app.gateway.routers import sessions, suggestions
    from app.persistence import database as db
    from app.persistence.models.message import Message, Session
    from app.persistence.models.suggestion import TaskSuggestion
    from app.persistence.models.turn import Turn

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.engine is not db.io_engine
    await db.init_db()

    def seed(conn):
        def compaction(mid):
            return {"index": mid, "compaction_id": f"cs-{mid}", "summary_message_id": mid,
                    "shadowed_ids": [mid + 5000, mid + 6000], "shadowed_tokens": 20000,
                    "saved_tokens": 10000, "merged": mid % 4 == 0, "restored": mid % 7 == 0,
                    "trigger": "pressure", "created_at": "2026-01-01 12:00:00"}

        for sid in range(1, 9):
            ids = range(1, 193) if sid == 1 else [193] if sid == 2 else []
            conn.add(Session(id=sid, title=f"fixture {sid}",
                             shared_context={"compactions": [compaction(mid) for mid in ids]},
                             fork_snapshot={"body": "f" * 524288} if sid in (1, 4) else None))
        conn.flush()
        conn.add_all([Turn(id=sid, session_id=sid, status="completed") for sid in (1, 2)])
        conn.flush()
        for mid in range(1, 194):
            sid = 1 if mid <= 192 else 2
            content = {"text": f"<compacted-summary>  测试 #{mid}  </compacted-summary>" + "x" * 4096}
            conn.add(Message(id=mid, session_id=sid, turn_id=sid, sender_type=SenderType.SYSTEM.value,
                             msg_type=MsgType.SUMMARY.value, content=content, deleted=mid % 8 == 0))
        conn.flush()
        for i in range(2048):
            conn.add(TaskSuggestion(session_id=4, status="dismissed", payload_json={"body": "d" * 2048}))
        conn.flush()
        for sid, status, decided in [
            (1, "pending", None), (4, "pending", None), (4, "accepted", None),
            (5, "pending", None), (5, "accepting", "2999-01-01"),
            (6, "accepting", "2020-01-01"), (7, "accepting", None),
            (8, "accepting", "bad"),
        ]:
            conn.add(TaskSuggestion(session_id=sid, turn_id=sid, status=status,
                                    decided_at=decided, payload_json={"title": f"测试 #{sid}"}))
        conn.commit()

    await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api")
    app.include_router(suggestions.router, prefix="/api")
    sql, acquired, outcomes, timing = [], [], [], {}
    for pool, engine in [("pooled", db.engine), ("io", db.io_engine)]:
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
        event.listen(engine.sync_engine, "checkout", lambda *_, label=pool: acquired.append(label))
    routes = {f"c{sid}": f"/api/sessions/{sid}/compactions" for sid in (1, 2, 3, 999)}
    routes.update({f"s{sid}": f"/api/sessions/{sid}/suggestions/latest" for sid in (1, 3, 4, 5, 6, 7, 8, 999)})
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
                expected = {"c1": 3, "c2": 2}.get(label, 1)
                assert len(sql) == expected, (label, len(sql))
                assert not any(field in q for q in sql for field in (
                    "fork_snapshot", "fork_info", "learned_facts", "task_suggestions.created_at",
                ))
                if label.startswith("s"):
                    assert "shared_context" not in sql[0]
            assert db.engine.pool.checkedout() == 0
            body = result.json()
            sid = int(label[1:])
            if label.startswith("c"):
                assert result.status_code == 200
                ids = list(range(1, 193)) if sid == 1 else [193] if sid == 2 else []
                assert [x["summary_message_id"] for x in body] == ids
                for item, mid in zip(body, ids):
                    assert item["summary_preview"] == f"测试 #{mid}"
                    # HTTP 既有 CompactionIndexOut 不展示两项服务内部状态。
                    assert "merged" not in item and "restored" not in item
            elif sid == 999:
                assert result.status_code == 404 and body == {"detail": "会话不存在"}
            else:
                assert result.status_code == 200
                card = body["suggestion"]
                if sid in (3, 5, 7):
                    assert card is None
                else:
                    assert card["session_id"] == sid and card["title"] == f"测试 #{sid}"
            outcomes.append(hashlib.sha256(result.content).hexdigest())
            return ms, len(sql), len(acquired), len(result.content)

        for label in routes:
            await check(label)
        for label in ("c1", "c2", "c3", "s1", "s3", "s4", "s5"):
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
