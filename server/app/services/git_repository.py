"""工作台只读 Git 查询。列表保序且按批次约束并发，不缓存文件状态。"""
from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

from .git_transport import MAX_DIFF_BYTES, MAX_NEW_FILE_BYTES, GitError, _must, _run, _safe_rel


# ── 多仓库识别（plan-20261019-git-multirepo）────────────────────────────────
#
# 同一个工作目录下常有多个独立仓库（如 frontend/ 与 backend/，根目录本身不是仓库），
# 此前 Git 面板只认根目录，这种布局直接报「不是 Git 仓库」。这里统一识别项目内的仓库，
# 面板与接口按「相对项目根的子目录」（repo 参数）指定操作哪个仓库。

# 扫描时跳过的目录：依赖、构建产物、虚拟环境（与 worktree_service 的候选扫描一致）
_SCAN_SKIP = {
    "node_modules", "dist", "build", "target", "out", "venv", ".venv", "env",
    "__pycache__", "vendor", "bin", "obj",
}
# 向下扫描的层数：覆盖 frontend/、backend/ 与 apps/web、services/api 这两类常见布局
REPO_SCAN_DEPTH = 2


def has_git(path: Path) -> bool:
    """目录下有 .git（普通仓库是目录，子模块与工作树是文件）即视为仓库根。"""
    try:
        return (path / ".git").exists()
    except OSError:
        return False


def _is_scan_directory(entry: os.DirEntry) -> bool:
    if entry.name.startswith(".") or entry.name in _SCAN_SKIP:
        return False
    try:
        return entry.is_dir()
    except OSError:
        # 单个失效链接或不可访问的条目不应使可读的兄弟仓库一起消失。
        return False


def find_nested_repos(root: Path, depth: int = REPO_SCAN_DEPTH) -> list[Path]:
    """root 之下（不含 root）的仓库根目录：逐层扫描，找到仓库就不再深入它。"""
    found: list[Path] = []
    level = [root]
    for _ in range(max(0, depth)):
        nxt: list[Path] = []
        for d in level:
            try:
                # Windows 的目录枚举已带类型信息，不再为每个文件构造 Path 后重复 stat。
                # 跟随目录链接的策略、深度和同名大小写顺序与原迭代器一致。
                with os.scandir(d) as entries:
                    children = sorted(
                        (Path(e.path) for e in entries if _is_scan_directory(e)),
                        key=lambda p: p.name.lower(),
                    )
            except OSError:
                continue
            for child in children:
                if has_git(child):
                    found.append(child)
                else:
                    nxt.append(child)
        level = nxt
    # 按相对路径排序：下拉列表与工作树候选的顺序稳定、可预期（apps/web 排在 backend 前）
    return sorted(found, key=lambda p: p.relative_to(root).as_posix().lower())


