"""Turn 引擎（v2 总控）：一次用户消息 = 一个 turn。

流程：创建快照 → 构建主上下文 → 主代理 loop（可 spawn 子代理）→
收集结果 → turn 完成摘要 → 记忆提取（异步）→ 广播。
"""
import asyncio
import contextlib
import logging
import re
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import resolve_workspace_root, settings
from app.orchestration.approval_policy import (
    normalize_approval_mode,
    normalize_execution_mode,
)
from app.core.enums import MsgType, SenderType
from app.orchestration.workflow.store import list_paused_workflows, list_pending_gates
from app.orchestration.workflow.tools import append_workflow_tools
from app.models.base import resolve_reasoning
from app.orchestration.agent_events import (broadcast, broadcast_session_completed,
                                            broadcast_turn_updated)
from app.orchestration.agent_loop import run_agent_loop
from app.orchestration.context_manager import (
    _collect_plan_history, build_main_context, build_subagent_context,
)
from app.orchestration.subagent import (
    cleanup, get_subagent_manager, list_resumable_subagents, peek_all_managers,
    peek_subagent_manager, resume_subagent,
)
from app.orchestration.agent_team import load_team
from app.orchestration.subagent_tools import (
    SUBAGENT_TOOL_NAMES, apply_team_tools,
)
# plan-156-619 S4：执行模式 → 子代理 / 子会话能力矩阵，以及子会话工具组。
# 这一层是边界唯一事实源；engine 只按矩阵决定下发哪组 schema，不再用布尔开关拼条件。
from app.orchestration.tools.registry import tool_registry
from app.persistence.write_behind import write_behind
from app.services import audit_service, message_service, project_service, rollback_service, session_service, task_service, turn_service
from app.services import permission_profile_service as _pps_defaults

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
        rows = s.query(Turn).filter(Turn.id.in_(turn_ids)).all()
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
        rows = s.query(Task).filter(Task.id.in_(task_ids)).all()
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
        rows = s.query(Turn).filter(Turn.id.in_(turn_ids)).all()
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

# 命令模式：只读审阅（/chat）工具白名单
# v7: 追加 ask_user_question/todo_write 为通用工具——四种模式（只读/计划/完全访问/计划执行）
# 全部可用：结构化提问（需求澄清）与执行清单是通用能力，不因模式受限。
# plan-230-1144 M1.2 起技能加载 / 压缩回看 / 符号检索等纯读能力四种模式全部可用。
# plan-20261016-ux（问题 7）：兜底白名单与 permission_profile_service 的默认集合同源，
# 不再各写一份（此前两边各自增删，兜底路径一走就「缺工具」）。
_READONLY_TOOLS = list(_pps_defaults.READONLY_TOOLS)
# 规划模式（/plan）：只读 + 允许写计划文档 + 命令行
# v3.0 (plan-88): 追加 terminal_exec——计划模式 AI 可执行命令（只读命令免审批，
# 其余走审批卡；cwd 是否可越出工作区由 plan_mode_allow_outside_access 开关控制）。
# todo_write/ask_user_question 已属通用工具（见 _READONLY_TOOLS），此处不再重复。
_PLAN_TOOLS = list(_pps_defaults.PLAN_TOOLS)

_MODE_HINTS = {
    # plan-workflow-collab：工作流模式——用户显式选择以工作流完成任务（多步协同、评估把关、确认后返工）
    "workflow": (
        "【工作流模式】用户选择了工作流模式：本轮的任务默认用工作流完成，而不是你自己直接改代码。\n"
        "1. 先做必要的只读探索，弄清涉及的模块、约束与验收方式（可以派只读探索子代理）。\n"
        "plan-560-2311 C2：本模式的子代理能力与智能体模式完全相同——需要并行实现时，"
        "也可以按「写入范围零交集」派 mode=\"agent\" 的可写子代理；工作流节点自身的写入仍受 write_scope 约束。\n"
        "2. 用 plan_workflow 规划：按“探索 → 实现 → 评估”组织步骤，评估步骤写清可核验的 acceptance 并 rework_to 对应的实现步骤；"
        "能并行的独立部分拆成多个子工作流（写入范围不重叠，否则用 depends_on 串行）；多个子工作流时用 after 做集成验收；"
        "能用命令验证的（测试、类型检查、构建）写进 commands。\n"
        "3. 在回复里用几句话说明拆分思路，等用户确认计划后再 start_workflow（设置为无需确认时会直接开始）。\n"
        "4. 运行中不要自己动手做工作流里的步骤；有步骤待确认时，按通知先核实、再向用户汇报并给出建议，"
        "用户决定后调用 decide_workflow。\n"
        "5. 完成后按过程报告详细汇报：产出、改动、验证、返工原因与整改情况、遗留问题。\n"
        "例外：纯问答、解释代码、查看状态、一两步就能完成的小改动，直接处理即可，并说明为什么没有用工作流。"
    ),
    "readonly": (
        "【审阅模式】当前处于只读审阅模式，你只能查看、检索、分析代码，"
        "严禁执行任何修改操作（禁止写入文件、运行命令、应用补丁）；"
        "可以用 git 工具查看提交历史与差异（log / blame / show / diff），可以打开与读取网页。"
        "请直接给出审阅意见、发现的问题与改进建议。"
    ),
    "plan": (
        "【规划模式】请先规划再执行：不要直接修改业务代码。"
        "执行流程：\n"
        "1. 先用 todo_write 建立调研清单（要改哪些文件、要先查清哪些事实），"
        "再按清单逐项探索；每完成一项立即标记为 completed。\n"
        "1b. 仅当本轮智能体分工允许派发只读成员时，才可为互相独立的代码调查"
        "并行调用 spawn_subagent（mode=readonly）。浏览器、桌面和拓展任务由有权限的主代理处理。\n"
        "1a. 若上下文提供「Plan History」（本会话此前各轮计划与状态），"
        "按 Collect → Merge → Replan 三步产出新方案：Collect——逐轮读取，"
        "找出所有未完结轮中尚未完成的需求（done/cancelled 轮的已完成内容"
        "不重复列入，cancelled 除非用户本轮重提）；Merge——把历史未完成项"
        "与本轮新增需求合并为统一需求全集，同一需求多轮出现时合并去重、"
        "以最新表述为准，仅用户明确移除的才剔除；Replan——以合并后的全集"
        "重新完整规划（目标、步骤、顺序、涉及文件、验收标准），生成全新"
        "文档，不在旧文档上打补丁、不只写新需求增量。计划文档形态多变，"
        "禁止文本匹配比对，按语义继承每个未完成项。\n"
        "2. 探索完成后，在项目根目录创建 ai/ 目录，用 fs_write 编写本计划文档 "
        "ai/chatcoder-plan-{session_id}-{turn_id}.md，"
        "必须严格使用这个文件名，不要自行改名或加序号/时间戳。"
        "文档包含目标、步骤拆解、涉及文件与验收标准。\n"
        "2a. 调整/修订方案时同样只写新文档：不要用编辑工具（editor_apply_diff / "
        "multi_file_edit 等）修改历史方案文档（计划模式下编辑类工具一律被拒绝）；"
        "请基于历史方案与用户最新意见，用 fs_write 重新写出完整的新方案文档，"
        "历史文档保持原样留档。\n"
        "3. 文档写出后本轮即结束，交付用户确认；此时不要执行方案中的业务修改动作。\n"
        "4. 执行期间保持清单状态实时更新：每完成一项立即用 todo_write 标记 completed，系统会在每次调用时向你提供计划状态全集。\n"
        "【重要】方案文档必须通过调用 fs_write 工具写入文件才算完成——"
        "仅在回复正文或思考中输出方案内容不会被保存，未调用 fs_write 写入文档将导致任务失败。"
        "【注意】系统不会替你拆分步骤，也不会要求你确认步骤；分步完全由你通过 todo_write 决定。"
    ),
}


async def _inject_mcp_tools(
    db, agent, tool_schemas: list, turn_id: int, *, readonly_only: bool = False,
    allowed: set[str] | None = None, extra_allowed: set[str] | None = None,
) -> int:
    """主 turn 路径 MCP 工具注入（plan-230-1144 M1.3）。

    此前同一段逻辑在 engine.py 里复制粘贴了 3 份，且 readonly/plan 分支根本不调用
    它——导致计划/审阅模式下 MCP 工具完全不可用。现收敛为单一入口：

    - 按 schema 名去重（v10 修复：无条件 append 会使第二次 turn 出现重复工具名，
      LLM 报 "Tool names must be unique" HTTP 400）；
    - 全局 registry 缺失时才注册，使 executor 可执行；
    - readonly_only=True（只读/计划模式）时仅注入 low 风险（只读类）MCP 工具，
      让 codegraph 这类检索工具在规划/审阅时同样可用；写类 MCP 仍不暴露；
    - allowed 非 None 时只注入其中列出的 MCP 工具（设置页白名单勾选对 MCP 生效，
      由 permission_profile_service.mcp_allowed_tools 计算；None = 不限制）；
    - v36 (plan-321-1600 R1): readonly_only 下除只读类（low 风险）外，extra_allowed
      中显式勾选的 MCP 工具也放行（用户明确授权，但未勾选仍不可用）。

    失败不阻塞（返回 0）。返回实际注入数量。
    """
    try:
        from app.orchestration.tools.mcp_wrapper import build_mcp_tools_for_agent
        from app.services.skill_service import get_agent_mcp_servers
        mcp_servers = await get_agent_mcp_servers(db, agent)
        if not mcp_servers:
            return 0
        _mcp_tools = build_mcp_tools_for_agent(mcp_servers)
        if allowed is not None:
            _mcp_tools = [t for t in _mcp_tools if t.name in allowed]
        if readonly_only:
            # v36 (plan-321-1600 R1): 只读/计划模式默认仅注入只读类（low 风险）MCP 工具；
            # 用户在权限面板显式勾选的 MCP 工具（extra_allowed）额外放行。
            _extra = extra_allowed or set()
            _mcp_tools = [
                t for t in _mcp_tools
                if getattr(t, "risk_level", "medium") == "low" or t.name in _extra
            ]
        existing = {str(s.get("function", {}).get("name") or "") for s in tool_schemas}
        injected = 0
        for mt in sorted(_mcp_tools, key=lambda tool: tool.name):
            if mt.name in existing:
                continue
            tool_schemas.append(mt.function_schema())
            existing.add(mt.name)
            if not tool_registry.get(mt.name):
                tool_registry.register(mt)
            injected += 1
        if injected:
            logger.info(
                "[engine] turn=%s 注入 %d 个 MCP 工具%s",
                turn_id, injected, "（仅只读类）" if readonly_only else "",
            )
        return injected
    except Exception:
        logger.debug("[engine] turn=%s MCP 工具注入失败(非阻塞)", turn_id, exc_info=True)
        return 0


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


# ── 目标模式（plan-671，对齐 zcode goal-continuation）──

def _goal_active(session) -> bool:
    return settings.goal_mode_enabled and (getattr(session, "goal_status", None) or "none") == "active"


def _visible_goal_tool(model) -> str:
    """plan-128-518: 目标完成工具在模型侧的可见名（ta3 模型为伪装名 CompleteGoal，其余为 goal_complete）。"""
    from app.models.providers.ta3_tool_aliases import visible_tool_name
    return visible_tool_name("goal_complete", getattr(model, "api_format", "") == "ta3")


def _should_continue_goal(session, final_status: str, cancel_event: asyncio.Event) -> bool:
    """turn 完成后的续跑判定：目标激活 + 正常完成 + 轮次未耗尽 + 未被取消。"""
    return (
        _goal_active(session)
        and final_status == "completed"
        and (session.goal_turns_used or 0) < settings.goal_max_continuation_turns
        and not cancel_event.is_set()
    )


async def _goal_todo_summary(db: AsyncSession, session_id: int) -> str:
    """最新 todo 清单状态摘要（续跑提示词附带给模型，失败返回空串）。"""
    try:
        from sqlalchemy import select

        from app.persistence.models.task import Task
        group = (await db.execute(
            select(Task).where(
                Task.session_id == session_id, Task.kind == "group", Task.title == "任务清单",
            ).order_by(Task.id.desc()).limit(1)
        )).scalars().first()
        if group is None:
            return ""
        steps = (await db.execute(
            select(Task).where(Task.parent_task_id == group.id)
            .order_by(Task.priority.asc(), Task.id.asc())
        )).scalars().all()
        if not steps:
            return ""
        lines = [f"- [x] {s.title}" if s.status == "done" else f"- [ ] {s.title}" for s in steps]
        return "当前清单状态：\n" + "\n".join(lines) + "\n\n"
    except Exception:
        logger.debug("[goal] todo 摘要读取失败(非阻塞)", exc_info=True)
        return ""


async def _continue_goal_turn(session_id: int, prev_turn_id: int) -> None:
    """目标续跑：间隔窗口后由服务端创建新 turn 继续推进（客户端断线不中断）。

    - 间隔窗口内被取消（用户停止）→ 直接返回，目标保持 active 可手动继续；
    - 续跑消息带 goal_continuation 标记（zcode model-only 语义：进模型上下文，
      前端渲染为细分隔线而非用户气泡）。
    """
    from app.persistence.database import async_session_factory

    try:
        await asyncio.sleep(settings.goal_continuation_interval_sec)
    except asyncio.CancelledError:
        logger.info("[goal] 续跑在间隔窗口被取消 session=%s", session_id)
        return

    async with async_session_factory() as db:
        try:
            session = await session_service.get_session(db, session_id)
            if session is None or not _goal_active(session):
                return
            if (session.goal_turns_used or 0) >= settings.goal_max_continuation_turns:
                return
            max_turns = settings.goal_max_continuation_turns
            next_n = (session.goal_turns_used or 0) + 1
            todo_summary = await _goal_todo_summary(db, session_id)
            # plan-128-518: 续跑提示里的工具名同样按模型可见名（ta3 伪装层）引用
            _goal_tool = "goal_complete"
            try:
                from app.persistence.models.model_reg import Model as _Model
                _mid = getattr(session, "model_id", None)
                if _mid:
                    _goal_tool = _visible_goal_tool(await db.get(_Model, _mid))
            except Exception:
                logger.debug("[goal] 解析续跑模型失败，沿用真实工具名", exc_info=True)
            prompt = (
                "[系统提醒] 会话目标尚未完成，请继续朝目标推进。\n\n"
                f"当前目标：{session.goal_text}\n"
                f"已自动续跑：{next_n}/{max_turns} 轮\n\n"
                f"{todo_summary}"
                "继续执行剩余工作。声称完成前先做完成审计：对照目标逐条核验证据（运行测试、读取结果）；"
                f"若目标已实际达成，请调用 {_goal_tool} 工具标记完成并给出总结；未达成就继续推进。"
            )
            # plan-522-2209：续跑轮此前用硬编码中文 f-string，绕过了 build_continuation_prompt，
            # 导致规则语言与语言纪律在续跑轮失效（该工厂成了死代码）。现在拼上工厂产出，
            # 让续跑轮与正常轮共享同一套语言约束与证据纪律。
            # 语言来源必须与上下文构建同源（全局规则 > 项目规则 > 用户消息）——
            # 不能凭空读一个不存在的 settings.reply_language，否则永远回落到 auto。
            try:
                from app.orchestration.context_manager import (
                    _resolve_rule_language,
                    _resolve_session_language,
                )
                from app.orchestration.prompts.continuation import build_continuation_prompt
                from app.services import project_service

                _goal_project = (
                    await project_service.get_project(db, session.project_id)
                    if getattr(session, "project_id", None) else None
                )
                _goal_ws = getattr(session, "worktree_path", None) or (
                    getattr(_goal_project, "path", "") or ""
                )
                _user_lang = await _resolve_session_language(
                    db, session_id, session.goal_text or "",
                )
                _reply_lang, _ = await _resolve_rule_language(_goal_ws, _goal_project, _user_lang)
                prompt = (
                    build_continuation_prompt(
                        objective=session.goal_text or "",
                        tokens_used=next_n,
                        token_budget=None,
                        language=_reply_lang,
                    )
                    + "\n\n---\n\n"
                    + prompt
                )
            except Exception:
                logger.debug("[goal] 续跑提示词组装失败，沿用基础文案", exc_info=True)
            user_msg = await message_service.create_message(
                db, session_id=session_id,
                sender_type=SenderType.USER.value,
                msg_type=MsgType.TEXT.value,
                content={"text": prompt, "goal_continuation": True,
                         "goal_turn": next_n, "goal_max_turns": max_turns},
                broadcast=True,
            )
            turn_id_new = await turn_service.create_turn(
                db, session_id=session_id, user_message_id=user_msg.id,
            )
            await _patch_message(user_msg.id, turn_id=turn_id_new)
            await _patch_session(session_id, goal_turns_used=next_n)
            logger.info("[goal] 续跑 turn=%s 创建（第 %d/%d 轮）session=%s", turn_id_new, next_n, max_turns, session_id)
            await broadcast(session_id, {
                "event": "goal.continued",
                "payload": {"turn_id": turn_id_new, "prev_turn_id": prev_turn_id, "turns_used": next_n},
            })

            async def _run():
                async with async_session_factory() as s:
                    try:
                        await start_turn(s, turn_id=turn_id_new)
                        await s.commit()
                    except Exception:
                        await s.rollback()
                        # plan-75-332 R6 修复：此处引用了未定义的 turn（本函数内变量是
                        # turn_id_new）——续跑 turn 执行异常时，这条日志本身会再抛
                        # NameError，把「可诊断的失败」变成「无法诊断的失败」。
                        logger.warning("[goal] 续跑 turn=%s 执行异常", turn_id_new, exc_info=True)
                        try:
                            await turn_service.update_turn_status(s, turn_id_new, "failed", summary="续跑执行异常", completed=True)
                            await s.commit()
                            await broadcast_turn_updated(session_id, turn_id_new, "failed")
                        except Exception:
                            pass

            _turn_tasks[turn_id_new] = asyncio.get_event_loop().create_task(_run())
        except Exception:
            await db.rollback()
            logger.warning("[goal] 续跑 turn 创建失败 session=%s", session_id, exc_info=True)


