"""Turn 引擎（v2 总控）：一次用户消息 = 一个 turn。

流程：创建快照 → 构建主上下文 → 主代理 loop（可 spawn 子代理）→
收集结果 → turn 完成摘要 → 记忆提取（异步）→ 广播。
"""
import asyncio
import contextlib
import logging
import re as re
import time
import traceback as traceback
from datetime import datetime as datetime, timezone as timezone
from pathlib import Path as Path
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.config import resolve_workspace_root as resolve_workspace_root, settings
from app.orchestration.approval_policy import (
    normalize_approval_mode as normalize_approval_mode, normalize_execution_mode as normalize_execution_mode,
)
from app.core.enums import MsgType as MsgType, SenderType as SenderType
from app.orchestration.workflow.store import (
    list_paused_workflows as list_paused_workflows, list_pending_gates as list_pending_gates,
)
from app.orchestration.workflow.tools import append_workflow_tools as append_workflow_tools
from app.models.base import resolve_reasoning as resolve_reasoning
from app.orchestration.agent_events import (
    broadcast, broadcast_session_completed, broadcast_turn_updated as broadcast_turn_updated,
)
from app.orchestration.agent_loop import run_agent_loop as run_agent_loop
from app.orchestration.context_manager import (
    _collect_plan_history as _collect_plan_history, build_main_context as build_main_context,
    build_subagent_context as build_subagent_context,
)
from app.orchestration.subagent import (
    cleanup, get_subagent_manager as get_subagent_manager,
    list_resumable_subagents as list_resumable_subagents, peek_all_managers, peek_subagent_manager,
    resume_subagent as resume_subagent,
)
from app.orchestration.agent_team import load_team as load_team
from app.orchestration.subagent_tools import (
    SUBAGENT_TOOL_NAMES as SUBAGENT_TOOL_NAMES, apply_team_tools as apply_team_tools,
)
from app.orchestration.tools.registry import tool_registry as tool_registry
from app.persistence.write_behind import write_behind
from app.services import (
    audit_service as audit_service, message_service as message_service, project_service as project_service,
    rollback_service as rollback_service, session_service as session_service, task_service as task_service,
    turn_service as turn_service,
)
from sqlalchemy.orm import load_only

# 以下模块在函数边界读取同一份状态和事件接收器，不创建第二份运行表。
from .engine_goals import (
    _MODE_HINTS as _MODE_HINTS, _PLAN_TOOLS as _PLAN_TOOLS, _READONLY_TOOLS as _READONLY_TOOLS,
    _continue_goal_turn as _continue_goal_turn, _emit_goal_exhausted as _emit_goal_exhausted,
    _goal_active as _goal_active, _goal_todo_summary as _goal_todo_summary,
    _inject_mcp_tools as _inject_mcp_tools, _should_continue_goal as _should_continue_goal,
    _visible_goal_tool as _visible_goal_tool,
)
from .engine_wakeup import (
    _announce_workflow_wakeup as _announce_workflow_wakeup,
    _pause_workflows_on_stop as _pause_workflows_on_stop,
    _wakeup_turn_for_subagents as _wakeup_turn_for_subagents,
    _wakeup_turn_for_workflow as _wakeup_turn_for_workflow, cancel_workflow_wakeup as cancel_workflow_wakeup,
    notify_workflow as notify_workflow, wakeup_session as wakeup_session,
)
from .engine_turn import (
    start_turn as start_turn,
)
from .engine_stop import (
    _finalize_cancelled_turn as _finalize_cancelled_turn, cancel_subagent_wakeup as cancel_subagent_wakeup,
    cancel_turn as cancel_turn, stop_session_execution as stop_session_execution,
)
from .engine_plans import (
    _expire_prior_proposals as _expire_prior_proposals, _find_plan_document as _find_plan_document,
    _plan_doc_belongs_to_other as _plan_doc_belongs_to_other, _read_plan_document as _read_plan_document,
    _read_plan_document_exact as _read_plan_document_exact, _resolve_plan_doc as _resolve_plan_doc,
    _resolve_workspace as _resolve_workspace, _stamp_plan_doc as _stamp_plan_doc,
    _supersede_stale_proposed as _supersede_stale_proposed,
    _turn_written_plan_docs as _turn_written_plan_docs,
)
from .engine_confirm import (
    execute_confirmed_plan as execute_confirmed_plan, retry_failed_step as retry_failed_step,
)
from .engine_memory import (
    _MEM_EXTRACT_STATE as _MEM_EXTRACT_STATE, _MEM_EXTRACT_TASKS as _MEM_EXTRACT_TASKS,
    _MEM_MAINT_INFLIGHT as _MEM_MAINT_INFLIGHT, _MEM_MAINT_LAST_RUN as _MEM_MAINT_LAST_RUN,
    _MEM_MAINT_LAST_SCAN as _MEM_MAINT_LAST_SCAN, _MEM_MAINT_MIN_INTERVAL_S as _MEM_MAINT_MIN_INTERVAL_S,
    _MEM_MAINT_SCAN_THROTTLE_S as _MEM_MAINT_SCAN_THROTTLE_S, _has_real_user_prose as _has_real_user_prose,
    _maybe_consolidate_memories as _maybe_consolidate_memories, _memory_cursor as _memory_cursor,
    _spawn_memory_extract as _spawn_memory_extract,
)


