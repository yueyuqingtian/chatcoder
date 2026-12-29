"""合成数据检查大纲 HTTP / 内部调用、线程、查询与连接归还边界。"""
import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import event

from app.gateway.routers import turn_history
from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Message, Session
from app.services import message_window


@pytest.mark.asyncio
@pytest.mark.parametrize("count", (1, 67))
async def test_http_outline_restores_pool_and_matches_direct(monkeypatch, count):
    async with async_session_factory() as db:
        entry = Session(title="提问大纲")
        db.add(entry)
        await db.flush()
        sid = entry.id
        for i in range(count):
            db.add(Message(
                sender_type="user", session_id=sid, turn_id=i + 1, msg_type="text",
                content={"text": f"  第 {i} 行 \n引用会话：某会话",
                         "refs": [{"kind": "session", "value": "41"}],
                         "attachments": [{"filename": "1.txt", "size": i, "token": "omit"}]},
            ))
        db.add_all([
            Message(sender_type="user", session_id=sid, msg_type="text", thread_id=0,
                    content={"text": "另一个窗口"}),
            Message(sender_type="user", session_id=sid, msg_type="text",
                    content={"text": "不展示", "goal_continuation": True}),
        ])
        await db.commit()

    async with async_session_factory() as db:
        direct = await turn_history.message_outline(sid, db=db)
        assert db.in_transaction() and isinstance(direct, dict)
        assert len(direct["items"]) == count
        assert direct["items"][0]["text"] == "第 0 行"
        assert "token" not in direct["items"][0]["attachments"][0]
        child = await message_window.outline(db, sid, 0)
        assert [m["text"] for m in child["items"]] == ["另一个窗口"]

    sql, checks = [], []

    def trace(_conn, _cursor, stmt, *_args):
        sql.append(stmt)

    def response(data):
        assert not db.in_transaction()
        checks.append(True)
        return JSONResponse(data)

    monkeypatch.setattr(turn_history, "JSONResponse", response)
    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            received = await turn_history.message_outline(
                sid, db=db, request=SimpleNamespace(method="GET"),
            )
            assert checks == [True]
            assert not db.in_transaction() and len(sql) == 1
            assert json.loads(received.body) == direct
            assert received.body == JSONResponse(direct).body
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)


@pytest.mark.asyncio
async def test_empty_and_missing_outline():
    async with async_session_factory() as db:
        session = Session(title="空会话", message_revision=123)
        db.add(session)
        await db.flush()
        sid = session.id
        assert await message_window.outline(db, sid) == {"items": [], "revision": 123}
        with pytest.raises(HTTPException) as error:
            await turn_history.message_outline(-1, db=db)
        assert error.value.status_code == 404 and db.in_transaction()


def test_outline_prunes_non_dictionary_json_and_long_text():
    rows = [
        (1, None, None, None, 12),
        (2, 1, {"text": "𠀀" * 400}, None, 12),
        (3, 2, {"workflow_wakeup": 1, "text": 42}, None, 12),
        (4, 3, ["a"], "today", 12),
        (5, 4, {"subagent_wakeup": True}, None, 12),
    ]
    data = message_window._outline_data(rows, 12, False)
    assert [m["text"] for m in data["items"]] == ["", "𠀀" * 200 + "…", "42", ""]
    assert data["items"][3]["created_at"] == "today"
