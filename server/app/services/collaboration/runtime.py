"""plan-20261213-collab-overhaul：支持顺序接力与并行对照、自定义交接上下文与 WebSocket 实时推送。"""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path

from fastapi import HTTPException, WebSocket
from sqlalchemy import select
from sqlalchemy.orm import load_only

from app.core.config import settings
from app.gateway.ws import manager
from app.orchestration.approval import approval_manager as approval_manager
from app.persistence.database import run_write_locked
from app.persistence.models.collaboration import Room, Round
from app.persistence.models.project import Project

from . import accounts, cli as cli, native as native, orchestrator, resources
from .catalog import NAMES
from .job import Job, close_job, now, preview, with_effective_context_window

from .runtime_run import (
    Run as Run,
)


logger = logging.getLogger(__name__)
MAX_ROOM_QUEUE = 20


@dataclass
class QueuedTurn:
    """plan-20261213-collab-queue-attachments：协作房间执行中排队的后续任务，保留完整请求体与公开资源摘要。"""

    id: str
    room_id: int
    body: object
    targets: list[str]
    mode: str
    resources: dict | None
    created: int
    flushing: bool = False

    def to_dict(self) -> dict:
        return dict(
            id=self.id,
            prompt=self.body.prompt,
            targets=list(self.targets),
            mode=self.mode,
            resources=deepcopy(self.resources),
            created=self.created,
            flushing=self.flushing,
        )


active: dict[int, Run] = {}
room_queues: dict[int, list[QueuedTurn]] = defaultdict(list)
room_sockets: dict[int, set[WebSocket]] = defaultdict(set)
global_sockets: set[WebSocket] = set()


def queue_info(room_id: int) -> list[dict]:
    return [item.to_dict() for item in room_queues.get(room_id, ())]


def queued_attachment_ids(room_id: int | None = None) -> set[str]:
    buckets = (
        [room_queues.get(room_id, ())]
        if room_id is not None
        else list(room_queues.values())
    )
    ids: set[str] = set()
    for bucket in buckets:
        for item in bucket:
            atts = (item.resources or {}).get("attachments") or []
            for att in atts:
                fid = att.get("file_id") if isinstance(att, dict) else None
                if isinstance(fid, str) and fid:
                    ids.add(fid)
    return ids


def push_queue(room_id: int) -> None:
    push_room(
        room_id,
        {"event": "room.queue", "payload": {"room_id": room_id, "items": queue_info(room_id)}},
    )
    push_global({"event": "rooms.changed", "payload": {"room_id": room_id}})


def clear_queue(room_id: int) -> set[str]:
    ids = queued_attachment_ids(room_id)
    if room_queues.pop(room_id, None) is not None:
        push_queue(room_id)
    return ids


def subscribe_room(room_id: int, ws: WebSocket) -> None:
    room_sockets[room_id].add(ws)


def unsubscribe_room(room_id: int, ws: WebSocket) -> None:
    bucket = room_sockets.get(room_id)
    if bucket:
        bucket.discard(ws)
        if not bucket:
            room_sockets.pop(room_id, None)


def subscribe_global(ws: WebSocket) -> None:
    global_sockets.add(ws)


def unsubscribe_global(ws: WebSocket) -> None:
    global_sockets.discard(ws)


def push_room(room_id: int, event: dict) -> None:
    conns = room_sockets.get(room_id)
    if not conns:
        return
    for ws in list(conns):
        try:
            manager.send(ws, event)
        except Exception:
            unsubscribe_room(room_id, ws)


def push_global(event: dict) -> None:
    if not global_sockets:
        return
    for ws in list(global_sockets):
        try:
            manager.send(ws, event)
        except Exception:
            unsubscribe_global(ws)


def interrupted(jobs):
    for job in jobs:
        if job["state"] in ("running", "queued"):
            close_job(job, "stopped")
    return jobs


async def recover():
    def patch(db):
        active_rounds = select(Round).where(Round.running.is_(True)).options(
            load_only(Round.id, Round.jobs, Round.running)
        )
        for row in db.scalars(active_rounds):
            row.jobs = interrupted(deepcopy(row.jobs))
            row.running = False
        db.commit()

    await run_write_locked(patch, label="collaboration.recover")


async def shutdown(projects=None):
    runs = [r for r in active.values() if projects is None or r.room.project_id in projects]
    for run in runs:
        run.flush_next = None
        run.stop()
    if runs:
        await asyncio.gather(*(r.task for r in runs), return_exceptions=True)


