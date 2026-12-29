"""预览的本地对象协议：仅使用内存中的短字节流，不启动用户 Git 进程。"""

import asyncio

import pytest
from fastapi import HTTPException

from app.services import collaboration_review as review
from app.services import git_transport

OID1 = "a" * 40
OID2 = "b" * 64
H1 = f"{OID1} blob 3\n".encode()
H2 = f"{OID2} blob 0\n".encode()


class _Pipe:
    def __init__(self):
        self.writes = []
        self.closed = False
        self.started = asyncio.Event()

    def write(self, data):
        assert not self.closed
        self.writes.append(data)
        self.started.set()

    async def drain(self):
        pass

    def close(self):
        self.closed = True


class _Process:
    def __init__(self, raw, code=0, *, stall=False):
        self.code = code
        self.returncode = None
        self.stdin = _Pipe()
        self.stdout = asyncio.StreamReader()
        self.stdout.feed_data(raw)
        self.stall = stall
        if not stall:
            self.stdout.feed_eof()

    async def wait(self):
        if self.returncode is None:
            self.returncode = self.code
        return self.returncode

    def kill(self):
        self.returncode = -9
        if self.stall:
            self.stdout.feed_eof()


def _mock(monkeypatch, raw=b"", **options):
    proc = _Process(raw, **options)

    async def spawn(*args, cwd, env, **kwargs):
        assert cwd == "fixture-only" and args[0] == "git"
        assert args[-2:] == ("cat-file", "--batch-command")
        assert "protocol.allow=never" in args
        assert env["GIT_TERMINAL_PROMPT"] == "0" and env["GIT_NO_LAZY_FETCH"] == "1"
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    return proc


async def test_checks_both_sizes_before_requesting_contents(monkeypatch):
    proc = _mock(monkeypatch, H1 + H2 + H1 + "文\n".encode() + H2 + b"\n")
    data = await review._duplex("fixture-only", [OID1, OID2])
    assert data == {OID1: "文", OID2: ""}
    assert proc.stdin.writes == [
        f"info {OID1}\ninfo {OID2}\n".encode(),
        f"contents {OID1}\ncontents {OID2}\n".encode(),
    ]
    assert proc.stdin.closed and proc.returncode == 0


async def test_oversize_second_object_never_fetches_first(monkeypatch):
    proc = _mock(monkeypatch, H1 + f"{OID2} blob {review.TEXT_LIMIT + 1}\n".encode())
    with pytest.raises(HTTPException) as error:
        await review._duplex("fixture-only", [OID1, OID2])
    assert error.value.status_code == 413
    assert len(proc.stdin.writes) == 1
    assert proc.stdin.closed and proc.returncode is not None


@pytest.mark.parametrize("header", [
    b"bad\n", H2, H1.replace(b"blob", b"tree"), H1.replace(b" 3", b" -1"), H1[:-1],
])
async def test_invalid_header_rejected_without_contents(monkeypatch, header):
    proc = _mock(monkeypatch, header)
    with pytest.raises(git_transport.GitError):
        await review._duplex("fixture-only", [OID1])
    assert len(proc.stdin.writes) == 1 and proc.stdin.closed


@pytest.mark.parametrize("raw", [
    H2 + b"\n", H1, H1 + b"ok\n", H1 + b"abc!", H1 + b"abc\nextra",
])
async def test_truncated_changed_or_extra_bytes_are_not_a_valid_pair(monkeypatch, raw):
    proc = _mock(monkeypatch, H1 + raw)
    with pytest.raises(git_transport.GitError):
        await review._duplex("fixture-only", [OID1])
    assert proc.stdin.closed and proc.returncode is not None


@pytest.mark.parametrize("body", [b"x\x00x", b"x\xffx", b"\xef\xbf\xbd"])
async def test_binary_and_invalid_content_are_415(monkeypatch, body):
    _mock(monkeypatch, H1 + H1 + body + b"\n")
    with pytest.raises(HTTPException) as error:
        await review._duplex("fixture-only", [OID1])
    assert error.value.status_code == 415


async def test_only_old_git_option_error_can_fall_back(monkeypatch):
    old = _mock(monkeypatch, code=129)
    assert await review._duplex("fixture-only", [OID1]) is None
    assert len(old.stdin.writes) == 1 and old.stdin.closed
    other = _mock(monkeypatch, code=1)
    with pytest.raises(git_transport.GitError):
        await review._duplex("fixture-only", [OID1])
    assert len(other.stdin.writes) == 1 and other.stdin.closed


async def test_timeout_closes_pipe_and_reaps_worker(monkeypatch):
    proc = _mock(monkeypatch, stall=True)
    monkeypatch.setattr(git_transport, "LOCAL_TIMEOUT", 0.05)
    with pytest.raises(git_transport.GitError):
        await review._duplex("fixture-only", [OID1])
    assert proc.stdin.closed and proc.returncode == -9


async def test_cancel_closes_pipe_and_reaps_worker(monkeypatch):
    proc = _mock(monkeypatch, stall=True)
    task = asyncio.create_task(review._duplex("fixture-only", [OID1]))
    await asyncio.wait_for(proc.stdin.started.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert proc.stdin.closed and proc.returncode == -9


async def test_cancel_twice_while_git_is_being_created(monkeypatch):
    proc = _Process(b"", stall=True)
    first, resume = asyncio.Event(), asyncio.Event()

    async def delayed(cwd):
        first.set()
        await resume.wait()
        return proc

    async def read():
        async with review._reader("synthetic", warm=True) as opening:
            await review._duplex("synthetic", [OID1], opening)

    monkeypatch.setattr(review, "_open_reader", delayed)
    task = asyncio.create_task(read())
    await asyncio.wait_for(first.wait(), 2)
    task.cancel()
    await asyncio.sleep(0)
    task.cancel()
    await asyncio.sleep(0)
    resume.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert proc.stdin.closed and not proc.stdin.writes and proc.returncode == -9
    assert not review._PREFETCHING


async def test_warmup_skipped_during_burst(monkeypatch):
    async def unexpected(*args):
        pytest.fail("并发读时不应投机拉起进程")

    monkeypatch.setattr(review, "_open_reader", unexpected)
    monkeypatch.setattr(review, "_ACTIVE_READS", {object(), object()})
    async with review._reader("synthetic", warm=True) as opening:
        assert opening is None


async def test_failed_metadata_never_requests_object(monkeypatch):
    proc = _mock(monkeypatch, stall=True)
    with pytest.raises(git_transport.GitError):
        async with review._reader("fixture-only", warm=True):
            raise git_transport.GitError("合成仓库无效")
    assert proc.stdin.closed and not proc.stdin.writes and proc.returncode == -9
    assert not review._PREFETCHING
