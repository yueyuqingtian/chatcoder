"""工作树候选与列表投影。这里不执行提交或写入登记。"""

import asyncio
from pathlib import Path

from app.persistence.models.project import Project
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .worktree_git import (
    _default_branch,
    _has_commits,
    _is_repo_dirty,
    _project_of,
    _repo_root_of,
    _status_lines,
)
from .worktree_status import _hex, _read, member_cards


async def list_repo_candidates(db: AsyncSession, project_id: int) -> list[dict]:
    """列出可用于创建工作树的仓库（项目根 + 直接的子仓库）。

    plan-282-1441（#5）：支持"根目录是空仓库、真实代码在子仓库"的布局
    （如 F:\\project\\work 下有 clinic 与 clinicFrontEnd 两个独立仓库）。
    前端据此弹出勾选对话框，让用户选择在哪个（些）仓库建工作树。
    """
    from app.core.workbench_reads import read

    if db.info.get("standalone_candidates"):
        # 只读路由只需项目路径；先释放连接再进入快照和磁盘 / Git 工作。
        result = await db.execute(select(Project.path).where(Project.id == project_id))
        row = result.one_or_none()
        if row is None:
            raise ValueError("项目不存在")
        await db.close()
        return await read(_describe_candidates, row.path, True)

    # 创建工作树的自动探测保持原始事务与逐项判定；不能共享 GET 的快照键。
    project = await _project_of(db, project_id)
    if project is None:
        raise ValueError("项目不存在")
    return await read(_describe_candidates, project.path)


async def _candidate_head(path: Path) -> tuple[str | None, str | None]:
    """一次 rev-parse 读根、对象、分支；空仓 / 孤儿仅输出根。None 分支表示回退。"""
    raw = await _read(path, "rev-parse", "--show-toplevel", "--revs-only", "HEAD", "--abbrev-ref", "HEAD")
    if raw is None and not (path / ".git").exists():
        return None, None
    lines = (raw or "").rstrip("\r\n").split("\n")
    if lines[0] and len(lines) == 1:
        return lines[0].strip(), ""
    if len(lines) == 3 and lines[0] and _hex(lines[1]) and lines[2].strip():
        return lines[0].strip(), lines[2].strip()
    return await _repo_root_of(str(path)), None


async def _describe_candidates(path: str, standalone: bool = False) -> list[dict]:
    root = Path(path)
    if not root.is_dir():
        raise ValueError("项目目录不存在")

    out: list[dict] = []

    async def _describe(repo_path: str, is_root: bool) -> dict | None:
        here = Path(repo_path)
        if standalone:
            top, branch = await _candidate_head(here)
        else:
            top, branch = await _repo_root_of(repo_path), None
        # 只认仓库根本身；不能把内部子目录误认为独立候选或向上读父仓状态。
        if top is None or Path(top).resolve() != here.resolve():
            return None
        if branch is None:
            has = await _has_commits(repo_path)
            branch = await _default_branch(repo_path) if has else ""
            dirty = await _is_repo_dirty(repo_path) if has else False
        else:
            has = bool(branch)
            raw = await _read(here, "status", "--porcelain") if has else None
            dirty = bool(_status_lines(raw or ""))
        return {
            "path": str(repo_path).replace("\\", "/"),
            "name": here.name,
            "is_root": is_root,
            "has_commits": has,
            "branch": branch,
            "dirty": dirty,
        }

    root_info = await _describe(path, True)
    if root_info is not None:
        root_info["rel"] = ""
        out.append(root_info)

    # plan-20261019-git-multirepo：与 Git 面板的仓库识别同一口径（向下两层，覆盖 apps/web 这类布局）
    from app.services import git_service

    children = await asyncio.to_thread(git_service.find_nested_repos, root)
    width = 3 if standalone else 1  # 同步列表顺序；GET 与其他 worktree 卡片共用 4 个 Git 名额。
    for offset in range(0, len(children), width):
        batch = children[offset:offset + width]
        if len(batch) > 1:
            cards = await asyncio.gather(*(_describe(str(child), False) for child in batch))
        else:
            cards = [await _describe(str(batch[0]), False)]
        for child, info in zip(batch, cards, strict=True):
            if info is not None:
                info["rel"] = child.relative_to(root).as_posix()
                info["name"] = info["rel"]
                out.append(info)

    return out


async def _worktree_summary(wt):
    info = {
        "id": wt.id,
        "name": wt.name,
        "path": wt.path,
        "branch": wt.worktree_branch,
        "parent_project_id": wt.parent_project_id,
        "parent_path": wt.parent_path,
        "dirty": False,
        "ahead": 0,
        "behind": 0,
        "repos": [],
    }
    repos = await member_cards(wt.path, counts=True)
    info["repos"] = repos
    info["dirty"] = any(repo["dirty"] for repo in repos)
    for key in ("ahead", "behind"):
        info[key] = sum(repo[key] for repo in repos)
    return info


async def list_worktrees(db: AsyncSession, project_id: int | None = None) -> list[dict]:
    """一次读取全部展示字段和父路径，最多两行并行，输出按原项目顺序。"""
    parent = aliased(Project)
    stmt = (
        select(
            Project.id,
            Project.name,
            Project.path,
            Project.worktree_branch,
            Project.parent_project_id,
            parent.path.label("parent_path"),
        )
        .outerjoin(parent, (parent.id == Project.parent_project_id) & (parent.id != 0))
        .where(Project.is_worktree.is_(True))
        .order_by(Project.id.asc())
    )
    if project_id is not None:
        stmt = stmt.where(Project.parent_project_id == project_id)
    rows = (await db.execute(stmt)).all()
    out = []
    for offset in range(0, len(rows), 2):
        batch = rows[offset : offset + 2]
        out.extend(await asyncio.gather(*(_worktree_summary(row) for row in batch)))
    return out


async def worktree_repos(db: AsyncSession, worktree_project_id: int) -> list[dict]:
    """工作树的成员仓库（合并弹窗按仓库切换用）。"""
    path = await db.scalar(
        select(Project.path).where(
            Project.id == worktree_project_id,
            Project.is_worktree.is_(True),
        )
    )
    if path is None:
        raise ValueError("工作树不存在")
    return await member_cards(path, counts=False)
