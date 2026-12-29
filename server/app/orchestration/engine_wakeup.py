"""会话、子代理与工作流的空闲唤醒与通知。"""
import asyncio
import contextlib
import logging
from app.core.enums import MsgType, SenderType

logger = logging.getLogger("app.orchestration.engine")


async def wakeup_session(session_id: int, *, prompt: str, reason: str = "") -> int | None:
    """会话空闲时创建一轮，把 `prompt` 送进主代理上下文（邮箱与后台命令完成共用）。

    返回新 turn id；会话仍忙 / 不存在 / 创建失败时返回 None（调用方负责把消息留在队列里）。
    唤醒轮消息沿用 `subagent_wakeup` 标记：前端渲染为细分隔线而不是用户气泡，
    语言判定回退到真实用户消息（与子代理唤醒完全同口径）。
    """
    from .engine import (
        _WAKEUP_MERGE_DELAY_SEC, _patch_message, _session_turn_busy, _turn_tasks, broadcast,
        broadcast_turn_updated, message_service, session_service, start_turn, turn_service,
    )

    from app.persistence.database import async_session_factory

    try:
        await asyncio.sleep(_WAKEUP_MERGE_DELAY_SEC)
    except asyncio.CancelledError:
        return None
    if _session_turn_busy(session_id):
        return None
    try:
        async with async_session_factory() as db:
            session = await session_service.get_session(db, session_id)
            if session is None:
                return None
            user_msg = await message_service.create_message(
                db, session_id=session_id,
                sender_type=SenderType.USER.value,
                msg_type=MsgType.TEXT.value,
                content={
                    "text": prompt,
                    "subagent_wakeup": True,
                    "wakeup_reason": reason or "mailbox",
                },
                broadcast=True,
            )
            turn_id_new = await turn_service.create_turn(
                db, session_id=session_id, user_message_id=user_msg.id,
            )
            await _patch_message(user_msg.id, turn_id=turn_id_new)
            await broadcast(session_id, {
                "event": "session.wakeup",
                "payload": {"session_id": session_id, "turn_id": turn_id_new, "reason": reason},
            })

            async def _run():
                async with async_session_factory() as s:
                    try:
                        await start_turn(s, turn_id=turn_id_new)
                        await s.commit()
                    except Exception:
                        await s.rollback()
                        logger.warning("[wakeup] turn=%s 执行异常 session=%s", turn_id_new, session_id,
                                       exc_info=True)
                        try:
                            await turn_service.update_turn_status(
                                s, turn_id_new, "failed", summary="唤醒轮执行异常", completed=True)
                            await s.commit()
                            await broadcast_turn_updated(session_id, turn_id_new, "failed")
                        except Exception:
                            pass

            _turn_tasks[turn_id_new] = asyncio.get_event_loop().create_task(_run())
            logger.info("[wakeup] session=%s turn=%s reason=%s", session_id, turn_id_new, reason)
            return turn_id_new
    except Exception:
        logger.warning("[wakeup] session=%s reason=%s 创建失败", session_id, reason, exc_info=True)
        return None


