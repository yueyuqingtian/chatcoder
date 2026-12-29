"""轮次（turn）路由：发消息、查询、取消、回滚、续跑、变更审核。"""
import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.enums import MsgType, SenderType
from app.gateway.schemas import (FileChangeOut, FileDiffOut, ReviewBatchBody,
                                 RevertFilesResult,
                                 RollbackConflict, RollbackPreviewFile, RollbackPreviewOut,
                                 RollbackResult, TurnCreate, TurnInjectBody, TurnOut, TurnSnapshotOut)
from app.orchestration import engine
from app.persistence.database import get_db
from app.services import audit_service, message_service, project_service, rollback_service, session_service, turn_service
from app.services.attachment_service import checked_uploads
from app.services.session_context_service import ContextReadError, validate_refs

# 保留旧模块供测试、插件和内部直接调用的导出；子路由仍只注册一次。
from . import turn_activity, turn_history
from .turn_activity import (
    _require_live_turn, get_session_usage as get_session_usage, list_tasks as list_tasks,
    retry_task_step as retry_task_step, confirm_plan_turn as confirm_plan_turn,
    list_session_artifacts as list_session_artifacts, list_session_products as list_session_products,
    list_snapshots as list_snapshots, get_revert_lock as get_revert_lock, list_audit as list_audit,
)
from .turn_history import (
    message_page as message_page, search_messages as search_messages, message_outline as message_outline,
    list_messages as list_messages, list_session_subagents as list_session_subagents,
    _subagent_display_status as _subagent_display_status, _settle_stale_subagent as _settle_stale_subagent,
    cancel_session_subagent as cancel_session_subagent,
)

router = APIRouter(prefix="/turns", tags=["turns"])

logger = logging.getLogger(__name__)


async def _write_model_divider_if_changed(db: AsyncSession, session_id: int, model_id: int,
                                         *, turn_id: int | None = None,
                                         before_message_id: int | None = None) -> None:
    """上一条主线程用户消息记录的模型与本次不同 → 写一条模型切换分割线（非阻塞）。

    历史消息没有 model_id（本字段新增前发送的）时不写：无法判断是否真的换过模型。
    同一会话里来回切多次再发送，只按「上次发送 vs 本次发送」比较，天然只留一条。

    before_message_id：本次新用户消息已入库时传入其 id，回看该 id 之前的用户消息——
    否则查询到的「最新用户消息」就是刚插入的这一条，永远判定为「没换模型」。
    turn_id：让分割线归属新的一轮，前端才能把它渲染在「新用户消息之后、AI 执行之前」。
    """
    try:
        from app.persistence.models.message import Message
        from app.persistence.models.model_reg import Model, Provider

        conditions = [
            Message.session_id == session_id,
            Message.deleted == False,  # noqa: E712 撤销（回滚）的消息是软删
            Message.thread_id.is_(None),
            Message.sender_type == SenderType.USER.value,
        ]
        if before_message_id is not None:
            conditions.append(Message.id < int(before_message_id))
        last = await db.scalar(
            select(Message).where(*conditions).order_by(Message.id.desc()).limit(1)
        )
        prev_id = (last.content or {}).get("model_id") if last is not None and isinstance(last.content, dict) else None
        if not prev_id or int(prev_id) == model_id:
            return
        model = await db.get(Model, model_id)
        if model is None:
            return
        provider_name = ""
        if model.provider_id:
            prov = await db.get(Provider, model.provider_id)
            provider_name = prov.name if prov else ""
        provider_name = provider_name or (model.provider or "")
        label = f"{provider_name} / {model.name}" if provider_name else model.name
        await session_service.create_system_message(
            db, session_id=session_id,
            content={"text": f"已切换至 {label}", "divider": "model_changed",
                     "model_id": model_id, "provider": provider_name, "model": model.name},
            turn_id=turn_id,
        )
    except Exception:
        logger.warning("[turns] 模型切换分割线写入失败(非阻塞)", exc_info=True)


