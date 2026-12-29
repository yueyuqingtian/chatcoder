"""合并预览、工作区三路内容读取和路径定位。写入仍由原入口复核预览。"""
import asyncio
import re
from pathlib import Path

from sqlalchemy.ext.asyncio import AsyncSession

from .worktree_git import (
    _TOOL_DIR, _default_branch, _git, _is_repo_dirty, _pick_member, _project_of, worktree_members,
)


# ── 合并（双向：工作树 ⇄ 主工作区，基于**工作区当前内容**，含未提交改动）──
#
# 关键设计（修复"工作树里有未提交改动却提示无需合并"）：
#   旧实现用 `git diff base...branch` 比较的是**提交**，工作树里未提交的改动根本不在
#   比较范围内；且一进 preview 就因主工作区 dirty 直接报错（用户看到的正是这两点）。
#   现在改为对**工作区文件内容**做三方比较：
#     base   = merge-base 提交的内容（共同祖先）
#     ours   = 目标侧工作区当前文件内容（含未提交改动）
#     theirs = 来源侧工作区当前文件内容（含未提交改动）
#   两侧都改且不同时，用 `git merge-file` 尝试自动合并；仍冲突才交给用户/AI。

_DIR_TO_MAIN = "to_main"      # 工作树 → 主工作区
_DIR_FROM_MAIN = "from_main"  # 主工作区 → 工作树
_DIRECTIONS = (_DIR_TO_MAIN, _DIR_FROM_MAIN)


async def _show_text(repo: str, rev: str, rel: str) -> str | None:
    """取某提交中某文件的内容（不存在返回 None）。"""
    ok, out, _ = await _git(repo, "show", f"{rev}:{rel}")
    return out if ok else None


async def _show_bytes_text(repo: str, rev: str, rel: str) -> str | None:
    """取某提交中某文件的内容，**按字节口径**解码（供降级路径与 base 统一口径）。

    plan-308-1542 需求3-A：`_show_text` 的 stdout 经 `decode(errors="replace")`，
    与工作区 `read_text()` 的 universal-newline 归一化不一致，是"假冲突"的根因之一。
    这里统一用 surrogateescape，保证 base 与工作区两侧口径一致。
    """
    from app.services import git_merge_engine as ge
    return await ge.show_file(repo, rev, rel)


def is_binary_text(text: str | None) -> bool:
    """文本是否来自二进制内容（surrogateescape 解码残留的代理字符）。"""
    if text is None:
        return False
    return "\udc00" <= text[:8000]


# plan-308-1542 需求3-A：git diff3 冲突标记（含 ||||||| 分隔符）
_CONFLICT_MARKER_RE = re.compile(r"^(<{7}|\|{7}|={7}|>{7})", re.MULTILINE)


def _has_conflict_markers(text: str) -> bool:
    """内容是否仍含 git 冲突标记（提交前拦截，避免把坏文件写进仓库）。"""
    return bool(_CONFLICT_MARKER_RE.search(text or ""))


async def _ls_tree_files(repo: str, rev: str) -> set[str]:
    """某提交下的全部文件路径（相对仓库根）。"""
    ok, out, _ = await _git(repo, "ls-tree", "-r", "--name-only", rev)
    if not ok:
        return set()
    return {ln.strip().replace("\\", "/") for ln in out.splitlines() if ln.strip()}


async def _working_files(work_dir: str) -> set[str]:
    """工作区中的文件：已跟踪 + 未跟踪（排除本工具目录 .chatcoder）。"""
    files: set[str] = set()
    for args in (("ls-files",), ("ls-files", "--others", "--exclude-standard")):
        ok, out, _ = await _git(work_dir, *args)
        if not ok:
            continue
        for ln in out.splitlines():
            p = ln.strip().replace("\\", "/")
            if p and not (p == _TOOL_DIR or p.startswith(_TOOL_DIR + "/")):
                files.add(p)
    return files


