"""v0.9: 轻量数据库迁移 — 启动时幂等补列,不引入 Alembic。

策略:
- create_all 已建新表;此模块只负责给旧库的已存在表补新增列。
- SQLite:用 PRAGMA table_info 检测列名。
- PostgreSQL:用 information_schema.columns 检测。
- 每列独立 try/except,失败仅记录 warning,不阻塞启动。
"""
import logging

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.migration_legacy import (
    _cleanup_legacy_notnull_columns,
    _column_exists,
    _table_exists,
)
from app.persistence.migration_legacy import legacy_notnull_defaults as legacy_notnull_defaults
from app.persistence.migration_memory import _memory_origin_not_null, _memory_session_nullable
from app.persistence.schema_catalog import _INDEXES as _INDEXES
from app.persistence.schema_catalog import _ensure_indexes, sqlite_catalog

logger = logging.getLogger(__name__)

# (表名, 列名, DDL 列定义)
# 注意：v2 重构后模型定义与 v1 差异很大，以下迁移覆盖 v1→v2 所有缺失列。
# 团队相关表 (team_agents/teams/agent_templates/session_members/task_edges/decisions)
# 已被 v2 废弃，不再维护迁移。
_MIGRATIONS: list[tuple[str, str, str]] = [
    # plan-20261106-ta3-080：旧会话必须重新授权，不能与新客户端凭据混用。
    ("providers", "ta3_alt_base_urls", "JSON"),
    ("ta3_auth", "auth_version", "INTEGER"),
    ("ta3_auth", "oauth_client_id", "VARCHAR(80)"),
    ("ta3_auth", "issued_at", "VARCHAR(40)"),
    ("ta3_auth", "access_expires_at", "VARCHAR(40)"),
    ("ta3_auth", "session_generation", "INTEGER DEFAULT 0 NOT NULL"),
    # plan-20261103-fork：旧会话保持空值，不回填历史分支。
    ("sessions", "fork_info", "JSON"),
    ("sessions", "fork_snapshot", "JSON"),
    ("sessions", "fork_request_id", "VARCHAR(80)"),
    ("turns", "inherited", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("sessions", "message_revision", "INTEGER DEFAULT 0 NOT NULL"),
    # ========== sessions（v1 缺 project_id / model_id / pinned / fork_parent / worktree / updated_at）==========
    ("sessions", "project_id", "BIGINT"),
    # 侧边会话（子会话）所属主会话 id；旧库缺列时启动迁移补齐，NULL = 普通会话
    ("sessions", "side_parent_id", "BIGINT"),
    ("sessions", "workspace_root", "VARCHAR(512)"),
    ("sessions", "knowledge_base_ids", "JSON"),
    ("sessions", "rules_doc", "VARCHAR(512)"),
    ("sessions", "rules_docs", "JSON"),
    ("sessions", "model_id", "BIGINT"),
    ("sessions", "pinned", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("sessions", "fork_parent_id", "BIGINT"),
    ("sessions", "worktree_path", "VARCHAR(512)"),
    ("sessions", "plan_confirmed", "BOOLEAN DEFAULT 1 NOT NULL"),
    ("sessions", "updated_at", "VARCHAR"),
    # ========== sessions（v2.2 对齐 zcode 3.12：权限模式）==========
    # plan-75-332：语义改为"执行模式"（readonly / plan / agent）。旧值 default /
    # accept_edits 在读取侧归一化为 agent，此处不强制回填，避免改动用户既有数据。
    ("sessions", "permission_mode", "VARCHAR(20) DEFAULT 'default' NOT NULL"),
    # ========== sessions（plan-75-332：权限模式，与执行模式正交）==========
    # ask 询问审批 / auto 自动审批 / full 完全访问
    ("sessions", "approval_mode", "VARCHAR(20) DEFAULT 'ask' NOT NULL"),
    # ========== sessions（v1.1：最后一次 API 真实上下文占用）==========
    ("sessions", "last_prompt_tokens", "INTEGER DEFAULT 0 NOT NULL"),
    ("sessions", "last_usage_at", "VARCHAR(40)"),
    # ========== sessions（v21：主会话上下文摘要持久化）==========
    ("sessions", "shared_context", "JSON"),
    # ========== sessions（v7：置顶时间——"后置顶在上"排序依据）==========
    ("sessions", "pinned_at", "VARCHAR(40)"),
    # plan-156-619 S8：标题来源（auto = AI 归纳 / manual = 用户手改，手改后不再被覆盖）
    ("sessions", "title_source", "VARCHAR(10) DEFAULT 'auto' NOT NULL"),
    # plan-156-620：挂在主会话下的会话种类（side 侧边对话 / sub 执行子会话），回填见 _backfill_side_kind
    ("sessions", "side_kind", "VARCHAR(8)"),
    # plan-20261018-operator-boost：会话级思考深度（操控子会话用最低档；空 = 跟随全局）
    ("sessions", "reasoning_effort", "VARCHAR(20)"),
    # plan-20261018-operator-boost：操作路线类型（desktop 桌面应用 / browser 网页）
    ("desktop_recipes", "scope", "VARCHAR(10) DEFAULT 'desktop' NOT NULL"),
    # ========== projects（plan-282-1441 #5：工作树复用 Project 表）==========
    ("projects", "is_worktree", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("projects", "parent_project_id", "BIGINT"),
    ("projects", "worktree_branch", "VARCHAR(200)"),
    # ========== projects（plan-20261009-ui U1：项目图标 / 颜色）==========
    ("projects", "icon", "VARCHAR(40)"),
    ("projects", "color", "VARCHAR(20)"),
    # ========== db_connections（plan-282-1441 #7：内置 MCP「数据库连接」）==========
    ("db_connections", "project_id", "BIGINT"),
    ("db_connections", "is_active", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("db_connections", "params", "JSON"),
    # ========== exec_policy_rules（v2.2：工具级规则）==========
    ("exec_policy_rules", "tool_name", "VARCHAR(60)"),
    # ========== messages（v1 缺 turn_id）==========
    ("messages", "turn_id", "BIGINT"),
    ("messages", "deleted", "BOOLEAN DEFAULT 0 NOT NULL"),
    # ========== artifacts（v1 缺 git_baseline / files）==========
    ("artifacts", "git_baseline", "VARCHAR(64)"),
    ("artifacts", "files", "JSON"),
    # ========== tasks（v1 缺 turn_id / agent_id / note，assigned_agent_id→agent_id 重命名）==========
    ("tasks", "turn_id", "BIGINT"),
    ("tasks", "agent_id", "BIGINT"),
    # plan-156-619 S6：清单步骤的执行者子会话（sessions.id）；NULL = 主代理自己执行
    ("tasks", "subsession_id", "BIGINT"),
    ("tasks", "note", "VARCHAR(500)"),
    ("tasks", "kind", "VARCHAR(16) DEFAULT 'request' NOT NULL"),
    ("tasks", "depends_on", "JSON"),
    ("tasks", "estimate", "INTEGER"),
    ("tasks", "is_hidden", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("tasks", "needs_review", "BOOLEAN DEFAULT 0 NOT NULL"),
    # ========== audit_logs（v1 表结构不同，v2 缺 session_id / turn_id）==========
    ("audit_logs", "session_id", "BIGINT"),
    ("audit_logs", "turn_id", "BIGINT"),
    # ========== models（v2 新增多模态 / api_format / api_key / reasoning_efforts）==========
    ("models", "is_multimodal", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("models", "api_format", "VARCHAR(20) DEFAULT 'openai'"),
    ("models", "api_key", "VARCHAR(500)"),
    ("models", "reasoning_efforts", "JSON"),
    # ========== models（v16 供应商化：模型挂到 provider 下）==========
    ("models", "provider_id", "BIGINT"),
    # ========== providers（v23 ta3 供应商：登录态）==========
    ("providers", "auth_status", "VARCHAR(20)"),
    ("providers", "account_label", "VARCHAR(120)"),
    # ========== models（v23 ta3 模型：远端元数据 JSON）==========
    ("models", "ta3_meta", "JSON"),
    # ========== models（v24 workbuddy 模型：远端元数据 JSON）==========
    ("models", "workbuddy_meta", "JSON"),
    # ========== models（v25 trae 模型：远端元数据 JSON）==========
    ("models", "trae_meta", "JSON"),
    # ========== models（v26 kiro 模型：服务端 modelId 映射 JSON）==========
    ("models", "kiro_meta", "JSON"),
    # ========== team_agents（v1 遗留表，v2 不再使用，仅保留迁移以防旧表有数据）==========
    ("team_agents", "learned_facts", "JSON"),
    ("team_agents", "skill_ids", "JSON"),
    ("team_agents", "mcp_server_ids", "JSON"),
    # ========== rollback_writes（plan-88：二进制/超限文件只走 checkpoint 恢复）==========
    ("rollback_writes", "binary", "BOOLEAN DEFAULT 0 NOT NULL"),
    # plan-20261019-diff: 超限文本的 diff 展示窗口（全文仍走 checkpoint）
    ("rollback_writes", "diff_before", "TEXT"),
    ("rollback_writes", "diff_after", "TEXT"),
    # plan-89-387: 写盘记录关联工具调用键——同轮同文件多次编辑按 call_key 取本次变更
    ("rollback_writes", "call_key", "VARCHAR(64)"),
    # plan-20261019-toolcard-v2：写盘操作类型（create / modify / delete）与写后内容指纹（sha1）
    ("rollback_writes", "op", "VARCHAR(8)"),
    ("rollback_writes", "before_hash", "VARCHAR(40)"),
    ("rollback_writes", "after_hash", "VARCHAR(40)"),
    # ========== rollback_writes（工作流写入归属：回滚与冲突基线，nullable）==========
    ("rollback_writes", "workflow_run_id", "BIGINT"),
    ("rollback_writes", "attempt_id", "BIGINT"),
    # ========== workflow_nodes（冲突闸门载荷：L4 三栏决定所需的基线 / 当前 / 待写入）==========
    ("workflow_nodes", "conflict_json", "JSON"),
    # ========== turns（plan-644：计划模式字段持久化，多轮迭代需求全集与卡片恢复的数据源）==========
    ("turns", "plan_doc_path", "VARCHAR(512)"),
    ("turns", "plan_status", "VARCHAR(20)"),
    # ========== sessions（目标模式：持久目标与续跑状态）==========
    ("sessions", "goal_text", "VARCHAR(2000)"),
    ("sessions", "goal_status", "VARCHAR(20) DEFAULT 'none' NOT NULL"),
    ("sessions", "goal_turns_used", "INTEGER DEFAULT 0 NOT NULL"),
    ("sessions", "goal_created_at", "VARCHAR(40)"),
    # ========== agents（子代理断点续跑：中断时保存的检查点 messages + 运行参数）==========
    ("agents", "checkpoint_json", "JSON"),
    # ========== agents（工作流运行时：子代理归属的工作流节点，nullable）==========
    ("agents", "workflow_node_id", "BIGINT"),
    # ========== agents（子代理真实执行模式与角色，用于消息流角色徽章回填）==========
    ("agents", "subagent_mode", "VARCHAR(20)"),
    ("agents", "subagent_role", "VARCHAR(20)"),
    ("workflow_tool_calls", "effect_json", "TEXT"),
    ("workflow_runs", "closed_reason", "VARCHAR(32)"),
    # ========== usage_records（plan-152-704：供应商显示名）==========
    ("usage_records", "provider_name", "VARCHAR(120) DEFAULT ''"),
    # plan-20261021-usage-update：调用性能（首字 / 生成耗时）与账号快照
    ("usage_records", "first_token_ms", "INTEGER"),
    ("usage_records", "gen_ms", "INTEGER"),
    ("usage_records", "credential_id", "INTEGER"),
    ("usage_records", "credential_label", "VARCHAR(120) DEFAULT ''"),
    ("usage_records", "credential_hint", "VARCHAR(40) DEFAULT ''"),
    # ========== scheduled_tasks（plan-230-1144 M1.1：调度器落地所需的执行状态列）==========
    ("scheduled_tasks", "enabled", "BOOLEAN DEFAULT 1 NOT NULL"),
    ("scheduled_tasks", "last_run_at", "VARCHAR(40)"),
    ("scheduled_tasks", "next_run_at", "VARCHAR(40)"),
    ("scheduled_tasks", "last_status", "VARCHAR(16)"),
    ("scheduled_tasks", "last_error", "VARCHAR(300)"),
    ("scheduled_tasks", "missed_policy", "VARCHAR(12) DEFAULT 'skip'"),
    # ========== hook_configs（S12 / plan-41-197：提示词注入型钩子）==========
    ("hook_configs", "hook_type", "VARCHAR(20) DEFAULT 'command' NOT NULL"),
    ("hook_configs", "prompt", "VARCHAR(2000)"),
    # ========== memory_entries（plan-230-1144 M4.1：记忆三层化）==========
    ("memory_entries", "scope", "VARCHAR(12) DEFAULT 'session'"),
    ("memory_entries", "project_id", "BIGINT"),
    ("memory_entries", "candidate", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("memory_entries", "expires_at", "VARCHAR(40)"),
    ("memory_entries", "superseded_by", "BIGINT"),
    # ========== memory_entries（plan-548-2276：检索键与来源）==========
    # keywords 存 JSON 数组字符串（如 ["上下文压缩","compaction"]），旧行为 NULL；
    # origin 区分写入通道 manual / extract / compaction，旧行按 manual 处理。
    # keywords 允许 NULL（旧行没这列）；origin 与模型侧口径一致为 NOT NULL DEFAULT 'manual'——
    # SQLite 的 ADD COLUMN 只要求默认值是常量，带 NOT NULL 也能补列、不重建表。
    # plan-156-621 复盘修复：按旧 DDL（可空）加过列的库，由 _memory_origin_not_null 收紧。
    ("memory_entries", "keywords", "TEXT"),
    ("memory_entries", "origin", "VARCHAR(16) DEFAULT 'manual' NOT NULL"),
    # ========== providers（plan-248-1258 M2.3：供应商级代理）==========
    ("providers", "proxy_mode", "VARCHAR(12) DEFAULT 'inherit'"),
    ("providers", "proxy_url", "VARCHAR(255)"),
    # ========== providers（plan-271-1364：凭据取用策略）==========
    # sticky=粘性优先（上次成功的先用）| round_robin=严格按 priority 轮转
    ("providers", "credential_strategy", "VARCHAR(16) DEFAULT 'sticky'"),
    # ========== providers（plan-41-225：供应商手动排序位）==========
    # 用户在模型页左列拖拽调整顺序；0 = 未排序，由 id 兜底保证顺序稳定。
    ("providers", "sort_order", "INTEGER DEFAULT 0"),
    # ========== workbuddy_auth / ta3_auth / trae_auth（plan-248-1258 M2.2：凭据维度）==========
    # 多账号支持：auth 行归属某条 provider_credentials（旧行迁移时挂到首条凭据）。
    ("workbuddy_auth", "credential_id", "BIGINT"),
    ("ta3_auth", "credential_id", "BIGINT"),
    ("trae_auth", "credential_id", "BIGINT"),
    # ========== collaboration（plan-20261213-collab-overhaul → plan-20261213-collab-v2）==========
    ("collaboration_rooms", "pinned", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("collaboration_rooms", "default_mode", "VARCHAR(24) DEFAULT 'relay' NOT NULL"),
    ("collaboration_rooms", "roles_config", "JSON"),
    ("collaboration_rounds", "resources", "JSON"),
    ("collaboration_rounds", "mode", "VARCHAR(24) DEFAULT 'relay' NOT NULL"),
    ("collaboration_rounds", "plan", "JSON"),
    # ========== provider_credentials（plan-290：连续失败计数，达到阈值才冷却）==========
    ("provider_credentials", "fail_count", "INTEGER DEFAULT 0 NOT NULL"),
    # ========== subagent_profiles（plan-330-1648 M2：子代理思考深度档位覆盖）==========
    ("subagent_profiles", "reasoning_effort", "VARCHAR(20)"),
    ("subagent_profiles", "display_name", "VARCHAR(60)"),
    ("subagent_profiles", "execution_mode", "VARCHAR(16)"),
    ("subagent_profiles", "revision", "INTEGER DEFAULT 0 NOT NULL"),
    ("agents", "subagent_profile_id", "BIGINT"),
    ("agents", "subagent_profile_name", "VARCHAR(60)"),
]


async def ensure_message_revision(db: AsyncSession) -> None:
    """plan-20261101-performance：数据库触发器覆盖 ORM、原生 SQL 和回滚恢复等所有改写入口。"""
    if db.bind.dialect.name == "sqlite":
        await db.execute(text("""CREATE TRIGGER IF NOT EXISTS messages_revision_update
            AFTER UPDATE ON messages
            WHEN NEW.content IS NOT OLD.content OR NEW.deleted IS NOT OLD.deleted
              OR NEW.turn_id IS NOT OLD.turn_id OR NEW.thread_id IS NOT OLD.thread_id
            BEGIN UPDATE sessions SET message_revision = message_revision + 1 WHERE id = OLD.session_id; END"""))
        await db.execute(text("""CREATE TRIGGER IF NOT EXISTS messages_revision_delete AFTER DELETE ON messages
            BEGIN UPDATE sessions SET message_revision = message_revision + 1 WHERE id = OLD.session_id; END"""))
    elif db.bind.dialect.name == "postgresql":
        await db.execute(text("""CREATE OR REPLACE FUNCTION chatcoder_message_revision() RETURNS trigger AS $$
            BEGIN UPDATE sessions SET message_revision = message_revision + 1 WHERE id = OLD.session_id;
            RETURN OLD; END; $$ LANGUAGE plpgsql"""))
        await db.execute(text("DROP TRIGGER IF EXISTS messages_revision ON messages"))
        await db.execute(text("""CREATE TRIGGER messages_revision AFTER UPDATE OR DELETE ON messages
            FOR EACH ROW EXECUTE FUNCTION chatcoder_message_revision()"""))
    await db.commit()


async def run_migrations(db: AsyncSession) -> dict:
    """启动时执行,幂等。返回 {"migrated": int, "skipped": int, "errors": int}。"""
    migrated = 0
    skipped = 0
    errors = 0
    catalog = await sqlite_catalog(db)
    for table, column, ddl in _MIGRATIONS:
        try:
            if catalog is not None:
                if table not in catalog or column in catalog[table]:
                    skipped += 1
                    continue
            elif not await _table_exists(db, table) or await _column_exists(db, table, column):
                skipped += 1
                continue
            await db.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
            await db.commit()
            if catalog is not None:
                catalog[table].add(column)
            migrated += 1
            logger.info("迁移: %s.%s 已添加", table, column)
        except Exception as e:
            errors += 1
            logger.warning("迁移失败 %s.%s: %s(非阻塞,该功能可能降级)", table, column, e)
            try:
                await db.rollback()
            except Exception:
                pass
    if db.bind.dialect.name == "postgresql":
        prompt_type = await db.scalar(text(
            "SELECT data_type FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name = 'subagent_profiles' "
            "AND column_name = 'system_prompt'"
        ))
        if prompt_type == "character varying":
            await db.execute(text("ALTER TABLE subagent_profiles ALTER COLUMN system_prompt TYPE TEXT"))
            await db.commit()
    await _ensure_indexes(db)
    # 独立旧表或恢复夹具可能尚未注册消息模块；完整建库时仍严格创建触发器。
    if catalog is None or "messages" in catalog or "sessions" in catalog:
        await ensure_message_revision(db)

    # plan-278-1391: 清理模型已删除、库中仍为 NOT NULL 且无默认值的遗留列。
    # 根因：旧版 sessions.plan_restore_after_turn 为 NOT NULL 无默认值，新代码不带该列
    # 插入 → NOT NULL constraint failed（升级后新建会话/发消息必失败）。
    try:
        await _cleanup_legacy_notnull_columns(db, catalog)
    except Exception as e:
        logger.warning("遗留 NOT NULL 列清理失败(非阻塞): %s", e)
        try:
            await db.rollback()
        except Exception:
            pass

    # plan-537-2256: memory_entries.session_id 改为可空（外键 SET NULL 的前提）。
    try:
        await _memory_session_nullable(db)
    except Exception as e:
        # 行数校验不通过时 helper 已回滚（不丢行）；这里必须显式报错，不能悄悄放过
        logger.error("记忆表 session_id 改可空失败，记忆写入可能仍受 NOT NULL 限制: %s", e,
                     exc_info=True)
        # plan-562-2318 H5：这条迁移失败的影响不只是「记忆写入」——旧库若仍是
        # 「session_id NOT NULL + RESTRICT」，删除会话 / 删除项目会撞外键约束失败，
        # 用户看到的是「点了永久删除但删不掉」。补一条**用户可读**的启动告警：
        # 没有现成的对外诊断通道承载它，走 warning 级日志（控制台 + server.log 均可见）。
        # 删除侧已改为显式 UPDATE 解绑（见 session_service.purge_session_children），
        # 该告警只提示"可能"受影响，不代表删除一定失败。
        logger.warning(
            "启动警告：记忆表（memory_entries）的会话关联可能仍受 NOT NULL / RESTRICT 限制，"
            "删除会话或删除项目可能失败。可重启应用让迁移重试，或备份数据后重建记忆表。"
        )
        try:
            await db.rollback()
        except Exception:
            pass

    # plan-156-621 复盘修复: memory_entries.origin 收紧为 NOT NULL DEFAULT 'manual'（幂等）。
    # 旧 DDL 只加过可空列，与模型侧隐式 NOT NULL 不一致；按旧 DDL 建过表的库在这里对齐。
    # 放在 _memory_session_nullable 之后：那张表可能刚被重建过，此处再读到的就是最新 DDL。
    try:
        await _memory_origin_not_null(db)
    except Exception as e:
        # 非阻塞：origin 读取侧本就有 `or "manual"` 兜底，收紧失败不影响记忆读写，
        # 但必须留下可诊断的日志（重启会重试）。
        logger.warning("memory_entries.origin 收紧为 NOT NULL 失败(非阻塞，重启重试): %s", e,
                       exc_info=True)
        try:
            await db.rollback()
        except Exception:
            pass

    # plan-156-620: 数据迁移 -- 回填子会话种类（幂等，只处理 side_kind 为空的行）
    try:
        await _backfill_side_kind(db)
    except Exception as e:
        # plan-156-621：回填失败不阻塞启动，但必须让人看得见——回填不到位的存量会话
        # 会被 list_children / _require_subsession 直接当成「不存在」，用户无法操作。
        logger.error("子会话种类回填失败：存量执行子会话将无法操作，重启或手动修复后重试: %s", e,
                     exc_info=True)
        try:
            await db.rollback()
        except Exception:
            pass

    # plan-156-624: 数据迁移 -- 旧执行模式名回填为 agent（幂等，只改 default/accept_edits）
    try:
        await _backfill_legacy_permission_mode(db)
    except Exception as e:
        logger.warning("执行模式回填失败(非阻塞，读取侧仍会归一化): %s", e)
        try:
            await db.rollback()
        except Exception:
            pass

    # v6.0: 数据迁移 -- 升级核心角色模板提示词（幂等，仅旧版才升级）
    try:
        await _upgrade_template_prompts(db)
    except Exception as e:
        logger.warning("模板提示词升级失败(非阻塞): %s", e)
        try:
            await db.rollback()
        except Exception:
            pass

    # v16: 数据迁移 -- 存量模型按 (base_url, api_key, api_format) 归组生成供应商
    try:
        await _group_models_into_providers(db)
    except Exception as e:
        logger.warning("模型归组迁移失败(非阻塞): %s", e)
        try:
            await db.rollback()
        except Exception:
            pass

    # plan-248-1258 M2.1: 数据迁移 -- 供应商单 api_key 拆入首条凭据（幂等）
    try:
        await _migrate_provider_credentials(db)
    except Exception as e:
        logger.warning("供应商凭据迁移失败(非阻塞): %s", e)
        try:
            await db.rollback()
        except Exception:
            pass

    if catalog is None or "providers" in catalog:
        await _migrate_ta3_080(db)

    if migrated:
        logger.info("数据库迁移完成: 新增 %d 列, 跳过 %d, 失败 %d", migrated, skipped, errors)
    return {"migrated": migrated, "skipped": skipped, "errors": errors}


async def _migrate_ta3_080(db: AsyncSession) -> None:
    """plan-20261106-ta3-080：仅失效旧鉴权，保留模型主键和历史会话绑定。"""
    from sqlalchemy import update
    from app.auth.ta3.endpoints import AUTH_VERSION, DEFAULT_TA3_API_BASE, DEFAULT_ALT_BASES, LEGACY_API_BASE
    from app.persistence.models.model_reg import Provider, Model, ProviderCredential
    from app.persistence.models.ta3_auth import Ta3Auth

    providers = (await db.execute(select(Provider).where(Provider.api_format == "ta3"))).scalars().all()
    for provider in providers:
        if not provider.base_url or provider.base_url.rstrip("/") == LEGACY_API_BASE:
            provider.base_url = DEFAULT_TA3_API_BASE
            if provider.ta3_alt_base_urls is None:
                provider.ta3_alt_base_urls = list(DEFAULT_ALT_BASES)
        elif provider.ta3_alt_base_urls is None:
            provider.ta3_alt_base_urls = list(DEFAULT_ALT_BASES) if provider.base_url.rstrip("/") == DEFAULT_TA3_API_BASE else []
        rows = (await db.execute(select(Ta3Auth).where(Ta3Auth.provider_id == provider.id))).scalars().all()
        legacy = [r for r in rows if (r.auth_version or 0) < AUTH_VERSION]
        if not legacy:
            continue
        for row in legacy:
            row.access_token = row.refresh_token = None
            row.catalog = None
            row.auth_version = AUTH_VERSION
            row.oauth_client_id = "ta3-desktop"
            row.session_generation = (row.session_generation or 0) + 1
            row.issued_at = row.access_expires_at = None
        provider.auth_status = "login_required"
        await db.execute(update(Model).where(Model.provider_id == provider.id).values(api_key=None))
        credentials = (await db.execute(select(ProviderCredential).where(ProviderCredential.provider_id == provider.id))).scalars().all()
        for cred in credentials:
            if (cred.extra or {}).get("kind") == "ta3_account" or cred.id in {r.credential_id for r in legacy}:
                cred.status = "error"
                cred.last_error = "TA3 登录方式已升级，请重新网页登录"
                cred.cooldown_until = None
    await db.commit()


# 侧边对话创建时的固定占位标题（sessions.create_side_session），回填据此识别存量侧边对话
_SIDE_SESSION_PLACEHOLDER_TITLE = "侧边会话"


async def _backfill_side_kind(db: AsyncSession) -> int:
    """plan-156-620：为存量挂靠会话补 side_kind。

    字段上线前两类会话无法区分；侧边对话的标题恒为固定占位（标 named 不参与归纳），
    执行子会话的标题是任务名——按此判定，其余兜底为侧边对话（宁可留在右侧，也不误入左栏）。

    plan-156-621：用户重命名过的侧边对话也会脱离占位标题（rename 端点置 title_source='manual'），
    只按标题判定会把它误判成执行子会话，从右侧面板消失却出现在左栏。因此 manual 一律兜底为 side。
    """
    from app.core.enums import SideKind

    if not await _column_exists(db, "sessions", "side_kind"):
        return 0
    res_sub = await db.execute(text(
        "UPDATE sessions SET side_kind = :sub "
        "WHERE side_parent_id IS NOT NULL AND side_kind IS NULL "
        "AND title IS NOT NULL AND title <> :placeholder "
        "AND COALESCE(title_source, 'auto') <> 'manual'"
    ), {"sub": SideKind.SUB.value, "placeholder": _SIDE_SESSION_PLACEHOLDER_TITLE})
    res_side = await db.execute(text(
        "UPDATE sessions SET side_kind = :side "
        "WHERE side_parent_id IS NOT NULL AND side_kind IS NULL"
    ), {"side": SideKind.SIDE.value})
    await db.commit()
    as_sub = int(res_sub.rowcount or 0)
    as_side = int(res_side.rowcount or 0)
    if as_sub or as_side:
        logger.info("子会话种类回填完成：sub=%s side=%s", as_sub, as_side)
    return as_sub + as_side


async def _backfill_legacy_permission_mode(db: AsyncSession) -> int:
    """plan-156-624：把历史上保存的旧执行模式名回填为 agent。

    旧名 default / accept_edits 与 agent 能力完全相同（读取侧早已归一化），但库里留着
    旧值会让「子会话工具可用的模式」在统计与设置页上口径不一致，升级用户看起来像
    "还需要手动改模式"。只迁移这两个旧名，用户显式选择的 readonly / plan / workflow 不动。
    """
    if not await _column_exists(db, "sessions", "permission_mode"):
        return 0
    res = await db.execute(text(
        "UPDATE sessions SET permission_mode = 'agent' "
        "WHERE permission_mode IN ('default', 'accept_edits')"
    ))
    await db.commit()
    count = int(res.rowcount or 0)
    if count:
        logger.info("执行模式回填完成：%s 个会话由旧名迁到 agent", count)
    return count


async def _upgrade_template_prompts(db: AsyncSession) -> int:
    """v6.0: 幂等升级核心角色模板的 system_prompt（仅当仍是旧版简略文本时）。

    按 role 匹配 LEGACY_ROLE_PROMPTS 快照，只有完全一致才升级为 CORE_ROLE_PROMPTS，
    避免覆盖用户已自定义的提示词。
    """
    # v3：AgentTemplate 模型已移除（团队概念废弃），无模板可升级，直接返回。
    return 0


async def _group_models_into_providers(db: AsyncSession) -> int:
    """v16: 幂等归组——把带 base_url/api_key 且未挂供应商的存量模型，
    按 (base_url, api_key, api_format) 分组生成 Provider 记录并回填 provider_id。
    供应商名取 base_url 主机名（去端口），空 base_url 的模型跳过。
    """
    from urllib.parse import urlparse

    from app.persistence.models.model_reg import Model, Provider

    if not await _table_exists(db, "providers"):
        return 0
    if not await _column_exists(db, "models", "provider_id"):
        return 0

    rows = (await db.execute(
        select(Model).where(Model.provider_id.is_(None))
    )).scalars().all()
    if not rows:
        return 0

    # 已有供应商按 (base_url, api_key, api_format) 建索引，避免重复创建
    existing = (await db.execute(select(Provider))).scalars().all()
    index: dict[tuple, Provider] = {}
    for p in existing:
        index[(p.base_url or "", p.api_key or "", p.api_format or "openai")] = p

    grouped = 0
    for m in rows:
        if not (m.base_url or m.api_key):
            continue  # 无连接信息的模型保持独立
        key = (m.base_url or "", m.api_key or "", getattr(m, "api_format", None) or "openai")
        provider = index.get(key)
        if provider is None:
            host = urlparse(m.base_url).hostname if m.base_url else None
            name = host or "自定义供应商"
            # 同名供应商（不同 key）加序号区分
            existing_names = {p.name for p in index.values()}
            base_name, i = name, 2
            while name in existing_names:
                name = f"{base_name}-{i}"
                i += 1
            provider = Provider(
                tenant_id=1, name=name, base_url=m.base_url,
                api_key=m.api_key, api_format=key[2], is_active=True,
            )
            db.add(provider)
            await db.flush()
            index[key] = provider
            logger.info("迁移: 创建供应商 %s (%s)", provider.name, provider.base_url)
        m.provider_id = provider.id
        grouped += 1
    await db.commit()
    if grouped:
        logger.info("迁移: %d 个存量模型已归组到供应商", grouped)
    return grouped


async def _migrate_provider_credentials(db: AsyncSession) -> int:
    """plan-248-1258 M2.1: 幂等迁移——把 providers 的单 api_key 拆入 provider_credentials。

    规则：
    - 已有凭据的供应商跳过（不重复拆）；
    - 无 api_key 的供应商（如未登录的 workbuddy/ta3/trae）也建一条空凭据占位，
      以便 UI 与轮询逻辑有统一入口（api_key 为空、status=disabled）；
    - OAuth 类 auth 表旧行（credential_id 为空）挂到该供应商的首条凭据上。
    """
    from app.persistence.models.model_reg import Provider, ProviderCredential

    if not await _table_exists(db, "provider_credentials"):
        return 0

    providers = (await db.execute(select(Provider))).scalars().all()
    if not providers:
        return 0

    existing = (await db.execute(select(ProviderCredential.provider_id))).scalars().all()
    has_cred = set(existing)
    created = 0
    first_cred_by_provider: dict[int, int] = {}
    for p in providers:
        if p.id in has_cred:
            continue
        cred = ProviderCredential(
            provider_id=p.id,
            label="默认凭据",
            api_key=p.api_key,
            priority=0,
            is_active=True,
            status="ok" if p.api_key else "disabled",
        )
        db.add(cred)
        await db.flush()
        first_cred_by_provider[p.id] = cred.id
        created += 1
    if first_cred_by_provider:
        # 旧 OAuth auth 行挂到首条凭据（后续多账号登录会写各自的 credential_id）
        for table in ("workbuddy_auth", "ta3_auth", "trae_auth", "kiro_auth"):
            if not await _table_exists(db, table):
                continue
            for pid, cid in first_cred_by_provider.items():
                await db.execute(
                    text(
                        f"UPDATE {table} SET credential_id = :cid "
                        "WHERE provider_id = :pid AND (credential_id IS NULL)"
                    ),
                    {"cid": cid, "pid": pid},
                )
    await db.commit()
    if created:
        logger.info("迁移: 为 %d 个供应商创建首条凭据", created)
    return created
