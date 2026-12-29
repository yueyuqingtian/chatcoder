"""会话运行态收尾、外键安全的级联清理和单写事务。"""
import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Session
from .session_assets import (
    _CHUNK, _chunks, _remove_session_assets, collect_session_attachments,
    collect_session_checkpoints, collect_session_plan_docs, purge_session_tool_outputs,
)

logger = logging.getLogger("app.services.session_service")


# 「未结束」的工作流程序状态：与 runtime.cancel_session_programs 的取值保持一致（设计 §5.3）。
_OPEN_WORKFLOW_STATUSES = ("draft", "running", "waiting_human", "paused")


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
