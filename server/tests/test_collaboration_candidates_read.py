"""协作 @ 选择器：只测临时会话与消息，不启动外部服务。"""
from types import SimpleNamespace

import pytest
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.persistence.models.collaboration import Room
from app.persistence.models.message import Message, Session
from app.persistence.models.project import Project
from app.persistence.schema_catalog import _ensure_indexes
from app.services.collaboration.resources import _has_activity_index, list_session_candidates
from tests.empty_schema import empty_database


async def test_activity_covering_index_fallback_and_projection(tmp_path):
    path = empty_database(tmp_path, "candidates.db")
    engine = create_async_engine(f"sqlite+aiosqlite:///{path.as_posix()}")
    try:
        async with async_sessionmaker(engine)() as db:
            db.add_all([Project(id=1, name="归属", path="synthetic"),
                        Project(id=2, name="封存", archived=True, path="archived")])
            await db.flush()
            for n in range(1, 10):
                db.add(Session(id=n, title=f"Chat {n}" if n != 8 else None,
                               project_id=None if n == 8 else 2 if n == 9 else 1,
                               status="archived" if n == 7 else "active",
                               side_kind="bot" if n == 1 else "side" if n == 4 else None,
                               updated_at="2026-05-01", created_at="2026-01-01"))
            await db.flush()
            db.add(Room(id=1, project_id=1, updated=1600000000000, title="协作", members=[],
                        contexts={"unused": "x"*65536}, roles_config={"draft": "x"*4096}))
            for sid, thread, deleted, date in [
                (2, None, True, "2099-01-01"), (3, None, False, "2026-06-04"),
                (4, None, False, "2026-06-01"), (4, 7, False, "2026-06-05"),
                (5, None, False, "2026-06-04"), (5, 9, True, "2099-05-01")
            ]:
                db.add(Message(session_id=sid, thread_id=thread, deleted=deleted,
                               created_at=date, content={}, sender_type="agent", msg_type="text"))
            await db.commit()
            assert not await _has_activity_index(db)
            original = await list_session_candidates(db)
            assert [r["id"] for r in original if r["kind"] == "chat"] == [4, 5, 3, 8, 6, 2]
            assert original[-1]["updated_at"] == "2026-05-01"
            assert original[0]["summary_hint"] == "协作会话"
            assert original[1]["summary_hint"] == "子会话"
            assert original[4]["title"] == "会话 #8"
            await _ensure_indexes(db)
            await _ensure_indexes(db)
            assert await _has_activity_index(db)
            queries = []
            event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: queries.append(a[2]))
            assert await list_session_candidates(db) == original
            assert len(queries) == 3 and "messages.content" not in queries[1]
            assert "GROUP BY" not in queries[1] and "MAX(" in queries[1].upper()
            assert all(field not in queries[2] for field in ("contexts", "roles_config", "pinned"))
            filtered = await list_session_candidates(
                db, project_id=1, current_room_id=1, query="  chAT ", include_archived=True)
            assert [r["id"] for r in filtered] == [4, 5, 3, 7, 6, 2]
            assert not await list_session_candidates(db, project_id=2)
            assert len(await list_session_candidates(db, project_id=2, include_archived=True)) == 1
            assert await list_session_candidates(db, project_id=2, all_projects=True) == original
            assert len(await list_session_candidates(db, limit=1)) == 1
            db.add(Message(session_id=2, sender_type="user", msg_type="text",
                           content={}, created_at="2026-06-06"))
            await db.commit()
            assert (await list_session_candidates(db, current_room_id=1))[0]["id"] == 2
    finally:
        await engine.dispose()


@pytest.mark.parametrize("expr", [
    "(deleted, session_id, created_at)", "(session_id, deleted)",
    "(session_id, deleted, created_at) WHERE deleted IS 0",
    "(session_id, deleted, created_at COLLATE NOCASE)",
    "(session_id COLLATE NOCASE, deleted, created_at)",
])
async def test_same_name_legacy_index_not_used_for_random_lookup(tmp_path, expr):
    path = empty_database(tmp_path, "legacy.db")
    engine = create_async_engine(f"sqlite+aiosqlite:///{path.as_posix()}")
    try:
        async with async_sessionmaker(engine)() as db:
            await db.execute(text("CREATE INDEX idx_rs_sessions_activity ON messages " + expr))
            assert not await _has_activity_index(db)
            assert await list_session_candidates(db) == []
    finally:
        await engine.dispose()


async def test_other_dialect_and_pre_pragma_sqlite_keep_grouping():
    for name, version in (("postgresql", (16, 0)), ("sqlite", (3, 15)), ("sqlite", None)):
        bind = SimpleNamespace(dialect=SimpleNamespace(name=name, server_version_info=version))
        assert not await _has_activity_index(SimpleNamespace(get_bind=lambda: bind))
