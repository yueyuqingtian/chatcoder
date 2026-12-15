"""轮次（turn）路由：发消息、查询、取消、回滚、续跑、变更审核。"""
import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.enums import MsgType, SenderType
from app.gateway.schemas import (ArtifactOut, FileChangeOut, FileDiffOut, MessageOut, ReviewBatchBody,
                                 RevertFilesResult, RevertLockOut,
                                 RollbackConflict, RollbackPreviewFile, RollbackPreviewOut,
                                 RollbackResult, TaskConfirmBody, TaskOut, TurnCreate, TurnInjectBody, TurnOut, TurnSnapshotOut)
from app.orchestration import engine
from app.persistence.database import commit_with_retry, get_db
from app.services import audit_service, message_service, project_service, rollback_service, session_service, task_service, turn_service
from app.services.attachment_service import checked_uploads
from app.services.session_context_service import ContextReadError, validate_refs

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


@router.get("/sessions/{session_id}", response_model=list[TurnOut])
async def list_turns(session_id: int, db: AsyncSession = Depends(get_db)):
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


async def _require_live_turn(db: AsyncSession, turn_id: int):
    # plan-20261103-fork：服务端保护继承历史，不能仅隐藏客户端按钮。
    turn = await turn_service.get_turn(db, turn_id)
    if turn is not None and turn.inherited:
        raise HTTPException(409, "继承的历史记录仅供查看，请发送新消息继续")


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
        session_id, workspace = await rollback_service.resolve_turn_workspace(db, turn_id)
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
    snap = await rollback_service._snapshot_for_turn(db, turn_id)
    if snap is None:
        raise HTTPException(404, "该 turn 无快照")
    return snap


# ── 会话数据查询（挂 turns 下便于前端一次获取）──

@router.get("/sessions/{session_id}/messages/page")
async def message_page(session_id: int, thread_id: int | None = None,
                       before_id: int | None = Query(None, gt=0),
                       after_id: int | None = Query(None, ge=0),
                       around_id: int | None = Query(None, gt=0),
                       turn_id: int | None = Query(None, gt=0),
                       limit: int = Query(100, ge=1, le=200), db: AsyncSession = Depends(get_db)):
    from app.services.message_window import page
    try:
        if turn_id is not None:
            if around_id is not None or before_id is not None or after_id is not None:
                raise ValueError("turn_id 不能与消息游标同时提供")
            from app.persistence.models.message import Message
            from app.services.message_window import scope
            around_id = (await db.execute(select(Message.id).where(*scope(session_id, thread_id), Message.turn_id == turn_id).order_by(Message.id.asc()).limit(1))).scalar_one_or_none()
            if around_id is None:
                raise LookupError("轮次消息不存在")
        import time
        from app.services.message_window import stats
        result = await page(db, session_id, thread_id, before_id, after_id, around_id, limit)
        started = time.monotonic()
        response = JSONResponse(result)
        stats["last_serialize_ms"] = round((time.monotonic() - started) * 1000, 2)
        stats["last_response_bytes"] = len(response.body)
        return response
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/sessions/{session_id}/messages/search")
async def search_messages(session_id: int, q: str = Query(..., min_length=1, max_length=200),
                          thread_id: int | None = None, before_id: int | None = Query(None, gt=0),
                          limit: int = Query(100, ge=1, le=200), db: AsyncSession = Depends(get_db)):
    from app.services.message_window import search
    return await search(db, session_id, q, thread_id, before_id, limit)


