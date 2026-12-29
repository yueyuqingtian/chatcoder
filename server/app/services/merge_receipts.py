"""Bounded one-use worktree previews. Never keep file bytes or trust client metadata."""
from __future__ import annotations

from dataclasses import dataclass
from collections import OrderedDict
import hashlib
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import stat
import subprocess
from threading import Lock, BoundedSemaphore
import time
import unicodedata


MAX_FILE = 2 * 1024 * 1024
MAX_BATCH = 16 * 1024 * 1024
MAX_PATHS = 128
MAX_ARGS = 12_000
TTL = 15 * 60


class Conflict(ValueError):
    """Retry only after fetching a new preview."""


class Recovery(Conflict):
    def __init__(self, message: str, *, uncertain: bool = False):
        super().__init__(message)
        self.state = "commit-uncertain" if uncertain else "recovery-required"


def git(root: Path, *args: str, index: Path | None = None, data: bytes | None = None) -> bytes:
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in ("GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0")
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    try:
        result = subprocess.run(["git", "--literal-pathspecs", *args], cwd=root, env=env,
                                input=data if data is not None else b"", capture_output=True,
                                timeout=40, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError) as e:
        raise Conflict("Git 操作未完成，请检查分支和索引后刷新预览") from e
    if result.returncode:
        raise Conflict("Git 拒绝操作，请检查分支、索引及提交规则后刷新预览")
    return result.stdout


def checked(name: str) -> str:
    if (not isinstance(name, str) or not name or len(name.encode("utf8")) > 800
            or any(ord(c) < 32 or c in '\\:*?"<>|' for c in name)
            or any(part.casefold() in ("", ".", "..", ".git", ".chatcoder")
                   or part.casefold().startswith(".env") or part.endswith((" ", ".")) for part in name.split("/"))
            or any((os.path.isreserved(part) if hasattr(os.path, "isreserved")
                    else PureWindowsPath(part).is_reserved()) for part in name.split("/"))):
        raise Conflict("包含不受支持的文件路径，请检查工作树")
    return name


