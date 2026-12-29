"""SQLAlchemy 异步引擎与会话。

SQLite 在桌面端是单写者数据库。这里统一关闭隐式 autoflush，并把所有
显式 flush/commit 经过同一个进程内协调器；业务代码不得依赖查询触发写入。
"""
import asyncio
import logging
import os
import sys
import tempfile
import time
from threading import BoundedSemaphore
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any, TypeVar

from starlette.requests import HTTPConnection
from sqlalchemy import event
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Session
from sqlalchemy.pool import AsyncAdaptedQueuePool, NullPool

from app.core.config import settings

logger = logging.getLogger(__name__)

T = TypeVar("T")


class Base(DeclarativeBase):
    """所有 ORM 模型的基类。"""


def database_info() -> dict[str, object]:
    """返回不含密钥的数据库运行信息，供健康检查/诊断页确认实例归属。"""
    url = settings.database_url
    if url.startswith("sqlite"):
        from pathlib import Path
        raw_path = url.rsplit("///", 1)[-1]
        path = str(Path(raw_path).resolve())
        return {
            "kind": "sqlite",
            "path": path,
            "wal": True,
            "busy_timeout_ms": 10000,
            "autoflush": False,
        }
    return {"kind": "postgresql", "path": "", "autoflush": False}


def _pool_kwargs(url: str) -> dict:
    """plan-20261216：仅文件库复用连接；测试多事件循环保持 NullPool。"""
    if url.startswith("sqlite"):
        if "pytest" in sys.modules or ":memory:" in url or os.getenv("CHATCODER_SQLITE_POOL") == "0":
            return {"poolclass": NullPool}
        return {"poolclass": AsyncAdaptedQueuePool, "pool_size": 5, "max_overflow": 11,
                "pool_timeout": 3, "pool_use_lifo": True}
    return {"pool_size": 10, "max_overflow": 20}


def _connect_args(url: str) -> dict:
    """SQLite 连接参数；busy_timeout 只是跨进程锁的最后一道兜底。"""
    if url.startswith("sqlite"):
        return {"timeout": 10, "check_same_thread": False}
    return {}


def _force_test_database_if_needed() -> None:
    """plan-20261023-testdb-guard：pytest 进程绝不允许连接真实数据库。

    背景：`tests/conftest.py` 已在导入 app 之前把 DATABASE_URL 指向临时库，但只要
    有一次运行没有加载到该 conftest（换了 rootdir、从脚本里 import 测试、或环境变量
    被外部进程继承覆盖），测试就会直接在生产库上建表 / 删会话。实测已发生：
    测试进程执行 `session.delete_permanent.<id>` 把用户正在跑的子会话连同消息、
    轮次、任务一起物理删除，且 SQLite 无 AUTOINCREMENT 导致 id 被后续新会话复用。

    这里加一道与加载顺序无关的硬保护：只要进程里存在 pytest，就强制落到临时库。
    确需连真实库的集成测试可显式设置 CHATCODER_ALLOW_REAL_DB_FOR_TESTS=1。
    """
    if os.environ.get("CHATCODER_ALLOW_REAL_DB_FOR_TESTS") == "1":
        return
    in_pytest = (
        "pytest" in sys.modules
        or "_pytest" in sys.modules
        or bool(os.environ.get("PYTEST_CURRENT_TEST"))
    )
    if not in_pytest:
        return
    tmp_path = os.path.join(tempfile.gettempdir(), "chatcoder_pytest.db")
    url = str(settings.database_url)
    if url.startswith("sqlite"):
        current = os.path.abspath(url.rsplit("///", 1)[-1])
        if current == os.path.abspath(tmp_path):
            return
        logger.warning("[database] pytest 进程强制改用隔离数据库: %s（原配置: %s）", tmp_path, url)
        settings.database_url = "sqlite+aiosqlite:///" + tmp_path
        return
    raise RuntimeError(
        "测试进程禁止连接非临时数据库（plan-20261023-testdb-guard）："
        "请在 tests/conftest.py 中把 DATABASE_URL 指向临时 SQLite，"
        "或设置 CHATCODER_ALLOW_REAL_DB_FOR_TESTS=1 明确承担风险。"
    )


_force_test_database_if_needed()

engine = create_async_engine(
    settings.database_url,
    echo=settings.debug,
    # 问题3: SQLite 用 pool_pre_ping 无意义（每次取连接多一次 SELECT 1），仅对非 SQLite 启用
    pool_pre_ping=not settings.database_url.startswith("sqlite"),
    connect_args=_connect_args(settings.database_url),
    **_pool_kwargs(settings.database_url),
)


