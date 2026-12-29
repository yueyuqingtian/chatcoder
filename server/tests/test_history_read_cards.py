"""压缩索引和最新建议只读卡片。所有数据在 pytest 临时库，拒绝访问远程或执行建议。"""
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.gateway.routers import sessions, suggestions
from app.persistence.database import _is_short_read
from tests.empty_schema import empty_database
from app.persistence.models.message import Message, Session
from app.persistence.models.suggestion import TaskSuggestion
from app.services.compression_service import list_compaction_index
from app.services.suggestion_service import latest_pending, session_and_pending


@pytest.fixture
async def db(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{empty_database(tmp_path, 'cards.db')}")
    try:
        async with AsyncSession(engine, autoflush=False, expire_on_commit=False) as session:
            yield session
    finally:
        await engine.dispose()


def test_short_read_only():
    for endpoint in (sessions.list_compactions, suggestions.get_latest_suggestion):
        assert _is_short_read({"endpoint": endpoint, "method": "GET"})
        for method in ("POST", "DELETE", "PATCH"):
            assert not _is_short_read({"endpoint": endpoint, "method": method})
        fake = SimpleNamespace(__name__=endpoint.__name__, __module__="app.gateway.routers.unknown")
        assert not _is_short_read({"endpoint": fake, "method": "GET"})
    for endpoint in (sessions.restore_compaction, sessions.get_compacted_messages,
                     suggestions.dismiss_suggestion, suggestions.accept_suggestion):
        assert not _is_short_read({"endpoint": endpoint, "method": "GET"})


def message(mid, sid=1):
    return Message(id=mid, session_id=sid, turn_id=1, sender_type="system", msg_type="summary",
                   content={"text": f"<compacted-summary>  摘要 {mid}  </compacted-summary>尾注"})


async def test_projection_preserves_order_and_skips_malformed(db):
    ids = [129, *range(1, 129), "129", 1, 200, 201, 999, 2 ** 70, "", "", None, {}, 1.9]
    ctx = {"compactions": [{"index": i, "summary_message_id": mid} for i, mid in enumerate(ids)]}
    db.add_all([Session(id=1, title="a", shared_context=ctx, fork_snapshot={"heavy": "x" * 131072}),
                Session(id=2, title="b")])
    await db.flush()
    db.add_all([message(i) for i in range(1, 130)] + [message(200), message(201, 2)])
    await db.flush()
    await db.execute(text("UPDATE messages SET content=:value WHERE id=200"), {"value": "bad_json"})
    await db.commit()
    db.expunge_all()
    sql = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
    rows = await list_compaction_index(db, 1)
    assert [row["summary_message_id"] for row in rows] == ids
    assert [row["summary_preview"] for row in rows[:131]] == [f"摘要 {i}" for i in ids[:131]]
    assert all(not row["summary_preview"] for row in rows[131:])
    assert len(sql) == 3 and all("fork_snapshot" not in q for q in sql)
    assert all(q.lstrip().upper().startswith("SELECT") for q in sql)


async def test_read_does_not_forget_unflushed_checkpoint(db):
    s = Session(id=1, title="dirty")
    m = message(1)
    db.add(s)
    await db.flush()
    db.add(m)
    await db.flush()
    s.shared_context = {"compactions": [{"summary_message_id": 1, "merged": 1, "restored": True}]}
    m.content = {"text": "<compacted-summary>  " + "摘要" * 400}
    [row] = await list_compaction_index(db, 1)
    assert row["summary_preview"] == "摘要" * 150
    assert row["merged"] is True and row["restored"] is True
    assert m in db.dirty and s in db.dirty


async def test_missing_is_not_the_same_as_no_suggestion(db):
    db.add(Session(id=1, title="empty"))
    await db.commit()
    assert await session_and_pending(db, 1) == (True, None)
    assert await session_and_pending(db, 999) == (False, None)
    with pytest.raises(HTTPException) as exc:
        await suggestions.get_latest_suggestion(999, db)
    assert exc.value.status_code == 404 and exc.value.detail == "会话不存在"


@pytest.mark.parametrize("status,at,expected", [
    ("accepting", "2999-01-01", None), ("accepting", None, None),
    ("accepting", "2020-01-01T00:00:00+08:00", 2), ("accepting", "bad", 2),
    ("dismissed", None, 1), ("accepted", None, 1), ("pending", None, 2),
])
async def test_latest_pending_contract(db, status, at, expected):
    db.add_all([Session(id=1, title="target"), Session(id=2, title="other")])
    await db.flush()
    db.add_all([
        TaskSuggestion(id=1, session_id=1, status="pending", turn_id=1),
        TaskSuggestion(id=2, session_id=1, status=status, turn_id=2, decided_at=at,
                       payload_json={"title": "新", "steps": ["步骤"]}),
        TaskSuggestion(id=3, session_id=2, status="pending", turn_id=3),
    ])
    await db.commit()
    old = await latest_pending(db, 1)
    assert (old and old["id"]) == expected
    assert await session_and_pending(db, 1) == (True, old)
    assert await suggestions.get_latest_suggestion(1, db) == {"suggestion": old}