@router.get("/sessions/{session_id}/outline")
async def message_outline(session_id: int, thread_id: int | None = None, db: AsyncSession = Depends(get_db)):
    from app.services.message_window import outline
    try:
        return await outline(db, session_id, thread_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc

@router.get("/sessions/{session_id}/messages", response_model=list[MessageOut])
async def list_messages(session_id: int, thread_id: int | None = None,
                        db: AsyncSession = Depends(get_db)):
    # v2.2 (对齐 zcode 3.13): thread_id 过滤——子代理详情面板数据源
    # v19: 主消息流（thread_id 缺省）仅返回主线程消息，子代理线程消息不再混入主时间线
    if thread_id is None:
        from app.persistence.models.message import Message
        res = await db.execute(
            select(Message).where(
                Message.session_id == session_id,
                Message.thread_id.is_(None),
                Message.deleted == False,  # noqa: E712
            ).order_by(Message.id.asc())
        )
        msgs = list(res.scalars().all())
    else:
        msgs = await message_service.list_messages(db, session_id, thread_id=thread_id)
    return [
        MessageOut(
            id=m.id, session_id=m.session_id, turn_id=m.turn_id, thread_id=m.thread_id,
            sender_type=m.sender_type, sender_id=m.sender_id, msg_type=m.msg_type,
            content=message_service.enrich_content_abs_path(m.content), token_usage=m.token_usage,
            created_at=str(m.created_at) if m.created_at else None,
        ) for m in msgs
    ]


# agents.status → 展示状态（tasks 表没有 paused，只能落 failed，需要单独翻译）
_AGENT_STATUS_LABEL = {
    "running": "running", "done": "done", "failed": "failed",
    "terminated": "terminated", "paused": "paused", "idle": "terminated",
}


def _subagent_display_status(agent_status: str | None, task_status: str | None, handle) -> str:
    """子代理的展示状态（plan-20261030-subagent-resume-status）。

    权威顺序：内存 handle（真正在跑的那个）→ tasks 行 → agents 行。

    为什么不能让任务行一票决定：tasks 表没有 paused 态，暂停时只能写 failed；续跑虽然会把
    任务拉回 in_progress，但事件错过、进程重启或续跑发生在列表请求之后时，任务行仍是 failed，
    界面就把正在续跑的子代理继续画成红色失败（用户反馈「消息流在更新、状态还是失败」）。
    仅在任务行报 failed、而 agents.status 已明确是 running / paused 时才改以 agents 为准；
    反过来，库里残留的 agents.status=running 绝不能覆盖已结束的任务行。
    """
    if handle is not None:
        live = str(getattr(handle, "status", "") or "")
        if live == "running":
            return "running"
        if live == "paused" and task_status in (None, "failed"):
            return "paused"
    if task_status:
        agent_label = _AGENT_STATUS_LABEL.get(str(agent_status or ""), str(agent_status or ""))
        if task_status == "failed" and agent_label in ("running", "paused"):
            return agent_label
        return task_status
    return _AGENT_STATUS_LABEL.get(str(agent_status or ""), str(agent_status or "") or "terminated")


@router.get("/sessions/{session_id}/subagents", response_model=list[dict])
async def list_session_subagents(session_id: int, turn_id: int | None = None,
                                 db: AsyncSession = Depends(get_db)):
    """v19: 会话子代理列表（kind=sub），左联 Task 取状态——前端消息流子代理卡片重建数据源。"""
    from app.persistence.models.agent import Agent
    from app.persistence.models.task import Task
    stmt = select(Agent, Task).outerjoin(
        Task, Task.agent_id == Agent.id
    ).where(Agent.session_id == session_id, Agent.kind == "sub")
    if turn_id is not None:
        stmt = stmt.where(Agent.turn_id == turn_id)
    stmt = stmt.order_by(Agent.id.asc())
    res = await db.execute(stmt)
    # v36 (plan-321-1600 M2): 右面板头部需要“用时 + 文件数”——文件清单只存于运行期
    # handle（内存），任务行无此列，故从会话管理器只读取用（不创建）。
    from app.orchestration.subagent import peek_subagent_manager
    from app.orchestration.workflow import store as workflow_store

    _mgr = peek_subagent_manager(session_id)
    rows = res.all()
    # 工作流节点的子代理：附带节点信息，面板据此显示“工作流节点”头（普通子代理为 None）
    briefs = await workflow_store.node_briefs(
        [agent.workflow_node_id for agent, _task in rows if agent.workflow_node_id]
    )
    # 工作流节点的派发时刻 = 线程首条消息的 id（与实时事件 agent.started 的 spawn_message_id 同口径）
    from app.persistence.models.message import Message as _Message
    from sqlalchemy import func as _func

    # plan-20261019-subagent-ghost: 一次查出所有子代理线程的派发锚点（首条消息 id）与消息数。
    # message_count 供前端识别「没有任何输出、也没有关联任务」的幽灵条目——它们点开是空面板。
    thread_ids = [agent.id for agent, _task in rows]
    spawn_ids: dict[int, int] = {}
    message_counts: dict[int, int] = {}
    if thread_ids:
        stat_rows = await db.execute(
            select(_Message.thread_id, _func.min(_Message.id), _func.count())
            .where(_Message.thread_id.in_(thread_ids))
            .group_by(_Message.thread_id)
        )
        for tid, first_id, count in stat_rows.all():
            if tid is None:
                continue
            spawn_ids[int(tid)] = int(first_id)
            message_counts[int(tid)] = int(count)
    # plan-565-2323 G11：附带所属轮次状态。turn 已终态时，其下残留的 task.status 不可信
    # （历史上终态路径漏写子任务终态，重启后重启修复也扫不到）——前端据此不再计入「运行中」，
    # 避免一条残留行把整个会话锁成 busy（本次事故的直接表现）。
    turn_ids = {agent.turn_id for agent, _task in rows if agent.turn_id}
    turn_status_map: dict[int, str] = {}
    if turn_ids:
        from app.persistence.models.turn import Turn as _Turn

        trows = await db.execute(select(_Turn.id, _Turn.status).where(_Turn.id.in_(turn_ids)))
        turn_status_map = {int(i): str(s or "") for i, s in trows.all()}
    out: list[dict] = []
    for agent, task in rows:
        _h = _mgr.get(agent.id) if _mgr is not None else None
        _spec = (_h.run_spec if _h is not None and _h.run_spec else None) or (
            (agent.checkpoint_json or {}).get("spec") if isinstance(agent.checkpoint_json, dict) else None
        ) or {}
        _wf = briefs.get(agent.workflow_node_id) if agent.workflow_node_id else None
        _wf_kind = str((_wf or {}).get("kind") or "").strip().lower()
        _sub_mode = getattr(agent, "subagent_mode", None) or _spec.get("subagent_mode") or (
            "readonly" if _wf_kind in ("explore", "review") else None
        )
        _sub_role = getattr(agent, "subagent_role", None) or _spec.get("subagent_role")
        if not _sub_role:
            if _wf_kind in ("check", "review"):
                _sub_role = "verifier"
            elif _wf_kind == "explore" or _sub_mode == "readonly":
                _sub_role = "explore"
        out.append({
            "workflow": _wf,
            "spawn_message_id": spawn_ids.get(agent.id),
            "agent_id": agent.id,
            "name": agent.name or f"子代理 #{agent.id}",
            "turn_id": agent.turn_id,
            "turn_status": turn_status_map.get(int(agent.turn_id)) if agent.turn_id else None,
            "task_id": task.id if task else None,
            "task_title": task.title if task else None,
            "subagent_mode": _sub_mode,
            "subagent_role": _sub_role,
            "subagent_profile_name": agent.subagent_profile_name or _spec.get("subagent_profile_name"),
            # plan-20261030-subagent-resume-status：tasks 表没有 paused 态——暂停时任务行
            # 只能落 failed，续跑后也不保证立即回写。因此「任务行报失败、但 agents.status
            # 已是 running/paused」时以 agents.status 为准，否则界面会把正在续跑的子代理
            # 继续画成红色失败（用户看到的正是「消息流在更新、状态还是失败」）。
            # 其余情况仍以任务行为准：重启后残留的 agents.status=running 不能覆盖已结束的任务。
            "status": _subagent_display_status(agent.status, task.status if task else None, _h),
            # v36: 头部展示字段（created_at→updated_at 即任务起止，前端据此算用时）
            # plan-156-624：没有关联任务行时回退子代理自身的创建时刻——否则面板完全没有用时
            # 数据。结束时刻仍只认 task.updated_at（终态才由前端采用），不拿 agents.created_at 冒充。
            "created_at": (
                str(task.created_at) if task and task.created_at
                else (str(agent.created_at) if agent.created_at else None)
            ),
            "updated_at": str(task.updated_at) if task and task.updated_at else None,
            "token_usage": (task.token_usage or 0) if task else 0,
            "files_count": len(_h.files_touched) if _h is not None else 0,
            # plan-20261019-subagent-ghost: 线程消息数——0 且无任务、非运行中的条目
            # 属于没有产出也无法定位的幽灵记录，前端不展示。
            "message_count": message_counts.get(agent.id, 0),
        })
    snapshot_session = await session_service.get_session(db, session_id)
    if snapshot_session and snapshot_session.fork_snapshot:
        out.extend(a for a in snapshot_session.fork_snapshot.get("agents", [])
                   if turn_id is None or a.get("turn_id") == turn_id)
    return out


# 子代理 / 子任务「仍在进行中」的状态集合：收尾时只动这些，已终态的行不重复写。
_SUBAGENT_OPEN_TASK = ("proposed", "pending", "running", "in_progress")
_SUBAGENT_DONE_AGENT = ("done", "failed", "terminated", "cancelled", "paused")


async def _settle_stale_subagent(session_id: int, agent_id: int) -> bool:
    """plan-565-2323 G8：把「内存里已无、库里仍非终态」的子代理收尾。

    为什么要这一步而不是只调内存 cancel：本次事故里应用重启后内存管理器已不存在，
    但 tasks.status 仍是 in_progress，前端据此一直显示「执行中」、输入框永远停在停止态，
    会话彻底不可用。取消入口必须能自愈这种残留，否则用户没有任何手段把会话救回来。
    """
    from app.persistence.models.agent import Agent
    from app.persistence.models.task import Task
    from app.persistence.database import run_write_locked

    def _patch(s):
        agent = s.get(Agent, agent_id)
        if agent is None or int(agent.session_id or 0) != session_id:
            return False
        changed = False
        if (agent.status or "") not in _SUBAGENT_DONE_AGENT:
            agent.status = "terminated"
            changed = True
        rows = s.execute(select(Task).where(Task.agent_id == agent_id)).scalars().all()
        for task in rows:
            if (task.status or "") in _SUBAGENT_OPEN_TASK:
                task.status = "cancelled"
                task.note = task.note or "已手动终止子代理"
                changed = True
        if changed:
            s.commit()
        return changed

    return bool(await run_write_locked(_patch, label=f"subagent.cancel_stale.{agent_id}"))


@router.post("/sessions/{session_id}/subagents/{agent_id}/cancel")
async def cancel_session_subagent(session_id: int, agent_id: int):
    """plan-565-2323 G8：取消单个子代理（右面板终止按钮的入口，与模型侧 cancel_subagent 同源）。

    返回 result = cancelled / not_running / not_found，均为正常业务结果（前端不弹错误）。
    内存里已无该子代理（应用重启 / 会话已收尾）时，额外把库里残留的非终态行收尾——
    healed=true 表示这次点击确实救回了一条卡住的记录。
    """
    from app.orchestration.subagent import peek_subagent_manager

    mgr = peek_subagent_manager(session_id)
    result = "not_found"
    if mgr is not None and agent_id in mgr.agent_ids():
        result = await mgr.cancel(agent_id)
    if result == "cancelled":
        return {"result": "cancelled", "healed": False}
    healed = await _settle_stale_subagent(session_id, agent_id)
    return {"result": result, "healed": healed}


@router.get("/sessions/{session_id}/usage")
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

    # 仅主线程消息
    res = await db.execute(
        select(Message).where(
            Message.session_id == session_id,
            Message.deleted == False,  # noqa: E712
            Message.thread_id.is_(None),
        ).order_by(Message.id.asc())
    )
    # v6.5: 过滤 thinking 消息（思考块不发给AI，与 build_main_context 保持一致），
    # 使初始估算值与 API 真实 prompt_tokens 接近，避免进入会话显示 145k、
    # 发消息后骤降到 18.7k 的不一致问题。
    # v9: 与 build_main_context 的 _keep_types 对齐，统计 text + tool_call + tool_result。
    # 旧版仅统计 TEXT，重启后 usage 严重低估（如运行时 120k、重启后只剩 20k），
    # 因为工具调用与结果是会话占用的大头。
    from app.core.enums import MsgType
    _keep = {MsgType.TEXT.value, MsgType.TOOL_CALL.value, MsgType.TOOL_RESULT.value}
    msgs = [m for m in res.scalars().all() if m.msg_type in _keep]

    # v1.1: 优先用最后一次 API 真实占用（与运行时圆环同口径），无则本地估算兜底
    if getattr(session, "last_prompt_tokens", 0) and session.last_prompt_tokens > 0:
        total_tokens = session.last_prompt_tokens
        _source = "api_last"
    else:
        total_tokens = messages_token_total(msgs)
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
        "message_count": len(msgs),
        "input": total_tokens,
        "cached_input": 0,
        "output": 0,
        "reasoning_output": 0,
        "agent_name": "main",
        "source": _source,  # v1.1: api_last=最后一次 API 真实占用 / est=本地估算
    }