async def _wakeup_turn_for_subagents(session_id: int) -> None:
    """v39 子代理完成唤醒：会话空闲时由服务端创建新 turn，把完成报告送达主代理。

    对齐 zcode background-task-notifications——不再依赖用户下一条消息触发。
    - 间隔窗口（subagent_wakeup_delay_sec）内用户自行发消息 → 通知随该轮送达，
      has_unclaimed_notes() 判定为空后直接退出；
    - 会话已被新一轮占用（用户发送 / 目标续跑 / 确认执行）→ 放弃唤醒。
    唤醒消息带 subagent_wakeup 标记：前端渲染为细分隔线（非用户气泡），
    语言判定回退真实用户消息（与目标续跑同口径）。
    """
    from .engine import (
        _completion_rows, _patch_message, _pending_wakeup_turns, _session_turn_busy,
        _subagent_wakeup_creating, _subagent_wakeups, _turn_tasks, broadcast, broadcast_turn_updated,
        message_service, session_service, settings, start_turn, turn_service,
    )

    from app.persistence.database import async_session_factory

    try:
        await asyncio.sleep(settings.subagent_wakeup_delay_sec)
    except asyncio.CancelledError:
        return
    # plan-549-2281 修复：先把完成行的落库任务跑完，再起唤醒 turn——
    # 唤醒轮的 `_history_cutoff` 是「装配前历史最大 id」，完成行晚于它落库时
    # 同一条会「历史回放 + 注入」双份出现，且消息流里排在唤醒分隔线之下。
    # plan-560-2311 B3：等齐本会话全部完成行的落库任务（可能不止一条），再只清已完成项——
    # 等待期间新完成的子代理还会往列表追加，整表 pop 会让它既没人等、又留在表里到进程结束。
    for _row_task in list(_completion_rows.get(session_id) or []):
        try:
            await asyncio.shield(_row_task)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — 完成行落库失败不能阻断唤醒本身
            logger.debug("[subagent] 完成行落库失败(继续唤醒) session=%s", session_id, exc_info=True)
    _row_bucket = _completion_rows.get(session_id)
    if _row_bucket is not None:
        _row_bucket[:] = [_t for _t in _row_bucket if not _t.done()]
        if not _row_bucket:
            _completion_rows.pop(session_id, None)

    try:
        async with async_session_factory() as db:
            try:
                from app.orchestration.subagent import peek_subagent_manager
                manager = peek_subagent_manager(session_id)
                if manager is None or not manager.has_unclaimed_notes():
                    return
                if _session_turn_busy(session_id):
                    return
                session = await session_service.get_session(db, session_id)
                if session is None:
                    return
                # plan-560-2311 B1：进入「写唤醒消息 → 建轮次」临界区，通知与用户停止互斥
                _subagent_wakeup_creating.add(session_id)
                prompt = (
                    "[系统提醒] 你派发的后台子代理已结束运行，完成报告已作为通知放入本轮上下文。"
                    "请先读取这些通知，再决定下一步：整合结论、推进未完成的工作，并向用户给出阶段性总结。"
                )
                # v43 说明：正常路径不会走到本唤醒轮——主代理收工时会阻塞等待子代理
                # （见 agent_loop._await_background_subagents），turn 保持运行、报告随同轮送达。
                # 本兜底仅覆盖等待超时/取消/异常退出等路径；消息带 subagent_wakeup 标记，
                # 前端渲染为细分隔线（timeline.ts 的 subagent-wakeup 条目），不显示为用户气泡。
                user_msg = await message_service.create_message(
                    db, session_id=session_id,
                    sender_type=SenderType.USER.value,
                    msg_type=MsgType.TEXT.value,
                    content={"text": prompt, "subagent_wakeup": True},
                    broadcast=True,
                )
                turn_id_new = await turn_service.create_turn(
                    db, session_id=session_id, user_message_id=user_msg.id,
                )
                # plan-562-2318 H1：turn 一建好就登记进「待启动」表——此刻还没 start_turn，
                # `_running_turn_session` 里没有它，停止按钮只靠那张表找不到该轮。
                _pending_wakeup_turns[turn_id_new] = session_id
                await _patch_message(user_msg.id, turn_id=turn_id_new)
                logger.info("[subagent] 完成唤醒 turn=%s 创建 session=%s", turn_id_new, session_id)
                await broadcast(session_id, {
                    "event": "subagent.wakeup",
                    "payload": {"session_id": session_id, "turn_id": turn_id_new},
                })

                async def _run():
                    async with async_session_factory() as s:
                        try:
                            await start_turn(s, turn_id=turn_id_new)
                            await s.commit()
                        except Exception:
                            await s.rollback()
                            logger.warning("[subagent] 唤醒 turn=%s 执行异常", turn_id_new, exc_info=True)
                            try:
                                await turn_service.update_turn_status(
                                    s, turn_id_new, "failed", summary="唤醒轮执行异常", completed=True)
                                await s.commit()
                                await broadcast_turn_updated(session_id, turn_id_new, "failed")
                            except Exception:
                                pass

                _turn_tasks[turn_id_new] = asyncio.get_event_loop().create_task(_run())
            except Exception:
                await db.rollback()
                logger.warning("[subagent] 完成唤醒 turn 创建失败 session=%s", session_id, exc_info=True)
    finally:
        _subagent_wakeups.pop(session_id, None)
        _subagent_wakeup_creating.discard(session_id)


