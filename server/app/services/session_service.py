"""会话 CRUD（v2：项目下多会话，支持 fork/重命名/置顶/归档）。

plan-206-975：写操作经 WriteEngine 单写线程（无锁单写者）；读保留 async 会话。
写函数返回标量（id/title/status 等），不返回跨层 ORM 对象。
"""
import asyncio
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Message, Session
from app.persistence.models.turn import Turn
from app.persistence.models.workflow import WorkflowRun

logger = logging.getLogger(__name__)

# 自动标题的回落截断长度（AI 归纳失败时用首条消息前若干字）
AUTO_TITLE_FALLBACK_CHARS = 30

# 附件目录名（`uploads/{file_id}/...`）的合法取值：8~32 位十六进制。
# 只认这种形状，避免把消息里形似的字符串当成目录名去删盘。
_FILE_ID_RE = re.compile(r"^[0-9a-f]{8,32}$")
# 每批 id 数：SQLite 单条语句的变量上限是 999，900 留出余量又比原先的 400 少一半往返。
_CHUNK = 900
# 文件系统清理的并发上限：删目录 / 删文件是阻塞调用，放进线程池并发做；
# 限制在 8 个以内，避免句柄与线程开销随批量线性增长。
_IO_CONCURRENCY = 8
# 附件引用探测每批 file_id 数：每个 LIKE 都等于一次全表扫，合并进一条 SQL 后只扫一次。
_UPLOAD_REF_CHUNK = 64
# 备份文件删完后向上收口空目录的层数：checkpoints/session-{sid}/{turn_id}/ 最多两级，
# 再多就会碰到 checkpoints 根（见 _prune_empty_dirs 的 root 保护）。
_CHECKPOINT_PRUNE_LEVELS = 2
# 「未结束」的工作流程序状态：与 runtime.cancel_session_programs 的取值保持一致（设计 §5.3）。
_OPEN_WORKFLOW_STATUSES = ("draft", "running", "waiting_human", "paused")


def _chunks(ids: list[int]) -> list[list[int]]:
    """按批切分 id 列表：每批远低于 SQLite 的参数个数上限。"""
    return [ids[i:i + _CHUNK] for i in range(0, len(ids), _CHUNK)]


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