def _read_work_file(work_dir: str, rel: str) -> str | None:
    """读工作区中的文件内容（不存在 / 读失败返回 None）。

    plan-308-1542 需求3-A：改为**字节级读取 + surrogateescape 解码**。
    此前用 `read_text()`（universal newlines 会把 CRLF 归一化成 LF），
    而 base 走 `git show`（保留 CRLF）——两侧口径不一致，导致只剩一侧改动时
    也被当成"两侧都改"，产生假冲突。现在统一字节口径，二进制内容也不会被破坏。
    """
    p = Path(work_dir) / rel
    try:
        if not p.is_file():
            return None
        return p.read_bytes().decode("utf-8", errors="surrogateescape")
    except OSError:
        return None


async def _merge_file_text(ours: str, base: str, theirs: str) -> tuple[bool, str]:
    """`git merge-file` 三方合并单文件内容；返回 (是否无冲突, 合并结果)。

    merge-file 不需要仓库，用一个临时目录存放三份文本即可。返回码为冲突数量
    （0 表示干净合并），冲突时 stdout 已带 `<<<<<<< / ======= / >>>>>>>` 标记。
    """
    import tempfile

    with tempfile.TemporaryDirectory(prefix="chatcoder-merge-") as td:
        fo = Path(td) / "ours.txt"
        fb = Path(td) / "base.txt"
        ft = Path(td) / "theirs.txt"
        # newline="\n"：不做换行转换，确保输入/输出都是 LF（Windows 下默认会转成
        # CRLF，导致合并结果被写回时行尾翻倍或整文件重写）。
        fo.write_text(ours, encoding="utf-8", newline="\n")
        fb.write_text(base, encoding="utf-8", newline="\n")
        ft.write_text(theirs, encoding="utf-8", newline="\n")
        ok, out, _err = await _git(
            td, "merge-file", "-p", "--diff3",
            "-L", "主工作区(ours)", "-L", "base", "-L", "工作树(theirs)",
            str(fo), str(fb), str(ft),
        )
    return ok, (out or "").replace("\r\n", "\n")


def _resolve_single(o: str | None, b: str | None, t: str | None,
                    merged_text: str | None) -> tuple[bool, str | None]:
    """两侧都改时的冲突判定与合并结果组装。"""
    if b is None and o is not None and t is not None:
        return True, t                     # 两侧各自新增，内容不同
    if o is None or t is None:
        return True, t                     # 一方删除、另一方修改
    return merged_text is None, (merged_text or t)


async def _panel_projects(db, project_id: int):
    """只读 HTTP 只查工作树目录、分支和父项目是否存在；不在运行 Git 时占连接。"""
    from sqlalchemy import select
    from sqlalchemy.orm import aliased
    from app.persistence.models.project import Project

    parent = aliased(Project)
    stmt = (
        select(Project.id, Project.path, Project.worktree_branch, Project.is_worktree,
               parent.id.label("owner"))
        .outerjoin(parent, Project.parent_project_id == parent.id)
        .where(Project.id == project_id)
    )
    try:
        row = (await db.execute(stmt)).one_or_none()
        return row, row.owner if row is not None and row.owner else None
    finally:
        await db.close()


