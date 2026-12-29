"""项目（工作目录）路由；plan-282-1441（#5）追加工作树管理端点。"""
from contextlib import suppress
from pathlib import Path
import re
import subprocess
import threading
from typing import Literal
from starlette.concurrency import run_in_threadpool
from app.gateway.api_groups import LiteralPrefixRouter
from app.services.preview_service import (
    DEFAULT_IGNORED_DIRS,
    TEXT_LIMIT,
    decode_text,
    is_hidden_entry,
    safe_project_path,
)
from fastapi import Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import bindparam, case, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.ripgrep_env import locate_ripgrep
from app.gateway.schemas import ProjectCreate, ProjectOut, ProjectUpdate
from app.orchestration.rules_loader import scan_rules_docs
from app.persistence.database import get_db
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.services import file_ops_service, project_service, worktree_service

router = LiteralPrefixRouter(prefix="/projects", tags=["projects"])


@router.post("", response_model=ProjectOut)
async def create_project(body: ProjectCreate, db: AsyncSession = Depends(get_db)):
    try:
        pid = await project_service.create_project(
            db, path=body.path, name=body.name,
            rules_docs=body.rules_docs, auto_scan_rules=body.auto_scan_rules,
            icon=body.icon, color=body.color,
        )
        project = await project_service.get_project(db, pid)  # async 只读
        return project
    except ValueError as e:
        raise HTTPException(400, str(e))
    except project_service.ProjectArchivedError as e:
        # plan-278-1391: 同路径项目已归档 → 409 + 结构化信息，前端提示「恢复并打开」，
        # 不再让 UNIQUE 约束冲突冒泡成 500。
        raise HTTPException(409, detail={
            "code": "project_archived",
            "message": "该项目已归档，是否恢复并打开？",
            "project_id": e.project_id,
            "name": e.name,
            "path": e.path,
        })


@router.get("", response_model=list[ProjectOut])
async def list_projects(include_archived: bool = False, db: AsyncSession = Depends(get_db)):
    """项目列表；include_archived=true 时返回含归档项目（归档恢复面板用）。"""
    return await project_service.list_projects(db, include_archived=include_archived)