@router.post("", response_model=TurnOut)
async def create_turn(body: TurnCreate, db: AsyncSession = Depends(get_db)):
    """发送消息并启动一个 turn（异步执行，立即返回 turn）。"""
    session = await session_service.get_session(db, body.session_id)
    if session is None:
        raise HTTPException(404, "会话不存在")

    # plan-20261103-fork：工作树失效不能静默回退主目录，也不能先写入用户消息。
    if session.fork_info and session.worktree_path:
        from pathlib import Path
        if not Path(session.worktree_path).is_dir():
            raise HTTPException(409, "分支的工作目录已不存在，请先恢复该目录或重新配置工作区")

    try:
        body.refs = await validate_refs(db, body.refs, body.session_id)
    except ContextReadError as exc:
        raise HTTPException(404 if exc.code == "NOT_FOUND" else 400, detail=str(exc)) from exc

    if body.attachments:
        body.attachments = await checked_uploads(body.attachments)

    # 用户消息入库（v14: 附件以文件地址形式持久化到 content.attachments，
    # 前端从历史消息可直接展示附件卡片并点击预览）
    user_content: dict = {"text": body.content}
    # plan-20261017-ux-overhaul 阶段 D：用户消息记下本次实际使用的模型。切换提示由
    # `_write_model_divider_if_changed` 在本条消息入库并广播之后写入（见下方调用点），
    # 保证提示落在「新用户消息之后、AI 执行之前」，而不是上一轮的操作按钮前面。
    _effective_model_id = body.model_id or session.model_id
    if _effective_model_id:
        user_content["model_id"] = int(_effective_model_id)
    if body.attachments:
        user_content["attachments"] = body.attachments
    # plan-308-1542 需求2: 引用 chips 结构化落库（消息流据此渲染带图标芯片）
    if getattr(body, "refs", None):
        user_content["refs"] = body.refs
    user_msg = await message_service.create_message(
        db, session_id=body.session_id,
        sender_type=SenderType.USER.value,
        msg_type=MsgType.TEXT.value,
        content=user_content,
        broadcast=False,
    )
    turn_id = await turn_service.create_turn(db, session_id=body.session_id, user_message_id=user_msg.id)
    # 用户发新消息 = 默认取消上一条未处理的「下一步建议」（刷新 / 重进会话后也不再展示）
    try:
        from app.services import suggestion_service
        await suggestion_service.dismiss_pending_for_session(body.session_id)
    except Exception:
        logger.debug("发送时取消待处理建议失败(非阻塞)", exc_info=True)
    # 回填用户消息的 turn_id：保证前端按 turn 分组时用户消息归入该 turn，
    # 且（消息按 id 升序）用户消息排在 AI 回复之前（修复消息顺序颠倒）
    # ——经写引擎单写线程补丁（无锁单写者）
    await message_service.patch_message(user_msg.id, turn_id=turn_id)
    # plan-41-227: patch 只改库、不回填本对象——广播 payload 必须自带 turn_id，
    # 否则前端按 turn 分组时会把该消息当成独立条目排到消息流末尾。
    user_msg.turn_id = turn_id
    # plan-156-620：标题归纳改为后台任务（完成后自行广播 session.updated），
    # 不再在发送请求里同步等模型——此前首条消息的发送会被拖慢最多 8 秒。
    session_service.schedule_auto_title(session, body.content)
    # v37: 用户消息落库时间即会话最新活动时间（侧栏排序依据）
    _last_activity = str(user_msg.created_at) if user_msg.created_at is not None else None

    # plan-95: 快照在 turn 创建时同步落库（create_turn_snapshot 幂等）——此前快照由
    # 后台 engine 创建，用户"发送后立即停止"时后台任务可能在建快照前被取消，
    # 快照永久缺失，回滚预览报「该 turn 无快照」。turn 从创建起即有快照兜底。
    try:
        ws_path = session.worktree_path or ""
        if not ws_path and session.project_id:
            _project = await project_service.get_project(db, session.project_id)
            ws_path = _project.path if _project else ""
        if ws_path:
            await rollback_service.create_turn_snapshot(
                db, session_id=body.session_id, turn_id=turn_id,
                workspace=ws_path, user_message_id=user_msg.id,
            )
    except Exception:
        logger.debug("turn 快照预创建失败(非阻塞)", exc_info=True)

    # 标题在用户消息入库后立即同步，不依赖后台 turn 是否成功完成。
    if _last_activity:
        try:
            from app.orchestration.agent_events import broadcast
            await broadcast(body.session_id, {
                "event": "session.updated",
                # v37: last_activity_at 让侧栏「按最近活动」排序即时生效——
                # 此前只有整表刷新（进/出设置页）才更新，表现为"发消息后会话不上移"。
                "payload": {
                    "session_id": body.session_id,
                    **({"last_activity_at": _last_activity} if _last_activity else {}),
                },
            })
        except Exception:
            logger.debug("会话标题广播失败", exc_info=True)

    # 广播用户消息到前端（带 turn_id），实现即时显示
    try:
        from app.gateway.ws import manager as ws_manager
        from app.services.message_service import _to_out
        await ws_manager.broadcast(body.session_id, {
            "event": "message.created",
            "payload": {"msg": _to_out(user_msg).model_dump()},
        })
    except Exception:
        pass

    # plan-20261017-ux-overhaul 阶段 D：模型切换提示在「用户消息入库 + 广播」**之后**、
    # AI 开始执行之前写入，且显式归属本轮 turn——这样它在时间线里落在
    # 「新用户消息之后、AI 输出之前」。
    # 旧实现在用户消息之前写入且不带 turn_id，前端会把无 turn 的系统消息并入上一个 turn，
    # 表现为提示出现在上一轮操作按钮组前面（用户反馈）。
    if _effective_model_id:
        await _write_model_divider_if_changed(
            db, body.session_id, int(_effective_model_id),
            turn_id=turn_id, before_message_id=user_msg.id,
        )

    # v0.3.1 (plan-190-898): 提前将全部 ORM 字段解构成纯 Python 标量变量。
    # 彻底杜绝两大致命错误：
    # 1. 后台异步任务 _run() 中穿透引用当前请求会话 db 中的 turn 对象。当前请求返回后会话已关闭，
    #    _run 在事件循环调度时访问 turn.id 会触发同步 reload 抛 MissingGreenlet 导致后台任务暴毙（前端永远等待响应）；
    # 2. 响应返回给 FastAPI 序列化时访问已过期 ORM 实例属性触发 MissingGreenlet 500 报错。
    _new_turn = await turn_service.get_turn(db, turn_id)  # async 只读换取标量
    session_id = int(body.session_id)
    user_msg_id = _new_turn.user_message_id
    turn_status = _new_turn.status
    turn_summary = _new_turn.summary
    token_usage = _new_turn.token_usage or 0
    started_at = _new_turn.started_at
    completed_at = _new_turn.completed_at
    plan_doc_path = _new_turn.plan_doc_path
    plan_status = _new_turn.plan_status
    attachments = body.attachments
    reasoning_effort = body.reasoning_effort
    mode = body.mode
    model_id = body.model_id

    # 异步执行 turn（后台任务）
    async def _run():
        from app.persistence.database import async_session_factory
        async with async_session_factory() as s:
            try:
                await engine.start_turn(
                    s, turn_id=turn_id, attachments=attachments,
                    reasoning_effort=reasoning_effort, mode=mode, model_id=model_id,
                )
                await s.commit()
            except Exception:
                await s.rollback()
                # v1.1: 异常也必须关 turn——否则 DB 永远 running，左侧会话永远转圈
                logger.exception("turn 执行异常 turn=%s", turn_id)
                try:
                    await turn_service.update_turn_status(s, turn_id, "failed",
                                                          summary="执行异常", completed=True)
                    await s.commit()
                    from app.gateway.ws import manager as ws_manager
                    await ws_manager.broadcast(session_id, {
                        "event": "turn.updated",
                        # 携带 session_id（串会话修复）：前端据此丢弃迟到/串通道的旧会话事件
                        "payload": {"turn_id": turn_id, "status": "failed",
                                    "session_id": session_id},
                    })
                except Exception:
                    logger.debug("turn 异常态落库失败", exc_info=True)
            finally:
                from app.orchestration.engine import _turn_tasks
                _turn_tasks.pop(turn_id, None)

    task = asyncio.get_event_loop().create_task(_run())
    from app.orchestration.engine import _turn_tasks
    _turn_tasks[turn_id] = task

    return TurnOut(
        id=turn_id,
        session_id=session_id,
        user_message_id=user_msg_id,
        status=turn_status,
        summary=turn_summary,
        token_usage=token_usage,
        started_at=started_at,
        completed_at=completed_at,
        plan_doc_path=plan_doc_path,
        plan_status=plan_status,
    )


