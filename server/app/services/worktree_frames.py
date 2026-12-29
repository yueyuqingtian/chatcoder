"""只为 HTTP 非应用预览读取 Git 原始 blob。不生成或校验写入凭据。"""
import asyncio
import re
from threading import BoundedSemaphore

from . import git_merge_engine as ge


# 仅重叠一对原本串行的临时索引；其他请求维持原串行方式。
_DUAL = BoundedSemaphore(1)
_MAX_REQUEST = 32 * 1024
_MAX_BODIES = 16 * 1024 * 1024
_MAX_BLOB = 2 * 1024 * 1024


async def snapshots(ours: str, theirs: str) -> tuple[str | None, str | None]:
    # 两份快照分别使用独立临时索引，均只读各自工作区，绝不复用上次请求结果。
    if ours == theirs or not _DUAL.acquire(blocking=False):
        return await ge.snapshot_dirty(ours), await ge.snapshot_dirty(theirs)
    try:
        pair = await asyncio.gather(ge.snapshot_dirty(ours), ge.snapshot_dirty(theirs), return_exceptions=True)
        for result in pair:
            if isinstance(result, BaseException):
                raise result
        return tuple(pair)
    finally:
        _DUAL.release()


def _queries(revisions, paths):
    if not 1 <= len(paths) <= 64 or not 3 <= len(revisions) <= 4:
        return None
    if not all(r and re.fullmatch(r"[\w./][\w./-]*", r) for r in revisions):
        return None
    queries = {}
    total = 0
    for path in paths:
        # 行协议只处理普通文件名。目录、特殊分隔符、控制字符仍走原版逐项 show。
        if not path or path.strip() != path or re.search(r"[\x00-\x1f:\\]", path):
            return None
        if any(part in {"", ".", ".."} for part in path.split("/")):
            return None
        try:
            items = tuple(f"{rev}:{path}".encode("utf8") for rev in revisions)
        except UnicodeEncodeError:
            return None
        total += sum(map(len, items))
        if total > _MAX_REQUEST or any(len(item) > 4096 for item in items):
            return None
        queries[path] = items
    return queries


async def _exchange(proc, queries):
    rx, tx = proc.stdout, proc.stdin
    if rx is None or tx is None:
        return None
    refs = dict.fromkeys(name for items in queries.values() for name in items)
    expected = {}
    total = 0
    # 先取全批元数据，再按哈希读取内容。同一 blob 跨路径/版本仅传输一次。
    tx.write(b"".join(b"info " + name + b"\n" for name in refs))
    await tx.drain()
    for name in refs:
        line = await rx.readline()
        if line == name + b" missing\n":
            continue
        match = re.fullmatch(rb"([0-9a-f]{40}|[0-9a-f]{64}) blob ([0-9]{1,12})\n", line)
        if not match:
            return None
        oid = match[1]
        size = int(match[2])
        if expected.setdefault(oid, (line, size)) != (line, size):
            return None
        total += size
        if size > _MAX_BLOB or total > _MAX_BODIES:
            return None
        refs[name] = oid
    tx.write(b"".join(b"contents " + oid + b"\n" for oid in expected))
    await tx.drain()
    tx.close()
    bodies = {None: None}
    for oid, (header, count) in expected.items():
        if await rx.readline() != header:
            return None
        raw = await rx.readexactly(count)
        if await rx.readexactly(1) != b"\n":
            return None
        bodies[oid] = raw.decode("utf8", errors="surrogateescape")
    if await rx.read(1) or await proc.wait() != 0:
        return None
    return {key: tuple(bodies[refs[name]] for name in items) for key, items in queries.items()}


async def read_frames(repo: str, revisions: tuple[str, ...], paths: list[str]):
    """None 表示整批退回原入口；字典中的 None 则是特定修订确实缺少该路径。"""
    from .collaboration_review import _reader
    from .git_transport import LOCAL_TIMEOUT

    queries = _queries(revisions, paths)
    if not queries:
        return None
    async with _reader(repo) as opening:
        proc = await asyncio.shield(opening)
        if proc is None:
            return None
        try:
            return await asyncio.wait_for(_exchange(proc, queries), timeout=LOCAL_TIMEOUT)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, OSError, ValueError):
            # 不接受不完整响应。旧 Git、缺少对象或协议不符时由调用方逐项还原。
            return None
