"""plan-20261213-files-unified：协作版实时差异只读磁盘、索引和 HEAD，不把它冒充工具历史。"""

import asyncio
import re
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import HTTPException

from app.services import git_service as git
from app.services.preview_service import TEXT_LIMIT, decode_text, safe_project_path


_LOCAL = ("--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
          "-c", "protocol.allow=never")
_INDEX_FORMAT = "--format=%(objectmode) %(objectname) %(stage) %(objectsize)%x09%(path)"
_AMBIGUOUS = "存在未解决的冲突或路径不明确，请在 Git 中查看"
_MISSING = "无法定位文件版本"
_LARGE = "文件超过 512 KB 对比上限，请在 Git 中查看差异片段"
_BINARY = "二进制或非 UTF-8 版本无法精确比较，请查看当前文件"


def _oid(mode: str, value: str) -> str | None:
    if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", value):
        raise git.GitError(_MISSING)
    if mode == "000000" and not value.strip("0"):
        return None
    if mode not in {"100644", "100755"}:
        raise git.GitError("不是常规文本文件，请在 Git 中查看")
    return value


def _size(value: str) -> int:
    if not value.isascii() or not value.isdigit() or len(value) > 20:
        raise git.GitError(_MISSING)
    size = int(value)
    if size > TEXT_LIMIT:
        raise HTTPException(413, _LARGE)
    return size


def _check_text(value: str) -> str:
    if "\x00" in value or "\ufffd" in value:
        raise HTTPException(415, _BINARY)
    return value


async def _index(repo: str, rel: str) -> str | None:
    async with _reader(repo, warm=True) as opening:
        return await _index_text(repo, rel, opening)


async def _index_text(repo: str, rel: str, opening: asyncio.Task | None) -> str | None:
    # ls-files 的格式化输出同时给出索引对象和大小。旧 Git 不支持时沿用分步查询。
    rc, raw, _ = await git._run(repo, *_LOCAL, "ls-files", "-z", _INDEX_FORMAT, "--", rel)
    if rc:
        raw = await git._must(repo, *_LOCAL, "ls-files", "--stage", "-z", "--", rel)
    if not raw:
        return None
    meta, _, name = raw.removesuffix("\x00").partition("\t")
    fields = meta.split()
    if name != rel or "\x00" in name or len(fields) != (3 if rc else 4) or fields[2] != "0":
        raise git.GitError(_AMBIGUOUS)
    sha = _oid(fields[0], fields[1])
    if sha is None:
        return None
    size = _size((await git._must(repo, *_LOCAL, "cat-file", "-s", sha)).strip()
                 if rc else fields[3])
    values = await _duplex(repo, [sha], opening) if opening is not None else None
    body = values[sha] if values is not None else _check_text(
        await git._must(repo, *_LOCAL, "cat-file", "blob", sha)
    )
    if len(body.encode("utf8")) != size:
        raise git.GitError(_MISSING)
    return body


def _staged_pair(raw: str, root: Path, repo: Path, rel: str) -> tuple[str | None, str | None]:
    # 同一次 status 给出 HEAD 与 index 完整对象名；-z 不对空格、中文或制表符转义。
    entries = iter(raw.split("\x00"))
    for row in entries:
        if not row.startswith(("1 ", "2 ")):
            continue
        renamed = row.startswith("2 ")
        n = 9 if renamed else 8
        parts = row.split(" ", n)
        old = next(entries, None) if renamed else rel
        if len(parts) != n + 1 or not old or len(parts[1]) != 2:
            raise git.GitError(_AMBIGUOUS)
        if parts[1][0] == "." or parts[-1] != rel:
            continue
        if "\ufffd" in old or "\ufffd" in rel:
            raise git.GitError(_AMBIGUOUS)
        # 不能借重命名读取另一个项目的旧内容。
        safe_project_path(root, str(repo / old))
        return _oid(parts[3], parts[6]), _oid(parts[4], parts[7])
    raise git.GitError("该文件已不在暂存区，请刷新变更列表")


def _blob_size(name: str, header: str) -> int:
    fields = header.split()
    if len(fields) != 3 or fields[:2] != [name, "blob"]:
        raise git.GitError(_MISSING)
    return _size(fields[2])