# 普通会话/长 IO 沿用旧版的按需连接；只有审计过生命周期的短读请求进入复用池。
# 未知的新接口默认不在池内，避免等待模型、授权、MCP、WS、子进程时挤占短读配额。
io_engine = engine
if isinstance(engine.pool, AsyncAdaptedQueuePool) and settings.database_url.startswith("sqlite"):
    io_engine = create_async_engine(
        settings.database_url, echo=settings.debug, connect_args=_connect_args(settings.database_url),
        poolclass=NullPool,
    )

if settings.database_url.startswith("sqlite"):
    _wal_enabled = False

    @event.listens_for(engine.sync_engine, "connect")
    def _set_sqlite_pragma(dbapi_conn, conn_record):
        """WAL 提升读并发；连接级 busy_timeout 仅兜底跨进程竞争。"""
        cursor = dbapi_conn.cursor()
        global _wal_enabled
        cursor.execute("PRAGMA busy_timeout=10000")
        if not _wal_enabled:
            cursor.execute("PRAGMA journal_mode=WAL")
            mode = cursor.fetchone()
            _wal_enabled = bool(mode and mode[0].lower() == "wal")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    if io_engine is not engine:
        event.listen(io_engine.sync_engine, "connect", _set_sqlite_pragma)


# plan-206-975：无锁单写者架构（对齐 deepseek-harness）。
# 所有写路径经 WriteEngine 单写线程（唯一物理写者，FIFO 串行，天然无锁）；
# 进程内 asyncio 写锁已删除（_write_lock/_write_locks 移除）。
# async session 仅用于读；busy_timeout 仅作跨进程/旧实例兜底。


def _is_sqlite_lock_error(exc: BaseException) -> bool:
    """只把 SQLite 锁冲突视为可诊断的瞬时竞争。"""
    if not isinstance(exc, OperationalError):
        return False
    message = str(getattr(exc, "orig", None) or exc).lower()
    return "database is locked" in message or "database table is locked" in message


def _is_write_statement(statement) -> bool:
    """识别直接 execute 的 DML/DDL，避免绕过 flush 协调器。"""
    if getattr(statement, "is_dml", False) or getattr(statement, "is_ddl", False):
        return True
    sql = str(statement).lstrip().upper()
    return sql.startswith(("INSERT ", "UPDATE ", "DELETE ", "REPLACE ", "ALTER ", "CREATE ", "DROP "))


class LockedAsyncSession(AsyncSession):
    """关闭隐式 autoflush 的异步会话（仅读；写一律经 WriteEngine）。

    plan-206-975：事务级全局写锁已删除——async 会话不再持有写事务；
    名称保留兼容（async_session_factory 与调用方零改动）。
    """

    async def execute(self, statement, params=None, *, execution_options=None,
                      bind_arguments=None, **kwargs):
        return await super().execute(
            statement, params, execution_options=execution_options,
            bind_arguments=bind_arguments, **kwargs,
        )

    async def flush(self, objects=None) -> None:
        started = time.monotonic()
        try:
            if objects is None:
                await super().flush()
            else:
                await super().flush(objects=objects)
        except Exception:
            try:
                await super().rollback()
            except Exception:
                logger.debug("[db.flush] rollback failed", exc_info=True)
            raise
        finally:
            elapsed = time.monotonic() - started
            if elapsed >= 0.05:
                logger.debug("[db.flush] elapsed=%.3fs", elapsed)

    async def commit(self) -> None:
        started = time.monotonic()
        try:
            await super().commit()
        except Exception:
            try:
                await super().rollback()
            except Exception:
                logger.debug("[db.commit] rollback failed", exc_info=True)
            raise
        finally:
            elapsed = time.monotonic() - started
            if elapsed >= 0.05:
                logger.debug("[db.commit] elapsed=%.3fs", elapsed)

    async def rollback(self) -> None:
        started = time.monotonic()
        try:
            await super().rollback()
        finally:
            elapsed = time.monotonic() - started
            if elapsed >= 0.05:
                logger.debug("[db.rollback] elapsed=%.3fs", elapsed)

    async def close(self) -> None:
        await super().close()


# SQLAlchemy 2.x 的 AsyncSession 不提供 expire_on_rollback 参数；
# 回滚后的 ORM 属性不能作为可靠数据源，业务代码必须使用预先缓存的标量或重新查询。
async_session_factory = async_sessionmaker(
    io_engine,
    autoflush=False,
    expire_on_commit=False,
    class_=LockedAsyncSession,
)


