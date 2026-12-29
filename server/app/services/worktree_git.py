"""工作树仓库定位、分支与 Git 基础操作。"""
import asyncio
import logging
from pathlib import Path

from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger("app.services.worktree_service")


_TIMEOUT = 30


async def _git(cwd: str, *args: str) -> tuple[bool, str, str]:
    """在工作目录执行 git，返回 (ok, stdout, stderr)。"""
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", *args, cwd=cwd,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=_TIMEOUT)
        return proc.returncode == 0, stdout.decode("utf-8", errors="replace"), stderr.decode("utf-8", errors="replace")
    except asyncio.TimeoutError:
        return False, "", "git 命令超时"
    except FileNotFoundError:
        return False, "", "系统未安装 git"
    except OSError as e:
        return False, "", f"git 执行失败: {e}"


# 本工具自身的工作目录：工作树就建在这里。它不该被当成"用户的未提交变更"。
_TOOL_DIR = ".chatcoder"


def _status_lines(raw: str) -> list[str]:
    """过滤掉本工具目录产生的状态行（见 _ensure_tool_dir_ignored 的说明）。"""
    out: list[str] = []
    for line in (raw or "").splitlines():
        # porcelain 格式：XY <path>；重命名形如 "R  old -> new"
        path = line[3:] if len(line) > 3 else ""
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        path = path.strip().strip('"')
        if path.startswith(_TOOL_DIR + "/") or path == _TOOL_DIR:
            continue
        out.append(line)
    return out


async def _is_repo_dirty(repo: str) -> bool:
    """主工作区是否有**用户**未提交变更（忽略本工具自己的 .chatcoder 目录）。"""
    ok, raw, _ = await _git(repo, "status", "--porcelain")
    if not ok:
        return False
    return bool(_status_lines(raw))


async def _ensure_tool_dir_ignored(repo: str) -> None:
    """把 `.chatcoder/` 写进 `.git/info/exclude`（本地忽略，不改用户 .gitignore）。

    必要性：工作树建在 `<repo>/.chatcoder/worktrees/` 下，若不忽略，主仓库会因这个
    未跟踪目录而恒被判为"有未提交变更"——合并与删除会被自己的目录死死挡住。
    用 `info/exclude` 而非 `.gitignore`：不污染用户的版本控制内容，且立即生效。
    """
    await _ensure_excluded(repo, [f"{_TOOL_DIR}/"])


async def _ensure_excluded(repo: str, patterns: list[str]) -> None:
    """把若干忽略规则追加进仓库的 `info/exclude`（已存在的不重复写）。

    取 `--git-common-dir`：工作树与主仓库共用同一份 `info/exclude`，按 `--git-dir`
    在工作树里写会落到 `.git/worktrees/<名>/` 下，git 根本不读（plan-20261019-git-multirepo）。
    """
    try:
        ok, common, _ = await _git(repo, "rev-parse", "--git-common-dir")
        if not ok or not common.strip():
            return
        gd = Path(common.strip())
        if not gd.is_absolute():
            gd = Path(repo) / gd
        exclude = gd / "info" / "exclude"
        exclude.parent.mkdir(parents=True, exist_ok=True)
        existing = exclude.read_text(encoding="utf-8", errors="replace") if exclude.exists() else ""
        have = {ln.strip() for ln in existing.splitlines()}
        missing = [p for p in patterns if p and p not in have]
        if not missing:
            return
        line = "" if existing.endswith("\n") or not existing else "\n"
        exclude.write_text(existing + line + "\n".join(missing) + "\n", encoding="utf-8")
    except OSError:
        logger.debug("[worktree] 写入 info/exclude 失败(非阻塞)", exc_info=True)


def _norm(path: str | Path) -> str:
    """路径比较口径：正斜杠、去尾斜杠、忽略大小写（Windows）。"""
    return str(path).replace("\\", "/").rstrip("/").lower()


# ═══════════════════════════════════════════════════════════════════════
# plan-20261019-git-multirepo：工作树「成员」
#
# 工作树目录里可能有一个或多个 git 工作树：
#   - 单仓库工作树：目录本身就是某仓库的工作树（<repo>/.chatcoder/worktrees/<名>）；
#   - 工作树组（多仓库项目）：<项目根>/.chatcoder/worktrees/<名>/ 下按原目录结构放着各仓库的工作树。
# 统一按「成员」处理：每个成员记下它对应的源仓库。此前合并 / 统计 / 删除一律拿「父项目目录」当仓库，
# 子仓库的工作树（父项目根本身不是仓库）在这些操作上全都找错了仓库。
# ═══════════════════════════════════════════════════════════════════════


