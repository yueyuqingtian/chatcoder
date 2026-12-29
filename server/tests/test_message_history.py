"""完整历史读取应保持旧接口的字段、排序、线程范围和附件语义。"""
import json

import pytest
from pydantic import TypeAdapter
from sqlalchemy import event, update

from app.gateway.routers import turns
from app.gateway.schemas import MessageOut
from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Message, Session
from app.services import message_history


@pytest.mark.asyncio
async def test_history_scope_projection_and_attachment_resolution(monkeypatch, tmp_path):
    path = tmp_path / "uploads"
    roots = []

    def resolve():
        roots.append(1)
        return path

    monkeypatch.setattr(message_history, "attachment_root", resolve)
    async with async_session_factory() as db:
        session = Session(title="历史投影")
        db.add(session)
        await db.flush()
        sid = session.id
        for n in range(263):
            db.add(Message(
                session_id=sid, sender_type="user", msg_type="text", turn_id=101,
                thread_id=0 if n == 2 else None, deleted=n == 3,
                content={"text":str(n), "large":2**89+n, "attachments":[
                    {"path":"示例/一.md"}, {"path":"旧.md","abs_path":"手工路径"}, None, {"name":"无路径"},
                ]},
            ))
        await db.commit()
    statements = []

    def trace(_connection, _cursor, sql, *_args):
        statements.append(sql)

    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            packed = await message_history.response_bytes(db, sid, None)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)
    assert len(statements) == 1
    assert "messages.deleted" not in statements[0].split("FROM")[0]
    assert roots == [1]
    rows = json.loads(packed)
    assert [row["content"]["text"] for row in rows] == [str(n) for n in range(263) if n not in (2,3)]
    assert rows[-1]["content"]["large"] == 2**89 + 262
    attachments = rows[0]["content"]["attachments"]
    assert attachments[0]["abs_path"] == str(path/"示例/一.md")
    assert attachments[1]["abs_path"] == "手工路径"
    assert attachments[2:] == [None, {"name":"无路径"}]
    async with async_session_factory() as db:
        direct = await turns.list_messages(sid, db=db)
        assert TypeAdapter(list[MessageOut]).dump_json(direct) == packed
        sub = await turns.list_messages(sid,thread_id=0,db=db)
        assert [m.content["text"] for m in sub] == ["2"]
        assert await turns.list_messages(sid,thread_id=83,db=db) == []
        saved = await db.get(Message, direct[0].id)
        assert "abs_path" not in saved.content["attachments"][0]


@pytest.mark.asyncio
async def test_history_reloads_edits_without_revision_or_cache():
    async with async_session_factory() as db:
        session = Session(title="实时编辑")
        db.add(session)
        await db.flush()
        sid = session.id
        msg = Message(session_id=sid,sender_type="user",msg_type="text",content={"text":"旧"})
        db.add(msg)
        await db.flush()
        mid = msg.id
        await db.commit()
    for text in ("旧","新",None):
        async with async_session_factory() as db:
            if text != "旧":
                values = {"content":{"text":text}} if text else {"deleted":True}
                await db.execute(update(Message).where(Message.id == mid).values(**values))
                await db.commit()
            raw = await message_history.response_bytes(db,sid,None)
            assert [m["content"]["text"] for m in json.loads(raw)] == ([text] if text else [])


def test_split_keeps_short_read_pool():
    from app.gateway.routers import turns, turn_history, turn_activity
    from app.persistence.database import _is_short_read

    for handler in (
        turns.list_turns, turns.list_turn_changes, turn_history.full_history,
        turns.message_page, turns.message_outline, turns.search_messages, turns.list_messages,
        turns.get_session_usage, turns.list_snapshots, turns.list_session_subagents,
        # plan-20261217-db：70 号交接将三张纯数据库卡片转入短读池，文件产物仍走 IO。
        turn_activity.list_tasks, turn_activity.list_session_artifacts, turn_activity.list_audit,
    ):
        assert _is_short_read({"endpoint": handler, "method": "GET"}), handler
        assert not _is_short_read({"endpoint": handler, "method": "POST"})
    for handler in (turn_activity.list_session_products, turn_activity.retry_task_step):
        assert not _is_short_read({"endpoint": handler, "method": "GET"})
        assert not _is_short_read({"endpoint": handler, "method": "POST"})
    assert not _is_short_read({"endpoint": turn_history.cancel_session_subagent, "method": "GET"})
    assert not _is_short_read({"endpoint": turn_history.list_session_subagents, "type": "websocket"})
    assert not _is_short_read({"endpoint": None, "method": "GET"})