def purge_session_children(s, session_ids: list[int]) -> dict:
    """在给定写事务内**按外键安全顺序**清理这些会话的全部关联数据。

    plan-308-1542 修复（用户反馈"删除报 IntegrityError，实际分支目录都删了但左面板还在"）：
    原实现漏了两类引用，导致 `DELETE FROM tasks ... FOREIGN KEY constraint failed`：
      1. **artifacts.task_id → tasks.id**：产物表引用任务表，必须先删产物再删任务；
      2. memory_entries：非 session 作用域（project/global）的行同样带 session_id 外键，
         "只删会话级记忆"的过滤让它们变成孤儿并阻断 sessions 删除。
    另外补齐 exec_policy_rules / scheduled_tasks / file_reviews（按 turn_id 关联）。

    plan-20261014-fix4：补齐工作流 7 张表——workflow_nodes / workflow_attempts.agent_id 引用 agents.id、
    workflow_runs.session_id 引用 sessions.id，用过工作流的会话此前永久删除必报外键错误。
    派生集合一律用子查询（不把 id 展开成参数），大会话不会撞上 SQLite 的参数个数上限；
    usage_records 是用量统计与首页热力图的数据源，只解除与会话的关联、不删除，删会话不改写历史用量。

    返回各表删除行数（供提示与测试断言）。调用方负责 commit。
    """
    from sqlalchemy import delete as _delete
    from sqlalchemy import or_ as _or
    from sqlalchemy import select as _select
    from sqlalchemy import update as _update

    from app.persistence.models.agent import Agent
    from app.persistence.models.audit import AuditLog
    from app.persistence.models.exec_policy import ExecPolicyRule
    from app.persistence.models.memory import MemoryEntry
    from app.persistence.models.message import Message
    from app.persistence.models.review import FileReview
    from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
    from app.persistence.models.scheduled import ScheduledTask
    from app.persistence.models.task import Artifact, Task
    from app.persistence.models.tool_call import ToolCall
    from app.persistence.models.turn import Turn
    from app.persistence.models.usage_record import UsageRecord
    from app.persistence.models.workflow import (
        WorkflowAttempt,
        WorkflowEvent,
        WorkflowMessage,
        WorkflowNode,
        WorkflowPlanRevision,
        WorkflowRun,
        WorkflowToolCall,
    )

    counts: dict[str, int] = {}
    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return counts

    def _purge(model, *criteria) -> None:
        res = s.execute(_delete(model).where(*criteria))
        counts[model.__tablename__] = counts.get(model.__tablename__, 0) + int(res.rowcount or 0)

    # 分批：每批会话 id 数远低于 SQLite 参数上限（_CHUNK=900 < 999；每条语句只带一批参数）
    for start in range(0, len(ids), _CHUNK):
        chunk = ids[start:start + _CHUNK]
        turns_q = _select(Turn.id).where(Turn.session_id.in_(chunk))
        tasks_q = _select(Task.id).where(Task.session_id.in_(chunk))
        runs_q = _select(WorkflowRun.id).where(WorkflowRun.session_id.in_(chunk))
        nodes_q = _select(WorkflowNode.id).where(WorkflowNode.run_id.in_(runs_q))
        attempts_q = _select(WorkflowAttempt.id).where(WorkflowAttempt.node_id.in_(nodes_q))

        # 0) 工作流：工具台账 / 检查点日志 → 尝试 → 节点 → 事件与修订 → 子工作流 → 程序（均先于 agents）
        _purge(WorkflowToolCall, WorkflowToolCall.node_id.in_(nodes_q))
        _purge(WorkflowMessage, WorkflowMessage.attempt_id.in_(attempts_q))
        _purge(WorkflowAttempt, WorkflowAttempt.node_id.in_(nodes_q))
        _purge(WorkflowNode, WorkflowNode.run_id.in_(runs_q))
        _purge(WorkflowEvent, WorkflowEvent.run_id.in_(runs_q))
        _purge(WorkflowPlanRevision, WorkflowPlanRevision.run_id.in_(runs_q))
        _purge(WorkflowRun, WorkflowRun.session_id.in_(chunk), WorkflowRun.parent_run_id.is_not(None))
        _purge(WorkflowRun, WorkflowRun.session_id.in_(chunk))

        # 1) 最底层叶子：**先删 artifacts**（引用 tasks.id；顺序错即报外键错，正是 plan-308-1542 根因）
        _purge(Artifact, Artifact.task_id.in_(tasks_q))
        _purge(Message, Message.session_id.in_(chunk))
        _purge(ToolCall, ToolCall.session_id.in_(chunk))
        _purge(RollbackWrite, RollbackWrite.session_id.in_(chunk))
        _purge(TurnSnapshot, TurnSnapshot.session_id.in_(chunk))
        _purge(AuditLog, AuditLog.session_id.in_(chunk))
        _purge(ExecPolicyRule, ExecPolicyRule.session_id.in_(chunk))
        _purge(ScheduledTask, ScheduledTask.session_id.in_(chunk))
        _purge(FileReview, FileReview.turn_id.in_(turns_q))
        # 2) 记忆：session_id 只是「创建来源」，project/global 是跨会话资产——
        #    plan-537-2256：只删会话私有（scope=session，含历史空值）的行；其余行随
        #    sessions 行删除时由外键 ON DELETE SET NULL 解除来源关联（session_id 已可空），
        #    因此不再阻断 sessions 删除，也不会让项目/全局记忆随会话消失。
        _purge(
            MemoryEntry,
            MemoryEntry.session_id.in_(chunk),
            _or(MemoryEntry.scope == "session", MemoryEntry.scope.is_(None)),
        )
        # plan-562-2318 H5：剩余的项目/全局记忆**显式解绑**，不等外键动作。
        # `ON DELETE SET NULL` 是启动迁移重建表时才写进 DDL 的；旧库若仍是
        # 「session_id NOT NULL + RESTRICT」，删会话/删项目会 IntegrityError，
        # 用户看到的是「点了永久删除但删不掉」。显式 UPDATE 让删除不再依赖那次迁移是否成功，
        # 且对已改好的库是无害的幂等操作。
        # 作用域条件与上面的删除保持一致：只解绑非 session 作用域的行（它们已经删掉了）。
        # 注意：旧库该列若仍是 NOT NULL，这条 UPDATE 自己就会撞约束——必须用 SAVEPOINT
        # 把它圈起来，失败只损失这一批的解绑（随后删 sessions 行会因 RESTRICT 报错，
        # 由调用方看到真实错误），绝不能让整个删除写事务在这里回滚。
        try:
            with s.begin_nested():
                res = s.execute(
                    _update(MemoryEntry)
                    .where(
                        MemoryEntry.session_id.in_(chunk),
                        MemoryEntry.scope.is_not(None),
                        MemoryEntry.scope != "session",
                    )
                    .values(session_id=None)
                )
                counts["memory_entries_detached"] = (
                    counts.get("memory_entries_detached", 0) + int(res.rowcount or 0)
                )
        except Exception:  # noqa: BLE001 — 解绑不可行时退回外键动作，不阻断删除
            logger.warning(
                "[session] 记忆表会话关联解绑失败（该列可能仍为 NOT NULL）", exc_info=True
            )
        # 3) 用量流水：只解除关联（保留历史用量）
        res = s.execute(
            _update(UsageRecord)
            .where(UsageRecord.session_id.in_(chunk))
            .values(session_id=None, turn_id=None, agent_id=None)
        )
        counts["usage_records_detached"] = counts.get("usage_records_detached", 0) + int(res.rowcount or 0)
        # 4) 任务与代理，最后 turns
        _purge(Task, Task.session_id.in_(chunk))
        _purge(Agent, Agent.session_id.in_(chunk))
        _purge(Turn, Turn.session_id.in_(chunk))
    return counts