def room_info(room):
    run = active.get(room.id)
    contexts = {k: str(v) for k, v in (room.contexts or {}).items() if v is not None and v != ""}
    running_agents = (
        [
            dict(agent=j["agent"], stage=j.get("stage", ""), tools=len(j.get("tools") or []))
            for j in run.jobs
            if j.get("state") == "running"
        ]
        if run
        else []
    )
    return dict(
        id=room.id,
        project=room.project_id,
        title=room.title,
        updated=room.updated,
        archived=room.archived,
        pinned=bool(getattr(room, "pinned", False)),
        default_mode=getattr(room, "default_mode", "relay") or "relay",
        roles_config=getattr(room, "roles_config", None) or {},
        members=[with_effective_context_window(member) for member in room.members],
        contexts=contexts,
        running=bool(run),
        waiting=bool(run and run.pending()),
        active=running_agents,
        active_mode=run.mode if run else None,
        active_targets=list(dict.fromkeys(spec["agent"] for spec in run.target_specs)) if run else [],
        queued=len(room_queues.get(room.id, ())),
    )


def round_info(row):
    return dict(
        id=row.id,
        prompt=row.prompt,
        resources=getattr(row, "resources", None),
        jobs=[with_effective_context_window(job) for job in row.jobs],
        started=row.started,
        running=row.running,
        mode=getattr(row, "mode", "relay") or "relay",
        plan=getattr(row, "plan", None),
    )


def _shared(row, room) -> bool:
    # plan-20261213-collab-context：移除成员后人数可能碰巧一致，不能把定向消息变成全员消息。
    return (
        len(room.members) > 1
        and {j["agent"] for j in row.jobs} == {m["agent"] for m in room.members}
        and all(j.get("shared", True) for j in row.jobs)
    )


def _unseen_replies(job: Job, room, recent) -> list[str]:
    """只补齐该原生会话上次成功接收任务之后，尚未见到的全员回复。"""
    if not job.context or len(room.members) < 2:
        return []
    result = []
    # plan-20261213-collab-context：倒序遇到同一会话上次成功参与的轮次即停止；
    # 接力时上游已在该轮传给它，并行时则还没见过任何同伴的答案。
    for row in recent:
        index = next((i for i, j in enumerate(row.jobs) if j["agent"] == job.agent), None)
        if index is None:
            continue
        own = row.jobs[index]
        if own.get("context_id") != str(job.context):
            break
        delivered = own["state"] == "done"
        if _shared(row, room) and own.get("shared") is True:
            peers = row.jobs
            if delivered and row.mode != "parallel":
                peers = peers[index + 1 :]
            replies = [
                f"{NAMES[j['agent']]}：{preview(j['text'], 800)}"
                for j in peers
                if j["agent"] != job.agent and j["state"] == "done" and j.get("text")
            ]
            if replies:
                title = "上轮补充" if delivered else f"近期全员任务：{preview(row.prompt, 300)}"
                result.append(title + "\n" + "\n".join(replies))
        if delivered:
            break
    return result[::-1]


def handoff_summary(room: Room, recent_rows: list[Round]) -> dict:
    limit_rounds = max(0, min(10, int(getattr(settings, "collab_handoff_rounds", 4))))
    max_chars = max(1000, min(32000, int(getattr(settings, "collab_handoff_max_chars", 8000))))
    include_tools = bool(getattr(settings, "collab_handoff_include_tools", True))
    shared = []
    if limit_rounds > 0 and len(room.members) > 1:
        for row in reversed(recent_rows[:limit_rounds]):
            if _shared(row, room):
                shared.append(
                    dict(
                        id=row.id,
                        prompt=preview(row.prompt, 300),
                        mode=getattr(row, "mode", "relay") or "relay",
                        replies=[
                            dict(
                                agent=j["agent"],
                                text=preview(j.get("text", ""), 400),
                                files=list(j.get("files") or [])[:8],
                                tools_count=len(j.get("tools") or []),
                            )
                            for j in row.jobs
                            if j.get("state") == "done"
                        ],
                    )
                )
    return dict(
        handoff_rounds=limit_rounds,
        handoff_max_chars=max_chars,
        include_tools=include_tools,
        system_prompt=getattr(settings, "collab_system_prompt", "") or "",
        contexts={k: str(v) for k, v in (room.contexts or {}).items() if v is not None and v != ""},
        shared_rounds=shared,
    )


def _workspace_room(db, room_id: int):
    """房间与项目路径一次读完。外连接保留房间/项目失效时各自的错误语义。"""
    record = db.execute(
        select(Room, Project.path, Project.archived)
        .outerjoin(Project, Project.id == Room.project_id)
        .where(Room.id == room_id)
    ).first()
    if record is None or record[0].archived:
        raise HTTPException(404, "协作会话不存在或已归档")
    room, cwd, archived = record
    if not cwd or archived or not Path(cwd).is_dir():
        raise HTTPException(409, "项目已归档或工作目录不存在")
    return room, cwd


