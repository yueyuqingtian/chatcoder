"""轮次计划、任务控制、用量和产物。"""
import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.enums import MsgType, SenderType
from app.gateway.schemas import ArtifactOut, RevertLockOut, TaskConfirmBody, TaskOut, TurnSnapshotOut
from app.orchestration import engine
from app.persistence.database import get_db
from app.services import message_service, project_service, rollback_service, session_service, task_service, turn_service

logger = logging.getLogger(__name__)


async def _require_live_turn(db: AsyncSession, turn_id: int):
    # plan-20261103-fork：服务端保护继承历史，不能仅隐藏客户端按钮。
    turn = await turn_service.get_turn(db, turn_id)
    if turn is not None and turn.inherited:
        raise HTTPException(409, "继承的历史记录仅供查看，请发送新消息继续")


async def get_session_usage(session_id: int, db: AsyncSession = Depends(get_db)):
    """返回当前会话的 token 占用估算 + context_window。

    前端 switchSession 后调用此接口，解决重启后 usage 为 null、占用显示 0% 的问题。
    仅统计主线程（thread_id IS NULL）消息，子代理线程不计入主会话占用。
    """
    from app.orchestration.token_counter import messages_token_total, get_agent_context_window
    from app.services import session_service
    from sqlalchemy import select
    from app.persistence.models.message import Message

    session = await session_service.get_session(db, session_id)
    if session is None:
        raise HTTPException(404, "会话不存在")

    # plan-20261216：已知真实占用时仅在索引上计数，避免切换会话读取整段 JSON。
    from sqlalchemy import func
    from app.core.enums import MsgType
    from app.services.message_window import scope
    filters = (*scope(session_id, None), Message.msg_type.in_(
        (MsgType.TEXT.value, MsgType.TOOL_CALL.value, MsgType.TOOL_RESULT.value)))
    if session.last_prompt_tokens and session.last_prompt_tokens > 0:
        count = await db.scalar(select(func.count()).select_from(Message).where(*filters))
        total_tokens, _source = session.last_prompt_tokens, "api_last"
    else:
        import asyncio
        msgs = list(await db.scalars(select(Message).where(*filters).order_by(Message.id)))
        count = len(msgs)
        total_tokens = await asyncio.to_thread(messages_token_total, msgs)
        _source = "est"

    # 获取 context_window：优先 session.model_id，否则用默认
    context_window = 0
    if session.model_id:
        from app.persistence.models.model_reg import Model
        model = await db.get(Model, session.model_id)
        if model and model.context_window:
            context_window = model.context_window
    if context_window == 0:
        from app.core.config import settings
        context_window = settings.default_context_window

    return {
        "total": total_tokens,
        "context_window": context_window,
        "message_count": count,
        "input": total_tokens,
        "cached_input": 0,
        "output": 0,
        "reasoning_output": 0,
        "agent_name": "main",
        "source": _source,  # v1.1: api_last=最后一次 API 真实占用 / est=本地估算
    }