class TurnSummaryOut(TurnOut):
    # 仅显式请求，保留旧接口的字段集。None 代表尚不能排除变更。
    has_write_records: bool | None = None


@router.get("/sessions/{session_id}", response_model=list[TurnSummaryOut], response_model_exclude_unset=True)
async def list_turns(session_id: int, db: AsyncSession = Depends(get_db), with_change_hint: bool = False):
    if with_change_hint:
        return await turn_service.list_turns_with_change_hint(db, session_id)
    return await turn_service.list_turns(db, session_id)


@router.post("/{turn_id}/inputs", response_model=dict)
async def inject_turn_input(turn_id: int, body: TurnInjectBody, db: AsyncSession = Depends(get_db)):
    """plan-547: 向运行中的 turn 注入用户消息（下次 LLM 调用前传达，不新开 turn）。

    turn 未在运行时返回 queued=false，前端走出队直发兜底。
    """
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        raise HTTPException(404, "turn 不存在")
    # plan-20261104-session-mentions：引用先校验与持久化，再送进模型队列。
    if engine.running_turn_id(turn.session_id) != turn_id:
        return {"ok": False, "queued": False, "error": "turn_not_running"}
    try:
        body.refs = await validate_refs(db, body.refs, turn.session_id)
    except ContextReadError as exc:
        raise HTTPException(404 if exc.code == "NOT_FOUND" else 400, detail=str(exc)) from exc
    if body.attachments:
        body.attachments = await checked_uploads(body.attachments)
    # 用户消息立即入库并广播（消息流即时显示；注入内容在下次 LLM 调用前进入上下文）
    user_content: dict = {"text": body.content}
    if body.attachments:
        user_content["attachments"] = body.attachments
    # plan-308-1542 需求2: 注入消息同样保留引用芯片
    if getattr(body, "refs", None):
        user_content["refs"] = body.refs
    # plan-41-227: turn_id 必须在**广播前**确定——此前先入库（turn_id 空）再 patch 回填，
    # 而 patch 不回填本对象，广播出去的 turn_id 是空值；前端据此把注入消息当成独立条目
    # 丢到消息流末尾「显示在底部」，直到 turn 结束整表刷新才归位（用户反馈的位置跳动）。
    # turn 已存在，直接随消息一起写入即可。
    user_msg = await message_service.create_message(
        db, session_id=turn.session_id,
        sender_type=SenderType.USER.value,
        msg_type=MsgType.TEXT.value,
        content=user_content,
        turn_id=turn_id,
        broadcast=False,
    )
    if not engine.inject_input(turn_id, {
        "request_id": body.request_id, "content": body.content,
        "attachments": body.attachments or [], "refs": body.refs or [], "model_id": body.model_id,
    }):
        # 落库期间轮次可能已结束；隐藏未入队消息，让前端回退常规发送，避免重复与残留权限。
        await message_service.patch_message(user_msg.id, deleted=True)
        return {"ok": False, "queued": False, "error": "turn_not_running"}
    from app.orchestration import todo_carry
    carry = await todo_carry.load_carry_steps(db, session_id=turn.session_id, turn_id=turn_id, mid_turn=True)
    if carry:
        engine.inject_input(turn_id, {"content": todo_carry.reminder_text(carry, mid_turn=True)})
    try:
        from app.gateway.ws import manager as ws_manager
        from app.services.message_service import _to_out
        await ws_manager.broadcast(turn.session_id, {
            "event": "message.created",
            "payload": {"msg": _to_out(user_msg).model_dump()},
        })
    except Exception:
        logger.debug("注入消息广播失败(非阻塞)", exc_info=True)
    try:
        from app.orchestration.agent_events import broadcast as agent_broadcast
        await agent_broadcast(turn.session_id, {
            "event": "user_input.injected",
            "payload": {"turn_id": turn_id, "request_id": body.request_id},
        })
    except Exception:
        logger.debug("user_input.injected 广播失败(非阻塞)", exc_info=True)
    return {"ok": True, "queued": True}