async def _merge_sides(db: AsyncSession, worktree_project_id: int, direction: str, repo: str = "",
                       *, panel: bool = False) -> dict:
    """解析合并双方目录与共同祖先基点。

    plan-20261019-git-multirepo：按成员解析——主工作区一侧是该成员的**源仓库**（此前固定取父项目目录，
    子仓库工作树在父项目根不是仓库时直接找错仓库）；工作树组需用 repo 指定合并哪个仓库。
    """
    if direction not in _DIRECTIONS:
        raise ValueError(f"不支持的合并方向: {direction}")
    if panel and not db.in_transaction():
        wt, parent = await _panel_projects(db, worktree_project_id)
    else:
        wt = await _project_of(db, worktree_project_id)
        parent = None
        if wt and getattr(wt, "is_worktree", False) and wt.parent_project_id:
            parent = await _project_of(db, wt.parent_project_id)
    if wt is None or not getattr(wt, "is_worktree", False):
        raise ValueError("工作树不存在")
    if parent is None:
        raise ValueError("找不到主工作区")

    member = _pick_member(await worktree_members(wt.path), repo)
    source = member["source"]
    wt_dir = member["path"]
    base_branch = await _default_branch(source)
    branch = member["branch"] or wt.worktree_branch or "HEAD"
    ok, mb, _ = await _git(source, "merge-base", base_branch, branch)
    base_rev = mb.strip() if ok and mb.strip() else base_branch

    if direction == _DIR_TO_MAIN:
        ours_dir, theirs_dir, target_dir = source, wt_dir, source
    else:
        ours_dir, theirs_dir, target_dir = wt_dir, source, wt_dir

    return {
        "wt": wt, "parent": parent, "repo": source, "member": member,
        "base_branch": base_branch, "branch": branch, "base_rev": base_rev,
        "ours_dir": ours_dir, "theirs_dir": theirs_dir, "target_dir": target_dir,
        "direction": direction,
    }


async def merge_preview(db: AsyncSession, worktree_project_id: int,
                        *, direction: str = _DIR_TO_MAIN, repo: str = "", for_apply: bool = False,
                        release_db: bool = False) -> dict:
    from app.services import merge_receipts as mr
    if for_apply and not mr.PREVIEWS.acquire(blocking=False):
        raise mr.Conflict("其他合并正在预览，请稍后再试")
    try:
        return await _merge_preview(db, worktree_project_id, direction=direction, repo=repo,
                                    for_apply=for_apply, release_db=release_db)
    finally:
        if for_apply:
            mr.PREVIEWS.release()