# plan-474-2105：空闲唤醒的合并窗口（秒）——同一时段的子会话提问 / 后台命令完成合并成一轮
_WAKEUP_MERGE_DELAY_SEC = 1.5


async def wakeup_session(session_id: int, *, prompt: str, reason: str = "") -> int | None:
    """会话空闲时创建一轮，把 `prompt` 送进主代理上下文（邮箱与后台命令完成共用）。

    返回新 turn id；会话仍忙 / 不存在 / 创建失败时返回 None（调用方负责把消息留在队列里）。
    唤醒轮消息沿用 `subagent_wakeup` 标记：前端渲染为细分隔线而不是用户气泡，
    语言判定回退到真实用户消息（与子代理唤醒完全同口径）。
    """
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


async def notify_workflow(session_id: int, text: str) -> None:
    """工作流关键状态变化 → 主代理：入队，并在会话空闲后唤醒一轮送达。"""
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
    try:
        await broadcast(session_id, {
            "event": "workflow.wakeup",
            "payload": {"session_id": session_id, "pending": pending, "turn_id": turn_id},
        })
    except Exception:
        logger.debug("[workflow] workflow.wakeup 广播失败(非阻塞) session=%s pending=%s", session_id, pending, exc_info=True)


async def _wakeup_turn_for_workflow(session_id: int) -> None:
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


async def _emit_goal_exhausted(db: AsyncSession, session_id: int, turn_id: int) -> None:
    """续跑轮次耗尽：落一条系统提示消息并广播 goal.stopped（幂等由调用方保证单次触发）。"""
    max_turns = settings.goal_max_continuation_turns
    try:
        await message_service.create_message(
            db, session_id=session_id, turn_id=turn_id,
            sender_type=SenderType.SYSTEM.value,
            msg_type=MsgType.TEXT.value,
            content={"text": f"目标续跑已达上限 {max_turns} 轮，已停止。可重新设定目标或手动继续。", "goal_stopped": True},
        )
    except Exception:
        logger.debug("[goal] 耗尽提示消息写入失败(非阻塞)", exc_info=True)
    await broadcast(session_id, {
        "event": "goal.stopped",
        "payload": {"turn_id": turn_id, "reason": "max_turns", "max_turns": max_turns},
    })