logger = logging.getLogger(__name__)

# 会话级运行锁（SQLite 串行写）
_running_turns: set[int] = set()
# 运行中 turn → 会话（工作流通知与“停止当前轮”暂停工作流据此定位会话）
_running_turn_session: dict[int, int] = {}
_cancel_events: dict[int, asyncio.Event] = {}
_turn_managers: dict[int, object] = {}
_turn_tasks: dict[int, asyncio.Task] = {}
# plan-562-2318 H1：子代理唤醒轮「turn 已建、还没真正跑起来」的窗口登记（turn_id → session_id）。
# 为什么单独一张表：`_running_turn_session` 要到 `start_turn` 内部才写入，而唤醒路径是
# 「写唤醒消息 → 建 turn → 起 task → task 里才 start_turn」，中间隔着两次 DB 写与一次事件循环调度。
# 停止按钮原先在这个窗口里直接 return False、随后只遍历 `_running_turn_session`，于是拿不到这个
# 轮次——用户点了停止，1.5s 后 AI 仍会继续说一轮。现在建好 turn 就登记进这里，停止入口据此能取消到它。
_pending_wakeup_turns: dict[int, int] = {}

# ── plan-474-2105：工具运行态与打断通道 ──────────────────────
# 主代理在工具执行期间原本完全看不到注入队列，子会话的提问要等当前工具结束才可见；
# 长命令 / sleep / wait 轮询会把这段时间拉得很长。这里登记「当前在跑什么、能不能打断」，
# 由 mailbox 在投递控制面消息时决定：置打断信号让等待让出，或等动作结束后再注入。
# turn_id → {"tool", "phase", "interruptible", "detail", "since"}
_tool_states: dict[int, dict] = {}
# turn_id → 打断信号（工具等待处与 LLM 调用前都会检查）
_wake_events: dict[int, asyncio.Event] = {}
# plan-20261020-bgtask：turn_id → 延后兑现的打断请求（来源标记）。
# 请求到达时模型正在思考、没有工具在等：先记下，等下一个「会等待」的工具启动时立刻兑现；
# 对 todo_write 这类瞬间完成的工具则直接丢弃——消息已在注入队列里，下一次 LLM 调用前就会被读到。
_pending_interrupts: dict[int, str] = {}


async def _flush_turn_buffer(session_id: int, turn_id: int) -> None:
    """在 turn 结束/状态直写前排空 write-behind 缓冲，并释放该 turn 的缓冲槽。"""
    if turn_id is None:
        return
    try:
        buf = write_behind.get(session_id, turn_id)
        await buf.flush()
        await write_behind.detach(session_id, turn_id)  # turn 收尾后释放，防注册表累积
    except Exception:
        logger.debug("[engine] flush turn buffer failed turn=%s", turn_id, exc_info=True)


async def _patch_turn(turn_id: int, **fields) -> None:
    """以写引擎单写线程提交 Turn 字段补丁（无锁单写者；None 值跳过，status 除外）。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.turn import Turn
        t = s.get(Turn, turn_id)
        if t is None:
            return
        for k, v in fields.items():
            if v is not None or k == "status":
                setattr(t, k, v)
        s.commit()

    await run_write_locked(patch, label=f"turn.patch.{turn_id}")


async def _patch_task(task_id: int, **fields) -> None:
    """以写引擎单写线程提交 Task 字段补丁。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.task import Task
        t = s.get(Task, task_id)
        if t is None:
            return
        for k, v in fields.items():
            if v is not None or k == "status":
                setattr(t, k, v)
        s.commit()

    await run_write_locked(patch, label=f"task.patch.{task_id}")


