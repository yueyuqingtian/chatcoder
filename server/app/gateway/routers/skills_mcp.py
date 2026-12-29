"""技能（Skills）、MCP Server 与技能仓库路由。"""
import json
import os
import uuid
from pathlib import Path

from anyio import CapacityLimiter, create_task_group, to_thread
from anyio.lowlevel import RunVar
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.user_config_io import config_transaction, run_config_io, write_config
from app.persistence.database import get_db
from app.services import skill_service

router = APIRouter()
from app.services.mcp_scan import scan_local_mcp
from app.orchestration.skill_scanner import clone_skill_repo, list_repo_skills, parse_skill_markdown

# 技能仓库配置持久化到用户 config.json
_REPO_CFG_PATH = Path(
    os.environ.get("CHATCODER_USER_CONFIG", str(Path.home() / ".chatcoder" / "config.json"))
)
_REPO_ROOT = Path(os.environ.get("CHATCODER_SKILL_REPO_DIR", str(Path.home() / ".chatcoder" / "skill-repos")))


def _load_repos() -> list[dict]:
    try:
        if _REPO_CFG_PATH.exists():
            data = json.loads(_REPO_CFG_PATH.read_text(encoding="utf-8"))
            repos = data.get("skill_repos", [])
            return repos if isinstance(repos, list) else []
    except (OSError, json.JSONDecodeError):
        pass
    return []


def _save_repos(repos: list[dict]) -> None:
    data = json.loads(_REPO_CFG_PATH.read_text(encoding="utf-8")) if _REPO_CFG_PATH.exists() else {}
    data["skill_repos"] = repos
    write_config(_REPO_CFG_PATH, data)


def _add_repo(repo: dict) -> None:
    with config_transaction(_REPO_CFG_PATH):
        repos = _load_repos()
        if any(item.get("url") == repo["url"] for item in repos):
            raise HTTPException(400, "该仓库已添加")
        _save_repos([*repos, repo])


def _remove_repo(repo_id: str) -> None:
    with config_transaction(_REPO_CFG_PATH):
        _save_repos([item for item in _load_repos() if item.get("id") != repo_id])


def skill_to_dict(s) -> dict:
    return {
        "id": s.id, "name": s.name, "display_name": s.display_name,
        "description": s.description, "source": s.source, "path": s.path,
        "content": s.content, "trigger": s.trigger, "tools": s.tools,
        "tags": s.tags, "is_active": s.is_active, "auto_load": s.auto_load,
        # plan-284-1450：已安装列表复用市场图标（安装时写入 meta）
        "meta": s.meta,
    }


def mcp_to_dict(m) -> dict:
    return {
        "id": m.id, "name": m.name, "display_name": m.display_name,
        "description": m.description, "source": m.source, "transport": m.transport,
        "command": m.command, "args": m.args, "env": m.env, "url": m.url,
        "tools": m.tools, "is_active": m.is_active,
        "meta": m.meta,
    }


class SkillCreate(BaseModel):
    name: str
    display_name: str | None = None
    description: str | None = None
    content: str | None = None
    source: str = "manual"
    trigger: str | None = None
    tools: list[str] | None = None
    tags: list[str] | None = None
    # plan-537-2262 S1：默认必须为 True，与 service 层 create_skill 保持一致。
    # 注入条件是 is_active 为真且 auto_load 不为 False，默认 False 会让新建即启用的技能
    # 在列表里显示「已启用」却永远不进上下文，用户无法从界面看出差异。
    auto_load: bool = True


class SkillUpdate(BaseModel):
    display_name: str | None = None
    description: str | None = None
    content: str | None = None
    trigger: str | None = None
    tools: list[str] | None = None
    tags: list[str] | None = None
    is_active: bool | None = None
    auto_load: bool | None = None


class McpCreate(BaseModel):
    name: str
    display_name: str | None = None
    description: str | None = None
    source: str = "manual"
    transport: str = "stdio"
    command: str | None = None
    args: list[str] | None = None
    env: dict[str, str] | None = None
    url: str | None = None
    is_active: bool = True
    path: str | None = None


class McpUpdate(BaseModel):
    display_name: str | None = None
    description: str | None = None
    transport: str | None = None
    command: str | None = None
    args: list[str] | None = None
    env: dict[str, str] | None = None
    url: str | None = None
    is_active: bool | None = None


