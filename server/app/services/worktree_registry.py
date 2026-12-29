"""工作树登记与生命周期：单仓、多仓、会话关联、过期登记回收。"""
import logging
from pathlib import Path

from sqlalchemy.ext.asyncio import AsyncSession

from app.services import session_service
from .worktree_git import (
    _branch_exists, _branch_of_worktree, _default_branch, _delete_local_branch, _ensure_excluded,
    _ensure_tool_dir_ignored, _force_rmtree, _git, _has_commits, _is_repo_dirty, _norm, _project_of,
    _repo_root_of, _repos_of_project, _require_initial_commit, _wt_dir_of, worktree_members,
)
from .worktree_listing import list_repo_candidates

logger = logging.getLogger("app.services.worktree_service")


async def _purge_tool_outputs_of(session_ids: list[int]) -> None:
    """清理这些会话的长工具输出落盘目录（plan-560-2311 E1）。

    本模块的级联删除走 `purge_session_children` 而非 `delete_session_permanent`，
    漏掉了 `uploads/_tool_outputs/{sid}` 的清理，磁盘上按已删会话 id 一直累积。
    必须在写事务外调用（文件系统操作）；单个会话失败只记日志，不阻断其余会话。
    """
    for sid in session_ids:
        try:
            await session_service.purge_session_tool_outputs(int(sid))
        except Exception:  # noqa: BLE001
            logger.debug("[worktree] 清理工具输出目录失败 sid=%s", sid, exc_info=True)


async def create_worktree(db: AsyncSession, session_id: int, *, branch: str | None = None) -> dict:
    """为会话在项目仓库下创建独立工作树。"""
    session = await session_service.get_session(db, session_id)
    if session is None or session.project_id is None:
        raise ValueError("会话不存在或未关联项目")
    from app.services.project_service import get_project
    project = await get_project(db, session.project_id)
    if project is None:
        raise ValueError("项目不存在")
    repo = project.path
    if session.worktree_path:
        raise ValueError("会话已存在工作树")
    branch_name = branch or f"chatcoder/session-{session_id}"
    wt_path = Path(repo) / ".chatcoder" / "worktrees" / f"session_{session_id}"

    ok, out, _ = await _git(repo, "rev-parse", "--is-inside-work-tree")
    if not ok or out.strip() != "true":
        # plan-20261019-git-multirepo：根目录不是仓库、代码在子仓库（前端 + 后端）的项目，
        # 为全部有提交的子仓库建一个工作树组，会话照常在同一个目录里同时修改各仓库
        from app.services import git_service

        subs = [str(p) for p in git_service.find_nested_repos(Path(repo)) if await _has_commits(str(p))]
        if not subs:
            raise ValueError("项目目录不是 git 仓库，也没有找到已有提交的子仓库，无法创建工作树")
        members = await _build_group(repo, wt_path, branch_name, subs)
        branch_name = members[0]["branch"] if members else branch_name
    else:
        wt_path.parent.mkdir(parents=True, exist_ok=True)
        # 分支已存在时给出可读提示（否则 git 直接抛 "a branch named ... already exists"）
        if await _branch_exists(repo, branch_name):
            raise ValueError(f"仓库已存在分支 {branch_name}，请另填分支名或先删除该分支")

        ok, out, err = await _git(repo, "worktree", "add", str(wt_path), "-b", branch_name)
        if not ok:
            raise ValueError(f"创建工作树失败: {(err or out)[:200]}")

    from app.persistence.database import run_write_locked

    def _persist_path(s, value: str | None):
        from app.persistence.models.message import Session as _Sess
        row = s.get(_Sess, session_id)
        if row is not None:
            row.worktree_path = value
        s.commit()

    await run_write_locked(lambda s: _persist_path(s, str(wt_path)), label=f"worktree.create.{session_id}")
    logger.info("会话 %s 创建 worktree: %s (branch=%s)", session_id, wt_path, branch_name)
    return {"ok": True, "path": str(wt_path), "branch": branch_name}