async def _patch_turn_bulk(turn_ids: list[int], **fields) -> None:
    """以写引擎单写线程对多个 Turn 应用同一字段补丁（如批量 superseded）。"""
    if not turn_ids:
        return
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.turn import Turn
        rows = s.query(Turn).options(
            load_only(Turn.id, Turn.plan_status, raiseload=True)
        ).filter(Turn.id.in_(turn_ids)).all()
        for t in rows:
            for k, v in fields.items():
                if v is not None or k == "status":
                    setattr(t, k, v)
        s.commit()

    await run_write_locked(patch, label="turn.patch.bulk")


async def _patch_task_bulk(task_ids: list[int], **fields) -> None:
    """以写引擎单写线程对多个 Task 应用同一字段补丁（如批量 cancelled）。"""
    if not task_ids:
        return
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.task import Task
        rows = s.query(Task).options(
            load_only(Task.id, Task.status, Task.is_hidden, raiseload=True)
        ).filter(Task.id.in_(task_ids)).all()
        for t in rows:
            for k, v in fields.items():
                if v is not None or k == "status":
                    setattr(t, k, v)
        s.commit()

    await run_write_locked(patch, label="task.patch.bulk")


async def _patch_message(message_id: int, **fields) -> None:
    """写引擎单写线程提交 Message 字段补丁（如 turn_id 回填）。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.message import Message
        m = s.get(Message, message_id)
        if m is None:
            return
        for k, v in fields.items():
            setattr(m, k, v)
        s.commit()

    await run_write_locked(patch, label=f"message.patch.{message_id}")


async def _patch_session(session_id: int, **fields) -> None:
    """写引擎单写线程提交 Session 字段补丁（如 goal_turns_used）。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.message import Session as _Sess
        row = s.get(_Sess, session_id)
        if row is None:
            return
        for k, v in fields.items():
            setattr(row, k, v)
        s.commit()

    await run_write_locked(patch, label=f"session.patch.{session_id}")


async def _patch_turn_cancel(turn_rows: list, turn_ids: list[int]) -> None:
    """批量置 cancelled：status=cancelled，completed_at 缺失时补当前时间（写引擎内）。"""
    from datetime import datetime, timezone
    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.turn import Turn
        rows = s.query(Turn).options(
            load_only(Turn.id, Turn.status, Turn.completed_at, raiseload=True)
        ).filter(Turn.id.in_(turn_ids)).all()
        for t in rows:
            t.status = "cancelled"
            t.completed_at = t.completed_at or datetime.now(timezone.utc).isoformat()
        s.commit()

    await run_write_locked(patch, label="turn.patch.cancel")
_cancel_finalizers: dict[int, asyncio.Task] = {}
# plan-547: 运行中 turn 的用户消息注入队列（turn_id -> 待注入项）。
# 注入项在 agent_loop 每次 LLM 调用前被 drain 进上下文（下次调用前传达给 AI）。
_pending_inputs: dict[int, list[dict]] = {}

# v39 子代理完成唤醒：会话级运行 turn 计数（session_id -> 数量）。
# 后台子代理终态时据此判断会话是否空闲——空闲才自动唤醒主代理
# （对齐 zcode background-task-notifications：不再等用户下一条消息触发送达）。
_running_session_turns: dict[int, int] = {}
# 唤醒任务防重（session_id -> task）：同会话同时只调度一个唤醒 turn。
_subagent_wakeups: dict[int, asyncio.Task] = {}
# plan-560-2311 B1：子代理唤醒正在创建轮次的会话（消息已写、轮次未建好）不能被打断，
# 否则会留下一条没有轮次的唤醒消息——与 `_workflow_wakeup_creating` 同一个道。
_subagent_wakeup_creating: set[int] = set()
# plan-549-2281 修复：子代理完成行的落库任务（session_id -> [task]）。
# 唤醒轮要用 `_history_cutoff` 做回放去重，完成行必须先落完库再起 turn，
# 否则它既不在历史里、又晚于判定线而被重复注入，且消息流里会排到唤醒分隔线之下。
# plan-560-2311 B3：改为每会话一个列表——旧实现单槽位，多个子代理连编完成时后写入的任务
# 覆盖前一个，唤醒轮只等到最后一个，先前的完成行可能还没落完库就被判成「晚于判定线」。
_completion_rows: dict[int, list[asyncio.Task]] = {}