def begin(room_id, body):
    def patch(db):
        room, cwd = _workspace_room(db, room_id)
        if db.scalar(select(Round.id).where(Round.room_id == room_id, Round.running.is_(True))):
            raise HTTPException(409, "请等待本轮结束")
        by_id = {m["agent"]: m for m in room.members}
        targets = body.targets or list(by_id)
        if len(set(targets)) != len(targets) or not set(targets) <= by_id.keys():
            raise HTTPException(422, "接收成员无效")
        requested_mode = (
            getattr(body, "mode", None) or getattr(room, "default_mode", "relay") or "relay"
        )
        if requested_mode == "orchestrated":
            mode = "orchestrated"
        elif requested_mode == "parallel" and len(targets) > 1:
            mode = "parallel"
        else:
            mode = "relay"
        role_map = orchestrator.roles_map_sync(db)
        handoff_rounds = max(0, min(10, int(getattr(settings, "collab_handoff_rounds", 4))))
        # 交接只消费模式、原始任务和成员结果；不反序列化计划和所有资源。
        recent = []
        if handoff_rounds > 0:
            recent = db.execute(
                select(Round.mode, Round.prompt, Round.jobs)
                .where(Round.room_id == room_id)
                .order_by(Round.id.desc()).limit(handoff_rounds)
            ).all()
        if not room.title and not recent:
            # 未启用交接时才需要额外判断是否已有轮次。
            if handoff_rounds or not db.scalar(select(Round.id).where(Round.room_id == room_id).limit(1)):
                room.title = body.prompt[:36]
        room.updated = now()
        run = Run(
            room,
            cwd,
            body.prompt,
            [by_id[t] for t in targets],
            recent,
            mode=mode,
            role_map=role_map,
        )
        run.resources = resources.bind(db, run, body)
        row = Round(
            room_id=room_id,
            resources=run.resources,
            prompt=body.prompt,
            jobs=deepcopy(run.jobs),
            started=room.updated,
            mode=mode,
            plan=deepcopy(run.plan),
        )
        db.add(row)
        db.flush()
        run.row_id = row.id
        db.expunge(room)
        db.commit()
        return run

    return patch


async def send(room_id, body):
    if room_id in active:
        raise HTTPException(409, "本轮仍在执行")
    run = await run_write_locked(begin(room_id, body), label="collaboration.send")
    active[room_id] = run
    run.task = asyncio.create_task(run.execute())
    snap = run.snapshot()
    push_room(room_id, {"event": "round.snapshot", "payload": snap})
    push_global({"event": "rooms.changed", "payload": {"room_id": room_id}})
    return snap


async def enqueue(room_id: int, body):
    """plan-20261213-collab-queue-attachments：运行中将消息与附件验证后加入队列；若房间已空闲则直接发送。"""

    def validate_queued(db):
        room, cwd = _workspace_room(db, room_id)
        by_id = {m["agent"]: m for m in room.members}
        targets = list(body.targets) or list(by_id)
        if len(set(targets)) != len(targets) or not set(targets) <= by_id.keys():
            raise HTTPException(422, "接收成员无效")
        requested_mode = (
            getattr(body, "mode", None) or getattr(room, "default_mode", "relay") or "relay"
        )
        if requested_mode == "orchestrated":
            mode = "orchestrated"
        elif requested_mode == "parallel" and len(targets) > 1:
            mode = "parallel"
        else:
            mode = "relay"
        resolved = resources.validate_resources(
            db, cwd, set(targets), body, current_room_id=room_id
        )
        public_resources = resolved[5] if resolved is not None else None
        return targets, mode, public_resources

    targets, mode, public_resources = await run_write_locked(
        validate_queued, label="collaboration.queue_validate"
    )
    if room_id not in active:
        try:
            snap = await send(room_id, body)
            return dict(queued=False, round=snap, queue=queue_info(room_id))
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
    bucket = room_queues[room_id]
    if len(bucket) >= MAX_ROOM_QUEUE:
        raise HTTPException(422, f"排队消息最多保留 {MAX_ROOM_QUEUE} 条，请等待发送或清理队列")
    cloned = body.model_copy(deep=True) if hasattr(body, "model_copy") else deepcopy(body)
    item = QueuedTurn(
        id=uuid.uuid4().hex[:12],
        room_id=room_id,
        body=cloned,
        targets=targets,
        mode=mode,
        resources=public_resources,
        created=now(),
    )
    bucket.append(item)
    push_queue(room_id)
    return dict(queued=True, item=item.to_dict(), queue=queue_info(room_id))


