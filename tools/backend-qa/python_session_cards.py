"""仅在临时库内只读比较任务、产物和审计卡片；不启动执行节点、调度、Git 或外部服务。"""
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


def native_probe(exe, database, routes, expected):
    """只读同一份合成数据库，不传任何命令参数，也不允许外部 URL。"""
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import closing
    from http.client import HTTPConnection
    import subprocess

    settings = dict(os.environ, CHATCODER_SQLITE=str(database), SERVER_PORT="0",
                    CHATCODER_USER_CONFIG=str(LANE / "fixture.json"))
    with subprocess.Popen([exe], cwd=WORK, env=settings, stdout=subprocess.PIPE,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                          stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        with ThreadPoolExecutor(max_workers=1) as pool:
            try:
                hello = json.loads(pool.submit(proc.stdout.readline).result(timeout=30))
                assert hello["engine"] == "rust" and hello["pid"] == proc.pid
                assert not hello["writable"] and 0 < hello["port"] < 65536
                with closing(HTTPConnection("127.0.0.1", hello["port"], timeout=12)) as client:
                    client.request("GET", "/api/health")
                    response = client.getresponse()
                    health = json.loads(response.read())
                    assert response.status == 200 and Path(health["database"]["path"]).resolve() == database
                    for label, endpoint in routes.items():
                        client.request("GET", endpoint)
                        response = client.getresponse()
                        assert response.status == 200 and json.loads(response.read()) == expected[label], label
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=12)
    return {"exe": hashlib.sha256(exe.read_bytes()).hexdigest(), "matched": len(routes)}


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import turns
    from app.persistence import database as db
    from app.persistence.models.audit import AuditLog
    from app.persistence.models.message import Session
    from app.persistence.models.task import Artifact, Task

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.engine is not db.io_engine
    await db.init_db()

    def seed(conn):
        conn.add_all([Session(id=i, title=f"synthetic {i}") for i in (1, 2, 3)])
        conn.flush()
        for i in range(1, 1026):
            sid = 1 if i <= 1024 else 2
            conn.add(Task(id=i, session_id=sid, turn_id=4, title=f"任务 {i}",
                          description="概述 " + "x" * 128, status="done" if i % 2 else "pending",
                          priority=i % 3, is_hidden=i % 5 == 0, token_usage=34567,
                          depends_on=[i - 1] if i % 2 == 0 else None,
                          artifact_ids=[i], subsession_id=i + 500 if i % 7 == 0 else None))
        conn.flush()
        for i in range(1, 1026):
            conn.add(Artifact(id=i, task_id=i, type="text", title=f"产物 {i}", storage_ref=f"ref:{i}",
                              summary="合成摘要 " + "s" * 128, git_baseline="g" * 64,
                              files=[f"folder/{i}.md"] if i % 2 else None))
        conn.add(Artifact(id=2000, task_id=None, title="not attached"))
        for i in range(1, 258):
            conn.add(AuditLog(id=i, session_id=1 if i <= 256 else 2, turn_id=i, action="fixture",
                              detail={"n": i, "text": "示例" * 64} if i % 3 else None,
                              created_at="2026-12-17 01:00:00"))
        conn.commit()

    await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    sql, acquired, outcomes, timing = [], [], [], {}
    for pool, engine in [("pooled", db.engine), ("io", db.io_engine)]:
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
        event.listen(engine.sync_engine, "checkout", lambda *_, label=pool: acquired.append(label))
    routes = {
        f"{name}{sid}": f"/api/turns/sessions/{sid}/{name}"
        for name in ("tasks", "artifacts", "audit") for sid in (1, 2, 3, 999)
    }
    audit_labels = ("audit1", "audit2")
    common = [label for label in routes if label not in audit_labels]
    raw_hashes, audit_hashes, prior_errors, expected_rows = [], [], [], {}

    def signature(label, result):
        if label.startswith("audit"):
            # 旧审计 ORM 的顶层键排列取决于映射器顺序；单独校验 JSON 键、值及数组顺序。
            return hashlib.sha256(json.dumps(result.json(), sort_keys=True).encode()).hexdigest()
        return hashlib.sha256(result.content).hexdigest()

    async with AsyncClient(transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test", trust_env=False) as client:
        async def check(label):
            sql.clear()
            acquired.clear()
            start = perf_counter_ns()
            result = await client.get(routes[label])
            ms = (perf_counter_ns() - start) / 1e6
            assert sql and all(q.lstrip().upper().startswith("SELECT") for q in sql)
            if VERSION == "B":
                assert acquired == ["pooled"], (label, acquired)
                assert len(sql) == 1
                assert not any(field in sql[0] for field in (
                    "tasks.token_usage", "tasks.created_at", "tasks.updated_at",
                    "artifacts.git_baseline", "artifacts.created_at",
                ))
            assert db.engine.pool.checkedout() == 0
            if VERSION == "A" and label in audit_labels:
                # 旧接口直接返回 ORM 实例，非空审计在序列化时报 500。失败不是时延基线。
                assert result.status_code == 500
                prior_errors.append(label)
                return None
            assert result.status_code == 200, (label, result.status_code)
            body = result.json()
            expected_rows.setdefault(label, body)
            if label.endswith(("3", "999")):
                assert body == []
            elif label.startswith("tasks"):
                ids = list(range(1, 1025)) if label.endswith("1") else [1025]
                assert [row["id"] for row in body] == ids
                for row in body:
                    mid = row["id"]
                    assert row["title"] == f"任务 {mid}" and row["is_hidden"] == (mid % 5 == 0)
                    assert row["depends_on"] == ([mid - 1] if mid % 2 == 0 else None)
                    assert "token_usage" not in row and "created_at" not in row
            elif label.startswith("artifacts"):
                ids = list(range(1024, 0, -1)) if label.endswith("1") else [1025]
                assert [row["id"] for row in body] == ids
                assert all("git_baseline" not in row and "created_at" not in row for row in body)
            else:
                ids = list(range(256, 56, -1)) if label.endswith("1") else [257]
                assert [row["id"] for row in body] == ids
                for row in body:
                    assert set(row) == {"id", "session_id", "turn_id", "action", "detail", "created_at"}
                    assert row["detail"] == ({"n": row["id"], "text": "示例" * 64} if row["id"] % 3 else None)
            if label in audit_labels:
                audit_hashes.append(signature(label, result))
            else:
                raw_hashes.append(hashlib.sha256(result.content).hexdigest())
                outcomes.append(signature(label, result))
            return ms, len(sql), len(acquired), len(result.content)

        for label in routes:
            await check(label)
        timed = ("tasks1", "tasks2", "artifacts1", "artifacts2", "audit3")
        if VERSION == "B":
            timed += audit_labels
        for label in timed:
            rows = [await check(label) for _ in range(ROUNDS)]
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(r[0] for r in rows)
            timing[label] = {"p50": round(statistics.median(samples), 3),
                             "p95": round(samples[math.ceil(ROUNDS * .95) - 1], 3),
                             "sql": rows[0][1], "connections": rows[0][2], "bytes": rows[0][3]}

        # 24 并发超过短读池的 4+12 总上限，须能归还连接，失败行不能泄漏池租约。
        batch = [common[i % len(common)] for i in range(24)]
        results = await asyncio.gather(*(client.get(routes[label]) for label in batch))
        assert db.engine.pool.checkedout() == 0
        for label, response in zip(batch, results):
            want = outcomes[common.index(label)]
            assert signature(label, response) == want
            raw_hashes.append(hashlib.sha256(response.content).hexdigest())
            outcomes.append(want)
    await db.engine.dispose()
    await db.io_engine.dispose()
    probe = None
    if len(sys.argv) == 5:
        assert VERSION == "B"
        probe = native_probe(Path(sys.argv[4]).resolve(strict=True), database, routes, expected_rows)
    assert not list(REPO.iterdir())
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "raw": hashlib.sha256(json.dumps(raw_hashes).encode()).hexdigest(),
            "legacy500": len(prior_errors), "audit_ok": len(audit_hashes), "native": probe,
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