def _session_turn_busy(session_id: int) -> bool:
    """该会话当前是否有主 turn 在运行（含确认执行/唤醒/目标续跑各路径）。"""
    return _running_session_turns.get(session_id, 0) > 0


def session_has_live_execution(session_id: int) -> bool:
    """会话是否仍有运行中的主代理轮次或后台子代理（plan-20261014-fix4：永久删除前先停止）。"""
    if _session_turn_busy(session_id) or session_id in _running_turn_session.values():
        return True
    if any(getattr(m, "session_id", None) == session_id for m in list(_turn_managers.values())):
        return True
    # plan-560-2311 B1：主 turn 结束的 finally 已经 `_turn_managers.pop(turn_id)`，而后台子代理
    # 此刻仍可能挂在**会话级** manager 上（`_cleanup_manager_if_idle` 遇 pending>0 时不清理）。
    # 只查 turn 级登记会让「删除 / 停止前先停执行」的判定返回 False —— 后台子代理于是没人停。
    _mgr = peek_subagent_manager(session_id)
    if _mgr is None:
        return False
    try:
        return int(_mgr.pending_count()) > 0
    except Exception:  # noqa: BLE001 — 状态读不出来按「无执行」处理，不能因此挡住宿主流程
        logger.debug("[engine] 会话级子代理状态读取失败 session=%s", session_id, exc_info=True)
        return False


def any_live_execution() -> bool:
    """全局是否有主代理轮次或后台子代理在运行（回收数据库空间前判断，避免阻塞进行中的对话）。"""
    if _running_session_turns or _running_turn_session or _turn_managers:
        return True
    # plan-560-2311 B1：同上——会话级 manager 可能脱离 turn 级登记继续跑后台子代理。
    # 这里按「仍有子代理在运行」判定而不是「注册表非空」：只剩未送达通知的保活 manager
    # 不该让空间回收被永久挡住。
    for _mgr in peek_all_managers().values():
        try:
            if int(_mgr.pending_count()) > 0:
                return True
        except Exception:  # noqa: BLE001
            logger.debug("[engine] 子代理管理器状态读取失败(按无运行处理)", exc_info=True)
    return False


def _session_turn_enter(session_id: int | None) -> None:
    """会话运行 turn 计数 +1（start_turn / execute_confirmed_plan 进入时调用）。"""
    if session_id is None:
        return
    _running_session_turns[session_id] = _running_session_turns.get(session_id, 0) + 1


def _session_turn_leave(session_id: int | None) -> None:
    """会话运行 turn 计数 -1（各处 finally 调用；归零即移除，避免注册表累积）。"""
    if session_id is None:
        return
    n = _running_session_turns.get(session_id, 0) - 1
    if n > 0:
        _running_session_turns[session_id] = n
    else:
        _running_session_turns.pop(session_id, None)


def running_turn_id(session_id: int) -> int | None:
    """该会话当前运行中的 turn id（无则 None）。

    一个会话同时只有一个 turn，因此取第一个命中即可；mailbox 与后台命令回报
    据此判断「注入当前轮」还是「拉起一轮」。
    """
    for tid, sid in _running_turn_session.items():
        if sid == session_id:
            return tid
    return None


def wake_event_for(turn_id: int) -> asyncio.Event:
    """取该 turn 的打断信号（懒创建）。turn 收尾时自动丢弃。"""
    ev = _wake_events.get(turn_id)
    if ev is None:
        ev = asyncio.Event()
        _wake_events[turn_id] = ev
    return ev


def set_tool_state(
    turn_id: int,
    *,
    tool: str,
    phase: str = "running",
    interruptible: str = "never",
    detail: str = "",
) -> None:
    """登记当前工具运行态。`interruptible` 取值见 `request_interrupt`。

    plan-20261020-bgtask：默认档位由 abort 改为 never——只有明确在「等待」的工具才允许被打断，
    漏登记的工具宁可不打断，也不能被当场取消（取消会丢掉已发生的副作用与结果）。
    """
    _tool_states[turn_id] = {
        "tool": tool,
        "phase": phase,
        "interruptible": interruptible,
        "detail": detail[:200],
        "since": time.monotonic(),
    }


def clear_tool_state(turn_id: int) -> None:
    _tool_states.pop(turn_id, None)


def tool_state(turn_id: int) -> dict | None:
    return _tool_states.get(turn_id)


