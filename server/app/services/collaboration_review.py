"""plan-20261213-files-unified：协作版实时差异只读磁盘、索引和 HEAD，不把它冒充工具历史。"""

import asyncio
import re
from pathlib import Path

from fastapi import HTTPException

from app.services import git_service as git
from app.services.preview_service import TEXT_LIMIT, decode_text, safe_project_path


async def _version(root: str, rel: str, *, index: bool) -> str | None:
    args = ("ls-files", "--stage", "-z") if index else ("ls-tree", "-z", "HEAD")
    if not index and not await git._has_head(root):
        return None
    entries = await git._must(root, "--literal-pathspecs", *args, "--", rel)
    if not entries:
        return None
    meta, _, filename = entries.rstrip("\x00").partition("\t")
    if filename != rel or "\x00" in filename:
        raise git.GitError("存在未解决的冲突或路径不明确，请在 Git 中查看")
    parts = meta.split()
    if not parts or parts[0] not in {"100644", "100755"}:
        raise git.GitError("不是常规文本文件，请在 Git 中查看")
    oid = parts[1] if index else parts[2]
    if not re.fullmatch(r"[0-9a-f]{40,64}", oid):
        raise git.GitError("无法定位文件版本")
    if int(await git._must(root, "cat-file", "-s", oid)) > TEXT_LIMIT:
        raise HTTPException(413, "文件超过 512 KB 对比上限，请在 Git 中查看差异片段")
    text = await git._must(root, "cat-file", "blob", oid)
    if "\x00" in text or "\ufffd" in text:
        raise HTTPException(415, "二进制或非 UTF-8 版本无法精确比较，请查看当前文件")
    return text


def _working_file(target: Path) -> str | None:
    if not target.exists():
        return None
    if not target.is_file():
        raise HTTPException(400, "仅支持文件对比")
    with target.open("rb") as stream:
        data = stream.read(TEXT_LIMIT + 1)
    if len(data) > TEXT_LIMIT:
        raise HTTPException(413, "文件超过 512 KB 对比上限，请在 Git 中查看差异片段")
    return decode_text(data)


async def comparison(root: Path, path: str, staged: bool) -> dict:
    root = root.resolve()
    target = safe_project_path(root, path)
    parent = target.parent
    if target == root or ".git" in [p.lower() for p in target.relative_to(root).parts]:
        raise HTTPException(403, "不支持对比此路径")
    while parent != root and not parent.is_dir():
        parent = parent.parent
    repo = Path(await git.repo_root(str(parent))).resolve()
    if not target.is_relative_to(repo):
        raise HTTPException(403, "文件不在项目仓库中")
    rel = target.relative_to(repo).as_posix()
    # Git 的重命名仅在同一项目内跟随；跨项目旧路径不读取。
    if staged:
        changes = (await git.status(str(repo)))["staged"]
        item = next((e for e in changes if e["path"] == rel), None)
        if item is None:
            raise git.GitError("该文件已不在暂存区，请刷新变更列表")
        old = item.get("old_path") or rel
        safe_project_path(root, str(repo / old))
        before, after = await asyncio.gather(
            _version(str(repo), old, index=False), _version(str(repo), rel, index=True)
        )
    else:
        before, after = await asyncio.gather(
            _version(str(repo), rel, index=True), asyncio.to_thread(_working_file, target)
        )
    if before is None and after is None:
        raise git.GitError("未找到可用版本，请刷新变更或查看工具报告")
    return {
        "before": before,
        "after": after,
        "path": target.relative_to(root).as_posix(),
        "deleted": after is None,
        "truncated": False,
    }
