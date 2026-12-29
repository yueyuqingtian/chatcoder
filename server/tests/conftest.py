"""pytest 全局配置与隔离数据库初始化。"""
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

# 把 server/ 加入 sys.path,使测试能 import app.*
SERVER_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SERVER_DIR))

# 测试必须强制使用隔离配置，不能被本机 .env/打包运行环境污染。
# 文件库（临时目录）而非 :memory:——WriteEngine（同步 pysqlite 单写线程）与异步读
# 引擎必须连同一数据库文件（plan-206-975 无锁单写者；:memory: 下两个 engine 各是
# 独立内存库，写引擎会写错库）。
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///" + os.path.join(
    tempfile.gettempdir(), "chatcoder_pytest.db")
os.environ["REDIS_URL"] = "redis://localhost:6379/15"
os.environ["QDRANT_URL"] = "http://localhost:6333"
os.environ["WORKSPACE_ROOT"] = "./workspace_test"
os.environ["AUTO_CONFIRM_PLAN"] = "false"
os.environ["AUTO_APPROVE_TOOLS"] = "false"
os.environ["APPROVAL_TIMEOUT_SEC"] = "2"
os.environ["AGENT_MAX_STEPS"] = "3"
os.environ["JWT_SECRET"] = "test-secret"

import pytest  # noqa: E402

