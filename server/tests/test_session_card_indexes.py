"""在脱机临时库中核对 Rust HOT 引用一致、旧库保护及实际 ORM 选路。"""
import pytest
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.persistence.schema_catalog import _ensure_indexes
from app.services.suggestion_service import latest_pending, session_and_pending

AUDIT = "idx_rs_audit_session"
SUGGEST = "idx_rs_suggestion_pending"
HOT = {
    AUDIT: "CREATE INDEX IF NOT EXISTS idx_rs_audit_session ON audit_logs(session_id,id DESC)",
    SUGGEST: "CREATE INDEX IF NOT EXISTS idx_rs_suggestion_pending ON task_suggestions(session_id,id DESC) "
             "WHERE status IN ('pending','accepting')",
}


@pytest.fixture
async def db(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/cards.db")
    try:
        async with AsyncSession(engine) as session:
            yield session
    finally:
        await engine.dispose()


async def catalog(db):
    rows = await db.execute(text("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL"))
    return dict(rows.all())


async def seed(db):
    for ddl in (
        "CREATE TABLE sessions(id INTEGER PRIMARY KEY, project_id INTEGER, pinned INTEGER, pinned_at TEXT, "
        "updated_at TEXT, status TEXT, side_parent_id INTEGER, side_kind TEXT)",
        "CREATE TABLE task_suggestions(id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER, "
        "status TEXT NOT NULL, decided_at TEXT, payload_json TEXT, created_at TEXT)",
        "CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,action TEXT, "
        "detail TEXT,created_at TEXT)",
        "INSERT INTO sessions(id) VALUES(1),(2),(3)",
        "INSERT INTO task_suggestions(id,session_id,status) VALUES(1,1,'pending'),"
        "(2,1,'dismissed'),(3,2,'accepting')",
    ):
        await db.execute(text(ddl))
    await db.commit()


@pytest.mark.parametrize("existing", [False, True])
async def test_existing_same_name_not_duplicated_or_recreated(db, existing):
    await seed(db)
    if existing:
        for ddl in HOT.values():
            await db.execute(text(ddl))
        await db.commit()
    sql = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda *args: sql.append(args[2]))
    await _ensure_indexes(db)
    public = {k: v for k, v in (await catalog(db)).items() if k in HOT}
    assert public == {k: v.replace(" IF NOT EXISTS", "") for k, v in HOT.items()}
    statements = [query for query in sql if any(key in query for key in HOT)]
    assert statements == ([] if existing else list(HOT.values()))
    sql.clear()
    await _ensure_indexes(db)
    assert not any(key in query for query in sql for key in HOT)


async def test_old_fields_missing_skip(db):
    await db.execute(text("CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,detail TEXT)"))
    await db.execute(text("CREATE TABLE task_suggestions(id INTEGER PRIMARY KEY,session_id INTEGER)"))
    await db.commit()
    sql = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda *args: sql.append(args[2]))
    await _ensure_indexes(db)
    assert not any(key in query for query in sql for key in HOT)
    assert not await catalog(db)


async def test_query_plan_uses_exact_sql_generated_for_cards(db):
    await seed(db)
    # 使用同名 HOT 定义验证真实 ORM 查询，主键及会话参数仍绑定。
    for ddl in HOT.values():
        await db.execute(text(ddl))
    await db.commit()
    sql = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda _, __, q, args, *rest: sql.append((q, args)))
    assert (await session_and_pending(db, 1))[1]["id"] == 1
    assert await session_and_pending(db, 2) == (True, None)
    assert await session_and_pending(db, 3) == (True, None)
    assert await session_and_pending(db, 4) == (False, None)
    assert (await latest_pending(db, 1))["id"] == 1
    assert len(sql) == 5
    connection = await db.connection()
    for q, args in list(sql):
        assert "'pending'" in q and "'accepting'" in q
        assert args and all(isinstance(value, int) for value in args)
        plan = await connection.exec_driver_sql("EXPLAIN QUERY PLAN " + q, args)
        assert any(SUGGEST in row[3] for row in plan)
    plan = await connection.exec_driver_sql(
        "EXPLAIN QUERY PLAN SELECT id, session_id, turn_id, action, detail, created_at "
        "FROM audit_logs WHERE session_id=? ORDER BY id DESC LIMIT 200", (1,)
    )
    assert any(AUDIT in row[3] for row in plan)