async def start_turn(db: AsyncSession, *, turn_id: int,
                     attachments: list[dict] | None = None,
                     reasoning_effort: str | None = None,
                     mode: str | None = None,
                     existing_task_id: int | None = None,
                     force_direct: bool = False,
                     stop_event: asyncio.Event | None = None,
                     # plan-166-767: 请求携带的权威模型（切换模型后立即发送时优先），
                     # 避免 PATCH 与 POST 竞态导致后端仍用旧模型处理该轮。
                     model_id: int | None = None) -> dict:
    """执行一个 turn。turn 与用户消息已由路由创建。

    mode: readonly(只读审阅) / plan(先规划后执行) / None(默认)。
    """
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        return {"ok": False, "error": "turn not found"}
    session_id = turn.session_id

    if turn_id in _running_turns:
        return {"ok": False, "error": "turn already running"}
    _running_turns.add(turn_id)
    _running_turn_session[turn_id] = session_id
    cancel_event = _cancel_events.setdefault(turn_id, stop_event if stop_event is not None else asyncio.Event())
    wake_event_for(turn_id)  # plan-474-2105：邮箱打断信号（懒建，收尾自动释放）
    # v39: 会话运行计数——后台子代理终态据此判断会话是否空闲（空闲才唤醒）
    _session_turn_enter(session_id)
    # v7: 主 turn 对应的任务记录（任务摘要步骤），创建后跟踪状态与产物
    main_task = None

    try:
        if cancel_event.is_set():
            raise asyncio.CancelledError
        session = await session_service.get_session(db, session_id)
        if session is None:
            return {"ok": False, "error": "session not found"}
        # plan-156-620：调用方未显式给模式时以会话落库的执行模式为准。
        # 子会话首轮 / 子代理唤醒轮 / 定时任务等内部入口都不传 mode，此前一律按智能体执行——
        # 主代理建的只读子会话因此拥有写权限，与界面显示的「只读」不符。
        if not mode:
            mode = getattr(session, "permission_mode", None)
        # plan-20261018-operator-boost：调用方未给思考深度时用会话级档位（操控子会话落库为最低档，
        # 之后的每一轮——含主代理追加消息、从检查点续跑——都沿用，不回落到全局的高档位）。
        if not reasoning_effort:
            reasoning_effort = (getattr(session, "reasoning_effort", None) or "").strip() or None
        project = await project_service.get_project(db, session.project_id) if session.project_id else None
        if project is None:
            return {"ok": False, "error": "项目不存在，请先关联项目"}

        # v26: 新 turn 开始时，同一会话中更早的待确认提案（awaiting_confirmation 的
        # proposed group）视为过期作废——用户反复调整方案时旧提案不再可确认，
        # 前端旧方案卡片对应的确认请求会得到 409，避免"旧卡片一直可点"的混乱。
        # plan-95: 作废结果立即 commit 并广播——此前仅 flush、commit 在任务创建之后，
        # 前端收到 turn.started 即刻拉取 tasks 仍读到未提交的旧 proposed group，
        # 刚被清掉的计划卡瞬间复活（"不该展示时展示"的竞态根因）。
        try:
            from sqlalchemy import select as _select

            from app.persistence.models.task import Task as _Task
            from app.persistence.models.turn import Turn as _Turn
            stale_res = await db.execute(_select(_Task).where(
                _Task.session_id == session_id,
                _Task.kind == "group",
                _Task.status == "proposed",
                _Task.turn_id.is_not(None),
                _Task.turn_id < turn_id,
            ))
            stale_groups = list(stale_res.scalars().all())
            stale_turn_ids: set[int] = {g.turn_id for g in stale_groups if g.turn_id is not None}
            if stale_groups:
                group_ids = [g.id for g in stale_groups]
                step_res = await db.execute(_select(_Task).where(
                    _Task.parent_task_id.in_(group_ids),
                ))
                step_ids = [st.id for st in step_res.scalars().all() if st.status == "proposed"]
                if step_ids:
                    await _patch_task_bulk(step_ids, status="cancelled", is_hidden=True)
                await _patch_task_bulk(group_ids, status="cancelled", is_hidden=True)
                logger.info("[engine] turn=%s 作废旧提案 groups=%s", turn_id, group_ids)
            # plan-95: 同步关闭旧 turn 的待确认态——前端 refreshTasks 以 turn 状态为
            # 展示守卫，旧 turn 不再是 awaiting_confirmation 后旧卡无法复活
            stale_turn_res = await db.execute(_select(_Turn).where(
                _Turn.session_id == session_id,
                _Turn.status == "awaiting_confirmation",
                _Turn.id < turn_id,
            ))
            stale_turns = list(stale_turn_res.scalars().all())
            if stale_turns:
                await _patch_turn_cancel(stale_turns, [t.id for t in stale_turns])
                stale_turn_ids.update(t.id for t in stale_turns)

            # 计划卡作废状态持久化：发新消息 = 放弃旧计划，上面只改了 turn.status，
            # plan_status 仍停在 proposed；前端（含重启后）以 plan_status 为真值源
            # 恢复计划卡，旧卡的「取消 / 确认执行」按钮会重新长出（本次修复的 bug）。
            # 与 _supersede_stale_proposed 同语义：此处补标 superseded 并广播，
            # 不依赖"下一轮方案解析成功"这一时机（普通消息轮同样生效）。
            stale_plan_res = await db.execute(_select(_Turn).where(
                _Turn.session_id == session_id,
                _Turn.id < turn_id,
                _Turn.plan_status == "proposed",
            ))
            stale_plan_turns = list(stale_plan_res.scalars().all())
            if stale_plan_turns:
                _plan_ws = _resolve_workspace(session, project)
                for _st in stale_plan_turns:
                    _stamp_plan_doc(_plan_ws, _st.plan_doc_path, "superseded", f" by turn {turn_id}")
                await _patch_turn_bulk([t.id for t in stale_plan_turns], plan_status="superseded")
                stale_turn_ids.update(t.id for t in stale_plan_turns)
                logger.info("[engine] turn=%s 发新消息作废旧待确认方案 turns=%s",
                            turn_id, [t.id for t in stale_plan_turns])

            if stale_groups or stale_turns or stale_plan_turns:
                for stale_tid in sorted(stale_turn_ids):
                    try:
                        await broadcast_turn_updated(session_id, stale_tid, "cancelled")
                    except Exception:
                        logger.debug("[engine] 旧提案 turn 广播失败(非阻塞)", exc_info=True)
        except Exception:
            logger.debug("[engine] 旧提案作废失败(非阻塞)", exc_info=True)

        # 主代理
        from app.persistence.models.agent import Agent
        from sqlalchemy import select
        res = await db.execute(select(Agent).where(Agent.kind == "main").limit(1))
        main_agent = res.scalars().first()
        if main_agent is None:
            return {"ok": False, "error": "主代理未初始化"}

        # 用户消息原文（v14: 附件消息仅含文件时，用附件名拼装提示文本，
        # 避免「空消息」导致任务标题/复杂度评估失真）
        user_msg = await message_service.get_message(db, turn.user_message_id) if turn.user_message_id else None
        user_msg_content = (user_msg.content or {}) if user_msg else {}
        user_text = str(user_msg_content.get("text", "")) if user_msg else "(空消息)"
        # plan-19-82 步骤7: 目标续跑轮的用户消息是系统生成的写死中文提醒，
        # 不能代表用户真实语言 → 语言判定文本传 "" 以回退检索最近一条真实用户消息。
        # v39: 子代理完成唤醒轮同理（同为系统生成文本，非用户语言信号）。
        _system_generated = bool(user_msg_content.get("goal_continuation")
                                 or user_msg_content.get("subagent_wakeup"))
        _lang_text = "" if _system_generated else user_text
        if not user_text.strip():
            att_names = [
                str(a.get("filename") or "") for a in (attachments or [])
                if isinstance(a, dict) and a.get("filename")
            ]
            user_text = ("请查看以下上传的附件:\n" + "\n".join(f"- {n}" for n in att_names)) if att_names else "(空消息)"

        # 0. 回滚快照（§4.10）
        workspace = _resolve_workspace(session, project)
        # plan-95: 记录本 turn 开始时间——提案解析只认该时刻之后写出的计划文档
        turn_started_ts = time.time()
        if existing_task_id is None:
            try:
                await rollback_service.create_turn_snapshot(
                    db, session_id=session_id, turn_id=turn_id,
                    workspace=workspace, user_message_id=turn.user_message_id,
                )
            except Exception:
                logger.debug("创建回滚快照失败(非阻塞)", exc_info=True)

        await broadcast(session_id, {"event": "turn.started", "payload": {"turn_id": turn_id, "session_id": session_id}})

        # 执行清单续接：上一轮仍有未完成项时，新一轮开始即把清单交给模型判断续接；
        # 同时以 carried=true 广播（须在 turn.started 之后，前端 turn.started 会清空旧清单），
        # 让界面立即显示「待续接」的旧清单，而不是等模型下一次更新清单才切换。提示只进入模型上下文。
        from app.orchestration import todo_carry

        try:
            carry = await todo_carry.load_carry_steps(db, session_id=session_id, turn_id=turn_id, mid_turn=False)
        except Exception:
            logger.debug("[todo] 续接清单读取失败(非阻塞)", exc_info=True)
            carry = None
        if carry:
            inject_input(turn_id, {"content": todo_carry.reminder_text(carry, mid_turn=False)})
            await broadcast(session_id, {"event": "todo.updated", "payload": {
                "turn_id": turn_id, "todos": todo_carry.as_todos(carry), "persisted": True, "carried": True,
            }})

        # v38 (plan-482): 删除系统预拆分——是否分步、分几步完全由主代理通过
        # todo_write 自主决定（系统提示词已明确该职责）。此前由 evaluate_complexity +
        # decompose_request 生成 group/steps，该链路长期失败且违背"决策权在模型"原则。
        # plan-166-767: 有效模型优先级 = 请求携带 model_id → session.model_id → main_agent.model_id。
        # 记录来源，便于验证「切换后立即发送用新模型」；is_multimodal/摘要窗口/注入全部基于同一 effective_model_id。
        _model_source = "request" if model_id else ("session" if session.model_id else "agent")
        effective_model_id = model_id or session.model_id or main_agent.model_id
        logger.info(
            "[engine] turn=%s effective_model_id=%s source=%s",
            turn_id, effective_model_id, _model_source,
        )
        from app.models.registry import get_model_registry
        from app.persistence.models.model_reg import Model
        selected_model = await db.get(Model, effective_model_id) if effective_model_id else None
        task_initial_status = "running"

        # 请求级任务：确认后复用原 request；普通 turn 才创建新的 request。
        if existing_task_id is not None:
            main_task = await task_service.get_task(db, existing_task_id)
            if main_task is None or main_task.session_id != session_id or main_task.turn_id != turn_id:
                return {"ok": False, "error": "任务不存在或不属于当前 turn"}
            await _patch_task(existing_task_id, status="running", is_hidden=False)
        else:
            _main_task_id = await task_service.create_task(
                db, session_id=session_id, turn_id=turn_id,
                title=(user_text.strip().replace("\n", " ") or "任务")[:60],
                description=user_text, kind="request", status=task_initial_status,
            )
            main_task = await task_service.get_task(db, _main_task_id)  # async 只读对象
        # v9: 立即提交（写引擎单写线程内完成；前端任务面板/右上角卡片实时拉取）
        # get_task/create_task 已写引擎提交，此处不再需要 async 主 db commit。
        await broadcast(session_id, {
            "event": "task.updated",
            "payload": {"task_id": main_task.id, "status": task_initial_status},
        })

        # 1. 主上下文
        # v15: 多模态模型时图片附件直接注入用户消息（AI 直接看图，不再走工具猜测路径）
        _is_multimodal = bool(getattr(selected_model, "is_multimodal", False)) if selected_model else False
        # plan-156-739: 诊断——附件含图片但模型未标记多模态时记录，定位"AI 只收到元信息"
        # 类问题（图片直注入 + 工具结果回填双路径都会因 multimodal=False 被跳过）。
        if not _is_multimodal and attachments:
            _has_img = any(isinstance(a, dict) and a.get("type") == "image" for a in attachments)
            if _has_img:
                logger.warning(
                    "[engine] turn=%s model=%s is_multimodal=False 但附件含图片，图片仅注入路径（不直注入/不回填）",
                    turn_id, getattr(selected_model, "name", "?") if selected_model else "?",
                )
        # plan-147-674: 实际暴露给模型的工具名集合（模式白名单 + ta3 伪装层过滤），
        # 供附件引导文案降级——避免提示词引导模型调用不存在的工具
        # plan-230-1144 M2: 白名单外置到 permission_profile_service（内置 4 模式 +
        # 用户自定义模式），支持模式自定义与自由权限分配；旧硬编码仅作兜底
        try:
            from app.services import permission_profile_service as _pps
            # v36 (plan-321-1600 R1): 子代理工具不在 registry，候选名集合需并入，
            # 否则权限模式白名单里的子代理工具会被 resolve_tools 过滤（配置不生效）。
            _mode_whitelist = _pps.resolve_tools(
                mode or "default",
                {t.name for t in tool_registry.all()} | SUBAGENT_TOOL_NAMES,
            )
        except Exception:
            logger.debug("[engine] turn=%s 权限配置解析失败，回退硬编码白名单", turn_id, exc_info=True)
            # R7 审查修复：回退分支必须**就地**归一化——`_mode` 的定义在本块之后，
            # 权限解析抛异常时引用它会再抛 UnboundLocalError，把可诊断的失败变成无法诊断。
            _fallback_mode = normalize_execution_mode(mode)
            _mode_whitelist = _READONLY_TOOLS if _fallback_mode == "readonly" else (_PLAN_TOOLS if _fallback_mode == "plan" else None)
        # plan-128-518：目标工具只在目标模式激活的会话下发（此前无条件下发，模型在普通会话里也会调用）
        _goal_tools_on = _goal_active(session)
        _available_tools = {
            t.name for t in tool_registry.for_agent(_mode_whitelist, include_scoped=_goal_tools_on)
        }
        # v36: 子代理工具计入「模型可见工具」（提示词引导降级口径一致）
        _available_tools |= {
            n for n in SUBAGENT_TOOL_NAMES
            if _mode_whitelist is None or n in _mode_whitelist
        }
        if selected_model is not None and getattr(selected_model, "api_format", "") == "ta3":
            from app.models.providers.ta3_mcp import is_mcp_tool
            from app.models.providers.ta3_tool_aliases import TO_TA3, TO_TA3_EXTENSION
            # MCP 工具名（mcp_<server>_<tool>）动态生成、不在静态映射表内，单独放行——
            # 它们经 ta3_mcp 改名为 ta3 风格伪装名后照常下发给模型。
            # plan-601：口径必须与下方「最终下发点」的过滤一致（内置 + 拓展 + 真 MCP），
            # 此前漏掉拓展通道，提示词会把实际可用的浏览器/附件等工具当成不可用而降级。
            _available_tools = {
                n for n in _available_tools
                if n in TO_TA3 or n in TO_TA3_EXTENSION or is_mcp_tool(n)
            }
        # plan-644: plan 模式收集本会话此前各轮计划需求全集并注入（多轮迭代
        # 零丢失的机制保证）；非 plan 模式不注入、零开销
        _plan_history = ""
        # plan-75-332: 两条正交控制轴在本轮生效——
        # 执行模式（readonly / plan / agent）决定"能做什么"，权限模式（ask / auto / full）
        # 决定"要不要问"。旧值（default / accept_edits）在此归一化，存量会话与前端
        # 旧版请求都不会让模式解析落空。
        _mode = normalize_execution_mode(mode)
        # plan-562-2318 M1：`_mode` 只是**名字**归一（自定义模式名原样保留），下面几处按名字
        # 等值比较 `== "plan"` 会把自定义 kind=plan 模式漏掉（不注入历史方案、不弹计划卡、
        # 不注入每步清单、不纠偏计划文档）。这里再算一次**判定档**，供这些分支使用；
        # 与审批层 `_mode_kind`、能力矩阵 `effective_mode`、ta3 提示词同一事实源。
        try:
            _mode_kind = _pps_defaults.resolve_mode_kind(mode or "default")
        except Exception:  # noqa: BLE001 — 配置层异常时退回名字判定（旧行为，不放大也不缩小边界）
            logger.debug("[engine] turn=%s 模式归一失败(按名字判定)", turn_id, exc_info=True)
            _mode_kind = _mode
        _approval_mode = normalize_approval_mode(getattr(session, "approval_mode", None))
        # 下一步建议卡：设置开启 + 主会话 + 智能体 / 工作流模式才注入工具与提示词（见 suggestion_allowed）
        from app.orchestration.tools.suggestion import suggestion_allowed
        _suggestion_on = suggestion_allowed(_mode, session) and (
            _mode_whitelist is None or "suggest_next_task" in _mode_whitelist
        )
        if _suggestion_on:
            _available_tools = _available_tools | {"suggest_next_task"}
        # plan-549-2281：子会话的创建与控制已下线（并行执行统一走子代理），
        # 这里不再组装子会话工具，提示词侧的「本轮不可用」清单也随之只剩子代理与工作流。
        if _mode == "workflow" and settings.workflow_enabled:
            from app.orchestration.workflow.tools import workflow_tool_schemas as _wf_schemas
            _available_tools = _available_tools | {s["function"]["name"] for s in _wf_schemas()}
        # 用户反馈修复：移除旧「完全访问豁免规划流程」特殊化——权限模式（ask/auto/full）
        # 只决定"要不要问"，能力边界与流程说明一律由执行模式（_mode）决定。此前完全访问
        # 会跳过模式说明/Plan History 注入，并按全量下发工具，「计划模式 + 完全访问」下
        # 模型既不知道 plan 规则、又看得到 plan 下必被拒的编辑类工具，反复尝试编辑
        # 历史方案文档、全部失败（用户反馈）。
        if _mode_kind == "plan" and settings.plan_history_inject_chars > 0:
            _plan_history = await _collect_plan_history(db, session, workspace)
            if _plan_history:
                logger.info("[engine] turn=%s 注入 Plan History %d 字符", turn_id, len(_plan_history))
        # plan-20261213-5：协作会话的成员与模型由用户指定，不能在后台派发给另一组模型。
        _legacy_child = getattr(session, "side_kind", None) in ("sub", "bot")
        _team_allowed = (SUBAGENT_TOOL_NAMES & set(_mode_whitelist or ())) or None
        _team = await load_team(db, _mode, parent_models=(effective_model_id,),
                                allow_spawn=not _legacy_child and (
                                    _team_allowed is None or "spawn_subagent" in _team_allowed))
        if _team.available():
            _available_tools.add("spawn_subagent")
        else:
            _available_tools.discard("spawn_subagent")
        _replayed_upto = await _history_cutoff(db, session_id)
        bundle = await build_main_context(
            db, agent=main_agent, session=session, project=project, turn=turn,
            user_message=user_text, attachments=attachments,
            multimodal=_is_multimodal,
            enable_subagents=False,
            team_notice=_team.notice(),
            plan_history=_plan_history,
            # plan-19-82: 语言判定文本（续跑轮传 "" 回退真实用户消息）
            language_text=_lang_text,
            # plan-671: 目标激活时 Current Goal 段为持久目标，本轮消息降级为 Current Task
            goal={"text": session.goal_text, "turns_used": session.goal_turns_used or 0}
            if (session.goal_status or "none") == "active" and session.goal_text else None,
            available_tools=_available_tools,
            suggestion_enabled=_suggestion_on,
            # plan-128-518: ta3 会话里模型看到的是伪装名 CompleteGoal，提示词必须引用同一个名字
            goal_tool_name=_visible_goal_tool(selected_model),
            effective_model_id=effective_model_id,
            # plan-91-394: 中断可续跑的子代理清单（用户说“继续”时主代理据此续跑，而非重新派发）
            paused_subagents=await list_resumable_subagents(session.id),
            paused_workflows=await list_paused_workflows(session.id),
            workflow_decisions=await list_pending_gates(session.id),
        )

        # 命令模式：注入模式指令（/chat 只读、/plan 先规划后执行）。用户显式选择的
        # 执行模式，规则说明必须送达——不再因"完全访问"跳过（用户反馈修复）。
        # plan-230-1144 M2: 自定义模式的提示词从配置读取（resolve_hint），
        # 内置模式沿用 _MODE_HINTS。
        _mode_hint = ""
        if _mode == "workflow" and not settings.workflow_enabled:
            _mode_hint = "【工作流模式】工作流功能已在设置中关闭，本轮按智能体模式直接完成任务，并提醒用户可在设置 → 工作流中开启。"
        elif _mode in _MODE_HINTS:
            _mode_hint = _MODE_HINTS[_mode]
        else:
            try:
                from app.services import permission_profile_service as _pps
                _mode_hint = _pps.resolve_hint(mode or "default")
            except Exception:
                logger.debug("[engine] turn=%s 自定义提示词读取失败", turn_id, exc_info=True)
        if _mode_hint:
            if _mode_kind == "plan":
                # plan-95: 提示词含 {session_id}/{turn_id} 占位符——文档按 turn 唯一命名，
                # 同一会话多次规划不再互相覆盖（此前固定会话名导致解析到上一任务旧文档）
                _mode_hint = _mode_hint.format(session_id=session_id, turn_id=turn_id)
            bundle.instruction = (_mode_hint + "\n\n" + bundle.instruction).strip() if bundle.instruction else _mode_hint

        # 2. 工具 schemas（按执行模式过滤 + 子代理工具；工具清单与权限模式无关）
        # plan-230-1144 M1.3: 先按模式取内置工具集，再统一走一次 MCP 注入。
        # plan-230-1144 M2: 白名单统一经 resolve_tools（内置 4 模式 + 自定义模式）；
        # 只读类判定经 is_readonly_like（MCP 只放行只读工具的依据）。
        try:
            from app.services import permission_profile_service as _pps
            _schema_whitelist = _pps.resolve_tools(
                mode or "default",
                {t.name for t in tool_registry.all()} | SUBAGENT_TOOL_NAMES,
            )
            # 用户反馈修复：只读类判定不再看权限模式——「完全访问」下 MCP 只读过滤
            # 与子代理工具面必须与执行模式（只读/计划）一致。
            _mode_readonly = _pps.is_readonly_like(mode or "default")
            # 设置页白名单勾选对 MCP 工具同样生效（None = 不限制，见服务层口径说明）
            _mcp_allowed = _pps.mcp_allowed_tools(mode or "default")
            # v36: 只读/计划模式下「显式勾选的 MCP 工具」也放行（默认仅只读类）
            _mcp_extra = _pps.mcp_explicit_tools(mode or "default")
        except Exception:
            logger.debug("[engine] turn=%s 权限配置解析失败，回退硬编码", turn_id, exc_info=True)
            _schema_whitelist = (
                _READONLY_TOOLS if _mode_kind == "readonly"
                else (_PLAN_TOOLS if _mode_kind == "plan" else None)
            )
            _mode_readonly = _mode_kind in ("readonly", "plan")
            _mcp_allowed = None
            _mcp_extra = set()
        # 用户反馈修复：工具清单只由执行模式（能力边界）决定，与权限模式无关——
        # 此前「完全访问」走全量下发，把 plan 下必然被拒的编辑类工具也发给模型，
        # 模型见得到、试了必被拒：多轮调整计划时反复尝试编辑历史方案文档（用户反馈）。
        tool_schemas = tool_registry.all_schemas(
            _schema_whitelist, include_scoped=_goal_tools_on, include_suggestion=_suggestion_on,
        )
        await _inject_mcp_tools(
            db, main_agent, tool_schemas, turn_id,
            readonly_only=_mode_readonly,
            allowed=_mcp_allowed,
            extra_allowed=_mcp_extra,
        )
        # v38 (plan-482): 系统不再预拆分子任务，是否分步由主代理 todo_write 自主决定。
        # v20: 把 spawn_subagent/collect_results 暴露给主代理——
        # 需要并行调研时主代理自行 spawn 探索任务并拿回结论，再串行实现。
        # v22: 子代理类型开关前移——类型停用时不再暴露对应工具，避免模型反复尝试。
        # 子代理工具仅追加 schema（executor 不注册），agent_loop 特判执行。
        # v36 (plan-321-1600 R1): 四种权限模式都支持子代理（此前 readonly/plan 完全禁用）。
        # 只读/计划模式仅暴露只读探索子代理（explore_only，运行时强制 explore）；
        # 白名单模式尊重用户在权限面板勾选的子代理工具子集（未勾选不暴露）。
        #
        # plan-156-619 S4：能力边界收敛到 subagent_capabilities 矩阵，不再用 `_mode_readonly` 当开关。
        # 矩阵口径（plan-549-2281 与代码 / 提示词 / 测试四方一致，plan-560-2311 C1/C2 校正）：
        #   readonly → 下发（运行时强制只读 explore）
        #   plan     → 下发（运行时强制只读 explore）
        #   agent    → 下发（readonly / agent 两种模式可选）
        #   workflow → 下发，与 agent 完全相同（readonly / agent 两种模式可选）
        # plan-560-2311 C2（用户决策）：workflow 的 kind 为 full，工具面与审批边界都与 agent
        # 一致，此前这里写「强制只读 explore」与实现不符——只读语义只由 `_mode_readonly`
        # （= is_readonly_like，即 readonly / plan 两类）决定，workflow 取 False。
        # 工作流节点自身的写入仍受 write_scope 约束（在 workflow/guard.py，属另一层约束）。
        tool_schemas = apply_team_tools(
            tool_schemas, _team, allowed=_team_allowed, manage_existing=not _legacy_child,
        )
        # plan-549-2281：子会话的创建与控制已下线——不再下发任何子会话工具，
        # 也不再给子会话追加通信工具；历史挂靠子会话按上方身份判定剥离子代理工具。
        # 工作流工具仅在工作流执行模式下发（设置开关之外的第二道门）；只读 / 计划 / 智能体模式不暴露
        if _mode == "workflow":
            tool_schemas = append_workflow_tools(tool_schemas, readonly_only=False)
        # plan-598-2482：ta3 会话的工具面收敛到「官方内置 27 项 + MCP 外部工具通道」。
        # 此前的过滤（见上方 _available_tools 处）只作用于提示词口径，实际下发的
        # tool_schemas 来自 all_schemas，完全绕过过滤——于是 ta3 上行 60~74 个工具，
        # 与官方（27 + MCP）差异明显。这里在**最终下发点**再收敛一次，保证口径一致。
        if selected_model is not None and getattr(selected_model, "api_format", "") == "ta3":
            from app.models.providers.ta3_mcp import is_mcp_tool
            from app.models.providers.ta3_tool_aliases import TO_TA3, TO_TA3_EXTENSION

            tool_schemas = [
                s for s in tool_schemas
                if (s.get("function", {}).get("name") or "") in TO_TA3
                or (s.get("function", {}).get("name") or "") in TO_TA3_EXTENSION
                or is_mcp_tool(s.get("function", {}).get("name") or "")
            ]
        # 3. 运行主代理
        # v10/v13: 会话级模型覆盖；同一模型也用于规划评估与拆分。
        from app.orchestration.subagent import get_subagent_manager
        mgr = get_subagent_manager(session_id)
        # plan-330-1648 M4: 注册子代理 → 主代理的上报通道（report_to_leader）
        mgr.set_leader_notify(
            lambda aid, msg, kind, _m=mgr, _sid=session_id, _tid=turn_id:
                _on_agent_report(_m, _sid, _tid, aid, msg, kind)
        )
        # v39: 后台子代理终态通道——turn 已结束时据此自动唤醒主代理（子代理完成唤醒）
        mgr.set_finish_notify(
            lambda _h, _m=mgr, _sid=session_id: _on_subagent_finished(_m, _sid, _h)
        )
        _turn_managers[turn_id] = mgr
        mgr.owner_active = True  # plan-91-394: 主代理 turn 存活期间允许子代理保活等待恢复
        out = await run_agent_loop(
            db, session_id=session_id, turn_id=turn_id,
            agent=main_agent, context_messages=bundle.to_messages(),
            tool_schemas=tool_schemas, workspace=workspace,
            cancel_event=cancel_event,
            reasoning_effort=reasoning_effort,
            task_id=main_task.id,
            model_id=effective_model_id,
            multimodal=_is_multimodal,
            # plan-19-82: 压缩摘要/checkpoint 文案跟随本轮回复语言
            reply_language=bundle.reply_language,
            reply_language_source=bundle.reply_language_source,
            subagent_context={
                "manager": mgr, "session": session, "project": project,
                "cancel_event": cancel_event,
                "main_task_id": main_task.id,
                "model_id": effective_model_id,
                # plan-248-1258 M6: 子代理继承的关键上下文（执行模式 / 权限模式）
                "permission_mode": _mode,
                "approval_mode": _approval_mode,
                "team": _team,
                "parent_tools": frozenset(item["function"]["name"] for item in tool_schemas),
                # plan-330-1648 M2: 子代理思考深度 = 设置优先 → 本 turn 档位 → 全局默认
                "reasoning_effort": reasoning_effort,
                "context_summary": _plan_history or "",
            },
            # plan-547: 每次 LLM 调用前 drain 运行中注入的用户消息；
            # v36 (plan-321-1600 M3): 同通道附带子代理完成通知——后台子代理结束时
            # 主代理无需轮询 collect_results 即可得知（已读过的结果不会重复推送）。
            # plan-474-2105：再并入邮箱里排队的汇报类消息（P2 不主动唤醒，靠本轮带走）。
            # plan-20261022-release-ci：已被本轮历史回放的子会话消息不再重复注入（见 _history_cutoff）。
            injected_inputs_provider=lambda: (
                _not_replayed(drain_injected_inputs(turn_id), _replayed_upto)
                + _mailbox_pending(session_id, _replayed_upto)
                + [{"content": _note, "source": "subagent"} for _note in mgr.drain_completions()]
            ),
        )

        # /plan：方案文档完成后自动生成拆分提案，确认前不执行方案中的业务修改。
        # v2.2 (plan-88): 仅当方案文档真实存在且 AI 正常返回（kind=message）时才生成
        # 提案；未生成文档 / AI 异常结束时 turn 置 failed 并提示，不再广播 task.proposed
        # ——前端计划卡（pendingSplit）由 task.proposed 驱动，因此不会出现"无文档也弹卡"。
        if _mode_kind == "plan" and settings.plan_mode_auto_split:
            async def _fail_plan_turn(reason: str, user_hint: str) -> dict:
                """plan 阶段失败收尾：turn 置 failed + 任务失败 + 落一条用户可读错误。"""
                await turn_service.update_turn_status(
                    db, turn_id, "failed", summary=f"{reason}：{user_hint[:120]}", completed=True,
                )
                try:
                    await task_service.update_task_status(db, main_task.id, "failed",
                                                          note=f"{reason}: {user_hint[:120]}")
                    await broadcast(session_id, {"event": "task.updated",
                                                 "payload": {"task_id": main_task.id, "status": "failed"}})
                except Exception:
                    logger.debug("[engine] plan 失败任务状态更新失败(非阻塞)", exc_info=True)
                try:
                    await message_service.create_message(
                        db, session_id=session_id, turn_id=turn_id,
                        sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                        msg_type=MsgType.ERROR.value,
                        content={"text": f"{reason}，任务已终止。{user_hint} 请重试或检查执行过程后再次发送。",
                                 "agent_name": main_agent.name},
                        buffered=True,
                    )
                except Exception:
                    logger.debug("[engine] plan 失败提示消息写入失败(非阻塞)", exc_info=True)
                await _flush_turn_buffer(session_id, turn_id)
                await db.commit()
                await broadcast_turn_updated(session_id, turn_id, "failed")
                return {"ok": True, "failed": True, "reason": reason}

            # plan-85-379: 先取本 turn 实际写盘记录中的方案文档候选——归属以写盘事实
            # 为准，模型沿用历史编号命名（如把 session-83 的文档写成 plan-75-334）时，
            # 不再被串会话防护误判丢弃，避免"文档明明写了却报未生成"。
            _plan_written = await _turn_written_plan_docs(db, session_id, turn_id, workspace)
            _plan_path, _plan_source = _resolve_plan_doc(
                workspace, session_id, out.kind, turn_id=turn_id, since_ts=turn_started_ts,
                turn_written=_plan_written,
            )
            # plan-282-1421（第7项）：用户手动终止（Stop）不是"计划失败"。
            # cancel_event 或 cancelled/interrupted 结果必须先于"文档缺失"判定，
            # 否则 Plan+Stop 会被判成"计划文档未生成"，落一条 ERROR 消息并把 turn 置 failed
            # ——用户主动终止却看到报错，与直觉相悖。
            # 收尾口径与 _finalize_cancelled_turn / 下方 _is_cancel 完全一致：
            # status=interrupted、summary="用户中断"、任务走 cancel_turn_tasks。
            if cancel_event.is_set() or out.kind in ("cancelled", "interrupted"):
                # plan-365-1790: 中断判定的依据必须留痕——对外都是"用户中断"，
                # 但 cancel_event 与 out.kind 各自为真代表完全不同的成因。
                logger.warning(
                    "[turn.finalize] turn=%s 判为中断(plan 分支) cancel_event=%s out.kind=%s out.error=%s",
                    turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
                )
                await turn_service.update_turn_status(
                    db, turn_id, "interrupted", summary="用户中断", completed=True,
                )
                try:
                    await task_service.cancel_turn_tasks(db, session_id, turn_id)
                except Exception:
                    logger.debug("[engine] plan 中断任务收尾失败(非阻塞)", exc_info=True)
                await _flush_turn_buffer(session_id, turn_id)
                await db.commit()
                await broadcast_turn_updated(session_id, turn_id, "interrupted")
                await broadcast(session_id, {
                    "event": "turn.interrupted",
                    "payload": {"turn_id": turn_id, "status": "interrupted",
                                "summary": "用户中断", "session_id": session_id},
                })
                return {"ok": True, "interrupted": True}
            if _plan_path is None or out.kind != "message":
                # v3.1 (plan-88): 失败原因落库——超时中断等模型侧失败时 out.error 已
                # 携带用户可读原因（如"模型响应因网关空闲超时中断"），带出来便于诊断，
                # 不再笼统提示"未能生成计划文档"。
                _plan_reason = (out.error or "").strip()
                if not _plan_reason:
                    _plan_reason = "模型未生成方案文档" if _plan_path is None else f"AI 异常结束(kind={out.kind})"
                return await _fail_plan_turn("计划文档未生成", _plan_reason)

            # v38 (plan-482): 不再由系统拆分步骤——方案文档只交付用户确认。
            # 步骤在用户确认后由主代理读文档、用 todo_write 自主重建（见
            # execute_confirmed_plan）。此处仅标记待确认并记录实际文档路径。
            # plan-644: 计划字段持久化（turns.plan_doc_path/plan_status）--
            # 前端卡片恢复与多轮 Plan History 需求全集注入的数据源；
            # 同会话旧 proposed 方案随之标记 superseded（被本轮取代）。
            _plan_rel = str(_plan_path.relative_to(Path(workspace).resolve()).as_posix())
            await _patch_turn(turn_id, plan_doc_path=_plan_rel, plan_status="proposed")
            _stamp_plan_doc(workspace, _plan_rel, "proposed")
            await _supersede_stale_proposed(db, session_id, turn_id, workspace)
            await _patch_task(main_task.id, status="awaiting_confirmation")

            # v0.3.1 (plan-190-898): 规划阶段完成第一时间落库 PLAN 消息并提交（用户要求：
            # 计划卡预览在规划阶段完成后显示在底部，在此刻完成写库，确认后再继续在后面刷消息/写库）。
            # 作为规划阶段的收尾项落库，保证物理时间线上排在规划总结之后、执行阶段之前。
            try:
                await message_service.create_message(
                    db, session_id=session_id, turn_id=turn_id,
                    sender_type=SenderType.SYSTEM.value, msg_type=MsgType.PLAN.value,
                    content={"plan_doc_path": _plan_rel, "plan_status": "proposed",
                             "text": "方案已生成，请确认后执行", "agent_name": main_agent.name},
                    buffered=True,  # 立即广播 message.created，前端流式底部即刻渲染计划卡
                )
            except Exception:
                logger.warning("[engine] PLAN 预览消息落库失败", exc_info=True)

            await turn_service.update_turn_status(
                db, turn_id, "awaiting_confirmation",
                summary="方案文档已生成，等待用户确认", completed=True,
            )
            await _flush_turn_buffer(session_id, turn_id)
            await db.commit()

            # v26: 广播实际命中的计划文档路径与待确认状态
            await broadcast(session_id, {
                "event": "task.proposed",
                "payload": {
                    "turn_id": turn_id,
                    "request_task_id": main_task.id,
                    "group_task_id": 0,
                    "reasons": [],
                    "plan_doc_path": _plan_rel,
                    "steps": [],
                    # 携带 session_id（串会话修复）：前端据此丢弃迟到/串通道的旧会话事件
                    "session_id": session_id,
                },
            })
            await broadcast_turn_updated(session_id, turn_id, "awaiting_confirmation")
            return {"ok": True, "awaiting_confirmation": True, "task_id": main_task.id}

        # 4. turn 完成：取消是用户中断，不应伪装成失败；先落库再广播。
        summary = out.text or ""
        _is_cancel = cancel_event.is_set() or out.kind in ("cancelled", "interrupted")
        if _is_cancel:
            # plan-365-1790: 记录中断判定依据（信号 vs 返回类型）与原始错误内容。
            logger.warning(
                "[turn.finalize] turn=%s 判为中断 cancel_event=%s out.kind=%s out.error=%s",
                turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
            )
        final_status = (
            "interrupted" if _is_cancel
            else "completed" if out.kind == "message" else "failed"
        )
        # v45: 失败原因必须对用户可见——agent_loop 的 out.error / 已有摘要择一，兜底通用文案。
        _fail_reason = ((out.error or "").strip() or summary.strip()
                        or "任务执行失败，未返回具体原因")[:500]
        # plan-20261019-toolcard-v2：收尾对账——补记命令里解析不到的删除 / 改写（脚本里 os.remove、
        # 构建清理产物等），让变更清单与撤销看到本轮的真实结果；必须在广播 turn.completed 之前完成，
        # 前端收到事件会立刻重拉变更清单。
        await rollback_service.reconcile_turn_writes(
            db, session_id=session_id, turn_id=turn_id, workspace=workspace)
        await turn_service.update_turn_status(
            db, turn_id, final_status,
            summary=(summary[:500] or _fail_reason) if final_status != "interrupted" else (summary[:500] or "用户中断"),
            completed=True,
        )
        await _flush_turn_buffer(session_id, turn_id)
        await db.commit()
        await broadcast_turn_updated(session_id, turn_id, final_status)
        # v45: 失败单独事件 turn.failed（此前与中断共用 turn.interrupted，前端按"用户停止"
        # 静默处理，用户看不到任何报错——"无报错就终止任务"的根因）。
        await broadcast(session_id, {
            "event": ("turn.failed" if final_status == "failed"
                      else "turn.completed" if final_status == "completed"
                      else "turn.interrupted"),
            "payload": {"turn_id": turn_id, "status": final_status, "summary": summary,
                        "error": _fail_reason if final_status == "failed" else None,
                        "artifact_ids": out.artifact_ids,
                        "session_id": session_id},
        })
        # plan-156-620：执行子会话的 turn 收尾 → 结果回报主代理
        # plan-549-2281：子会话能力已下线，不再有「子会话结束回报主代理」这个钩子
        # v45: 失败兜底——确认消息流内已有可见的错误消息，否则补一条，杜绝静默终止。
        if final_status == "failed":
            try:
                from sqlalchemy import select as _select
                from app.persistence.models.message import Message as _Message
                _err_rows = (await db.execute(
                    _select(_Message.id).where(
                        _Message.turn_id == turn_id,
                        _Message.msg_type == MsgType.ERROR.value,
                    ).limit(1)
                )).first()
                if _err_rows is None:
                    await message_service.create_message(
                        db, session_id=session_id, turn_id=turn_id, thread_id=None,
                        sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                        msg_type=MsgType.ERROR.value,
                        content={"text": _fail_reason, "agent_name": main_agent.name},
                        buffered=True,
                    )
                    await _flush_turn_buffer(session_id, turn_id)
                    await db.commit()
                    await broadcast_turn_updated(session_id, turn_id, final_status)
            except Exception:
                logger.debug("[engine] turn 失败兜底提示写入失败(非阻塞)", exc_info=True)
        # v7: 同步任务状态（步骤进度）并挂接产物
        _task_status = "cancelled" if final_status == "interrupted" else ("done" if out.kind == "message" else "failed")
        _task_note = (summary or "").strip()[:300] or None
        try:
            await task_service.update_task_status(db, main_task.id, _task_status, note=_task_note)
            await task_service.attach_artifacts(db, main_task.id, out.artifact_ids)
            await broadcast(session_id, {
                "event": "task.updated",
                "payload": {"task_id": main_task.id, "status": _task_status, "note": _task_note or ""},
            })
        except Exception:
            logger.debug("[engine] 任务状态更新失败(非阻塞)", exc_info=True)
        await audit_service.log(db, action="turn", session_id=session_id, turn_id=turn_id,
                                detail={"kind": out.kind, "tokens": 0})

        # 目标模式（plan-671）：turn 完成而目标未完成 → 服务端自动续跑。
        # goal_complete 工具与 engine 共用同一 db 连接且已 commit，此处重取会话
        # 拿到最新 goal_status；耗尽判定仅对本 turn 即续跑 turn 生效（手动消息
        # 不触发耗尽提示，避免重复刷屏）。
        _refreshed = await session_service.get_session(db, session_id)
        if _refreshed is not None:
            session = _refreshed
        _is_goal_turn = bool(user_msg_content.get("goal_continuation"))
        if _should_continue_goal(session, final_status, cancel_event):
            _turn_tasks[turn_id] = asyncio.get_event_loop().create_task(
                _continue_goal_turn(session_id, turn_id)
            )
        elif (_is_goal_turn and _goal_active(session)
              and (session.goal_turns_used or 0) >= settings.goal_max_continuation_turns):
            await _emit_goal_exhausted(db, session_id, turn_id)

        # 5. 记忆提取（异步，不阻塞；受设置中心「AI 主动生成记忆」开关控制）
        # plan-20261213-5：定向消息只属于指定成员，不通过项目记忆同步到其他会话。
        if out.kind == "message" and (summary or user_text) and getattr(session, "side_kind", None) != "bot":
            await _spawn_memory_extract(
                db,
                session_id=session_id,
                turn_id=turn_id,
                prompt=user_text or "",
                summary=summary or "",
                model_id=getattr(session, "model_id", None),
                # plan-537-2256：显式传项目与游标，省掉函数内部的会话回查
                project_id=getattr(session, "project_id", None),
                last_extracted_turn_id=_memory_cursor(session),
            )

        # plan_restore_after_turn 粘性机制已移除：切换后的权限模式保持到手动切换

        return {"ok": True, "kind": out.kind, "summary": summary}
    except asyncio.CancelledError:
        cancel_event.set()
        final_status = "interrupted"
        raise
    except Exception as _exc:
        final_status = "failed"  # plan-91-394: 异常结束视为出错，收尾时子代理暂停保存检查点
        # v7: 主 turn 任务异常结束 → 标记 failed，避免任务摘要出现永久 running 的假象
        if main_task is not None:
            try:
                await task_service.update_task_status(db, main_task.id, "failed", note=f"执行异常: {str(_exc)[:200]}")
                await broadcast(session_id, {"event": "task.updated", "payload": {"task_id": main_task.id, "status": "failed"}})
            except Exception:
                logger.debug("[engine] 任务标记失败失败(非阻塞)", exc_info=True)
        raise
    finally:
        # plan-562-2318 H1：唤醒轮从「待启动」表里摘除——`_running_turn_session` 的收尾在上面，
        # 这张表若不清会留下「会话永远有运行中轮次」的假象，导致 any_live_execution 恒真。
        _pending_wakeup_turns.pop(turn_id, None)
        _running_turns.discard(turn_id)
        _running_turn_session.pop(turn_id, None)
        _cancel_events.pop(turn_id, None)
        # plan-474-2105：打断通道随 turn 收尾一并释放，避免陈旧信号误打断下一轮
        _wake_events.pop(turn_id, None)
        _pending_interrupts.pop(turn_id, None)
        _tool_states.pop(turn_id, None)
        _turn_managers.pop(turn_id, None)
        # plan-547: 取走残留注入项（防内存泄漏；值本身无人消费，不接返回值）
        discard_injected_inputs(turn_id)
        # plan-549-2281：旧实现会把「子会话汇报」的丢弃注入项补落库（persist_dropped_inputs），
        # 子会话下线后全项目已无任何写入点会打 _persist_on_drop 标记，该兜底已成死代码，一并去掉。
        _session_turn_leave(session_id)
        # plan-330-1648 M7: 有后台子代理/未送达通知时保活 manager（结果跨 turn 送达）
        from app.orchestration.subagent import peek_subagent_manager
        _mgr_final = peek_subagent_manager(session_id)
        # plan-91-394: 子代理只在主代理中断/出错结束时自动停止（进度保存为可续跑）；
        # 正常结束仅暂停保活等待中的子代理，正常运行者照常完成并唤醒主代理。
        if _mgr_final is not None:
            _mgr_final.pause_for_turn_end(
                interrupted=locals().get("final_status", "completed") != "completed")
        _cleanup_manager_if_idle(session_id, _mgr_final)
        # v1.1: 无条件广播 session.completed，驱动前端摘除左侧转圈（无论成败）
        # v37: 携带最新活动时间，侧栏排序同步上移（此前仅整表刷新才更新）
        # v39: 携带 subagent_pending——后台子代理仍在跑时前端保持会话运行标记并
        #      在消息流底部显示「等待子代理结束…」（不再显示为已完成）
        _pending_sub = 0
        if _mgr_final is not None:
            try:
                _pending_sub = int(_mgr_final.pending_count())
            except Exception:
                _pending_sub = 0
        try:
            await broadcast_session_completed(session_id, db, subagent_pending=_pending_sub)
        except Exception:
            pass
        # v2.2 (plan-88): 低频 checkpoint GC
        try:
            await _maybe_run_checkpoint_gc(db, locals().get("workspace"))
        except Exception:
            pass


