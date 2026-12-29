"""会话 CRUD（v2：项目下多会话，支持 fork/重命名/置顶/归档）。

plan-206-975：写操作经 WriteEngine 单写线程（无锁单写者）；读保留 async 会话。
写函数返回标量（id/title/status 等），不返回跨层 ORM 对象。
"""
import logging
from dataclasses import dataclass

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Message, Session
from app.persistence.models.turn import Turn
from app.persistence.models.workflow import WorkflowRun
# 保留历史服务入口；事务编排和磁盘清理各自维护，不反向依赖本模块。
from .session_assets import (
    _CHECKPOINT_PRUNE_LEVELS as _CHECKPOINT_PRUNE_LEVELS,
    _CHUNK as _CHUNK,
    _FILE_ID_RE as _FILE_ID_RE,
    _IO_CONCURRENCY as _IO_CONCURRENCY,
    _UPLOAD_REF_CHUNK as _UPLOAD_REF_CHUNK,
    _attachment_ids as _attachment_ids,
    _checkpoint_root as _checkpoint_root,
    _chunks as _chunks,
    _in_checkpoint_dir as _in_checkpoint_dir,
    _plan_doc_target as _plan_doc_target,
    _prune_empty_dirs as _prune_empty_dirs,
    _remove_session_assets as _remove_session_assets,
    _rmtree_dir as _rmtree_dir,
    _session_workspaces as _session_workspaces,
    _tool_output_owners as _tool_output_owners,
    _tool_output_root as _tool_output_root,
    collect_room_attachments as collect_room_attachments,
    collect_session_attachments as collect_session_attachments,
    collect_session_checkpoints as collect_session_checkpoints,
    collect_session_plan_docs as collect_session_plan_docs,
    purge_session_tool_outputs as purge_session_tool_outputs,
    purge_session_tool_outputs_many as purge_session_tool_outputs_many,
    remove_orphan_checkpoints as remove_orphan_checkpoints,
    remove_orphan_plan_docs as remove_orphan_plan_docs,
    remove_orphan_uploads as remove_orphan_uploads,
)
from .session_removal import (
    _OPEN_WORKFLOW_STATUSES as _OPEN_WORKFLOW_STATUSES,
    _sessions_with_open_workflow as _sessions_with_open_workflow,
    delete_session_permanent as delete_session_permanent,
    prepare_session_removal as prepare_session_removal,
    purge_session_children as purge_session_children,
)

logger = logging.getLogger(__name__)

# 自动标题的回落截断长度（AI 归纳失败时用首条消息前若干字）
AUTO_TITLE_FALLBACK_CHARS = 30


def _legacy_default_for_type(type_name: str) -> object:
    """按列类型推断兜底默认值（仅为兼容旧库遗留 NOT NULL 列的显式插入路径）。"""
    t = (type_name or "").upper()
    if any(k in t for k in ("INT", "BOOL", "REAL", "FLOAT", "DOUBLE", "NUMERIC", "DECIMAL")):
        return 0
    return ""