@router.post("/{turn_id}/cancel", response_model=dict)
async def cancel_turn(turn_id: int, source: str = Query("unknown"),
                      db: AsyncSession = Depends(get_db)):
    """停止运行中的 turn。

    source 由调用方标注来源（main / pet / unknown）——仅用于审计定位，不参与判定。
    plan-365-1790：停止入口此前无任何留痕，日志轮转后无法回答“谁在何时停止了任务”，
    故在此记录来源并落 audit_logs（库内持久，不受日志轮转影响）。
    """
    turn = await turn_service.get_turn(db, turn_id)
    _session_id = int(turn.session_id) if turn is not None else None
    logger.warning(
        "[cancel] REST 收到停止请求 turn=%s session=%s source=%s",
        turn_id, _session_id, source,
    )
    try:
        await audit_service.log(db, action="turn.cancel", session_id=_session_id,
                                turn_id=turn_id, detail={"source": source})
    except Exception:
        logger.warning("[cancel] 审计落库失败 turn=%s", turn_id, exc_info=True)
    ok = await engine.cancel_turn(turn_id, source=source)
    if not ok and turn is None:
        raise HTTPException(404, "turn 不存在")
    return {"ok": ok}


@router.post("/{turn_id}/resume", response_model=TurnOut)
async def resume_turn(turn_id: int, db: AsyncSession = Depends(get_db)):
    await _require_live_turn(db, turn_id)
    """断点续跑：将 interrupted turn 重新置为 running 并启动。"""
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        raise HTTPException(404, "turn 不存在")
    if turn.status != "interrupted":
        raise HTTPException(400, "仅 interrupted 状态的 turn 可续跑")
    await turn_service.update_turn_status(db, turn_id, "running")

    # v0.3.1: 提取纯标量变量，禁止闭包在请求返回后访问已关闭会话的 ORM 属性
    session_id = int(turn.session_id)
    user_msg_id = turn.user_message_id
    started_at = turn.started_at
    completed_at = turn.completed_at
    plan_doc_path = turn.plan_doc_path
    plan_status = turn.plan_status
    token_usage = turn.token_usage or 0

    async def _run():
        from app.persistence.database import async_session_factory
        async with async_session_factory() as s:
            try:
                await engine.start_turn(s, turn_id=turn_id)
                await s.commit()
            except Exception:
                await s.rollback()
                # v1.1: 续跑异常同样必须关 turn（避免 DB 永远 running）
                logger.exception("turn 续跑执行异常 turn=%s", turn_id)
                try:
                    await turn_service.update_turn_status(s, turn_id, "failed",
                                                          summary="执行异常", completed=True)
                    await s.commit()
                    from app.gateway.ws import manager as ws_manager
                    await ws_manager.broadcast(session_id, {
                        "event": "turn.updated",
                        # 携带 session_id（串会话修复）：与首轮启动的异常兜底同口径
                        "payload": {"turn_id": turn_id, "status": "failed",
                                    "session_id": session_id},
                    })
                except Exception:
                    logger.debug("turn 异常态落库失败", exc_info=True)

    from app.orchestration.engine import _turn_tasks
    task = asyncio.get_event_loop().create_task(_run())
    _turn_tasks[turn_id] = task
    # v0.3.1: 绝杀 MissingGreenlet——显式构造纯 Pydantic DTO 返回
    return TurnOut(
        inherited=getattr(turn, "inherited", False),
        id=turn_id,
        session_id=session_id,
        user_message_id=user_msg_id,
        status="running",
        summary=turn.summary,
        token_usage=token_usage,
        started_at=started_at,
        completed_at=completed_at,
        plan_doc_path=plan_doc_path,
        plan_status=plan_status,
    )