async def remove_worktree(db: AsyncSession, session_id: int) -> dict:
    session = await session_service.get_session(db, session_id)
    if session is None or not session.worktree_path:
        raise ValueError("会话无工作树")
    wt = session.worktree_path
    # plan-20261019-git-multirepo：按成员处理（多仓库项目的会话工作树是一个工作树组）
    members = await worktree_members(wt)

    # 先检查工作树是否干净（分支名也必须在摘除之前读取，摘除后工作树目录已不存在）
    for m in members:
        if await _is_repo_dirty(m["path"]):
            raise ValueError("工作树存在未提交变更，请先 commit 或 stash")
    branch = members[0]["branch"] if members else await _branch_of_worktree(wt)

    branch_deleted = False
    for m in sorted(members, key=lambda m: -len(m["rel"])):
        ok, out, err = await _git(m["source"], "worktree", "remove", "--force", m["path"])
        if not ok:
            # git 拒绝（含被忽略文件 / 文件被占用 / 登记与目录不一致）时兜底：
            # 先清掉 git 登记，再强删目录——否则会留下"记录删了、目录还在"的残留。
            await _git(m["source"], "worktree", "prune")
            if not _force_rmtree(Path(m["path"])):
                raise ValueError(f"移除工作树失败，目录仍被占用: {m['path']}")
            logger.warning("worktree remove 失败，已强制清理目录 %s: %s", m["path"], (err or out)[:200])
        # 连带删除该工作树的本地分支，避免仓库残留 chatcoder/session-xxx
        branch_deleted = await _delete_local_branch(m["source"], m["branch"]) or branch_deleted
        await _git(m["source"], "worktree", "prune")
    if Path(wt).exists() and not _force_rmtree(Path(wt)):
        raise ValueError(f"移除工作树失败，目录仍被占用: {wt}")
    from app.persistence.database import run_write_locked

    def _persist_path(s, value: str | None):
        from app.persistence.models.message import Session as _Sess
        row = s.get(_Sess, session_id)
        if row is not None:
            row.worktree_path = value
        s.commit()

    await run_write_locked(lambda s: _persist_path(s, None), label=f"worktree.remove.{session_id}")
    logger.info("会话 %s 移除 worktree: %s (branch=%s, 删除=%s)", session_id, wt, branch, branch_deleted)
    return {"ok": True, "branch": branch, "branch_deleted": branch_deleted}


