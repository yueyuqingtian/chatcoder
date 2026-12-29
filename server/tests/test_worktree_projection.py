"""Use no external Git process here. Real independent worktrees: tools/bench-worktree-members.py."""

import asyncio
from pathlib import Path

import pytest
from app.services import worktree_status as cards


@pytest.mark.parametrize("width", [40, 64])
def test_quoted_path_raw_head_and_membership(tmp_path: Path, width: int):
    root = tmp_path / "主 仓"
    commit = "b" * width
    pair = f"{root}/.git\r\n{commit}\r\nHEAD\r\n"
    assert cards._source(root, pair) is None
    assert cards._source(tmp_path, pair) == (root, None, commit)
    assert cards._source(tmp_path, pair.replace("HEAD", "qa/vue")) == (root, "qa/vue", commit)
    assert cards._source(tmp_path, pair.replace(commit, "a" * 11)) is None
    assert cards._source(tmp_path, pair.replace(commit, "x" * width)) is None
    assert cards._source(tmp_path, pair.replace(".git", "ordinary")) is None
    assert cards._source(tmp_path, "") is None


@pytest.mark.asyncio
async def test_detached_source_uses_actual_commit_pair(monkeypatch, tmp_path: Path):
    parent = tmp_path / "main"
    member = tmp_path / "other"
    old, new = "0" * 40, "a" * 40
    calls = []

    async def fake(path, *args):
        calls.append((path, args))
        if args[0] == "rev-parse":
            assert path == parent and args[1:] == ("--verify", "HEAD")
            return old + "\n"
        assert path == member and args[-2:] == ("--end-of-options", old + "..." + new)
        return "2\t1\n"

    monkeypatch.setattr(cards, "_read", fake)
    assert await cards._counts(parent, member, new) == (2, 1)
    assert await cards._counts(parent, member, old) == (0, 0)
    assert len(calls) == 3


@pytest.mark.asyncio
async def test_order_and_caps_across_two_parallel_groups(monkeypatch, tmp_path: Path):
    active = peak = 0
    parent, member = tmp_path / "src", tmp_path / "members"
    dirs = [(f"apps/p{i}", member / f"p{i}") for i in range(10)]

    async def run(path, *args):
        nonlocal active, peak
        assert args[0] == "--no-optional-locks"
        active += 1
        try:
            peak = max(peak, active)
            await asyncio.sleep(0)
            if args[1] == "rev-parse":
                if args[2] == "--verify":
                    return 0, "b" * 40, ""
                return 0, f"{parent}/.git\n{'b' * 40}\nqa\n", ""
            assert args[1] == "status"
            return 0, "?? .chatcoder/\n" if path.endswith("0") else " M a b.txt\n", ""
        finally:
            active -= 1

    monkeypatch.setattr(cards, "_run", run)
    monkeypatch.setattr(cards, "_paths", lambda _: dirs)
    a, b = await asyncio.gather(
        cards.member_cards("a", counts=True), cards.member_cards("b", counts=False)
    )
    assert active == 0 and 1 < peak <= 4
    assert [x["rel"] for x in a] == [x["rel"] for x in b] == [x[0] for x in dirs]
    assert all(x["ahead"] == x["behind"] == 0 for x in a)
    assert all(x["source"] == parent.as_posix() for x in b)
    assert not a[0]["dirty"] and all(x["dirty"] for x in b[1:])


@pytest.mark.asyncio
async def test_transient_absence_and_orphan_are_not_cached(monkeypatch, tmp_path: Path):
    parent = tmp_path / "src"

    async def run(_path, *args):
        if args == ("rev-parse", "--git-common-dir"):
            return f"{parent}/.git\n"
        return None

    monkeypatch.setattr(cards, "_read", run)
    record = await cards._describe("a", tmp_path / "other", False)
    assert record is not None and record["branch"] is None and record["dirty"]
    assert await cards.member_cards(str(tmp_path / "gone"), counts=True) == []
    assert not (tmp_path / "gone").exists()
