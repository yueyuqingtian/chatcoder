"""取消、回合终态及异步收尾。"""
import asyncio
import contextlib
import logging
import traceback

logger = logging.getLogger("app.orchestration.engine")


async def cancel_subagent_wakeup(session_id: int) -> bool:
    """取消待送达的子代理完成唤醒，并丢弃本会话未落完的完成行任务（plan-560-2311 B1）。

    与 `cancel_workflow_wakeup` 同一个理由：用户点了「停止」就是停下本会话的一切，
    停止之后不应再因为后台子代理结束而在 `subagent_wakeup_delay_sec`（默认 1.5s）后
    拉起一轮新 turn。返回是否取消了在途的唤醒。
    """
    from .engine import _completion_rows, _subagent_wakeup_creating, _subagent_wakeups

    task = _subagent_wakeups.get(session_id)
    # 与 `cancel_workflow_wakeup` 同口径：唤醒轮在「消息已写、轮次未建好」的窗口里不能打断，
    # 此时直接返回 False，由随后取消运行中轮次的步骤收尾——也不能清防重表，
    # 否则该任务仍在跑而登记已被摘掉，后续完成回调会再起一个唤醒轮。
    if session_id in _subagent_wakeup_creating:
        return False
    cancelled = task is not None and not task.done()
    if cancelled:
        task.cancel()
        # 等任务收尾：其 finally 会 `_subagent_wakeups.pop`，返回时防重表已清干净。
        # 唤醒任务在 `sleep` 阶段被唤醒不需要 shield，取消即可；它自身不会吞掉 CancelledError。
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task
    _subagent_wakeups.pop(session_id, None)
    # plan-562-2318 M3：完成行落库任务**等它落完**再清表，不再 cancel。
    # 被取消时 `message.created` 广播不会发出（它在 run_write_locked 返回之后才发），
    # 用户侧表现为「子代理已结束」那一行整条不出现、或只存库不显示（刷新前后不一致）。
    # 落库是单写事务、代价极小，等它比丢一行更划算。
    for _row_task in _completion_rows.pop(session_id, None) or []:
        if not _row_task.done():
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await _row_task
    return cancelled


async def stop_session_execution(session_id: int) -> dict[str, int]:
    """停止按钮的全量停止：中断本会话的一切执行。

    - 运行中的主代理轮次：取消（连带其子代理）；
    - 主轮已结束、仍在后台跑的子代理（会话级管理器）：全部取消；
    - 运行中的工作流程序：暂停，保留进度，之后可继续；
    - 待送达的工作流唤醒 / 子代理唤醒：取消并丢弃通知（停止之后不再冒出一轮）。

    各项数量返回给前端；只有这一个入口，避免“主代理停了、子代理与工作流还在跑”的半停状态。
    """
    from .engine import (
        _pending_wakeup_turns, _running_turn_session, _turn_managers, _turn_tasks, cancel_turn,
        cancel_workflow_wakeup, peek_subagent_manager,
    )

    from app.orchestration.workflow import service as workflow_service

    # 先取消待送达的唤醒：否则下面取消轮次、暂停工作流期间它可能恰好触发，停止后反而又起一轮
    wakeup_cancelled = await cancel_workflow_wakeup(session_id)
    wakeup_cancelled += await cancel_subagent_wakeup(session_id)
    # plan-562-2318 H1：唤醒轮「turn 已建、还没 start_turn」的窗口里，`_running_turn_session`
    # 还没有它（那要到 start_turn 内部才写）。这类轮次从 `_pending_wakeup_turns` 取，并先取消其
    # 启动任务——任务还没开始跑时 `cancel_turn` 找不到信号/manager/主任务，只能直接撤任务。
    for _tid, _sid in list(_pending_wakeup_turns.items()):
        if _sid != session_id:
            continue
        _task = _turn_tasks.pop(_tid, None)
        if _task is not None and not _task.done():
            _task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await _task
            wakeup_cancelled += 1
        _pending_wakeup_turns.pop(_tid, None)
    turn_ids = [tid for tid, sid in list(_running_turn_session.items()) if sid == session_id]
    cancelled_turns = 0
    for tid in turn_ids:
        if await cancel_turn(tid, source="stop_all"):
            cancelled_turns += 1
    # plan-560-2311 B1：主 turn 收尾时 `_turn_managers.pop(turn_id)` 已执行，后台子代理仍挂在
    # **会话级** manager 上（见 `_cleanup_manager_if_idle` 的 pending>0 分支）；只遍历 turn 级
    # 登记会让「停止」按钮拿到空列表、后台子代理继续跑。这里把会话级 manager 一并纳入。
    # 去重必须按实例身份：两处登记持有的是**同一个** `get_subagent_manager(session_id)` 实例，
    # 直接相加会重复计数、重复 cancel（cancel_all 第二次调用还会把刚置成 cancelled 的 handle 再扫一遍）。
    managers: list = []
    _seen: set[int] = set()
    for _m in list(_turn_managers.values()):
        if getattr(_m, "session_id", None) == session_id and id(_m) not in _seen:
            _seen.add(id(_m))
            managers.append(_m)
    _session_mgr = peek_subagent_manager(session_id)
    if _session_mgr is not None and id(_session_mgr) not in _seen:
        _seen.add(id(_session_mgr))
        managers.append(_session_mgr)
    for mgr in managers:
        cancel_all = getattr(mgr, "cancel_all", None)
        if cancel_all is not None:
            await cancel_all()
    paused = await workflow_service.on_turn_stopped(session_id)
    logger.warning(
        "[cancel] 停止会话全部执行 session=%s turns=%d agent_managers=%d workflows_paused=%d wakeup_cancelled=%d",
        session_id, cancelled_turns, len(managers), paused, int(wakeup_cancelled),
    )
    return {
        "turns": cancelled_turns,
        "agent_managers": len(managers),
        "workflows_paused": paused,
        "wakeup_cancelled": int(wakeup_cancelled),
    }