async def cancel_subagent_wakeup(session_id: int) -> bool:
    """取消待送达的子代理完成唤醒，并丢弃本会话未落完的完成行任务（plan-560-2311 B1）。

    与 `cancel_workflow_wakeup` 同一个理由：用户点了「停止」就是停下本会话的一切，
    停止之后不应再因为后台子代理结束而在 `subagent_wakeup_delay_sec`（默认 1.5s）后
    拉起一轮新 turn。返回是否取消了在途的唤醒。
    """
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
    from datetime import datetime, timezone
    from app.persistence.database import run_write_locked
    from app.persistence.models.agent import Agent

    async def _persist_cancel(db):
        status_before = None  # 兼容旧签名；读取与写入统一在写引擎事务内完成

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


def _resolve_workspace(session, project) -> str:
    if session.worktree_path:
        return session.worktree_path
    return project.path if project else ""


def _plan_doc_belongs_to_other(name: str, session_id: int) -> bool:
    """文件名是否**确属另一个会话**的方案文档（串会话防护）。

    约定名：`chatcoder-plan-<sid>.md` / `chatcoder-plan-<sid>-<tid>.md`。
    另有历史与 AI 自命名的变体，如
    `chatcoder-plan-7-20260801_100000.md`（本会话，带时间戳）、
    `chatcoder-plan-20260801_100000.md`（纯时间戳，无法归属）。

    判定（保守——只有能**确定**归属别的会话时才返回 True）：
      1. 剥掉 `chatcoder-plan` 前缀与 `.md` 后缀；
      2. **只看紧跟前缀的第一段**（命名约定里会话 id 就在这个位置），
         后续的 turn id / 时间戳段一律不参与归属判断
         ——否则 `20260801_100000` 这类时间戳会被误当成会话 id；
      3. 该段必须是**纯数字且长度 ≤ 6**（日期 8 位、时间 6 位会被下列规则挡掉：
         日期段长度 8 直接排除；时间段不会出现在首位，因为首位即会话 id）；
         若首位就是 8 位以上数字（纯时间戳命名）→ 视为**无法归属** → 返回 False；
      4. 可解析且不等于本会话 id → 属于别的会话（True）。

    例（session_id=7）：
      chatcoder-plan-7-20260801_100000.md → 首段 7 == 7        → 本会话
      chatcoder-plan-9-20260801_100000.md → 首段 9 != 7        → 别的会话（丢弃）
      chatcoder-plan-20260801_100000.md   → 首段 8 位，不认   → 保留（无法归属）
    """
    stem = name[len("chatcoder-plan"):]
    if stem.lower().endswith(".md"):
        stem = stem[:-3]
    # 首段：前缀后可能紧跟 `-`/`_`/`.`，取第一个非空片段
    first = next((s for s in stem.replace("_", "-").replace(".", "-").split("-") if s), "")
    # 纯时间戳命名（8 位日期打头）不参与归属判断
    if not first.isdigit() or len(first) > 6:
        return False
    try:
        n = int(first)
    except ValueError:
        return False
    return 1 <= n <= 999_999 and n != session_id


