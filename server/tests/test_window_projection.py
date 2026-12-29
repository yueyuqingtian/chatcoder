"""窗口度量和跨轮边界：不解码预算外正文，不跨会话、线程或已删除项。"""
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from sqlalchemy.dialects import sqlite

from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Message, Session
from app.services.message_window import _content_size, page


@pytest.mark.parametrize("version", [None, (3, 42, 0), (3, 43, 0), (3, 51, 1)])
def test_uses_byte_count_metadata_only_when_supported(version):
    mock = SimpleNamespace(name="sqlite", server_version_info=version)
    sql = str(_content_size(mock).compile(dialect=sqlite.dialect())).lower()
    if version and version >= (3, 43, 0):
        assert sql == "octet_length(messages.content)"
    else:
        assert sql == "length(cast(messages.content as blob))"


@pytest.mark.asyncio
async def test_first_visible_system_event_per_turn_when_turns_interleave():
    async with async_session_factory() as db:
        primary, other = Session(title="当前"), Session(title="另一个")
        db.add_all([primary, other])
        await db.flush()
        sid = primary.id

        def add(turn, role, *, deleted=False, thread=None, session=None):
            row = Message(
                session_id=session or sid, turn_id=turn, thread_id=thread,
                sender_type=role, deleted=deleted, msg_type="text", content={"text": "🙂"},
            )
            db.add(row)
            return row

        add(1, "agent", session=other.id)
        add(1, "agent", thread=10)
        add(1, "agent", deleted=True)
        first = add(1, "system")
        add(2, "agent")
        add(2, "system")
        add(1, "system")
        third = add(3, "system")
        add(4, "system", thread=10)
        add(4, "system", deleted=True)
        add(4, "agent")
        add(5, "system")
        tail = [add(x, "agent") for x in (3, 4, 2, 1, 3)]
        await db.flush()
        item_ids = [r.id for r in tail]
        expected = [first.id, third.id]
        await db.commit()

    queries = []

    def trace(_conn, _cursor, sql, args, *_):
        queries.append((sql, args))

    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            result = await page(db, sid, limit=5)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)

    assert [row["id"] for row in result["items"]] == item_ids
    assert [row["id"] for row in result["context"]] == expected
    assert result["boundary_turn_ids"] == [3, 4, 2, 1]
    assert result["has_before"] and not result["has_after"]
    assert result["before_id"] == item_ids[0] and result["after_id"] == item_ids[-1]
    assert len(queries) <= 3
    if engine.dialect.name == "sqlite":
        sql, args = queries[-1]
        async with engine.connect() as connection:
            plan = (await connection.exec_driver_sql("EXPLAIN QUERY PLAN " + sql, args)).all()
        assert not any("SCAN messages" in str(row) for row in plan)
        assert not any("TEMP B-TREE FOR GROUP BY" in str(row) for row in plan)


@pytest.mark.asyncio
async def test_conversation_without_prior_system_boundary_needs_one_query():
    async with async_session_factory() as db:
        entry = Session(title="没有系统消息的常用窗口")
        db.add(entry)
        await db.flush()
        sid = entry.id
        db.add_all([
            Message(
                session_id=sid, turn_id=n // 2, sender_type="agent",
                msg_type="text", content={"text": str(n)},
            )
            for n in range(20)
        ])
        await db.commit()

    queries = []

    def trace(_conn, _cursor, sql, _args, *_):
        queries.append(sql)

    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            page_data = await page(db, sid, limit=5)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)
    assert len(queries) == 1
    assert len(page_data["items"]) == 5
    assert page_data["has_before"] is True and page_data["has_after"] is False
    assert not page_data["context"]
