"""仅在 python_usage_case 合成 ASGI 中检查连接归还和邻近短读延迟，不开放端口。"""
import asyncio
from collections import Counter
from contextvars import ContextVar
from hashlib import sha256
from math import ceil
import os
from pathlib import Path
from statistics import median
from time import perf_counter_ns

_LABEL = ContextVar("usage_pool_path", default="init")
_EVENTS = Counter()


def install(db, app, side):
    from sqlalchemy import event
    from app.gateway.routers import turns, usage

    work = Path.cwd().resolve()
    assert work.parent.parent.name.startswith("chatcoder-synthetic-usage-")
    assert Path(os.environ["WORKSPACE_ROOT"]) == work.parent / "workspace"
    assert Path(db.engine.url.database).resolve() == work / "qa_bench.db"
    assert db.engine is not db.io_engine
    assert db.engine.pool.size() == (5 if side == "B" else 4)
    app.include_router(turns.router, prefix="/api")
    assert not db._is_short_read({"endpoint": usage.usage_records, "method": "GET"})
    assert hasattr(db, "_borrow_panel_slot") == (side == "B")
    assert not db._is_short_read({"endpoint": usage.usage_records, "method": "POST"})
    assert not db._is_short_read({"endpoint": usage.usage_stats, "method": "GET"})
    for kind, engine in (("pooled", db.engine), ("io", db.io_engine)):
        for name in ("checkout", "checkin"):
            def mark(*_, kind=kind, name=name):
                _EVENTS[(_LABEL.get(), kind, name)] += 1

            event.listen(engine.sync_engine, name, mark)


def _summary(rows):
    return {"n": len(rows), "p50": round(median(rows), 3), "p95": round(sorted(rows)[ceil(.95 * len(rows))-1], 3)}


async def _lifecycle(db, side):
    from sqlalchemy import text
    from starlette.requests import HTTPConnection
    from app.gateway.routers import usage

    async def open_session(endpoint=usage.usage_records, method="GET", typ="http", pooled=False):
        conn = HTTPConnection({"type": typ, "method": method, "endpoint": endpoint})
        dep = db.get_db(conn)
        session = await anext(dep)
        assert session.bind is (db.engine if pooled else db.io_engine)
        assert (await session.scalar(text("SELECT 1"))) == 1
        return dep

    def other():
        raise AssertionError
    other.__name__ = "usage_records"
    for args in ((usage.usage_stats,), (usage.usage_records, "POST"),
                 (usage.usage_records, "GET", "websocket"), (other,)):
        dep = await open_session(*args)
        await dep.aclose()

    # 持有一个明细会话，其余无等待地退回原路径。异常和取消后应可再借。
    for error in (ValueError, asyncio.CancelledError, None):
        first = await open_session(pooled=side == "B")
        try:
            second = await open_session()
            await second.aclose()
        finally:
            if error:
                try:
                    await first.athrow(error())
                except error:
                    pass
                else:
                    raise AssertionError("依赖吞掉异常")
            else:
                await first.aclose()
        assert db.engine.pool.checkedout() == 0

    # 真实任务在依赖上下文内取消、首个 yield 前的建会话失败都不能泄漏名额。
    from contextlib import asynccontextmanager, suppress
    from unittest.mock import patch

    endpoint = HTTPConnection({"type": "http", "method": "GET", "endpoint": usage.usage_records})
    started = asyncio.Event()

    async def hold():
        async with asynccontextmanager(db.get_db)(endpoint) as session:
            assert (await session.scalar(text("SELECT 1"))) == 1
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(hold())
    try:
        await asyncio.wait_for(started.wait(), timeout=10)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    assert task.cancelled() and db.engine.pool.checkedout() == 0
    with patch.object(db, "async_session_factory", side_effect=RuntimeError("no session")):
        try:
            await anext(db.get_db(endpoint))
        except RuntimeError as err:
            assert str(err) == "no session"
        else:
            raise AssertionError("必须透传会话创建失败")
    retry = await open_session(pooled=side == "B")
    await retry.aclose()
    assert db.engine.pool.checkedout() == 0

    # 四条已占的常驻连接不能迫使明细借出第五条。
    from contextlib import AsyncExitStack
    async with AsyncExitStack() as stack:
        for _ in range(4):
            await stack.enter_async_context(db.engine.connect())
        held = await open_session()
        await held.aclose()
        assert db.engine.pool.checkedout() == 4


async def stress(db, ac, side, wide, outcomes):
    await _lifecycle(db, side)
    assert db.engine.pool.checkedout() == 0
    _EVENTS.clear()
    paths = {"records": ("/api/usage/records", wide),
             "audit": ("/api/turns/sessions/1/audit", None),
             "activity": ("/api/usage/stats", dict(wide, view="activity"))}
    results = {}
    signatures = {}

    async def one(label):
        path, params = paths[label]
        token = _LABEL.set(label)
        try:
            start = perf_counter_ns()
            response = await ac.get(path, params=params)
            elapsed = (perf_counter_ns() - start) / 1e6
            assert response.status_code == 200
            digest = sha256(response.content).hexdigest()
            assert signatures.setdefault(label, digest) == digest
            return label, elapsed, digest
        finally:
            _LABEL.reset(token)

    counts = Counter()
    borrowed = 0
    # 普通混读和超过 16 连接上限的峰值分开。就绪信号与回执都是真实连接事件。
    for group, labels, repeats in (("regular", ["records", "audit"] * 2, 12),
                                    ("burst", ["records"] * 20 + ["audit"] * 4, 8),
                                    ("isolated", ["activity", "audit"], 2)):
        samples = {name: [] for name in sorted(set(labels))}
        for _ in range(repeats):
            batch = await asyncio.gather(*(one(label) for label in labels))
            assert db.engine.pool.checkedout() == 0
            pooled = _EVENTS[("records", "pooled", "checkout")]
            if "records" in labels:
                assert pooled - borrowed == (1 if side == "B" else 0), _EVENTS
            borrowed = pooled
            for label, ms, digest in batch:
                samples[label].append(ms)
                outcomes.append(digest)
                counts[label] += 1
        results[group] = {key: _summary(values) for key, values in samples.items()}
    for label, total in counts.items():
        short = total if label == "audit" else borrowed if label == "records" else 0
        for kind, expected in (("pooled", short), ("io", total - short)):
            assert _EVENTS[(label, kind, "checkout")] == _EVENTS[(label, kind, "checkin")] == expected, _EVENTS
    assert sum(_EVENTS.values()) == 2 * sum(counts.values())
    return {"samples": results, "events": {"/".join(k): v for k, v in _EVENTS.items()}, "outstanding": 0}
