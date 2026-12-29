"""建树 GET 不能改变自动建树探测、越过父目录边界或把孤儿当成正常分支。"""
import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import worktree_listing as listing


@pytest.mark.asyncio
@pytest.mark.parametrize("head,branch", [
    ("", ""),
    ("a" * 40 + "\ndev\n", "dev"),
    ("a" * 40 + "\nHEAD\n", "HEAD"),
    ("b" * 64 + "\nfeature/一\n", "feature/一"),
])
async def test_read_candidates_checked_root_and_branch(tmp_path, monkeypatch, head, branch):
    calls = []

    async def read(path, *args):
        calls.append(args)
        assert path == tmp_path
        if args[0] == "rev-parse":
            assert args == ("rev-parse", "--show-toplevel", "--revs-only", "HEAD", "--abbrev-ref", "HEAD")
            return path.as_posix() + "\n" + head
        assert args == ("status", "--porcelain")
        return "?? .chatcoder/\n"

    monkeypatch.setattr(listing, "_read", read)
    assert await listing._describe_candidates(str(tmp_path), True) == [{
        "path": tmp_path.as_posix(), "name": tmp_path.name, "is_root": True,
        "has_commits": bool(branch), "branch": branch, "dirty": False, "rel": "",
    }]
    assert len(calls) == 1 + int(bool(branch))


@pytest.mark.asyncio
async def test_inner_directory_does_not_request_parent_status(tmp_path, monkeypatch):
    async def read(path, *args):
        assert args[0] == "rev-parse"
        return path.parent.as_posix() + "\n" + ("c" * 40) + "\nmain\n"

    monkeypatch.setattr(listing, "_read", read)
    assert await listing._describe_candidates(str(tmp_path), True) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [None, "", "bad\nresponse\n", "foo\nwrong\nmain\n"])
async def test_unknown_git_response_rechecks_location(tmp_path, monkeypatch, raw):
    (tmp_path / ".git").mkdir()
    seen = []

    async def read(*args):
        return raw

    async def recheck(path):
        seen.append(path)
        return "legacy"

    monkeypatch.setattr(listing, "_read", read)
    monkeypatch.setattr(listing, "_repo_root_of", recheck)
    assert await listing._candidate_head(tmp_path) == ("legacy", None)
    assert seen == [str(tmp_path)]


@pytest.mark.asyncio
async def test_write_probe_never_borrows_get_state(tmp_path, monkeypatch):
    order = []
    db = SimpleNamespace(info={})

    async def get_project(conn, pid):
        assert conn is db
        order.append(pid)
        return SimpleNamespace(path=str(tmp_path))

    def record(value):
        async def run(path):
            assert path == str(tmp_path)
            order.append(value)
            return value
        return run

    async def unexpected(*args):
        pytest.fail("GET 逻辑不能流到写路径")

    monkeypatch.setattr(listing, "_read", unexpected)
    monkeypatch.setattr(listing, "_project_of", get_project)
    monkeypatch.setattr(listing, "_repo_root_of", record(str(tmp_path)))
    monkeypatch.setattr(listing, "_has_commits", record(True))
    monkeypatch.setattr(listing, "_default_branch", record("dev"))
    monkeypatch.setattr(listing, "_is_repo_dirty", record(False))
    [card] = await listing.list_repo_candidates(db, 47)
    assert order == [47, str(tmp_path), True, "dev", False]
    assert card["branch"] == "dev" and not card["dirty"]


@pytest.mark.asyncio
async def test_read_candidate_projects_location_only(tmp_path, monkeypatch):
    closed = False

    class Fake:
        info = {"standalone_candidates": True}

        async def execute(self, query):
            assert list(query.selected_columns.keys()) == ["path"]
            return SimpleNamespace(one_or_none=lambda: SimpleNamespace(path=str(tmp_path)))

        async def close(self):
            nonlocal closed
            closed = True

    async def read(path, *args):
        assert closed
        return path.as_posix() + "\n"

    monkeypatch.setattr(listing, "_read", read)
    [card] = await listing.list_repo_candidates(Fake(), 93)
    assert card["has_commits"] is False


@pytest.mark.asyncio
async def test_candidate_children_order_and_bound(tmp_path, monkeypatch):
    for rel in ("z", "a", "d", "apps/web", "b", "m", "p"):
        (tmp_path / rel / ".git").mkdir(parents=True)
    active = peak = 0

    async def read(path: Path, *args):
        nonlocal active, peak
        if path == tmp_path:
            return None
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(.015 if path.name == "a" else .001)
        active -= 1
        if args[0] == "status":
            return " M changed\n" if path.name == "web" else ""
        return path.as_posix() + "\n" + ("c" * 40) + "\nmain\n"

    monkeypatch.setattr(listing, "_read", read)
    cards = await listing._describe_candidates(str(tmp_path), True)
    assert [c["rel"] for c in cards] == ["a", "apps/web", "b", "d", "m", "p", "z"]
    assert [c["name"] for c in cards if c["dirty"]] == ["apps/web"]
    assert active == 0 and 1 < peak <= 3

