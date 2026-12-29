"""续跑入口。按调用读取当前管理器与会话工厂，避免创建第二份会话注册表。"""
import asyncio
import logging
import time

from app.models.schemas import ChatMessage
from .subagent_state import SubagentHandle, _checkpoint_payload, _sanitize_messages

logger = logging.getLogger("app.orchestration.subagent")


# ── plan-91-394: 断点续跑（检查点 / 续跑 / 列出可续跑子代理） ──

# 续跑时追加到检查点末尾的说明：告知模型这是断点续跑，已完成的步骤不要重做
_RESUME_NOTE = (
    "[系统·断点续跑] 你上一次运行因网络/网关故障或主代理中断而暂停，现已从断点恢复。"
    "以上消息即已完成的全部进度：不要重复已完成的步骤；若最后一步的结果不确定"
    "（例如刚执行的写入或命令），先用只读工具核实当前状态，再继续完成原任务，并按原汇报格式输出最终结果。"
)


async def resume_subagent(session_id: int, agent_id: int, *, turn_id: int,
                          cancel_event: asyncio.Event | None = None,
                          readonly_only: bool = False,
                          extra_note: str | None = None) -> tuple[str, str]:
    """续跑一个中断/暂停的子代理：从检查点继续，已完成步骤与上下文全部保留。

    readonly_only：主代理处于只读/计划模式时为 True——只允许续跑只读探索子代理，
    不得借续跑绕过模式约束去恢复可写子代理。
    返回 (state, detail)：state ∈ resumed / already_running / not_found / not_resumable。
    """
    from app.persistence.models.agent import Agent as _AgentRow
    from .subagent import (
        _persist_agent_state, _restore_tool_schemas, _sync_task, async_session_factory, get_subagent_manager,
    )

    manager = get_subagent_manager(session_id)
    live = manager.get(agent_id)
    if live is not None and live.status == "running" and live.task is not None and not live.task.done():
        return "already_running", ""

    async with async_session_factory() as s:
        row = await s.get(_AgentRow, agent_id)
        if row is None or row.session_id != session_id or row.kind != "sub":
            return "not_found", ""
        ck = dict(row.checkpoint_json or {}) if row.checkpoint_json else {}
        db_status = row.status
        row_name = row.name
        row_mode = getattr(row, "subagent_mode", None)
        row_role = getattr(row, "subagent_role", None)
        if getattr(row, "subagent_profile_name", None):
            from app.persistence.models.message import Session
            from app.services.permission_profile_service import is_readonly_like

            session = await s.get(Session, session_id)
            readonly_only = readonly_only or is_readonly_like(getattr(session, "permission_mode", None) or "agent")


    if not ck.get("messages"):
        return "not_resumable", "没有可用的检查点（任务已完成或从未运行）"
    if db_status == "done":
        return "not_resumable", "任务已完成，无需续跑"
    if readonly_only and (ck.get("spec") or {}).get("subagent_mode") != "readonly":
        return "not_resumable", "当前为只读/计划模式，只能续跑只读探索子代理"
    try:
        messages = _sanitize_messages([ChatMessage(**m) for m in ck["messages"]])
    except Exception:
        logger.warning("[subagent] 检查点解析失败 agent=%s", agent_id, exc_info=True)
        return "not_resumable", "检查点已损坏，无法续跑"
    messages.append(ChatMessage(role="user", content=_RESUME_NOTE))
    if extra_note:
        messages.append(ChatMessage(role="user", content=extra_note))

    spec = dict(ck.get("spec") or {})
    steps = sum(1 for m in ck["messages"] if m.get("role") == "assistant" and m.get("tool_calls"))
    handle = live or SubagentHandle(agent_id=agent_id)
    handle.turn_id = turn_id
    handle.task_title = handle.task_title or spec.get("task_title", "") or ""
    handle.status = "running"
    handle.error = ""
    handle.resumable = False
    handle.cancel_requested = False
    handle.waiting = False
    handle.pause_reason = ""
    handle.started_at = time.monotonic()
    handle.last_activity_at = handle.started_at
    handle.stall_detected = False
    handle.run_spec = spec
    handle.tool_schemas = await _restore_tool_schemas(spec, session_id)
    handle.live_messages = messages
    manager._handles[agent_id] = handle
    # 续跑是新一轮交付：清除该子代理的旧“已读/旧完成通知”，保证续跑结果会正常送达主代理
    manager._notified.discard(agent_id)
    manager._completion_queue = [
        n for n in manager._completion_queue if int(n.get("agent_id") or 0) != agent_id
    ]
    await _persist_agent_state(agent_id, "running", ck)
    # plan-20261030-subagent-resume-status：续跑要把子任务状态拉回 in_progress。
    # 暂停时 tasks 表只接受 failed（无 paused 态），不纠正就会一直是红叉任务，
    # 而子代理其实已经在继续跑了——这就是「消息流在更新、状态还是失败」的直接原因。
    await _sync_task(session_id, spec.get("task_id"), "in_progress",
                     "已从断点续跑，进度已保留", agent_id=agent_id)
    handle.task = asyncio.create_task(manager._drive(
        handle, agent_id=agent_id, task_id=spec.get("task_id"), turn_id=turn_id,
        messages=messages, cancel_event=cancel_event or asyncio.Event(),
    ))
    # 与派发路径一致：前端卡片重新进入运行态、待完成计数同步（失败不影响续跑本身）
    try:
        from app.orchestration.agent_events import broadcast
        _sub_mode = row_mode or spec.get("subagent_mode")
        _sub_role = row_role or spec.get("subagent_role") or ("explore" if _sub_mode == "readonly" else None)
        await broadcast(session_id, {
            "event": "agent.started",
            # resumed=True 明确告知前端「这是续跑，不是迟到的重放启动」：
            # 前端据此把已进入失败/暂停终态的条目恢复成运行中并清空失败原因。
            "payload": {"agent_id": agent_id, "kind": "sub", "name": row_name,
                        "turn_id": turn_id, "task_id": spec.get("task_id"),
                        "subagent_mode": _sub_mode, "subagent_role": _sub_role,
                        "resumed": True},
        })
        await broadcast(session_id, {
            "event": "subagent.pending",
            "payload": {"session_id": session_id, "pending": int(manager.pending_count())},
        })
    except Exception:
        logger.debug("[subagent] 续跑事件广播失败(非阻塞)", exc_info=True)
    logger.info("[subagent] 续跑 agent=%s steps=%d", agent_id, steps)
    return "resumed", f"已保留 {steps} 步已完成的进度"


