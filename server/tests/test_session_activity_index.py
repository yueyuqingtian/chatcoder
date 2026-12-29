"""默认端补齐和原生端共用的活动时间索引。只接受当前测试函数新建的临时库。"""
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.persistence.schema_catalog import _ensure_indexes


@pytest.mark.asyncio
@pytest.mark.parametrize("already_indexed", [False, True])
async def test_session_activity_migration_is_idempotent(tmp_path, already_indexed):
    engine = create_async_engine("sqlite+aiosqlite:///" + str(tmp_path / "activity.db"))
    try:
        async with async_sessionmaker(engine)() as db:
            await db.execute(text("""CREATE TABLE messages (
                id INTEGER PRIMARY KEY, session_id INTEGER, thread_id INTEGER, msg_type TEXT,
                sender_type TEXT, deleted INTEGER, created_at TEXT)"""))
            await db.execute(text("""INSERT INTO messages(id,session_id,deleted,created_at)
                                     VALUES (1,1,0,'2026-02'), (2,1,0,'2026-01'),
                                            (3,1,1,'2026-03'), (4,2,0,'2026-04')"""))
            index = "idx_rs_sessions_activity"
            if already_indexed:
                await db.execute(text("""CREATE INDEX idx_rs_sessions_activity
                                         ON messages(session_id,deleted,created_at DESC)"""))
            await db.commit()
            await _ensure_indexes(db)
            version = await db.scalar(text("PRAGMA schema_version"))
            await _ensure_indexes(db)
            assert version == await db.scalar(text("PRAGMA schema_version"))
            shape = await db.execute(text("PRAGMA index_xinfo('idx_rs_sessions_activity')"))
            assert [(r[2],r[3]) for r in shape if r[5]] == [
                ("session_id",0), ("deleted",0), ("created_at",1),
            ]
            query = "SELECT max(created_at) FROM messages WHERE session_id=1 AND deleted IS 0"
            assert await db.scalar(text(query)) == "2026-02"
            plans = (await db.execute(text("EXPLAIN QUERY PLAN " + query))).all()
            assert any("COVERING INDEX " + index in str(row) for row in plans)
            assert await db.scalar(text("PRAGMA integrity_check")) == "ok"
    finally:
        await engine.dispose()