def _rel_of(root: Path, path: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.as_posix()


async def repo_dirs(root_path: str) -> list[tuple[str, str]]:
    """项目内的仓库列表 [(相对路径, 绝对路径)]，根仓库的相对路径为空串、排在最前。

    项目目录本身位于某个仓库内部（打开的是仓库的子目录）时按单仓库处理，返回 [("", 项目目录)]。
    """
    root = Path(root_path)
    if not root_path or not root.is_dir():
        raise GitError("项目目录不存在")
    out: list[tuple[str, str]] = []
    if has_git(root):
        out.append(("", str(root)))
    else:
        rc, top, _ = await _run(str(root), "rev-parse", "--show-toplevel")
        if rc == 0 and top.strip():
            return [("", str(root))]
    out.extend((_rel_of(root, p), str(p)) for p in await asyncio.to_thread(find_nested_repos, root))
    return out


def repo_dir(project_path: str, repo: str | None) -> str:
    """接口里的 repo（相对项目根的子目录）→ 仓库目录；空值表示项目根（单仓库项目即仓库本身）。"""
    if not repo or not str(repo).strip() or str(repo).strip() in (".", "/"):
        return project_path
    rel = _safe_rel(str(repo).strip().strip("/"))
    path = Path(project_path) / rel
    if not path.is_dir() or not has_git(path):
        raise GitError(f"仓库不存在：{repo}")
    return str(path)


async def _repo_summary(rel: str, path: str) -> dict | None:
    """仓库下拉列表的一行：名称、分支、领先 / 落后、改动数（一次 git status 取齐）。"""
    rc, out, _ = await _run(path, "status", "--porcelain=v2", "--branch", "--untracked-files=normal")
    if rc != 0:
        return None
    branch, detached, ahead, behind, changes = None, False, 0, 0, 0
    for line in out.splitlines():
        if line.startswith("# branch.head "):
            head = line[len("# branch.head "):].strip()
            detached = head == "(detached)"
            branch = None if detached else head
        elif line.startswith("# branch.ab "):
            m = re.match(r"# branch\.ab \+(\d+) -(\d+)", line)
            if m:
                ahead, behind = int(m.group(1)), int(m.group(2))
        elif line and not line.startswith("#"):
            changes += 1
    return {
        "rel": rel, "name": Path(path).name, "path": path.replace("\\", "/"),
        "is_root": rel == "", "branch": branch, "detached": detached,
        "ahead": ahead, "behind": behind, "changes": changes,
    }


async def _inspect_many(dirs, reader, *, allow_errors: bool):
    # 多仓视图不为数百个子项目同时启动进程；保留 dirs 的稳定顺序和各端点的异常语义。
    width = 4
    result = []
    for start in range(0, len(dirs), width):
        calls = (reader(rel, path) for rel, path in dirs[start:start + width])
        result.extend(await asyncio.gather(*calls, return_exceptions=allow_errors))
    return result


async def _listed_status(_rel: str, path: str) -> dict:
    # 聚合视图只使用 git porcelain 的仓库相对路径，不返回这里的根目录或工作流状态。
    # repo_dirs 已识别的 .git 根目录不再重复 rev-parse；项目子目录仍按完整入口解析。
    return await _status_at(path) if has_git(Path(path)) else await status(path)


async def discover_repos(root_path: str) -> list[dict]:
    """识别项目内的全部仓库（根仓库在前），每个带分支与改动数，供面板的仓库切换列表使用。"""
    dirs = await repo_dirs(root_path)
    rows = await _inspect_many(dirs, _repo_summary, allow_errors=False)
    return [r for r in rows if r]


async def status_all(root_path: str) -> dict:
    """汇总项目内全部仓库的状态：路径带仓库前缀（相对项目根），与会话改动记录口径一致。

    给工具卡等「按项目看改动」的地方用：多仓库项目此前直接报「不是 Git 仓库」，工具卡里看不到改动。
    """
    dirs = await repo_dirs(root_path)
    results = await _inspect_many(dirs, _listed_status, allow_errors=True)
    merged: dict = {"repos": [], "staged": [], "unstaged": [], "untracked": [], "conflicts": []}
    first: dict | None = None
    for (rel, _p), st in zip(dirs, results):
        if isinstance(st, BaseException):
            continue
        first = first or st
        prefix = f"{rel}/" if rel else ""
        merged["repos"].append({"rel": rel, "branch": st.get("branch"), "clean": st.get("clean")})
        for key in ("staged", "unstaged", "untracked", "conflicts"):
            for e in st.get(key) or []:
                old = e.get("old_path")
                merged[key].append(_entry(prefix + e["path"], e["code"], (prefix + old) if old else None))
    if first is None:
        raise GitError("当前项目不是 Git 仓库（可在终端执行 git init 后再使用）")
    single = len(merged["repos"]) == 1
    merged.update({
        "root": root_path, "branch": first.get("branch") if single else None,
        "detached": bool(first.get("detached")) if single else False,
        "upstream": first.get("upstream") if single else None,
        "ahead": sum(int(r.get("ahead") or 0) for r in results if isinstance(r, dict)),
        "behind": sum(int(r.get("behind") or 0) for r in results if isinstance(r, dict)),
        "oid": first.get("oid") if single else None, "state": "normal",
        "clean": not any(merged[k] for k in ("staged", "unstaged", "untracked", "conflicts")),
    })
    return merged


# ── 未提交改动的增删行数（plan-20261019-toolcard-v2）─────────────────────────────
#
# 工具卡 Git 栏的「更改 +N −M」：当前分支上所有未提交改动的行数合计——已暂存 + 未暂存相对 HEAD，
# 再加上未跟踪的新文本文件（整文件算新增，与「提交时会新增多少行」的直觉一致）。

# 统计未跟踪文件时的上限：文件数、单文件大小（超过的不数，避免被构建产物 / 日志拖慢）
_STAT_UNTRACKED_MAX_FILES = 300
_STAT_UNTRACKED_MAX_BYTES = 1_000_000


def _parse_numstat(out: str) -> tuple[int, int]:
    """git diff --numstat 输出 → (新增行, 删除行)。二进制文件（- -）不计行数。"""
    add = dele = 0
    for line in out.splitlines():
        cols = line.split("\t", 2)
        if len(cols) < 3:
            continue
        a, d = cols[0], cols[1]
        if a.isdigit():
            add += int(a)
        if d.isdigit():
            dele += int(d)
    return add, dele


def _count_untracked_lines(root: str, files: list[str]) -> int:
    """未跟踪文本文件的总行数（同步，放线程里跑）。二进制 / 过大 / 读不到的文件跳过。"""
    total = 0
    for rel in files[:_STAT_UNTRACKED_MAX_FILES]:
        p = Path(root) / rel
        try:
            if not p.is_file() or p.stat().st_size > _STAT_UNTRACKED_MAX_BYTES:
                continue
            raw = p.read_bytes()
        except OSError:
            continue
        if not raw or b"\x00" in raw[:8192]:
            continue
        total += raw.count(b"\n") + (0 if raw.endswith(b"\n") else 1)
    return total


async def _repo_diff_stat(rel: str, path: str) -> dict:
    """一个仓库的卡片摘要：分支 / 领先落后 + 改动文件数 + 增删行数（两条 git 命令取齐）。"""
    # 与 status-all 一样：已识别仓库的 porcelain 给出相对仓根的状态，子目录先求真实顶层。
    # 此处不向外返回 root。实际读取未跟踪文件前仍须用 Git 确认根，防止工作树重定向。
    listed = has_git(Path(path))
    st = await _status_at(path) if listed else await status(path)
    root = st["root"]
    loose = [e["path"] for e in st["untracked"] if not e["path"].endswith("/")]
    if listed and loose:
        root = await repo_root(path)
    tracked = st["staged"] or st["unstaged"] or st["conflicts"]
    resolved = re.fullmatch(r"[a-fA-F0-9]{12}", st.get("oid") or "")
    if resolved and not tracked:
        # 同一份完整 porcelain 中没有受跟踪改动。未跟踪文件在下方单独计数。
        add, dele = 0, 0
    elif resolved or await _has_head(root):
        out = await _must(root, "diff", "HEAD", "--numstat", "--no-renames", "--no-ext-diff")
        add, dele = _parse_numstat(out)
    else:
        # 还没有任何提交：已暂存（相对空树）与未暂存各算一次
        a1, d1 = _parse_numstat(await _must(root, "diff", "--cached", "--numstat", "--no-renames", "--no-ext-diff"))
        a2, d2 = _parse_numstat(await _must(root, "diff", "--numstat", "--no-renames", "--no-ext-diff"))
        add, dele = a1 + a2, d1 + d2
    if loose:
        add += await asyncio.to_thread(_count_untracked_lines, root, loose)
    paths = {e["path"] for key in ("staged", "unstaged", "conflicts") for e in st[key]} | set(loose)
    files = len(paths)
    return {
        "rel": rel, "name": Path(path).name,
        "branch": st["branch"], "detached": st["detached"], "oid": st["oid"],
        "ahead": st["ahead"], "behind": st["behind"],
        "files": files, "additions": add, "deletions": dele,
    }


async def diff_stat(root_path: str) -> dict:
    """项目内全部仓库的卡片摘要（并列出各仓库，供多仓库项目分别展示）与改动合计。"""
    dirs = await repo_dirs(root_path)
    results = await _inspect_many(dirs, _repo_diff_stat, allow_errors=True)
    repos = [r for r in results if not isinstance(r, BaseException)]
    if not repos:
        raise GitError("当前项目不是 Git 仓库（可在终端执行 git init 后再使用）")
    return {
        "additions": sum(r["additions"] for r in repos),
        "deletions": sum(r["deletions"] for r in repos),
        "files": sum(r["files"] for r in repos),
        "repos": repos,
    }


async def repo_root(path: str) -> str:
    """返回仓库根目录；不是 Git 仓库时给出中文提示。"""
    if not path or not Path(path).is_dir():
        raise GitError("项目目录不存在")
    rc, out, _ = await _run(path, "rev-parse", "--show-toplevel")
    if rc != 0 or not out.strip():
        raise GitError("当前项目不是 Git 仓库（可在终端执行 git init 后再使用）")
    return out.strip()


async def _has_head(root: str) -> bool:
    rc, _, _ = await _run(root, "rev-parse", "--verify", "-q", "HEAD")
    return rc == 0


# ── 状态 ─────────────────────────────────────────────────────────────────────

_STATUS_LETTER = {"M": "modified", "A": "added", "D": "deleted", "R": "renamed", "C": "copied", "T": "typechange", "U": "unmerged"}


def _entry(path: str, code: str, old: str | None = None) -> dict:
    return {"path": path, "code": code, "old_path": old}


async def status(path: str) -> dict:
    return await _status_at(await repo_root(path))


async def _status_at(root: str) -> dict:
    # plan-20261017-frontend-polish：normal 会把未跟踪的整个目录折叠成一条（尾部带 /），
    # 界面上就会把目录当成文件列出来；all 逐文件返回，只显示真正的文件。
    out = await _must(root, "status", "--porcelain=v2", "--branch", "--untracked-files=all")
    info: dict = {"branch": None, "detached": False, "upstream": None, "ahead": 0, "behind": 0, "oid": None}
    staged: list[dict] = []
    unstaged: list[dict] = []
    untracked: list[dict] = []
    conflicts: list[dict] = []
    for line in out.splitlines():
        if line.startswith("# branch.head "):
            head = line[len("# branch.head "):].strip()
            info["detached"] = head == "(detached)"
            info["branch"] = None if info["detached"] else head
        elif line.startswith("# branch.oid "):
            info["oid"] = line[len("# branch.oid "):].strip()[:12]
        elif line.startswith("# branch.upstream "):
            info["upstream"] = line[len("# branch.upstream "):].strip()
        elif line.startswith("# branch.ab "):
            m = re.match(r"# branch\.ab \+(\d+) -(\d+)", line)
            if m:
                info["ahead"], info["behind"] = int(m.group(1)), int(m.group(2))
        elif line.startswith("1 "):
            parts = line.split(" ", 8)
            xy, p = parts[1], parts[8]
            if xy[0] != ".":
                staged.append(_entry(p, xy[0]))
            if xy[1] != ".":
                unstaged.append(_entry(p, xy[1]))
        elif line.startswith("2 "):
            parts = line.split(" ", 9)
            xy = parts[1]
            p, _, orig = parts[9].partition("\t")
            if xy[0] != ".":
                staged.append(_entry(p, xy[0], orig or None))
            if xy[1] != ".":
                unstaged.append(_entry(p, xy[1], orig or None))
        elif line.startswith("u "):
            parts = line.split(" ", 10)
            conflicts.append(_entry(parts[10], parts[1]))
        elif line.startswith("? "):
            untracked.append(_entry(line[2:], "?"))
    state = "normal"
    git_dir = Path(root) / ".git"
    if (git_dir / "MERGE_HEAD").exists():
        state = "merging"
    elif (git_dir / "rebase-merge").exists() or (git_dir / "rebase-apply").exists():
        state = "rebasing"
    return {
        "root": root, **info, "state": state,
        "staged": staged, "unstaged": unstaged, "untracked": untracked, "conflicts": conflicts,
        "clean": not (staged or unstaged or untracked or conflicts),
    }


# ── 差异 ─────────────────────────────────────────────────────────────────────

async def diff(path: str, file: str, staged: bool = False) -> dict:
    root = await repo_root(path)
    rel = _safe_rel(file)
    full = Path(root) / rel
    # 未跟踪的新文件没有 diff：整文件作为新增内容展示
    if not staged:
        rc, out, _ = await _run(root, "ls-files", "--error-unmatch", "--", rel)
        if rc != 0:
            if not full.is_file():
                return {"path": rel, "text": "", "truncated": False, "binary": False, "new": False}
            # 只读上限字节：大文件不整体载入内存
            with full.open("rb") as fh:
                raw = fh.read(MAX_NEW_FILE_BYTES + 1)
            if b"\x00" in raw[:8192]:
                return {"path": rel, "text": "", "truncated": False, "binary": True, "new": True}
            text = raw[:MAX_NEW_FILE_BYTES].decode("utf-8", errors="replace")
            return {"path": rel, "text": text, "truncated": len(raw) > MAX_NEW_FILE_BYTES, "binary": False, "new": True}
    args = ["diff", "--no-ext-diff", "-U3"]
    if staged:
        args.append("--cached")
    args += ["--", rel]
    out = await _must(root, *args)
    if any(line.startswith("Binary files ") for line in out.splitlines()[:10]):
        return {"path": rel, "text": "", "truncated": False, "binary": True, "new": False}
    truncated = len(out.encode("utf-8")) > MAX_DIFF_BYTES
    text = out.encode("utf-8")[:MAX_DIFF_BYTES].decode("utf-8", errors="ignore") if truncated else out
    return {"path": rel, "text": text, "truncated": truncated, "binary": False, "new": False}
