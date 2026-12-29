"""记忆表历史兼容：保留恢复、行数复核与重建现有语义。"""
import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.persistence.migration_legacy import _legacy_column_meta, _table_exists

logger = logging.getLogger("app.persistence.migrations")

_MEMORY_TABLE = "memory_entries"
_MEMORY_TMP_TABLE = "memory_entries__nullable_tmp"


def _retarget_index_sql(sql: str, source_table: str) -> str:
    """把索引 DDL 里的表名换回主表（从临时表上取到的 DDL 指向旧表名）。"""
    import re

    return re.sub(
        rf'(?is)(\bON\s+)["`\[]?{re.escape(source_table)}["`\]]?',
        '\\1"memory_entries"', sql, count=1,
    )


async def _replay_memory_indexes(
    db: AsyncSession, index_rows, *, source_table: str | None = None,
) -> None:
    """重放 memory_entries 的索引 DDL。

    索引可能已随建表/换名自动重建、与当前结构等价，单条失败一律忽略；
    `source_table` 非空时把 DDL 里的表名换回主表（恢复分支从临时表上取 DDL）。
    """
    for (idx_sql,) in index_rows:
        stmt = str(idx_sql)
        if source_table:
            stmt = _retarget_index_sql(stmt, source_table)
        try:
            await db.execute(text(stmt))
        except Exception:  # noqa: BLE001 — 索引重放不是数据完整性的一环
            pass


async def _restore_memory_entries_from_tmp(db: AsyncSession) -> bool:
    """plan-549-2281：从「重建中断」的半态恢复 memory_entries。

    `_memory_session_nullable` 的 SQLite 重建路径是「建临时表 → 拷贝 → DROP 主表 → RENAME」
    四步。若在 DROP 之后、RENAME 之前崩溃（进程被杀 / 断电），主表已不存在而临时表持有
    全部数据；旧实现在 `_table_exists` 上直接 return False，临时表既不恢复也不清理——
    用户的记忆库等于静默丢掉，而且下一轮启动仍然读不到。

    这里在存在性判定之前先把临时表接回主表并重放它的索引。幂等：主表存在或临时表
    不存在时什么都不做（返回 False）。
    """
    if not settings.database_url.startswith("sqlite"):
        return False
    try:
        if await _table_exists(db, _MEMORY_TABLE):
            return False  # 主表在，无需恢复（也避免盖掉正常数据）
        if not await _table_exists(db, _MEMORY_TMP_TABLE):
            return False
        index_rows = (await db.execute(text(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=:t AND sql IS NOT NULL"
        ), {"t": _MEMORY_TMP_TABLE})).fetchall()
        await db.execute(text(f'ALTER TABLE "{_MEMORY_TMP_TABLE}" RENAME TO "{_MEMORY_TABLE}"'))
        await db.commit()
        await _replay_memory_indexes(db, index_rows, source_table=_MEMORY_TMP_TABLE)
        await db.commit()
    except Exception as e:  # noqa: BLE001
        try:
            await db.rollback()
        except Exception:
            pass
        logger.warning("迁移: memory_entries 半态恢复失败(非阻塞): %s", e)
        return False
    logger.warning(
        "迁移: 检出记忆表重建中断的半态——已将临时表 %s 恢复为 %s 并重放索引（%d 条索引 DDL）",
        _MEMORY_TMP_TABLE, _MEMORY_TABLE, len(index_rows),
    )
    return True


