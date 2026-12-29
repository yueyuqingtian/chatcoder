"""协作工作区接口（plan-20261213-collab-overhaul：会话内模型切换、成员管理、上下文重置、置顶/删除与并行对照）。"""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.persistence.database import get_db, run_write_locked
from app.persistence.models.collaboration import Room, Round
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.services.collaboration import accounts, catalog, native, orchestrator, runtime
from app.services.collaboration import resources as collab_resources
from app.services.collaboration.agy_progress import past_progress
from app.services.collaboration.job import now

router = APIRouter(prefix="/collaboration")
Agent = Literal["codex", "antigravity", "chatcoder"]
Provider = Literal["codex", "antigravity"]
Mode = Literal["relay", "parallel", "orchestrated"]
ResumeStrategy = Literal["new_session_summary", "resume_original"]
database = Depends(get_db)


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Member(Body):
    agent: Agent
    model: str = Field(min_length=1, max_length=160)
    effort: str = Field(default="", max_length=32)
    roles: list[str] = Field(default_factory=list, max_length=16)


class RolesConfigIn(Body):
    planner_agent: Agent | None = None
    role_owners: dict[str, Agent] = Field(default_factory=dict)
    auto_review: bool = True
    max_rework_rounds: int = Field(default=1, ge=0, le=3)


class Create(Body):
    project: int
    title: str = Field(default="", max_length=120)
    members: list[Member] = Field(min_length=1, max_length=3)
    default_mode: Mode | None = None
    roles_config: RolesConfigIn | None = None


class Edit(Body):
    title: str | None = Field(default=None, min_length=1, max_length=120)
    archived: bool | None = None
    pinned: bool | None = None
    default_mode: Mode | None = None
    roles_config: RolesConfigIn | None = None
    # 缺省保留旧客户端从 member.roles 补缺的行为。仅显式布尔值允许全量替换。
    replace_role_owners: bool = Field(default=False, strict=True)
    add: list[Member] = Field(default_factory=list, max_length=2)
    update: list[Member] = Field(default_factory=list, max_length=3)
    order: list[Agent] | None = None
    remove: list[Agent] = Field(default_factory=list, max_length=2)
    reset_contexts: list[str] = Field(default_factory=list, max_length=4)


class UploadRef(Body):
    file_id: str = Field(pattern=r"^[0-9a-f]{16}$")
    filename: str = Field(min_length=1, max_length=255)


class ExtensionRef(Body):
    kind: Literal["skill", "mcp"]
    name: str = Field(min_length=1, max_length=120)
    agents: list[Agent] = Field(min_length=1, max_length=3)


class SessionRef(Body):
    kind: Literal["chat", "collaboration"]
    id: int = Field(ge=1)
    title: str = Field(default="", max_length=200)


class Send(Body):
    prompt: str = Field(min_length=1, max_length=40000)
    attachments: list[UploadRef] = Field(default_factory=list, max_length=64)
    extensions: list[ExtensionRef] = Field(default_factory=list, max_length=7)
    project_paths: list[str] = Field(default_factory=list, max_length=64)
    session_refs: list[SessionRef] = Field(default_factory=list, max_length=8)
    targets: list[Agent] = Field(default_factory=list, max_length=3)
    mode: Mode | None = None


class Answer(Body):
    id: str
    approved: bool
    answers: dict | None = None


class AccountLoginStart(Body):
    provider: Provider
    method: Literal["browser", "no_browser", "chatgpt", "device", "api_key"] = "browser"
    api_key: str = Field(default="", max_length=400)
    label: str = Field(default="", max_length=120)
    activate: bool = False


class AccountLoginComplete(Body):
    code: str = Field(min_length=1, max_length=2000)


class AccountRename(Body):
    label: str = Field(min_length=1, max_length=120)


class SwitchResumeIn(Body):
    agent: Provider
    account_id: int = Field(ge=1)
    strategy: ResumeStrategy = "new_session_summary"
    prompt_override: str = Field(default="", max_length=40000)
    round_id: int | None = None


class RoleCreate(Body):
    key: str | None = Field(default=None, max_length=48)
    name: str = Field(min_length=1, max_length=60)
    description: str = Field(default="", max_length=240)
    responsibilities: str = Field(default="", max_length=1200)
    system_prompt: str = Field(default="", max_length=4000)
    color: str = Field(default="neutral", max_length=24)
    can_plan: bool = False


class RoleUpdate(Body):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=240)
    responsibilities: str | None = Field(default=None, max_length=1200)
    system_prompt: str | None = Field(default=None, max_length=4000)
    color: str | None = Field(default=None, max_length=24)
    can_plan: bool | None = None


@router.get("/resources")
async def resources(db: AsyncSession = database):
    return await collab_resources.catalog_items(db)