async def prepare_session_removal(session_ids: list[int]) -> None:
    """会话被物理删除**之前**清理它的运行态（三条删除路径统一走这里）。

    plan-562-2318 H4：此前「删除前清理」分散在三处且各清一部分——归档批量删除最全，
    工作树级联删除与单会话永久删除各有遗漏。漏清的后果都按会话 id 常驻：
    后台命令仍占着端口、工作流运行时仍挂着已删的行、失败计数与 fs_read 缓存越积越多
    （会话 id 被复用后，新会话的 `covers()` 会直接放行别人的读记录）。

    每项各自兜底：单项失败只记日志，不阻断其余项，也不阻断调用方的删除。

    性能：工作流取消原先每个会话都要查一次 `workflow_runs`（N 次查询）；批量删除几百个会话时
    绝大多数根本没有工作流。改为**先一次 IN 查询筛出真正有未结束程序的会话**，只对它们走取消；
    执行停止 / 后台命令终止依赖的是内存态，不产生 DB 往返。
    """
    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return
    wf_sessions = await _sessions_with_open_workflow(ids)
    for sid in ids:
        # 运行中的主代理轮次 / 子代理：不取消的话删除后它们仍会往已删的行写
        try:
            # 延迟导入：orchestration 反向依赖 services，顶层导入会成环
            from app.orchestration import engine

            if engine.session_has_live_execution(sid):
                await engine.stop_session_execution(sid)
        except Exception:  # noqa: BLE001
            logger.warning("[session] 删除前停止执行失败 sid=%s", sid, exc_info=True)
        if sid in wf_sessions:
            try:
                from app.orchestration.workflow import service as workflow_service

                await workflow_service.on_session_deleted(sid)
            except Exception:  # noqa: BLE001
                logger.warning("[session] 取消会话工作流失败 sid=%s", sid, exc_info=True)
        try:
            from app.orchestration.tools.bg_process import bg_process_registry

            # plan-20261020-bgtask：会话删掉后再没有界面能管理它名下的后台命令
            await bg_process_registry.kill_session(sid)
        except Exception:  # noqa: BLE001
            logger.warning("[session] 终止后台命令失败 sid=%s", sid, exc_info=True)
        try:
            from app.services import post_edit_check

            post_edit_check.clear_fail_counts(sid)  # plan-549-2281：会话级内存计数随删清理
        except Exception:  # noqa: BLE001
            logger.warning("[session] 清理失败计数失败 sid=%s", sid, exc_info=True)
        try:
            from app.orchestration.tools import read_cache

            read_cache.clear_cache_for_session(sid)
        except Exception:  # noqa: BLE001
            logger.warning("[session] 清理 fs_read 缓存失败 sid=%s", sid, exc_info=True)


async def _sessions_with_open_workflow(session_ids: list[int]) -> set[int]:
    """这些会话里还有未结束（draft/running/waiting_human/paused）工作流程序的会话 id。

    一次 IN 查询替代每会话一次查询；查询失败时**退回全量**——宁可多调几次取消
    （`cancel_session_programs` 对无程序的会话是空转），也不能漏取消留下悬空运行时。
    """
    from app.persistence.database import async_session_factory
    from app.persistence.models.workflow import WorkflowRun

    found: set[int] = set()
    try:
        async with async_session_factory() as db:
            for chunk in _chunks(session_ids):
                rows = await db.execute(
                    select(WorkflowRun.session_id).where(
                        WorkflowRun.session_id.in_(chunk),
                        WorkflowRun.kind == "program",
                        WorkflowRun.status.in_(list(_OPEN_WORKFLOW_STATUSES)),
                    )
                )
                found.update(int(x) for x in rows.scalars().all() if x is not None)
    except Exception:  # noqa: BLE001 — 查询失败时保守地按「全有工作流」处理
        logger.warning("[session] 查询未结束工作流失败，改为逐会话尝试取消", exc_info=True)
        return set(int(x) for x in session_ids)
    return found


async def delete_session_permanent(db: AsyncSession, session_id: int) -> dict | None:
    """**永久删除**会话及其全部关联数据（plan-282-1441 #4：归档页批量删除）。

    与 `delete_session`（仅置 status="archived"）语义不同：这是不可恢复的物理删除，
    供"设置 → 归档"页的批量删除与工作树级联删除（plan-308-1542）使用。
    会话不存在返回 None。

    关联数据清理统一走 `purge_session_children`（外键安全顺序，含 artifacts）。

    plan-562-2318 H4：附件目录与回滚快照的清理原先只在归档批量路径里做，单会话永久删除
    会漏掉它们（磁盘按已删会话 id 一直累积）。这里沿用归档路径的安全顺序——
    **收集在写事务之前**（快照登记行随后会被删掉，提交后再查就再也拿不到文件名），
    **磁盘清理在提交之后**（写事务内不做磁盘 IO，删库已生效，清盘失败不回滚删除）。
    """
    from app.persistence.database import run_write_locked

    # 收集失败（旧库缺表/缺列）不能让删除失败：磁盘清理是附带收益，删库才是主目标。
    try:
        attachments = await collect_session_attachments([session_id])
        checkpoints = await collect_session_checkpoints([session_id])
        plan_docs = await collect_session_plan_docs([session_id])
    except Exception:  # noqa: BLE001
        logger.warning("[session] 收集会话附件/快照失败，跳过磁盘清理 sid=%s", session_id, exc_info=True)
        attachments, checkpoints, plan_docs = set(), set(), []

    def patch(s):
        session = s.get(Session, session_id)
        if session is None:
            return None
        counts = purge_session_children(s, [session_id])
        s.delete(session)
        s.commit()
        return {"ok": True, "deleted": counts}

    result = await run_write_locked(patch, label=f"session.delete_permanent.{session_id}")
    if result is not None:
        await purge_session_tool_outputs(session_id)
        result["files_removed"] = await _remove_session_assets(attachments, checkpoints, plan_docs)
    return result