async def _merge_preview(db: AsyncSession, worktree_project_id: int,
                         *, direction: str, repo: str, for_apply: bool, release_db: bool) -> dict:
    """差异文件列表（含**未提交改动**与自动冲突解决结果）。不改动任何工作区。

    plan-308-1542 需求3-A：判定与合并结果**全部交给 git**（此前是手写三态比较，
    base 走 `git show`（保留 CRLF）而 ours/theirs 走 Python read_text（归一化 LF），
    口径不一致导致"只有一侧改动也报冲突"的假冲突）。

    现在的数据来源：
      * `git merge-tree` 判 clean/conflict（内存，不碰工作区）
      * `git merge-file --diff3` 取冲突文件的 git 原生标记内容
      * 双方工作区的未提交改动经**临时索引快照**参与合并
    """
    panel = release_db and not for_apply
    ctx = await _merge_sides(db, worktree_project_id, direction, repo, panel=panel)
    from app.services import git_merge_engine as ge
    from . import worktree_frames

    # 双方 revision：先按方向给出基线，再优先用"含未提交改动"的快照覆盖。
    # 方向映射必须与 _merge_sides 的目录映射一致：
    #   to_main   → ours=主工作区(base_branch)  theirs=工作树(branch)
    #   from_main → ours=工作树(branch)         theirs=主工作区(base_branch)
    if direction == _DIR_TO_MAIN:
        ours_rev, theirs_rev = ctx["base_branch"], ctx["branch"]
    else:
        ours_rev, theirs_rev = ctx["branch"], ctx["base_branch"]
    from app.services import merge_receipts as mr
    ours_dirty = theirs_dirty = False
    if for_apply:
        scope = mr.context(ctx, repo)
        if release_db:
            await db.close()
        initial = await asyncio.to_thread(mr.stamp, scope)
        ours_rev, theirs_rev = (item.oid for item in initial[0])
    try:
        if for_apply:
            async def snapshot(path: str, dirty: bool):
                if not dirty:
                    return None
                return await ge.snapshot_dirty(path, strict=True)
            ours_dirty, theirs_dirty = (value != mr.sha(b"") for value in initial[1])
            snap, snap_t = await asyncio.gather(snapshot(ctx["ours_dir"], ours_dirty),
                                                snapshot(ctx["theirs_dir"], theirs_dirty))
        elif panel:
            snap, snap_t = await worktree_frames.snapshots(ctx["ours_dir"], ctx["theirs_dir"])
        else:
            snap = await ge.snapshot_dirty(ctx["ours_dir"])
            snap_t = await ge.snapshot_dirty(ctx["theirs_dir"])
        if snap:
            ours_rev, ours_dirty = snap, True
        if snap_t:
            theirs_rev, theirs_dirty = snap_t, True
    except ge.GitMergeUnavailable as e:
        if for_apply:
            raise mr.Conflict("工作树快照不完整，禁止应用") from e

    engine = "git"
    try:
        det = await ge.detect(ctx["repo"], ours_rev, theirs_rev)
        # plan-308-1542 需求3-A：候选范围 = **来源侧相对共同祖先的改动**（与原语义一致）。
        # 不能取 `ours..theirs` 的对称差异——那会把"只有目标侧改了"的文件也卷进来，
        # 导致合并把主工作区里无关的未提交改动一并提交（既有用例 test_merge_apply_keeps_unrelated_dirty_files 正是守这一点）。
        diff = await ge.diff_files(ctx["repo"], ctx["base_rev"], theirs_rev)
    except ge.GitMergeUnavailable as e:
        if for_apply:
            raise mr.Conflict("Git 未能完整预览，禁止应用") from e
        # 旧版 git / 异常 → 降级到原手写路径（仍返回 engine 供 UI 提示）
        return await _merge_preview_fallback(
            ctx, direction, ours_dirty=ours_dirty, theirs_dirty=theirs_dirty)

    if for_apply:
        revisions = (ctx["base_rev"], ours_rev, theirs_rev, det["tree"])
        data = await asyncio.to_thread(mr.frames, scope, revisions, diff)
    batch = None
    if panel and det.get("tree"):
        paths = [row["path"] for row in diff
                 if row["path"] != _TOOL_DIR and not row["path"].startswith(_TOOL_DIR + "/")]
        batch = await worktree_frames.read_frames(
            ctx["repo"], (ctx["base_rev"], ours_rev, theirs_rev, det["tree"]), paths,
        )
    observed = {}
    conflicted = set(det["conflicted"])
    files: list[dict] = []
    for f in diff:
        rel, status = f["path"], _status_of_letter(f["status"])
        if rel == _TOOL_DIR or rel.startswith(_TOOL_DIR + "/"):
            continue  # 本工具自身目录不参与合并
        if for_apply:
            b, o, t, clean_text = data[rel]
            observed[rel] = mr.pair_hash(o, t)
        elif batch is not None:
            b, o, t, clean_text = batch[rel]
        else:
            b = await ge.show_file(ctx["repo"], ctx["base_rev"], rel)
            o = await ge.show_file(ctx["repo"], ours_rev, rel)
            t = await ge.show_file(ctx["repo"], theirs_rev, rel)
        # 二进制判定（git 口径：含 NUL 字节）
        binary = any(ge.is_binary_bytes((x or "").encode("utf-8", errors="surrogateescape"))
                     for x in (b, o, t) if x is not None)

        if for_apply and (binary or any(x and ("\0" in x or re.search(r"[\ud800-\udfff]", x)) for x in (b, o, t))):
            files.append({"path": rel, "status": status, "conflict": True,
                          "merged": None, "has_auto_merge": False, "binary": True,
                          "change_side": _change_side(o, b, t), "needs_manual": True,
                          "reason": "非文本文件不能按文本应用，请在本地处理"})
            continue
        if rel not in conflicted:
            # git 判干净：直接采用 git 的合并结果（tree 里已含自动合并结果）
            merged = clean_text if for_apply or batch is not None else (
                await ge.show_file(ctx["repo"], det["tree"], rel) if det.get("tree") else None)
            if merged is None:
                merged = t if o == b else (o if t == b else t)
            files.append({
                "path": rel, "status": status, "conflict": False,
                "merged": merged, "has_auto_merge": True,
                "change_side": _change_side(o, b, t),
                "reason": "", "binary": binary, "needs_manual": False,
            })
            continue

        if binary:
            # 二进制真冲突：git 也无法自动合并，交给用户选一侧
            files.append({
                "path": rel, "status": status, "conflict": True,
                "merged": None, "has_auto_merge": False,
                "change_side": "both",
                "reason": "二进制文件，git 无法自动合并，请选择保留哪一侧",
                "binary": True, "needs_manual": True,
            })
            continue

        if for_apply and (o is None or b is None or t is None):
            files.append({"path": rel, "status": status, "conflict": True,
                          "merged": None, "has_auto_merge": False, "binary": False,
                          "change_side": "both", "needs_manual": True,
                          "reason": "新增或删除冲突，请在本地处理"})
            continue
        res = await ge.merge_file(o, b, t)
        if for_apply and res.get("clean") and res.get("returncode"):
            raise mr.Conflict("未能可靠分析文本冲突，请在本地处理")
        files.append({
            "path": rel, "status": status, "conflict": not res["clean"],
            "merged": res["content"], "has_auto_merge": res["clean"],
            "change_side": "both",
            "reason": res.get("reason") or "",
            "binary": False,
            # 文本冲突可由 AI 或用户在三栏界面解决，不属"必须人工选一侧"
            "needs_manual": False,
        })

    auth = await asyncio.to_thread(mr.seal, scope, files, observed, initial) if for_apply else {}
    return {
        **auth,
        "ok": True,
        "engine": engine,
        "direction": direction,
        "base_branch": ctx["base_branch"],
        "branch": ctx["branch"],
        "source_dirty": theirs_dirty if for_apply else (theirs_dirty or await _is_repo_dirty(ctx["theirs_dir"])),
        "target_dirty": ours_dirty if for_apply else (ours_dirty or await _is_repo_dirty(ctx["target_dir"])),
        "files": files,
        "has_conflict": any(f["conflict"] for f in files),
    }


