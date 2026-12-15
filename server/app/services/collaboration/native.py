"""plan-20261213-collab-overhaul：复用原引擎、凭据策略、压缩与审批，支持会话内切模型与审批策略同步。"""

import asyncio
import logging
import re

from sqlalchemy import select, tuple_

from app.core.config import settings
from app.gateway.ws import manager
from app.orchestration import engine
from app.persistence.database import async_session_factory
from app.persistence.models.message import Message, Session
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.services import message_service, rollback_service, session_service, task_service, turn_service

from .catalog import local_models
from .cli import AgentError
from .timeline import native_sequence

logger = logging.getLogger(__name__)


def _step_query():
    # plan-20261213-tool-arguments：只查当前主线程的可见消息和调用键，不带参数或输出。
    return (
        select(
            Message.session_id,
            Message.turn_id,
            Message.msg_type,
            Message.content["text"].as_string(),
            Message.content["call_key"].as_string(),
        )
        .where(
            Message.thread_id.is_(None),
            Message.sender_type == "agent",
            Message.msg_type.in_(("text", "thinking", "tool_call")),
            Message.deleted.is_(False),
        )
        .order_by(Message.id)
    )


async def with_native_history(db, room, rounds):
    """旧版只保留会话 ID。用本房间本项目内唯一的调用键定位原轮次，匹配不上则不动。"""
    candidates = {}
    for row in rounds:
        if row["running"]:
            continue
        for i, job in enumerate(row["jobs"]):
            if job.get("agent") != "chatcoder" or job.get("timeline") or not job.get("tools"):
                continue
            sid = str(job.get("context_id") or "")
            first = job["tools"][0].get("key")
            if not re.fullmatch(r"[1-9]\d{0,17}", sid) or not re.fullmatch(
                r"tc_[\da-f]{12}", str(first)
            ):
                continue
            candidates.setdefault((int(sid), first), []).append((row, i, job))
    if not candidates:
        return
    matches = {}
    for sid, turn_id, _, _, first in await db.execute(
        _step_query()
        .join(Session, Session.id == Message.session_id)
        .where(
            Session.side_kind == "bot",
            Session.side_parent_id == -room.id,
            Session.project_id == room.project_id,
            Message.msg_type == "tool_call",
            Message.turn_id.is_not(None),
            tuple_(Message.session_id, Message.content["call_key"].as_string()).in_(
                list(candidates)
            ),
        )
    ):
        matches.setdefault((sid, first), []).append(turn_id)
    turns = {
        (marker[0], hit[0]): candidates[marker][0]
        for marker, hit in matches.items()
        if len(hit) == 1 and len(candidates[marker]) == 1
    }
    if not turns:
        return
    groups = {}
    for sid, turn_id, kind, text, key in await db.execute(
        _step_query().where(tuple_(Message.session_id, Message.turn_id).in_(list(turns)))
    ):
        groups.setdefault((sid, turn_id), []).append((kind, text, key))
    for pair, messages in groups.items():
        row, index, job = turns[pair]
        if steps := native_sequence(messages, job, historical=True):
            # 历史只读修复，不能写回 ORM 或修改别的成员的快照。
            row["jobs"] = list(row["jobs"])
            row["jobs"][index] = {**job, "timeline": steps}