async def _catalog_summary(db: AsyncSession, model, source: str | None, extra, item_id: int | None = None) -> list[dict]:
    """轻量列表只查导航需要的列；不读取环境、命令、工具全文或链接文件。"""
    from sqlalchemy import func, select
    query = select(model.id, model.name, model.display_name, model.description,
                   model.source, model.is_active, extra,
                   func.json_extract(model.meta, "$.market_icon_url").label("_icon")
                   ).order_by(model.source, model.name)
    if source:
        query = query.where(model.source == source)
    if item_id is not None:
        query = query.where(model.id == item_id)
    result = []
    for row in (await db.execute(query)).mappings():
        item = dict(row)
        icon = item.pop("_icon")
        item["meta"] = {"market_icon_url": icon} if isinstance(icon, str) else None
        result.append(item)
    return result


_LINK_READS = RunVar[CapacityLimiter]("skill_link_reads")


def _read_linked_skills(entries):
    # 保留旧的每次重读、文件缺失与 UTF-8 容错；仅处理本次查询已投影的响应字典。
    for item in entries:
        if not item["content"] and item["path"]:
            path = Path(item["path"])
            try:
                if path.is_file():
                    item["content"] = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                pass


async def _load_linked_skills(entries):
    links = [item for item in entries if not item["content"] and item["path"]]
    if not links:
        return
    # 限流器归属当前事件循环。多请求合计最多四项并行，不为每个文件生成任务。
    limiter = _LINK_READS.get(None)
    if limiter is None:
        limiter = CapacityLimiter(4)
        _LINK_READS.set(limiter)

    async def read_group(batch):
        await to_thread.run_sync(_read_linked_skills, batch, limiter=limiter)

    if len(links) < 8:
        await read_group(links)
        return
    # 各组只写自己的字典，不拼接、不改变源列表顺序。
    async with create_task_group() as tasks:
        for offset in range(4):
            tasks.start_soon(read_group, links[offset::4])


async def _catalog_view(db, *, skills, summary, source, item_id):
    """只读列表与明细，按已有公开字段查询；绝不在磁盘读取期间占用本请求的连接。"""
    from sqlalchemy import select
    from app.persistence.models.skill import McpServer, Skill

    model = Skill if skills else McpServer
    convert = skill_to_dict if skills else mcp_to_dict
    owned = not db.in_transaction()
    try:
        if summary:
            extra = Skill.auto_load if skills else McpServer.transport
            return await _catalog_summary(db, model, source, extra, item_id)
        if not owned:
            # 保留已有事务及 identity map 中尚未刷盘的模型。
            if item_id is not None:
                get = skill_service.get_skill if skills else skill_service.get_mcp_server
                one = await get(db, item_id)
                return [convert(one)] if one is not None and (not source or one.source == source) else []
            listing = skill_service.list_skills if skills else skill_service.list_mcp_servers
            return [convert(row) for row in await listing(db, source)]
        if skills:
            fields = (Skill.path, Skill.content, Skill.trigger, Skill.tags, Skill.auto_load)
        else:
            fields = (McpServer.transport, McpServer.command, McpServer.args, McpServer.env, McpServer.url)
        stmt = select(model.id, model.name, model.display_name, model.description, model.source,
                      model.tools, model.is_active, model.meta, *fields)
        if item_id is not None:
            stmt = stmt.where(model.id == item_id)
        else:
            stmt = stmt.order_by(model.source, model.name)
        if source:
            stmt = stmt.where(model.source == source)
        return [convert(row) for row in await db.execute(stmt)]
    finally:
        if owned:
            await db.close()


@router.get("/skills", response_model=list[dict])
async def list_skills(source: str | None = None, db: AsyncSession = Depends(get_db), summary: bool = False, id: int | None = None):
    out = await _catalog_view(db, skills=True, summary=summary, source=source, item_id=id)
    if not summary:
        await _load_linked_skills(out)
    return out


@router.post("/skills", response_model=dict)
async def create_skill(body: SkillCreate, db: AsyncSession = Depends(get_db)):
    sid = await skill_service.create_skill(
        db, name=body.name, display_name=body.display_name,
        description=body.description, content=body.content, source=body.source,
        trigger=body.trigger, tools=body.tools, tags=body.tags, auto_load=body.auto_load,
    )
    skill = await skill_service.get_skill(db, sid)  # async 只读
    return skill_to_dict(skill)


