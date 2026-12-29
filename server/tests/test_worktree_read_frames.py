"""工作树面板专用，只读预览不承担签发合并凭证的职责。"""
import asyncio
import subprocess

import pytest

from app.services import git_merge_engine as ge, worktree_frames as frames


@pytest.mark.parametrize("path", [
    "", " leading", "trailing ", "line\nbreak", "line\rbreak", "column\tname",
    "folder/", "nested//name", "a\x00b", "\udc81", "x" * 4096,
])
def test_unrepresentable_names_request_original_show(path):
    assert frames._queries(("HEAD", "main", "v1"), [path]) is None


@pytest.mark.asyncio
async def test_bytes_missing_empty_large_and_new_revision(tmp_path):
    repo = str(tmp_path)

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "protocol.allow=never", "-c", "core.autocrlf=false",
             "-c", "user.name=qa", "-c", "user.email=qa@example.invalid", *args],
            cwd=repo, timeout=40,
        ).decode().strip()

    git("init", "-b", "main")
    body = tmp_path / "中文 Name.txt"
    raw = b"\x00\xff\x81\r\n"
    body.write_bytes(raw)
    (tmp_path / "blank").write_bytes(b"")
    (tmp_path / "large").write_bytes(b"z" * (frames._MAX_BLOB + 1))
    git("add", "-A")
    git("commit", "-m", "first")
    oid = git("rev-parse", "HEAD")
    names = [body.name, "absent", "blank"]
    revs = (oid, "HEAD", "main")
    batch = await frames.read_frames(repo, revs, names)
    if batch is None:
        help_text = subprocess.run(["git", "cat-file", "-h"], cwd=repo, capture_output=True)
        if b"batch-command" not in help_text.stdout + help_text.stderr:
            pytest.skip("Git only supports original show fallback")
    assert batch is not None
    assert batch["absent"] == (None, None, None)
    assert batch["blank"] == ("", "", "")
    assert batch[body.name] == (raw.decode("utf8", "surrogateescape"),) * 3
    assert batch[body.name][0] == await ge.show_file(repo, oid, body.name)
    assert await frames.read_frames(repo, revs, ["large"]) is None
    body.write_bytes(b"changed\r\n")
    git("add", "-A")
    git("commit", "-m", "second")
    current = await frames.read_frames(repo, revs, names)
    assert current[body.name] == (batch[body.name][0], "changed\r\n", "changed\r\n")


class _Tx:
    def __init__(self):
        self.parts = []

    def write(self, value):
        self.parts.append(value)

    async def drain(self):
        pass

    def close(self):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [
    b"",
    b"invalid blob 1\n",
    b"a" * 40 + b" tree 3\n",
    b"a" * 40 + b" blob 2\n" + b"b" * 40 + b" blob 2\nok\n",
    b"a" * 40 + b" blob 2\n" + b"a" * 40 + b" blob 2\nokx",
    b"a" * 40 + b" blob 2\n" + b"a" * 40 + b" blob 2\nok\nextra",
])
async def test_bad_batch_rejected_as_whole(reply):
    from types import SimpleNamespace

    stream = asyncio.StreamReader()
    stream.feed_data(reply)
    stream.feed_eof()
    tx = _Tx()
    proc = SimpleNamespace(stdout=stream, stdin=tx)
    assert await frames._exchange(proc, {"doc": (b"main:doc",)}) is None
    assert tx.parts[0] == b"info main:doc\n"


@pytest.mark.asyncio
async def test_cancel_waits_for_both_indexes_and_returns_single_slot(monkeypatch):
    started, stopped = set(), set()
    ready = asyncio.Event()

    async def fake(path):
        started.add(path)
        if len(started) == 2:
            ready.set()
        try:
            await asyncio.Future()
        finally:
            stopped.add(path)

    monkeypatch.setattr(ge, "snapshot_dirty", fake)
    task = asyncio.create_task(frames.snapshots("main", "linked"))
    await asyncio.wait_for(ready.wait(), timeout=3)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert started == stopped == {"main", "linked"}
    assert frames._DUAL.acquire(blocking=False)
    frames._DUAL.release()

