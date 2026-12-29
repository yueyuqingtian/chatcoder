"""plan-20261216：每轮迁移一次读取 SQL 元数据，旧 SQLite 仍可回退。"""
import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)


async def sqlite_catalog(db: AsyncSession) -> dict[str, set[str]] | None:
    if db.bind.dialect.name != "sqlite":
        return None
    catalog = {"__indexes__": set()}
    try:
        rows = await db.execute(text(
            "SELECT m.name,p.name FROM sqlite_master m JOIN pragma_table_info(m.name) p "
            "WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'"
        ))
        for table, column in rows:
            catalog.setdefault(table, set()).add(column)
        catalog["__indexes__"].update(await db.scalars(text("SELECT name FROM sqlite_master WHERE type='index'")))
        return catalog
    except Exception:
        logger.warning("读取迁移快照失败，回退到逐列检查", exc_info=True)
        return None


async def _table_exists(db, table):
    return await db.scalar(text("SELECT 1 FROM information_schema.tables WHERE table_name=:t AND table_schema=current_schema()")
                           if db.bind.dialect.name == "postgresql" else
                           text("SELECT 1 FROM sqlite_master WHERE type='table' AND name=:t"), {"t": table})


# Rust HOT 的只读卡片索引；只在有完整源列的 SQLite 创建。旧版已建库不会重复建同类索引。
_CARD_SQLITE = {
    "idx_rs_audit_session": frozenset({"session_id", "id"}),
    "idx_rs_suggestion_pending": frozenset({"session_id", "id", "status"}),
}


_INDEXES: list[tuple[str, str, str]] = [
    ("idx_rs_audit_session", "audit_logs", "session_id,id DESC"),
    ("idx_rs_suggestion_pending", "task_suggestions", "session_id,id DESC"),
    ("ix_message_usage_scope", "messages", "session_id, thread_id, deleted, msg_type"),
    ("ix_messages_tool_calls", "messages", "session_id, thread_id, deleted, msg_type, turn_id"),
    ("ix_messages_outline", "messages", "session_id, thread_id, deleted, sender_type, id"),
    ("ix_sessions_project_status", "sessions", "project_id, status, side_parent_id, updated_at"),
    ("ix_sessions_children", "sessions", "side_parent_id, side_kind"),
    ("ix_sessions_archived_main", "sessions", "status, pinned DESC, pinned_at DESC, updated_at DESC"),
    ("ix_turns_session_status", "turns", "session_id, status, id"),
    ("ix_tasks_session_turn", "tasks", "session_id, turn_id, status"),
    ("ix_agents_session_turn", "agents", "session_id, turn_id, status"),
    ("ix_rollback_writes_session_turn", "rollback_writes", "session_id, turn_id, id"),
    ("ix_turn_snapshots_session", "turn_snapshots", "session_id, id"),
    ("ix_memory_entries_project", "memory_entries", "project_id, session_id"),
    # 与原生热索引共用名称和排序，避免两种服务重开同一 SQLite 库时重复建索引。
    ("idx_rs_sessions_activity", "messages", "session_id, deleted, created_at DESC"),
    ("idx_messages_window", "messages", "session_id, thread_id, deleted, id"),
    # plan-20261021-usage-update：调用记录表按时间倒序分页，数万行时没有索引会每页全表排序
    ("ix_usage_records_created_at", "usage_records", "created_at"),
    # plan-771-3177：浏览器书签与历史查询索引
    ("ix_browser_bookmarks_url", "browser_bookmarks", "url"),
    ("ix_browser_bookmarks_folder", "browser_bookmarks", "folder"),
    ("ix_browser_history_last_visited_at", "browser_history", "last_visited_at"),
]


async def _ensure_indexes(db: AsyncSession) -> None:
    catalog = await sqlite_catalog(db)
    for name, table, columns in _INDEXES:
        try:
            if name in _CARD_SQLITE and (
                catalog is None or not _CARD_SQLITE[name] <= catalog.get(table, set())
            ):
                continue
            if name == "idx_rs_sessions_activity" and (
                catalog is None or not {"session_id", "deleted", "created_at"} <= catalog.get(table, set())
            ):
                # 不在其他数据库或尚未完成消息表升级的旧库上发起 DDL。
                continue
            if catalog is not None:
                if table not in catalog or name in catalog["__indexes__"]:
                    continue
            elif not await _table_exists(db, table):
                continue
            predicate = ""
            if name == "idx_rs_suggestion_pending":
                predicate = " WHERE status IN ('pending','accepting')"
            elif name == "ix_messages_tool_calls":
                # 与原生端局部索引定义逐字对齐。旧消息表尚未升级时跳过，其他数据库行为不变。
                required = {"session_id", "thread_id", "turn_id", "id", "msg_type", "deleted"}
                if catalog is None or not required <= catalog.get(table, set()):
                    continue
                predicate = " WHERE msg_type='tool_call' AND deleted IS 0"
            elif name == "ix_sessions_archived_main":
                # 活动会话会频繁更新 updated_at，归档分支才维护排序索引。
                if catalog is None:
                    continue
                predicate = " WHERE status='archived' AND side_parent_id IS NULL"
            space = "" if name in _CARD_SQLITE else " "
            await db.execute(text(f"CREATE INDEX IF NOT EXISTS {name} ON {table}{space}({columns}){predicate}"))
            await db.commit()
        except Exception as e:
            logger.warning("迁移: 索引 %s 创建失败(非阻塞): %s", name, e)
            try:
                await db.rollback()
            except Exception:
                pass
