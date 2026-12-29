"""仅在合成 ASGI 和临时 SQLite 上核对待办建议、审计联合读取的索引收益。"""
import argparse
import asyncio
from contextlib import closing
import hashlib
import json
import math
import os
from pathlib import Path
import runpy
import sqlite3
import statistics
import subprocess
import sys
import tempfile
from time import perf_counter_ns

INDEXES = ("idx_rs_suggestion_pending", "idx_rs_audit_session")
TOOLS = Path(__file__).resolve().parent
STAMP = "2026-12-17 01:00:00"


def aggregate(samples):
    return {"p50": round(statistics.median(samples), 3),
            "p95": round(sorted(samples)[math.ceil(len(samples) * .95) - 1], 3)}


async def seed(db):
    from app.persistence.models.message import Session

    def data(conn):
        conn.add_all(Session(id=i, title=f"synthetic {i}") for i in range(1, 6))
        conn.commit()

    await db.run_write_locked(data)
    await db.engine.dispose()
    await db.io_engine.dispose()


def history(database, rows):
    # 固定正文和时间，保证四槽的所有成功及未命中响应可以直接逐字节比较。
    payload = json.dumps({"title": "fixture", "summary": "x" * 512})
    with closing(sqlite3.connect(database)) as conn:
        conn.execute("PRAGMA foreign_keys=ON")
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        with conn:
            conn.executemany(
                "INSERT INTO task_suggestions(id,session_id,turn_id,status,payload_json) "
                "VALUES(?,?,?,?,?)",
                ((i, 1 if i <= 256 else 2, i, "pending" if i in (1, rows) else "dismissed", payload)
                 for i in range(1, rows + 1)),
            )
            conn.executemany(
                "INSERT INTO task_suggestions(session_id,turn_id,status,payload_json,decided_at) "
                "VALUES(?,1,'accepting',?,?)", [(4, payload, "2999-01-01"), (5, payload, "2020-01-01")],
            )
            conn.executemany(
                "INSERT INTO audit_logs(id,session_id,turn_id,action,detail,created_at) "
                "VALUES(?,?,?,'fixture',?,?)",
                ((i, 1 if i <= 256 else 2, i, payload, STAMP) for i in range(1, rows + 1)),
            )
        assert not {x[0] for x in conn.execute("SELECT name FROM sqlite_master")} & set(INDEXES)