@router.post("/{turn_id}/rollback", response_model=RollbackResult)
async def rollback(turn_id: int, restore_to_composer: bool = True, allow_partial: bool = False,
                   db: AsyncSession = Depends(get_db)):
    await _require_live_turn(db, turn_id)
    """回滚指定 turn（精确文件恢复 + 消息软删 + 可回填输入框）。

    存在与手动改动冲突的文件时默认整体拒绝（409，附冲突清单，未改动任何内容）；
    allow_partial=true 时跳过冲突文件、回滚其余，由用户在确认弹窗里明确选择。
    """
    try:
        result = await rollback_service.rollback_turn(
            db, turn_id=turn_id, restore_to_composer=restore_to_composer, allow_partial=allow_partial,
        )
        if not result.get("ok"):
            if result.get("code") == "conflict":
                # 错误体是纯文本：列出冲突文件，便于界面直接展示（结构化清单见回滚预览接口）
                paths = [c.get("path", "") for c in result.get("conflicts", [])]
                shown = "、".join(paths[:5]) + (" 等" if len(paths) > 5 else "")
                raise HTTPException(409, detail=f"{result.get('reason', '存在冲突')}：{shown}")
            raise HTTPException(400, result.get("reason", "回滚失败"))
        return result
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/{turn_id}/rollback_preview", response_model=RollbackPreviewOut)
async def rollback_preview(turn_id: int, db: AsyncSession = Depends(get_db)):
    await _require_live_turn(db, turn_id)
    """回滚预览：计算本次回滚将撤销的文件及回滚前后内容（不修改任何文件）。

    前端确认弹窗据此展示文件清单与 diff 对比，供用户审核后确认执行。
    """
    try:
        data = await rollback_service.build_turn_preview(db, turn_id)
        return RollbackPreviewOut(
            ok=True, turn_id=turn_id,
            files=[RollbackPreviewFile(**f) for f in data["files"]],
            conflicts=[RollbackConflict(**c) for c in data["conflicts"]],
            affected=data["affected"],
        )
    except LookupError:
        raise HTTPException(404, "该 turn 无快照")
    except ValueError as e:
        raise HTTPException(400, str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/{turn_id}/revert_files", response_model=RevertFilesResult)
async def revert_files(turn_id: int, allow_partial: bool = False,
                       turn_ids: str | None = Query(None),
                       db: AsyncSession = Depends(get_db)):
    await _require_live_turn(db, turn_id)
    """仅撤销该轮（含并入的续跑轮）的文件改动（plan-20261018-turn-changes）。

    与 /rollback 的区别：不删消息、不改 turn.status、不回填输入框，只把该轮写盘改动
    反向应用。撤销顺序严格从新到旧，仍有更晚轮次写盘记录时返回 409 order_violation；
    存在手动改动冲突时默认整体拒绝（409 conflict），allow_partial=true 时跳过冲突文件。
    plan-20261026-round-changes: 传 turn_ids 时按整轮一次撤销（续跑轮与基底轮共用一张卡）。
    """
    try:
        session_id, _ = await rollback_service.resolve_turn_workspace(db, turn_id)
        extra = await _round_extra_turn_ids(db, turn_id, session_id, turn_ids) if session_id else []
        result = await rollback_service.revert_turn_files(
            db, turn_id=turn_id, allow_partial=allow_partial, extra_turn_ids=extra,
        )
    except Exception as e:
        logger.exception("[revert] 撤销文件改动失败 turn=%s", turn_id)
        raise HTTPException(500, str(e))

    if result.get("ok"):
        return RevertFilesResult(**result)

    code = result.get("code") or "apply_failed"
    detail = {
        "code": code,
        "message": result.get("reason") or "撤销失败",
        "turn_id": turn_id,
        "conflicts": result.get("conflicts") or [],
        "later_turn_ids": result.get("later_turn_ids") or [],
    }
    # 409：顺序门控 / 手动改动冲突 / 已回滚，均属「当前状态不允许撤销」
    status_code = 409 if code in ("order_violation", "conflict", "rolled_back") else 400
    raise HTTPException(status_code, detail=detail)


# ── 变更审核（v11）──

async def _round_extra_turn_ids(db: AsyncSession, turn_id: int, session_id: int,
                                raw: str | None) -> list[int]:
    """解析整轮 id（并入基底轮的续跑轮，plan-20261026-round-changes）。

    只接受**本会话、比基底轮更晚、且由系统续跑触发**的轮次——整轮聚合的语义仅限
    「这一轮 + 这一轮结束后台事件唤醒的续跑轮」，不能把用户另起的新轮或更早轮并进来。
    续跑轮的用户消息带 subagent_wakeup / workflow_wakeup / goal_continuation 标记
    （见前端 timeline 的 SYSTEM_CONTINUATION_KINDS），据此判定。
    """
    if not raw:
        return []
    from app.persistence.models.message import Message
    from app.persistence.models.turn import Turn

    wanted: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part.isdigit():
            continue
        tid = int(part)
        if tid > turn_id and tid not in wanted:
            wanted.append(tid)
    if not wanted:
        return []
    res = await db.execute(
        select(Turn.id, Turn.user_message_id).where(
            Turn.id.in_(wanted), Turn.session_id == session_id,
        )
    )
    msg_of = {row[0]: row[1] for row in res.all()}
    if not msg_of:
        return []
    msg_ids = [m for m in msg_of.values() if m is not None]
    contents: dict[int, dict] = {}
    if msg_ids:
        mres = await db.execute(
            select(Message.id, Message.content).where(Message.id.in_(msg_ids))
        )
        for row in mres.all():
            contents[row[0]] = row[1] or {}
    out: list[int] = []
    for tid in wanted:
        if tid not in msg_of:
            continue
        content = contents.get(msg_of[tid]) or {}
        if (content.get("subagent_wakeup") is True or content.get("workflow_wakeup") is True
                or content.get("goal_continuation") is True):
            out.append(tid)
    return out


@router.get("/{turn_id}/changes", response_model=list[FileChangeOut])
async def list_turn_changes(turn_id: int, turn_ids: str | None = Query(None),
                            db: AsyncSession = Depends(get_db)):
    """变更审核清单：聚合该轮（含并入的续跑轮）的写盘记录（含审核状态），不含文件全文。"""
    try:
        from app.services.rollback_view_target import resolve_review_workspace
        session_id, workspace = await resolve_review_workspace(db, turn_id)
        if session_id is None or not workspace:
            logger.info("[review] changes 跳过(无快照/工作区): turn=%s", turn_id)
            return []
        extra = await _round_extra_turn_ids(db, turn_id, session_id, turn_ids)
        changes = await rollback_service.list_turn_changes(
            db, session_id=session_id, turn_id=turn_id, workspace=workspace,
            extra_turn_ids=extra,
        )
        logger.info("[review] changes: turn=%s extra=%s files=%s", turn_id, extra, len(changes))
        return changes
    except HTTPException:
        raise
    except Exception as e:
        logger.warning("[review] changes 失败: turn=%s err=%s", turn_id, e, exc_info=True)
        raise HTTPException(500, str(e))


@router.get("/{turn_id}/changes/diff", response_model=FileDiffOut)
async def get_change_diff(turn_id: int, path: str, call_key: str | None = None,
                          full_file: bool = False,
                          turn_ids: str | None = Query(None),
                          db: AsyncSession = Depends(get_db)):
    """单文件变更 diff：按需拉取 before/after（大文件截断），供右侧面板 DiffEditor。

    plan-89-387: 传 call_key 时只返回「这一次写盘」的变更（同轮同文件多次编辑各自独立），
    不传则回退整轮累积口径（兼容老数据）。
    plan-20261026-round-changes: 传 turn_ids 时按整轮累积口径（基底轮 + 续跑轮）。
    """
    historical_turn = await turn_service.get_turn(db, turn_id)
    if historical_turn and historical_turn.inherited:
        session = await session_service.get_session(db, historical_turn.session_id)
        writes = [w for w in (session.fork_snapshot or {}).get("writes", [])
                  if w.get("turn_id") == turn_id and w.get("path", "").replace("\\", "/") == path.replace("\\", "/")
                  and (not call_key or w.get("call_key") == call_key)]
        if not writes:
            raise HTTPException(404, "该历史记录没有保存此文件的变更详情")
        before = writes[0].get("old_content")
        after = writes[-1].get("new_content")
        if any(w.get("binary") for w in writes):
            before = writes[0].get("diff_before")
            after = writes[-1].get("diff_after")
        return rollback_service._build_diff_payload(path, before, after, single_edit=bool(call_key),
            full_file=full_file, reason="继承的历史变更，仅供查看", action={"create": "added", "delete": "deleted"}.get(writes[-1].get("op"), "modified"))
    try:
        session_id, workspace = await rollback_service.resolve_turn_workspace(db, turn_id)
        if session_id is None or not workspace:
            raise HTTPException(404, "该 turn 无快照")
        extra = await _round_extra_turn_ids(db, turn_id, session_id, turn_ids)
        diff = await rollback_service.get_file_diff(
            db, session_id=session_id, turn_id=turn_id, workspace=workspace, path=path,
            call_key=call_key, extra_turn_ids=extra, full_file=full_file,
        )
        if diff is None:
            # v36: 区分三种成因——该 turn 完全无写盘记录 / 有记录但路径不匹配。
            # 无此日志时只能看到前端一行报错，无法判断是写盘失败还是路径归一化问题。
            from app.persistence.models.rollback import RollbackWrite
            from sqlalchemy import select as _select
            _res = await db.execute(
                _select(RollbackWrite.path).where(RollbackWrite.turn_id == turn_id)
            )
            _recorded = [r[0] for r in _res.all()]
            if not _recorded:
                logger.warning(
                    "[review.diff404] turn=%s path=%s 成因=该 turn 无任何写盘记录"
                    "（写盘工具执行失败或未成功落盘），workspace=%s",
                    turn_id, path, workspace,
                )
            else:
                logger.warning(
                    "[review.diff404] turn=%s path=%s 成因=路径不匹配；"
                    "该 turn 已记录路径=%s",
                    turn_id, path, _recorded[:20],
                )
            raise HTTPException(404, "该 turn 无此文件的写盘记录")
        logger.info("[review] diff: turn=%s file=%s truncated=%s",
                    turn_id, path, diff["truncated"])
        return diff
    except HTTPException:
        raise
    except Exception as e:
        logger.warning("[review] diff 失败: turn=%s file=%s err=%s", turn_id, path, e, exc_info=True)
        raise HTTPException(500, str(e))


@router.put("/{turn_id}/reviews", response_model=dict)
async def set_reviews(turn_id: int, body: ReviewBatchBody, db: AsyncSession = Depends(get_db)):
    """批量审核（幂等 upsert）：{paths, reviewed} → {ok, updated}。"""
    try:
        updated = await rollback_service.upsert_file_reviews(
            db, turn_id=turn_id, paths=body.paths, reviewed=body.reviewed,
        )
        logger.info("[review] upsert: turn=%s paths=%s reviewed=%s updated=%s",
                    turn_id, len(body.paths), body.reviewed, updated)
        return {"ok": True, "updated": updated}
    except Exception as e:
        logger.warning("[review] upsert 失败: turn=%s err=%s", turn_id, e, exc_info=True)
        raise HTTPException(500, str(e))


@router.get("/{turn_id}/snapshot", response_model=TurnSnapshotOut)
async def get_snapshot(turn_id: int, db: AsyncSession = Depends(get_db)):
    from .snapshot_views import snapshot_for_panel

    snap = await snapshot_for_panel(db, turn_id)
    if snap is None:
        raise HTTPException(404, "该 turn 无快照")
    return snap


turn_history.register(router)
turn_activity.register(router)