async def purge_session_tool_outputs(session_id: int) -> None:
    """公开入口：清理会话的长工具输出落盘目录。

    plan-560-2311 E1：`archive_service` 与 `worktree_service` 的批量永久删除绕开了
    `delete_session_permanent` 直接调 `purge_session_children`，于是 `uploads/_tool_outputs/{sid}`
    无人清理、按已删会话 id 一直累积。它们跨模块调用，走这个公开入口而不是私有函数。
    """
    await purge_session_tool_outputs_many([session_id])


async def purge_session_tool_outputs_many(session_ids: list[int]) -> int:
    """批量清理这些会话的长工具输出落盘目录，并顺手回收已无主的目录；返回删掉的会话目录数。

    单会话入口原先的每个会话要：一次 fork_info 全表查（判断是否被分支引用）+ 一次会话全表查
    （判定孤儿）+ 一次目录遍历，批量删除 N 个会话就是 2N 次扫描 + N 次 iterdir。这里改为
    **整批只查一次、只列一次目录**，再用 `asyncio.gather` 并发删除（并发度 _IO_CONCURRENCY）。

    保护集合与单会话版一致：仍被分支会话 `output_sources` 引用的源目录不删；
    孤儿目录（既不是现存会话、也没被引用）一并回收，但不计入返回值——
    口径与之前相同（调用方按会话目录数统计）。
    """
    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return 0
    root = _tool_output_root()
    if root is None:
        return 0
    try:
        live, protected = await _tool_output_owners()
    except Exception:  # noqa: BLE001 — 引用集拿不到时宁可少删，不能误删分支还要用的目录
        logger.debug("[session] 查询工具输出目录引用失败，跳过清理", exc_info=True)
        return 0
    try:
        folders = {int(p.name): p for p in root.iterdir() if p.name.isdigit() and p.is_dir()}
    except OSError:
        logger.debug("[session] 列出工具输出目录失败", exc_info=True)
        return 0

    wanted = set(ids)
    # 1) 目标会话自己的目录：只排除仍被分支引用的
    targets = [sid for sid in folders if sid in wanted and sid not in protected]
    # 2) 孤儿目录：既不在现存会话里、也没被分支引用（plan-20261103-fork 的回收口径）
    targets += [sid for sid in folders if sid not in wanted and sid not in live and sid not in protected]
    if not targets:
        return 0

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(sid: int) -> bool:
        async with sem:
            return await asyncio.to_thread(_rmtree_dir, folders[sid])

    results = await asyncio.gather(*(_one(sid) for sid in targets), return_exceptions=True)
    removed = 0
    for sid, res in zip(targets, results):
        if res is True and sid in wanted:
            removed += 1
    return removed


def _tool_output_root():
    """长工具输出的落盘根目录；拿不到配置或目录名时返回 None。"""
    from pathlib import Path

    try:
        from app.core.config import settings
        from app.orchestration.output_paging import SPILL_DIRNAME
    except Exception:  # noqa: BLE001 — 取不到目录名时跳过清理，不影响删除结果
        logger.debug("[session] 取工具输出目录名失败", exc_info=True)
        return None
    return Path(settings.uploads_dir).resolve() / SPILL_DIRNAME


async def _tool_output_owners() -> tuple[set[int], set[int]]:
    """(现存会话 id, 被分支会话 output_sources 引用的源会话 id)——一次查询拿全。"""
    from app.persistence.database import async_session_factory

    async with async_session_factory() as db:
        live = {int(x) for x in (await db.scalars(select(Session.id))).all()}
        infos = (
            await db.scalars(select(Session.fork_info).where(Session.fork_info.is_not(None)))
        ).all()
    protected: set[int] = set()
    for info in infos:
        for sid in (info or {}).get("output_sources", []) or []:
            try:
                protected.add(int(sid))
            except (TypeError, ValueError):
                continue
    return live, protected


def _rmtree_dir(path) -> bool:
    """删除目录（阻塞调用，由调用方放进线程池）；返回是否确实删掉了。"""
    import shutil

    if not path.is_dir():
        return False
    shutil.rmtree(path, ignore_errors=True)
    return not path.exists()


def _attachment_ids(content: Any) -> set[str]:
    """从一条消息内容里取出附件 file_id（只认 8~32 位十六进制的目录名）。"""
    out: set[str] = set()
    if not isinstance(content, dict):
        return out
    for att in content.get("attachments") or []:
        if not isinstance(att, dict):
            continue
        fid = str(att.get("file_id") or "").strip()
        if not fid:
            path = str(att.get("path") or "").replace("\\", "/")
            fid = path.split("/", 1)[0] if "/" in path else ""
        if _FILE_ID_RE.match(fid):
            out.add(fid)
    return out


def collect_room_attachments(db, room_ids) -> set[str]:
    """在删除房间的同一事务内只取附件编号，成功提交后再清理无主文件。"""
    from app.persistence.models.collaboration import Round

    found: set[str] = set()
    for resources in db.scalars(select(Round.resources).where(Round.room_id.in_(room_ids))):
        found |= _attachment_ids(resources)
    return found