async def _memory_session_nullable(db: AsyncSession) -> bool:
    """plan-537-2256：去掉 memory_entries.session_id 的 NOT NULL（幂等）。

    记忆的 session_id 只是「创建来源」，project/global 记忆是跨会话资产——
    来源会话被永久删除时只应解除关联（外键 ON DELETE SET NULL），行本身必须保留。
    SET NULL 的前提是列可空 + 外键带 ON DELETE 动作，而旧库两者都没有：
    旧 DDL 是 `session_id BIGINT NOT NULL` + 表级 `FOREIGN KEY(...) REFERENCES sessions (id)`
    （RESTRICT），直接删会话会因跨层记忆仍引用而被拒。SQLite 不支持事后改列/改外键，
    故按「建新表 → 复制数据 → 换名 → 重放索引」重建，并在改写 DDL 时同时
    去掉 NOT NULL、补上 ON DELETE SET NULL。非 SQLite 走 ALTER + 重建约束，失败只记 warning。
    """
    import re

    # plan-549-2281：先尝试从「重建中断」的半态恢复（见 _restore_memory_entries_from_tmp）。
    # 必须在 _table_exists 判定之前：半态下主表已不存在，旧实现在这里直接 return False，
    # 临时表里的全部记忆既不恢复也不清理。
    await _restore_memory_entries_from_tmp(db)

    if not await _table_exists(db, "memory_entries"):
        return False
    meta = await _legacy_column_meta(db, "memory_entries")
    target = next((m for m in meta if m[0] == "session_id"), None)
    if target is None or not target[2]:
        return False  # 列不存在或已可空：什么也不做（幂等）

    if not settings.database_url.startswith("sqlite"):
        try:
            await db.execute(text(
                "ALTER TABLE memory_entries ALTER COLUMN session_id DROP NOT NULL"))
            await db.commit()
            logger.info("迁移: memory_entries.session_id 已改为可空")
        except Exception as e:
            logger.warning("迁移: memory_entries.session_id 改可空失败(非阻塞): %s", e)
            try:
                await db.rollback()
            except Exception:
                pass
            return False
        # 外键若仍是 RESTRICT，删会话会被跨层记忆挡住——尽力改成 SET NULL
        try:
            names = [r[0] for r in (await db.execute(text(
                "SELECT constraint_name FROM information_schema.table_constraints "
                "WHERE table_name='memory_entries' AND constraint_type='FOREIGN KEY'"
            ))).fetchall()]
            for name in names:
                cols = [r[0] for r in (await db.execute(text(
                    "SELECT column_name FROM information_schema.key_column_usage "
                    "WHERE table_name='memory_entries' AND constraint_name=:n"
                ), {"n": name})).fetchall()]
                if cols != ["session_id"]:
                    continue
                await db.execute(text(f'ALTER TABLE memory_entries DROP CONSTRAINT "{name}"'))
                await db.execute(text(
                    f'ALTER TABLE memory_entries ADD CONSTRAINT "{name}" '
                    "FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE SET NULL"))
            await db.commit()
        except Exception as e:
            logger.warning("迁移: memory_entries 外键改 SET NULL 失败(非阻塞): %s", e)
            try:
                await db.rollback()
            except Exception:
                pass
        return True

    rows = (await db.execute(text(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_entries'"
    ))).fetchall()
    create_sql = str(rows[0][0] or "") if rows else ""
    if not create_sql:
        return False

    # 1) session_id 列定义：去 NOT NULL；若外键写在该列内（REFERENCES）则补 ON DELETE SET NULL
    pattern = re.compile(r'(?is)(["`\[]?session_id["`\]]?\s+)([^,)]*)')

    def _fix_column(m: "re.Match") -> str:
        body = re.sub(r"(?is)\s+NOT\s+NULL", "", m.group(2))
        if "references" in body.lower() and "on delete" not in body.lower():
            body = re.sub(
                r"(?is)(references\s+[\"`\[]?sessions[\"`\]]?\s*\([^)]*\))",
                r"\1 ON DELETE SET NULL", body, count=1,
            )
        return m.group(1) + body

    rewritten, n = pattern.subn(_fix_column, create_sql, count=1)
    if n == 0:
        logger.warning("迁移: 未能定位 memory_entries.session_id 列定义，跳过改可空")
        return False

    # 2) 表级外键约束：FOREIGN KEY(session_id) REFERENCES sessions (id) → 补 ON DELETE SET NULL
    fk_pattern = re.compile(
        r'(?is)(FOREIGN\s+KEY\s*\(\s*["`\[]?session_id["`\]]?\s*\)\s*'
        r'REFERENCES\s+["`\[]?sessions["`\]]?\s*\([^)]*\))(\s+ON\s+DELETE\s+\w+)?'
    )

    def _fix_fk(m: "re.Match") -> str:
        return m.group(1) + " ON DELETE SET NULL"

    rewritten = fk_pattern.sub(_fix_fk, rewritten, count=1)

    before = int((await db.execute(text("SELECT count(*) FROM memory_entries"))).scalar() or 0)
    tmp = _MEMORY_TMP_TABLE
    tmp_sql = re.sub(
        r'(?is)^\s*CREATE\s+TABLE\s+["`\[]?memory_entries["`\]]?',
        f'CREATE TABLE "{tmp}"', rewritten, count=1,
    )
    # DROP TABLE 会连带删索引，重建后重放
    index_rows = (await db.execute(text(
        "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='memory_entries' AND sql IS NOT NULL"
    ))).fetchall()
    try:
        await db.execute(text(f'DROP TABLE IF EXISTS "{tmp}"'))
        await db.execute(text(tmp_sql))
        await db.execute(text(f'INSERT INTO "{tmp}" SELECT * FROM "memory_entries"'))
        after = int((await db.execute(text(f'SELECT count(*) FROM "{tmp}"'))).scalar() or 0)
        if after != before:
            # 绝不静默丢行：回滚后抛出，由调用方显式报错
            raise RuntimeError(f"记忆表重建前后行数不一致：{before} → {after}")
        await db.execute(text('DROP TABLE "memory_entries"'))
        await db.execute(text(f'ALTER TABLE "{tmp}" RENAME TO "memory_entries"'))
        await _replay_memory_indexes(db, index_rows)
        await db.commit()
    except Exception:
        try:
            await db.rollback()
        except Exception:
            pass
        raise
    logger.info("迁移: memory_entries 已重建，session_id 允许为空（%d 行）", before)
    return True