@router.get("/sessions/{session_id}/tasks", response_model=list[TaskOut])
async def list_tasks(session_id: int, db: AsyncSession = Depends(get_db)):
    return await task_service.list_tasks(db, session_id)


@router.post("/{turn_id}/tasks/{task_id}/retry", response_model=dict)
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


@router.post("/{turn_id}/plan/confirm", response_model=dict)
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


@router.get("/sessions/{session_id}/artifacts", response_model=list[ArtifactOut])
async def list_session_artifacts(session_id: int, db: AsyncSession = Depends(get_db)):
    """产物聚合（v12）：Artifact 表全量（含 title/summary/files），前端按任务分组展示。"""
    return await task_service.list_artifacts(db, session_id)


@router.get("/sessions/{session_id}/products")
async def list_session_products(session_id: int, db: AsyncSession = Depends(get_db)):
    """摘要面板「产物」：本会话写过且现在仍存在的文件（删除的、本轮新建又删除的不算）。"""
    workspace = await rollback_service._workspace_for_session(db, session_id)
    if not workspace:
        return {"files": []}
    return {"files": await rollback_service.session_product_paths(db, session_id, workspace)}


@router.get("/sessions/{session_id}/snapshots", response_model=list[TurnSnapshotOut])
async def list_snapshots(session_id: int, db: AsyncSession = Depends(get_db)):
    return await rollback_service.list_snapshots(db, session_id)


@router.get("/sessions/{session_id}/revert_lock", response_model=RevertLockOut)
async def get_revert_lock(session_id: int, db: AsyncSession = Depends(get_db)):
    """撤销顺序锁（plan-20261018-turn-changes）：只有最新有写盘记录的 turn 可撤销。"""
    try:
        return RevertLockOut(**await rollback_service.revert_lock(db, session_id))
    except Exception as e:
        logger.warning("[revert] 查询撤销锁失败: session=%s err=%s", session_id, e, exc_info=True)
        raise HTTPException(500, str(e))


@router.get("/sessions/{session_id}/audit", response_model=list)
async def list_audit(session_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import audit_service
    return await audit_service.list_logs(db, session_id)