async def create_session(db: AsyncSession, *, project_id: int, title: str | None = None,
                         model_id: int | None = None, fork_parent_id: int | None = None,
                         permission_mode: str | None = None,
                         approval_mode: str | None = None,
                         reasoning_effort: str | None = None,
                         goal_text: str | None = None,
                         side_parent_id: int | None = None,
                         side_kind: str | None = None,
                         title_source: str = "auto") -> int:
    """创建会话。

    plan-156-619 S8：新增 `title_source`，用于区分三种标题来源：
      · `auto`  —— 前端建会话时附带的占位标题（首条消息截断），**允许 AI 归纳覆盖**；
      · `named` —— 正式给定的标题（子会话任务名 / fork 分支名），不再归纳；
      · `manual`—— 用户手改的标题，永不覆盖。
    此前没有这个区分，`auto_title_session` 只看「title 是否为空」——
    而前端创建时总会带一个截断标题，于是 AI 归纳永远不会被触发（真实缺陷）。
    """
    from datetime import datetime, timezone

    from app.orchestration.approval_policy import (
        normalize_approval_mode, normalize_execution_mode,
    )
    from app.persistence.database import run_write_locked

    def patch(s):
        # plan-278-1391: 旧库可能残留「模型已删除但 NOT NULL 无默认值」的列
        # （典型：sessions.plan_restore_after_turn）。此类列不在 ORM 映射中，
        # SQLAlchemy 生成的 INSERT 不带它 → NOT NULL 直接失败。启动迁移多数情况下
        # 已删列/补默认值，这里作为最后一道保险：显式列出遗留列并填默认值。
        from app.persistence.migrations import legacy_notnull_defaults
        legacy = legacy_notnull_defaults("sessions")
        goal_active = bool(goal_text and goal_text.strip())
        # 只登记「明确有值」的字段；其余交给下方补齐逻辑（NOT NULL 列填默认值，
        # 可空列保持 NULL）。避免 goal_status 等 NOT NULL 列被显式写成 NULL。
        values: dict[str, object] = {
            "project_id": project_id,
            # plan-547: 首页所选模式随创建落库，会话输入框立即显示与实际运行一致
            # plan-75-332: 存的是执行模式（readonly / plan / agent）。
            "permission_mode": normalize_execution_mode(permission_mode),
            # plan-75-332: 权限模式（ask / auto / full）随创建一次落准
            "approval_mode": normalize_approval_mode(approval_mode),
        }
        for name, val in (
            ("title", title),
            # plan-156-619 S8：标题来源随会话一起落库（auto / named / manual）
            ("title_source", title_source),
            ("model_id", model_id),
            ("fork_parent_id", fork_parent_id),
            ("side_parent_id", side_parent_id),
            # plan-156-620：挂靠会话的种类（side 侧边对话 / sub 执行子会话）
            ("side_kind", side_kind if side_parent_id is not None else None),
            # 会话级思考深度（旧库走显式 INSERT 时同样要带上，否则该列保持 NULL）
            ("reasoning_effort", (reasoning_effort or "").strip()[:20] or None),
            # plan-676: 首页目标随创建一次落准（对齐 set_goal 端点写法；空时维持默认 none）
            ("goal_text", goal_text.strip()[:2000] if goal_active else None),
            ("goal_status", "active" if goal_active else None),
            ("goal_created_at", datetime.now(timezone.utc).isoformat() if goal_active else None),
        ):
            if val is not None:
                values[name] = val
        if legacy:
            # 显式插入（含遗留列），绕开 ORM 的 INSERT 列裁剪。
            # 关键：显式 INSERT 不再经过 ORM 的 Python 侧默认值填充，必须自行补齐
            # 所有「NOT NULL 且无 server_default」的映射列（status/pinned/
            # goal_status/last_prompt_tokens/goal_turns_used 等），否则会以 NULL 失败。
            values.update(legacy)
            for col in Session.__table__.columns:
                name = col.name
                if name in values or col.server_default is not None or col.nullable:
                    continue
                # 主键/自增列必须交由数据库生成，不能显式填默认值
                if col.primary_key or col.autoincrement is True:
                    continue
                default = col.default
                if default is not None:
                    arg = getattr(default, "arg", None)
                    values[name] = arg() if callable(arg) else arg
                else:
                    values[name] = _legacy_default_for_type(str(col.type))
            cols = list(values.keys())
            sql = (
                f"INSERT INTO sessions ({', '.join(cols)}) "
                f"VALUES ({', '.join(':' + c for c in cols)})"
            )
            bind = s.get_bind()
            dialect = bind.dialect.name if bind is not None else "sqlite"
            if dialect.startswith("sqlite"):
                cur = s.execute(text(sql), values)
                sid = int(cur.lastrowid)
            else:
                sid = int(s.execute(text(sql + " RETURNING id"), values).fetchone()[0])
            s.commit()
            return sid

        session = Session(
            project_id=project_id, title=title or None,
            title_source=title_source,
            model_id=model_id, fork_parent_id=fork_parent_id,
            side_parent_id=side_parent_id,
            side_kind=side_kind if side_parent_id is not None else None,
            # plan-75-332 R3 修复：此处必须显式写入两种模式——此前漏传 approval_mode，
            # 新建会话一律落到 ORM 默认值 "ask"，表现为「首页选完全访问，发出后变询问审批」；
            # permission_mode 一并改用归一化值（原本写的 "default" 是已废弃的旧名）。
            permission_mode=normalize_execution_mode(permission_mode),
            approval_mode=normalize_approval_mode(approval_mode),
            # 会话级思考深度：随创建一次落准（空 = 未设置，前端取模型默认档位）
            reasoning_effort=(reasoning_effort or "").strip()[:20] or None,
            **(
                {
                    "goal_text": goal_text.strip()[:2000],
                    "goal_status": "active",
                    "goal_created_at": datetime.now(timezone.utc).isoformat(),
                }
                if goal_active else {}
            ),
        )
        s.add(session)
        s.flush()
        sid = session.id
        s.commit()
        return sid

    return await run_write_locked(patch, label="session.create")