@router.get("/{project_id}", response_model=ProjectOut)
async def get_project(project_id: int, db: AsyncSession = Depends(get_db)):
    project = await project_service.get_project(db, project_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return project


@router.patch("/{project_id}", response_model=ProjectOut)
async def update_project(project_id: int, body: ProjectUpdate, db: AsyncSession = Depends(get_db)):
    ok = await project_service.update_project(
        db, project_id,
        name=body.name, rules_docs=body.rules_docs, auto_scan_rules=body.auto_scan_rules,
        pinned=body.pinned, archived=body.archived, icon=body.icon, color=body.color,
    )
    if ok is None:
        raise HTTPException(404, "项目不存在")
    project = await project_service.get_project(db, project_id)
    return project


@router.delete("/{project_id}", response_model=dict)
async def delete_project(project_id: int, db: AsyncSession = Depends(get_db)):
    """永久删除项目：级联其工作树子项目与名下全部会话（plan-20261014-fix4，原实现直接删行必报外键错误）。"""
    from app.services import archive_service

    if await project_service.get_project(db, project_id) is None:
        raise HTTPException(404, "项目不存在")
    return await archive_service.purge(project_ids=[project_id], session_ids=[])


@router.get("/{project_id}/scan-rules", response_model=list[str])
async def project_scan_rules(project_id: int, db: AsyncSession = Depends(get_db)):
    """扫描项目目录下的规范文档候选。"""
    project = await project_service.get_project(db, project_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return await scan_rules_docs(project.path)


# 只保留两种查询形状，绑定值随每个请求传入。禁止跨请求缓存会话工作树或文件结果。
_OWNER = Session.project_id == Project.id
_PROJECT_PATH = select(Project.path).where(Project.id == bindparam("view_pid"))
_SESSION_PATH = (
    select(Project.path, Session.id, _OWNER, case((_OWNER, Session.worktree_path)))
    .outerjoin(Session, Session.id == bindparam("view_sid"))
    .where(Project.id == bindparam("view_pid"))
)


async def _view_path(db: AsyncSession, project_id: int, session_id: int | None = None) -> str:
    """只读面板只需路径。会话归属通过后才取工作树；写路径仍独立校验。"""
    owned = not db.in_transaction()
    try:
        if session_id is None:
            path = await db.scalar(_PROJECT_PATH, {"view_pid": project_id})
            if path is None:
                raise HTTPException(404, "项目不存在")
            return path
        params = {"view_pid": project_id, "view_sid": session_id}
        row = (await db.execute(_SESSION_PATH, params)).one_or_none()
        if row is None:
            raise HTTPException(404, "项目不存在")
        path, found, belongs, worktree = row
        if found is None:
            raise HTTPException(404, "会话不存在")
        if not belongs:
            raise HTTPException(403, "会话不属于当前项目")
        return worktree or path
    finally:
        if owned:
            await db.close()


def _search_root(path: str) -> Path:
    root = Path(path).resolve()
    if not root.is_dir():
        raise HTTPException(404, "项目工作目录不存在")
    return root


@router.get("/{project_id}/stat", response_model=dict)
async def project_stat(project_id: int, path: str,
                       db: AsyncSession = Depends(get_db)):
    """问题2: 轻量文件存在性校验（不读内容），供消息内文件链接判断是否可点击。"""
    return await run_in_threadpool(_stat_at, await _view_path(db, project_id), path)


def _stat_at(root: str, path: str) -> dict:
    try:
        target = safe_project_path(Path(root), path)
    except HTTPException:
        return {"exists": False, "is_dir": False}
    return {"exists":target.exists(), "is_dir":target.is_dir()}



@router.get("/{project_id}/read-file", response_model=dict)
async def project_read_file(project_id: int, path: str,
                            db: AsyncSession = Depends(get_db)):
    """读取项目内文件（供右侧文件预览面板）。仅允许项目路径内。"""
    return await run_in_threadpool(_read_at, await _view_path(db, project_id), path)


def _read_at(root: str, path: str) -> dict:
    target = safe_project_path(Path(root), path)
    if not target.is_file():
        raise HTTPException(404, "文件不存在" if not target.is_dir() else "此路径是目录")
    size = target.stat().st_size
    with target.open("rb") as f:
        data = f.read(TEXT_LIMIT)
    content = decode_text(data, size > TEXT_LIMIT)
    return {"path":target.as_posix(), "content":content, "size":size,
            "truncated":size>TEXT_LIMIT, "language":target.suffix.lstrip(".").lower() or None}



@router.get("/{project_id}/tree", response_model=dict)
async def project_tree(
    project_id: int,
    depth: int = Query(2, ge=1, le=8),
    show_hidden: bool = Query(False),
    db: AsyncSession = Depends(get_db),
):
    """项目目录树（供右侧文件管理面板）。"""
    root = await _view_path(db, project_id)
    return await run_in_threadpool(_build_tree, root, max_depth=depth, show_hidden=show_hidden)


# 问题13: 文件搜索排除的常见忽略目录（与消息流工具一致）
_SEARCH_EXCLUDE_DIRS = set(DEFAULT_IGNORED_DIRS) | {".idea", ".vscode", "logs", "coverage"}


@router.get("/{project_id}/files/search", response_model=list[str])
async def project_file_search(
    project_id: int,
    q: str = "",
    limit: int = Query(100, ge=1, le=500),
    show_hidden: bool = Query(False),
    session_id: int | None = None,
    mode: Literal["path", "content"] = "path",
    extension: str = "",
    db: AsyncSession = Depends(get_db),
):
    """plan-771-3177：搜索当前会话工作目录，同时保留输入框原有按路径补全。"""
    path = await _view_path(db, project_id, session_id)
    workspace = await run_in_threadpool(_search_root, path)
    needle = q.strip()
    if not needle:
        return []
    if mode == "path":
        from app.core.workbench_reads import read
        return await read(_search_in_worker, workspace, needle, limit, show_hidden, mode, extension)
    return await _search_in_worker(workspace, needle, limit, show_hidden, mode, extension)


async def _search_in_worker(*args):
    return await run_in_threadpool(_search_project_files, *args)


def _search_project_rg(
    root: Path, needle: str, limit: int, show_hidden: bool, mode: str, suffix: str, rg_path: str,
) -> list[str] | None:
    """流式读取 rg 结果，达到数量上限立即回收进程；rg 不可用时返回 None。"""
    # rg 会拆分含换行符的查询；多行字面量继续使用原搜索逻辑。
    if mode == "content" and any(ch in needle for ch in "\r\n\0"):
        return None
    excluded = {".git", "node_modules", "__pycache__"} if show_hidden else _SEARCH_EXCLUDE_DIRS
    cmd = [rg_path, "--no-config", "--null", "--no-ignore", "--color", "never"]
    if show_hidden:
        cmd.append("--hidden")
    # plan-771-3177：保持文件选择器的原有过滤规则，不额外应用 Git 忽略规则。
    if suffix and re.fullmatch(r"[\w.+-]+", suffix):
        cmd.extend(("--iglob", f"*.{suffix}"))
    for name in sorted(excluded):
        cmd.extend(("--glob", f"!**/{name}/**"))
    if mode == "content":
        cmd.extend(("--files-with-matches", "--fixed-strings", "--ignore-case",
                    "--max-filesize", str(TEXT_LIMIT), "--", needle, "."))
    else:
        cmd.extend(("--files", "--", "."))

    try:
        proc = subprocess.Popen(
            cmd, cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, ValueError):
        return None
    expired = threading.Event()

    def stop() -> None:
        with suppress(OSError):
            proc.kill()

    def expire() -> None:
        expired.set()
        stop()

    watchdog = threading.Timer(5, expire)
    watchdog.daemon = True
    watchdog.start()
    files: list[str] = []
    folded = needle.casefold()
    pending = b""
    scanned = 0
    try:
        assert proc.stdout is not None
        while chunk := proc.stdout.read1(64 * 1024):
            *names, pending = (pending + chunk).split(b"\0")
            for raw in names:
                scanned += 1
                if scanned > 200_000 or expired.is_set():
                    return None if expired.is_set() else files
                try:
                    decoded = raw.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                # 不含分隔符的子串必须已在原始文件名中存在。负例先筛掉，再做原路径过滤。
                if mode == "path" and "/" not in folded and folded not in decoded.casefold():
                    continue
                path = Path(decoded)
                rel = path.as_posix()
                if (not path.parts or path.is_absolute() or ".." in path.parts
                        or any(part in excluded for part in path.parts[:-1])
                        or (not show_hidden and any(part.startswith(".") for part in path.parts))
                        or (suffix and not path.name.casefold().endswith("." + suffix))):
                    continue
                if mode == "content":
                    try:
                        safe_project_path(root, rel)
                    except (OSError, ValueError, HTTPException):
                        continue
                elif folded not in rel.casefold():
                    continue
                files.append(rel)
                if len(files) >= limit:
                    return files
        return files if proc.wait() in (0, 1) and not expired.is_set() else None
    except OSError:
        return None
    finally:
        watchdog.cancel()
        proc.stdout.close()
        if proc.poll() is None:
            stop()
        proc.wait()


def _search_project_files(root: Path, needle: str, limit: int, show_hidden: bool, mode: str, extension: str) -> list[str]:
    import os

    suffix = extension.strip().casefold().lstrip(".")
    rg = locate_ripgrep() if settings.enhanced_search else None
    if rg is not None:
        fast = _search_project_rg(root, needle, limit, show_hidden, mode, suffix, rg.path)
        # rg 自动识别 Unicode BOM；非 ASCII 未命中时保留旧版 GB18030 解码兜底。
        if fast is not None and (fast or mode != "content" or needle.isascii()):
            return fast

    needle = needle.casefold()
    results: list[str] = []
    scanned = 0
    bytes_left = 64 * 1024 * 1024
    for dirpath, dirnames, filenames in os.walk(root):
        if show_hidden:
            # 即使开启 show_hidden，也避免递归进入 .git 对象库与 node_modules 造成阻塞
            dirnames[:] = [
                d for d in dirnames
                if d not in {".git", "node_modules", "__pycache__"}
            ]
        else:
            # 原地过滤忽略目录（含隐藏目录）
            dirnames[:] = [
                d for d in dirnames
                if d not in _SEARCH_EXCLUDE_DIRS and not d.startswith(".")
            ]
        # os.walk 已分开目录与文件名；同目录的相对前缀只计算一次。
        prefix = Path(dirpath).relative_to(root).as_posix()
        prefix = "" if prefix == "." else prefix + "/"
        for fn in filenames:
            if not show_hidden and fn.startswith("."):
                continue
            scanned += 1
            if scanned > 200_000:  # 防御性上限：超大仓库避免无限扫描
                return results
            if suffix and not fn.casefold().endswith("." + suffix):
                continue
            rel = prefix + fn
            matched = needle in rel.casefold()
            if mode == "content":
                try:
                    path = safe_project_path(root, rel)
                    if not path.is_file() or path.stat().st_size > TEXT_LIMIT:
                        continue
                    with path.open("rb") as stream:
                        data = stream.read(min(TEXT_LIMIT + 1, bytes_left))
                    bytes_left -= len(data)
                    if bytes_left <= 0:
                        return results
                    matched = needle in decode_text(data, truncated=len(data) < path.stat().st_size).casefold()
                except (OSError, ValueError, HTTPException):
                    continue
            if matched:
                results.append(rel)
                if len(results) >= limit:
                    return results
    return results


def _build_tree(root: str, max_depth: int, show_hidden: bool = False) -> dict:
    import os

    def walk(path: str, depth: int) -> list[dict]:
        if depth > max_depth:
            return []
        try:
            entries = sorted(os.scandir(path), key=lambda e: (not e.is_dir(), e.name.lower()))
        except OSError:
            return []
        out = []
        visible = [
            e for e in entries
            if show_hidden or not is_hidden_entry(e.name, is_dir=e.is_dir())
        ]
        for e in visible[:200]:
            is_dir = e.is_dir()
            node = {"name": e.name, "type": "dir" if is_dir else "file",
                    "path": e.path.replace("\\", "/")}
            if is_dir:
                # show_hidden=True 时对超重目录不深入递归
                node["children"] = [] if (show_hidden and e.name in DEFAULT_IGNORED_DIRS) else walk(e.path, depth + 1)
            out.append(node)
        return out

    return {"path": root.replace("\\", "/"), "children": walk(root, 0)}


class FileCreateBody(BaseModel):
    path: str
    type: Literal["file", "dir"]
    content: str | None = None
    session_id: int | None = None


class FileRenameBody(BaseModel):
    src: str
    dst: str
    session_id: int | None = None


class FileDeleteBody(BaseModel):
    path: str
    recursive: bool = False
    permanent: bool = False
    session_id: int | None = None


class FileDuplicateBody(BaseModel):
    path: str
    dst: str | None = None
    session_id: int | None = None


@router.post("/{project_id}/files/create", response_model=dict)
async def project_file_create(
    project_id: int,
    body: FileCreateBody,
    db: AsyncSession = Depends(get_db),
):
    """在项目（或会话 worktree）内安全创建文件或目录。"""
    root = await file_ops_service.resolve_workspace_root(db, project_id, session_id=body.session_id)
    return await run_in_threadpool(
        file_ops_service.create_entry,
        root,
        path=body.path,
        entry_type=body.type,
        content=body.content,
    )


@router.post("/{project_id}/files/rename", response_model=dict)
async def project_file_rename(
    project_id: int,
    body: FileRenameBody,
    db: AsyncSession = Depends(get_db),
):
    """在项目（或会话 worktree）内安全重命名或移动文件/目录。"""
    root = await file_ops_service.resolve_workspace_root(db, project_id, session_id=body.session_id)
    return await run_in_threadpool(
        file_ops_service.rename_entry,
        root,
        src=body.src,
        dst=body.dst,
    )


@router.post("/{project_id}/files/delete", response_model=dict)
async def project_file_delete(
    project_id: int,
    body: FileDeleteBody,
    db: AsyncSession = Depends(get_db),
):
    """安全删除项目（或会话 worktree）内文件或目录（非空目录需 recursive=true）。"""
    root = await file_ops_service.resolve_workspace_root(db, project_id, session_id=body.session_id)
    return await run_in_threadpool(
        file_ops_service.delete_entry,
        root,
        path=body.path,
        recursive=body.recursive,
        permanent=body.permanent,
    )


@router.post("/{project_id}/files/duplicate", response_model=dict)
async def project_file_duplicate(
    project_id: int,
    body: FileDuplicateBody,
    db: AsyncSession = Depends(get_db),
):
    """安全创建项目（或会话 worktree）内文件或目录副本。"""
    root = await file_ops_service.resolve_workspace_root(db, project_id, session_id=body.session_id)
    return await run_in_threadpool(
        file_ops_service.duplicate_entry,
        root,
        path=body.path,
        dst=body.dst,
    )


# ═══════════════════════════════════════════════════════════════════════
# plan-282-1441（#5）：工作树（worktree）——按项目管理，合并走三栏冲突解决
# ═══════════════════════════════════════════════════════════════════════


class WorktreeCreateBody(BaseModel):
    name: str | None = None
    branch: str | None = None
    # plan-282-1441：要建工作树的仓库（项目根或子仓库的绝对路径，可多选）；
    # 为空时后端自动探测（优先有提交的子仓库）
    repos: list[str] | None = None


class MergeFileBody(BaseModel):
    path: str
    # 合并方向：to_main=工作树→主工作区（默认）；from_main=主工作区→工作树
    direction: str = "to_main"
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


class MergeApplyBody(BaseModel):
    preview_id: str | None = None
    # [{path, content, deleted?}]：content 为最终文本；deleted=True 表示删除该文件
    files: list[dict]
    direction: str = "to_main"
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


class MergeAiBody(BaseModel):
    path: str
    # 可选：仅针对某个冲突块（未传则对整文件给建议）
    hunk: dict | None = None
    direction: str = "to_main"
    # 用户自选的模型 id（任意供应商下的模型）；不传则由服务端默认解析
    model_id: int | None = None
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


class MergePreviewBody(BaseModel):
    for_apply: bool = False
    direction: str = "to_main"
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


class MergeAiAllBody(BaseModel):
    """plan-308-1542 需求3-A：一键 AI 智能合并（进度经 WS merge.progress 广播）。"""
    for_apply: bool = False
    direction: str = "to_main"
    model_id: int | None = None
    # 会话 id：进度事件按会话归属推送（与 debug.paused 同口径）
    session_id: int | None = None
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


class WorktreeCommitBody(BaseModel):
    """提交某一侧的未提交改动（合并前的自动提交）。side: worktree | main"""
    side: str = "worktree"
    message: str | None = None
    # plan-20261019-git-multirepo：工作树组里要操作的仓库（成员相对路径，"." = 根仓库）
    repo: str = ""


@router.get("/{project_id}/repo-candidates", response_model=list[dict])
async def project_repo_candidates(project_id: int, db: AsyncSession = Depends(get_db)):
    """列出该项目可用于创建工作树的仓库（项目根 + 直接的子仓库）。

    plan-282-1441：#5 修复——支持"根目录是空仓库、真实代码在子仓库"的布局，
    前端据此弹出勾选（如 clinic 后端 + clinicFrontEnd 前端）。
    """
    try:
        db.info["standalone_candidates"] = True
        return await worktree_service.list_repo_candidates(db, project_id)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/{project_id}/worktrees", response_model=dict)
async def create_project_worktree(project_id: int, body: WorktreeCreateBody,
                                  db: AsyncSession = Depends(get_db)):
    """为项目（或其选中的子仓库）创建工作树并登记为独立工作区。"""
    try:
        return await worktree_service.create_worktree_for_project(
            db, project_id, name=body.name, branch=body.branch, repos=body.repos)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/{project_id}/worktrees", response_model=list[dict])
async def list_project_worktrees(project_id: int, db: AsyncSession = Depends(get_db)):
    """列出该项目下的工作树（含 git 状态摘要）。"""
    return await worktree_service.list_worktrees(db, project_id=project_id)


@router.post("/worktrees/cleanup-stale", response_model=dict)
async def cleanup_stale_worktrees(db: AsyncSession = Depends(get_db)):
    """清理"git 侧已不存在、数据库仍登记"的失效工作树（左面板删不掉的僵尸项）。

    plan-308-1542 修复：目录/分支被外部删除（或早前版本删除时因外键报错中断）后，
    左面板会一直显示这个工作树且删不掉。设置页与启动自愈都走本接口。
    """
    return await worktree_service.cleanup_stale_worktrees(db)


@router.delete("/worktrees/{worktree_project_id}", response_model=dict)
async def delete_project_worktree(worktree_project_id: int, force: bool = False,
                                  db: AsyncSession = Depends(get_db)):
    """删除工作树（force=true 时忽略未提交变更）。"""
    try:
        return await worktree_service.remove_worktree_project(
            db, worktree_project_id, force=force)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/worktrees/{worktree_project_id}/repos", response_model=list[dict])
async def worktree_repos(worktree_project_id: int, db: AsyncSession = Depends(get_db)):
    """工作树包含的仓库（工作树组有多个），合并弹窗据此按仓库切换（plan-20261019-git-multirepo）。"""
    try:
        return await worktree_service.worktree_repos(db, worktree_project_id)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/worktrees/{worktree_project_id}/merge/preview", response_model=dict)
async def worktree_merge_preview(worktree_project_id: int, body: MergePreviewBody | None = None,
                                 db: AsyncSession = Depends(get_db)):
    """合并预览：差异文件列表（含未提交改动、自动冲突解决结果）。不改动任何工作区。"""
    try:
        return await worktree_service.merge_preview(
            db, worktree_project_id, direction=(body.direction if body else "to_main"),
            repo=(body.repo if body else ""), for_apply=bool(body and body.for_apply), release_db=True)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/worktrees/{worktree_project_id}/merge/file", response_model=dict)
async def worktree_merge_file(worktree_project_id: int, body: MergeFileBody,
                              db: AsyncSession = Depends(get_db)):
    """三路内容：base（共同祖先）/ ours（目标侧）/ theirs（来源侧），均取工作区当前内容。"""
    try:
        return await worktree_service.merge_file_blobs(
            db, worktree_project_id, body.path, direction=body.direction, repo=body.repo, release_db=True)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/worktrees/{worktree_project_id}/merge/apply", response_model=dict)
async def worktree_merge_apply(worktree_project_id: int, body: MergeApplyBody,
                               db: AsyncSession = Depends(get_db)):
    """应用合并结果并提交到目标侧工作区。"""
    from app.services.merge_receipts import Conflict, Recovery
    if not body.preview_id or len(body.preview_id) > 64:
        raise HTTPException(409, "缺少有效的合并预览，请先刷新预览")
    try:
        return await worktree_service.merge_apply(
            db, worktree_project_id, body.files, direction=body.direction, repo=body.repo,
            preview_id=body.preview_id, release_db=True)
    except Recovery as e:
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=409, headers={"X-ChatCoder-Merge-State": e.state},
                            content={"error": {"code": "http_409", "message": str(e), "merge_state": e.state}})
    except Conflict as e:
        raise HTTPException(409, str(e)) from e
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/worktrees/{worktree_project_id}/merge/ai", response_model=dict)
async def worktree_merge_ai(worktree_project_id: int, body: MergeAiBody,
                            db: AsyncSession = Depends(get_db)):
    """某文件 / 某冲突块的 AI 合并建议（可指定模型；失败不阻塞，返回 ok=false + 原因）。"""
    return await worktree_service.ai_merge_suggest(
        db, worktree_project_id, body.path, body.hunk,
        direction=body.direction, model_id=body.model_id, repo=body.repo)


@router.post("/worktrees/{worktree_project_id}/merge/ai-all", response_model=dict)
async def worktree_merge_ai_all(worktree_project_id: int, body: MergeAiAllBody,
                                db: AsyncSession = Depends(get_db)):
    """一键 AI 智能合并（plan-308-1542 需求3-A）。

    执行期间经 WS 广播 `merge.progress`（当前文件/阶段/工具调用/耗时），
    前端在合并弹窗内像消息流一样实时追加行；完成后返回汇总报告。
    """
    try:
        return await worktree_service.ai_merge_all(
            db, worktree_project_id, direction=body.direction,
            model_id=body.model_id, session_id=body.session_id, repo=body.repo, for_apply=body.for_apply)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/worktrees/{worktree_project_id}/commit", response_model=dict)
async def worktree_commit(worktree_project_id: int, body: WorktreeCommitBody,
                          db: AsyncSession = Depends(get_db)):
    """提交某一侧的未提交改动（side=worktree 提交工作树，side=main 提交主工作区）。"""
    try:
        return await worktree_service.commit_worktree(
            db, worktree_project_id, side=body.side, message=body.message, repo=body.repo)
    except ValueError as e:
        raise HTTPException(400, str(e))