async def run_chatcoder(job, room, prompt, cwd: str = ""):
    stop_event = job.native_stop_event = asyncio.Event()
    job.native_setup_task = asyncio.current_task()
    model_id = int(job.member["model"])
    if not any(m["id"] == str(model_id) for m in await local_models()):
        raise AgentError("模型或供应商不可用，请在模型设置中检查启用状态与凭据")
    cc_approval = getattr(settings, "collab_chatcoder_approval", "ask") or "ask"
    approval_mode = "auto" if cc_approval == "auto" else "ask"
    perm_mode = "plan" if cc_approval == "plan" else "agent"
    async with async_session_factory() as db:
        sid = job.context
        if not sid:
            # plan-20261213-5：负数避免和普通主会话、子会话 ID 碰撞。
            sid = await session_service.create_session(
                db,
                project_id=room.project_id,
                title=room.title,
                title_source="named",
                model_id=model_id,
                reasoning_effort=job.member["effort"],
                approval_mode=approval_mode,
                permission_mode=perm_mode,
                side_parent_id=-room.id,
                side_kind="bot",
            )
            job.context = sid
        session = await db.get(Session, sid)
        if (
            not session
            or session.side_kind != "bot"
            or session.side_parent_id != -room.id
            or session.project_id != room.project_id
        ):
            raise AgentError("成员上下文已失效，请新建协作会话")
        # plan-20261213-collab-overhaul：会话内切换模型/深度或调整设置时，同步更新内部会话参数。
        prefs = dict(model_id=model_id, reasoning_effort=job.member["effort"] or "",
                     approval_mode=approval_mode, permission_mode=perm_mode)
        if any(getattr(session, key) != value for key, value in prefs.items()):
            await session_service.patch_session(sid, **prefs)
            await db.refresh(session)
        if stop_event.is_set():
            raise asyncio.CancelledError
        msg = await message_service.create_message(
            db,
            session_id=sid,
            sender_type="user",
            content={
                "text": prompt,
                "model_id": model_id,
                **getattr(job, "native_resources", {}),
            },
            broadcast=False,
        )
        turn_id = await turn_service.create_turn(db, session_id=sid, user_message_id=msg.id)
        manager.room_listeners[sid] = job.native_event
        try:
            await message_service.patch_message(msg.id, turn_id=turn_id)
            job.native_setup_task = None
            if stop_event.is_set():
                raise asyncio.CancelledError
            result = await engine.start_turn(
                db,
                turn_id=turn_id,
                model_id=model_id,
                mode=perm_mode,
                reasoning_effort=job.member["effort"] or None,
                force_direct=True,
                stop_event=stop_event,
                **({"attachments": job.native_resources["attachments"]}
                   if getattr(job, "native_resources", {}).get("attachments") else {}),
            )
            if stop_event.is_set() or result.get("kind") in ("cancelled", "interrupted"):
                raise asyncio.CancelledError
            await db.commit()
            if result.get("kind") != "message":
                raise AgentError(
                    job.data.get("error")
                    or result.get("error")
                    or result.get("summary")
                    or "执行未完成"
                )
            rows = await db.execute(
                _step_query().where(Message.session_id == sid, Message.turn_id == turn_id)
            )
            job.timeline.settle_native(
                [(kind, body, key) for _, _, kind, body, key in rows],
                result.get("summary") or "",
            )
            # plan-20261213-collab-flow-overhaul：原生引擎完成后从 rollback_service 拉取净变更，
            # 交由 close_job(done) 固化为本成员专属 file_changes，行数统计与常规模式一致。
            job.data["native_turn_id"] = turn_id
            workspace = cwd
            if not workspace:
                proj = await db.get(Project, room.project_id)
                workspace = proj.path if proj else ""
            if workspace:
                try:
                    # 结算前不将临时清单放进可推送的 job.data，空清单与读取失败分别处理。
                    job.native_changes = await rollback_service.list_turn_changes(
                        db, session_id=sid, turn_id=turn_id, workspace=workspace
                    )
                except Exception:
                    logger.warning(
                        "协作轮次 %s 净变更读取失败，改用工具记录", turn_id, exc_info=True
                    )
        except asyncio.CancelledError:
            # Release the interrupted unit of work before the dedicated writer
            # and stop only this room's private ChatCoder session.
            await db.rollback()
            try:
                status = await db.scalar(select(Turn.status).where(Turn.id == turn_id))
                if status not in ("completed", "failed", "cancelled", "interrupted", "rolled_back"):
                    await turn_service.update_turn_status(
                        db, turn_id, "interrupted", summary="用户停止", completed=True
                    )
                await engine._flush_turn_buffer(sid, turn_id)
                await task_service.cancel_turn_tasks(db, sid, turn_id)
            finally:
                await engine.stop_session_execution(sid)
            raise
        except Exception as exc:
            await turn_service.update_turn_status(
                db, turn_id, "failed", summary=str(exc)[:300], completed=True
            )
            raise
        finally:
            manager.room_listeners.pop(sid, None)
