"""历史用量估算只使用临时数据，检查跨会话轮号、代理、排序和旧值解析。"""
from datetime import datetime, timedelta, timezone
import random
import sqlite3
from types import SimpleNamespace

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import usage_service as usage


def _reference(records, starts, history):
    result = {}
    for row in records:
        end = usage._parse_ts(row.created_at)
        if end is None:
            continue
        prev = None
        for uid, agent, stamp in history:
            if uid >= row.id:
                break
            if agent == row.agent_id and stamp is not None:
                prev = stamp
        options = [t for t, owner in starts
                   if t < end and (owner is None or row.agent_id is None or owner == row.agent_id)
                   and (prev is None or t >= prev)]
        start = max(options) if options else prev
        if start is not None and end > start:
            result[row.id] = (end - start).total_seconds()
    return result


def test_prior_usage_uses_id_order_not_wall_clock():
    rng = random.Random(112)
    anchor = datetime(2026, 5, 1)

    def stamp():
        return anchor + timedelta(seconds=rng.randint(-40, 40))

    for _ in range(80):
        owners = [None, 0, 1, 2, 3, 4]
        starts = [(stamp(), rng.choice(owners)) for _ in range(rng.randint(0, 65))]
        data = [(i, rng.choice(owners), None if i % 7 == 0 else stamp()) for i in range(rng.randint(0, 65))]
        records = [
            SimpleNamespace(id=i, created_at="bad" if i % 19 == 0 else stamp(), agent_id=rng.choice(owners))
            for i in rng.sample(range(1, 80), k=32)
        ]
        result = {}
        usage._estimate_turn(result, records, starts, data)
        assert result == _reference(records, starts, data)


def test_legacy_timestamp_formats():
    anchor = datetime(2026, 5, 1, 12, 30, 15)
    assert usage._parse_ts("2026-05-01T12:30:15.123456") == anchor.replace(microsecond=123456)
    assert usage._parse_ts(" 2026-05-01 12:30:15 ") == anchor
    assert usage._parse_ts("2026-05-01 12:30:15.05") == anchor.replace(microsecond=50000)
    assert usage._parse_ts("2026-05-01 12:30:15Z") == anchor
    assert usage._parse_ts("2026-05-01 12:30:15+08:00") == anchor
    assert usage._parse_ts(anchor.replace(tzinfo=timezone(timedelta(hours=8)))) == anchor - timedelta(hours=8)
    assert usage._parse_ts("1900-02-29 00:00:00") is None
    assert usage._parse_ts(None) is None


async def test_grouped_conditions_match_only_requested_pairs(tmp_path):
    path = tmp_path / "history.sqlite"
    engine = create_async_engine(f"sqlite+aiosqlite:///{path}")
    try:
        async with async_sessionmaker(engine)() as db:
            await db.execute(text(
                "CREATE TABLE messages(session_id INTEGER, turn_id INTEGER, msg_type TEXT, "
                "sender_type TEXT, sender_id INTEGER, created_at TEXT)"
            ))
            await db.execute(text(
                "CREATE TABLE usage_records(id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER, "
                "agent_id INTEGER, created_at TEXT)"
            ))
            rows = []
            calls = []
            messages = []
            pairs = set()
            anchor = datetime(2026, 5, 1)
            for i in range(87):
                sid, tid, rid = i % 3 + 1, i + 1, i * 3 + 3
                pairs.add((sid, tid))
                end = anchor + timedelta(minutes=i + 1)
                rows.append(SimpleNamespace(id=rid, created_at=end, agent_id=2, session_id=sid, turn_id=tid))
                for offset, agent, delta in [(2, 2, 7), (1, 1, 1), (0, 2, 0)]:
                    calls.append(dict(u=rid-offset, s=sid, t=tid, a=agent, stamp=str(end-timedelta(seconds=delta))))
                for owner, delta in [(2, 10), (3, 1), (None, 5)]:
                    messages.append(dict(s=sid, t=tid, a=owner, stamp=str(end-timedelta(seconds=delta))))
            # 会话 1、轮次 2 都在请求里，但它们不是同一对。
            calls.append(dict(u=1000, s=1, t=2, a=2, stamp=str(anchor)))
            messages.append(dict(s=1, t=2, a=2, stamp=str(anchor)))
            await db.execute(text("INSERT INTO usage_records VALUES (:u,:s,:t,:a,:stamp)"), calls)
            await db.execute(text("INSERT INTO messages VALUES (:s,:t,'tool_result','agent',:a,:stamp)"), messages)
            await db.commit()
            recorded = []
            event.listen(engine.sync_engine, "before_cursor_execute",
                         lambda _c, _c2, q, params, *_: recorded.append((q, params)))
            result = await usage.estimate_elapsed_seconds(db, rows)
            assert result == {row.id: 5 for row in rows}
            assert len(recorded) == 6
    finally:
        await engine.dispose()
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as conn:
        for query, params in recorded:
            assert query.count("turn_id IN (") == 3
            assert len(params) <= 46
            for sid, tid, *_ in conn.execute(query, params):
                assert (sid, tid) in pairs
    conn.close()