def _status_of_letter(letter: str) -> str:
    return {"A": "added", "D": "deleted", "M": "modified",
            "R": "renamed", "C": "copied"}.get((letter or "M")[:1], "modified")


def _change_side(o: str | None, b: str | None, t: str | None) -> str:
    """相对 base 的改动侧（用于 UI 精确提示"仅一侧改动，已自动采用"）。"""
    ours_changed = o != b
    theirs_changed = t != b
    if ours_changed and theirs_changed:
        return "both"
    if theirs_changed:
        return "theirs"
    if ours_changed:
        return "ours"
    return "none"


async def _merge_preview_fallback(ctx: dict, direction: str, *,
                                  ours_dirty: bool = False, theirs_dirty: bool = False) -> dict:
    """降级路径（git 版本过旧/内存合并不可用）：字节级读取 + merge-file 返回码分级。

    plan-308-1542 需求3-A：即使降级也必须修掉两处根因——
      1) base 与工作区读取统一按**字节**（此前一边 CRLF 一边 LF，制造假冲突）；
      2) `git merge-file` 返回码分级（>1 不再当冲突）。
    """
    base_files = await _ls_tree_files(ctx["repo"], ctx["base_rev"])
    theirs_files = await _working_files(ctx["theirs_dir"])
    ours_files = await _working_files(ctx["ours_dir"])

    files: list[dict] = []
    for rel in sorted(base_files | theirs_files | ours_files):
        b = await _show_bytes_text(ctx["repo"], ctx["base_rev"], rel) if rel in base_files else None
        t = _read_work_file(ctx["theirs_dir"], rel) if rel in theirs_files else None
        if b == t:
            continue
        o = _read_work_file(ctx["ours_dir"], rel) if rel in ours_files else None
        if o == t:
            continue

        status = "deleted" if t is None else ("added" if b is None else "modified")
        binary = any(is_binary_text(x) for x in (b, o, t) if x is not None)
        if binary:
            conflict, merged, reason = (o != t), None, "二进制文件，请选择保留哪一侧"
        elif o == b:
            conflict, merged, reason = False, t, ""
        else:
            from app.services import git_merge_engine as ge
            res = await ge.merge_file(o, b, t)
            conflict, merged = not res["clean"], res["content"]
            reason = res.get("reason") or ""
        files.append({
            "path": rel, "status": status, "conflict": conflict,
            "merged": merged, "has_auto_merge": not conflict,
            "change_side": _change_side(o, b, t), "reason": reason,
            # 二进制/无三方基底才需人工选一侧；文本冲突仍可交给 AI
            "binary": binary, "needs_manual": bool(binary),
        })

    return {
        "ok": True,
        "engine": "fallback",
        "direction": direction,
        "base_branch": ctx["base_branch"],
        "branch": ctx["branch"],
        "source_dirty": theirs_dirty or await _is_repo_dirty(ctx["theirs_dir"]),
        "target_dirty": ours_dirty or await _is_repo_dirty(ctx["target_dir"]),
        "files": files,
        "has_conflict": any(f["conflict"] for f in files),
    }