async def db_commit(db: AsyncSession) -> None:
    """统一提交入口。调用方应先显式 flush，且不得跨长 IO 持有脏事务。"""
    await db.commit()


async def rollback_safely(db: AsyncSession) -> None:
    """回滚并清理事务状态；回滚失败不覆盖原始异常。"""
    try:
        await db.rollback()
    except Exception:
        logger.debug("[db.rollback] rollback failed", exc_info=True)


# 跨进程兜底重试的语义：进程内写已被全局写锁串行化，锁冲突理论上只剩
# 「另一进程/旧实例写同一数据库文件」这一种来源，busy_timeout 兜底 + 有限重试。
async def commit_with_retry(db: AsyncSession, retries: int = 3, label: str = "db") -> None:
    """提交当前短事务；锁冲突只做有界等待，跨进程兜底（不再重试 ORM 对象）。"""
    started = time.monotonic()
    try:
        await db_commit(db)
    except Exception as exc:
        if _is_sqlite_lock_error(exc):
            logger.warning(
                "[db.commit.locked] label=%s retries=%d elapsed=%.3fs "
                "(cross-process lock fallback; caller must rebuild the short transaction)",
                label, retries, time.monotonic() - started,
            )
        raise


async def write_tx(operation: Callable[[Session], Any], *, label: str = "db",
                   retries: int = 2) -> Any:
    """短写事务：经 WriteEngine 单写线程执行（plan-206-975 无锁单写者）。

    `operation(sync_session)` 内做同步 add/flush/commit，返回任意值（如落库后需
    广播的事件列表）。因为闭包是同步函数、无法 await，且运行在写引擎专用线程中
    同步执行——事务内无异步 IO（架构保证）；事件循环不被写事务阻塞。
    """
    from app.persistence.write_engine import run_write

    return await run_write(operation, label=label, retries=retries)


async def run_write_locked(operation: Callable[[Session], Any], *, label: str = "db",
                           retries: int = 2) -> Any:
    """经 WriteEngine 单写线程执行（无锁单写者）。

    plan-206-975：进程内写锁已删除——写引擎是唯一物理写者（单连接 + 单 worker
    线程 FIFO 串行），async 侧不再需要任何锁协调。名称保留兼容（所有迁移点
    零改动）。
    """
    from app.persistence.write_engine import run_write

    return await run_write(operation, label=label, retries=retries)


async def orm_add(model_cls, *, label: str | None = None, **fields) -> int:
    """通用写引擎创建（None 字段跳过），返回新行 id。"""
    def _p(s):
        obj = model_cls(**{k: v for k, v in fields.items() if v is not None})
        s.add(obj)
        s.flush()
        oid = obj.id
        s.commit()
        return oid

    return await run_write_locked(_p, label=label or model_cls.__name__)


async def orm_update(model_cls, pk_value: int, *, label: str | None = None, **fields) -> None:
    """通用写引擎更新（None 字段跳过）。"""
    from app.persistence.database import run_write_locked as _r

    def _p(s):
        obj = s.get(model_cls, pk_value)
        if obj is None:
            return
        for k, v in fields.items():
            if v is not None:
                setattr(obj, k, v)
        s.commit()

    await _r(_p, label=label or f"update.{model_cls.__name__}")


async def orm_delete(model_cls, pk_value: int, *, label: str | None = None) -> None:
    """通用写引擎删除（不存在则静默）。"""
    from app.persistence.database import run_write_locked as _r

    def _p(s):
        obj = s.get(model_cls, pk_value)
        if obj is None:
            return
        s.delete(obj)
        s.commit()

    await _r(_p, label=label or f"delete.{model_cls.__name__}")


async def run_write_transaction(
    operation: Callable[[AsyncSession], Awaitable[T]], *,
    label: str = "db",
    retries: int = 3,
) -> T:
    """执行可重放的短写事务，锁失败时重建 Session 和 ORM 状态再重试。

    operation 必须只包含内存组装、显式数据库读写和必要的 flush，禁止包含
    LLM/文件/网络长 IO。这样 rollback 后不会复用已经失效的 ORM 对象。
    flusher / finalizer 等基于独立 session 的异步事务走此函数（其 flush/commit
    由 LockedAsyncSession 的事务级锁保护）。
    """
    from app.persistence.database import async_session_factory

    attempts = max(1, int(retries))
    for attempt in range(attempts):
        started = time.monotonic()
        async with async_session_factory() as db:
            try:
                result = await operation(db)
                await db.flush()
                await db_commit(db)
                if attempt:
                    logger.info("[db.write.retry] label=%s attempts=%d elapsed=%.3fs",
                                label, attempt + 1, time.monotonic() - started)
                return result
            except Exception as exc:
                await rollback_safely(db)
                if not _is_sqlite_lock_error(exc) or attempt >= attempts - 1:
                    raise
                delay = 0.05 * (2 ** attempt)
                logger.warning("[db.write.retry] label=%s attempt=%d delay=%.2fs",
                               label, attempt + 1, delay)
        await asyncio.sleep(delay)
    raise RuntimeError(f"数据库写事务失败: {label}")  # pragma: no cover


