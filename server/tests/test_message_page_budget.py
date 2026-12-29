"""消息窗口的字段与边界：单条超限可前进，只解码入选正文，跨页补全不污染游标。"""
import pytest
from sqlalchemy import event, text
from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Message, Session
from app.services.message_window import WINDOW_BYTES, page


async def seed(rows):
    async with async_session_factory() as db:
        entry = Session(title="预算隔离")
        db.add(entry)
        await db.flush()
        items = []
        for row in rows:
            data = {"sender_type":"agent", "msg_type":"text", "turn_id":13, "content":{}}
            data.update(row)
            msg = Message(session_id=entry.id, **data)
            db.add(msg)
            items.append(msg)
        await db.flush()
        ids = [m.id for m in items]
        sid = entry.id
        await db.commit()
    return sid, ids


def keys(rows):
    return [r["id"] for r in rows]


@pytest.mark.asyncio
async def test_jumbo_message_preserves_cursor_and_never_deserializes_excluded_rows():
    sid, ids = await seed([
        {"content":{"text":"first"}},
        {"content":{"text":"x" * (WINDOW_BYTES + 100)}},
        {"content":{"text":"last"}},
    ])
    async with async_session_factory() as db:
        if db.get_bind().dialect.name == "sqlite":
            # 后续查询都不会命中第一项；若先加载整批 JSON 再筛选，本用例会直接报错。
            await db.execute(text("UPDATE messages SET content='not-json' WHERE id=:n"), {"n":ids[0]})
            await db.commit()
        result = await page(db,sid)
        assert keys(result["items"]) == [ids[2]]
        assert result["has_before"] is True and result["has_after"] is False
        middle = await page(db,sid,before_id=ids[2])
        assert keys(middle["items"]) == [ids[1]]
        assert middle["has_before"] is True and middle["has_after"] is True
        assert keys((await page(db,sid,after_id=ids[0]))["items"]) == [ids[1]]
        around = await page(db,sid,around_id=ids[2])
        assert keys(around["items"]) == ids[1:]
        assert (around["before_id"],around["after_id"]) == (ids[1],ids[2])


@pytest.mark.asyncio
async def test_tool_and_system_context_remain_distinct():
    sid, ids = await seed([
        {"sender_type":"system", "content":{"workflow_wakeup":True}},
        {"msg_type":"tool_call", "content":{"call_key":"a"}},
        {"msg_type":"tool_call", "content":{"call_key":"a"}, "thread_id":7},
        {"msg_type":"tool_call", "content":{"call_key":"a"}, "deleted":True},
        {"msg_type":"tool_result", "content":{"call_key":"a","output":"ok"}},
    ])
    async with async_session_factory() as db:
        end = await page(db,sid,limit=1)
        assert keys(end["items"]) == [ids[-1]]
        assert keys(end["context"]) == [ids[1],ids[0]]
        assert end["before_id"] == end["after_id"] == ids[-1]
        assert end["boundary_turn_ids"] == [13]
        assert keys((await page(db,sid,limit=2))["context"]) == [ids[0]]
        assert (await page(db,sid,limit=3))["context"] == []
        assert (await page(db,sid,around_id=ids[0],limit=1))["context"] == []


@pytest.mark.asyncio
async def test_bounded_cursor_and_query_count():
    sid, ids = await seed([{"content":{"text":str(i)}} for i in range(230)])
    statements = []

    def trace(_connection, _cursor, sql, params, *_):
        statements.append((sql,params))

    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            answer = await page(db,sid,limit=200)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)
    assert keys(answer["items"]) == ids[-200:]
    assert len(statements) <= 3
    if engine.dialect.name == "sqlite":
        sql, params = next(v for v in statements if "WITH candidates" in v[0])
        async with engine.connect() as conn:
            plans = (await conn.exec_driver_sql("EXPLAIN QUERY PLAN " + sql,params)).all()
        assert any("idx_messages_window" in str(row) for row in plans)
        assert not any("SCAN messages" in str(row) for row in plans), plans
    async with async_session_factory() as db:
        empty = await page(db,sid,after_id=ids[-1])
        assert empty["items"] == [] and empty["has_before"] is False
        assert empty["before_id"] is None and empty["after_id"] == ids[-1]
        assert keys((await page(db,sid,around_id=ids[20],limit=1))["items"]) == [ids[20]]
