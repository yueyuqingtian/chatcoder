"""轮次的会话视图：历史消息、范围搜索和子代理状态。"""
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.gateway.schemas import MessageOut
from app.persistence.database import get_db
from app.services import message_history



# ── 会话数据查询（挂 turns 下便于前端一次获取）──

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


async def search_messages(session_id: int, q: str = Query(..., min_length=1, max_length=200),
                          thread_id: int | None = None, before_id: int | None = Query(None, gt=0),
                          limit: int = Query(100, ge=1, le=200), db: AsyncSession = Depends(get_db)):
    from app.services.message_window import search
    return await search(db, session_id, q, thread_id, before_id, limit)


async def message_outline(session_id: int, thread_id: int | None = None,
                          db: AsyncSession = Depends(get_db), request: Request = None):
    from app.services.message_window import outline
    try:
        # 内部调用沿用 dict；HTTP 输出已经是 JSON 原生字段，不再逐个递归编码。
        if request is None:
            return await outline(db, session_id, thread_id)
        return await outline(db, session_id, thread_id, render=JSONResponse)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


async def list_messages(session_id: int, thread_id: int | None = None, db: AsyncSession = Depends(get_db)):
    """保留原 Python 调用约定；调用方持有自己的 session。"""
    return await message_history.items(db, session_id, thread_id)


async def full_history(session_id: int, thread_id: int | None = None, db: AsyncSession = Depends(get_db)):
    data = await message_history.response_bytes(db, session_id, thread_id)
    return Response(data, media_type="application/json")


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


async def list_session_subagents(session_id: int, turn_id: int | None = None,
                                 db: AsyncSession = Depends(get_db)):
    """v19: 会话子代理列表（kind=sub），左联 Task 取状态——前端消息流子代理卡片重建数据源。"""
    from sqlalchemy import func
    from sqlalchemy.orm import Bundle

    from app.persistence.models.agent import Agent
    from app.persistence.models.message import Message, Session
    from app.persistence.models.task import Task
    from app.persistence.models.turn import Turn

    # 只取卡片字段。不把任务正文、学习记录或工作流完整运行现场装成 ORM 对象。
    # 旧库未必每个线程都有任务；统计仍含所有已发消息，不更改历史软删口径。
    filters = [Agent.session_id == session_id, Agent.kind == "sub"]
    if turn_id is not None:
        filters.append(Agent.turn_id == turn_id)
    selected = select(Agent.id).where(*filters).correlate(None)
    # 常见空面板及只有继承快照的页面，一条语句就能返回，避免执行统计联查。
    inherited, active = (await db.execute(select(
        select(Session.fork_snapshot["agents"]).where(Session.id == session_id).scalar_subquery(),
        selected.exists(),
    ))).one()
    copied = [a for a in inherited or () if turn_id is None or a.get("turn_id") == turn_id]
    if not active:
        return copied
    counters = (
        select(Message.thread_id, func.min(Message.id).label("first_id"), func.count().label("n"))
        .where(Message.thread_id.in_(selected)).group_by(Message.thread_id).subquery()
    )
    cards = Bundle(
        "agent", Agent.id, Agent.name, Agent.turn_id, Agent.workflow_node_id, Agent.status,
        Agent.subagent_mode, Agent.subagent_role, Agent.subagent_profile_name, Agent.created_at,
        Agent.checkpoint_json["spec"].label("spec"),
    )
    tasks = Bundle("task", Task.id, Task.title, Task.status, Task.created_at, Task.updated_at, Task.token_usage)
    stmt = (
        select(cards, tasks, Turn.id, Turn.status, counters.c.first_id, counters.c.n)
        .select_from(Agent)
        .outerjoin(Task, Task.agent_id == Agent.id)
        .outerjoin(Turn, Turn.id == Agent.turn_id)
        .outerjoin(counters, counters.c.thread_id == Agent.id)
        .where(*filters).order_by(Agent.id.asc())
    )
    rows = (await db.execute(stmt)).all()

    # 保留活跃进程中更准确的状态和文件数，仅读取，不创建管理器。
    from app.orchestration.subagent import peek_subagent_manager
    from app.orchestration.workflow import store as workflow_store

    _mgr = peek_subagent_manager(session_id)
    node_ids = list(dict.fromkeys(row.agent.workflow_node_id for row in rows if row.agent.workflow_node_id))
    briefs = await workflow_store.node_briefs(node_ids, session=db) if node_ids else {}
    out: list[dict] = []
    for agent, task, linked_turn, turn_status, first_id, message_count in rows:
        if task.id is None:
            task = None
        _h = _mgr.get(agent.id) if _mgr is not None else None
        _spec = (_h.run_spec if _h is not None and _h.run_spec else None) or agent.spec or {}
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
            "spawn_message_id": int(first_id) if first_id is not None else None,
            "agent_id": agent.id,
            "name": agent.name or f"子代理 #{agent.id}",
            "turn_id": agent.turn_id,
            "turn_status": str(turn_status or "") if agent.turn_id and linked_turn is not None else None,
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
            "message_count": int(message_count or 0),
        })
    out.extend(copied)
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


def register(router: APIRouter) -> None:
    """按历史声明顺序挂载到 /turns，共用一层路由表。"""
    router.get("/sessions/{session_id}/messages/page")(message_page)
    router.get("/sessions/{session_id}/messages/search")(search_messages)
    router.get("/sessions/{session_id}/outline")(message_outline)
    router.get("/sessions/{session_id}/messages", response_model=list[MessageOut], name="list_messages")(full_history)
    router.get("/sessions/{session_id}/subagents", response_model=list[dict])(list_session_subagents)
    router.post("/sessions/{session_id}/subagents/{agent_id}/cancel")(cancel_session_subagent)