async def notify_workflow(session_id: int, text: str) -> None:
    """工作流关键状态变化 → 主代理：入队，并在会话空闲后唤醒一轮送达。"""
    from .engine import _workflow_notes, _workflow_wakeups

    _workflow_notes.setdefault(session_id, []).append(text)
    existing = _workflow_wakeups.get(session_id)
    if existing is not None and not existing.done():
        return  # 已有唤醒在途：本条随该次唤醒一并送达
    _workflow_wakeups[session_id] = asyncio.get_running_loop().create_task(
        _wakeup_turn_for_workflow(session_id)
    )


async def _announce_workflow_wakeup(session_id: int, *, pending: bool, turn_id: int | None = None) -> None:
    """广播工作流唤醒状态（plan-20261014-actions-wait）：把「工作流结束 → 主代理被唤醒」之间的空档接上。

    工作流进入终态后，服务端要等一小段时间（合并同一时段的通知）、且待会话空闲，才创建唤醒轮。
    这段时间里没有运行中的程序、也没有运行中的 turn，前端的各处「执行中」指示若只看这两项就会回到空闲，
    唤醒轮启动后又恢复——输入框、侧栏转圈与消息流都会闪一下。本事件让前端在整段时间内保持忙碌：
    - pending=True：通知已入队，唤醒即将进行；
    - pending=False 且带 turn_id：唤醒轮已创建（先于启动该轮广播，前端据此立即接管运行态）；
    - pending=False 且无 turn_id：唤醒被放弃（无通知 / 会话不存在 / 创建失败 / 被取消）。
    广播失败不影响唤醒本身。"""
    from .engine import broadcast

    try:
        await broadcast(session_id, {
            "event": "workflow.wakeup",
            "payload": {"session_id": session_id, "pending": pending, "turn_id": turn_id},
        })
    except Exception:
        logger.debug("[workflow] workflow.wakeup 广播失败(非阻塞) session=%s pending=%s", session_id, pending, exc_info=True)