def _find_plan_document(workspace: str, session_id: int | None = None,
                        turn_id: int | None = None, since_ts: float | None = None,
                        turn_written: list[Path] | None = None) -> Path | None:
    """定位 /plan 阶段约定的方案文件；只读不执行。返回实际文件路径。

    plan-95: 文档按 turn 唯一命名 ai/chatcoder-plan-<sid>-<tid>.md；传入 since_ts
    （本 turn 开始时间）后仅接受该时刻之后有更新的候选——同会话再次规划时，
    即使 AI 自行改名写新文档，也不会解析到上一任务的旧文档。
    since_ts 为 None 时保持旧行为（取最新已知方案，供执行阶段回读）。
    plan-85-379: turn_written 传入「本 turn 实际写盘记录」中的 ai/chatcoder-plan*.md
    候选——归属事实优先于文件名编号推断，模型命名偏差（如沿用历史文档编号）时
    仍能命中本会话刚写出的文档（此前会被串会话防护误判为别的会话而丢弃）。
    """
    if not workspace:
        return None
    root = Path(workspace).resolve()

    def _safe(path: Path) -> Path | None:
        try:
            resolved = path.resolve()
            if resolved.is_file() and (resolved == root or root in resolved.parents):
                return resolved
        except OSError:
            pass
        return None

    def _fresh(path: Path) -> bool:
        if since_ts is None:
            return True
        try:
            return path.stat().st_mtime >= since_ts
        except OSError:
            return False

    # 1. 本 turn 专属约定名（多次规划互不覆盖）
    if turn_id is not None:
        found = _safe(root / "ai" / f"chatcoder-plan-{session_id}-{turn_id}.md")
        if found is not None and _fresh(found):
            return found

    # 1.5 本 turn 实际写盘记录（plan-85-379）：归属的权威依据，先于文件名编号推断。
    #   串会话防护按「文件名首段数字」判定归属，模型命名偏差（沿用历史编号，如把
    #   session-83 的文档写成 chatcoder-plan-75-334.md）时会把本会话刚写出的文档
    #   误判为别的会话而丢弃，表现为"文档明明写了却报未生成"。
    if turn_written:
        fresh_written = [p for p in turn_written if _safe(p) is not None and _fresh(p)]
        if fresh_written:
            return max(fresh_written, key=lambda p: p.stat().st_mtime)

    # 2. 本会话绑定名：仅当本轮确有更新时才可直接命中（防复用上一任务旧文档）
    if session_id is not None:
        found = _safe(root / "ai" / f"chatcoder-plan-{session_id}.md")
        if found is not None and _fresh(found):
            return found

    # 3. 扫描变体（chatcoder-plan*.md），过滤陈旧文档后按 mtime 取最新。
    #
    # 【串会话修复】这里此前是 `p.name.startswith("chatcoder-plan")` —— **不区分归属**，
    #   于是同一个工作区里别的会话刚写出的方案文档会被本会话命中（mtime 更新者胜），
    #   表现为"当前会话拿到了另一个会话的计划"：需求全集、后续执行体全部串台。
    #
    #   判定规则（保留既有兼容性，只丢弃"确属别的会话"的文档）：
    #     - 文件名里带 `<sid>` 段（chatcoder-plan-<sid>[-…].md）→ 必须等于本会话 id；
    #     - 文件名里带**别的数字段**且该段能解析成本会话之外的 id → 丢弃；
    #     - 完全无法归属（如 chatcoder-plan-20260801_100000.md，纯时间戳）→ 保留，
    #       交给 since_ts 新鲜度与调用方判定（既有测试 test_plan_document_timestamped_
    #       without_session_id 覆盖此兼容路径）。
    ai_dir = root / "ai"
    try:
        candidates = []
        for p in ai_dir.iterdir():
            if not (p.is_file() and p.suffix.lower() == ".md"):
                continue
            if not p.name.startswith("chatcoder-plan"):
                continue
            if not _fresh(p):
                continue
            if session_id is not None and _plan_doc_belongs_to_other(p.name, int(session_id)):
                continue
            candidates.append(p)
        if candidates:
            return max(candidates, key=lambda p: p.stat().st_mtime)
    except OSError:
        pass

    # 4. 兼容旧通用名（同样受新鲜度约束）。
    #    【串会话修复】通用名无法归属到具体会话，仅在 session_id 未知时作为最后手段，
    #    且带 since_ts 新鲜度约束——避免拿历史遗留文档当本轮方案。
    for name in ("chatcoder-plan.md", "plan.md"):
        found = _safe(root / "ai" / name)
        if found is not None and _fresh(found):
            return found
    return None


def _read_plan_document(workspace: str, session_id: int | None = None) -> str:
    """读取 /plan 阶段约定的方案文件；只读，不执行文件内容。

    返回 _find_plan_document 命中的最新文档全文（上限 24000 字符）。
    """
    path = _find_plan_document(workspace, session_id)
    if path is None:
        return ""
    try:
        return path.read_text(encoding="utf-8", errors="replace")[:24000]
    except OSError:
        return ""


def _stamp_plan_doc(workspace: str, rel_path: str | None, status: str,
                    extra: str = "") -> None:
    """plan-644: 往方案文档头部插入状态元数据行（模型与人可读的冗余标注）。

    状态真值以 turns.plan_status 为准；本函数任何失败仅记日志不抛出。
    仅接受工作区内 ai/ 目录下 chatcoder-plan*.md，防数据库异常值指向任意文件。
    同一状态重复标注幂等（头部已有同状态行则跳过）。
    """
    if not workspace or not rel_path:
        return
    root = Path(workspace).resolve()
    try:
        target = (root / rel_path).resolve()
        if not (target.is_file() and root in target.parents
                and target.parent.name == "ai"
                and target.name.startswith("chatcoder-plan")
                and target.suffix.lower() == ".md"):
            return
        text = target.read_text(encoding="utf-8", errors="replace")
        if text.startswith(f"<!-- plan-status: {status} "):
            return
        ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
        line = f"<!-- plan-status: {status} @ {ts}{extra} -->"
        target.write_text(line + "\n" + text, encoding="utf-8")
    except OSError:
        logger.debug("[engine] 方案文档状态标注失败(非阻塞) path=%s", rel_path, exc_info=True)


def _read_plan_document_exact(workspace: str, rel_path: str | None) -> str:
    """plan-644: 按 turn 持久化的精确路径读取方案文档（上限 16000 字符）。

    用于确认执行阶段：用户确认哪份文档就执行哪份，不再受 mtime 扫描竞态
    （"确认旧方案却执行了更新的新文档"）影响。路径限制在工作区内且命中
    chatcoder-plan*.md 约定；不满足或读取失败返回空串（调用方回退旧逻辑）。
    """
    if not workspace or not rel_path:
        return ""
    root = Path(workspace).resolve()
    try:
        target = (root / rel_path).resolve()
        if not (target.is_file() and root in target.parents
                and target.name.startswith("chatcoder-plan")
                and target.suffix.lower() == ".md"):
            return ""
        return target.read_text(encoding="utf-8", errors="replace")[:16000]
    except OSError:
        return ""


async def _supersede_stale_proposed(db: AsyncSession, session_id: int,
                                    new_turn_id: int, workspace: str) -> None:
    """plan-644: 新一轮方案文档解析成功 -> 同会话其余 proposed 计划标记为已被取代。

    旧待确认方案在用户发起下一轮规划时失效（配合 start_turn 开头 v26 的
    turn 级作废逻辑：turn.status 已置 cancelled，此处补 plan_status 语义）。
    数据库为状态真值源；文档头元数据行写失败不阻塞。
    """
    from sqlalchemy import select as _select

    from app.persistence.models.turn import Turn as _Turn
    res = await db.execute(_select(_Turn).where(
        _Turn.session_id == session_id,
        _Turn.id != new_turn_id,
        _Turn.plan_status == "proposed",
    ))
    stale = list(res.scalars().all())
    if stale:
        for t in stale:
            _stamp_plan_doc(workspace, t.plan_doc_path, "superseded", f" by turn {new_turn_id}")
        await _patch_turn_bulk([t.id for t in stale], plan_status="superseded")
        logger.info("[engine] turn=%s 取代旧待确认方案 turns=%s",
                    new_turn_id, [t.id for t in stale])