def remove_queued(room_id: int, item_id: str) -> dict:
    bucket = room_queues.get(room_id)
    removed = False
    if bucket:
        before = len(bucket)
        bucket[:] = [item for item in bucket if item.id != item_id]
        removed = len(bucket) != before
        if not bucket:
            room_queues.pop(room_id, None)
    run = active.get(room_id)
    if run and run.flush_next == item_id:
        run.flush_next = None
    if removed:
        push_queue(room_id)
    return dict(removed=removed, queue=queue_info(room_id))


async def flush_queued(room_id: int, item_id: str) -> dict:
    bucket = room_queues.get(room_id) or []
    target = next((item for item in bucket if item.id == item_id), None)
    if target is None:
        raise HTTPException(404, "排队消息不存在或已发送")
    run = active.get(room_id)
    if not run:
        bucket[:] = [item for item in bucket if item.id != item_id]
        if not bucket:
            room_queues.pop(room_id, None)
        push_queue(room_id)
        snap = await send(room_id, target.body)
        return dict(started=True, round=snap, queue=queue_info(room_id))
    for item in bucket:
        item.flushing = item.id == item_id
    run.flush_next = item_id
    push_queue(room_id)
    run.stop()
    return dict(started=False, flushing=True, queue=queue_info(room_id))


async def _drain_next(room_id: int, preferred_id: str | None = None) -> None:
    if room_id in active:
        return
    bucket = room_queues.get(room_id)
    if not bucket:
        return
    index = next(
        (i for i, item in enumerate(bucket) if preferred_id and item.id == preferred_id),
        0,
    )
    item = bucket.pop(index)
    if not bucket:
        room_queues.pop(room_id, None)
    push_queue(room_id)
    try:
        await send(room_id, item.body)
    except HTTPException as exc:
        push_room(
            room_id,
            {
                "event": "room.queue_error",
                "payload": {"id": item.id, "prompt": item.body.prompt, "error": str(exc.detail)},
            },
        )
    except Exception as exc:
        logger.exception("协作排队消息自动发送失败 room=%s item=%s", room_id, item.id)
        push_room(
            room_id,
            {
                "event": "room.queue_error",
                "payload": {
                    "id": item.id,
                    "prompt": item.body.prompt,
                    "error": str(exc) or "排队消息发送失败",
                },
            },
        )


async def switch_and_resume(
    room_id: int,
    *,
    agent: str,
    account_id: int,
    strategy: str = "new_session_summary",
    prompt_override: str = "",
    round_id: int | None = None,
) -> dict:
    """plan-20261213-collab-v2：一键切换 Codex/Antigravity 账号并按用户选择的策略续接任务。"""
    if agent not in accounts.PROVIDERS:
        raise HTTPException(422, "仅支持为 Codex 或 Antigravity 切换账号并续接")
    if strategy not in ("new_session_summary", "resume_original"):
        raise HTTPException(422, "不支持的续接方式")
    if room_id in active:
        raise HTTPException(409, "请先停止或等待当前轮次结束再切换账号续接")

    switched = await accounts.activate_account(account_id)
    if switched.get("provider") != agent:
        raise HTTPException(422, "所选账号与目标成员软件不匹配")

    def prepare(db):
        room = db.get(Room, room_id)
        if not room or room.archived:
            raise HTTPException(404, "协作会话不存在或已归档")
        if not any(m.get("agent") == agent for m in (room.members or [])):
            raise HTTPException(422, "目标成员不在当前协作会话中")
        if db.scalar(select(Round.id).where(Round.room_id == room_id, Round.running.is_(True))):
            raise HTTPException(409, "请等待本轮结束")
        rows = list(
            db.scalars(
                select(Round).where(Round.room_id == room_id).order_by(Round.id.desc()).limit(6)
            )
        )
        info = accounts.build_resume_summary(room, rows, agent, round_id=round_id)
        if strategy == "new_session_summary":
            contexts = dict(room.contexts or {})
            contexts.pop(agent, None)
            room.contexts = contexts
            room.updated = now()
            prompt_text = (prompt_override or "").strip() or info["summary"]
        else:
            prompt_text = (prompt_override or "").strip() or info["resume_prompt"]
        db.commit()
        return prompt_text, room_info(room)

    prompt_text, updated_room = await run_write_locked(
        prepare, label="collaboration.switch_resume"
    )
    push_room(room_id, {"event": "room.updated", "payload": updated_room})
    push_global({"event": "rooms.changed", "payload": {"room_id": room_id}})

    from types import SimpleNamespace

    resume_body = SimpleNamespace(
        prompt=prompt_text[:40000],
        targets=[agent],
        mode="relay",
        attachments=[],
        extensions=[],
        project_paths=[],
        session_refs=[],
    )
    snap = await send(room_id, resume_body)
    return dict(account=switched, room=updated_room, round=snap, strategy=strategy)