@router.patch("/skills/{skill_id}", response_model=dict)
async def update_skill(skill_id: int, body: SkillUpdate, db: AsyncSession = Depends(get_db)):
    ok = await skill_service.update_skill(
        db, skill_id,
        display_name=body.display_name, description=body.description,
        content=body.content, trigger=body.trigger, tools=body.tools,
        tags=body.tags, is_active=body.is_active, auto_load=body.auto_load,
    )
    if not ok:
        raise HTTPException(404, "skill not found")
    skill = await skill_service.get_skill(db, skill_id)  # async 只读
    return skill_to_dict(skill)


@router.delete("/skills/{skill_id}", response_model=dict)
async def delete_skill(skill_id: int, db: AsyncSession = Depends(get_db)):
    ok = await skill_service.delete_skill(db, skill_id)
    if not ok:
        raise HTTPException(404, "skill not found")
    return {"ok": True}


@router.get("/mcp-servers", response_model=list[dict])
async def list_mcp(source: str | None = None, db: AsyncSession = Depends(get_db), summary: bool = False, id: int | None = None):
    return await _catalog_view(db, skills=False, summary=summary, source=source, item_id=id)


@router.post("/mcp-servers", response_model=dict)
async def create_mcp(body: McpCreate, db: AsyncSession = Depends(get_db)):
    sid = await skill_service.create_mcp_server(
        db, name=body.name, display_name=body.display_name,
        description=body.description, source=body.source, transport=body.transport,
        command=body.command, args=body.args, env=body.env, url=body.url,
        is_active=body.is_active, path=body.path,
        # v6.5: 导入（is_active=false）不阻塞握手；仅手动创建并直接启用时才拉取工具列表
        fetch_tools=body.is_active,
    )
    server = await skill_service.get_mcp_server(db, sid)  # async 只读
    return mcp_to_dict(server)


@router.patch("/mcp-servers/{server_id}", response_model=dict)
async def update_mcp(
    server_id: int, body: McpUpdate,
    workspace: str | None = None, db: AsyncSession = Depends(get_db),
):
    """更新 MCP Server。plan-234-1171 R1: workspace 透传给「启用时自动拉取工具清单」路径。"""
    ok = await skill_service.update_mcp_server(
        db, server_id,
        display_name=body.display_name, description=body.description,
        transport=body.transport, command=body.command, args=body.args,
        env=body.env, url=body.url, is_active=body.is_active,
        workspace=workspace,
    )
    if not ok:
        raise HTTPException(404, "mcp server not found")
    server = await skill_service.get_mcp_server(db, server_id)  # async 只读
    return mcp_to_dict(server)


@router.delete("/mcp-servers/{server_id}", response_model=dict)
async def delete_mcp(server_id: int, db: AsyncSession = Depends(get_db)):
    try:
        ok = await skill_service.delete_mcp_server(db, server_id)
    except skill_service.BuiltinMcpDeleteError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not ok:
        raise HTTPException(404, "mcp server not found")
    return {"ok": True}