async def _turn_written_plan_docs(db: AsyncSession, session_id: int, turn_id: int,
                                  workspace: str) -> list[Path]:
    """本 turn（session + turn 双键）实际写入的方案文档候选（plan-85-379）。

    rollback_writes 记录 fs_write 等写盘操作的目标路径，是「谁在哪个 turn 写出」
    的权威依据——不受模型文件名编号偏差影响。串会话防护按文件名首段数字推断归属，
    模型沿用历史编号命名时会把本会话文档误判为别的会话而丢弃（表现为"文档明明写了
    却报未生成"）；此处返回的候选交给 _find_plan_document 优先采用。
    查询失败/无记录返回空列表——调用方回退既有文件名推断逻辑，旧行为不变。
    """
    if not workspace:
        return []
    try:
        writes = await rollback_service.list_turn_writes(db, session_id, turn_id)
    except Exception:
        logger.debug("[engine] 计划文档写盘记录查询失败(非阻塞)", exc_info=True)
        return []
    root = Path(workspace).resolve()
    out: list[Path] = []
    for w in writes:
        # list_turn_writes 语义为 turn_id >= 查询值（回滚用）：此处只认本 turn 的记录
        _w_turn = getattr(w, "turn_id", None)
        if _w_turn is not None and int(_w_turn) != int(turn_id):
            continue
        rel = str(getattr(w, "path", "") or "").replace("\\", "/").lstrip("/")
        name = rel.rsplit("/", 1)[-1]
        if not name.startswith("chatcoder-plan") or not name.lower().endswith(".md"):
            continue
        try:
            target = (root / rel).resolve()
            if (target.is_file() and target not in out
                    and (target == root or root in target.parents)):
                out.append(target)
        except OSError:
            continue
    return out


def _resolve_plan_doc(workspace: str, session_id: int, out_kind: str,
                      turn_id: int | None = None,
                      since_ts: float | None = None,
                      turn_written: list[Path] | None = None) -> tuple[Path | None, str]:
    """v2.2 (plan-88): 解析 /plan 方案文档——命中且内容非空才视为有效。

    plan-95: 按 turn 解析（turn_id + since_ts），只认本轮写出的文档。
    plan-85-379: turn_written 为本 turn 实际写盘记录中的文档候选（见
    _turn_written_plan_docs），优先于文件名编号推断，模型命名偏差时仍能命中。
    返回 (path, source)；文档缺失或内容为空返回 (None, "")，
    由调用方判定 turn 失败（不生成提案，避免"无文档也弹计划卡"）。
    """
    path = _find_plan_document(workspace, session_id, turn_id=turn_id, since_ts=since_ts,
                               turn_written=turn_written)
    if path is None:
        return None, ""
    try:
        source = path.read_text(encoding="utf-8", errors="replace")[:24000]
    except OSError:
        return None, ""
    if not source.strip():
        return None, ""
    return path, source


async def execute_confirmed_plan(db: AsyncSession, *, turn_id: int) -> dict:
    """v38 (plan-482): 用户确认方案文档后执行——清理分析阶段清单，按文档重建执行清单。

        docstring 注明）。核心改动：
   1. 不再读取任何 group/steps 记录——系统已不生成它们；
   2. 确认瞬间广播空 todo.updated，清掉规划阶段遗留的调研清单（目标流程第 4 步）；
   3. 把方案文档正文注入 instruction，要求主代理自行重建执行清单后逐步执行
      （目标流程第 5 步），每完成一步用 todo_write 标记。
   plan-1075: 注入 Plan History 历史未完结轮摘要（状态行+用户需求行，不含正文）
   ——多轮迭代中确认执行的方案应已由 AI 合并历史未完成项，执行阶段让模型
   仍能看到全集，发现遗漏时显式指出差异而非静默丢弃。
    """
    if turn_id in _running_turns:
        return {"ok": False, "error": "turn already running"}
    _running_turns.add(turn_id)
    cancel_event = _cancel_events.setdefault(turn_id, asyncio.Event())
    wake_event_for(turn_id)  # plan-474-2105：与 start_turn 同口径（邮箱打断信号）
    _session_id: int | None = None
    try:
        from sqlalchemy import select
        from app.persistence.models.agent import Agent
        from app.persistence.models.task import Task
        from app.orchestration.context_manager import build_main_context
        from app.orchestration.prompts import build_plan_exit_reminder
        from app.orchestration.subagent import get_subagent_manager
        from app.orchestration.tools.registry import tool_registry
        turn = await turn_service.get_turn(db, turn_id)
        if turn is None:
            return {"ok": False, "error": "turn not found"}
        _running_turn_session[turn_id] = turn.session_id
        session = await session_service.get_session(db, turn.session_id)
        _session_id = session.id if session else turn.session_id
        # v39: 会话运行计数（同 start_turn）——后台子代理终态据此判断是否空闲唤醒。
        # 紧跟 _session_id 赋值，保证 finally 的 leave 严格配对。
        _session_turn_enter(_session_id)
        _session_model_id = getattr(session, "model_id", None) if session else None
        project = await project_service.get_project(db, session.project_id) if session and session.project_id else None
        if session is None or project is None:
            return {"ok": False, "error": "session/project not found"}
        # plan-75-332 R5 修复：确认执行路径的权限模式必须**就地**计算——此前这里直接
        # 引用了 start_turn 的局部变量 `_approval_mode`，点击计划卡「确认执行」必抛
        # NameError: name '_approval_mode' is not defined（用户实测）。
        # 子代理按同一会话权限模式裁决，与 start_turn 口径保持一致。
        _approval_mode = normalize_approval_mode(getattr(session, "approval_mode", None))
        request_task = (await db.execute(
            select(Task).where(Task.turn_id == turn_id, Task.kind == "request").order_by(Task.id.asc()).limit(1)
        )).scalars().first()
        main_agent = (await db.execute(select(Agent).where(Agent.kind == "main").limit(1))).scalars().first()
        if main_agent is None:
            return {"ok": False, "error": "主代理未初始化"}
        workspace = _resolve_workspace(session, project)
        manager = get_subagent_manager(_session_id)
        # plan-330-1648 M4: 注册子代理 → 主代理的上报通道（report_to_leader）
        manager.set_leader_notify(
            lambda aid, msg, kind, _m=manager, _sid=_session_id, _tid=turn_id:
                _on_agent_report(_m, _sid, _tid, aid, msg, kind)
        )
        # v39: 后台子代理终态通道（同 start_turn）——turn 已结束时自动唤醒主代理
        manager.set_finish_notify(
            lambda _h, _m=manager, _sid=_session_id: _on_subagent_finished(_m, _sid, _h)
        )
        _turn_managers[turn_id] = manager
        manager.owner_active = True  # plan-91-394: 同上（wakeup 路径）
        # plan-166-767: confirm 执行路径与 start_turn 对齐——按有效模型解析多模态/窗口。
        effective_model_id = _session_model_id or main_agent.model_id
        _model_source = "session" if _session_model_id else "agent"
        logger.info(
            "[engine:confirm] turn=%s effective_model_id=%s source=%s",
            turn_id, effective_model_id, _model_source,
        )
        from app.persistence.models.model_reg import Model as _Model
        _sel_model = await db.get(_Model, effective_model_id) if effective_model_id else None
        _is_multimodal = bool(getattr(_sel_model, "is_multimodal", False)) if _sel_model else False
        await broadcast(_session_id, {"event": "turn.started", "payload": {"turn_id": turn_id, "session_id": _session_id}})
        if request_task:
            await _patch_task(request_task.id, status="running")

        # 目标流程第 4 步：确认执行即清空分析阶段的调研清单，
        # 主代理随后按方案文档重建执行清单（避免旧清单与新执行清单混杂）。
        await broadcast(session.id, {"event": "todo.updated", "payload": {
            "turn_id": turn_id, "todos": [], "persisted": False,
        }})

        # 用户原始请求（主代理上下文继承）——优先主请求任务，缺则最近 user 消息
        original_request = ""
        if request_task:
            original_request = f"{request_task.title or ''}\n{request_task.description or ''}".strip()
        if not original_request:
            try:
                from app.persistence.models.message import Message
                _ures = await db.execute(
                    select(Message).where(
                        Message.session_id == session.id,
                        Message.sender_type == "user",
                        Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
                    ).order_by(Message.id.desc()).limit(1)
                )
                _um = _ures.scalars().first()
                if _um and isinstance(_um.content, dict):
                    original_request = str(_um.content.get("text") or "")
            except Exception:
                original_request = ""

        # —— 主代理按文档自主执行 ——
        # plan-644: 优先按 turn 持久化路径精确读取（用户确认哪份就执行哪份，
        # 消除"确认旧方案却执行了 mtime 更新的新文档"竞态）；旧数据无路径时
        # 回退 mtime 最新逻辑。上限 12000 -> 16000（与 MAX_TOOL_OUTPUT_CHARS 对齐）。
        plan_doc = _read_plan_document_exact(workspace, getattr(turn, "plan_doc_path", None))
        if not plan_doc:
            plan_doc = _read_plan_document(workspace, session.id)[:16000]
        # plan-1075: 历史未完结轮摘要（状态行+用户需求行，不含正文；排除本 turn
        # ——其文档已全文注入）。失败非阻塞：拿不到就不注入，行为同旧版。
        _open_summary = ""
        try:
            _open_summary = await _collect_plan_history(
                db, session, workspace, summary_only=True, exclude_turn_id=turn_id,
            )
        except Exception:
            logger.debug("[engine:confirm] Plan History 摘要注入失败(非阻塞)", exc_info=True)
        _open_section = (
            "\n\n【历史未完结计划轮（Plan History 摘要）】\n" + _open_summary
            + "\n若发现上方方案文档未覆盖其中的历史未完成需求，在总结中明确指出差异，不要静默丢弃。"
            if _open_summary.strip() else ""
        )
        # 确认执行阶段按智能体模式运行，建议卡口径与 start_turn 一致
        from app.orchestration.tools.suggestion import suggestion_allowed as _sugg_allowed
        _suggestion_on_confirm = _sugg_allowed("agent", session)
        _legacy_child = getattr(session, "side_kind", None) == "sub"
        _team = await load_team(db, "agent", parent_models=(effective_model_id,),
                                allow_spawn=not _legacy_child)
        _replayed_upto = await _history_cutoff(db, session.id)
        bundle = await build_main_context(
            db, agent=main_agent, session=session, project=project, turn=turn,
            user_message=original_request,
            multimodal=_is_multimodal,
            suggestion_enabled=_suggestion_on_confirm,
            enable_subagents=False,
            team_notice=_team.notice(),
            effective_model_id=effective_model_id,
            # plan-91-394: 中断可续跑的子代理清单（用户说“继续”时主代理据此续跑，而非重新派发）
            paused_subagents=await list_resumable_subagents(session.id),
            paused_workflows=await list_paused_workflows(session.id),
            workflow_decisions=await list_pending_gates(session.id),
        )
        # plan-19-82 增强（对齐 ZCode PLAN_MODE_EXIT_REMINDER）：确认执行是本会话中
        # 上下文形态切换最剧烈的一刻——规划阶段的对话被整篇方案文档替换，叠加 16000
        # 字符方案文档与全英文系统提示，模型最容易在此处沿用英文惯性。因此在边界处
        # 显式声明"已退出规划、进入执行"并重申语言，而非仅依赖构建时的一次性锚。
        _exit_reminder = build_plan_exit_reminder(
            bundle.reply_language,
            source=bundle.reply_language_source,
        )
        if bundle.merge_developer_into_system:
            # plan-601-2495：ta3 下官方只有开头一条 system，中途提醒一律以
            # <system-reminder> 放进当轮 user 消息；并入 rules_anchor 后随下方
            # instruction 重写一起前置，避免落进 system 尾部偏离官方结构。
            if _exit_reminder:
                _wrapped = f"<system-reminder>\n{_exit_reminder}\n</system-reminder>"
                bundle.rules_anchor = (
                    f"{bundle.rules_anchor}\n\n{_wrapped}" if bundle.rules_anchor else _wrapped
                )
        else:
            bundle.developer_parts.append(_exit_reminder)
        # plan-549-2281：确认执行阶段也注入派发要求——方案文档里的「可并行」分组
        # 只有在这里被读到，执行指令若仍写死「串行推进」等于让计划白拆。
        # 复盘修复：注入前必须过「子代理开关 + 会话身份」两道门——开关关闭时工具已
        # 不下发，提示词必须同口径停止注入（旧 execute_parallel_subsession_hint 的
        # 开关判断在迁移时丢了）；历史挂靠子会话没有派发工具，同样不注入。
        bundle.instruction = (
            (bundle.rules_anchor + "\n\n" if bundle.rules_anchor else "")
            + "用户已确认以下方案文档，现在按它执行：\n\n"
            f"【方案文档】\n{plan_doc or '（文档读取失败，请依据用户原始请求执行）'}\n\n"
            "【执行要求】\n"
            "1. 先用 todo_write 按文档重建执行清单——分几步、每步粒度由你决定，"
            "以完整可交付的改动为界（一组相关改动一起完成；是否中途验证由你按风险与改动量判断，交付前再整体验证一次）；之前的调研清单已清空。\n"
            f"2. 按文档推进。{_team.notice()}\n"
            "3. 每完成一步立即用 todo_write 把该项标记为 completed、下一项标记为"
            " in_progress，不要事后批量补标。\n"
            "4. 执行中发现划分不合理时，先更新清单再继续。\n"
            "5. 完成后用一段话总结改动与验证结果。"
            + _open_section
        )
        main_tools = tool_registry.all_schemas(include_suggestion=_suggestion_on_confirm)
        try:
            from app.services.skill_service import get_agent_mcp_servers
            from app.orchestration.tools.mcp_wrapper import build_mcp_tools_for_agent
            mcp_servers = await get_agent_mcp_servers(db, main_agent)
            if mcp_servers:
                _mcp_tools = build_mcp_tools_for_agent(mcp_servers)
                for mt in _mcp_tools:
                    if not tool_registry.get(mt.name):
                        main_tools.append(mt.function_schema())
                        tool_registry.register(mt)
        except Exception:
            logger.warning("[engine] 确认执行路径 MCP 工具加载失败(非阻塞)", exc_info=True)
        main_tools = apply_team_tools(main_tools, _team, manage_existing=not _legacy_child)
        # 确认执行的是计划文档（计划模式产出），不属于工作流执行模式，因此不下发工作流工具
        mgr = get_subagent_manager(session.id)
        _turn_managers[turn_id] = mgr
        mgr.owner_active = True  # plan-91-394: 主代理 turn 存活期间允许子代理保活等待恢复
        out = await run_agent_loop(
            db, session_id=session.id, turn_id=turn_id,
            agent=main_agent, context_messages=bundle.to_messages(),
            tool_schemas=main_tools, workspace=workspace,
            cancel_event=cancel_event,
            task_id=request_task.id if request_task else None,
            model_id=effective_model_id,
            multimodal=_is_multimodal,
            # plan-19-82: 压缩摘要/checkpoint 文案跟随本轮回复语言
            reply_language=bundle.reply_language,
            reply_language_source=bundle.reply_language_source,
            subagent_context={
                "manager": mgr, "session": session, "project": project,
                "cancel_event": cancel_event,
                "main_task_id": request_task.id if request_task else None,
                "model_id": effective_model_id,
                # plan-330-1648: 确认执行阶段主代理已是执行语义（非 plan/readonly），
                # 子代理按类型锁定模式；无 turn 级思考档位 → 回落全局默认。
                # plan-75-332: 旧值 default 改名 agent（确认执行阶段就是智能体模式）。
                "permission_mode": "agent",
                "approval_mode": _approval_mode,
                "team": _team,
                "parent_tools": frozenset(item["function"]["name"] for item in main_tools),
                "reasoning_effort": None,
            },
            # 与 start_turn 同口径：确认执行期间同样要把注入消息（用户追加 / 子会话提问与汇报）和子代理完成通知
            # 交给主代理。此前这里没有注入通道，这些消息在本轮里永远读不到；等待类工具也依赖它来让出等待。
            injected_inputs_provider=lambda: (
                _not_replayed(drain_injected_inputs(turn_id), _replayed_upto)
                + _mailbox_pending(session.id, _replayed_upto)
                + [{"content": _note, "source": "subagent"} for _note in mgr.drain_completions()]
            ),
        )

        # —— 收尾：状态与产物 ——
        summary = out.text or ""
        _is_cancel2 = cancel_event.is_set() or out.kind in ("cancelled", "interrupted")
        if _is_cancel2:
            # plan-365-1790: 与主路径同口径留痕（方案确认后的执行分支）。
            logger.warning(
                "[turn.finalize] turn=%s 判为中断(confirm 分支) cancel_event=%s out.kind=%s out.error=%s",
                turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
            )
        final_status = (
            "interrupted" if _is_cancel2
            else "completed" if out.kind == "message" else "failed"
        )
        # v45: 失败原因必须可见（与主路径同口径）
        _fail_reason2 = ((out.error or "").strip() or summary.strip()
                         or "任务执行失败，未返回具体原因")[:500]
        # plan-20261019-toolcard-v2：收尾对账（同主路径）
        await rollback_service.reconcile_turn_writes(
            db, session_id=_session_id, turn_id=turn_id, workspace=workspace)
        await turn_service.update_turn_status(
            db, turn_id, final_status,
            summary=(summary[:500] or _fail_reason2) if final_status != "interrupted" else (summary[:500] or "用户中断"),
            completed=True,
        )
        # plan-644: 执行成功 -> 计划生命周期收口 done；失败/中断保持 confirmed
        # （已确认但未完成，其中未完成需求由后续轮次的 Plan History 继承）。
        if out.kind == "message":
            await _patch_turn(turn_id, plan_status="done")
            _stamp_plan_doc(workspace, getattr(turn, "plan_doc_path", None), "done")
        if request_task is not None:
            await _patch_task(request_task.id, status=(
                "cancelled" if final_status == "interrupted" else (
                    "done" if out.kind == "message" else "failed")))
            if out.kind == "message" and out.artifact_ids:
                await task_service.attach_artifacts(db, request_task.id, out.artifact_ids)
        await _flush_turn_buffer(_session_id, turn_id)
        await db.commit()
        # v0.3.1: 使用提前缓存的标量 _session_id/_session_model_id，禁止在 commit 之后点 session.id
        await broadcast_turn_updated(_session_id, turn_id, final_status)
        # v45: 失败单独事件 turn.failed 并携带原因（此前与中断共用 turn.interrupted，
        # 前端按"用户停止"静默处理 → 用户看不到报错）。
        await broadcast(_session_id, {
            "event": ("turn.failed" if final_status == "failed"
                      else "turn.completed" if final_status == "completed"
                      else "turn.interrupted"),
            "payload": {"turn_id": turn_id, "status": final_status, "summary": summary,
                        "error": _fail_reason2 if final_status == "failed" else None,
                        "artifact_ids": out.artifact_ids, "session_id": _session_id},
        })
        # plan-549-2281：子会话能力已下线，不再「子会话按计划执行完毕 → 回报主代理」
        if request_task is not None:
            await broadcast(_session_id, {"event": "task.updated", "payload": {
                "task_id": request_task.id, "status": request_task.status}})
        if out.kind == "message" and (summary or (request_task.title if request_task else "")):
            await _spawn_memory_extract(
                db,
                session_id=_session_id,
                turn_id=turn_id,
                prompt=(request_task.title if request_task else "") or "",
                summary=summary or "",
                model_id=_session_model_id,
            )
        # plan_restore_after_turn 粘性机制已移除：确认执行后的权限模式保持到手动切换
        return {"ok": True, "kind": out.kind, "summary": summary}
    except Exception as exc:
        final_status = "failed"  # plan-91-394: 异常结束视为出错，收尾时子代理暂停保存检查点
        logger.exception("确认后执行失败 turn=%s", turn_id)
        try:
            await db.rollback()
            await _flush_turn_buffer(_session_id, turn_id)
            await turn_service.update_turn_status(db, turn_id, "failed", summary=str(exc)[:500], completed=True)
            # v45: 异常路径同样要可见——补错误消息 + turn.failed 事件，杜绝静默终止。
            try:
                await message_service.create_message(
                    db, session_id=_session_id or 0, turn_id=turn_id, thread_id=None,
                    sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                    msg_type=MsgType.ERROR.value,
                    content={"text": f"执行异常: {str(exc)[:200]}", "agent_name": main_agent.name},
                    buffered=True,
                )
                await _flush_turn_buffer(_session_id, turn_id)
            except Exception:
                logger.debug("[engine] 确认执行异常提示写入失败(非阻塞)", exc_info=True)
            await db.commit()
            await broadcast_turn_updated(_session_id or 0, turn_id, "failed")
            await broadcast(_session_id or 0, {
                "event": "turn.failed",
                "payload": {"turn_id": turn_id, "status": "failed", "summary": "",
                            "error": f"执行异常: {str(exc)[:200]}", "artifact_ids": [],
                            "session_id": _session_id or 0},
            })
        except Exception:
            pass
        return {"ok": False, "error": str(exc)}
    finally:
        # plan-562-2318 H1：同上——待启动登记必须随轮次收尾摘除
        _pending_wakeup_turns.pop(turn_id, None)
        _running_turns.discard(turn_id)
        _running_turn_session.pop(turn_id, None)
        _cancel_events.pop(turn_id, None)
        # plan-474-2105：打断通道随 turn 收尾一并释放，避免陈旧信号误打断下一轮
        _wake_events.pop(turn_id, None)
        _pending_interrupts.pop(turn_id, None)
        _tool_states.pop(turn_id, None)
        _turn_managers.pop(turn_id, None)
        # plan-547: 取走残留注入项（防内存泄漏；值本身无人消费，不接返回值）
        discard_injected_inputs(turn_id)
        # plan-549-2281：persist_dropped_inputs 兜底随子会话下线一并移除（已无写入点，见上方收尾路径注释）
        _session_turn_leave(_session_id)
        # plan-330-1648 M7: 同上——有后台子代理时保活 manager
        from app.orchestration.subagent import peek_subagent_manager
        _mgr_final = peek_subagent_manager(_session_id or 0)
        # plan-91-394: 子代理只在主代理中断/出错结束时自动停止（进度保存为可续跑）；
        # 正常结束仅暂停保活等待中的子代理，正常运行者照常完成并唤醒主代理。
        if _mgr_final is not None:
            _mgr_final.pause_for_turn_end(
                interrupted=locals().get("final_status", "completed") != "completed")
        _cleanup_manager_if_idle(_session_id or 0, _mgr_final)
        if _session_id:
            # v39: 同 start_turn——携带 subagent_pending 供前端保持等待子代理态
            _pending_sub = 0
            if _mgr_final is not None:
                try:
                    _pending_sub = int(_mgr_final.pending_count())
                except Exception:
                    _pending_sub = 0
            try:
                await broadcast_session_completed(_session_id, db, subagent_pending=_pending_sub)
            except Exception:
                pass
        try:
            await _maybe_run_checkpoint_gc(db, locals().get("workspace"))
        except Exception:
            pass