_SHORT_READS = {
    "sessions": frozenset({"list_sessions", "get_session", "mention_candidates", "list_side_sessions",
                           "list_subsession_index", "fork_history", "list_compactions"}),
    "suggestions": frozenset({"get_latest_suggestion"}),
    "projects": frozenset({"list_projects", "get_project", "project_stat", "project_read_file",
                            "project_file_search", "project_tree"}),
    "turns": frozenset({"list_turns", "list_turn_changes"}),
    "turn_history": frozenset({"message_page", "message_outline", "search_messages",
                               "list_messages", "full_history", "list_session_subagents"}),
    "turn_activity": frozenset({"get_session_usage", "list_snapshots", "list_tasks",
                                "list_session_artifacts", "list_audit"}),
    "providers": frozenset({"list_providers", "list_models"}),
    "profiles": frozenset({"list_profiles"}),
    "subagents": frozenset({"list_profiles"}),
    "git": frozenset({"status", "diff_stat", "log", "branches", "stashes", "status_all", "repos"}),
}


def _is_short_read(scope: dict) -> bool:
    endpoint = scope.get("endpoint")
    module = getattr(endpoint, "__module__", "").rsplit(".", 1)[-1]
    return (scope.get("method") == "GET"
            and getattr(endpoint, "__name__", "") in _SHORT_READS.get(module, ()))


# SQLite 4 + 12 改为 5 + 11，短读池总上限仍为 16。多个只读面板共享一个名额，
# 不对统计、业务写操作或并发分页开放，也不在应用层等待名额。
_PANEL_SLOT = BoundedSemaphore(1)
_BORROWERS = frozenset({
    ("app.gateway.routers.usage", "usage_records"),
    ("app.gateway.routers.turn_activity", "get_revert_lock"),
    ("app.gateway.routers.collaboration", "session_candidates"),
    ("app.gateway.routers.collaboration", "resources"),
    ("app.gateway.routers.memories", "list_memories"),
    ("app.gateway.routers.memories", "count_memories"),
    ("app.gateway.routers.turns", "get_snapshot"),
    ("app.gateway.routers.skills_mcp", "list_skills"),
    ("app.gateway.routers.skills_mcp", "list_mcp"),
    ("app.gateway.routers.workflows", "get_program"),
    ("app.gateway.routers.workflows", "get_events"),
    ("app.gateway.routers.workflows", "list_session_workflows"),
    ("app.gateway.routers.workflows", "get_drift"),
    ("app.gateway.routers.workflows", "get_drift_diff"),
})


def _borrow_panel_slot(scope: dict) -> bool:
    if io_engine is engine or scope.get("type") != "http" or scope.get("method") != "GET":
        return False
    endpoint = scope.get("endpoint")
    handler = (getattr(endpoint, "__module__", None), getattr(endpoint, "__name__", None))
    return (handler in _BORROWERS
            and engine.pool.checkedout() < engine.pool.size() - 1
            and _PANEL_SLOT.acquire(blocking=False))


async def get_db(connection: HTTPConnection) -> AsyncGenerator[AsyncSession, None]:
    """每次请求独立会话；长 IO、统计与超额面板沿用独立连接。"""
    scope = connection.scope
    short = _is_short_read(scope)
    borrowed = not short and _borrow_panel_slot(scope)
    try:
        bind = engine if short or borrowed else io_engine
        async with async_session_factory(bind=bind) as session:
            try:
                yield session
            except Exception:
                await session.rollback()
                raise
    finally:
        if borrowed:
            _PANEL_SLOT.release()


async def init_db() -> None:
    """v0.3: 启动时创建所有表(MVP 不引入 Alembic)。

    导入所有模型以确保 Base.metadata 注册完整,然后 create_all。
    幂等:已存在的表不会被重建。
    """
    # 触发模型注册(side effect: 注册到 Base.metadata)
    from app.persistence import models  # noqa: F401

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