@router.post("/mcp-servers/{server_id}/refresh-tools", response_model=dict)
async def refresh_mcp_tools(
    server_id: int, workspace: str | None = None, db: AsyncSession = Depends(get_db),
):
    """plan-230-1144 M1.3: 手动刷新该 MCP Server 的工具清单（initialize + tools/list 握手）。

    返回 {"ok", "count", "tools"}。握手失败（命令不存在/超时）返回 400 并附原因，
    前端据此显示健康状态，不再静默失败。

    plan-234-1171 R1: 修复签名错误——此前按 `fetch_mcp_tools(srv)` 单参调用，
    而定义为 `(command, args, env, root_path=None)`，TypeError 被下方 except 包成
    400「MCP 握手失败: fetch_mcp_tools() missing 2 required positional arguments」。
    同时补齐 root_path（项目工作区根）：codegraph 的 args 含 ${workspaceFolder}，
    且依赖 rootUri 定位项目，两者此前均缺失导致握手必然失败。
    """
    from app.core.config import settings

    srv = await skill_service.get_mcp_server(db, server_id)
    if srv is None:
        raise HTTPException(404, "mcp server not found")
    if not (srv.command or srv.url):
        raise HTTPException(400, "该服务器未配置 command 或 url，无法握手")

    # root_path 必须是项目工作区根，不能用 srv.path（那是原始 MCP 配置文件路径）。
    root_path = workspace or settings.workspace_root

    from app.orchestration.skill_scanner import fetch_mcp_tools
    # plan-20261216：握手可能耗时数十秒，不能占用读连接；关闭后也会丢弃旧身份映射。
    command, args, env, row_type = srv.command or "", srv.args or [], srv.env or {}, type(srv)
    await db.close()
    try:
        tools = await fetch_mcp_tools(
            command, args, env, root_path=root_path,
        )
    except Exception as e:
        raise HTTPException(400, f"MCP 握手失败: {e}") from e
    if not tools:
        raise HTTPException(400, "未获取到工具清单（命令可能不存在、超时或协议不兼容）")

    from app.persistence.database import run_write_locked

    def patch(s):
        row = s.get(row_type, server_id)
        if row is None:
            raise HTTPException(404, "mcp server not found")
        if ((row.command or ""), (row.args or []), (row.env or {})) != (command, args, env):
            raise HTTPException(409, "握手期间配置已变化，请重新刷新")
        row.tools = tools
        # plan-59-286：刷新成功即清掉此前的失败状态，
        # 否则「启用时握手失败」的提示会一直挂在界面上。
        row.meta = {**(row.meta or {}), "tools_status": {"ok": True, "count": len(tools)}}
        s.commit()

    await run_write_locked(patch, label=f"mcp.refresh_tools.{server_id}")
    refreshed = await skill_service.get_mcp_server(db, server_id)
    return {"ok": True, "count": len(tools), "server": mcp_to_dict(refreshed)}


@router.post("/mcp-servers/scan", response_model=list[dict])
async def scan_mcp_servers():
    """扫描本机常见 MCP 客户端配置，返回候选 server 列表（不落库）。"""
    return await scan_local_mcp()


# ── 技能自动扫描（发现外部工具的 skills 目录并同步入库）──

async def _fallback_workspace(db: AsyncSession) -> str | None:
    """无显式 workspace 时的兜底：取最近使用的项目路径。

    与 diagnostics._fallback_workspace 同源语义（置顶/最近更新优先），
    仅用于「用户没传当前项目」时仍能扫到项目级 `.claude/skills` 等目录。
    """
    from app.services import project_service

    try:
        projects = await project_service.list_projects(db)
        if projects:
            return getattr(projects[0], "path", None) or None
    except Exception:  # noqa: BLE001
        return None
    return None


@router.post("/skills/scan", response_model=dict)
async def scan_skills(
    workspace: str | None = None, db: AsyncSession = Depends(get_db),
):
    """扫描外部工具（Codex/CodeBuddy/Claude/Qoder/Trae）的技能目录并同步入库。

    覆盖两种安装形态：`skills/*.md` 与 `skills/<name>/SKILL.md`（skills CLI、
    Claude/Codex 原生安装形态）。返回新增/更新/未变计数。
    """
    ws = workspace or await _fallback_workspace(db)
    return await skill_service.sync_scanned_skills(db, ws)


# ── 本地技能导入（v1.1：选择本地目录/md 文件导入）──

class SkillImportLocal(BaseModel):
    path: str
    mode: str = "copy"  # copy=内容入库 | link=只存路径（list 时实时读取）