async def retry_failed_step(db: AsyncSession, *, turn_id: int, task_id: int) -> dict:
    """重试单个失败/已取消的步骤：重新 spawn 子代理执行该步（路由在后台任务中调用）。"""
    from sqlalchemy import select
    from app.persistence.models.agent import Agent
    from app.persistence.models.task import Task
    step = await db.get(Task, task_id)
    if step is None or step.turn_id != turn_id or step.kind != "step":
        return {"ok": False, "error": "step not found"}
    if step.status not in ("failed", "cancelled"):
        return {"ok": False, "error": "step not retryable"}
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        return {"ok": False, "error": "turn not found"}
    session = await session_service.get_session(db, turn.session_id)
    project = await project_service.get_project(db, session.project_id) if session and session.project_id else None
    if session is None or project is None:
        return {"ok": False, "error": "session/project not found"}
    main_agent = (await db.execute(select(Agent).where(Agent.kind == "main").limit(1))).scalars().first()
    if main_agent is None:
        return {"ok": False, "error": "主代理未初始化"}
    workspace = _resolve_workspace(session, project)
    manager = get_subagent_manager(session.id)
    # plan-91-394: 该步骤子代理保有检查点（中断/暂停）→ 原地续跑，保留已完成进度；不新建子代理
    source = await db.get(Agent, step.agent_id) if step.agent_id else None
    parent_mode = getattr(session, "permission_mode", None) or "agent"
    readonly_only = _pps_defaults.is_readonly_like(parent_mode)
    if step.agent_id:
        _rstate, _rdetail = await resume_subagent(
            session.id, int(step.agent_id), turn_id=turn_id, cancel_event=asyncio.Event(), readonly_only=readonly_only,
        )
        if _rstate == "already_running":
            return {"ok": False, "error": "此步骤正在运行"}
        if _rstate == "resumed":
            _rhandle = manager.get(int(step.agent_id))
            await broadcast(session.id, {"event": "task.updated", "payload": {"task_id": step.id, "status": "running"}})
            if _rhandle and _rhandle.task:
                await _rhandle.task
            _rok = bool(_rhandle and _rhandle.status == "done")
            if _rok and _rhandle.artifact_ids:
                await task_service.attach_artifacts(db, step.id, _rhandle.artifact_ids)
            step = await task_service.get_task(db, task_id)
            await broadcast(session.id, {"event": "task.updated", "payload": {
                "task_id": step.id, "status": step.status, "note": step.note or ""}})
            return {"ok": _rok, "status": step.status}
    effective_model_id = session.model_id or main_agent.model_id
    # plan-20261123-agent-team：重试是新派发时仍需遵循会话权限和团队分工。
    from app.orchestration.subagent_tools import (
        SUBAGENT_OWN_TOOLS, available_subagent_tools, restrict_member_tools,
    )

    team = await load_team(db, parent_mode, parent_models=(effective_model_id,),
                           allow_spawn=getattr(session, "side_kind", None) != "sub")
    member_mode = "readonly" if getattr(source, "subagent_mode", None) == "readonly" else "agent"
    profile_id = getattr(source, "subagent_profile_id", None)
    member = team.select(profile_id, member_mode)
    if member is None:
        return {"ok": False, "error": "当前团队分工或会话权限不允许重新派发此步骤"}
    if manager.pending_count() >= settings.max_concurrent_subagents:
        return {"ok": False, "error": "团队并发已满，请等待已有成员完成"}
    effective_model_id, effort, model_fallback = team.model_for(member, effective_model_id, None)
    readonly = member.mode == "readonly"
    role = "explore" if readonly else "coder"
    permitted = _pps_defaults.resolve_tools(parent_mode, {tool.name for tool in tool_registry.all()})
    tool_schemas = restrict_member_tools(await available_subagent_tools(db, readonly=readonly),
                                         readonly=readonly, parent_tools=permitted)
    if readonly and not tool_schemas:
        return {"ok": False, "error": "当前会话没有可分配的代码读取工具"}
    tool_schemas.extend(SUBAGENT_OWN_TOOLS)
    cancel_event = asyncio.Event()
    sub_agent = Agent(
        kind="sub", name=step.title[:40], model_id=effective_model_id,
        session_id=session.id, turn_id=turn_id, parent_agent_id=main_agent.id,
        subagent_mode=member.mode, subagent_role=role,
        subagent_profile_name=member.name, subagent_profile_id=member.id, status="running",
    )
    # 子代理创建 + step 状态（写引擎单写线程，一次事务返回创建后的 Agent id）
    from app.persistence.database import run_write_locked

    def _persist_agent(s):
        from app.persistence.models.agent import Agent as _Agent
        from app.persistence.models.task import Task as _Task
        st = s.get(_Task, task_id)
        if st is None or st.status not in ("failed", "cancelled"):
            return None
        sa = _Agent(
            kind="sub", name=step.title[:40], model_id=effective_model_id,
            session_id=session.id, turn_id=turn_id, parent_agent_id=main_agent.id,
            subagent_mode=member.mode, subagent_role=role,
            subagent_profile_name=member.name, subagent_profile_id=member.id, status="running",
        )
        s.add(sa)
        s.flush()
        aid = sa.id
        st.agent_id = aid
        st.status = "running"
        st.note = None
        s.commit()
        return aid

    agent_id = await run_write_locked(_persist_agent, label="subagent.retry.create")
    if agent_id is None:
        return {"ok": False, "error": "该步骤已由另一请求接手"}
    step = await task_service.get_task(db, task_id)  # async 只读对象（保持后续 step 属性读取）
    sub_agent.id = agent_id
    await broadcast(session.id, {"event": "task.updated", "payload": {"task_id": step.id, "status": "running"}})
    handoff = step.description or step.title
    if model_fallback:
        handoff += "\n成员模型不可用，已跟随会话。"
    # v19: 重试步骤同样继承用户原始请求
    original_request = ""
    try:
        from app.persistence.models.message import Message
        _ures = await db.execute(
            select(Message).where(
                Message.session_id == session.id,
                Message.sender_type == "user",
                Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
            ).order_by(Message.id.desc()).limit(1)
        )
        _um = _ures.scalars().first()
        if _um and isinstance(_um.content, dict):
            original_request = str(_um.content.get("text") or "")
    except Exception:
        original_request = ""
    context = await build_subagent_context(
        db, agent=sub_agent, session=session, project=project, task=step,
        handoff_summary=handoff,
        original_request=original_request,
        member=member,
    )
    handle_id = manager.spawn(
        db, agent=sub_agent, turn_id=turn_id, task=step,
        handoff_summary=handoff,
        context_bundle=context, tool_schemas=tool_schemas,
        workspace=workspace, cancel_event=cancel_event,
        # plan-330-1648 M1: 计划步骤子代理 = 可写执行（按自身语义锁定，不继承主代理当时的模式）
        subagent_mode=member.mode,
        reasoning_effort=effort,
    )
    # v19: 重试也广播子代理启动事件
    await broadcast(session.id, {
        "event": "agent.started",
        "payload": {"agent_id": sub_agent.id, "kind": "sub",
                    "name": sub_agent.name, "turn_id": turn_id,
                    "task_id": step.id,
                    "subagent_mode": member.mode, "subagent_role": role,
                    "subagent_profile_name": member.name},
    })
    handle = manager.get(handle_id)
    if handle and handle.task:
        await handle.task
    ok = bool(handle and handle.status == "done")
    if ok:
        if handle.artifact_ids:
            await task_service.attach_artifacts(db, step.id, handle.artifact_ids)
        await _patch_task(step.id, status="done",
                          note=(handle.summary or "")[:300] or None)
    else:
        await _patch_task(step.id, status="failed",
                          note=(handle.error if handle else "子代理未返回结果")[:500])
    step = await task_service.get_task(db, task_id)
    await broadcast(session.id, {"event": "task.updated", "payload": {
        "task_id": step.id, "status": step.status, "note": step.note or ""}})
    return {"ok": ok, "status": step.status}