async def cancel_turn(turn_id: int, source: str = "unknown") -> bool:
    """立即发出取消信号，数据库终态由唯一后台 finalizer 完成。

    source: 调用来源（main / pet / ws / rollback / unknown），**仅用于日志与审计**，
    不参与任何判定。plan-365-1790：取消此前全程无留痕，日志轮转后无法回答"任务为何
    突然停止"；这里先补可区分的观测点。
    """
    from .engine import (
        _USER_STOP_SOURCES, _cancel_events, _cancel_finalizers, _pause_workflows_on_stop,
        _running_turn_session, _turn_managers, _turn_tasks, turn_service,
    )

    ev = _cancel_events.get(turn_id)
    manager = _turn_managers.get(turn_id)
    main_task = _turn_tasks.get(turn_id)
    # plan-365-1790: 连同调用栈摘要（最后 4 帧）一起记录——同一次"无人操作却中断"的
    # 复现里，只有栈能回答取消到底由谁发起（前端误发 / 浮窗 / 回滚 / 后台任务）。
    _stack = " <- ".join(
        f"{_fr.name}:{_fr.lineno}" for _fr in traceback.extract_stack()[-5:-1]
    )
    logger.warning(
        "[cancel] 收到停止信号 turn=%s source=%s 运行态(cancel_event=%s manager=%s main_task=%s) stack=%s",
        turn_id, source, ev is not None, manager is not None, main_task is not None, _stack,
    )
    # 用户停止当前轮：会话内运行中的工作流暂停（保留进度，可由用户继续）
    stopped_session = _running_turn_session.get(turn_id)
    if source in _USER_STOP_SOURCES and stopped_session is not None:
        asyncio.get_running_loop().create_task(_pause_workflows_on_stop(stopped_session))
    if ev is None and manager is None and main_task is None:
        # 非运行态也返回真实存在性，避免前端把不存在的 turn 当成已取消。
        from app.persistence.database import async_session_factory
        async with async_session_factory() as db:
            _exists = await turn_service.get_turn(db, turn_id) is not None
        logger.warning(
            "[cancel] turn=%s 不在运行态（信号/manager/主任务均为空）source=%s exists=%s",
            turn_id, source, _exists,
        )
        return _exists

    if ev is not None:
        ev.set()
        logger.warning("[cancel] 已置位取消信号 turn=%s source=%s", turn_id, source)
    if manager is not None:
        # cancel_all 会取消子任务，但不在 HTTP 请求中等待其数据库收尾。
        pending = [h.task for h in manager._handles.values()
                   if h.task is not None and not h.task.done()]
        for task in pending:
            task.cancel()
        if pending:
            logger.warning("[cancel] 已取消 %d 个子代理任务 turn=%s", len(pending), turn_id)
    if main_task is not None and main_task is not asyncio.current_task() and not main_task.done():
        main_task.cancel()
        logger.warning("[cancel] 已取消主任务协程 turn=%s", turn_id)

    existing = _cancel_finalizers.get(turn_id)
    if existing is None or existing.done():
        finalizer = asyncio.create_task(_finalize_cancelled_turn(turn_id))
        _cancel_finalizers[turn_id] = finalizer
        logger.warning("[cancel] 已启动取消收尾任务 turn=%s source=%s", turn_id, source)
    else:
        logger.warning("[cancel] 取消收尾任务已在运行，复用 turn=%s source=%s", turn_id, source)
    return True