async def _wakeup_turn_for_workflow(session_id: int) -> None:
    from .engine import (
        WORKFLOW_WAKEUP_DELAY_SEC, WORKFLOW_WAKEUP_POLL_SEC, _patch_message, _pending_wakeup_turns,
        _session_turn_busy, _turn_tasks, _workflow_notes, _workflow_wakeup_creating, _workflow_wakeups,
        broadcast_turn_updated, message_service, session_service, start_turn, turn_service,
    )

    from app.persistence.database import async_session_factory

    # 接管事件已发出（唤醒轮已创建）；否则 finally 补发「放弃」，保证前端的待唤醒标记一定收尾
    handed_over = False
    try:
        await _announce_workflow_wakeup(session_id, pending=True)
        await asyncio.sleep(WORKFLOW_WAKEUP_DELAY_SEC)
        while _session_turn_busy(session_id):
            await asyncio.sleep(WORKFLOW_WAKEUP_POLL_SEC)
        notes = _workflow_notes.pop(session_id, [])
        if not notes:
            return
        prompt = "\n\n".join(notes)
        _workflow_wakeup_creating.add(session_id)
        async with async_session_factory() as db:
            try:
                session = await session_service.get_session(db, session_id)
                if session is None:
                    return
                user_msg = await message_service.create_message(
                    db, session_id=session_id,
                    sender_type=SenderType.USER.value,
                    msg_type=MsgType.TEXT.value,
                    content={"text": prompt, "workflow_wakeup": True},
                    broadcast=True,
                )
                turn_id_new = await turn_service.create_turn(
                    db, session_id=session_id, user_message_id=user_msg.id,
                )
                # plan-562-2318 H1：同子代理唤醒轮——turn 已建、还没 start_turn 的窗口里，
                # 停止按钮只能靠这张表找到它，否则「停止后仍冒出一轮」同样会发生。
                _pending_wakeup_turns[turn_id_new] = session_id
                await _patch_message(user_msg.id, turn_id=turn_id_new)
                logger.info("[workflow] 唤醒 turn=%s session=%s", turn_id_new, session_id)
                # 先于启动该轮广播：前端立即接管运行态（不留空窗），并把上面那条唤醒消息归入这一轮
                # （消息先于轮次广播，当时还没有 turn_id；_patch_message 只写库不广播）
                handed_over = True
                await _announce_workflow_wakeup(session_id, pending=False, turn_id=turn_id_new)

                async def _run():
                    async with async_session_factory() as s:
                        try:
                            await start_turn(s, turn_id=turn_id_new)
                            await s.commit()
                        except Exception:
                            await s.rollback()
                            logger.warning("[workflow] 唤醒 turn=%s 执行异常", turn_id_new, exc_info=True)
                            try:
                                await turn_service.update_turn_status(
                                    s, turn_id_new, "failed", summary="唤醒轮执行异常", completed=True)
                                await s.commit()
                                await broadcast_turn_updated(session_id, turn_id_new, "failed")
                            except Exception:
                                pass

                _turn_tasks[turn_id_new] = asyncio.get_event_loop().create_task(_run())
            except Exception:
                await db.rollback()
                # 唤醒失败：通知退回队列，下一次通知到来时一并送达
                _workflow_notes[session_id] = notes + _workflow_notes.get(session_id, [])
                logger.warning("[workflow] 唤醒轮创建失败 session=%s", session_id, exc_info=True)
    finally:
        _workflow_wakeups.pop(session_id, None)
        _workflow_wakeup_creating.discard(session_id)
        if not handed_over:
            await _announce_workflow_wakeup(session_id, pending=False)


async def cancel_workflow_wakeup(session_id: int) -> bool:
    """取消待送达的工作流唤醒，并丢弃队列里尚未送达的通知（plan-20261014-actions-wait）。

    用户点了「停止」就是要停下本会话的一切，停止之后不应又冒出一轮唤醒。
    唤醒轮正在创建（消息已写、轮次未建好）时不能打断——否则会留下没有轮次的唤醒消息——
    此时返回 False，由随后取消运行中轮次的步骤收尾。返回是否取消了在途的唤醒。"""
    from .engine import _workflow_notes, _workflow_wakeup_creating, _workflow_wakeups

    if session_id in _workflow_wakeup_creating:
        return False
    task = _workflow_wakeups.get(session_id)
    if task is None or task.done():
        return False
    _workflow_notes.pop(session_id, None)
    task.cancel()
    # 等任务收尾：其 finally 会广播 pending=false，返回时前端的待唤醒标记已清除
    with contextlib.suppress(asyncio.CancelledError, Exception):
        await task
    return True


async def _pause_workflows_on_stop(session_id: int) -> None:
    try:
        from app.orchestration.workflow import service as workflow_service

        paused = await workflow_service.on_turn_stopped(session_id)
        if paused:
            logger.info("[workflow] 用户停止当前轮，已暂停 %d 个工作流 session=%s", paused, session_id)
    except Exception:
        logger.warning("[workflow] 停止当前轮时暂停工作流失败 session=%s", session_id, exc_info=True)
