"""管理面板只投影已有公开字段，保留整合、检索读取的完整对象。"""
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.gateway.routers import memories
from app.gateway.schemas import MemoryEntryOut
from app.persistence.database import async_session_factory, engine
from app.persistence.models.memory import MemoryEntry
from app.persistence.models.message import Session
from app.services import memory_service


async def test_memory_cards_full_payload_order_and_filters():
    async with async_session_factory() as db:
        db.add_all([Session(id=sid, title=f"synthetic-{sid}") for sid in range(1, 4)])
        await db.flush()
        for i in range(1, 641):
            scope = ("global", "session", "project", "other")[i % 4]
            db.add(MemoryEntry(
                id=i, text="needle" if i == 640 else f"item {i} 🧭", session_id=None if i % 4 == 0 else i % 3 + 1,
                project_id=2 if i % 4 == 2 else None, turn_id=i % 43, candidate=i % 5 == 0,
                usage_count=0 if i == 640 else i % 27 + 1, last_usage_at="2026-01-01" if i % 11 == 0 else None,
                scope=scope, expires_at="2025-01-01" if i % 17 == 0 else None,
                superseded_by=1 if i % 23 == 0 else None, keywords='["tag"]', origin="manual",
                generated_at=f"2026-11-{i % 3 + 1:02d} 10:20:00",
            ))
        await db.flush()
        db.expunge_all()
        for kwargs in ({}, {"scope": "project", "include_candidate": False}, {"session_id": 1},
                       {"q": " needle "}, {"project_id": 2}, {"q": "not found"},
                       {"q": " % "}, {"scope": "other", "include_candidate": False}):
            full = await memory_service.list_memories(db, **kwargs)
            expected = [MemoryEntryOut.model_validate(r, from_attributes=True).model_dump() for r in full]
            if full:
                assert all(r.keywords == '["tag"]' and r.origin == "manual" for r in full)
            db.expunge_all()
            statements = []

            def trace(_conn, _cursor, sql, *_):
                statements.append(sql)

            event.listen(engine.sync_engine, "before_cursor_execute", trace)
            try:
                actual = await memories.list_memories(db=db, **kwargs)
            finally:
                event.remove(engine.sync_engine, "before_cursor_execute", trace)
            assert len(statements) == 1 and "keywords" not in statements[0] and "origin" not in statements[0]
            assert [dict(r) for r in actual] == expected
            if not kwargs:
                assert len(actual) == 500 and 640 not in [r["id"] for r in actual]
            if kwargs.get("q") == " needle ":
                assert [r["id"] for r in actual] == [640]
        assert await memories.count_memories(db=db) == {"all": 640, "session": 320, "project": 160, "global": 160}
        assert await memories.count_memories(db=db, include_candidate=False) == {
            "all": 512, "session": 256, "project": 128, "global": 128,
        }
        assert len(await memory_service.list_memories(db, limit=0)) == 1
        assert len(await memory_service.list_memories(db, limit=700)) == 640


async def test_memory_counts_empty_old_unknown_and_null():
    old = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with async_sessionmaker(old)() as db:
            await db.execute(text("CREATE TABLE memory_entries (scope TEXT, candidate BOOLEAN)"))
            assert await memory_service.count_memories(db) == {
                "all": 0, "global": 0, "session": 0, "project": 0,
            }
            await db.execute(text(
                "INSERT INTO memory_entries VALUES (NULL,0), ('',1), ('other',0), ('session',0), "
                "('project',0), ('global',NULL), ('Global',1)"
            ))
            assert await memory_service.count_memories(db) == {
                "all": 7, "global": 1, "session": 5, "project": 1,
            }
            assert await memory_service.count_memories(db, include_candidate=False) == {
                "all": 4, "global": 0, "session": 3, "project": 1,
            }
    finally:
        await old.dispose()