# 兼容共享测试文件的历史版本；只在列缺失时补齐。与业务库的升级流程分离。
_TEST_COLUMNS = (
    ("sessions", "message_revision", "INTEGER DEFAULT 0 NOT NULL"),
    ("sessions", "fork_info", "JSON"),
    ("sessions", "fork_snapshot", "JSON"),
    ("sessions", "fork_request_id", "VARCHAR(80)"),
    ("turns", "inherited", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("providers", "ta3_alt_base_urls", "JSON"),
    ("ta3_auth", "auth_version", "INTEGER"),
    ("ta3_auth", "oauth_client_id", "VARCHAR(80)"),
    ("ta3_auth", "issued_at", "VARCHAR(40)"),
    ("ta3_auth", "access_expires_at", "VARCHAR(40)"),
    ("ta3_auth", "session_generation", "INTEGER DEFAULT 0 NOT NULL"),
    ("agents", "subagent_mode", "VARCHAR(20)"),
    ("agents", "subagent_role", "VARCHAR(20)"),
    ("agents", "subagent_profile_id", "BIGINT"),
    ("agents", "subagent_profile_name", "VARCHAR(60)"),
    ("subagent_profiles", "display_name", "VARCHAR(60)"),
    ("subagent_profiles", "execution_mode", "VARCHAR(16)"),
    ("subagent_profiles", "revision", "INTEGER DEFAULT 0 NOT NULL"),
    ("collaboration_rooms", "pinned", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("collaboration_rooms", "default_mode", "VARCHAR(24) DEFAULT 'relay' NOT NULL"),
    ("collaboration_rooms", "roles_config", "JSON"),
    ("collaboration_rounds", "resources", "JSON"),
    ("collaboration_rounds", "mode", "VARCHAR(24) DEFAULT 'relay' NOT NULL"),
    ("collaboration_rounds", "plan", "JSON"),
)


def _check_fixture_path(engine, *others):
    """每例检查所有引擎和不同文件；同一时刻、同一原始路径无需重复访问磁盘。"""
    expected = Path(tempfile.gettempdir()).resolve() / "chatcoder_pytest.db"
    checked = set()
    for current in (engine, *others):
        if current.url.get_backend_name() != "sqlite" or not current.url.database:
            raise RuntimeError("测试重置只接受临时 SQLite 库")
        name = current.url.database
        if name in checked:
            continue
        actual = Path(name)
        if (
            actual.resolve() != expected
            or actual.is_symlink()
            or (actual.exists() and actual.stat().st_nlink > 1)
        ):
            raise RuntimeError("数据库不是该测试进程的临时库，拒绝清空")
        checked.add(name)


_REPAIR_TABLES = tuple(sorted({table for table, _, _ in _TEST_COLUMNS}))
_TEST_CATALOG_SQL = (
    # 全部注册表的存在性仍逐例核对，只有兼容列清单中的表需要展开列名。
    "SELECT name,NULL FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' "
    "UNION ALL SELECT m.name,p.name FROM sqlite_master m JOIN pragma_table_info(m.name) p "
    "WHERE m.type='table' AND m.name IN (" + ",".join("?" for _ in _REPAIR_TABLES) + ")"
)


def _catalog(conn):
    result = {}
    if sqlite3.sqlite_version_info >= (3, 16):
        for table, column in conn.exec_driver_sql(_TEST_CATALOG_SQL, _REPAIR_TABLES):
            fields = result.setdefault(table, set())
            if column is not None:
                fields.add(column)
    else:
        tables = conn.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='table'")
        quote = conn.dialect.identifier_preparer.quote_identifier
        for (table,) in tables:
            columns = conn.exec_driver_sql(f"PRAGMA table_info({quote(table)})")
            result[table] = {column[1] for column in columns}
    return result


def _ensure_test_schema(conn, metadata):
    catalog = _catalog(conn)
    if not metadata.tables.keys() <= catalog.keys():
        metadata.create_all(conn)
        catalog = _catalog(conn)
    for table, column, definition in _TEST_COLUMNS:
        if column not in catalog[table]:
            conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_messages_window "
        "ON messages(session_id, thread_id, deleted, id)"
    )


def _occupied(conn, names):
    """在同一个事务中仅探测是否有行，不读取行内容；分批避免复合查询项数上限。"""
    found = set()
    for offset in range(0, len(names), 128):
        batch = names[offset:offset + 128]
        sql = " UNION ALL ".join(f"SELECT ? WHERE EXISTS(SELECT 1 FROM {n})" for n in batch)
        found.update(conn.exec_driver_sql(sql, tuple(batch)).scalars())
    return [name for name in names if name in found]


def _clear_test_rows(conn, metadata):
    quote = conn.dialect.identifier_preparer.quote_identifier
    names = [quote(table.name) for table in reversed(metadata.sorted_tables)]
    conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
    try:
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        # 极少数测试会临时建立写入其它表的触发器。二次核验，不能遗留给下一用例。
        occupied = _occupied(conn, names)
        for _ in range(2):
            if not occupied:
                break
            for name in occupied:
                conn.exec_driver_sql(f"DELETE FROM {name}")
            occupied = _occupied(conn, names)
        if occupied:
            raise RuntimeError("测试表残留，检查写入型触发器")
        conn.commit()
    finally:
        if conn.in_transaction():
            conn.rollback()
        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        if conn.exec_driver_sql("PRAGMA foreign_keys").scalar_one() != 1:
            raise RuntimeError("测试库未恢复外键检查")


@pytest.fixture(scope="session")
def _fixture_engine():
    """plan-20261217-db：只复用方言，连接逐例新建、关闭，不把会话或事件循环传到下一例。"""
    from sqlalchemy import create_engine, event
    from sqlalchemy.pool import NullPool

    from app.persistence import database

    _check_fixture_path(database.engine)
    fixture = create_engine(database.engine.url.set(drivername="sqlite+pysqlite"),
                            poolclass=NullPool, connect_args={"timeout": 10})
    event.listen(fixture, "connect", database._set_sqlite_pragma)
    try:
        yield fixture
    finally:
        fixture.dispose()


@pytest.fixture(autouse=True)
def _reset_shared_test_db(_fixture_engine):
    """在用例运行前同步清表；应用内读写仍使用原异步引擎及单写者。"""
    from app.persistence import models  # noqa: F401
    from app.persistence.database import Base, engine

    _check_fixture_path(engine, _fixture_engine)
    with _fixture_engine.connect() as conn:
        _ensure_test_schema(conn, Base.metadata)
        conn.commit()
        _clear_test_rows(conn, Base.metadata)
    yield


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    """提供一个干净的工作区目录(测试结束自动清理)。"""
    ws = tmp_path / "workspace"
    ws.mkdir()
    return ws