async def create_worktree_for_project(
    db: AsyncSession, project_id: int, *, name: str | None = None, branch: str | None = None,
    repos: list[str] | None = None,
) -> dict:
    """为**项目**的选中仓库创建工作树，每个仓库登记为一个独立工作区（Project 行）。

    - 仓库选择：`repos` 为要建工作树的仓库绝对路径列表；为空时**自动探测**——
      优先使用有提交的子仓库（"根是空仓库、代码在子仓库"的布局），
      若没有子仓库则用项目根。
    - 目录：`<repo>/.chatcoder/worktrees/<name>`
    - 分支：默认 `chatcoder/<name>`，起点为该仓库当前分支
    - 登记：Project(is_worktree=True, parent_project_id=原项目)；多仓库时名称带仓库名
      （如 `dev-copy · clinic`）以便在侧栏区分。
    """
    import time

    from app.persistence.database import run_write_locked

    project = await _project_of(db, project_id)
    if project is None:
        raise ValueError("项目不存在")
    if getattr(project, "is_worktree", False):
        raise ValueError("工作树之下不能再创建工作树")

    wt_name = (name or f"wt-{int(time.time())}").strip()
    if not wt_name or any(c in wt_name for c in '\\/:*?"<>|'):
        raise ValueError("工作树名称非法（不能包含路径分隔符或特殊字符）")

    # ── 决定在哪些仓库上建 ──
    if repos:
        targets = [str(r).replace("\\", "/") for r in repos]
    else:
        candidates = await list_repo_candidates(db, project_id)
        usable = [c for c in candidates if c["has_commits"] and not c["is_root"]]
        if usable:
            targets = [c["path"] for c in usable]
        else:
            targets = [project.path]
    if not targets:
        raise ValueError("没有可用的仓库")

    multi = len(targets) > 1
    if multi:
        # plan-20261019-git-multirepo：多仓库建成一个「工作树组」，作为一个工作区登记
        return await _create_worktree_group(project, wt_name, branch, targets)
    results: list[dict] = []

    for repo in targets:
        await _require_repo_path(repo)
        await _require_initial_commit(repo)

        base = _wt_dir_of(repo)
        base.mkdir(parents=True, exist_ok=True)
        # 把 .chatcoder/ 加入本地 exclude——否则主仓库会因工作树目录而恒被判为"有未提交变更"
        await _ensure_tool_dir_ignored(repo)

        wt_path = base / wt_name
        if wt_path.exists():
            raise ValueError(f"工作树目录已存在: {wt_path}")

        branch_name = branch or f"chatcoder/{wt_name}"
        base_branch = await _default_branch(repo)
        if not base_branch:
            raise ValueError(f"{repo} 没有可用的起始分支，无法创建工作树")

        # 分支已存在时直接拒绝：此前会退化为"检出该既有分支"，导致删除工作树时
        # 无法安全地连带删除分支（那可能是用户自己的分支）。宁可让用户换个名字。
        if await _branch_exists(repo, branch_name):
            raise ValueError(
                f"仓库 {_Path_name(repo)} 已存在分支 {branch_name}，请另填一个分支名后再创建工作树"
            )

        ok, out, err = await _git(repo, "worktree", "add", "-b", branch_name, str(wt_path), base_branch)
        if not ok:
            raise ValueError(f"在 {repo} 创建工作树失败: {(err or out)[:200]}")

        display_name = f"{wt_name} · {_Path_name(repo)}" if multi else wt_name

        def _create(s, _path=str(wt_path), _disp=display_name, _br=branch_name):
            from app.persistence.models.project import Project as _P
            row = _P(
                name=_disp,
                path=_path,
                is_worktree=True,
                parent_project_id=project.id,
                worktree_branch=_br,
                auto_scan_rules=False,
            )
            s.add(row)
            s.flush()
            new_id = row.id
            s.commit()
            return new_id

        new_id = await run_write_locked(_create, label=f"worktree.create_project.{project_id}")
        logger.info("项目 %s 在 %s 创建工作树 %s (branch=%s, project=%s)",
                    project_id, repo, wt_path, branch_name, new_id)
        results.append({
            "project_id": new_id, "path": str(wt_path),
            "branch": branch_name, "name": display_name, "repo": repo,
        })

    return {
        "ok": True,
        "count": len(results),
        "worktrees": results,
        # 兼容单仓库调用方的旧字段
        "project_id": results[0]["project_id"],
        "path": results[0]["path"],
        "branch": results[0]["branch"],
        "name": results[0]["name"],
    }


def _Path_name(path: str) -> str:
    """取路径末段（兼容两种分隔符）。"""
    return path.replace("\\", "/").rstrip("/").split("/")[-1]


async def _require_repo_path(repo: str) -> None:
    """校验给定路径本身是一个 git 仓库根。"""
    top = await _repo_root_of(repo)
    if top is None:
        raise ValueError(f"{repo} 不是 git 仓库")
    if top.replace("\\", "/").rstrip("/").lower() != repo.replace("\\", "/").rstrip("/").lower():
        raise ValueError(f"{repo} 不是仓库根目录（它属于 {top}）")