async def _source_repo_of(wt_dir: str) -> str | None:
    """工作树目录 → 源仓库根目录（`--git-common-dir` 的上一级）；不是关联工作树返回 None。"""
    ok, out, _ = await _git(wt_dir, "rev-parse", "--git-common-dir")
    if not ok or not out.strip():
        return None
    common = Path(out.strip())
    if not common.is_absolute():
        common = (Path(wt_dir) / common).resolve()
    if common.name != ".git":
        return None
    src = str(common.parent).replace("\\", "/")
    return None if _norm(src) == _norm(wt_dir) else src


async def worktree_members(wt_path: str) -> list[dict]:
    """工作树目录里的成员 [{rel, path, source, name, branch}]，根成员（rel 为空）在前。"""
    from app.services import git_service

    root = Path(wt_path or "")
    if not wt_path or not root.is_dir():
        return []
    dirs: list[tuple[str, Path]] = []
    if (root / ".git").is_file():
        dirs.append(("", root))
    for p in git_service.find_nested_repos(root):
        if (p / ".git").is_file():
            dirs.append((p.relative_to(root).as_posix(), p))
    members: list[dict] = []
    for rel, d in dirs:
        src = await _source_repo_of(str(d))
        if not src:
            continue
        members.append({
            "rel": rel, "path": str(d), "source": src, "name": Path(src).name,
            "branch": await _branch_of_worktree(str(d)),
        })
    return members


async def _repos_of_project(project) -> list[str]:
    """父项目目录里的全部仓库（根仓库 + 两层内的子仓库）；项目缺失或不是仓库目录时为空。"""
    from app.services import git_service

    if project is None or not getattr(project, "path", None):
        return []
    try:
        return [p for _rel, p in await git_service.repo_dirs(project.path)]
    except git_service.GitError:
        return []


def _pick_member(members: list[dict], repo: str | None) -> dict:
    """按 repo（成员相对路径）取成员；工作树组未指定仓库时要求先选择。"""
    if not members:
        raise ValueError("工作树目录不存在或已损坏，无法操作")
    raw = (repo or "").replace("\\", "/").strip()
    want = "" if raw in (".", "./") else raw.strip("/")
    if raw:
        # "." 明确指根成员（工作树组同时包含根仓库与子仓库时用来区分）
        for m in members:
            if m["rel"] == want:
                return m
        raise ValueError(f"工作树中没有仓库「{repo}」")
    if len(members) == 1:
        return members[0]
    names = "、".join(m["rel"] or m["name"] for m in members)
    raise ValueError(f"该工作树包含多个仓库（{names}），请先选择要操作的仓库")


def _force_rmtree(path: Path) -> bool:
    """强制递归删除目录，返回是否已彻底删除。

    背景：`git worktree remove` 在这些情形会失败——
      - 工作树内存在被**忽略的文件**（git ≥2.31 需要连续两次 `--force` 才肯删）；
      - Windows 上文件带只读位、或被 IDE / 杀软占用。
    此前失败后只做 `worktree prune`（仅清理 git 登记），DB 记录被删而目录留在磁盘，
    用户看到"工作树删了、文件夹还在"。这里兜底：去掉只读位后逐个删除。
    """
    import os
    import shutil
    import stat as _stat

    if not path.exists():
        return True

    def _rm_file(f: Path) -> None:
        try:
            f.unlink()
        except OSError:
            try:
                f.chmod(_stat.S_IWRITE | _stat.S_IREAD)
            except OSError:
                pass
            try:
                f.unlink()
            except OSError:
                logger.debug("[worktree] 删除文件失败(可能被占用): %s", f, exc_info=True)

    for root, _dirs, files in os.walk(path, topdown=False):
        for name in files:
            _rm_file(Path(root) / name)
    shutil.rmtree(path, ignore_errors=True)
    return not path.exists()


# ═══════════════════════════════════════════════════════════════════════
# plan-282-1441（#5）：工作树按**项目**管理（独立于会话的工作树）
#
# 设计：工作树复用 Project 表（is_worktree=True / parent_project_id / worktree_branch）——
# 它"就是一个工作区"，session.project_id 指向它即可正常建会话、跑引擎，
# 左侧面板也天然能作为独立工作区渲染。本段提供项目级 CRUD 与合并能力。
# ═══════════════════════════════════════════════════════════════════════

_WT_DIR = ".chatcoder/worktrees"


async def _project_of(db: AsyncSession, project_id: int):
    from app.services.project_service import get_project
    return await get_project(db, project_id)


