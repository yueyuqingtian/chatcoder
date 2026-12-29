"""消息窗口语句模板只能共享结构；多会话错序、同会话跨线程与游标不可串读。"""
import asyncio

import pytest
from sqlalchemy import update
from sqlalchemy.dialects import postgresql, sqlite

from app.persistence.database import async_session_factory
from app.persistence.models.message import Message, Session
from app.services.message_window import _window_query, page


def test_window_shapes_bind_only_the_current_arguments():
    for dialect, store, needed in (
        (sqlite.dialect(), "sqlite", "octet_length(messages.content)"),
        (sqlite.dialect(), "blob", "length(cast(messages.content as blob))"),
        (postgresql.dialect(), "postgresql", "octet_length(cast(messages.content as text))"),
    ):
        for mode in ("before", "after", "right", "tail"):
            for threaded in (False, True):
                stmt = _window_query(store, threaded, mode, True)
                assert _window_query(store, threaded, mode, True) is stmt
                query = stmt.compile(dialect=dialect)
                assert needed in str(query).lower()
                assert ("window_tid" in query.params) == threaded
                assert ("window_cursor" in query.params) == (mode != "tail")
                assert all(query.params[name] is None for name in ("window_sid", "window_limit", "window_budget"))
    assert 0 < _window_query.cache_info().maxsize <= 40


@pytest.mark.asyncio
async def test_interleaved_parallel_windows_bound_by_session_thread_and_cursor():
    epochs = {}
    async with async_session_factory() as db:
        sessions = [Session(title=label) for label in ("first", "second")]
        db.add_all(sessions)
        await db.flush()
        for session in sessions:
            for thread in (None, 0, 7):
                messages = [Message(session_id=session.id, turn_id=19, thread_id=thread, sender_type="user",
                                    msg_type="text", content={"text": f"{session.id},{thread},{n}"})
                            for n in range(10)]
                db.add_all(messages)
                await db.flush()
                epochs[session.id, thread] = [m.id for m in messages]
        await db.commit()

    async def run(key, cursor, expected):
        sid, thread = key
        async with async_session_factory() as db:
            data = await page(db, sid, thread_id=thread, **cursor)
        assert [m["id"] for m in data["items"]] == expected
        assert all((m["session_id"], m["thread_id"]) == key for m in data["items"])
        assert data["context"] == []
        assert data["boundary_turn_ids"] == [19]
        return data

    for pairs in (epochs.items(), reversed(list(epochs.items()))):
        for key, ids in pairs:
            await asyncio.gather(
                run(key, {"limit": 2}, ids[-2:]),
                run(key, {"after_id": ids[2], "limit": 3}, ids[3:6]),
                run(key, {"around_id": ids[6], "limit": 5}, ids[4:9]),
                run(key, {"before_id": ids[1], "limit": 4}, ids[:1]),
            )

    key = next(iter(epochs))
    ids = epochs[key]
    async with async_session_factory() as db:
        await db.execute(update(Message).where(Message.id == ids[-1]).values(deleted=True))
        await db.execute(update(Message).where(Message.id == ids[-2]).values(content={"text": "edited"}))
        await db.commit()
    final = await run(key, {"limit": 2}, ids[-3:-1])
    assert final["items"][-1]["content"] == {"text": "edited"}