async def merge_file_blobs(db: AsyncSession, worktree_project_id: int, path: str,
                           *, direction: str = _DIR_TO_MAIN, repo: str = "",
                           release_db: bool = False) -> dict:
    """三路内容：base（共同祖先）/ ours（目标侧）/ theirs（来源侧）。

    plan-308-1542 需求3-A：口径与 merge_preview 统一——**优先取 git 侧内容**
    （含未提交改动的快照 revision），保证"预览看到的 = 打开文件看到的"。
    """
    from . import worktree_frames

    ctx = await _merge_sides(db, worktree_project_id, direction, repo, panel=release_db)
    rel = path.replace("\\", "/")
    from app.services import git_merge_engine as ge

    # 方向映射与 merge_preview / _merge_sides 保持一致
    if direction == _DIR_TO_MAIN:
        ours_rev, theirs_rev = ctx["base_branch"], ctx["branch"]
    else:
        ours_rev, theirs_rev = ctx["branch"], ctx["base_branch"]
    try:
        if release_db:
            snap, snap_t = await worktree_frames.snapshots(ctx["ours_dir"], ctx["theirs_dir"])
        else:
            snap = await ge.snapshot_dirty(ctx["ours_dir"])
            if snap:
                ours_rev = snap
            snap_t = await ge.snapshot_dirty(ctx["theirs_dir"])
        if snap:
            ours_rev = snap
        if snap_t:
            theirs_rev = snap_t
    except ge.GitMergeUnavailable:
        pass

    batch = None
    if release_db:
        batch = await worktree_frames.read_frames(ctx["repo"], (ctx["base_rev"], ours_rev, theirs_rev), [rel])
    if batch is None:
        base_text = await ge.show_file(ctx["repo"], ctx["base_rev"], rel)
        ours_text = await ge.show_file(ctx["repo"], ours_rev, rel)
        theirs_text = await ge.show_file(ctx["repo"], theirs_rev, rel)
    else:
        base_text, ours_text, theirs_text = batch[rel]
    # git 取不到（未跟踪文件等）时回退工作区字节读取，仍保持字节口径
    if ours_text is None:
        ours_text = _read_work_file(ctx["ours_dir"], rel)
    if theirs_text is None:
        theirs_text = _read_work_file(ctx["theirs_dir"], rel)
    return {
        "ok": True,
        "path": rel,
        "base": base_text,
        "ours": ours_text,
        "theirs": theirs_text,
        "base_rev": ctx["base_rev"],
        "ours_rev": ours_rev,
        "theirs_rev": theirs_rev,
        "binary": any(is_binary_text(x) for x in (base_text, ours_text, theirs_text) if x is not None),
    }
