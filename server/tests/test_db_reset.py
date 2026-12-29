"""plan-20261217-db：只在合成内存库或 tmp_path 上测试夹具的原子性及显式写配置复位。"""
import sqlite3

import pytest
from sqlalchemy import Column, Integer, MetaData, Table, create_engine, event, text
from sqlalchemy.exc import IntegrityError

from tests.conftest import _clear_test_rows


@pytest.mark.parametrize("failure", [False, True])
def test_cleanup_trigger_and_rollback(failure):
    metadata = MetaData()
    for name in ("first_table", "second_table"):
        Table(name, metadata, Column("id", Integer, primary_key=True))
    engine = create_engine("sqlite+pysqlite:///:memory:")
    try:
        with engine.begin() as conn:
            metadata.create_all(conn)
            conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            conn.exec_driver_sql("INSERT INTO first_table VALUES (1)")
            conn.exec_driver_sql("INSERT INTO second_table VALUES (2)")
            # 清空顺序为 second、first。首表删除触发器可能重建另一表，或在第二步失败。
            action = ("SELECT RAISE(ABORT, 'synthetic rollback')" if failure
                      else "INSERT INTO second_table VALUES (99)")
            conn.exec_driver_sql(f"CREATE TRIGGER refill AFTER DELETE ON first_table BEGIN {action}; END")
        with engine.connect() as conn:
            if failure:
                with pytest.raises(IntegrityError, match="synthetic rollback"):
                    _clear_test_rows(conn, metadata)
            else:
                _clear_test_rows(conn, metadata)
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
            for name, value in (("first_table", 1), ("second_table", 2)):
                rows = conn.exec_driver_sql(f"SELECT id FROM {name}").scalars().all()
                assert rows == ([value] if failure else [])
            assert conn.exec_driver_sql("PRAGMA integrity_check").scalar_one() == "ok"
    finally:
        engine.dispose()


def test_repeated_refill_rolls_back_instead_of_leaking_rows():
    metadata = MetaData()
    Table("scratch", metadata, Column("id", Integer, primary_key=True))
    engine = create_engine("sqlite+pysqlite:///:memory:")
    try:
        with engine.begin() as conn:
            metadata.create_all(conn)
            conn.exec_driver_sql("INSERT INTO scratch VALUES (1)")
            conn.exec_driver_sql("CREATE TRIGGER loop AFTER DELETE ON scratch "
                                 "BEGIN INSERT INTO scratch VALUES (OLD.id+1); END")
        with engine.connect() as conn:
            with pytest.raises(RuntimeError, match="触发器"):
                _clear_test_rows(conn, metadata)
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
            assert conn.exec_driver_sql("SELECT id FROM scratch").scalar_one() == 1
    finally:
        engine.dispose()


def test_writer_default_restores_foreign_keys(tmp_path):
    from app.persistence import write_engine as writer

    previous = (writer._url_override, writer._foreign_keys)
    try:
        db = tmp_path / "writer.db"
        writer.configure(f"sqlite+pysqlite:///{db}", foreign_keys=False)
        released = []
        previous_engine = writer._ensure_engine()
        event.listen(previous_engine, "engine_disposed", lambda *_: released.append(True))
        with previous_engine.connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 0
        writer.configure(None)
        assert released == [True]
        assert writer._url_override is None and writer._foreign_keys is True
        writer.configure(f"sqlite+pysqlite:///{db}")
        with writer._ensure_engine().connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1
    finally:
        writer.configure(*previous)