async def collect_session_attachments(session_ids: list[int]) -> set[str]:
    """这些会话的用户消息和提问回答引用的附件 file_id。

    plan-562-2318 H4：从 `archive_service` 下沉，供三条删除路径共用。
    **必须在删除写事务之前调用**：消息行删掉之后就再也查不到这些 file_id 了。
    """
    from app.persistence.database import async_session_factory

    found: set[str] = set()
    ids = [int(x) for x in session_ids]
    if not ids:
        return found
    async with async_session_factory() as db:
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(Message.content).where(
                    Message.session_id.in_(chunk),
                    (Message.sender_type == "user") | (
                        (Message.msg_type == "tool_result") &
                        (Message.content["tool"].as_string() == "ask_user_question")
                    ),
                )
            )
            for content in rows.scalars().all():
                found |= _attachment_ids(content)
    return found


async def collect_session_checkpoints(session_ids: list[int]) -> set[str]:
    """这些会话的回滚快照登记的备份文件（工作区 .chatcoder/checkpoints 下，应用生成）。

    plan-562-2318 H4：同样必须在删除写事务之前调用（快照登记行会被删掉）。
    """
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import TurnSnapshot

    found: set[str] = set()
    ids = [int(x) for x in session_ids]
    if not ids:
        return found
    async with async_session_factory() as db:
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(TurnSnapshot.file_list).where(TurnSnapshot.session_id.in_(chunk))
            )
            for file_list in rows.scalars().all():
                for item in file_list or []:
                    if isinstance(item, dict) and item.get("ckpt"):
                        found.add(str(item["ckpt"]))
    return found


async def _session_workspaces(db: AsyncSession, session_ids) -> dict[int, str]:
    """会话 → 工作区绝对路径（口径同 rollback_service.resolve_turn_workspace）。

    plan-20261020-archive-plan-doc：登记在 `turns.plan_doc_path` 里的是**相对工作区**路径，
    要按该会话自己的工作区解析——git 工作树优先（`sessions.worktree_path`），没有则回退
    项目路径（`projects.path`）。解析不出工作区的会话不进入结果，其计划文档一律不删。
    """
    from app.persistence.models.project import Project

    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return {}
    raw: dict[int, tuple[str | None, int | None]] = {}
    project_ids: set[int] = set()
    for chunk in _chunks(ids):
        rows = await db.execute(
            select(Session.id, Session.worktree_path, Session.project_id)
            .where(Session.id.in_(chunk))
        )
        for sid, worktree_path, project_id in rows.all():
            pid = int(project_id) if project_id else None
            raw[int(sid)] = (worktree_path, pid)
            if pid is not None:
                project_ids.add(pid)
    project_paths: dict[int, str] = {}
    for chunk in _chunks(sorted(project_ids)):
        rows = await db.execute(select(Project.id, Project.path).where(Project.id.in_(chunk)))
        for pid, path in rows.all():
            project_paths[int(pid)] = str(path or "")
    out: dict[int, str] = {}
    for sid, (worktree_path, pid) in raw.items():
        workspace = worktree_path or (project_paths.get(pid) if pid is not None else None) or ""
        if workspace:
            out[sid] = workspace
    return out


def _plan_doc_target(workspace: str, raw: str) -> Path | None:
    """把登记的方案文档路径解析成绝对路径，并做「ai/ 目录 + chatcoder-plan*.md」白名单校验。

    plan-20261020-archive-plan-doc：整个删除链上**唯一**的路径校验点，口径与
    `engine._stamp_plan_doc` 一致——解析后必须落在该工作区内、直接位于 `ai/` 目录、
    文件名以 `chatcoder-plan` 开头、后缀 `.md`。越界 / 解析失败 / 不符合命名约定
    一律返回 None，调用方跳过，绝不抛异常影响删除结果。
    """
    if not workspace or not raw:
        return None
    try:
        root = Path(workspace).resolve()
        candidate = Path(raw)
        target = (candidate if candidate.is_absolute() else root / raw).resolve()
    except (OSError, ValueError):
        return None
    if root not in target.parents:
        return None
    if target.parent.name != "ai":
        return None
    if not target.name.startswith("chatcoder-plan"):
        return None
    if target.suffix.lower() != ".md":
        return None
    return target