def request_interrupt(turn_id: int, *, reason: str = "", source: str = "") -> bool:
    """请求打断该 turn 的等待，让它尽快处理邮箱里的控制面消息。

    三档语义（与 `agent_loop` 的工具分派一致）：
      · never —— 写文件、正在等待用户回答：不打断，消息留在注入队列，动作结束立刻生效；
      · detach —— 前台同步命令（含 sleep）：转后台后让出，进程继续跑；
      · abort（默认）—— `wait=true` 类等待与纯读工具：直接结束等待。
    返回是否真的置位了打断信号（False = 该 turn 不在运行，或当前没有可打断的动作）。

    plan-20261020-bgtask：此刻没有任何工具在等（模型正在思考 / 输出）时**不直接置位**——
    旧实现照样置位，信号一直残留到下一个工具启动的瞬间，把一个毫不相干的工具（如 todo_write）
    当场「让出」，界面上就出现了莫名其妙的「已让出等待」。现在改为记成延后请求
    （见 `claim_pending_interrupt`）：下一个会等待的工具启动时才兑现，其余工具直接丢弃。
    `source` 记在运行态里，供让出文案说明到底是谁的消息。
    """
    if turn_id not in _running_turns:
        return False
    st = _tool_states.get(turn_id)
    if st is None:
        _pending_interrupts[turn_id] = source or reason
        logger.info(
            "[interrupt.defer] turn=%s reason=%s source=%s（此刻没有工具在等，下一个会等待的工具启动时兑现）",
            turn_id, reason, source,
        )
        return False
    if st.get("interruptible") not in ("abort", "detach"):
        logger.info(
            "[interrupt.skip] turn=%s tool=%s reason=%s（不可打断，动作结束后注入）",
            turn_id, st.get("tool"), reason,
        )
        return False
    ev = _wake_events.get(turn_id)
    if ev is None:
        return False
    st["interrupt_source"] = source or reason
    ev.set()
    logger.info(
        "[interrupt.request] turn=%s tool=%s reason=%s source=%s",
        turn_id, st.get("tool"), reason, source,
    )
    return True


def interrupt_source(turn_id: int) -> str:
    """打断信号的来源标记（邮箱消息类型）；没有则空串。"""
    return str((_tool_states.get(turn_id) or {}).get("interrupt_source") or "")


def claim_pending_interrupt(turn_id: int) -> str | None:
    """工具启动时取走（并清除）此前延后的打断请求，返回来源标记；没有则 None。

    无论工具能否被打断都会取走：能打断的（前台命令 / wait 轮询）由调用方立刻兑现；
    不能打断的瞬间工具直接丢弃——那条消息已在注入队列里，工具一结束、下一次 LLM 调用前就会被读到。
    """
    return _pending_interrupts.pop(turn_id, None)


def pop_interrupt(turn_id: int) -> dict | None:
    """取出并清除该 turn 的打断状态（工具等待处让出后调用）。"""
    st = _tool_states.pop(turn_id, None)
    ev = _wake_events.get(turn_id)
    if ev is not None:
        ev.clear()
    return st


def _mailbox_pending(session_id: int, replayed_upto: int | None = None) -> list[dict]:
    """取邮箱里排队的消息（plan-474-2105）。

    P2 汇报不会主动唤醒会话（避免白烧 token），由这里在下一次 turn 开始时并入注入项；
    P0 控制面消息通常已被 deliver 即时投递，取到的是「没能唤醒成功」的残留项。
    replayed_upto：见 `_history_cutoff`——已被本轮历史回放的落库副本不再重复注入。
    """
    try:
        from app.orchestration import mailbox

        return mailbox.take_pending(session_id, replayed_upto=replayed_upto)
    except Exception:  # noqa: BLE001 — 取队列失败不能影响 turn 启动
        logger.debug("[mailbox] 取排队消息失败(非阻塞) session=%s", session_id, exc_info=True)
        return []


async def _history_cutoff(db: AsyncSession, session_id: int) -> int | None:
    """本轮上下文装配前，该会话已有的最大消息 id（plan-20261022-release-ci）。

    子会话的提问 / 汇报 / 结论先落库为主会话的系统消息，历史装配会把它作为一条用户输入回放；
    同一条消息若还留在邮箱队列或注入队列里，第一次模型调用前又会被注入一遍——结论原文在同一轮
    上下文里出现两次。装配前记下这条判定线，落库副本 id 不超过它的注入项直接丢弃。
    """
    try:
        from sqlalchemy import func as _func, select as _select

        from app.persistence.models.message import Message as _Message

        return (await db.execute(
            _select(_func.max(_Message.id)).where(_Message.session_id == session_id)
        )).scalar()
    except Exception:  # noqa: BLE001 — 取不到判定线就不去重（宁可重复，不丢消息）
        logger.debug("[engine] 取历史判定线失败(非阻塞) session=%s", session_id, exc_info=True)
        return None