async def _exchange(proc: asyncio.subprocess.Process, hashes: list[str]) -> dict[str, str] | None:
    """先问完两端的类型与大小，再发正文请求。只在旧 Git 不识别选项时返回 None。"""
    reader, writer = proc.stdout, proc.stdin
    if reader is None or writer is None:
        raise git.GitError(_MISSING)
    headers = []
    try:
        writer.write("".join(f"info {oid}\n" for oid in hashes).encode("ascii"))
        await writer.drain()
        for name in hashes:
            header = await reader.readline()
            if not header and not headers and await proc.wait() == 129:
                return None
            if not header.endswith(b"\n") or not header.isascii():
                raise git.GitError(_MISSING)
            headers.append((name, header, _blob_size(name, header.decode("ascii"))))
    except (BrokenPipeError, ConnectionResetError):
        if not headers and await proc.wait() == 129:
            return None
        raise
    writer.write("".join(f"contents {oid}\n" for oid in hashes).encode("ascii"))
    await writer.drain()
    writer.close()
    values = {}
    for name, header, size in headers:
        if await reader.readline() != header:
            raise git.GitError(_MISSING)
        data = await reader.readexactly(size)
        if await reader.readexactly(1) != b"\n":
            raise git.GitError(_MISSING)
        values[name] = _check_text(data.decode("utf8", errors="replace"))
    if await reader.read(1) or await proc.wait() != 0:
        raise git.GitError(_MISSING)
    return values


# 只重叠本地进程的冷启动，不缓存文件或跨请求共享管道。繁忙时退回原串行方式。
_MAX_PREFETCH = 1
_ACTIVE_READS: set[object] = set()
_PREFETCHING: set[asyncio.Task] = set()