async def collect_session_plan_docs(session_ids: list[int]) -> list[dict]:
    """这些会话产生的计划文档候选（`[{"session_id", "workspace", "path"}]`）。

    plan-20261020-archive-plan-doc：永久删除会话此前只删库行，`{workspace}/ai/chatcoder-plan-*.md`
    永久残留（用户点名要清理的文件之一）。**必须在删除写事务之前调用**：`turns` 行与
    `rollback_writes` 写盘记录随后都会被删掉，提交后再查就再也拿不到这些路径。

    来源两条：
      1. `turns.plan_doc_path`——计划轮登记的实际文档路径；
      2. `rollback_writes.path`——兜底模型自己改名的情形（工程上文档仍由本会话写出，
         但计划轮可能没来得及登记路径）。
    两者都只做「解析 + 白名单」校验，不访问磁盘、不判断文件是否存在——那是删除阶段的事，
    这样收集阶段保持纯读且不受磁盘状态影响。
    """
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import RollbackWrite
    from app.services.checkpoint_gc import _path_key

    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return []
    async with async_session_factory() as db:
        workspaces = await _session_workspaces(db, ids)
        rels: dict[int, set[str]] = {}
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(Turn.session_id, Turn.plan_doc_path).where(
                    Turn.session_id.in_(chunk), Turn.plan_doc_path.is_not(None)
                )
            )
            for sid, rel in rows.all():
                if rel:
                    rels.setdefault(int(sid), set()).add(str(rel))
            # 只捞名字里带 chatcoder-plan 的写盘记录：其它写盘路径与计划文档无关，
            # 不筛的话大工作区一次会拉出几万行。
            rows = await db.execute(
                select(RollbackWrite.session_id, RollbackWrite.path).where(
                    RollbackWrite.session_id.in_(chunk),
                    RollbackWrite.path.like("%chatcoder-plan%"),
                )
            )
            for sid, rel in rows.all():
                if rel:
                    rels.setdefault(int(sid), set()).add(str(rel))

    found: dict[str, dict] = {}
    for sid, items in rels.items():
        workspace = workspaces.get(sid) or ""
        for rel in sorted(items):
            target = _plan_doc_target(workspace, rel)
            if target is None:
                continue
            # 同一份文档可能被多个会话登记（模型沿用了历史文件名），只留一条候选
            found.setdefault(_path_key(target), {
                "session_id": sid, "workspace": workspace, "path": str(target),
            })
    return list(found.values())


def _in_checkpoint_dir(path) -> bool:
    """路径是否位于工作区的 .chatcoder/checkpoints 目录内（只动应用自己生成的文件）。"""
    parts = [p.lower() for p in path.parts]
    return any(parts[i] == ".chatcoder" and parts[i + 1] == "checkpoints" for i in range(len(parts) - 1))


def _checkpoint_root(path) -> Path | None:
    """路径所属的 `.chatcoder/checkpoints` 目录（不在该目录下返回 None）。

    plan-20261020-archive-plan-doc：删除空目录要逐级确认「没有越过 checkpoints 根」，
    根目录本身绝不能被 rmdir（工作区里这个目录是要长期存在的）。
    """
    parts = list(path.parts)
    for i in range(len(parts) - 1):
        if parts[i].lower() == ".chatcoder" and parts[i + 1].lower() == "checkpoints":
            return Path(*parts[:i + 2])
    return None


def _prune_empty_dirs(start_dir, root, levels: int = 2) -> int:
    """从 start_dir 起向上删除空目录（最多 levels 级，止于 root）；返回删除的目录数。

    用 `rmdir` 天然实现「非空目录不动」——目录里还有别的快照时它会抛 OSError，直接停手。
    `root` 自己（checkpoints 目录）不删，最多删到它的直接子目录。
    """
    cur = Path(start_dir)
    removed = 0
    for _ in range(max(0, int(levels))):
        try:
            rel = cur.relative_to(root)
        except ValueError:
            break
        if not rel.parts:  # 已到 checkpoints 根，到此为止
            break
        try:
            cur.rmdir()
        except OSError:
            break  # 目录非空或无权删除：保留，不影响已完成的文件清理
        removed += 1
        cur = cur.parent
    return removed