async def _build_group(project_path: str, group: Path, branch_name: str, targets: list[str]) -> list[dict]:
    """在 group 目录下按原目录结构为每个仓库建工作树（同名新分支），返回成员列表。

    任一仓库失败即回滚已建好的部分（摘除工作树、删除分支、删目录），不留半截工作树组。
    根仓库先建——它的工作树就是 group 本身，子仓库的工作树放在 group 里对应的相对位置。
    """
    root = Path(project_path)
    root_norm = _norm(project_path)
    items: list[tuple[str, str]] = []
    for repo in targets:
        rp = Path(repo)
        if _norm(rp) == root_norm:
            items.append(("", repo))
            continue
        try:
            rel = rp.resolve().relative_to(root.resolve()).as_posix()
        except ValueError:
            raise ValueError(f"仓库 {repo} 不在项目目录内，不能加入工作树组") from None
        items.append((rel, repo))
    items.sort(key=lambda it: (it[0] != "", it[0]))
    if group.exists():
        raise ValueError(f"工作树目录已存在: {group}")

    # 根目录本身是仓库时，工作树组目录位于它的 .chatcoder/ 下：先本地忽略，免得主仓库恒为「有改动」
    from app.services import git_service

    if git_service.has_git(root):
        await _ensure_tool_dir_ignored(project_path)
    sub_rels = [rel for rel, _ in items if rel]
    if items and items[0][0] == "" and sub_rels:
        # 根仓库的工作树里放着子仓库的工作树：本地忽略这些目录，避免合并快照（add -A）把子仓库当嵌入仓库收进根仓库
        await _ensure_excluded(project_path, [f"/{rel}/" for rel in sub_rels])

    created: list[dict] = []
    try:
        group.parent.mkdir(parents=True, exist_ok=True)
        for rel, repo in items:
            await _require_repo_path(repo)
            await _require_initial_commit(repo)
            if await _branch_exists(repo, branch_name):
                raise ValueError(f"仓库 {_Path_name(repo)} 已存在分支 {branch_name}，请另填一个分支名后再创建工作树")
            base_branch = await _default_branch(repo)
            if not base_branch:
                raise ValueError(f"{repo} 没有可用的起始分支，无法创建工作树")
            wt_path = group / rel if rel else group
            if rel:
                wt_path.parent.mkdir(parents=True, exist_ok=True)
            ok, out, err = await _git(repo, "worktree", "add", "-b", branch_name, str(wt_path), base_branch)
            if not ok:
                raise ValueError(f"在 {repo} 创建工作树失败: {(err or out)[:200]}")
            created.append({"rel": rel, "path": str(wt_path), "source": repo.replace("\\", "/"),
                            "name": Path(repo).name, "branch": branch_name})
    except Exception:
        for m in reversed(created):
            await _git(m["source"], "worktree", "remove", "--force", "--force", m["path"])
            await _delete_local_branch(m["source"], m["branch"])
            await _git(m["source"], "worktree", "prune")
        if group.exists():
            _force_rmtree(group)
        raise
    return created


async def _create_worktree_group(project, wt_name: str, branch: str | None, targets: list[str]) -> dict:
    """多仓库项目的工作树：一个目录、一个工作区（plan-20261019-git-multirepo）。

    此前每个仓库各建一个工作区，前端、后端分在两个工作区里，会话只能改其中一个仓库；
    现在按原目录结构放在同一个工作树组里，会话能同时修改前后端，Git 面板自动识别出各仓库。
    """
    from app.persistence.database import run_write_locked

    group = _wt_dir_of(project.path) / wt_name
    branch_name = branch or f"chatcoder/{wt_name}"
    members = await _build_group(project.path, group, branch_name, targets)

    def _create(s):
        from app.persistence.models.project import Project as _P
        row = _P(
            name=wt_name,
            path=str(group),
            is_worktree=True,
            parent_project_id=project.id,
            worktree_branch=branch_name,
            auto_scan_rules=False,
        )
        s.add(row)
        s.flush()
        new_id = row.id
        s.commit()
        return new_id

    new_id = await run_write_locked(_create, label=f"worktree.create_group.{project.id}")
    logger.info("项目 %s 创建工作树组 %s（%d 个仓库，branch=%s, project=%s）",
                project.id, group, len(members), branch_name, new_id)
    repos = [{"rel": m["rel"], "name": m["name"], "path": m["path"]} for m in members]
    return {
        "ok": True,
        "count": 1,
        "worktrees": [{"project_id": new_id, "path": str(group), "branch": branch_name,
                       "name": wt_name, "repo": project.path, "repos": repos}],
        "project_id": new_id,
        "path": str(group),
        "branch": branch_name,
        "name": wt_name,
        "repos": repos,
    }