async def lane(version, position, rounds, rows):
    root = Path.cwd().resolve()
    home = root.parent
    assert home.parent.name.startswith("chatcoder-synthetic-index-cards-")
    assert home.name == f"{position}-{version}" and root.name == "server"
    assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == home / "workspace"
    assert Path(os.environ["USERPROFILE"]).resolve() == home / "profile"
    assert not (root / ".env").exists() and not list((home / "workspace").iterdir())

    def offline(event, args):
        if event in ("socket.connect", "socket.bind", "subprocess.Popen", "os.system"):
            raise RuntimeError("测试不需要网络或子进程")

    sys.addaudithook(offline)
    sys.path.insert(0, str(root))
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import suggestions, turns
    from app.persistence import database as db, schema_catalog
    from app.services import suggestion_service as service

    database = root / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    assert db.engine is not db.io_engine
    await db.init_db()
    await seed(db)
    history(database, rows)
    # A: 与 121 相同的绑定参数和索引列表。B: 现行迁移和真实路由；不更改请求处理器。
    if version == "A":
        schema_catalog._INDEXES = [x for x in schema_catalog._INDEXES if x[0] not in INDEXES]
        service._visible_states = lambda column: column.in_((service.STATUS_PENDING, service.STATUS_ACCEPTING))
    async with db.async_session_factory() as session:
        await schema_catalog._ensure_indexes(session)
        await schema_catalog._ensure_indexes(session)
    await db.engine.dispose()

    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    app.include_router(suggestions.router, prefix="/api")
    sql = []
    event.listen(db.engine.sync_engine, "before_cursor_execute",
                 lambda _, __, q, args, *more: sql.append((q, args)))
    routes = {
        **{f"s{i}": f"/api/sessions/{i}/suggestions/latest" for i in (1, 2, 3, 4, 5, 999)},
        **{f"a{i}": f"/api/turns/sessions/{i}/audit" for i in (1, 2, 3, 999)},
    }
    samples = {label: [] for label in ("s1", "s2", "s3", "a1", "a2", "a3")}
    expected, plans, count = {}, {}, 0
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as reader:
            for step in range(-2, rounds):
                for label in (routes if step == -2 else samples):
                    sql.clear()
                    start = perf_counter_ns()
                    response = await client.get(routes[label])
                    elapsed = (perf_counter_ns() - start) / 1e6
                    count += 1
                    assert len(sql) == 1 and sql[0][0].lstrip().upper().startswith("SELECT")
                    assert db.engine.pool.checkedout() == 0
                    assert response.status_code == (404 if label == "s999" else 200)
                    digest = hashlib.sha256(response.content).hexdigest()
                    assert expected.setdefault(label, digest) == digest
                    if step >= 0:
                        samples[label].append(elapsed)
                    if step != -2:
                        continue
                    query, args = sql[0]
                    key = INDEXES[0 if label.startswith("s") else 1]
                    plan = [x[3] for x in reader.execute("EXPLAIN QUERY PLAN " + query, args)]
                    assert any(key in x for x in plan) == (version == "B"), (label, plan)
                    plans[label] = plan
                    if label == "s999":
                        assert response.json() == {"detail": "会话不存在"}
                    elif label.startswith("s"):
                        card = response.json()["suggestion"]
                        sid = int(label[1:])
                        if sid in (3, 4):
                            assert card is None
                        else:
                            assert card["id"] == {1: 1, 2: rows, 5: rows + 2}[sid]
                            assert card["session_id"] == sid
                    elif label in ("a1", "a2"):
                        end = 256 if label == "a1" else rows
                        assert [x["id"] for x in response.json()] == list(range(end, end - 200, -1))
                    else:
                        assert response.json() == []

        ids = list(samples) * 4
        results = await asyncio.gather(*(client.get(routes[label]) for label in ids))
        assert db.engine.pool.checkedout() == 0
        for label, response in zip(ids, results):
            count += 1
            assert response.status_code == 200
            assert hashlib.sha256(response.content).hexdigest() == expected[label]
    await db.engine.dispose()
    await db.io_engine.dispose()
    assert not list((home / "workspace").iterdir())
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as reader:
        assert reader.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not reader.execute("PRAGMA foreign_key_check").fetchall()
    return {"version": version, "cases": count,
            "contract": hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest(),
            "ms": {key: aggregate(v) for key, v in samples.items()},
            "plan": {key: plans[key] for key in ("s1", "a1")}}


def run(common, parent, version, pos, rounds, rows):
    folder = parent / f"{pos}-{version}"
    common["source"](folder, False)
    assert not (folder / "server/.env").exists()
    env = common["isolated_env"](folder)
    for part in ("profile", "workspace", "roaming", "local", "uploads"):
        (folder / part).mkdir()
    cmd = [sys.executable, "-I", "-B", "-X", "utf8", "-u", str(Path(__file__).resolve()),
           "--lane", version, str(pos), str(rounds), str(rows)]
    proc = subprocess.run(cmd, cwd=folder / "server", env=env, timeout=180, stdin=subprocess.DEVNULL,
                          capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode:
        print(proc.stderr.decode("utf8", "replace").replace(str(parent), "<synthetic>")[-1600:],
              file=sys.stderr)
        raise RuntimeError(f"{pos}-{version} failed")
    lines = [v for v in proc.stdout.decode("utf8").splitlines() if v.startswith("INDEX_TRIAL=")]
    assert len(lines) == 1
    return json.loads(lines[0].split("=", 1)[1])


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    if len(sys.argv) == 6 and sys.argv[1] == "--lane":
        version = sys.argv[2]
        pos, rounds, rows = map(int, sys.argv[3:])
        assert 0 <= pos < 4 and version == "ABBA"[pos]
        assert 1 <= rounds <= 100 and rows in (4096, 32768)
        print("INDEX_TRIAL=" + json.dumps(asyncio.run(lane(version, pos, rounds, rows))))
        return

    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    parser.add_argument("--rows", type=int, default=32768, choices=(4096, 32768))
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    results = []
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-index-cards-") as temp:
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = run(common, Path(temp).resolve(), version, i, args.rounds, args.rows)
            if results:
                assert results[0]["contract"] == data["contract"]
            assert data["cases"] == 40 + 6 * args.rounds
            results.append(data)
            print(i, version, {k: x["p95"] for k, x in data["ms"].items()}, flush=True)
    print("INDEX_HTTP_JSON=" + json.dumps({"rows": args.rows, "rounds": args.rounds, "lanes": results}))


if __name__ == "__main__":
    main()