async def get_session(db: AsyncSession, session_id: int) -> Session | None:
    return await db.get(Session, session_id)


async def auto_title_session(db: AsyncSession, session: Session, first_text: str) -> str | None:
    """为尚未正式命名的会话生成标题（写引擎单写线程）。

    plan-156-619 S8：从「截首条消息前 30 字」改为「一次轻量 AI 归纳」。
    标题来源三态（`title_source`）驱动是否允许覆盖：

      · `auto`   —— 前端建会话附带的**占位标题**（首条消息截断）。允许归纳覆盖，
                    归纳成功后写回 `named`，避免以后每轮重复调模型；
      · `named`  —— 已是正式标题（AI 归纳结果 / 子会话任务名 / fork 分支名），跳过；
      · `manual` —— 用户手改的标题，永不覆盖。

    此前只有「title 是否为空」一个判据，而前端创建时总会带一个截断标题，
    于是自动命名永远不会触发（真实缺陷）。
    """
    fallback = _auto_title_fallback(session, first_text)
    if fallback is None:
        return None

    # 归纳：失败即回落（不抛异常、不阻塞发送）
    from app.services.title_service import summarize_title

    title = await summarize_title(
        db, first_text=first_text, model_id=getattr(session, "model_id", None),
    ) or fallback

    # 写回 named：下一轮不再重复归纳（模型调用有成本，且同一会话标题不该反复变）。
    # plan-156-620：归纳在后台进行，期间用户可能已手动改名——条件写，只覆盖仍是 auto 的标题。
    if not await _patch_title_if_auto(session.id, title):
        return None
    return title


async def _patch_title_if_auto(session_id: int, title: str) -> bool:
    """仅当会话标题来源仍是 auto 时写入归纳标题（单写线程内比较并设置）。"""
    from app.persistence.database import run_write_locked

    def _do(s) -> bool:
        row = s.get(Session, session_id)
        if row is None or (row.title_source or "auto") != "auto":
            return False
        row.title = title
        row.title_source = "named"
        s.commit()
        return True

    return bool(await run_write_locked(_do, label="session.auto_title"))


def _auto_title_fallback(session, first_text: str) -> str | None:
    """判定会话是否需要自动归纳标题；需要时返回截断回落标题，否则返回 None。"""
    source = getattr(session, "title_source", "auto") or "auto"
    if source != "auto":
        return None

    normalized_text = (first_text or "").strip().replace("\n", " ")
    fallback = normalized_text[:AUTO_TITLE_FALLBACK_CHARS]
    if not fallback:
        return None

    # 只处理「占位标题」：空标题，或标题是首条消息的前缀截断（前端建会话时带的占位）。
    # 存量会话迁移后 title_source 都是 auto，但它们已有正式标题（旧逻辑生成）——
    # 若不加这一判定，用户下次发消息会把所有历史会话标题一起改掉。
    # plan-156-620：前端占位截断长度与这里不同，按「是首条消息前缀」判定，而不是要求完全相等。
    existing = (session.title or "").strip().rstrip("…").rstrip()
    if existing and not normalized_text.startswith(existing):
        return None
    return fallback


def schedule_auto_title(session, first_text: str) -> bool:
    """后台归纳会话标题，完成后广播 session.updated；返回是否已调度。

    plan-156-620：此前发送接口里同步 `await` 归纳（模型调用，超时上限 8 秒），
    首条消息的发送请求因此被拖慢数秒——与 title_service「不阻塞」的设计约束相反。
    这里先在请求内做零成本的资格判定，真正的模型调用放到后台任务。
    """
    from types import SimpleNamespace

    from app.core.background import spawn_background

    if _auto_title_fallback(session, first_text) is None:
        return False
    # 只带标量进后台任务：请求结束后 ORM 实例随会话关闭，不能跨任务访问
    snapshot = SimpleNamespace(
        id=session.id, title=session.title,
        title_source=getattr(session, "title_source", "auto"),
        model_id=getattr(session, "model_id", None),
    )

    async def _run() -> None:
        from app.orchestration.agent_events import broadcast
        from app.persistence.database import async_session_factory

        try:
            async with async_session_factory() as db:
                title = await auto_title_session(db, snapshot, first_text)
            if title:
                await broadcast(snapshot.id, {
                    "event": "session.updated",
                    "payload": {"session_id": snapshot.id, "title": title},
                })
        except Exception:  # noqa: BLE001 — 命名失败不影响任何业务
            logger.warning("[title] 后台归纳失败 sid=%s", snapshot.id, exc_info=True)

    try:
        spawn_background(_run(), name=f"auto-title-{snapshot.id}")
    except RuntimeError:
        return False
    return True