def _not_replayed(items: list[dict], replayed_upto: int | None) -> list[dict]:
    """去掉已被历史回放的注入项（落库副本 id 不超过判定线）。"""
    if replayed_upto is None:
        return items
    return [
        it for it in items
        if not (isinstance(it, dict) and isinstance(it.get("message_id"), int) and it["message_id"] <= replayed_upto)
    ]


def inject_input(turn_id: int, item: dict) -> bool:
    """向运行中的 turn 注入一条用户消息。turn 未在运行时返回 False（调用方走常规发送）。"""
    if turn_id not in _running_turns:
        return False
    _pending_inputs.setdefault(turn_id, []).append(item)
    return True


def has_injected_inputs(turn_id: int, *, urgent_only: bool = False) -> bool:
    """该 turn 是否有尚未被模型读取的注入项（用户消息 / 子会话与子代理的提问、汇报）。

    阻塞等待类的工具（等子代理 / 等子会话）据此在等待期间让出：消息已在队列里，
    却要等阻塞结束才会被下一次 LLM 调用读到，对方（正在等答复的子会话 / 子代理）就会白等到超时。

    urgent_only：只看值得打断等待的项。没有 priority 字段的（用户追加、同级消息）一律算紧急；
    带 priority 的按邮箱口径，0 = 控制面（提问 / 答复）紧急，其余（进度汇报、完成汇报）不打断，
    否则兄弟子会话每发一条进度就会把主代理的等待打断一次，白烧一步模型调用。
    """
    items = _pending_inputs.get(turn_id) or []
    if not urgent_only:
        return bool(items)
    return any(int(it.get("priority", 0) or 0) <= 0 for it in items if isinstance(it, dict))


def drain_injected_inputs(turn_id: int) -> list[dict]:
    """取走并清空该 turn 的待注入项（agent_loop 每次 LLM 调用前调用）。"""
    # 模型即将读到这些消息，此前延后的打断请求随之作废
    _pending_interrupts.pop(turn_id, None)
    return _pending_inputs.pop(turn_id, [])


def discard_injected_inputs(turn_id: int) -> list[dict]:
    """turn 结束时取走残留注入项（防内存泄漏；正常路径已被 drain 清空）。

    plan-156-621：改为返回被丢弃的项。带 `_persist_on_drop` 标记的项（子会话结论汇报）
    必须由收尾方落库——注入与收尾同刻发生时，它既没进上下文也没落库，结论会彻底消失。
    """
    return _pending_inputs.pop(turn_id, None) or []


def _on_agent_report(manager, session_id: int, turn_id: int,
                     agent_id: int, message: str, kind: str) -> None:
    """plan-330-1648 M4 → plan-549-2281 修复：子代理进度上报改走邮箱。

    此前只写 `_pending_inputs`（不落库）——turn 运行中主代理能看到，但前端为
    「子代理进度上报」准备的消息流行永远等不到数据；turn 结束后的上报走
    `queue_leader_note` 完成队列，用户同样不可见。现在统一 `mailbox.publish`（P2）：
    落库成行（前端渲染）、运行中注入、空闲排队由下一次 turn 带走。

    plan-549-2281 修复：这里**只处理进度上报**。提问（kind=question）根本到不了此处——
    `agent_loop._run_report_to_leader` 在 kind=="question" 时已 return，走
    `subagent_comm.publish_question` 的 P0 通道（能打断主代理的次要等待）。
    旧实现还留着 `SUBAGENT_QUESTION if kind == "question"` 的映射，是子会话迁移的遗留，
    永远命中不到；留着会让读者误以为提问有两条投递路径。
    """
    text = f"【子代理进度上报 subagent#{agent_id}】{message}"
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return  # 无事件循环（测试 / 关停路径）：不投递
    from app.orchestration import mailbox

    try:
        loop.create_task(mailbox.publish(
            mailbox.MailKind.SUBAGENT_REPORT, session_id=int(session_id), text=text,
            source_session_id=int(session_id),
            # plan-20261026-notice-turn：归属主代理这一轮——撤回该轮时进度上报一起软删。
            # 此前不传：落库 turn_id 为空，撤销后这一行永远留在消息流里。
            turn_id=turn_id,
        ))
    except Exception:
        logger.debug("[engine] 子代理上报投递失败(非阻塞)", exc_info=True)