@router.get("/session-candidates")
async def session_candidates(
    room_id: int | None = None,
    project_id: int | None = None,
    all_projects: bool = False,
    query: str = "",
    include_archived: bool = False,
    limit: int = Query(30, ge=1, le=60),
    db: AsyncSession = database,
):
    return await collab_resources.list_session_candidates(
        db,
        current_room_id=room_id,
        project_id=project_id,
        all_projects=all_projects,
        query=query,
        include_archived=include_archived,
        limit=limit,
    )


# ── 多账号额度、登录与切换接口 ──────────────────────────────────────────

@router.get("/accounts")
async def list_accounts(provider: Provider | None = None, refresh: bool = False, snapshot: bool = False):
    if snapshot:
        if refresh:
            raise HTTPException(422, "快照和刷新不可同时请求")
        from app.services.collaboration.account_snapshot import list_saved
        return await list_saved(provider)
    return await accounts.list_accounts(provider=provider, refresh=refresh)


@router.post("/accounts/login/start")
async def start_account_login(body: AccountLoginStart):
    return await accounts.start_login(
        body.provider,
        method=body.method,
        api_key=body.api_key,
        label=body.label,
        activate=body.activate,
    )


@router.get("/accounts/login/{login_id}")
async def account_login_status(login_id: str):
    return accounts.get_login_status(login_id)


@router.post("/accounts/login/{login_id}/complete")
async def complete_account_login(login_id: str, body: AccountLoginComplete):
    return await accounts.complete_login(login_id, body.code)


@router.post("/accounts/login/{login_id}/cancel")
async def cancel_account_login(login_id: str):
    return await accounts.cancel_login(login_id)


@router.post("/accounts/{account_id}/refresh")
async def refresh_account(account_id: int):
    return await accounts.refresh_account(account_id)


@router.post("/accounts/{account_id}/activate")
async def activate_account(account_id: int):
    return await accounts.activate_account(account_id)


@router.patch("/accounts/{account_id}")
async def rename_account(account_id: int, body: AccountRename):
    return await accounts.rename_account(account_id, body.label)


@router.delete("/accounts/{account_id}")
async def delete_account(account_id: int):
    return await accounts.delete_account(account_id)


# ── 角色注册表 CRUD ──────────────────────────────────────────────────────

@router.get("/roles")
async def list_roles():
    return await orchestrator.list_roles()


@router.post("/roles")
async def create_role(body: RoleCreate):
    return await orchestrator.create_role(body.model_dump())


@router.patch("/roles/{role_key}")
async def update_role(role_key: str, body: RoleUpdate):
    return await orchestrator.update_role(role_key, body.model_dump(exclude_unset=True))


@router.delete("/roles/{role_key}")
async def delete_role(role_key: str):
    return await orchestrator.delete_role(role_key)


@router.get("/agents/{agent}")
async def scan(agent: Agent, refresh: bool = False):
    return await catalog.discover(agent, refresh)


@router.get("/rooms")
async def rooms(db: AsyncSession = database):
    rows = await db.scalars(
        select(Room)
        .join(Project)
        .where(Project.archived.is_(False))
        .order_by(Room.pinned.desc(), Room.updated.desc(), Room.id.desc())
    )
    return [runtime.room_info(row) for row in rows]


@router.post("/rooms")
async def create(body: Create):
    members = await catalog.validate(body.members)
    # 保留客户端在 member 上附带的 roles
    roles_by_agent = {m.agent: list(m.roles) for m in body.members if m.roles}
    for item in members:
        if item["agent"] in roles_by_agent:
            item["roles"] = roles_by_agent[item["agent"]]
    mode = body.default_mode or getattr(settings, "collab_default_mode", "relay") or "relay"
    if mode not in ("relay", "parallel", "orchestrated"):
        mode = "relay"
    raw_roles_cfg = body.roles_config.model_dump() if body.roles_config else None

    def patch(db):
        project = db.get(Project, body.project)
        if not project or project.archived:
            raise HTTPException(404, "请先选择可用项目")
        role_map = orchestrator.roles_map_sync(db)
        norm_cfg, norm_members = orchestrator.normalize_roles_config(raw_roles_cfg, members, role_map)
        room = Room(
            title=body.title,
            project_id=body.project,
            members=norm_members,
            contexts={},
            updated=now(),
            pinned=False,
            default_mode=mode,
            roles_config=norm_cfg,
        )
        db.add(room)
        db.flush()
        info = runtime.room_info(room)
        db.commit()
        return info

    info = await run_write_locked(patch, label="collaboration.create")
    runtime.push_global({"event": "rooms.changed", "payload": {"room_id": info["id"]}})
    return info


