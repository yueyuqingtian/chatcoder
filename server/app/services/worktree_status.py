"""Only for the two GET worktree views; mutation and merge validation retain their own guards."""

from __future__ import annotations

import asyncio
from pathlib import Path
from weakref import WeakValueDictionary

from .git_transport import GitError, _run
from .worktree_git import _norm, _status_lines

# Listing two groups concurrently must not double the local process budget.
# Keep per-loop slots; do not hold references to closed test loops.
_slots: WeakValueDictionary = WeakValueDictionary()


async def _read(path: Path, *args: str) -> str | None:
    loop = asyncio.get_running_loop()
    slots = _slots.get(loop)
    if slots is None:
        _slots[loop] = slots = asyncio.Semaphore(4)
    try:
        async with slots:
            rc, out, _ = await _run(str(path), "--no-optional-locks", *args)
            return out if rc == 0 else None
    except GitError:
        # Keep the legacy stale-worktree behavior. Do not cache a negative result.
        return None


def _paths(path: str) -> list[tuple[str, Path]]:
    from .git_repository import find_nested_repos

    root = Path(path)
    if not path or not root.is_dir():
        return []
    resolved = root.resolve()
    return [
        ("" if child == root else child.relative_to(root).as_posix(), child)
        for child in (root, *find_nested_repos(root))
        if (child / ".git").is_file()
        and not (child / ".git").is_symlink()
        and child.resolve().is_relative_to(resolved)
    ]


def _hex(value: str) -> bool:
    return len(value) in (40, 64) and all(ch in "0123456789abcdef" for ch in value)


def _source(path: Path, pair: str | None) -> tuple[Path, str | None, str] | None:
    if not pair:
        return None
    fields = pair.rstrip("\r\n").splitlines()
    if len(fields) != 3:
        return None
    name, member, branch = fields
    if not name or not branch or member and not _hex(member):
        return None
    common = Path(name)
    if not common.is_absolute():
        common = (path / common).resolve()
    if common.name != ".git" or _norm(common.parent) == _norm(path):
        return None
    return common.parent, None if branch == "HEAD" else branch, member


async def _counts(src: Path, path: Path, member: str) -> tuple[int, int]:
    # "HEAD...qa" inside the member compares the member to itself when src is detached.
    # Resolve the source HEAD in the source repo. Do not take a branch from request data.
    raw = await _read(src, "rev-parse", "--verify", "HEAD")
    head = (raw or "").strip()
    if head == member or not _hex(head) or not _hex(member):
        return 0, 0
    raw = await _read(
        path, "rev-list", "--left-right", "--count", "--end-of-options", head + "..." + member
    )
    fields = (raw or "").split()
    if len(fields) == 2 and all(v.isdecimal() for v in fields):
        return int(fields[0]), int(fields[1])
    return 0, 0


async def _describe(rel: str, path: Path, counts: bool) -> dict | None:
    pair = await _read(path, "rev-parse", "--git-common-dir", "HEAD", "--abbrev-ref", "HEAD")
    if pair is None:
        # An orphan branch has no HEAD to abbreviate; do not hide the member.
        location = await _read(path, "rev-parse", "--git-common-dir")
        if location:
            pair = location.rstrip("\r\n") + "\n\nHEAD"
    info = _source(path, pair)
    if info is None:
        return None
    src, branch, member = info
    check = _read(path, "status", "--porcelain", "--untracked-files=normal")
    if counts:
        status, (behind, ahead) = await asyncio.gather(check, _counts(src, path, member))
    else:
        status = await check
    # A failed status read cannot certify that a member is clean.
    record = {
        "rel": rel,
        "name": src.name,
        "branch": branch,
        "dirty": status is None or bool(_status_lines(status)),
    }
    if counts:
        record.update(behind=behind, ahead=ahead)
    else:
        record["source"] = src.as_posix()
    return record


async def member_cards(path: str, *, counts: bool) -> list[dict]:
    entries = await asyncio.to_thread(_paths, path)
    cards = []
    for offset in range(0, len(entries), 4):
        batch = entries[offset : offset + 4]
        results = await asyncio.gather(*(_describe(rel, item, counts) for rel, item in batch))
        cards.extend(r for r in results if r is not None)
    return cards