@router.post("/skills/import-local", response_model=dict)
async def import_local_skill(body: SkillImportLocal, db: AsyncSession = Depends(get_db)):
    """从本地目录或 md 文件导入技能。

    目录规则（对齐 pi agent loadSkillsFromDir）：
    - 目录含 SKILL.md → 视为单个技能根；
    - 否则导入目录下直接的 *.md（每个文件一个技能）；
    - 再递归子目录找 SKILL.md。
    """
    p = Path(body.path).expanduser()
    if not p.exists():
        raise HTTPException(404, "路径不存在")

    targets: list[Path] = []
    if p.is_file():
        if p.suffix.lower() != ".md":
            raise HTTPException(400, "仅支持 .md 文件")
        targets = [p]
    else:
        skill_md = p / "SKILL.md"
        if skill_md.is_file():
            targets = [skill_md]
        else:
            targets = [f for f in p.iterdir() if f.is_file() and f.suffix.lower() == ".md"]
            for sub in p.iterdir():
                if sub.is_dir() and (sub / "SKILL.md").is_file():
                    targets.append(sub / "SKILL.md")
    if not targets:
        raise HTTPException(400, "该目录下未发现技能（需含 SKILL.md 或 *.md）")

    imported: list[str] = []
    skipped: list[str] = []
    for f in targets:
        meta, content = parse_skill_markdown(f)
        name = f.parent.name if f.name.lower() == "skill.md" else f.stem
        existing = await skill_service.get_skill_by_name(db, name)
        if existing is not None:
            skipped.append(name)  # 重名跳过，避免覆盖
            continue
        sid = await skill_service.create_skill(
            db, name=name,
            display_name=meta.get("display_name") or name.replace("_", " ").replace("-", " ").title(),
            description=meta.get("description") or "",
            content=None if body.mode == "link" else content,
            source="local", path=str(f.resolve()),
            trigger=meta.get("trigger"), tools=meta.get("tools"),
            is_active=True, auto_load=bool(meta.get("auto_load", True)),
        )
        imported.append(name)
    return {"ok": True, "imported": imported, "skipped": skipped, "count": len(imported)}


# ── 技能仓库（第15点：云端 git url 技能仓库）──

class SkillRepoCreate(BaseModel):
    url: str
    name: str | None = None


class SkillRepoImport(BaseModel):
    repo_id: str
    skill_name: str


@router.get("/skills/repos", response_model=list[dict])
async def list_skill_repos():
    """列出已配置的技能仓库。"""
    repos = await run_config_io(_load_repos)
    for r in repos:
        local = _REPO_ROOT / str(r["id"])
        r["synced"] = local.is_dir()
        r["skill_count"] = len(list_repo_skills(str(local))) if local.is_dir() else 0
    return repos


@router.post("/skills/repos", response_model=dict)
async def create_skill_repo(body: SkillRepoCreate):
    """添加技能仓库（git url）。"""
    repo = {
        "id": uuid.uuid4().hex[:12],
        "name": body.name or body.url.rstrip("/").split("/")[-1],
        "url": body.url,
    }
    await run_config_io(_add_repo, repo)
    return repo


@router.post("/skills/repos/{repo_id}/sync", response_model=dict)
async def sync_skill_repo(repo_id: str):
    """拉取仓库并列出其中的技能。"""
    repos = await run_config_io(_load_repos)
    repo = next((r for r in repos if r.get("id") == repo_id), None)
    if repo is None:
        raise HTTPException(404, "仓库不存在")
    local = _REPO_ROOT / repo_id
    res = await clone_skill_repo(repo["url"], str(local))
    if not res["ok"]:
        raise HTTPException(400, res["error"])
    skills = list_repo_skills(str(local))
    return {"repo": {**repo, "synced": True, "skill_count": len(skills)}, "skills": skills}


@router.post("/skills/repos/import", response_model=dict)
async def import_repo_skill(body: SkillRepoImport, db: AsyncSession = Depends(get_db)):
    """导入仓库中的某个技能到本地技能库并启用。"""
    local = _REPO_ROOT / body.repo_id
    if not local.is_dir():
        raise HTTPException(404, "仓库未同步")
    skills = list_repo_skills(str(local))
    target = next((s for s in skills if s["name"] == body.skill_name), None)
    if target is None:
        raise HTTPException(404, "技能不存在")
    existing = await skill_service.get_skill_by_name(db, target["name"])
    if existing is not None:
        raise HTTPException(400, f"技能 {target['name']} 已存在")
    sid = await skill_service.create_skill(
        db, name=target["name"], display_name=target["display_name"],
        description=target["description"], content=target["content"],
        source="repo", path=target["path"], trigger=target["trigger"],
        tools=target["tools"], is_active=True, auto_load=True,
    )
    return {"ok": True, "id": sid}


@router.delete("/skills/repos/{repo_id}", response_model=dict)
async def delete_skill_repo(repo_id: str):
    """删除技能仓库配置及本地缓存。"""
    await run_config_io(_remove_repo, repo_id)
    local = _REPO_ROOT / repo_id
    try:
        import shutil
        if local.is_dir():
            shutil.rmtree(str(local), ignore_errors=True)
    except Exception:
        pass
    return {"ok": True}