def _on_subagent_finished(manager, session_id: int, handle) -> None:
    """v39 子代理完成唤醒：后台子代理进入终态时的调度入口（manager 回调）。

    修复背景：此前完成通知只入队，等主代理“下一次” LLM 调用或用户下一条消息
    才送达——主 turn 已结束时表现为“子代理跑完了但主代理没被唤醒”。
    现在三件事：
      ① 广播 subagent.pending：前端在子代理运行期间保持“运行中”并显示等待提示；
      ② 会话空闲且仍有未送达通知时，调度唤醒 turn 把完成报告送达主代理；
      ③ v44：会话空闲且没有任何后续轮次接管时，补发权威收尾事件
         session.completed(subagent_pending=0)，摘除侧栏「运行中」标记——
         否则子代理全部结束、无唤醒的会话会永久停留在“转圈”假象。
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return  # 无事件循环（测试/关停路径）：不调度
    try:
        pending = int(manager.pending_count())
    except Exception:
        pending = 0
    # 前端状态同步：>0 保持会话运行标记；=0 时前端不再本地摘除（v44），
    # 统一等权威事件（本函数末尾的收尾补发 / 唤醒轮 / 主 turn 收尾的 session.completed）
    try:
        loop.create_task(broadcast(session_id, {
            "event": "subagent.pending",
            "payload": {"session_id": session_id, "pending": pending},
        }))
    except Exception:
        logger.debug("[engine] subagent.pending 广播调度失败(非阻塞)", exc_info=True)
    # plan-549-2281 修复：完成通知同时落一条用户可见的消息流行（mailbox P2）——完成队列里
    # 的通知文本是给模型看的（带 collect_results 引导），此前用户在消息流里看不到子代理结束。
    # 落库成行后与提问 / 进度上报同一版式；P2 不参与唤醒判定，不影响下方既有的唤醒机制。
    #
    # 【落库时序】必须**先落库再调度唤醒**：唤醒轮会用 `_history_cutoff` 取「装配前该会话的
    # 最大消息 id」做去重判定线，完成行若在唤醒轮读历史之后才落库，就会既不在历史回放里、
    # 又因为 message_id 晚于判定线而被再注入一次（重复一行），在消息流里还会排在唤醒分隔线
    # 之下——看起来像「唤醒轮先说了话，子代理才结束」。所以这里把落库任务收起来，等它真正
    # 写完再往下走；写失败也继续（非阻塞渲染，不能因此不唤醒）。
    completion_row: asyncio.Task | None = None
    try:
        from app.orchestration import mailbox
        from app.orchestration.subagent import format_completion_row
        completion_row = loop.create_task(mailbox.publish(
            mailbox.MailKind.SUBAGENT_COMPLETION,
            session_id=int(session_id), text=format_completion_row(handle),
            source_session_id=int(session_id),
            # plan-20261026-notice-turn：归属派生子代理的那一轮——撤回该轮时完成行一起软删
            # （子代理在 turn 结束后才跑完也要归到原轮）。不传则落库 turn_id 为空，
            # 撤销后「【子代理已完成…】」仍会重新出现在消息流里。
            turn_id=getattr(handle, "turn_id", None),
        ))
    except Exception:
        logger.debug("[engine] 子代理完成行落库失败(非阻塞)", exc_info=True)
    if completion_row is not None:
        # 本函数是同步回调，不能 await；把任务交给唤醒路径，由它在起 turn 前等它完成。
        # plan-560-2311 B3：追加进每会话任务列表（不再覆盖），完成的那个只从列表里摘自己——
        # 多个子代理连编完成时唤醒轮才能等齐全部落库任务。
        _completion_rows.setdefault(session_id, []).append(completion_row)

        def _forget_row_task(_t: asyncio.Task, _sid: int = session_id) -> None:
            bucket = _completion_rows.get(_sid)
            if not bucket:
                return
            with contextlib.suppress(ValueError):
                bucket.remove(_t)
            if not bucket:
                _completion_rows.pop(_sid, None)

        completion_row.add_done_callback(_forget_row_task)
    if pending > 0:
        return
    if _session_turn_busy(session_id):
        return  # 会话仍在运行 → 完成通知随该轮注入通道送达，无需唤醒
    # v44: 无主 turn 且子代理全部结束——判断是否有唤醒轮接管运行态：
    #   ① 唤醒在途（existing 未完成）→ 由该唤醒轮接管，不补发；
    #   ② 唤醒可用且有未送达报告 → 调度唤醒（subagent.wakeup/turn.started 会置运行标记）；
    #   ③ 其余情况（唤醒禁用 / 无报告可取 / 调度失败）→ 会话就此空闲，补发收尾事件。
    wakeup_scheduled = False
    if settings.subagent_wakeup_enabled:
        try:
            has_notes = bool(manager.has_unclaimed_notes())
        except Exception:
            has_notes = False
        if has_notes:
            existing = _subagent_wakeups.get(session_id)
            if existing is not None and not existing.done():
                return  # 已有唤醒在途（期间新完成的通知随该次唤醒一并送达）
            try:
                _subagent_wakeups[session_id] = loop.create_task(_wakeup_turn_for_subagents(session_id))
                wakeup_scheduled = True
            except Exception:
                logger.debug("[engine] 唤醒 turn 调度失败(非阻塞)", exc_info=True)
    if not wakeup_scheduled:
        try:
            loop.create_task(broadcast_session_completed(session_id, subagent_pending=0))
        except Exception:
            logger.debug("[engine] 空闲收尾广播调度失败(非阻塞)", exc_info=True)


def _cleanup_manager_if_idle(session_id: int, manager) -> None:
    """plan-330-1648 M7: turn 收尾时**按需**销毁子代理管理器。

    旧实现无条件 cleanup(session_id)：后台子代理仍在运行时，其 handle/完成通知/上报
    全随 manager 消失，表现为“子代理做到一半断了、结果没了”（用户反馈问题4）。
    现在：仍有运行中的子代理、或仍有未送达的完成通知/上报 → 保留 manager，
    下一轮 turn 启动时 drain_completions() 自动把它们送达主代理；
    会话删除/应用关停路径仍会强制清理。
    """
    if manager is None:
        return
    try:
        _pending = manager.pending_count()
        if _pending > 0:
            logger.info("[engine] 会话 %s 仍有 %d 个子代理在后台运行，保留子代理管理器",
                        session_id, _pending)
            return
        if manager.has_unclaimed_notes():
            logger.info("[engine] 会话 %s 有未送达的子代理通知，保留子代理管理器", session_id)
            return
    except Exception:
        logger.debug("[engine] 子代理管理器空闲判定失败(按清理处理)", exc_info=True)
    cleanup(session_id)


# v2.2 (plan-88): checkpoint GC 触发倒计时——每 checkpoint_gc_interval_turns 个
# turn 完成触发一次（当前工作区），治理 .chatcoder/checkpoints 目录膨胀。
_checkpoint_gc_countdown = 0


async def _maybe_run_checkpoint_gc(db: AsyncSession, workspace: str | None) -> None:
    """低频 checkpoint 垃圾回收（失败不阻塞 turn 收尾）。"""
    global _checkpoint_gc_countdown
    if not workspace:
        return
    _checkpoint_gc_countdown -= 1
    if _checkpoint_gc_countdown > 0:
        return
    _checkpoint_gc_countdown = settings.checkpoint_gc_interval_turns
    try:
        from app.services import checkpoint_gc as _gc
        await _gc.run_cleanup_for_workspace(db, workspace)
    except Exception:
        logger.debug("[engine] checkpoint GC 失败(非阻塞)", exc_info=True)


# plan-474-2105：空闲唤醒的合并窗口（秒）——同一时段的子会话提问 / 后台命令完成合并成一轮
_WAKEUP_MERGE_DELAY_SEC = 1.5


# ── 工作流通知与唤醒（设计 §5.8）─────────────────────────
# 工作流进入完成 / 失败 / 等待决定等关键状态时，主代理需要知道并向用户汇报。
# 通知先入队，等会话空闲后统一送达（唤醒一轮）：同一时段的多条通知合并为一轮，
# 当前轮未结束时等待，不会因为 turn 提前结束而丢失。
WORKFLOW_WAKEUP_DELAY_SEC = 2.0
WORKFLOW_WAKEUP_POLL_SEC = 1.0
# 用户主动停止当前轮的来源（工作流据此暂停；回滚、内部取消不暂停）
_USER_STOP_SOURCES = frozenset({"ws", "pet", "unknown"})
_workflow_notes: dict[int, list[str]] = {}
_workflow_wakeups: dict[int, asyncio.Task] = {}
# 唤醒轮正在创建的会话：消息与轮次之间不能被打断（见 cancel_workflow_wakeup）
_workflow_wakeup_creating: set[int] = set()