@router.patch("/rooms/{room_id}")
async def edit(room_id: int, body: Edit):
    if body.replace_role_owners:
        if body.roles_config is None or "role_owners" not in body.roles_config.model_fields_set:
            raise HTTPException(422, "替换角色时需明确提交 role_owners")
        if runtime.room_queues.get(room_id):
            raise HTTPException(409, "请先清理排队消息")
    extra = await catalog.validate(body.add) if body.add else []
    updated = await catalog.validate(body.update) if body.update else []
    extra_roles = {m.agent: list(m.roles) for m in body.add if m.roles}
    updated_roles = {m.agent: list(m.roles) for m in body.update if m.roles}
    raw_roles_cfg = body.roles_config.model_dump() if body.roles_config is not None else None

    def patch(db):
        room = db.get(Room, room_id)
        if not room:
            raise HTTPException(404, "找不到会话")
        structural = bool(
            extra or updated or body.order is not None or body.remove
            or body.reset_contexts or body.archived or body.replace_role_owners
        )
        if structural and (
            room_id in runtime.active
            or db.scalar(select(Round.id).where(Round.room_id == room_id, Round.running.is_(True)))
        ):
            raise HTTPException(409, "请先等待本轮完成")
        members = [dict(m) for m in room.members]
        contexts = dict(room.contexts or {})
        if extra:
            for item in extra:
                if item["agent"] in extra_roles:
                    item["roles"] = extra_roles[item["agent"]]
            merged = members + extra
            if len(set(m["agent"] for m in merged)) != len(merged):
                raise HTTPException(422, "每个软件只能选择一个模型")
            members = merged
        if updated:
            by_agent = {m["agent"]: m for m in updated}
            existing_agents = {m["agent"] for m in members}
            if not set(by_agent) <= existing_agents:
                raise HTTPException(422, "要更新的成员不在当前会话中")
            next_members = []
            for m in members:
                if m["agent"] in by_agent:
                    nm = dict(by_agent[m["agent"]])
                    nm["roles"] = updated_roles.get(m["agent"], m.get("roles", []))
                    next_members.append(nm)
                else:
                    next_members.append(m)
            members = next_members
        if body.remove:
            rem = set(body.remove)
            kept = [m for m in members if m["agent"] not in rem]
            if not kept:
                raise HTTPException(422, "会话至少保留一位成员")
            members = kept
            for a in rem:
                contexts.pop(a, None)
        if body.order is not None:
            by_agent = {m["agent"]: m for m in members}
            if len(body.order) != len(members) or set(body.order) != set(by_agent):
                raise HTTPException(422, "成员排序列表无效")
            members = [by_agent[a] for a in body.order]
        if body.reset_contexts:
            if "*" in body.reset_contexts:
                contexts.clear()
            else:
                for a in body.reset_contexts:
                    contexts.pop(a, None)
        role_map = orchestrator.roles_map_sync(db)
        cfg_source = raw_roles_cfg if raw_roles_cfg is not None else getattr(room, "roles_config", None)
        if body.replace_role_owners:
            # 编辑器提交的是最终完整映射。旧角色不能从 members 反向填回。
            owners = cfg_source["role_owners"]
            planner = cfg_source.get("planner_agent")
            present = {m["agent"] for m in members}
            if any(k not in role_map or v not in present for k, v in owners.items()):
                raise HTTPException(422, "角色或成员已变更，请重新选择")
            if planner is not None and (
                planner not in present or owners.get("planner", planner) != planner
            ):
                raise HTTPException(422, "规划负责人无效或不一致")
            members = [dict(m, roles=[]) for m in members]
        norm_cfg, norm_members = orchestrator.normalize_roles_config(cfg_source, members, role_map)
        room.members = norm_members
        room.roles_config = norm_cfg
        room.contexts = contexts
        if body.title is not None:
            room.title = body.title
        if body.archived is not None:
            room.archived = body.archived
        if body.pinned is not None:
            room.pinned = body.pinned
        if body.default_mode is not None:
            room.default_mode = body.default_mode
        room.updated = now()
        info = runtime.room_info(room)
        db.commit()
        return info

    info = await run_write_locked(patch, label="collaboration.edit")
    if body.archived:
        runtime.clear_queue(room_id)
    runtime.push_room(room_id, {"event": "room.updated", "payload": info})
    runtime.push_global({"event": "rooms.changed", "payload": {"room_id": room_id}})
    return info