async def continue_subagent(session_id: int, agent_id: int, *, turn_id: int, note: str) -> tuple[str, str]:
    """同一子代理线程续做（工作流的返工 / 格式修复）：沿用进程内上下文，追加一条说明后重新驱动。

    优先沿用进程内上下文；进程内没有时从落库的检查点还原（plan-workflow-collab：工作流子代理完成时
    保留检查点，重启后返工仍回到同一子代理）。两者都没有返回 not_resumable，由调用方改为新建子代理。
    返回 (state, detail)：state ∈ resumed / already_running / not_resumable。
    """
    from app.persistence.models.agent import Agent as _AgentRow
    from .subagent import (
        _persist_agent_state, _restore_tool_schemas, _sync_task, async_session_factory, get_subagent_manager,
    )

    manager = get_subagent_manager(session_id)
    live = manager.get(agent_id)
    if live is not None and live.task is not None and not live.task.done():
        return "already_running", ""
    async with async_session_factory() as s:
        row = await s.get(_AgentRow, agent_id)
        row_name = row.name if row is not None else ""
        row_mode = getattr(row, "subagent_mode", None) if row is not None else None
        row_role = getattr(row, "subagent_role", None) if row is not None else None
        ck = dict(row.checkpoint_json or {}) if row is not None and row.session_id == session_id else {}
    if live is not None and live.live_messages:
        messages = _sanitize_messages(list(live.live_messages))
        spec = dict(live.run_spec or {})
        live.tool_schemas = await _restore_tool_schemas(spec)
    elif ck.get("messages"):
        try:
            messages = _sanitize_messages([ChatMessage(**m) for m in ck["messages"]])
        except Exception:
            logger.warning("[subagent] 检查点解析失败 agent=%s", agent_id, exc_info=True)
            return "not_resumable", "检查点已损坏"
        spec = dict(ck.get("spec") or {})
        live = live or SubagentHandle(agent_id=agent_id)
        live.task_title = live.task_title or spec.get("task_title", "") or row_name or ""
        live.run_spec = spec
        live.tool_schemas = await _restore_tool_schemas(spec)
        manager._handles[agent_id] = live
    else:
        return "not_resumable", "没有该子代理的上下文"
    messages.append(ChatMessage(role="user", content=note))
    live.turn_id = turn_id
    live.status = "running"
    live.error = ""
    live.resumable = False
    live.cancel_requested = False
    live.waiting = False
    live.pause_reason = ""
    live.started_at = time.monotonic()
    live.last_activity_at = live.started_at
    live.stall_detected = False
    live.live_messages = messages
    manager._notified.discard(agent_id)
    manager._completion_queue = [
        n for n in manager._completion_queue if int(n.get("agent_id") or 0) != agent_id
    ]
    await _persist_agent_state(agent_id, "running", _checkpoint_payload(live, spec, "continue"))
    # plan-20261030-subagent-resume-status：续做同样把子任务拉回 in_progress（同 resume_subagent）
    await _sync_task(session_id, spec.get("task_id"), "in_progress",
                     "已在原子代理上下文中继续", agent_id=agent_id)
    live.task = asyncio.create_task(manager._drive(
        live, agent_id=agent_id, task_id=spec.get("task_id"), turn_id=turn_id,
        messages=messages, cancel_event=asyncio.Event(),
    ))
    # 与派发 / 续跑一致：子代理面板与卡片重新进入运行态（否则节点在转圈、点开却显示已完成）
    try:
        from app.orchestration.agent_events import broadcast
        _sub_mode = row_mode or spec.get("subagent_mode")
        _sub_role = row_role or spec.get("subagent_role") or ("explore" if _sub_mode == "readonly" else None)
        await broadcast(session_id, {
            "event": "agent.started",
            "payload": {"agent_id": agent_id, "kind": "sub", "name": row_name or live.task_title,
                        "turn_id": turn_id, "task_id": spec.get("task_id"),
                        "subagent_mode": _sub_mode, "subagent_role": _sub_role,
                        "resumed": True},
        })
    except Exception:
        logger.debug("[subagent] 续做事件广播失败(非阻塞)", exc_info=True)
    return "resumed", "已在原子代理上下文中继续"