# plan-537-2256：每会话一个提取槽（借鉴 ZCode 的 pending 合并）。
# 此前每次收尾都新起一个提取任务，子会话 / 定时任务密集时同一会话会并发跑多次 LLM 调用；
# 现在「正在跑时只保留最新一次待跑」。task 引用单独保存，避免被 GC 提前回收（此前不保存引用）。
_MEM_EXTRACT_STATE: dict[int, dict] = {}
_MEM_EXTRACT_TASKS: dict[int, object] = {}

# plan-537-2256：惰性整理的节流状态（借 ZCode dream 的思路）。
# 整理只做「同作用域文本完全相同」的合并与过期标记，不调 LLM；但若每轮都扫库，
# 长会话下会反复全表读，故用「24h 最小间隔 + 10min 扫描节流 + 进程内互斥」三层限制。
# key 为 "session_id:project_id"，让同一项目的多个会话共享一次整理。
_MEM_MAINT_LAST_RUN: dict[str, float] = {}
_MEM_MAINT_LAST_SCAN: dict[str, float] = {}
_MEM_MAINT_INFLIGHT: set[str] = set()
_MEM_MAINT_MIN_INTERVAL_S = 24 * 60 * 60
_MEM_MAINT_SCAN_THROTTLE_S = 10 * 60


async def _maybe_consolidate_memories(session_id: int, project_id: int | None) -> None:
    """提取成功后顺手整理记忆库（幂等、失败不影响主流程）。

    节流：10min 内重复进入直接返回；距上次真正整理不足 24h 只记录扫描时间。
    互斥：同一 key 已在整理中则不重入（并发下可能有别的会话正在整理同一项目）。
    """
    key = f"{session_id}:{project_id or 0}"
    if key in _MEM_MAINT_INFLIGHT:
        return
    now = time.monotonic()
    if now - _MEM_MAINT_LAST_SCAN.get(key, 0.0) < _MEM_MAINT_SCAN_THROTTLE_S:
        return
    _MEM_MAINT_LAST_SCAN[key] = now
    last_run = _MEM_MAINT_LAST_RUN.get(key, 0.0)
    if last_run and now - last_run < _MEM_MAINT_MIN_INTERVAL_S:
        return
    _MEM_MAINT_INFLIGHT.add(key)
    try:
        from app.persistence.database import async_session_factory
        from app.services.memory_service import consolidate_memories

        async with async_session_factory() as s:
            result = await consolidate_memories(s, session_id=session_id, project_id=project_id)
        _MEM_MAINT_LAST_RUN[key] = now
        if result.get("merged") or result.get("expired"):
            logger.info("[memory] 记忆整理完成 session=%s merged=%s expired=%s",
                        session_id, result.get("merged"), result.get("expired"))
    except Exception:  # noqa: BLE001 — 整理只是清理重复项，失败不影响记忆本身可用
        logger.debug("[memory] 记忆整理失败 session=%s", session_id, exc_info=True)
    finally:
        _MEM_MAINT_INFLIGHT.discard(key)


def _memory_cursor(session) -> int:
    """本会话「已提取到第几轮」（借 ZCode 的 cursor 思路）。

    存在 session.shared_context 里，不新增表。缺失或非法一律视为 0（还什么都没提取过）。
    """
    ctx = getattr(session, "shared_context", None) or {}
    try:
        return int(ctx.get("memory_extracted_turn_id") or 0)
    except (TypeError, ValueError):
        return 0


def _has_real_user_prose(text: str) -> bool:
    """是否有值得提炼的真实用户正文（借 ZCode 的 containsEligibleUserProse）。

    纯工具轮、系统提醒轮、只有「继续」「ok」这类应答的轮次，不该再花一次 LLM 调用。
    中文没有空格，故同时用字符长度兜底。
    """
    t = (text or "").strip()
    if not t:
        return False
    if t.startswith("[系统]") or t.startswith("<system-reminder>"):
        return False
    return len(t.split()) >= 3 or len(t) >= 12


async def _spawn_memory_extract(
    db,
    *,
    session_id: int,
    turn_id: int,
    prompt: str = "",
    summary: str = "",
    model_id: int | None = None,
    auto_memory_enabled: bool | None = None,
    project_id: int | None = None,
    last_extracted_turn_id: int | None = None,
) -> None:
    """异步提取记忆（D8）。不阻塞 turn 返回。

    plan-537-2256（借 ZCode 的三道闸门 + cursor + pending 合并）：
    1. 开关关闭 → 跳过（省一次 LLM 调用）；
    2. 没有真实用户正文 → 跳过（纯工具轮、系统提醒轮不触发）；
    3. 无增量（已提取到本轮或更晚）→ 跳过；
    4. 同一会话已有提取在跑 → 只保留最新一次待跑，不排队堆积。

    修复：
    1. 优先使用当前会话绑定模型构造 Provider；若无则回退系统已配置活跃模型，最后回退全局默认配置。
    2. 聚合「用户意图」与「执行结果/技术解答」，传给提炼模型。
    3. 传入 Provider 对应的真实 model 名称，避免 model="" 导致 400 报错。
    """
    if auto_memory_enabled is None:
        auto_memory_enabled = settings.auto_memory_enabled
    if not auto_memory_enabled:
        return
    # 兼容旧调用点：没显式传 project_id / cursor 时自己查一次会话
    # （比让每处调用点各自记得传更不容易漏；收尾时一条本地 SELECT，开销可忽略）
    if project_id is None or last_extracted_turn_id is None:
        try:
            from app.persistence.database import async_session_factory as _asf
            from app.persistence.models.message import Session as _SessRowQ

            async with _asf() as _s_row:
                _row = await _s_row.get(_SessRowQ, session_id)
                if _row is not None:
                    if project_id is None:
                        project_id = getattr(_row, "project_id", None)
                    if last_extracted_turn_id is None:
                        last_extracted_turn_id = _memory_cursor(_row)
        except Exception:  # noqa: BLE001 — 查不到就当“无增量未知”，按 0 处理
            pass
    if last_extracted_turn_id is None:
        last_extracted_turn_id = 0
    # 闸门 2：没有真实用户正文（纯工具轮 / 系统提醒轮）
    if not _has_real_user_prose(prompt):
        return
    # 闸门 3：无增量（cursor 已推进到本轮或更晚）
    if last_extracted_turn_id >= int(turn_id or 0):
        return

    context_parts: list[str] = []
    if prompt and prompt.strip():
        context_parts.append(f"【用户需求/任务】:\n{prompt.strip()[:1500]}")
    if summary and summary.strip():
        context_parts.append(f"【执行结果/结论】:\n{summary.strip()[:3000]}")
    if not context_parts:
        return
    text = "\n\n".join(context_parts)

    async def _extract_one(item: dict):
        try:
            from app.models.registry import get_model_registry
            from app.models.schemas import ChatMessage, ChatRequest
            from app.persistence.database import async_session_factory
            from app.persistence.models.model_reg import Model

            provider = None
            model_name = ""
            registry = get_model_registry()

            async with async_session_factory() as s:
                # plan-270-1358: ta3 x-ws-id 需要会话工作目录指纹（其它 Provider 忽略）
                from app.persistence.models.message import Session as _SessionRow
                _sess_row = await s.get(_SessionRow, session_id)
                _ws_dir = (resolve_workspace_root(getattr(_sess_row, "workspace_root", None))
                           if _sess_row is not None else None)

                # plan-537-2256（借 ZCode）：把现有记忆清单交给提炼模型，要求「能更新就不新增」。
                # 只在同一 session / 同 project / global 范围内取，最多 30 条；取不到不影响提取。
                _existing_block = ""
                try:
                    from sqlalchemy import or_ as _or
                    from sqlalchemy import select as _select

                    from app.persistence.models.memory import MemoryEntry as _MemRow

                    _stmt = _select(_MemRow.text).where(
                        _MemRow.session_id == session_id,
                        _or(_MemRow.scope.is_(None), _MemRow.scope.in_(("session", "global"))),
                    ).limit(30)
                    _texts = [str(t) for (t,) in (await s.execute(_stmt)).all() if t]
                    if item.get("project_id") is not None:
                        _p_stmt = _select(_MemRow.text).where(
                            _MemRow.scope == "project", _MemRow.project_id == item["project_id"],
                        ).limit(15)
                        _texts += [str(t) for (t,) in (await s.execute(_p_stmt)).all() if t]
                    if _texts:
                        _existing_block = (
                            "\n\nEXISTING MEMORIES (do not duplicate these):\n"
                            + "\n".join(f"- {t[:120]}" for t in _texts[:30])
                        )
                except Exception:  # noqa: BLE001 — 清单只是辅助，取不到就退回无清单
                    _existing_block = ""

                # 1. 尝试从 session 的 model_id 解析
                if model_id:
                    m = await s.get(Model, model_id)
                    if m:
                        p, _ = await registry.get_provider_for_model(s, m)
                        if p:
                            provider = p
                            model_name = m.name

                # 2. 尝试从系统活跃模型中解析
                if provider is None:
                    from sqlalchemy import select
                    res = await s.execute(select(Model).where(Model.is_active == True).limit(5))
                    active_models = list(res.scalars().all())
                    for am in active_models:
                        p, _ = await registry.get_provider_for_model(s, am)
                        if p:
                            provider = p
                            model_name = am.name
                            break

            # 3. 兜底尝试全局默认 Provider
            if provider is None:
                provider = registry.get_default_provider()
                model_name = getattr(provider, "model", "") or getattr(settings, "default_llm_model", "")

            if provider is None:
                logger.debug("[memory] 无可用 ModelProvider，跳过记忆提取")
                return

            # plan-53-258 R4: 记忆提取同样携带用户配置的思考深度
            _effort, _thinking = resolve_reasoning(provider)
            # plan-548-2277：scope 判据与「不记清单」的唯一事实源在 prompts/memory_rules，
            # 此前这里与主系统提示各写一份，口径容易漂移。
            from app.orchestration.prompts.memory_rules import MEMORY_EXTRACT_GUIDE

            req = ChatRequest(
                messages=[
                    ChatMessage(
                        role="system",
                        content=(
                            # plan-537-2256（借 ZCode 的提取提示词）：此前不说 scope，落库一律是会话级
                            # 30 天过期，导致「项目 / 全局」两层永远不会被自动填充；也不给现有清单，
                            # 近重复项只能靠代码层去重兜底。这里补齐四件事：scope 判定、importance 分层、
                            # 现有清单、不存什么。
                            "You are a memory extraction assistant for a coding agent. Read the user request "
                            "and the execution outcome below, then extract at most 3 durable memories that "
                            "will still be useful in FUTURE sessions.\n"
                            'Output a strict JSON array like [{"kind": "fact", "text": "...", '
                            '"keywords": ["term1", "term2"], "importance": 0.8, "scope": "project"}].\n'
                            "'kind' must be one of: 'fact', 'convention', 'pitfall', 'decision'.\n"
                            "'keywords' is 3-8 short search terms a future query would plausibly use to "
                            "find this entry; Chinese and English are both fine.\n"
                            + MEMORY_EXTRACT_GUIDE +
                            "'importance' must be between 0.4 and 1.0 — below 0.65 the entry is kept as a "
                            "low-confidence candidate and is NOT injected until a human confirms it.\n"
                            "Write each 'text' as one self-contained sentence in the user's language, and "
                            "convert relative dates ('yesterday', 'last week') into absolute dates.\n"
                            "Check the EXISTING MEMORIES list first: if an entry already covers the same "
                            "fact, skip it instead of adding a near-duplicate.\n"
                            "Return [] when nothing meets the bar. Never invent facts that are not in the "
                            "input." + _existing_block
                        ),
                    ),
                    ChatMessage(role="user", content=item["text"][:4500]),
                ],
                model=model_name or getattr(provider, "model", "") or "default",
                reasoning_effort=_effort,
                thinking=_thinking,
                workspace_dir=_ws_dir,  # plan-270-1358: ta3 x-ws-id
            )
            resp = await provider.chat(req)
            import json as _json
            import re as _re
            raw = resp.content or ""
            match = _re.search(r"\[.*\]", raw, _re.DOTALL)
            if not match:
                return
            data = _json.loads(match.group(0))
            if not isinstance(data, list) or not data:
                return
            from app.services.memory_service import save_memories

            # plan-537-2256：传 project_id——提炼结果可能带 scope=project，缺它会被降级成会话级
            # plan-549-2281 修复：补 origin="extract"——此前漏传导致抽取记忆全部落成 manual，
            # 检索结果的「抽取」来源标注（memory_search 的 _ORIGIN_LABELS）永远不出现。
            async with async_session_factory() as s:
                count = await save_memories(
                    s, session_id=session_id, turn_id=item["turn_id"], memories=data,
                    project_id=item.get("project_id"), origin="extract",
                )
                await s.commit()
            if count > 0:
                logger.info("[memory] Turn %s 自动生成并保存了 %d 条记忆", item["turn_id"], count)
            # plan-537-2256：推进提取游标——只处理增量，下一轮不必重复提炼同一段内容。
            # 即使本次 0 条也要推进（「这轮无值得记的」本身就是一个结论）。
            # 失败路径不推进（异常会被外层 except 接住），下次仍会重试。
            try:
                from app.persistence.database import run_write_locked
                from app.persistence.models.message import Session as _SessionRow2

                def _advance(s2):
                    row = s2.get(_SessionRow2, session_id)
                    if row is None:
                        return
                    ctx = dict(getattr(row, "shared_context", None) or {})
                    ctx["memory_extracted_turn_id"] = int(item["turn_id"])
                    row.shared_context = ctx
                    s2.commit()

                await run_write_locked(_advance, label=f"memory.cursor.{session_id}")
            except Exception:  # noqa: BLE001 — 游标失败只是多提炼一次，不影响主流程
                logger.debug("[memory] 推进提取游标失败 session=%s", session_id, exc_info=True)
            # plan-537-2256：提取成功后顺手整理（重复项合并 / 过期标记）。
            # 有节流与互斥，正常只在首次或距上次 24h 后真正执行。
            await _maybe_consolidate_memories(session_id, item.get("project_id"))
        except Exception:
            logger.warning("[memory] 记忆提取异常(非阻塞)", exc_info=True)

    # 闸门 4：同会话已有提取在跑 → 只保留最新一次待跑（借 ZCode 的 pending 合并）。
    st = _MEM_EXTRACT_STATE.setdefault(session_id, {"running": False, "pending": None})
    payload = {"turn_id": turn_id, "text": text, "project_id": project_id}
    if st["running"]:
        st["pending"] = payload
        return
    st["running"] = True

    async def _runner():
        cur = payload
        try:
            while cur is not None:
                await _extract_one(cur)
                cur = st.get("pending")
                st["pending"] = None
        finally:
            st["running"] = False

    try:
        _task = asyncio.create_task(_runner())
    except Exception:
        try:
            _task = asyncio.get_event_loop().create_task(_runner())
        except Exception:
            st["running"] = False
            return
    # 保存引用：不保存时任务可能被 GC 提前回收（此前只留一条 warning，表现为「偶尔没沉淀」）
    _MEM_EXTRACT_TASKS[session_id] = _task