async def patch_session(session_id: int, **fields) -> None:
    """写引擎单写线程提交 Session 字段补丁（无锁单写者；None 跳过）。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        row = s.get(Session, session_id)
        if row is None:
            return
        for k, v in fields.items():
            if v is not None:
                setattr(row, k, v)
        s.commit()

    await run_write_locked(patch, label=f"session.patch.{session_id}")


async def list_sessions(db: AsyncSession, project_id: int | None = None,
                        include_archived: bool = False) -> list[Session]:
    stmt = select(Session)
    if project_id is not None:
        stmt = stmt.where(Session.project_id == project_id)
    if not include_archived:
        stmt = stmt.where(Session.status != "archived")
    # 侧边会话（子会话）不进入会话列表：只能从所属主会话的侧边面板访问
    stmt = stmt.where(Session.side_parent_id.is_(None))
    res = await db.execute(stmt.order_by(Session.pinned.desc(), Session.pinned_at.desc(), Session.updated_at.desc()))
    return list(res.scalars().all())


async def list_side_sessions(db: AsyncSession, parent_id: int) -> list[Session]:
    """某主会话下的侧边对话（右侧面板，按创建先后）。归档的同样返回，由前端决定如何展示。

    plan-156-620：只返回 side 种类——执行子会话在左栏展示，若在这里一并返回，
    右侧面板会自动选中最新一条并接管它的执行流（用户看到「子会话跑到了右侧」）。
    """
    from app.core.enums import SideKind

    res = await db.execute(
        select(Session)
        # side_kind 为空 = 字段上线前的存量行且回填未成功：按侧边对话兜底，宁可留在右侧也不凭空消失
        .where(
            Session.side_parent_id == parent_id,
            (Session.side_kind == SideKind.SIDE.value) | Session.side_kind.is_(None),
        )
        .order_by(Session.id)
    )
    return list(res.scalars().all())


async def update_session(db: AsyncSession, session_id: int, **kwargs) -> str | None:
    """更新会话字段（写引擎单写线程）。返回 None（无对象）/ 任意标量（成功）。

    v7: pinned 状态变化时同步维护 pinned_at——置顶写当前时间（"后置顶在上"依据），
    取消置顶清空。仅在 pinned 有值且与旧值不同时才触碰（避免无关更新刷新置顶序）。
    """
    from datetime import datetime, timezone
    from app.persistence.database import run_write_locked

    def patch(s):
        session = s.get(Session, session_id)
        if session is None:
            return None
        new_pinned = kwargs.get("pinned")
        if new_pinned is not None and new_pinned != session.pinned:
            if new_pinned:
                session.pinned_at = datetime.now(timezone.utc).isoformat()
            else:
                session.pinned_at = None
        for k, v in kwargs.items():
            if v is not None:
                setattr(session, k, v)
        s.commit()
        return session.status

    return await run_write_locked(patch, label=f"session.update.{session_id}")


async def fork_session(db: AsyncSession, session_id: int, title: str | None = None,
                       request_id: str | None = None) -> int:
    """plan-20261103-fork：复制完整历史快照，执行态由新会话自行建立。"""
    from app.persistence.database import run_write_locked
    from app.services.fork_service import copy_snapshot

    return await run_write_locked(
        lambda s: copy_snapshot(s, session_id, title, request_id), label="session.fork")


async def create_system_message(db: AsyncSession, *, session_id: int, content: dict,
                                turn_id: int | None = None) -> int:
    """v2.2 (对齐 zcode 3.11): 写一条系统消息（模型切换 divider 等，写引擎单写线程）。

    plan-41-229: 旧实现只落库不广播，前端要等到下一次消息刷新（发送消息时触发）
    才把它拉进消息列表——用户反馈「切换模型后必须再发一条消息才提示切换了模型」。
    改走 message_service.create_message：同一条写引擎路径，落库后广播 message.created，
    切换模型当场即出提示；广播失败仍只影响实时性，不影响落库。

    turn_id: 归属轮次。模型切换提示必须落在「新发送的用户消息之后、AI 执行之前」，
    仅靠 id 序无法保证（无 turn_id 的消息会被时间线并入上一个 turn），故显式归属。
    """
    from app.core.enums import MsgType, SenderType
    from app.services.message_service import create_message

    msg = await create_message(
        db, session_id=session_id,
        sender_type=SenderType.SYSTEM.value, sender_id=None,
        msg_type=MsgType.SYSTEM.value, content=content,
        turn_id=turn_id,
    )
    return int(msg.id or 0)


async def list_main_messages(db: AsyncSession, session_id: int, limit: int | None = None) -> list[Message]:
    """主线程消息（thread_id IS NULL），默认过滤已回滚软删消息（问题14）。

    返回最近 limit 条，保持时间正序（最旧在前）；供全局摘要拼接。
    """
    stmt = (
        select(Message)
        .where(
            Message.session_id == session_id,
            Message.thread_id.is_(None),
            Message.deleted == False,  # noqa: E712
        )
        .order_by(Message.id.asc())
    )
    if limit:
        stmt = stmt.limit(limit)
    res = await db.execute(stmt)
    return list(res.scalars().all())


async def list_thread_messages(db: AsyncSession, session_id: int, thread_id: int,
                               limit: int | None = None) -> list[Message]:
    """指定子代理线程消息，默认过滤已回滚软删消息（问题14）。

    保持时间正序（最旧在前），供 build_thread_context_with_window 按 token 预算择优。
    """
    stmt = (
        select(Message)
        .where(
            Message.session_id == session_id,
            Message.thread_id == thread_id,
            Message.deleted == False,  # noqa: E712
        )
        .order_by(Message.id.asc())
    )
    if limit:
        stmt = stmt.limit(limit)
    res = await db.execute(stmt)
    return list(res.scalars().all())


@dataclass(frozen=True)
class SessionFlags:
    """会话列表行的运行态字段（与下方逐会话函数同口径）。"""

    has_running: bool = False
    workflow_running: bool = False
    has_interrupted_turn: bool = False
    last_activity_at: str | None = None
    running_started_at: str | None = None
    # plan-522-2209：停在「计划待确认」的 turn（awaiting_confirmation）——侧栏等待态跨会话数据源
    plan_awaiting: bool = False
    plan_awaiting_turn_id: int | None = None


# IN 子句单批上限（SQLite 变量数默认上限 999，留足余量）
_FLAGS_BATCH = 500


def _flag_columns():
    """一批一个 SELECT，不把消息、工作流和轮次联成长历史的笛卡尔积。"""
    running = select(Turn.id).where(Turn.session_id == Session.id, Turn.status == "running")
    interrupted = select(Turn.id).where(Turn.session_id == Session.id, Turn.status == "interrupted")
    workflow = select(WorkflowRun.id).where(
        WorkflowRun.session_id == Session.id, WorkflowRun.status == "running",
    )
    started = select(func.max(Turn.started_at)).where(
        Turn.session_id == Session.id, Turn.status == "running",
    )
    awaiting = select(func.min(Turn.id)).where(
        Turn.session_id == Session.id, Turn.status == "awaiting_confirmation",
    )
    latest = select(func.max(Message.created_at)).where(
        Message.session_id == Session.id, Message.deleted.is_(False),
    )
    return (
        running.exists().label("has_running"),
        workflow.exists().label("workflow_running"),
        interrupted.exists().label("has_interrupted_turn"),
        latest.scalar_subquery().label("latest_message"),
        started.scalar_subquery().label("running_started_at"),
        awaiting.scalar_subquery().label("plan_turn_id"),
    )


def _flags_statement(ids: list[int]):
    return select(Session.id, *_flag_columns()).where(Session.id.in_(ids))


def _row_flags(row, created, *, detail: bool) -> SessionFlags:
    latest = row.latest_message
    # 详情对空字符串保持原值，列表仍回退到创建时间。
    return SessionFlags(
        has_running=row.has_running,
        workflow_running=row.workflow_running,
        has_interrupted_turn=row.has_interrupted_turn,
        last_activity_at=(latest if latest is not None and (latest or detail) else created),
        running_started_at=row.running_started_at,
        plan_awaiting=row.plan_turn_id is not None,
        plan_awaiting_turn_id=row.plan_turn_id,
    )


async def _load_flags(db: AsyncSession, sessions: list[Session], *, detail: bool):
    # 一次查询内得到同一快照，避免两次状态查询之间有新轮次进入。
    # 旧库个别时间戳是空串：详情只在 NULL 时回落，列表对空串也回落。
    created = {s.id: s.created_at for s in sessions}
    ids = list(created)
    result: dict[int, SessionFlags] = {}
    for i in range(0, len(ids), _FLAGS_BATCH):
        rows = await db.execute(_flags_statement(ids[i:i + _FLAGS_BATCH]))
        for row in rows:
            result[row.id] = _row_flags(row, created[row.id], detail=detail)
    # 等待查询时会话可能被并行归档清理；不能触发逐会话补读。
    for sid in created.keys() - result.keys():
        result[sid] = SessionFlags(last_activity_at=created[sid])
    return result


async def session_flags_batch(db: AsyncSession, sessions: list[Session]) -> dict[int, SessionFlags]:
    """批量装配侧栏状态，保留最早待确认轮次，包含无活动会话。"""
    return await _load_flags(db, sessions, detail=False)


async def session_flags(db: AsyncSession, session: Session) -> SessionFlags:
    """详情、重命名与 fork 响应复用同一份运行态投影。"""
    return (await _load_flags(db, [session], detail=True))[session.id]


async def last_activity_at(db: AsyncSession, session_id: int) -> str | None:
    """最近一条未删除消息时间；无消息回退会话创建时间。"""
    res = await db.execute(
        select(func.max(Message.created_at)).where(
            Message.session_id == session_id,
            Message.deleted.is_(False),
        )
    )
    ts = res.scalar_one_or_none()
    if ts is None:
        s = await db.get(Session, session_id)
        ts = s.created_at if s else None
    return ts


async def has_running_turn(db: AsyncSession, session_id: int) -> bool:
    """会话是否存在运行中的 turn。"""
    res = await db.execute(
        select(Turn.id).where(
            Turn.session_id == session_id,
            Turn.status == "running",
        ).limit(1)
    )
    return res.scalars().first() is not None


async def has_running_workflow(db: AsyncSession, session_id: int) -> bool:
    """会话是否有正在后台执行的工作流程序（status=running）。

    工作流在后台跑时，本会话可能已经没有运行中的 turn（例如「开始执行」只是启动了程序，
    主代理的 turn 随即结束）。侧栏 / 输入框 / 摘要的「执行中」必须把它算进来，否则会出现
    工作流在跑、界面却显示停止的矛盾。
    """
    res = await db.execute(
        select(WorkflowRun.id).where(
            WorkflowRun.session_id == session_id,
            WorkflowRun.status == "running",
        ).limit(1)
    )
    return res.scalars().first() is not None


async def running_turn_started_at(db: AsyncSession, session_id: int) -> str | None:
    """会话正在运行的 turn 的开始时间；无运行中 turn 返回 None。

    侧栏「执行中任务」需要一个运行期间**不变**的排序键：用 last_activity_at 会随
    每条流式消息刷新，多个并发任务互相超车 → 上下跳动。取 turn.started_at 则整个
    执行期恒定，实现「最新开始执行的排最上」的稳定时序。
    """
    res = await db.execute(
        select(Turn.started_at).where(
            Turn.session_id == session_id,
            Turn.status == "running",
        ).order_by(Turn.started_at.desc(), Turn.id.desc()).limit(1)
    )
    return res.scalar_one_or_none()


async def plan_awaiting_turn_id(db: AsyncSession, session_id: int) -> int | None:
    """该会话是否有停在「计划待确认」的 turn；返回最早的 turn id 或 None。

    plan-522-2209：单会话路径（get_session / patch / fork 等）用；
    列表路径必须走 session_flags_batch 的批量聚合，不要逐会话调本函数。
    """
    res = await db.execute(
        select(func.min(Turn.id)).where(
            Turn.session_id == session_id,
            Turn.status == "awaiting_confirmation",
        )
    )
    return res.scalar_one_or_none()


async def has_interrupted_turn(db: AsyncSession, session_id: int) -> bool:
    res = await db.execute(
        select(Turn.id).where(
            Turn.session_id == session_id,
            Turn.status == "interrupted",
        ).limit(1)
    )
    return res.scalars().first() is not None