async def remove_orphan_uploads(file_ids: set[str]) -> int:
    """删除不再被任何消息引用的附件目录，返回删除的目录数。

    **必须在删除写事务提交之后调用**：事务内不做磁盘 IO，且「是否还有引用」
    要按删完之后的库判断（分支会话复制过去的消息仍引用时保留该目录）。

    性能：原实现对每个 file_id 各做一次 `LIKE '%fid%'` 全表扫（messages 十万行级时，
    几百个附件就是几百次全表扫，是批量删除慢的主因）。现在先按 _UPLOAD_REF_CHUNK 用
    一条 OR 查询判整批「是否还有任何引用」——删除后绝大多数批次零命中，一次扫描过一批；
    只有命中批次才逐条复核，引用检查的口径与原先完全相同。
    """
    if not file_ids:
        return 0
    from pathlib import Path

    from sqlalchemy import String, cast
    from sqlalchemy import or_ as _or

    from app.core.config import settings
    from app.persistence.database import async_session_factory

    root = Path(settings.uploads_dir).resolve()
    keep: set[str] = set()
    # plan-20261213-collab-queue-attachments：保留协作待发队列引用的上传文件，避免被误删。
    from app.services.collaboration import runtime as collab_runtime

    keep |= collab_runtime.queued_attachment_ids()
    fids = sorted(file_ids)
    async with async_session_factory() as db:
        # plan-20261213-composer-resources：本地普通消息与协作历史可能复用同一上传记录。
        from app.persistence.models.collaboration import Round

        for start in range(0, len(fids), _UPLOAD_REF_CHUNK):
            chunk = fids[start:start + _UPLOAD_REF_CHUNK]
            used = _or(*[cast(Round.resources, String).like(f"%{fid}%") for fid in chunk])
            for resources in await db.scalars(select(Round.resources).where(used)):
                keep |= _attachment_ids(resources)
            probe = _or(*[cast(Message.content, String).like(f"%{fid}%") for fid in chunk])
            if (await db.execute(select(Message.id).where(probe).limit(1))).first() is None:
                continue  # 整批都无引用：省掉逐条查询
            for fid in chunk:
                still_used = (
                    await db.execute(
                        select(Message.id).where(
                            cast(Message.content, String).like(f"%{fid}%")
                        ).limit(1)
                    )
                ).first()
                if still_used is not None:
                    keep.add(fid)

    targets = []
    for fid in fids:
        if fid in keep:
            continue
        target = (root / fid).resolve()
        try:
            target.relative_to(root)  # 防越界：file_id 只允许指向 uploads 下的直接子目录
        except ValueError:
            continue
        targets.append(target)
    if not targets:
        return 0

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(target) -> bool:
        async with sem:
            return await asyncio.to_thread(_rmtree_dir, target)

    results = await asyncio.gather(*(_one(t) for t in targets), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def remove_orphan_checkpoints(paths: set[str]) -> int:
    """删除已无任何快照引用的备份文件；只动 .chatcoder/checkpoints 目录内的文件。

    **必须在删除写事务提交之后调用**（引用集合要按删完之后的库计算）。
    引用集一次查全；`resolve` / `is_file` / `unlink` 是阻塞文件 IO，按 _IO_CONCURRENCY 并发执行。

    plan-20261020-archive-plan-doc：删完文件后把随之为空的父目录一并收口
    （`session-{sid}/{turn_id}/` 与 `session-{sid}/`，最多向上两级，止于 checkpoints 根）。
    旧实现只 unlink 文件，几百个会话删完会在工作区里留下一整片空目录树。
    非空目录 `rmdir` 会失败，直接停手——目录里还有别的快照时绝不触碰。
    返回值口径不变（仍只算删掉的备份文件数），空目录收口属于清理副作用。
    """
    if not paths:
        return 0
    from pathlib import Path

    from app.persistence.database import async_session_factory
    from app.services.checkpoint_gc import _path_key, _referenced_ckpts

    async with async_session_factory() as db:
        refs = await _referenced_ckpts(db)

    def _delete_one(raw: str) -> bool:
        try:
            target = Path(raw).resolve()
        except (OSError, ValueError):
            return False
        if _path_key(target) in refs or not _in_checkpoint_dir(target) or not target.is_file():
            return False
        try:
            target.unlink()
        except OSError:
            logger.debug("[session] 删除备份文件失败 %s", target, exc_info=True)
            return False
        root = _checkpoint_root(target)
        if root is not None:
            try:
                _prune_empty_dirs(target.parent, root, levels=_CHECKPOINT_PRUNE_LEVELS)
            except Exception:  # noqa: BLE001 — 收口空目录失败不影响文件已删的事实
                logger.debug("[session] 收口备份空目录失败 %s", target, exc_info=True)
        return True

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(raw: str) -> bool:
        async with sem:
            return await asyncio.to_thread(_delete_one, raw)

    results = await asyncio.gather(*(_one(raw) for raw in sorted(paths)), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def remove_orphan_plan_docs(candidates: list[dict]) -> int:
    """删除已无任何 turn 引用的计划文档，返回删掉的文件数。

    plan-20261020-archive-plan-doc：**必须在删除写事务提交之后调用**——引用检查要按
    删完之后的库判断：分支会话会继承 `turn_written`，其 `turns.plan_doc_path` 可能仍指向
    同一份文档，这时必须保留（否则分支会话的计划卡与「执行」入口会指向不存在的文件）。

    两道校验缺一不可：
      1. 引用检查：把候选路径换算成工作区相对路径，再按「其它 turn 是否也登记了它」复核。
         相对路径换算是必要的——`turns.plan_doc_path` 存的是相对路径，直接比绝对值永远不等。
      2. 二次白名单：候选在收集阶段已校验过，这里按落盘值重新校验一次（候选可能来自
         调用方传入的外部数据），不满足就跳过，绝不删工作区外的文件。
    单条失败只跳过该条，不抛异常影响删除结果。
    """
    if not candidates:
        return 0
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import RollbackWrite
    from app.services.rollback_service import write_path_key

    # 先按工作区规整出「待检候选」：绝对路径 + 该路径的工作区相对写法（用于比对登记值）
    wanted: list[dict] = []
    for item in candidates:
        if not isinstance(item, dict):
            continue
        workspace = str(item.get("workspace") or "")
        raw = str(item.get("path") or "")
        target = _plan_doc_target(workspace, raw)
        if target is None:
            continue
        try:
            rel = write_path_key(str(target.relative_to(Path(workspace).resolve())))
        except (OSError, ValueError):
            continue
        wanted.append({"target": target, "workspace": workspace, "rel": rel})
    if not wanted:
        return 0

    # 引用检查：还有其它 turn 登记同一份文档（相对路径比对，两种斜杠写法都算）就保留。
    # 一次查全部登记值，按批 IN——比逐条 LIKE 全表扫可靠，且不误命中前缀相同的别的文件名。
    still_used: set[str] = set()
    rels = sorted({w["rel"] for w in wanted})
    async with async_session_factory() as db:
        for chunk in _chunks(rels):
            variants: set[str] = set()
            for rel in chunk:
                variants.add(rel)
                variants.add(rel.replace("/", "\\"))
            rows = await db.execute(
                select(Turn.plan_doc_path).where(Turn.plan_doc_path.in_(sorted(variants)))
            )
            for rel in rows.scalars().all():
                if rel:
                    still_used.add(write_path_key(str(rel)))
        # 写盘记录同样可以兜底：模型自改名后路径只写在 rollback_writes 里，
        # 若该记录仍存在（分支会话继承了 turn_written）则说明还有会话引用它。
        if still_used != set(rels):
            for chunk in _chunks(rels):
                variants = set()
                for rel in chunk:
                    variants.add(rel)
                    variants.add(rel.replace("/", "\\"))
                rows = await db.execute(
                    select(RollbackWrite.path).where(RollbackWrite.path.in_(sorted(variants)))
                )
                for rel in rows.scalars().all():
                    if rel:
                        still_used.add(write_path_key(str(rel)))

    def _delete_one(item: dict) -> bool:
        target: Path = item["target"]
        if write_path_key(item["rel"]) in still_used:
            return False
        if not target.is_file():
            return False
        try:
            target.unlink()
            return True
        except OSError:
            logger.debug("[session] 删除计划文档失败 %s", target, exc_info=True)
            return False

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(item: dict) -> bool:
        async with sem:
            return await asyncio.to_thread(_delete_one, item)

    results = await asyncio.gather(*(_one(item) for item in wanted), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def _remove_session_assets(attachments: set[str], checkpoints: set[str],
                                 plan_docs: list[dict] | None = None) -> int:
    """删除写事务提交后清理附件目录、孤儿备份文件与计划文档，返回删除的文件/目录数。

    三段各自 try：任何一段抛错都不该连带跳过其余清理。失败只记日志——
    库里的行已经删掉，磁盘残留属于可事后清理的问题，不能反过来报删除失败。
    """
    removed = 0
    try:
        removed += await remove_orphan_uploads(attachments)
    except Exception:  # noqa: BLE001
        logger.warning("[session] 清理附件目录失败（不影响删除结果）", exc_info=True)
    try:
        removed += await remove_orphan_checkpoints(checkpoints)
    except Exception:  # noqa: BLE001
        logger.warning("[session] 清理回滚备份文件失败（不影响删除结果）", exc_info=True)
    if plan_docs:
        try:
            removed += await remove_orphan_plan_docs(plan_docs)
        except Exception:  # noqa: BLE001
            logger.warning("[session] 清理计划文档失败（不影响删除结果）", exc_info=True)
    return removed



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


async def session_flags_batch(db: AsyncSession, sessions: list[Session]) -> dict[int, SessionFlags]:
    """批量计算会话列表的运行态字段：固定 5 条聚合查询，替代逐会话多条查询。

    plan-156-620：会话列表此前对每个会话串行跑 has_running / workflow_running /
    has_interrupted / last_activity / running_started 五条查询（N+1）。
    百余个会话时单次 /sessions 要 5~6 秒，启动、切会话、任何触发列表刷新的操作都被拖慢。

    plan-522-2209：第 5 条聚合给出「计划待确认」（awaiting_confirmation）的会话与最早 turn id。
    侧栏等待图标要覆盖所有会话，必须走这条批量口径，不要退化成逐会话查询。
    """
    ids = [s.id for s in sessions]
    running: dict[int, str | None] = {}
    interrupted: set[int] = set()
    wf_running: set[int] = set()
    last_msg: dict[int, str | None] = {}
    awaiting: dict[int, int] = {}
    for i in range(0, len(ids), _FLAGS_BATCH):
        chunk = ids[i:i + _FLAGS_BATCH]
        for sid, started in (await db.execute(
            select(Turn.session_id, func.max(Turn.started_at))
            .where(Turn.session_id.in_(chunk), Turn.status == "running")
            .group_by(Turn.session_id)
        )).all():
            running[sid] = started
        interrupted.update((await db.execute(
            select(Turn.session_id)
            .where(Turn.session_id.in_(chunk), Turn.status == "interrupted")
            .distinct()
        )).scalars().all())
        wf_running.update((await db.execute(
            select(WorkflowRun.session_id)
            .where(WorkflowRun.session_id.in_(chunk), WorkflowRun.status == "running")
            .distinct()
        )).scalars().all())
        for sid, ts in (await db.execute(
            select(Message.session_id, func.max(Message.created_at))
            .where(Message.session_id.in_(chunk), Message.deleted.is_(False))
            .group_by(Message.session_id)
        )).all():
            last_msg[sid] = ts
        # plan-522-2209：计划待确认（取最早一条，多个时以先到的方案为准）
        for sid, tid in (await db.execute(
            select(Turn.session_id, func.min(Turn.id))
            .where(Turn.session_id.in_(chunk), Turn.status == "awaiting_confirmation")
            .group_by(Turn.session_id)
        )).all():
            awaiting[sid] = tid
    return {
        s.id: SessionFlags(
            has_running=s.id in running,
            workflow_running=s.id in wf_running,
            has_interrupted_turn=s.id in interrupted,
            last_activity_at=last_msg.get(s.id) or s.created_at,
            running_started_at=running.get(s.id),
            plan_awaiting=s.id in awaiting,
            plan_awaiting_turn_id=awaiting.get(s.id),
        )
        for s in sessions
    }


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