async def _require_repo(project) -> None:
    """校验项目目录是 git 仓库。"""
    ok, out, _ = await _git(project.path, "rev-parse", "--is-inside-work-tree")
    if not ok or out.strip() != "true":
        raise ValueError("项目目录不是 git 仓库，无法使用工作树")


def _wt_dir_of(repo: str) -> Path:
    return Path(repo) / _WT_DIR


async def _default_branch(repo: str) -> str:
    """探测仓库的**当前分支**作为合并/工作树的基点。

    plan-282-1441（#5 修复）：此前探测失败时盲目回退 `"main"` —— 若仓库实际没有
    main 分支（空仓库尚未产生首个提交、或默认分支叫 master/其他名字），
    后续 `git worktree add ... main` 会直接失败并报
    `fatal: invalid reference: main`（用户实际遇到的报错）。
    现在：逐级回退到**真实存在**的引用，都不存在则返回空串，由调用方给出可读提示。
    """
    # 1) 当前 HEAD 指向的分支（正常有提交的仓库）
    ok, out, _ = await _git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    name = out.strip() if ok else ""
    if name and name != "HEAD":
        return name
    # 2) HEAD 游离但存在提交：用 HEAD 本身作为基点（git 接受任意 rev）
    ok, out, _ = await _git(repo, "rev-parse", "--verify", "HEAD")
    if ok and out.strip():
        return "HEAD"
    # 3) 常见默认分支名，仅在确实存在时采用
    for candidate in ("main", "master"):
        ok, out, _ = await _git(repo, "rev-parse", "--verify", candidate)
        if ok and out.strip():
            return candidate
    # 4) 空仓库：没有任何可用基点
    return ""


async def _repo_root_of(path: str) -> str | None:
    """返回 path 所属 git 仓库的**根目录**（不是仓库或不存在则返回 None）。"""
    ok, out, _ = await _git(path, "rev-parse", "--show-toplevel")
    if not ok or not out.strip():
        return None
    return out.strip().replace("\\", "/")


async def _has_commits(repo: str) -> bool:
    """仓库是否已有提交（空仓库无法作为工作树起点）。"""
    ok, out, _ = await _git(repo, "rev-parse", "--verify", "HEAD")
    return bool(ok and out.strip())


async def _branch_exists(repo: str, branch: str) -> bool:
    """本地是否存在同名分支（refs/heads）。"""
    if not branch:
        return False
    ok, out, _ = await _git(repo, "rev-parse", "--verify", f"refs/heads/{branch}")
    return bool(ok and out.strip())


async def _branch_of_worktree(wt_path: str) -> str | None:
    """读取工作树当前检出的分支名；游离 HEAD 或失败时返回 None。"""
    ok, out, _ = await _git(wt_path, "rev-parse", "--abbrev-ref", "HEAD")
    name = out.strip() if ok else ""
    if not name or name == "HEAD":
        return None
    return name


async def _delete_local_branch(repo: str, branch: str | None) -> bool:
    """删除工作树对应的本地分支（工作树摘除后调用）。

    - 跳过主分支（当前 HEAD 所在分支），避免把用户正在开发的主线删掉；
    - 分支仍被其他工作树占用时 `git branch -D` 会自行拒绝，这里只记录告警；
    - 删除分支失败不影响"工作树已删除"这一主结果，返回是否真正删掉。
    """
    if not branch:
        return False
    default = await _default_branch(repo)
    if branch == default or branch in ("main", "master"):
        logger.info("[worktree] 跳过删除主分支: %s", branch)
        return False
    ok, out, err = await _git(repo, "branch", "-D", branch)
    if not ok:
        logger.warning("[worktree] 删除分支失败 %s: %s", branch, (err or out)[:200])
        return False
    logger.info("[worktree] 已删除本地分支: %s", branch)
    return True


# 扫描子仓库时跳过的目录（构建产物/依赖/工具目录，避免误判与耗时）
_SKIP_DIRS = {
    "node_modules", "dist", "build", "target", "out", ".git",
    "venv", ".venv", "env", "__pycache__", "vendor", "bin", "obj",
}


async def _require_initial_commit(repo: str) -> None:
    """工作树必须有一个提交作为基点；空仓库给出可操作的提示。

    空仓库上 `git worktree add -b <新分支> <路径> <基点>` 无论基点写什么都不成立，
    与其让它抛 git 的原始错误（fatal: invalid reference），不如直接告诉用户该做什么。
    """
    ok, out, _ = await _git(repo, "rev-parse", "--verify", "HEAD")
    if ok and out.strip():
        return
    raise ValueError(
        "该项目仓库还没有任何提交，无法创建工作树。请先在项目目录完成一次提交"
        "（git add . && git commit -m \"init\"），或改用「新建会话」直接在该项目工作。"
    )