async def remove_worktree_project(db: AsyncSession, worktree_project_id: int, *, force: bool = False) -> dict:
    """删除工作树：移除 git worktree、删除本地分支、**级联删除其下会话**，再删登记的 Project 行。

    plan-308-1542 需求3-C（用户决策 C：级联删除该工作树下所有会话及其消息）：
    此前直接 `s.delete(Project 行)`，而 `sessions.project_id` 有外键且 `PRAGMA foreign_keys=ON`，
    于是 `DELETE FROM projects` 触发 IntegrityError——用户看到"delete from ... 报错、
    git 分支与目录都已清空，但左侧面板这个工作树还在"。现在按顺序级联清理，保证 DB 干净。
    """
    from sqlalchemy import select as _select

    from app.persistence.database import run_write_locked

    wt = await _project_of(db, worktree_project_id)
    if wt is None or not getattr(wt, "is_worktree", False):
        raise ValueError("工作树不存在")
    parent = await _project_of(db, wt.parent_project_id) if wt.parent_project_id else None
    # 分支名优先取登记值；老数据缺字段时从工作树现场读取（摘除前才读得到）
    branch = wt.worktree_branch or await _branch_of_worktree(wt.path)
    # plan-20261019-git-multirepo：按成员逐个摘除（工作树组含多个仓库；子仓库工作树的源仓库不是父项目目录）
    members = await worktree_members(wt.path)

    if not force:
        for m in members:
            if await _is_repo_dirty(m["path"]):
                where = f"（仓库 {m['rel'] or m['name']}）" if len(members) > 1 else ""
                raise ValueError(f"工作树存在未提交变更{where}，请先提交、或选择强制删除")

    # plan-308-1542 修复：目录与 git 登记**都已不存在**（用户反馈"实际分支和目录已经删除，
    # 但左面板还是删不掉"）→ 不再做无意义的 git 调用，直接进入级联清理，
    # 保证这类僵尸项一定能被删掉。
    branch_deleted = False
    if members:
        # 先摘子成员、再摘根成员：子仓库的工作树放在根成员的目录里面
        for m in sorted(members, key=lambda m: -len(m["rel"])):
            # --force 给两次：git ≥2.31 中第一次只覆盖"修改/未跟踪文件"，含**被忽略文件**（如 node_modules）的要第二次
            args = ["worktree", "remove", "--force", "--force", m["path"]] if force else ["worktree", "remove", m["path"]]
            ok, out, err = await _git(m["source"], *args)
            if not ok:
                # git 拒绝（被忽略文件 / 文件被占用 / 登记与目录不一致）→ 先 prune 登记，再强删目录
                await _git(m["source"], "worktree", "prune")
                if not _force_rmtree(Path(m["path"])):
                    raise ValueError(f"删除工作树目录失败（可能被其他程序占用）：{m['path']}")
                logger.warning("worktree remove 失败，已强制清理目录 %s: %s", m["path"], (err or out)[:200])
            # 工作树摘除后连带删除其本地分支——否则仓库里会残留一堆 chatcoder/xxx 分支
            # 分支以登记值为准（工作树组各成员同名）；老数据缺登记时用成员现场读到的分支
            branch_deleted = await _delete_local_branch(m["source"], branch or m["branch"]) or branch_deleted
            await _git(m["source"], "worktree", "prune")
        # 工作树组目录本身（以及被忽略文件的残留）一并清掉
        if wt.path and Path(wt.path).exists():
            _force_rmtree(Path(wt.path))
    else:
        # 目录已不存在，或还在但识别不出成员（git 登记已损坏）：清磁盘、清各仓库的失效登记；
        # 登记过的工作树分支在仍存在它的仓库里一并删除（与正常删除口径一致）
        if wt.path and Path(wt.path).exists() and not _force_rmtree(Path(wt.path)):
            raise ValueError(f"删除工作树目录失败（可能被其他程序占用）：{wt.path}")
        logger.info("[worktree] 工作树目录或 git 登记已失效，清理登记: %s", wt.path)
        for repo in await _repos_of_project(parent):
            await _git(repo, "worktree", "prune")
            if wt.worktree_branch and await _branch_exists(repo, wt.worktree_branch):
                branch_deleted = await _delete_local_branch(repo, wt.worktree_branch) or branch_deleted

    # plan-308-1542 需求3-C：级联删除该工作树下的所有会话（及其消息/任务/回滚等关联数据）。
    # 必须发生在删 Project 行**之前**，否则外键约束会让 Project 删除失败（正是原报错根因）。
    session_ids: list[int] = []
    try:
        from app.persistence.models.message import Session as _S
        res = await db.execute(_select(_S.id).where(_S.project_id == worktree_project_id))
        session_ids = [int(x) for x in res.scalars().all()]
    except Exception:  # noqa: BLE001
        logger.warning("[worktree] 查询工作树下会话失败(非阻塞)", exc_info=True)

    deleted_sessions = 0
    if session_ids:
        # plan-562-2318 H4：删除前清理运行态统一走 session_service.prepare_session_removal
        # （取消执行 / 工作流、终止后台命令、清失败计数与 fs_read 缓存），本模块不再各写一份。
        await session_service.prepare_session_removal(session_ids)
        # 逐个走 session_service.delete_session_permanent：它已按外键依赖自底向上清理
        # messages / tool_calls / rollback_writes / turn_snapshots / audit_logs / tasks / agents / turns
        for sid in session_ids:
            try:
                r = await session_service.delete_session_permanent(db, sid)
                if r is not None:
                    deleted_sessions += 1
            except Exception:  # noqa: BLE001
                logger.warning("[worktree] 删除工作树会话失败 sid=%s(继续清理其余)", sid, exc_info=True)

    # 兜底清理（plan-308-1542 修复）：复用 session_service.purge_session_children，
    # 它按外键安全顺序清理**全部**子表（含 artifacts→tasks，正是原报错 DELETE FROM tasks 的根因）。
    # 同时清掉 projects 的两个直接引用者：sessions（上面已处理）与 config_profiles。
    def _drop(s):
        from app.persistence.models.config import ConfigProfile as _Cfg
        from app.persistence.models.message import Session as _S
        from app.persistence.models.project import Project as _P

        leftover = [int(x) for x in s.execute(
            _select(_S.id).where(_S.project_id == worktree_project_id)).scalars().all()]
        counts = session_service.purge_session_children(s, leftover)
        for sid in leftover:
            row = s.get(_S, sid)
            if row is not None:
                s.delete(row)
        # config_profiles.project_id 有外键，不清则 projects 行删不掉
        for cfg in s.execute(_select(_Cfg).where(_Cfg.project_id == worktree_project_id)).scalars().all():
            s.delete(cfg)
        row = s.get(_P, worktree_project_id)
        if row is not None:
            s.delete(row)
        s.commit()
        # plan-560-2311 E1：把实际删掉的会话 id 交给事务外清理工具输出目录
        return {"dropped_sessions": len(leftover), "purged": counts, "purged_sessions": leftover}

    dropped = await run_write_locked(_drop, label=f"worktree.remove_project.{worktree_project_id}")
    deleted_sessions += int((dropped or {}).get("dropped_sessions", 0))
    # plan-560-2311 E1：`_drop` 绕开 `delete_session_permanent` 直接调 purge_session_children，
    # 漏掉了工具输出落盘目录（uploads/_tool_outputs/{sid}）清理。写事务内不做磁盘 IO，
    # 因此放到提交之后，逐会话走 session_service 的公开入口。
    leftover_sessions = [int(x) for x in (dropped or {}).get("purged_sessions") or []]
    if leftover_sessions:
        # plan-562-2318 H4：兜底分支同样要清运行态——漏掉的话后台命令仍占端口、
        # 工作流运行时仍挂着已删的行，read_cache 也按已删 id 残留。
        await session_service.prepare_session_removal(leftover_sessions)
    await _purge_tool_outputs_of(leftover_sessions)

    logger.info("工作树已删除: id=%s path=%s branch=%s(删除=%s) 级联会话=%d",
                worktree_project_id, wt.path, branch, branch_deleted, deleted_sessions)
    return {
        "ok": True,
        "branch": branch,
        "branch_deleted": branch_deleted,
        "deleted_sessions": deleted_sessions,
        # detached=True 表示被删工作树正是前端当前选中项目，前端需清理选中态
        "detached": True,
    }


