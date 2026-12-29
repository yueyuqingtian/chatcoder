"""仅在临时库内比较用量的读取；不启动执行节点、调度、Git 或外部服务。"""
import asyncio
from datetime import datetime, timedelta, timezone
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
COMPARE_INDEX = len(sys.argv) > 4 and sys.argv[4] == "1"
COMPARE_HISTORY = len(sys.argv) > 4 and sys.argv[4] == "2"
COMPARE_ROLLUP = len(sys.argv) > 4 and sys.argv[4] == "3"
COMPARE_POOL = len(sys.argv) > 4 and sys.argv[4] == "4"
INDEX = "idx_rs_usage_prev"
assert LANE.parent.name.startswith("chatcoder-synthetic-usage-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event

    from app.gateway.routers import usage
    from app.persistence import database as db
    from app.persistence.models.message import Message, Session
    from app.persistence.models.model_reg import Provider, Model
    from app.persistence.models.usage_record import UsageRecord

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    if COMPARE_INDEX:
        # 全新临时库：仅在本进程对照是否添加指定覆盖索引，绝不执行 DROP。
        from app.persistence import schema_catalog
        fields = "session_id, turn_id, agent_id, id, created_at"
        schema_catalog._INDEXES = [row for row in schema_catalog._INDEXES if row[0] != INDEX]
        if VERSION == "B":
            schema_catalog._INDEXES.append((INDEX, "usage_records", fields))
    await db.init_db()
    if COMPARE_INDEX or COMPARE_HISTORY or COMPARE_ROLLUP or COMPARE_POOL:
        # init_db 仅建表，显式执行与正常启动相同的迁移，避免误测缺索引的测试配置。
        from app.persistence.migrations import run_migrations
        async with db.async_session_factory() as conn:
            assert (await run_migrations(conn))["errors"] == 0
        with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as check:
            shape = [r[2] for r in check.execute("PRAGMA index_info('idx_rs_usage_prev')")]
            if COMPARE_INDEX:
                assert shape == (["session_id", "turn_id", "agent_id", "id", "created_at"] if VERSION == "B" else [])
        check.close()
    anchor = datetime(2026, 5, 1).astimezone().astimezone(timezone.utc).replace(tzinfo=None)
    if VERSION == "B":
        for stamp in (anchor, anchor - timedelta(microseconds=1), datetime(1970, 1, 1, 8),
                      datetime(2026, 11, 1, 6, 30), datetime(2026, 3, 8, 6, 59, 59, 999999),
                      datetime(2026, 4, 30, 16, tzinfo=timezone(timedelta(hours=-7)))):
            dt = stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
            local = dt.astimezone()
            assert usage._local_bucket(stamp) == (local.date().isoformat(), local.hour)

    def seed(conn):
        sessions = [Session(title=f"qa-{i}") for i in range(4)]
        providers = [Provider(name=x) for x in ("晨", "夜")]
        conn.add_all(sessions + providers)
        conn.flush()
        models = [Model(name="same", provider_id=p.id, source_type="openai") for p in providers]
        conn.add_all(models)
        conn.flush()
        records, messages = [], []
        for i in range(12_288):
            session_id = sessions[i % 4].id
            turn_id = i // 4 + 1
            agent_id = (i // 9) % 3
            if i < 120:
                # 相邻会话复用数字轮号；列表百条混合实测与估算，超过单批 40 个轮次。
                end = anchor + timedelta(hours=3, seconds=(i // 4) * 4)
                for dt, category, sender, owner in ((-7, "text", "user", None),
                                                    (-4, "tool_result", "agent", agent_id),
                                                    (-2, "tool_result", "agent", agent_id + 7),
                                                    (-1, "text", "agent", agent_id)):
                    messages.append(dict(session_id=session_id, turn_id=turn_id, sender_type=sender,
                                         msg_type=category, sender_id=owner,
                                         created_at=(end+timedelta(seconds=dt)).isoformat(sep=" "),
                                         content={"text": "x"*500}))
                if i % 3 == 0:
                    records.append(dict(session_id=session_id, turn_id=turn_id, agent_id=agent_id,
                                        created_at=end-timedelta(seconds=3), model_id=models[1].id,
                                        completion_tokens=100, first_token_ms=1, gen_ms=10))
            else:
                end = anchor - timedelta(minutes=i*2, microseconds=i % 29)
            records.append(dict(session_id=session_id, turn_id=turn_id, agent_id=agent_id,
                                created_at=end, model_id=models[i % 2].id if i % 5 else None,
                                model_name="alias" if i % 7 == 1 else "",
                                provider_name="新" if i % 17 == 0 else "",
                                prompt_tokens=i % 35, completion_tokens=310 + i % 14,
                                cached_tokens=i % 6, reasoning_tokens=i % 7,
                                first_token_ms=None if i < 120 else i % 47, gen_ms=i % 306))
        records.extend(dict(created_at=anchor + timedelta(microseconds=i), prompt_tokens=1234,
                            completion_tokens=0, model_name="boundary") for i in (-1, 0))
        conn.execute(UsageRecord.__table__.insert(), [
            {key: row.get(key) for key in records[1]} for row in records
        ])
        conn.execute(Message.__table__.insert(), messages)
        conn.commit()
        return len(records)

    size = await db.run_write_locked(seed)
    app = FastAPI()
    app.include_router(usage.router, prefix="/api")
    if COMPARE_POOL:
        import runpy

        pool = runpy.run_path(str(Path(__file__).with_name("python_usage_pool.py")))
        pool["install"](db, app, VERSION)
    sql, outcomes = [], []
    historical = [None]
    profile = {}
    current = ["", 0]

    def elapsed(_conn, _cursor, query, params, *_):
        start, key = current[1], current[0]
        if not key:
            return
        index = f"{key}#{len(sql)}"
        if index not in profile:
            profile[index] = [query, params, []]
        profile[index][2].append((perf_counter_ns() - start) / 1e6)

    def track(_conn, _cursor, query, params, *_):
        sql.append(query)
        if COMPARE_ROLLUP:
            current[1] = perf_counter_ns()
        if (COMPARE_INDEX or COMPARE_HISTORY) and "FROM usage_records" in query and "ORDER BY usage_records.id" in query:
            if historical[0] is None or len(params) > len(historical[0][1]):
                historical[0] = query, params

    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", track)
        if COMPARE_ROLLUP:
            event.listen(engine, "after_cursor_execute", elapsed)
    timing = {}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        wide = {"start": "2026-04-10", "end": "2026-05-01"}
        narrow = {"start": "2026-05-01", "end": "2026-05-01"}

        async def check(path, params):
            sql.clear()
            t = perf_counter_ns()
            response = await ac.get("/api/usage/" + path, params=params)
            ms = (perf_counter_ns() - t) / 1e6
            assert response.status_code == 200 and sql, (path, response.status_code)
            obj = response.json()
            content = response.content
            if params.get("view") == "activity" and VERSION == "A" and len(obj) != 1:
                # e24114a6 尚无精简视图：只把原来全响应中的同一个字段作为对照。
                obj = {"daily_all": obj["daily_all"]}
                content = json.dumps(obj, separators=(",", ":")).encode()
            if VERSION == "B":
                if path == "stats":
                    assert len(sql) <= 2 and "GROUP BY" in sql[0]
                    if params.get("view") == "activity":
                        assert set(obj) == {"daily_all"} and len(sql) == 1
                else:
                    assert len(sql) <= 8
                    if obj["items"]:
                        assert all("messages.content" not in line for line in sql)
            if path == "stats" and params == wide:
                assert obj["total"]["calls"] == size, (obj["total"]["calls"], size, obj["range"], len(obj["daily_all"]))
            if path == "records" and params == wide:
                assert obj["total"] == size
                assert {u["est_ms"] for u in obj["items"] if u["estimated"]} == {3000, 4000}
            if path == "stats" and params == narrow:
                assert len(obj["hourly"]) == 24
            outcomes.append(hashlib.sha256(content).hexdigest())
            return ms, len(sql), len(content), obj

        for filt in (wide, narrow, {"start": "2026-05-01", "end": "2026-04-10"},
                     dict(wide, provider="  夜  "), dict(wide, provider="晨"),
                     dict(wide, provider="unknown"), dict(wide, provider="新")):
            stats = (await check("stats", filt))[-1]
            daily = (await check("stats", dict(filt, view="activity")))[-1]
            assert daily["daily_all"] == stats["daily_all"]
            page = (await check("records", filt))[-1]
            assert page["total"] == stats["total"]["calls"]
        for num in (1, 2, 4, 8000):
            await check("records", dict(wide, page_size=100, page=num))
        for key, path, params in (("stats", "stats", wide),
                                  ("activity", "stats", dict(wide, view="activity")),
                                  ("records20", "records", wide),
                                  ("records100", "records", dict(wide, page_size=100))):
            current[0] = key
            rows = [(await check(path, params))[:3] for _ in range(ROUNDS)]
            current[0] = ""
            assert len({r[1:] for r in rows}) == 1
            samples = sorted(row[0] for row in rows)
            timing[key] = {"p50": round(statistics.median(samples), 3),
                           "p95": round(samples[math.ceil(len(samples)*.95)-1], 3),
                           "sql": rows[0][1], "bytes": rows[0][2]}
        if COMPARE_POOL:
            stress = await pool["stress"](db, ac, VERSION, wide, outcomes)
    await db.engine.dispose()
    await db.io_engine.dispose()
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    result = {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
              "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}
    if COMPARE_POOL:
        result["pool"] = stress
    if COMPARE_ROLLUP:
        from contextlib import closing

        result["plan"] = {}
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as check:
            for key, (stmt, binds, elapsed_ms) in profile.items():
                assert len(elapsed_ms) == ROUNDS
                result["plan"][key] = {
                    "p50_db_ms": round(statistics.median(elapsed_ms), 3),
                    "rows": len(check.execute(stmt, binds).fetchall()),
                    "plan": sorted({row[3] for row in check.execute("EXPLAIN QUERY PLAN " + stmt, binds)}),
                }
        if VERSION == "A":
            import runpy

            assess = runpy.run_path(str(Path(__file__).with_name("python_usage_paths.py")))["assess"]
            result["tradeoff"] = assess(database, profile, ROUNDS)
    if COMPARE_HISTORY:
        assert historical[0] is not None
        statement, binds = historical[0]
        with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as check:
            rows = check.execute(statement, binds).fetchall()
            result["history"] = {
                "params": len(binds), "rows": len(rows),
                "digest": hashlib.sha256(json.dumps(rows).encode()).hexdigest(),
                "plan": sorted({p[3] for p in check.execute("EXPLAIN QUERY PLAN " + statement, binds)
                                if "SEARCH " in p[3] or "SCAN " in p[3]}),
            }
        check.close()
        assert len(binds) == (80 if VERSION == "A" else 44), result["history"]
        import runpy
        from app.services import usage_service
        timeline = runpy.run_path(str(Path(__file__).with_name("python_usage_write.py")))["timeline"]
        result["timeline"] = await timeline(usage_service, ROUNDS)
    if COMPARE_INDEX:
        import runpy
        exercise = runpy.run_path(str(Path(__file__).with_name("python_usage_write.py")))["exercise"]
        assert historical[0] is not None
        result["index"] = exercise(database, VERSION, historical[0], ROUNDS)
    return result


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