@router.delete("/rooms/{room_id}")
async def remove_room(room_id: int):
    from app.services import session_service

    def patch(db):
        room = db.get(Room, room_id)
        if not room:
            raise HTTPException(404, "找不到会话")
        if room_id in runtime.active or db.scalar(
            select(Round.id).where(Round.room_id == room_id, Round.running.is_(True))
        ):
            raise HTTPException(409, "请先停止运行中的协作会话")
        db.execute(
            delete(Session).where(Session.side_kind == "bot", Session.side_parent_id == -room_id)
        )
        attachments = session_service.collect_room_attachments(db, [room_id])
        db.execute(delete(Round).where(Round.room_id == room_id))
        db.delete(room)
        db.commit()
        return attachments

    attachments = await run_write_locked(patch, label="collaboration.delete")
    attachments |= runtime.clear_queue(room_id)
    await session_service.remove_orphan_uploads(attachments)
    runtime.push_global(
        {"event": "rooms.changed", "payload": {"room_id": room_id, "deleted": True}}
    )
    return True


@router.get("/rooms/{room_id}/handoff")
async def handoff(room_id: int, db: AsyncSession = database):
    room = await db.get(Room, room_id)
    if not room:
        raise HTTPException(404, "找不到会话")
    rows = list(
        await db.scalars(
            select(Round).where(Round.room_id == room_id).order_by(Round.id.desc()).limit(10)
        )
    )
    return runtime.handoff_summary(room, rows)


@router.get("/rooms/{room_id}/outline")
async def outline(room_id: int, db: AsyncSession = database):
    if not await db.get(Room, room_id):
        raise HTTPException(404, "找不到会话")
    # 只读定位条需要的用户消息，不加载协作成员的大型工具和思考快照。
    rows = await db.execute(
        select(Round.id, func.substr(Round.prompt, 1, 500), Round.started, Round.resources)
        .where(Round.room_id == room_id)
        .order_by(Round.id)
    )
    return [dict(id=rid, prompt=prompt, started=started, resources=resources) for rid, prompt, started, resources in rows]


@router.get("/rooms/{room_id}")
async def history(
    room_id: int,
    before: int | None = None,
    after: int | None = None,
    limit: int = Query(20, ge=1, le=50),
    db: AsyncSession = database,
):
    run = runtime.active.get(room_id)
    if run and after == run.row_id and not before:
        return dict(more=False, rounds=[run.snapshot()], queue=runtime.queue_info(room_id))
    room = await db.get(Room, room_id)
    if not room:
        raise HTTPException(404, "找不到会话")
    stmt = select(Round).where(Round.room_id == room_id)
    if before:
        stmt = stmt.where(Round.id < before)
    if after:
        stmt = stmt.where(Round.id >= after)
    rows = list(await db.scalars(stmt.order_by(Round.id.desc()).limit(limit + 1)))
    run = runtime.active.get(room_id)
    rounds = [
        run.snapshot() if run and run.row_id == row.id else runtime.round_info(row)
        for row in reversed(rows[:limit])
    ]
    await native.with_native_history(db, room, rounds)
    past_progress(rounds)
    return dict(more=len(rows) > limit, rounds=rounds, queue=runtime.queue_info(room_id))


@router.post("/rooms/{room_id}/send")
async def send(room_id: int, body: Send):
    return await runtime.send(room_id, body)


@router.post("/rooms/{room_id}/queue")
async def queue_send(room_id: int, body: Send):
    return await runtime.enqueue(room_id, body)


@router.delete("/rooms/{room_id}/queue/{item_id}")
async def queue_remove(room_id: int, item_id: str):
    return runtime.remove_queued(room_id, item_id)


@router.post("/rooms/{room_id}/queue/{item_id}/flush")
async def queue_flush(room_id: int, item_id: str):
    return await runtime.flush_queued(room_id, item_id)


@router.post("/rooms/{room_id}/stop")
async def stop(room_id: int, round_id: int | None = None):
    run = runtime.active.get(room_id)
    if run and (round_id is None or run.row_id == round_id):
        run.flush_next = None
        run.stop()
    return True


@router.get("/rooms/{room_id}/resume-preview")
async def resume_preview(
    room_id: int,
    agent: Provider,
    round_id: int | None = None,
    db: AsyncSession = database,
):
    room = await db.get(Room, room_id)
    if not room:
        raise HTTPException(404, "找不到会话")
    rows = list(
        await db.scalars(
            select(Round).where(Round.room_id == room_id).order_by(Round.id.desc()).limit(6)
        )
    )
    return accounts.build_resume_summary(room, rows, agent, round_id=round_id)


@router.post("/rooms/{room_id}/switch-resume")
async def switch_resume(room_id: int, body: SwitchResumeIn):
    return await runtime.switch_and_resume(
        room_id,
        agent=body.agent,
        account_id=body.account_id,
        strategy=body.strategy,
        prompt_override=body.prompt_override,
        round_id=body.round_id,
    )


@router.post("/rooms/{room_id}/answer")
async def answer(room_id: int, body: Answer):
    run = runtime.active.get(room_id)
    if not run:
        raise HTTPException(409, "本轮已结束")
    run.resolve(body)
    return True
