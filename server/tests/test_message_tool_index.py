"""跨页补调用索引：临时库升级、幂等和受限元数据。"""

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.persistence.schema_catalog import _ensure_indexes

_NAME = "ix_messages_tool_calls"
_LAYOUT = (
    "CREATE INDEX ix_messages_tool_calls ON messages"
    " (session_id, thread_id, deleted, msg_type, turn_id) "
    "WHERE msg_type='tool_call' AND deleted IS 0"
)


@pytest.mark.parametrize("existing", [False, True])
async def test_tool_index_exact_shape_and_replay(tmp_path, existing):
    engine = create_async_engine("sqlite+aiosqlite:///" + str(tmp_path / "tool.db"))
    try:
        async with async_sessionmaker(engine)() as db:
            await db.execute(
                text("""CREATE TABLE messages (
                    id INTEGER PRIMARY KEY,session_id INTEGER,thread_id INTEGER,turn_id INTEGER,
                    msg_type TEXT,sender_type TEXT,deleted INTEGER,created_at TEXT,content TEXT)""")
            )
            await db.execute(
                text("""INSERT INTO messages (
                            id,session_id,thread_id,turn_id,msg_type,deleted)
                       VALUES (1,1,NULL,9,'tool_call',0),(2,1,NULL,9,'tool_result',0),
                              (3,1,NULL,9,'tool_call',1),(4,1,2,9,'tool_call',0),
                              (5,1,NULL,9,'text',0)""")
            )
            if existing:
                await db.execute(text(_LAYOUT))
            await db.commit()
            await _ensure_indexes(db)
            schema = await db.scalar(text("PRAGMA schema_version"))
            await _ensure_indexes(db)
            assert schema == await db.scalar(text("PRAGMA schema_version"))
            assert (
                await db.scalar(
                    text("SELECT sql FROM sqlite_master WHERE name=:name"), {"name": _NAME}
                )
                == _LAYOUT
            )
            query = text("""SELECT id FROM messages INDEXED BY ix_messages_tool_calls
                        WHERE session_id=1 AND thread_id IS NULL AND deleted IS 0
                        AND msg_type='tool_call' AND turn_id=9 ORDER BY id""")
            assert list(await db.scalars(query)) == [1]
            await db.execute(text("UPDATE messages SET deleted=1 WHERE id=1"))
            await db.execute(text("UPDATE messages SET deleted=0 WHERE id=3"))
            await db.execute(text("UPDATE messages SET msg_type='tool_call' WHERE id=2"))
            assert list(await db.scalars(query)) == [2, 3]
            assert await db.scalar(text("PRAGMA integrity_check")) == "ok"
    finally:
        await engine.dispose()


async def test_index_waits_for_turn_columns(tmp_path):
    engine = create_async_engine("sqlite+aiosqlite:///" + str(tmp_path / "partial.db"))
    try:
        async with async_sessionmaker(engine)() as db:
            await db.execute(
                text("""CREATE TABLE messages (
                    id INTEGER PRIMARY KEY,session_id INTEGER,thread_id INTEGER,
                    msg_type TEXT,sender_type TEXT,deleted INTEGER,created_at TEXT)""")
            )
            await db.commit()
            await _ensure_indexes(db)
            lookup = text("SELECT sql FROM sqlite_master WHERE name=:name")
            assert await db.scalar(lookup, {"name": _NAME}) is None
            await db.execute(text("ALTER TABLE messages ADD COLUMN turn_id INTEGER"))
            await db.commit()
            await _ensure_indexes(db)
            assert await db.scalar(lookup, {"name": _NAME}) == _LAYOUT
    finally:
        await engine.dispose()