def plain(info: os.stat_result, *, directory: bool) -> bool:
    return (not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            and (stat.S_ISDIR(info.st_mode) if directory
                 else stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def ordinary(root: Path) -> None:
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise Conflict("工作区路径已改变")
    if not all(plain(d.lstat(), directory=True) for d in (root, *root.parents)):
        raise Conflict("工作区路径不是普通目录")


def read(root: Path, name: str) -> tuple[bytes | None, int]:
    path = root
    parts = checked(name).split("/")
    for n, part in enumerate(parts):
        path /= part
        try:
            st = path.lstat()
        except FileNotFoundError:
            return None, 0
        if not plain(st, directory=n + 1 < len(parts)):
            raise Conflict("非普通文件或路径，不能自动合并")
    if st.st_size > MAX_FILE:
        raise Conflict("文件超过 2 MiB，请在本地处理")
    with path.open("rb") as f:
        if not os.path.samestat(st, os.fstat(f.fileno())):
            raise Conflict("文件已变化")
        raw = f.read(MAX_FILE + 1)
    if len(raw) != st.st_size or b"\0" in raw:
        raise Conflict("文件内容已变化，或不是可处理的文本")
    raw.decode("utf-8", errors="strict")
    return raw, stat.S_IMODE(st.st_mode)


def sha(raw: bytes | None) -> bytes | None:
    return hashlib.sha256(raw).digest() if raw is not None else None


def normalized(raw: bytes | None) -> bytes | None:
    return sha(raw.replace(b"\r\n", b"\n") if raw is not None else None)


def pair_hash(ours: str | None, theirs: str | None) -> tuple[bytes | None, ...]:
    return tuple(normalized(v.encode("utf8", "surrogateescape") if v is not None else None)
                 for v in (ours, theirs))


@dataclass(frozen=True)
class Context:
    project: int
    parent: int
    direction: str
    repo: str
    target: Path
    source: Path
    base: str
    ours: str
    theirs: str


def context(ctx: dict, repo: str) -> Context:
    branches = ctx["base_branch"], ctx["branch"]
    if ctx["direction"] != "to_main":
        branches = branches[::-1]
    return Context(ctx["wt"].id, ctx["parent"].id, ctx["direction"], repo,
                   Path(ctx["target_dir"]), Path(ctx["theirs_dir"]), ctx["base_rev"], *branches)


@dataclass(frozen=True)
class Head:
    oid: str
    private: Path
    common: Path


def head(root: Path, branch: str) -> Head:
    ordinary(root)
    data = git(root, "rev-parse", "--path-format=absolute", "--show-toplevel",
               "--absolute-git-dir", "--git-common-dir", "HEAD").decode("utf8").splitlines()
    if len(data) != 4 or Path(data[0]) != root or not re.fullmatch("[a-f0-9]{40}|[a-f0-9]{64}", data[3]):
        raise Conflict("工作树与仓库位置不匹配")
    current = Head(data[3], Path(data[1]), Path(data[2]))
    ordinary(current.private)
    ordinary(current.common)
    pointer = current.private / "HEAD"
    if (not plain(pointer.lstat(), directory=False) or pointer.stat().st_size > 1024
            or pointer.read_text(encoding="utf8").rstrip() != "ref: refs/heads/" + branch):
        raise Conflict("目标分支或来源分支已切换")
    if any(os.path.lexists(current.private / n) for n in (
            "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply",
            "sequencer", "BISECT_START", "index.lock.lock")):
        raise Conflict("工作区正在执行其他版本操作，请先处理")
    return current


def heads(ctx: Context) -> tuple[Head, Head]:
    a, b = head(ctx.target, ctx.ours), head(ctx.source, ctx.theirs)
    if a.private == b.private or a.common != b.common or ctx.target == ctx.source:
        raise Conflict("工作树关系已变化")
    return a, b


@dataclass(frozen=True)
class Item:
    name: str
    old: bytes | None
    mode: int
    source: bytes | None
    status: str
    empty: bool
    automatic: bytes | None


@dataclass(frozen=True)
class Batch:
    ctx: Context
    snapshot: tuple[Head, Head]
    items: tuple[Item, ...]
    states: tuple
    deadline: float


_pool: OrderedDict[str, Batch] = OrderedDict()
_lock = Lock()
PREVIEWS = BoundedSemaphore(2)


def take(ctx: Context, key: str) -> Batch:
    with _lock:
        found = _pool.get(key)
        if found and found.ctx == ctx and found.deadline >= time.monotonic():
            return _pool.pop(key)
    raise Conflict("预览已失效、已使用或工作树已变更，请重新预览")


def check_target(ctx: Context, names: list[str]) -> None:
    if git(ctx.target, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", *names):
        raise Conflict("目标文件有未提交更改，不能覆盖，请先处理并重新预览")


def stamp(ctx: Context):
    a, b = heads(ctx)
    if not re.fullmatch("[a-f0-9]{40}|[a-f0-9]{64}", ctx.base):
        raise Conflict("缺少唯一共同祖先，不能提交")
    base = git(ctx.target, "merge-base", "--all", a.oid, b.oid).decode("ascii").strip()
    if base != ctx.base:
        raise Conflict("共同祖先有变化，请重新预览")
    states = []
    for root in (ctx.target, ctx.source):
        status = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all")
        if len(status) > 1024 * 1024 or git(root, "ls-files", "-u", "-z"):
            raise Conflict("工作区过大或还有未合并的文件，请在本地处理")
        states.append(sha(status))
    return (a, b), tuple(states)


def frames(ctx: Context, revisions: tuple[str, ...], diff: list[dict]):
    """Inspect modes and sizes before loading any content; one batch, not four git show calls/file."""
    if not diff:
        return {}
    if len(diff) > MAX_PATHS:
        raise Conflict("仅支持最多 128 个文件的合并批次")
    names = [checked(rec["path"]) for rec in diff]
    if sum(len(name.encode()) for name in names) > MAX_ARGS:
        raise Conflict("合并路径总长度超限")
    entries = {}
    total = 0
    sides = []
    for revision in revisions:
        if not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", revision):
            raise Conflict("未能取得合并快照")
        raw = git(ctx.target, "ls-tree", "-l", "-z", "--full-tree", revision, "--", *names)
        mapping = {}
        for line in raw.split(b"\0"):
            if not line:
                continue
            header, name = line.split(b"\t", 1)
            key = name.decode()
            mode, kind, oid, size = header.split()
            if key not in names or kind != b"blob" or mode not in (b"100644", b"100755"):
                raise Conflict("无法按普通文本合并该路径")
            count = int(size)
            total += count
            if count > MAX_FILE or total > 2 * MAX_BATCH:
                raise Conflict("合并快照超过大小上限，请在本地处理")
            mapping[key] = (mode, oid)
            entries[oid] = count
        sides.append(mapping)
    bodies = {}
    if entries:
        raw = git(ctx.target, "cat-file", "--batch", data=b"".join(oid + b"\n" for oid in entries))
        pos = 0
        for oid, size in entries.items():
            end = raw.index(b"\n", pos)
            found, kind, count = raw[pos:end].split()
            if found != oid or int(count) != size or kind != b"blob":
                raise Conflict("合并快照内容不完整")
            pos = end + 1
            bodies[oid] = raw[pos:pos + size].decode("utf8", errors="surrogateescape")
            pos += size + 1
    result = {}
    for rec in diff:
        key = rec["path"]
        present = [mapping[key][0] for mapping in sides if key in mapping]
        if (len(set(present)) > 1 or (rec["status"] == "A" and b"100755" in present)
                or rec["status"] not in ("A", "D", "M", "R", "C")):
            raise Conflict("文件类型或执行权限有变化，请在本地处理")
        result[key] = tuple(bodies[m[key][1]] if key in m else None for m in sides)
    return result


def _issue(ctx: Context, files: list[dict], pairs: dict, initial) -> str:
    if not 1 <= len(files) <= MAX_PATHS:
        raise Conflict("仅支持 1–128 个文件的合并批次")
    names = [checked(f["path"]) for f in files]
    keys = {unicodedata.normalize("NFC", name).casefold() for name in names}
    if len(keys) != len(names) or sum(len(name.encode("utf8")) for name in names) > MAX_ARGS:
        raise Conflict("重复或超长路径，不能应用此批次")
    if any(any(p.as_posix() in keys for p in Path(key).parents) for key in keys):
        raise Conflict("文件与目录路径冲突")
    snapshot, states = stamp(ctx)
    if (snapshot, states) != initial:
        raise Conflict("预览生成期间工作区有变化，请重新预览")
    check_target(ctx, names)
    items = []
    size = 0
    for f, name in zip(files, names):
        status = f["status"]
        if (f.get("binary") or f.get("needs_manual") or status not in ("added", "modified", "deleted")
                or (status == "deleted" and f.get("conflict"))):
            raise Conflict("包含二进制、重命名或未解决的手工选择，请在本地处理")
        old, mode = read(ctx.target, name)
        src, _ = read(ctx.source, name)
        size += len(old or b"") + len(src or b"")
        if size > MAX_BATCH:
            raise Conflict("批次超过 16 MiB")
        if ((normalized(old), normalized(src)) != pairs[name]
                or (old is None) != (status == "added") or (src is None) != (status == "deleted")):
            raise Conflict("预览与实际内容不符，或目标存在同名文件，请刷新核对")
        auto = None if f.get("conflict") or f.get("merged") is None else f["merged"].encode("utf8")
        items.append(Item(name, sha(old), mode, sha(src), status, auto == b"" and src == b"", normalized(auto)))
    token = secrets.token_urlsafe(32)
    receipt = Batch(ctx, snapshot, tuple(items), states, time.monotonic() + TTL)
    with _lock:
        while len(_pool) >= 32:
            _pool.popitem(last=False)
        _pool[token] = receipt
    return token


def seal(ctx: Context, files: list[dict], pairs: dict, initial) -> dict:
    if not files:
        return {}
    try:
        return {"preview_id": _issue(ctx, files, pairs, initial)}
    except Conflict as e:
        return {"apply_disabled": str(e)}
    except (OSError, UnicodeError, RuntimeError, ValueError):
        return {"apply_disabled": "无法完整核验工作树和文本，未授权应用"}