async def list_resumable_subagents(session_id: int, limit: int = 8) -> list[dict]:
    """列出本会话中断后可续跑（status=paused 且有检查点）的子代理，供新 turn 注入上下文。"""
    from sqlalchemy import select
    from sqlalchemy.orm import load_only
    from .subagent import async_session_factory
    from app.persistence.models.agent import Agent as _AgentRow

    try:
        async with async_session_factory() as s:
            rows = (await s.execute(
                # 只取卡片需要的字段；不要连同大段工作记忆、技能目录一起解码。
                select(_AgentRow).options(
                    load_only(_AgentRow.id, _AgentRow.name, _AgentRow.checkpoint_json, raiseload=True)
                ).where(
                    _AgentRow.session_id == session_id,
                    _AgentRow.kind == "sub",
                    _AgentRow.status == "paused",
                    _AgentRow.workflow_node_id.is_(None),
                ).order_by(_AgentRow.id.desc()).limit(limit)
            )).scalars().all()
    except Exception:
        logger.warning("[subagent] 查询可续跑子代理失败 session=%s", session_id, exc_info=True)
        return []
    items: list[dict] = []
    for r in rows:
        ck = r.checkpoint_json or {}
        if not ck.get("messages"):
            continue
        spec = ck.get("spec") or {}
        steps = sum(1 for m in ck["messages"] if m.get("role") == "assistant" and m.get("tool_calls"))
        items.append({
            "agent_id": int(r.id),
            "title": spec.get("task_title") or r.name or "",
            "steps": steps,
            "reason": ck.get("reason") or "",
            "saved_at": ck.get("saved_at") or "",
        })
    return items