async def _memory_origin_not_null(db: AsyncSession) -> bool:
    """plan-156-621 复盘修复：把 memory_entries.origin 收紧为 NOT NULL DEFAULT 'manual'（幂等）。

    模型侧 `origin: Mapped[str]` 一直是隐式 NOT NULL，而迁移只加过可空的
    `VARCHAR(16) DEFAULT 'manual'`：新建库由 create_all 建成 NOT NULL，升级库却是可空，
    两份 schema 不一致，不经 ORM 的直插会落下 NULL（读取侧靠 `or "manual"` 兜底才没暴露）。

    顺序固定为「先回填、后收紧」，绝不丢行：NULL 行一律回填成 'manual'，再做约束检查。
    SQLite 不支持 ALTER COLUMN SET NOT NULL，按 `_memory_session_nullable` 同一套四步协议
    重建（建临时表 → 拷数据 → 行数校验 → DROP + RENAME → 重放索引）；行数不一致立即回滚
    并抛出，由调用方显式报错。列不存在、或已是 NOT NULL 时什么都不做。
    """
    import re

    # 上一次重建若在 DROP 之后中断，先把临时表接回主表（与 session_id 改可空共用同一自救逻辑）
    await _restore_memory_entries_from_tmp(db)

    if not await _table_exists(db, _MEMORY_TABLE):
        return False
    meta = await _legacy_column_meta(db, _MEMORY_TABLE)
    target = next((m for m in meta if m[0] == "origin"), None)
    if target is None or target[2]:
        # 列不存在（由 _MIGRATIONS 补，补的时候已带 NOT NULL）或已收紧：幂等返回
        return False

    if not settings.database_url.startswith("sqlite"):
        try:
            await db.execute(text(
                "UPDATE memory_entries SET origin = 'manual' WHERE origin IS NULL"))
            await db.execute(text(
                "ALTER TABLE memory_entries ALTER COLUMN origin SET DEFAULT 'manual'"))
            await db.execute(text(
                "ALTER TABLE memory_entries ALTER COLUMN origin SET NOT NULL"))
            await db.commit()
            logger.info("迁移: memory_entries.origin 已收紧为 NOT NULL DEFAULT 'manual'")
        except Exception as e:
            logger.warning("迁移: memory_entries.origin 收紧失败(非阻塞): %s", e)
            try:
                await db.rollback()
            except Exception:
                pass
            return False
        return True

    rows = (await db.execute(text(
        f"SELECT sql FROM sqlite_master WHERE type='table' AND name='{_MEMORY_TABLE}'"
    ))).fetchall()
    create_sql = str(rows[0][0] or "") if rows else ""
    if not create_sql:
        return False

    # 1) 定位 origin 列定义并补 NOT NULL（缺 DEFAULT 时一并补上）。
    # 模式里用 (?:\([^)]*\)|[^,()])* 才能整体跳过 VARCHAR(16) 这类带括号的类型，
    # 既有的 session_id 改写只用 [^,)]* 是因为它是无括号的 BIGINT。
    pattern = re.compile(r'(?is)(["`\[]?origin["`\]]?\s+)((?:\([^)]*\)|[^,()])*)')

    def _fix_column(m: "re.Match") -> str:
        body = m.group(2)
        if not re.search(r"(?is)\bdefault\b", body):
            body = f"{body} DEFAULT 'manual'"
        if not re.search(r"(?is)\bnot\s+null\b", body):
            body = f"{body} NOT NULL"
        return m.group(1) + body

    rewritten, n = pattern.subn(_fix_column, create_sql, count=1)
    if n == 0:
        logger.warning("迁移: 未能定位 memory_entries.origin 列定义，跳过收紧约束")
        return False

    before = int((await db.execute(text(f"SELECT count(*) FROM {_MEMORY_TABLE}"))).scalar() or 0)
    tmp = _MEMORY_TMP_TABLE
    tmp_sql = re.sub(
        rf'(?is)^\s*CREATE\s+TABLE\s+["`\[]?{_MEMORY_TABLE}["`\]]?',
        f'CREATE TABLE "{tmp}"', rewritten, count=1,
    )
    # DROP TABLE 会连带删索引，重建后重放
    index_rows = (await db.execute(text(
        f"SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='{_MEMORY_TABLE}' "
        "AND sql IS NOT NULL"
    ))).fetchall()
    try:
        await db.execute(text(f'DROP TABLE IF EXISTS "{tmp}"'))
        await db.execute(text(
            f"UPDATE {_MEMORY_TABLE} SET origin = 'manual' WHERE origin IS NULL"))
        await db.execute(text(tmp_sql))
        await db.execute(text(f'INSERT INTO "{tmp}" SELECT * FROM "{_MEMORY_TABLE}"'))
        after = int((await db.execute(text(f'SELECT count(*) FROM "{tmp}"'))).scalar() or 0)
        if after != before:
            # 绝不静默丢行：回滚后抛出，由调用方显式报错
            raise RuntimeError(f"记忆表重建前后行数不一致：{before} → {after}")
        await db.execute(text(f'DROP TABLE "{_MEMORY_TABLE}"'))
        await db.execute(text(f'ALTER TABLE "{tmp}" RENAME TO "{_MEMORY_TABLE}"'))
        await _replay_memory_indexes(db, index_rows)
        await db.commit()
    except Exception:
        try:
            await db.rollback()
        except Exception:
            pass
        raise
    logger.info("迁移: memory_entries.origin 已收紧为 NOT NULL DEFAULT 'manual'（%d 行）", before)
    return True