async def _open_reader(cwd: str) -> asyncio.subprocess.Process | None:
    from app.services import git_transport

    cmd, env = git_transport._command_base()
    env["GIT_NO_LAZY_FETCH"] = "1"
    try:
        return await asyncio.create_subprocess_exec(
            *cmd, *_LOCAL, "cat-file", "--batch-command", cwd=cwd, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError:
        # 仅为预热而启动失败时，优先保留元数据查询和路径校验的原始错误。
        return None


async def _close_reader(proc: asyncio.subprocess.Process) -> None:
    if proc.stdin is not None:
        proc.stdin.close()
    if proc.returncode is None:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        # 取消请求时消费管道残余，避免大对象占满缓冲区导致 wait() 无法退出。
        if proc.stdout is not None:
            while await proc.stdout.read(65536):
                pass
        await proc.wait()


@asynccontextmanager
async def _reader(cwd: str, *, warm: bool = False):
    """仅在完成项目、路径和仓库校验后开启；拿到有效对象名之前不向 stdin 写任何字节。"""
    if warm and (len(_ACTIVE_READS) > 1 or len(_PREFETCHING) >= _MAX_PREFETCH):
        yield None
        return
    opening = asyncio.create_task(_open_reader(cwd))
    if warm:
        _PREFETCHING.add(opening)
    try:
        yield opening
    finally:
        # 第二次取消也不能丢掉尚未启动完的子进程；退出前必须完成回收。
        closing = asyncio.create_task(_reap_reader(opening))
        cancelled = None
        while not closing.done():
            try:
                await asyncio.shield(closing)
            except asyncio.CancelledError as error:
                cancelled = error
        await closing
        if cancelled is not None:
            raise cancelled


async def _reap_reader(opening: asyncio.Task) -> None:
    try:
        proc = await opening
        if proc is not None:
            await _close_reader(proc)
    finally:
        _PREFETCHING.discard(opening)


async def _duplex(cwd: str, hashes: list[str],
                  opening: asyncio.Task | None = None) -> dict[str, str] | None:
    """先核对对象名，再让本请求独占的 Git 查询类型及大小。"""
    from app.services import git_transport

    if not (1 <= len(hashes) <= 2) or not all(
            re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", h) for h in hashes):
        raise git.GitError(_MISSING)
    if opening is None:
        async with _reader(cwd) as started:
            return await _duplex(cwd, hashes, started)
    proc = await asyncio.shield(opening)
    if proc is None:
        return None
    try:
        return await asyncio.wait_for(_exchange(proc, hashes), timeout=git_transport.LOCAL_TIMEOUT)
    except (asyncio.TimeoutError, OSError, asyncio.IncompleteReadError, ValueError):
        raise git.GitError(_MISSING) from None


async def _staged(root: Path, repo: Path, rel: str) -> tuple[str | None, str | None]:
    cwd = str(repo)
    # 暂存区可能含跨目录重命名。这里不预热，保持校验完成后才创建对象进程。
    status = await git._must(cwd, *_LOCAL, "status", "--porcelain=v2", "-z",
                             "--untracked-files=no")
    before, after = await asyncio.to_thread(_staged_pair, status, root, repo, rel)
    hashes = list(dict.fromkeys(h for h in (before, after) if h))
    if not hashes:
        raise git.GitError(_MISSING)
    values = await _duplex(cwd, hashes)
    if values is not None:
        return values.get(before), values.get(after)
    request = "".join(h + "\n" for h in hashes).encode("ascii")
    # 必须先校验两端都是长度受限的 blob，再请求内容；只使用已核实的完整对象名。
    checked = await git._must(cwd, *_LOCAL, "cat-file", "--batch-check", stdin=request)
    headers = checked.splitlines()
    if len(headers) != len(hashes):
        raise git.GitError(_MISSING)
    sizes = [_blob_size(name, header) for name, header in zip(hashes, headers, strict=True)]
    data = await git._must(cwd, *_LOCAL, "cat-file", "--batch", stdin=request)
    raw = _check_text(data).encode("utf8")
    values = {}
    for name, header, size in zip(hashes, headers, sizes, strict=True):
        line, _, body = raw.partition(b"\n")
        if line != header.encode("ascii") or body[size:size + 1] != b"\n":
            raise git.GitError(_MISSING)
        values[name] = body[:size].decode("utf8")
        raw = body[size + 1:]
    if raw:
        raise git.GitError(_MISSING)
    return values.get(before), values.get(after)


def _working_file(target: Path) -> str | None:
    if not target.exists():
        return None
    if not target.is_file():
        raise HTTPException(400, "仅支持文件对比")
    with target.open("rb") as stream:
        data = stream.read(TEXT_LIMIT + 1)
    if len(data) > TEXT_LIMIT:
        raise HTTPException(413, _LARGE)
    return decode_text(data)


def _location(root: Path, path: str) -> tuple[Path, Path, Path]:
    root = root.resolve()
    target = safe_project_path(root, path)
    parent = target.parent
    if target == root or ".git" in [p.lower() for p in target.relative_to(root).parts]:
        raise HTTPException(403, "不支持对比此路径")
    while parent != root and not parent.is_dir():
        parent = parent.parent
    return root, target, parent


async def comparison(root: Path, path: str, staged: bool) -> dict:
    # 并发批量请求时不额外占用启动槽位；本次窗口内仍会独立核对仓库和最新索引。
    ticket = object()
    _ACTIVE_READS.add(ticket)
    try:
        return await _comparison(root, path, staged)
    finally:
        _ACTIVE_READS.discard(ticket)


async def _comparison(root: Path, path: str, staged: bool) -> dict:
    root, target, parent = await asyncio.to_thread(_location, root, path)
    repository = await git.repo_root(str(parent))
    repo = await asyncio.to_thread(Path(repository).resolve)
    if not target.is_relative_to(repo):
        raise HTTPException(403, "文件不在项目仓库中")
    rel = target.relative_to(repo).as_posix()
    if staged:
        before, after = await _staged(root, repo, rel)
    else:
        # 一侧先失败时也回收另一侧的 Git 进程，不把旧请求的工作留给下一次刷新。
        pending = (asyncio.create_task(_index(str(repo), rel)),
                   asyncio.create_task(asyncio.to_thread(_working_file, target)))
        try:
            before, after = await asyncio.gather(*pending)
        except BaseException:
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            raise
    if before is None and after is None:
        raise git.GitError("未找到可用版本，请刷新变更或查看工具报告")
    return {
        "before": before,
        "after": after,
        "path": target.relative_to(root).as_posix(),
        "deleted": after is None,
        "truncated": False,
    }