async def test_previous_usage_schema_is_upgraded_once_without_changing_existing_rows(tmp_path):
    from contextlib import closing
    from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
    from app.persistence.database import Base
    from app.persistence.migrations import run_migrations

    path = tmp_path / "legacy.db"
    data = [(i, i % 4, i // 4, (i * 19) % 87, f"2026-05-{1+i%20:02} 12:00:01") for i in range(1, 4097)]
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute("""CREATE TABLE usage_records (
            id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER,
            completion_tokens INTEGER, created_at DATETIME)""")
        conn.executemany("INSERT INTO usage_records VALUES (?,?,?,?,?)", data)
    engine = create_async_engine(f"sqlite+aiosqlite:///{path}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        queries = []
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *args: queries.append(args[2]))
        async with AsyncSession(engine) as db:
            first = await run_migrations(db)
            assert first["migrated"] >= 6 and first["errors"] == 0
            queries.clear()
            second = await run_migrations(db)
            assert second["migrated"] == second["errors"] == 0
            assert not any("usage_records" in sql and sql.startswith(("CREATE", "ALTER", "DROP"))
                           for sql in queries)
            out = await db.execute(text("SELECT id,session_id,turn_id,completion_tokens,created_at "
                                        "FROM usage_records ORDER BY id"))
            assert [tuple(row) for row in out] == data
            result = await db.execute(text("SELECT DISTINCT provider_name,first_token_ms,gen_ms,credential_id,"
                                           "credential_label,credential_hint FROM usage_records"))
            assert result.one() == ("", None, None, None, "", "")
            plan = await db.execute(text("EXPLAIN QUERY PLAN SELECT count(*) FROM usage_records "
                                         "WHERE created_at >= '2026-05-08' AND created_at < '2026-05-09'"))
            assert any("ix_usage_records_created_at" in row[3] for row in plan)
            assert (await db.execute(text("PRAGMA integrity_check"))).scalar_one() == "ok"
            assert not (await db.execute(text("PRAGMA foreign_key_check"))).all()
    finally:
        await engine.dispose()


async def test_blank_database_matches_async_schema_and_is_private(tmp_path):
    from sqlalchemy.ext.asyncio import create_async_engine

    from app.persistence.database import Base
    from tests.empty_schema import empty_database

    reference = tmp_path / "reference.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{reference}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
    finally:
        await engine.dispose()

    from contextlib import closing

    def schema(path):
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            return db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()

    first = empty_database(tmp_path, "first.db")
    with closing(sqlite3.connect(first)) as conn, conn:
        conn.execute("INSERT INTO tenants(name,plan) VALUES ('qa','test')")
    second = empty_database(tmp_path, "second.db")
    assert schema(first) == schema(second) == schema(reference)
    with closing(sqlite3.connect(second)) as conn:
        assert conn.execute("SELECT count(*) FROM tenants").fetchone() == (0,)
    with pytest.raises(FileExistsError):
        empty_database(tmp_path, "first.db")
    with pytest.raises(ValueError):
        empty_database(tmp_path, "../invalid.db")


def test_path_batch_validates_each_backend_and_each_new_path(tmp_path, monkeypatch):
    from types import SimpleNamespace
    import tempfile
    from sqlalchemy.engine import URL
    from tests.conftest import _check_fixture_path

    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    db = tmp_path / "chatcoder_pytest.db"
    db.touch()

    def handle(path, driver="sqlite+pysqlite"):
        return SimpleNamespace(url=URL.create(driver, database=str(path)))

    first, second = handle(db), handle(db, "sqlite+aiosqlite")
    _check_fixture_path(first, second)
    with pytest.raises(RuntimeError, match="SQLite"):
        _check_fixture_path(first, handle(db, "postgresql"))
    with pytest.raises(RuntimeError, match="拒绝"):
        _check_fixture_path(first, handle(tmp_path / "unrelated.db"))
    # 只在临时夹具创建第二个名字，下一次检查不能复用上一次的通过状态。
    alias = tmp_path / "extra.db"
    alias.hardlink_to(db)
    with pytest.raises(RuntimeError, match="拒绝"):
        _check_fixture_path(first, second)


def test_catalog_has_all_tables_and_every_repair_column(tmp_path):
    from sqlalchemy.engine import URL
    from tests.conftest import _catalog, _TEST_COLUMNS
    from tests.empty_schema import empty_database
    from app.persistence.database import Base

    path = empty_database(tmp_path, "catalog.db")
    engine = create_engine(URL.create("sqlite+pysqlite", database=str(path)))
    try:
        with engine.begin() as conn:
            current = _catalog(conn)
            assert set(Base.metadata.tables) <= set(current)
            for table, col, _ in _TEST_COLUMNS:
                assert col in current[table]
            conn.exec_driver_sql("CREATE TABLE extra_panel (value INTEGER)")
            assert "extra_panel" in _catalog(conn)
            conn.exec_driver_sql("DROP TABLE extra_panel")
            assert "extra_panel" not in _catalog(conn)
    finally:
        engine.dispose()