async def _finalize_cancelled_turn(turn_id: int) -> None:
    """取消后台收尾：短事务（写引擎单写线程）、条件更新、有限重试，不阻塞 Stop 请求。"""
    from .engine import (
        _cancel_finalizers, broadcast, broadcast_session_completed, broadcast_turn_updated, task_service,
    )

    from datetime import datetime, timezone
    from app.persistence.database import run_write_locked
    from app.persistence.models.agent import Agent

    async def _persist_cancel(db):


        def patch(s):
            from sqlalchemy import update as _update
            from app.persistence.models.turn import Turn
            t = s.get(Turn, turn_id)
            if t is None:
                return None
            session_id = int(t.session_id)
            terminal = ("completed", "failed", "cancelled", "interrupted", "rolled_back")
            if t.status in terminal:
                # plan-365-1790: 取消信号到达时 turn 已自行进入终态——留痕以区分
                # "取消生效"与"任务本就已结束"（前端误报停止的常见成因）。
                logger.warning(
                    "[cancel] 收尾跳过 turn=%s 已是终态 status=%s", turn_id, t.status,
                )
                return {"session_id": session_id, "active": False, "summary": t.summary or ""}
            t.status = "interrupted"
            t.summary = t.summary or "用户中断"
            t.completed_at = t.completed_at or datetime.now(timezone.utc).isoformat()
            s.execute(
                _update(Agent).where(Agent.turn_id == turn_id, Agent.status == "running")
                .values(status="terminated")
            )
            s.commit()
            return {"session_id": session_id, "active": True, "summary": t.summary}

        result = await run_write_locked(patch, label=f"turn.cancel.{turn_id}")
        logger.warning(
            "[cancel] 收尾落库 turn=%s active=%s summary=%s",
            turn_id, bool(result and result.get("active")),
            ((result or {}).get("summary") or "")[:120],
        )
        if result and result.get("active"):
            await task_service.cancel_turn_tasks(db, int(result["session_id"]), turn_id)
        return result

    try:
        result = await _persist_cancel(None)
        if result and result.get("active"):
            session_id = int(result["session_id"])
            await broadcast_turn_updated(session_id, turn_id, "interrupted")
            await broadcast(session_id, {
                "event": "turn.interrupted",
                "payload": {"turn_id": turn_id, "status": "interrupted",
                            "summary": result.get("summary") or "用户中断",
                            "session_id": session_id},
            })
            await broadcast_session_completed(session_id)
            # plan-549-2281：子会话能力已下线，中断不再需要「中断子会话 → 回报主代理」
    except asyncio.CancelledError:
        logger.info("[cancel] finalizer cancelled turn=%s", turn_id)
    except Exception:
        logger.exception("[cancel] finalizer failed turn=%s", turn_id)
        # finalizer 失败不能把 turn 留在 running；下一次健康检查/重启自愈仍可处理。
    finally:
        _cancel_finalizers.pop(turn_id, None)
