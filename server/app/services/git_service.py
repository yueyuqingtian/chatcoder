"""Git 常规操作服务（plan-20261017-goal12 项 5）。

面向右侧面板的「Git」标签页：仓库状态、变更差异、暂存 / 取消暂存 / 丢弃、提交、
拉取 / 推送 / 抓取、提交历史、分支（切换 / 新建 / 删除）、冲突处理（采用我方 / 对方 / 中止合并）。

安全约定：
  - 所有命令以非交互方式运行（GIT_TERMINAL_PROMPT=0、GIT_EDITOR=true），凭据缺失时直接失败而不是挂起；
  - 路径参数必须是仓库内的相对路径，拒绝 `..`、绝对路径与盘符；
  - 丢弃变更、删除分支等不可逆操作只在这里执行，前端必须先确认；
  - 输出做长度上限，超大 diff 截断并标注，避免阻塞界面。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Literal

# 保留原导出路径。网络与修改操作不复用针对只读目录的快速路径。
from .git_transport import (
    CONNECT_TIMEOUT as CONNECT_TIMEOUT,
    GitError as GitError,
    LOCAL_TIMEOUT as LOCAL_TIMEOUT,
    MAX_DIFF_BYTES as MAX_DIFF_BYTES,
    MAX_NEW_FILE_BYTES as MAX_NEW_FILE_BYTES,
    NETWORK_TIMEOUT as NETWORK_TIMEOUT,
    ProgressCb as ProgressCb,
    _ACTIVE_SYNC_OPS as _ACTIVE_SYNC_OPS,
    _ACTIVE_SYNC_PROCS as _ACTIVE_SYNC_PROCS,
    _CANCELLED_SYNC_OPS as _CANCELLED_SYNC_OPS,
    _PROXY_ENV as _PROXY_ENV,
    _UNMERGED as _UNMERGED,
    _emit_progress as _emit_progress,
    _git_config_has_proxy as _git_config_has_proxy,
    _kill as _kill,
    _must as _must,
    _pump as _pump,
    _run as _run,
    _safe_paths as _safe_paths,
    _safe_rel as _safe_rel,
    _ssl_backend as _ssl_backend,
)
from .git_repository import (
    REPO_SCAN_DEPTH as REPO_SCAN_DEPTH,
    _SCAN_SKIP as _SCAN_SKIP,
    _STATUS_LETTER as _STATUS_LETTER,
    _STAT_UNTRACKED_MAX_BYTES as _STAT_UNTRACKED_MAX_BYTES,
    _STAT_UNTRACKED_MAX_FILES as _STAT_UNTRACKED_MAX_FILES,
    _count_untracked_lines as _count_untracked_lines,
    _entry as _entry,
    _has_head as _has_head,
    _inspect_many as _inspect_many,
    _listed_status as _listed_status,
    _parse_numstat as _parse_numstat,
    _rel_of as _rel_of,
    _repo_diff_stat as _repo_diff_stat,
    _repo_summary as _repo_summary,
    _status_at as _status_at,
    diff as diff,
    diff_stat as diff_stat,
    discover_repos as discover_repos,
    find_nested_repos as find_nested_repos,
    has_git as has_git,
    repo_dir as repo_dir,
    repo_dirs as repo_dirs,
    repo_root as repo_root,
    status as status,
    status_all as status_all,
)


MAX_PATCH_BYTES = 200 * 1024


async def apply_patch_to_index(path: str, patch: str, reverse: bool = False) -> None:
    """将 unified diff 补丁片段应用到暂存区（支持 hunk 块级暂存与取消暂存）。"""
    root = await repo_root(path)
    if not patch or not patch.strip():
        raise GitError("补丁内容不能为空")
    text = patch if patch.endswith("\n") else patch + "\n"
    raw = text.encode("utf-8")
    if len(raw) > MAX_PATCH_BYTES:
        raise GitError("补丁内容过大，请改用整文件暂存")
    args = ["apply", "--cached", "--unidiff-zero"]
    if reverse:
        args.append("--reverse")
    await _must(root, *args, stdin=raw)


# ── 暂存 / 提交 ──────────────────────────────────────────────────────────────

async def stage(path: str, paths: list[str]) -> None:
    root = await repo_root(path)
    await _must(root, "add", "-A", "--", *_safe_paths(paths))


async def unstage(path: str, paths: list[str]) -> None:
    root = await repo_root(path)
    rels = _safe_paths(paths)
    if await _has_head(root):
        await _must(root, "reset", "-q", "HEAD", "--", *rels)
    else:
        # 无 HEAD 且文件处于 AM（已暂存又在工作区修改）时，不加 -f 会被 git rm --cached 拒绝
        await _must(root, "rm", "-r", "--cached", "-f", "-q", "--", *rels)


async def discard(path: str, paths: list[str], untracked: list[str], *, preserve_index: bool = False) -> None:
    """丢弃工作区改动：已跟踪文件恢复到 HEAD（同时取消暂存），未跟踪文件直接删除。调用方须先确认。"""
    root = await repo_root(path)
    rels = _safe_paths(paths)
    untracked_set = set(_safe_paths(untracked)) if untracked else set()
    tracked = [p for p in rels if p not in untracked_set]
    if tracked and preserve_index:
        # plan-771-3177：工作区一栏只撤销 Index → Worktree，不覆盖同一文件已暂存的修改。
        await _must(root, "restore", "--worktree", "--", *tracked)
    elif tracked:
        if await _has_head(root):
            # HEAD 中不存在的文件（新加入暂存区的文件）没有可检出的版本，checkout 会整批失败：
            # 这类文件取消暂存后直接删除，其余的检出 HEAD 版本
            in_head = set((await _must(root, "ls-tree", "-r", "--name-only", "HEAD", "--", *tracked)).splitlines())
            restore = [p for p in tracked if p in in_head]
            fresh = [p for p in tracked if p not in in_head]
            if restore:
                await _must(root, "checkout", "HEAD", "--", *restore)
            if fresh:
                await _must(root, "rm", "--cached", "-f", "-q", "--", *fresh)
                for rel in fresh:
                    target = Path(root) / rel
                    if target.is_file():
                        target.unlink()
        else:
            await _must(root, "rm", "-r", "--cached", "-q", "--", *tracked)
            for rel in tracked:
                target = Path(root) / rel
                if target.is_file():
                    target.unlink()
    rootp = Path(root).resolve()
    # 嵌套仓库在本仓库里以未跟踪目录（`sub/`）的形式出现在 porcelain 输出中。git clean -fd 会跳过
    # 内嵌仓库，而下面的 rmtree 不会——先整体预检并拒绝，避免一次「丢弃未跟踪」删掉整棵含 .git
    # 的目录（分支、stash 一并不可恢复），也避免删到一半才报错留下半删除状态。
    for rel in untracked_set:
        target = rootp / rel
        if target.is_dir() and (target / ".git").exists():
            raise GitError(f"拒绝删除包含 .git 的未跟踪目录：{rel}")
    for rel in untracked_set:
        target = rootp / rel
        if rootp != target.parent.resolve() and rootp not in target.parent.resolve().parents:
            raise GitError(f"拒绝删除仓库外的路径：{rel}")
        if target.is_symlink():
            target.unlink()
        elif target.is_dir():
            import shutil
            shutil.rmtree(target, ignore_errors=True)
        elif target.exists():
            target.unlink()


async def commit(path: str, message: str, amend: bool = False) -> str:
    root = await repo_root(path)
    msg = message.strip()
    if not msg and not amend:
        raise GitError("提交信息不能为空")
    staged = await _run(root, "diff", "--cached", "--quiet")
    if staged[0] == 0 and not amend:
        raise GitError("没有已暂存的改动，请先暂存要提交的文件")
    if msg:
        args = ["commit", "-F", "-", *(["--amend"] if amend else [])]
        await _must(root, *args, stdin=msg.encode("utf-8"))
    else:
        await _must(root, "commit", "--amend", "--no-edit")
    sha = (await _must(root, "rev-parse", "--short", "HEAD")).strip()
    return sha


async def reset_soft_last(path: str) -> dict:
    """撤销最近一次提交（git reset --soft HEAD~1），保留改动在暂存区并返回旧提交说明。"""
    root = await repo_root(path)
    if not await _has_head(root):
        raise GitError("当前仓库尚无任何提交，无法撤销")
    rc, _, _ = await _run(root, "rev-parse", "--verify", "-q", "HEAD~1")
    if rc != 0:
        raise GitError("当前为首次提交，无法撤销")
    prev_sha = (await _must(root, "rev-parse", "--short", "HEAD")).strip()
    prev_msg = (await _must(root, "log", "-1", "--pretty=%B")).strip("\n")
    await _must(root, "reset", "--soft", "HEAD~1")
    return {"ok": True, "previous_sha": prev_sha, "message": prev_msg}


# ── 远端同步 ─────────────────────────────────────────────────────────────────

# plan-522-2209：连接类错误的特征词。只有命中这些才判定「连不上远端」；
# 认证失败、仓库不存在等交给真正的命令去报原文，不要替换成误导性的「请检查网络」。
_CONNECT_ERROR_HINTS = (
    "could not resolve host", "failed to connect", "connection timed out", "connection reset",
    "operation timed out", "connection refused", "unable to access", "ssl", "tls",
    "proxy", "schannel", "recv failure", "send failure", "empty reply from server",
)

# 连接失败时给用户的文案：不提 git 原文，直接说清「查网络或代理」
_CONNECT_FAIL_TEXT = "无法连接远端仓库，请检查网络或代理设置后重试"


async def _ensure_reachable(root: str, upstream: str | None, proc_key: str | None = None) -> None:
    """联网操作前先探一次连通性，连不上就立刻失败。

    plan-522-2209：此前只有 NETWORK_TIMEOUT=180 兜底，连接阶段就挂死也要等满 180 秒，
    用户全程只看到按钮变灰。这里用 ls-remote 做 20 秒短探测，把「连不上」提前暴露。
    没有上游分支的仓库（如刚 init 的本地仓库）不探测——那不是网络问题，交给 sync 的分支处理。
    """
    if not upstream:
        return
    remote = upstream.split("/", 1)[0] or "origin"
    try:
        code, _out, err = await _run(root, "ls-remote", "--exit-code", "--heads", remote,
                                     timeout=CONNECT_TIMEOUT, network=True, proc_key=proc_key)
    except GitError as e:
        # plan-522-2209：只有探测超时才归为连接问题；「未安装 git」「git 执行失败」与用户取消
        # 等属于明确状态，原样抛出，不要包装成「请检查网络或代理」把用户带偏。
        msg = str(e)
        if "未安装 git" in msg or "执行失败" in msg or "已取消同步操作" in msg:
            raise
        raise GitError(_CONNECT_FAIL_TEXT) from None
    if code == 0:
        return
    if any(h in (err or "").lower() for h in _CONNECT_ERROR_HINTS):
        raise GitError(_CONNECT_FAIL_TEXT)


async def cancel_sync(op_id: str) -> bool:
    """根据 op_id 主动终止正在执行的同步 git 子进程，避免进程卡死并持有 index.lock。"""
    key = (op_id or "").strip()
    if not key:
        return False
    proc = _ACTIVE_SYNC_PROCS.get(key)
    if proc is not None:
        _CANCELLED_SYNC_OPS.add(key)
        await _kill(proc)
        return True
    if key in _ACTIVE_SYNC_OPS:
        _CANCELLED_SYNC_OPS.add(key)
        return True
    return False


async def sync(path: str, action: Literal["fetch", "pull", "push"],
               on_progress: ProgressCb | None = None,
               op_id: str | None = None) -> dict:
    """抓取 / 拉取 / 推送。

    plan-20261017-git-conflict：拉取产生冲突时不再以错误返回——git 已经把冲突写进工作区，
    界面需要拿到冲突文件清单直接进入处理流程，而不是只看到一句「拉取失败」。

    plan-522-2209：联网命令一律 network=True（按配置走 openssl 后端）、带 --progress，
    并支持 on_progress 回调逐行接收进度；本地前置检查仍先做，避免为一个必然失败的拉取白等探测。
    """
    key = (op_id or "").strip() or None
    if key:
        _ACTIVE_SYNC_OPS.add(key)
    try:
        root = await repo_root(path)
        st = await status(path)
        if action == "fetch":
            await _ensure_reachable(root, st["upstream"], proc_key=key)
            out = await _must(root, "fetch", "--progress", "--prune", timeout=NETWORK_TIMEOUT,
                              network=True, on_progress=on_progress, proc_key=key)
        elif action == "pull":
            if st["detached"]:
                raise GitError("当前是游离 HEAD，无法拉取，请先切换到分支")
            if not st["upstream"]:
                raise GitError("当前分支没有设置上游分支，请在终端执行 git push -u 后再拉取")
            if st["conflicts"]:
                raise GitError("存在未解决的冲突，请先处理冲突")
            await _ensure_reachable(root, st["upstream"], proc_key=key)
            code, out, err = await _run(root, "pull", "--progress", "--no-rebase", "--no-edit",
                                        timeout=NETWORK_TIMEOUT, network=True,
                                        on_progress=on_progress, proc_key=key)
            if code != 0:
                # 冲突不是错误：git 已把冲突写进工作区，界面据此直接进入冲突处理
                after = await status(path)
                if after["conflicts"] or after["state"] in ("merging", "rebasing"):
                    return {
                        "output": (out + "\n" + err).strip(),
                        "conflict": True,
                        "conflicts": [c["path"] for c in after["conflicts"]],
                        "state": after["state"],
                    }
                raise GitError((err or out or "拉取失败").strip())
            return {"output": (out or "完成").strip(), "conflict": False, "conflicts": [], "state": "normal"}
        else:
            if st["detached"] or not st["branch"]:
                raise GitError("当前是游离 HEAD，无法推送")
            await _ensure_reachable(root, st["upstream"], proc_key=key)
            if st["upstream"]:
                out = await _must(root, "push", "--progress", timeout=NETWORK_TIMEOUT,
                                  network=True, on_progress=on_progress, proc_key=key)
            else:
                out = await _must(root, "push", "--progress", "-u", "origin", st["branch"],
                                  timeout=NETWORK_TIMEOUT, network=True,
                                  on_progress=on_progress, proc_key=key)
        return {"output": (out or "完成").strip(), "conflict": False, "conflicts": [], "state": st["state"]}
    finally:
        if key:
            _ACTIVE_SYNC_OPS.discard(key)
            _CANCELLED_SYNC_OPS.discard(key)


# ── 历史 ─────────────────────────────────────────────────────────────────────

_SHA_RE = re.compile(r"[0-9a-fA-F]{4,64}")


def _commit_sha(sha: str) -> str:
    """提交号只接受十六进制串，避免把用户输入当作 git 选项或revision 表达式拼进命令。"""
    s = (sha or "").strip()
    if not _SHA_RE.fullmatch(s):
        raise GitError("提交号不合法")
    return s


def _parse_refs(raw: str, remotes: set[str]) -> list[dict]:
    """%D 装饰（如 `HEAD -> main, origin/main, tag: v1`）→ 分类后的引用列表，供历史行上的标签展示。"""
    refs: list[dict] = []
    for item in (s.strip() for s in raw.split(",")):
        if not item:
            continue
        if item.startswith("HEAD -> "):
            refs.append({"name": "HEAD", "kind": "head"})
            refs.append({"name": item[len("HEAD -> "):], "kind": "branch"})
        elif item == "HEAD":
            refs.append({"name": "HEAD", "kind": "head"})
        elif item.startswith("tag: "):
            refs.append({"name": item[len("tag: "):], "kind": "tag"})
        elif "/" in item and item.split("/", 1)[0] in remotes:
            refs.append({"name": item, "kind": "remote"})
        else:
            refs.append({"name": item, "kind": "branch"})
    return refs


async def _history_root(path: str) -> str | None:
    """只供两个只读列表使用。与写路径分开，不缓存 HEAD，也不把空仓当成错误。"""
    if not path or not Path(path).is_dir():
        raise GitError("项目目录不存在")
    rc, out, _ = await _run(path, "rev-parse", "--show-toplevel", "--revs-only", "HEAD")
    if not rc:
        lines = out.rstrip("\r\n").split("\n")
        if lines[0].strip() and len(lines) == 1:
            return None
        if len(lines) == 2 and lines[0].strip() and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", lines[1]):
            return lines[0].strip()
    # 兼容格式异常、旧 Git 及原来的无仓库错误。
    root = await repo_root(path)
    return root if await _has_head(root) else None


async def log(path: str, limit: int = 40, skip: int = 0) -> list[dict]:
    root = await _history_root(path)
    if root is None:
        return []
    limit = max(1, min(limit, 200))
    skip = max(0, min(skip, 100_000))
    remotes: set[str] | None = None
    out = await _must(root, "log", f"-n{limit}", f"--skip={skip}", "--date=iso-strict",
                      "--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1f%P%x1f%D%x1e")
    rows: list[dict] = []
    for rec in out.split("\x1e"):
        rec = rec.strip("\n")
        if not rec:
            continue
        parts = rec.split("\x1f")
        if len(parts) < 7:
            continue
        # 只有含斜线的装饰才可能命中 _parse_refs 的远端判定。请求内最多读一次本地配置。
        if remotes is None and "/" in parts[6]:
            remotes = set((await _must(root, "remote")).split())
        rows.append({
            "sha": parts[0], "short": parts[1], "author": parts[2], "date": parts[3], "subject": parts[4],
            "parents": parts[5].split(), "refs": _parse_refs(parts[6], remotes or set()),
        })
    return rows


def _detail_files(names: str, numstat: str) -> list[dict]:
    counts: dict[str, tuple[int | None, int | None]] = {}
    for line in numstat.splitlines():
        cols = line.split("\t", 2)
        if len(cols) == 3:
            a, d, p = cols
            counts[p] = (None if a == "-" else int(a), None if d == "-" else int(d))
    files: list[dict] = []
    for line in names.splitlines():
        cols = line.split("\t")
        if len(cols) < 2:
            continue
        p = cols[-1]
        add, dele = counts.get(p, (None, None))
        files.append({"path": p, "code": cols[0][:1], "additions": add, "deletions": dele})
    return files


def _raw_detail(raw: str) -> list[dict] | None:
    """--no-renames 下每个 raw 头恰有一个对应的 numstat。不可配对则回到原命令。"""
    names, stats, paths, counts = [], [], [], []
    for line in raw.splitlines():
        if not line:
            continue
        if line.startswith(":"):
            header, delimiter, path = line.partition("\t")
            fields = header.split()
            if (not delimiter or len(fields) != 5 or fields[4] not in {"A", "M", "D", "T"}
                    or "\t" in path or not path):
                return None
            names.append(fields[4] + "\t" + path)
            paths.append(path)
        else:
            fields = line.split("\t", 2)
            if len(fields) != 3 or any(v != "-" and not v.isdecimal() for v in fields[:2]):
                return None
            stats.append(line)
            counts.append(fields[2])
    if paths != counts:
        return None
    return _detail_files("\n".join(names), "\n".join(stats))


async def _detail_record(root: str, ref: str) -> tuple[list[str], list[dict]]:
    fmt = "--pretty=format:%H%x1f%an%x1f%ae%x1f%ad%x1f%P%x1f%B"
    # 在一个提交对象上同时读取元数据、状态和行数。NUL 分隔完整正文（可含换行和 U+001F）。
    rc, out, _ = await _run(
        root, "diff-tree", "--root", "-r", "--always", "--no-renames", "--date=iso-strict",
        fmt + "%x00", "--raw", "--numstat", ref,
    )
    if rc == 0:
        meta, delimiter, raw = out.partition("\x00")
        parts = meta.split("\x1f", 5)
        if delimiter and len(parts) == 6 and parts[0].startswith(ref.lower()):
            files = _raw_detail(raw)
            if files is not None and not (files and len(parts[4].split()) > 1):
                return parts, files
    # 保留旧 Git、标签对象、异常格式和未知提交原错误语义。
    meta = await _must(root, "show", "-s", "--date=iso-strict", fmt, ref)
    parts = meta.split("\x1f", 5)
    if len(parts) < 6:
        raise GitError("无法读取该提交")
    base = ["diff-tree", "--root", "--no-commit-id", "-r", "--no-renames"]
    numstat = await _must(root, *base, "--numstat", parts[0])
    names = await _must(root, *base, "--name-status", parts[0])
    return parts, _detail_files(names, numstat)


async def commit_detail(path: str, sha: str) -> dict:
    """单个提交的元信息、完整提交信息与变更文件（含增删行数）。

    merge 提交的 diff-tree 不输出文件（与 git log 的默认行为一致），这里如实标记 merge，由前端说明。
    """
    root = await repo_root(path)
    ref = _commit_sha(sha)
    parts, files = await _detail_record(root, ref)
    full, author, email, date, parents_raw, body = parts
    message = body.strip("\n")
    parents = parents_raw.split()
    return {
        "sha": full, "short": full[:7], "author": author, "email": email, "date": date,
        "subject": message.split("\n", 1)[0].strip(), "message": message,
        "parents": parents, "merge": len(parents) > 1, "files": files,
        "additions": sum(f["additions"] or 0 for f in files),
        "deletions": sum(f["deletions"] or 0 for f in files),
    }


async def commit_diff(path: str, sha: str, file: str) -> dict:
    """某个提交里单个文件的差异（与 diff() 同一返回结构，便于前端复用渲染）。"""
    root = await repo_root(path)
    ref = _commit_sha(sha)
    rel = _safe_rel(file)
    out = await _must(root, "show", "--format=", "--no-ext-diff", "-U3", "--no-renames", ref, "--", rel)
    if "Binary files" in out[:200]:
        return {"path": rel, "text": "", "truncated": False, "binary": True, "new": False}
    truncated = len(out.encode("utf-8")) > MAX_DIFF_BYTES
    text = out.encode("utf-8")[:MAX_DIFF_BYTES].decode("utf-8", errors="ignore") if truncated else out
    return {"path": rel, "text": text, "truncated": truncated, "binary": False, "new": False}


# ── 分支 ─────────────────────────────────────────────────────────────────────

async def branches(path: str) -> dict:
    root = await repo_root(path)
    out = await _must(root, "for-each-ref", "--format=%(refname)%09%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(committerdate:iso-strict)",
                      "refs/heads", "refs/remotes")
    local: list[dict] = []
    remote: list[dict] = []
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 5:
            continue
        ref, short, head, upstream, date = parts[0], parts[1], parts[2], parts[3], parts[4]
        if ref.startswith("refs/remotes/"):
            if short.endswith("/HEAD"):
                continue
            remote.append({"name": short, "date": date})
        else:
            local.append({"name": short, "current": head == "*", "upstream": upstream or None, "date": date})
    local.sort(key=lambda b: (not b["current"], b["name"]))
    remote.sort(key=lambda b: b["name"])
    return {"local": local, "remote": remote}


async def branch_action(path: str, action: Literal["checkout", "create", "delete"], name: str,
                        base: str | None = None, force: bool = False,
                        on_dirty: Literal["stash", "discard"] | None = None) -> dict:
    """分支切换 / 创建 / 删除。

    plan-20261017-git-conflict：切换分支时若未提交改动会被覆盖，返回 switched=False 与文件清单，
    由界面让用户选择「暂存后切换」或「放弃改动后切换」；可恢复的情况不当作失败。
    """
    root = await repo_root(path)
    name = name.strip()
    if not name or not re.match(r"^[A-Za-z0-9._/-]+$", name) or name.startswith("-"):
        raise GitError("分支名格式不正确")
    if base is not None and (not re.match(r"^[A-Za-z0-9._/-]+$", base) or base.startswith("-")):
        raise GitError("基于的分支或提交格式不正确")
    if action == "checkout":
        before = await status(path)
        stashed = False
        if not before["clean"] and on_dirty == "stash":
            await _must(root, "stash", "push", "-u", "-m", "chatcoder: 切换分支前自动暂存")
            stashed = True
        elif not before["clean"] and on_dirty == "discard":
            # 「放弃改动再切换」须同时清掉已暂存的改动：先取消暂存，再丢弃工作区改动与新文件
            staged_paths = [e["path"] for e in before["staged"]]
            if staged_paths:
                await unstage(path, staged_paths)
            after_unstage = await status(path)
            await discard(path, [e["path"] for e in after_unstage["unstaged"]],
                          [e["path"] for e in after_unstage["untracked"]])
        # 远端分支：本地已有同名分支时直接切换到它，避免 --track 因重名失败
        remote_ref = "/" in name and (await _run(root, "show-ref", "--verify", "-q", f"refs/remotes/{name}"))[0] == 0
        # 用 switch 而不是 checkout：checkout 在找不到同名分支时会把名字当作路径，
        # 例如分支名填 README.md 会把该文件恢复成索引版本、静默丢弃本地改动；switch 只接受分支
        if remote_ref:
            local = name.split("/", 1)[1]
            has_local = (await _run(root, "show-ref", "--verify", "-q", f"refs/heads/{local}"))[0] == 0
            args = ["switch", local] if has_local else ["switch", "--track", name]
        else:
            args = ["switch", name]
        code, out, err = await _run(root, *args)
        if code != 0:
            if stashed:
                await _run(root, "stash", "pop")  # 切不过去就把改动还回去
            msg = (err or out).strip()
            now = await status(path)
            blocked = list(dict.fromkeys(e["path"] for e in now["staged"] + now["unstaged"] + now["untracked"]))
            # 只有 git 明确因「本地改动会被覆盖」拒绝时才交给界面让用户选择；
            # 分支不存在等其它失败照实报错，不能误弹「本地改动阻止切换」
            if blocked and "overwritten" in msg.lower():
                return {"switched": False, "reason": "dirty", "files": blocked, "output": msg}
            raise GitError(msg or "切换分支失败")
        if stashed:
            pcode, pout, perr = await _run(root, "stash", "pop")
            if pcode != 0:
                after = await status(path)
                return {
                    "switched": True, "stashed": True,
                    "conflict": bool(after["conflicts"]),
                    "conflicts": [c["path"] for c in after["conflicts"]],
                    "state": after["state"],
                    "output": (pout + "\n" + perr).strip() or "已切换分支，但暂存的改动未能自动恢复。",
                }
        return {"switched": True, "stashed": stashed, "conflict": False, "conflicts": [],
                "state": (await status(path))["state"], "output": (out or f"已切换到 {name}").strip()}
    if action == "create":
        args = ["checkout", "-b", name]
        if base:
            args.append(base)
        out = await _must(root, *args)
        return {"switched": True, "created": True, "output": (out or f"已创建并切换到 {name}").strip()}
    st = await status(path)
    if st["branch"] == name:
        raise GitError("不能删除当前分支，请先切换到其他分支")
    out = await _must(root, "branch", "-D" if force else "-d", name)
    return {"deleted": True, "output": (out or f"已删除 {name}").strip()}


# ── 冲突与合并 ───────────────────────────────────────────────────────────────

async def resolve_conflict(path: str, file: str, side: Literal["ours", "theirs"]) -> None:
    root = await repo_root(path)
    rel = _safe_rel(file)
    await _must(root, "checkout", f"--{side}", "--", rel)
    await _must(root, "add", "--", rel)


async def abort_merge(path: str) -> None:
    root = await repo_root(path)
    if not (Path(root) / ".git" / "MERGE_HEAD").exists():
        raise GitError("当前没有进行中的合并")
    await _must(root, "merge", "--abort")


# ── 贮藏（Stash）─────────────────────────────────────────────────────────────

_STASH_REF_RE = re.compile(r"stash@\{(\d+)\}")
_STASH_BRANCH_RE = re.compile(r"^(?:WIP on|On)\s+([^:]+):\s*(.*)$")


def _stash_ref(index: int) -> str:
    if index < 0:
        raise GitError("贮藏索引无效")
    return f"stash@{{{index}}}"


async def stash_list(path: str) -> list[dict]:
    """列出当前仓库的全部贮藏记录。无提交或无贮藏时返回空列表。"""
    root = await _history_root(path)
    if root is None:
        return []
    # 使用 %aI 输出严格 ISO 日期而避免传 --date=iso-strict，否则 git 会把 %gd 里的 stash@{0} 改写成日期串
    out = await _must(root, "stash", "list", "--format=%gd%x1f%gs%x1f%aI%x1f%H")
    rows: list[dict] = []
    for i, line in enumerate(out.splitlines()):
        if not line.strip():
            continue
        parts = line.split("\x1f", 3)
        if len(parts) < 4:
            continue
        ref, raw_msg, date, sha = parts
        m_idx = _STASH_REF_RE.search(ref)
        idx = int(m_idx.group(1)) if m_idx else i
        m_br = _STASH_BRANCH_RE.match(raw_msg)
        if m_br:
            branch: str | None = m_br.group(1).strip() or None
            message = m_br.group(2).strip() or raw_msg
        else:
            branch = None
            message = raw_msg
        rows.append({
            "ref": ref,
            "index": idx,
            "message": message,
            "date": date,
            "sha": sha,
            "branch": branch,
        })
    return rows


async def stash_push(
    path: str,
    message: str = "",
    include_untracked: bool = True,
    paths: list[str] | None = None,
) -> dict:
    """将工作区改动存入新贮藏；工作区干净时拒绝。"""
    root = await repo_root(path)
    st = await status(path)
    if st["clean"]:
        raise GitError("当前没有可贮藏的改动")
    if not include_untracked and not (st["staged"] or st["unstaged"] or st["conflicts"]):
        raise GitError("当前没有可贮藏的已跟踪改动")
    if not await _has_head(root):
        raise GitError("当前仓库尚无任何提交，无法创建贮藏")
    args = ["stash", "push"]
    if include_untracked:
        args.append("-u")
    msg = (message or "").strip()
    if msg:
        args += ["-m", msg]
    if paths:
        rels = _safe_paths(paths)
        args += ["--", *rels]
    out = await _must(root, *args)
    if "No local changes to save" in out:
        raise GitError("当前没有可贮藏的改动")
    return {"ok": True, "output": out.strip() or "已创建贮藏"}


async def _stash_restore(path: str, op: Literal["apply", "pop"], index: int = 0) -> dict:
    ref = _stash_ref(index)
    root = await repo_root(path)
    code, out, err = await _run(root, "stash", op, ref)
    after = await status(path)
    if code != 0:
        if after["conflicts"]:
            return {
                "ok": True,
                "conflict": True,
                "conflicts": [c["path"] for c in after["conflicts"]],
                "state": after["state"],
                "output": (out + "\n" + err).strip(),
            }
        raise GitError((err or out or "恢复贮藏失败").strip())
    return {
        "ok": True,
        "conflict": False,
        "conflicts": [],
        "state": after["state"],
        "output": (out or "已恢复贮藏").strip(),
    }


async def stash_apply(path: str, index: int = 0) -> dict:
    return await _stash_restore(path, "apply", index)


async def stash_pop(path: str, index: int = 0) -> dict:
    return await _stash_restore(path, "pop", index)


async def stash_drop(path: str, index: int = 0) -> dict:
    ref = _stash_ref(index)
    root = await repo_root(path)
    out = await _must(root, "stash", "drop", ref)
    return {"ok": True, "output": out.strip() or f"已删除 {ref}"}


async def _stash_record(root: str, ref: str) -> tuple[str, str, list[dict]]:
    # stat 和 patch 保持 Git 的重命名规则；列表按原协议禁用重命名，不能合为同一组。
    rc, data, _ = await _run(root, "stash", "show", "--stat", "--patch", "--include-untracked", ref)
    if rc == 0 and "\x1b[" not in data:
        stat, sep, patch = data.partition("\n\ndiff --git ")
        if sep:
            rc, raw, _ = await _run(
                root, "stash", "show", "--raw", "--numstat",
                "--no-renames", "--include-untracked", ref,
            )
            files = _raw_detail(raw) if rc == 0 else None
            if files:
                return stat, "diff --git " + patch, files
    # 未识别补丁边界、自定义着色、旧 Git 等沿用原命令。
    stat_out = await _must(root, "stash", "show", "--stat", "--include-untracked", ref)
    names_out = await _must(root, "stash", "show", "--name-status", "--no-renames", "--include-untracked", ref)
    numstat_out = await _must(root, "stash", "show", "--numstat", "--no-renames", "--include-untracked", ref)
    patch = await _must(root, "stash", "show", "--patch", "--no-color", "--include-untracked", ref)
    return stat_out, patch, _detail_files(names_out, numstat_out)


async def stash_show(path: str, index: int = 0) -> dict:
    """读取某条贮藏的文件列表与改动统计。"""
    ref = _stash_ref(index)
    root = await repo_root(path)
    stat_out, patch, files = await _stash_record(root, ref)
    return {
        "ref": ref,
        "index": index,
        "stat": stat_out.strip(),
        "patch": patch[:250_000],
        "truncated": len(patch) > 250_000,
        "files": files,
        "additions": sum(f["additions"] or 0 for f in files),
        "deletions": sum(f["deletions"] or 0 for f in files),
    }