async def cleanup_stale_worktrees(db: AsyncSession) -> dict:
    """自愈：清理"git 侧已不存在、但数据库仍登记"的失效工作树。

    plan-308-1542 修复（用户反馈："实际分支和目录已经删除了，但左侧面板还是没有删除，
    现在左面板这个工作树删除不掉"）：
    当目录与 git 登记都已被外部清掉时，删除接口再去摘 worktree 会走一堆无意义的
    git 调用；更早的版本还会在级联删除时因外键报错中断，留下**删不掉的僵尸工作树**。
    这里统一处理：对每个登记的工作树判定其是否仍真实存在——
      * 目录存在，或
      * 仓库里 `git worktree list` 仍列出该路径
    两者皆否即视为失效 → 直接走同一套级联清理（会话 / 子表 / Project 行）。

    在服务启动时调用一次，也暴露为接口供用户在设置页手动触发。
    """
    from sqlalchemy import select as _select

    from app.persistence.database import run_write_locked
    from app.persistence.models.config import ConfigProfile as _Cfg
    from app.persistence.models.message import Session as _S
    from app.persistence.models.project import Project as _P

    try:
        rows = (await db.execute(
            _select(_P).where(_P.is_worktree == True)  # noqa: E712
        )).scalars().all()
    except Exception:  # noqa: BLE001
        logger.warning("[worktree] 查询工作树失败(自愈跳过)", exc_info=True)
        return {"ok": False, "cleaned": 0, "error": "查询工作树失败"}

    stale: list[tuple[int, str, str]] = []  # (id, name, path)
    for wt in rows:
        path = wt.path or ""
        if path and Path(path).exists():
            continue
        parent = await _project_of(db, wt.parent_project_id) if wt.parent_project_id else None
        # plan-20261019-git-multirepo：子仓库工作树 / 工作树组登记在各自的源仓库里，父项目根未必是仓库
        listed = False
        for repo in await _repos_of_project(parent):
            ok, out, _ = await _git(repo, "worktree", "list", "--porcelain")
            if ok and path and _norm(path) in _norm(out or "").replace("\n", " "):
                listed = True  # git 仍登记 → 不算失效（目录可能是被临时移动）
                break
            if ok and path and any(_norm(ln[len("worktree "):]).startswith(_norm(path) + "/")
                                   for ln in (out or "").splitlines() if ln.startswith("worktree ")):
                listed = True  # 工作树组：成员登记在组目录之下
                break
        if listed:
            continue
        stale.append((int(wt.id), wt.name or "", path))

    if not stale:
        return {"ok": True, "cleaned": 0, "stale": []}

    ids = [w[0] for w in stale]

    # plan-562-2318 H4：删除前清理运行态统一走 session_service.prepare_session_removal。
    # 必须在写事务之前做（取消执行 / 终止后台命令都是异步操作，写事务闭包是同步函数）；
    # 事务内会重新查询一次会话 id，新出现的差集在事务外再补一次清理。
    prepared: set[int] = set()
    try:
        prepared = {
            int(x)
            for x in (
                await db.execute(_select(_S.id).where(_S.project_id.in_(ids)))
            ).scalars().all()
        }
    except Exception:  # noqa: BLE001 — 查不到就当没有会话，下面的写事务会再查一次
        logger.warning("[worktree] 查询自愈会话失败(继续清理)", exc_info=True)
    if prepared:
        await session_service.prepare_session_removal(sorted(prepared))

    def _purge(s):
        # 会话及其全部子表（含 artifacts→tasks）走公共清理，避免再次踩外键坑
        sids = [int(x) for x in s.execute(
            _select(_S.id).where(_S.project_id.in_(ids))).scalars().all()]
        counts = session_service.purge_session_children(s, sids)
        for sid in sids:
            row = s.get(_S, sid)
            if row is not None:
                s.delete(row)
        for cfg in s.execute(_select(_Cfg).where(_Cfg.project_id.in_(ids))).scalars().all():
            s.delete(cfg)
        for pid in ids:
            row = s.get(_P, pid)
            if row is not None:
                s.delete(row)
        s.commit()
        return {"sessions": len(sids), "purged": counts, "purged_sessions": sids}

    res = await run_write_locked(_purge, label="worktree.cleanup_stale")
    purged_sessions = [int(x) for x in (res or {}).get("purged_sessions") or []]
    late = [sid for sid in purged_sessions if sid not in prepared]
    if late:
        # 事务里才发现的会话（执行期间新建）也补一次运行态清理
        await session_service.prepare_session_removal(late)
    # plan-560-2311 E1：同上，写事务外清工具输出目录
    await _purge_tool_outputs_of(purged_sessions)

    logger.info("[worktree] 已自愈失效工作树 %d 个: %s", len(stale),
                [(w[1], w[2]) for w in stale])
    return {"ok": True, "cleaned": len(stale),
            "stale": [{"id": w[0], "name": w[1], "path": w[2]} for w in stale],
            "detail": res}