async def list_tasks(session_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import turn_cards
    return await turn_cards.tasks(db, session_id)


async def retry_task_step(turn_id: int, task_id: int, db: AsyncSession = Depends(get_db)):
    """重试失败/已取消的步骤：后台重新执行该步的子代理。"""
    from app.persistence.models.task import Task
    step = await db.get(Task, task_id)
    if step is None or step.turn_id != turn_id or step.kind != "step":
        raise HTTPException(404, "步骤不存在")
    if step.status not in ("failed", "cancelled"):
        raise HTTPException(409, "仅失败或已取消的步骤可重试")

    async def _run_retry():
        from app.persistence.database import async_session_factory
        async with async_session_factory() as session_db:
            try:
                result = await engine.retry_failed_step(session_db, turn_id=turn_id, task_id=task_id)
                if result.get("error"):
                    from app.gateway.ws import manager as ws_manager

                    row = await session_db.get(Task, task_id, populate_existing=True)
                    if row is not None and row.status in ("failed", "cancelled"):
                        row.note = str(result["error"])
                        await session_db.commit()
                        await ws_manager.broadcast(row.session_id, {
                            "event": "task.updated",
                            "payload": {"task_id": task_id, "status": row.status, "note": row.note},
                        })
            except Exception:
                await session_db.rollback()
                logger.exception("步骤重试失败 turn=%s task=%s", turn_id, task_id)
                # v1.1: 重试异常兜底：把 step 标 failed 并广播 task.updated，避免永久 running
                try:
                    from app.gateway.ws import manager as ws_manager
                    step_row = await session_db.get(Task, task_id)
                    if step_row is not None:
                        step_row.status = "failed"
                        step_row.note = "执行异常"
                        await session_db.commit()
                        await ws_manager.broadcast(step_row.session_id, {
                            "event": "task.updated",
                            "payload": {"task_id": task_id, "status": "failed", "note": "执行异常"},
                        })
                except Exception:
                    logger.debug("步骤异常态落库失败", exc_info=True)

    asyncio.get_event_loop().create_task(_run_retry())
    return {"ok": True}


async def confirm_plan_turn(turn_id: int, body: TaskConfirmBody,
                            db: AsyncSession = Depends(get_db)):
    """v38 (plan-482): 确认/取消方案文档；不再涉及任何 group/steps。

    步骤由主代理在确认后用 todo_write 自主重建（见 engine.execute_confirmed_plan），
    系统不再预生成待确认的步骤列表。
    """
    await _require_live_turn(db, turn_id)
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        raise HTTPException(404, "turn 不存在")
    if turn.status != "awaiting_confirmation":
        raise HTTPException(409, "该方案已处理或不在待确认状态")

    # 确认执行 = 用户授权执行：计划模式会话切换为 agent（智能体模式，
    # plan-75-332：原 accept_edits 已取消，它的能力与 agent 完全相同），
    # 使后续执行 turn 不再被 plan 写盘拦截。
    # v26: 仅「接受」时切换权限；「取消」= 停止任务，会话保持 plan 模式。
    # plan_restore_after_turn 粘性机制已移除：确认后的 agent 保持到手动切换。
    _session = await session_service.get_session(db, turn.session_id)
    _permission_mode = None
    if body.accepted and _session is not None and _session.permission_mode == "plan":
        await session_service.patch_session(_session.id, permission_mode="agent")
        _permission_mode = "agent"

    # plan-644: 计划生命周期流转（数据库为真值源，文档头元数据行冗余标注）
    _workspace = ""
    try:
        _ws = _session.worktree_path if _session else ""
        if not _ws and _session is not None and _session.project_id:
            _project = await project_service.get_project(db, _session.project_id)
            _ws = _project.path if _project else ""
        _workspace = _ws or ""
    except Exception:
        _workspace = ""
    await turn_service.patch_turn(turn_id, plan_status="confirmed" if body.accepted else "cancelled")
    _plan_status = "confirmed" if body.accepted else "cancelled"
    if _workspace and turn.plan_doc_path:
        engine._stamp_plan_doc(_workspace, turn.plan_doc_path, _plan_status)

    # plan-865: 计划确认/取消消息落库——数据库时间线的"确认"位置，前端计划卡原位更新状态
    try:
        await message_service.create_message(
            db, session_id=turn.session_id, turn_id=turn_id,
            sender_type=SenderType.SYSTEM.value, msg_type=MsgType.PLAN.value,
            content={
                "plan_doc_path": turn.plan_doc_path or "",
                "plan_status": _plan_status,
                "text": "方案已确认，开始执行" if body.accepted else "方案已取消，任务停止",
            },
        )
    except Exception:
        logger.debug("[confirm] PLAN 确认消息落库失败(非阻塞)", exc_info=True)

    if not body.accepted:
        # 取消 = 停止任务：turn 置 cancelled，不启动任何执行。
        await turn_service.update_turn_status(
            db, turn_id, "cancelled", summary="方案已取消，任务停止", completed=True,
        )
        await task_service.cancel_turn_tasks(db, turn.session_id, turn_id)
        from app.orchestration.agent_events import broadcast, broadcast_turn_updated
        await broadcast_turn_updated(turn.session_id, turn_id, "cancelled")
        return {"ok": True, "mode": "cancelled", "permission_mode": _permission_mode}

    await turn_service.update_turn_status(db, turn_id, "running")
    # plan-282-1422: 确认执行复用规划 turn（execute_confirmed_plan 不新建 turn）——
    # 必须广播本 turn 已回到 running，否则前端 turns 列表里该行仍是
    # awaiting_confirmation（终态），计划轮的首条用户消息操作行会被判为"已结束"
    # 而在执行期间常驻复制/回滚按钮。
    from app.orchestration.agent_events import broadcast_turn_updated
    await broadcast_turn_updated(turn.session_id, turn_id, "running")

    async def _run_plan():
        from app.persistence.database import async_session_factory
        async with async_session_factory() as session_db:
            try:
                await engine.execute_confirmed_plan(session_db, turn_id=turn_id)
            except Exception:
                await session_db.rollback()
                logger.exception("确认方案执行失败 turn=%s", turn_id)

    from app.orchestration.engine import _turn_tasks
    _turn_tasks[turn_id] = asyncio.get_event_loop().create_task(_run_plan())
    return {"ok": True, "mode": "confirmed", "permission_mode": _permission_mode}


async def list_session_artifacts(session_id: int, db: AsyncSession = Depends(get_db)):
    """产物聚合（v12）：Artifact 表全量（含 title/summary/files），前端按任务分组展示。"""
    from app.services import turn_cards
    return await turn_cards.artifacts(db, session_id)


async def list_session_products(session_id: int, db: AsyncSession = Depends(get_db)):
    """摘要面板「产物」：本会话写过且现在仍存在的文件（删除的、本轮新建又删除的不算）。"""
    from app.services.rollback_view_target import product_workspace

    workspace = await product_workspace(db, session_id)
    if not workspace:
        return {"files": []}
    return {"files": await rollback_service.session_product_paths(db, session_id, workspace)}


async def list_snapshots(session_id: int, db: AsyncSession = Depends(get_db)):
    from .snapshot_views import list_for_panel

    return await list_for_panel(db, session_id)


async def get_revert_lock(session_id: int, db: AsyncSession = Depends(get_db)):
    """撤销顺序锁（plan-20261018-turn-changes）：只有最新有写盘记录的 turn 可撤销。"""
    try:
        return RevertLockOut(**await rollback_service.revert_lock(db, session_id))
    except Exception as e:
        logger.warning("[revert] 查询撤销锁失败: session=%s err=%s", session_id, e, exc_info=True)
        raise HTTPException(500, str(e))


async def list_audit(session_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import turn_cards
    return await turn_cards.audit(db, session_id)


def register(router: APIRouter) -> None:
    """按历史声明顺序挂载到 /turns，共用一层路由表。"""
    router.get("/sessions/{session_id}/usage")(get_session_usage)
    router.get("/sessions/{session_id}/tasks", response_model=list[TaskOut])(list_tasks)
    router.post("/{turn_id}/tasks/{task_id}/retry", response_model=dict)(retry_task_step)
    router.post("/{turn_id}/plan/confirm", response_model=dict)(confirm_plan_turn)
    router.get("/sessions/{session_id}/artifacts", response_model=list[ArtifactOut])(list_session_artifacts)
    router.get("/sessions/{session_id}/products")(list_session_products)
    router.get("/sessions/{session_id}/snapshots", response_model=list[TurnSnapshotOut])(list_snapshots)
    router.get("/sessions/{session_id}/revert_lock", response_model=RevertLockOut)(get_revert_lock)
    router.get("/sessions/{session_id}/audit", response_model=list)(list_audit)
