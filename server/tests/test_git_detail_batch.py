"""Git detail 的兼容边界：严格配对、原始显示路径、老版本及自定义颜色回退。"""
from __future__ import annotations

import pytest

from app.services import git_service as git

SHA = "ef90" * 10
HEADER = ":100644 100644 abc1234 def5678 M\t"
META = "\x1f".join((SHA, "a", "a@b", "2026-06-01", "", "first\n\nparagraph\x1f2\n"))
DIFF = "diff --git a/1 b/1\n--- a/1\n+++ b/1\n"
RAW = HEADER + "one\n1\t0\tone\n"
OLD = [{"path": "one", "code": "M", "additions": 1, "deletions": 0}]


def test_raw_records_keep_display_path_and_binary():
    path = r'"one\tand\ntwo"'
    text = HEADER + path + "\n" + HEADER + "中文 3\n-\t-\t" + path + "\n4\t0\t中文 3\n"
    assert git._raw_detail(text) == [
        {"path": path, "code": "M", "additions": None, "deletions": None},
        {"path": "中文 3", "code": "M", "additions": 4, "deletions": 0},
    ]
    assert git._raw_detail("\n") == []


@pytest.mark.parametrize("text", [
    HEADER + "one\n1\t0\ttwo",
    HEADER + "one\n" + HEADER + "two\n1\t0\ttwo\n1\t0\tone",
    HEADER + "\n1\t0\t",
    HEADER.replace(" M", " R100") + "one\ttwo\n1\t0\tone",
    HEADER + "one\nx\t0\tone",
    "1\t0\tone\n",
    HEADER + "one\n",
    "unexpected\n",
])
def test_do_not_accept_missing_or_unpaired_rows(text):
    assert git._raw_detail(text) is None


@pytest.mark.asyncio
async def test_detail_record_reads_one_process_per_request(monkeypatch):
    runs = []

    async def run(root, *args):
        runs.append(args)
        assert root == "repo" and args[-1] == SHA[:8]
        assert args[0] == "diff-tree" and {"--root", "--always", "--no-renames", "--raw", "--numstat"} <= set(args)
        return 0, META + "\0\n" + RAW, ""

    monkeypatch.setattr(git, "_run", run)
    for _ in range(2):
        parts, files = await git._detail_record("repo", SHA[:8])
        assert parts == META.split("\x1f", 5)
        assert files == OLD
    assert len(runs) == 2


@pytest.mark.parametrize("probe", [
    (1, "", "old git"),
    (0, META, ""),
    (0, META + "\0" + HEADER + "one", ""),
    (0, META.replace(SHA, "a" * 40) + "\0\n" + RAW, ""),
])
@pytest.mark.asyncio
async def test_commit_fallback_with_full_sha(monkeypatch, probe):
    calls = []

    async def run(*args):
        return probe

    async def must(root, *args):
        assert root == "repo"
        calls.append(args)
        if args[0] == "show":
            assert args[-1] == SHA[:8]
            return META
        assert args[-1] == SHA and "--no-renames" in args
        return "M\tone\n" if "--name-status" in args else "1\t0\tone\n"

    monkeypatch.setattr(git, "_run", run)
    monkeypatch.setattr(git, "_must", must)
    assert await git._detail_record("repo", SHA[:8]) == (META.split("\x1f", 5), OLD)
    assert len(calls) == 3


@pytest.mark.parametrize("stat,raw", [
    ("\x1b[31mstat\n\n" + DIFF, RAW),
    ("undivided", RAW),
    ("stat\n\n" + DIFF, "1\t0\tone\n"),
    ("stat\n\n" + DIFF, ""),
])
@pytest.mark.asyncio
async def test_stash_fallback_preserves_no_color_patch_and_order(monkeypatch, stat, raw):
    calls = []

    async def run(root, *args):
        return (0, raw if "--raw" in args else stat, "")

    async def must(root, *args):
        calls.append(args)
        assert root == "repo" and args[-1] == "stash@{2}" and "--include-untracked" in args
        if "--patch" in args:
            assert "--no-color" in args
            return DIFF
        if "--stat" in args:
            return "stat"
        assert "--no-renames" in args
        return "M\tone\n" if "--name-status" in args else "1\t0\tone\n"

    monkeypatch.setattr(git, "_run", run)
    monkeypatch.setattr(git, "_must", must)
    assert await git._stash_record("repo", "stash@{2}") == ("stat", DIFF, OLD)
    assert len(calls) == 4


@pytest.mark.asyncio
async def test_stash_split_keeps_following_patch_sections(monkeypatch):
    calls = []

    async def run(root, *args):
        calls.append(args)
        assert root == "repo" and args[-1] == "stash@{1}" and "--include-untracked" in args
        if "--stat" in args:
            assert "--patch" in args and "--no-renames" not in args
            return 0, "stat\n\n" + DIFF + "\n" + DIFF, ""
        assert {"--raw", "--numstat", "--no-renames"} <= set(args)
        return 0, RAW, ""

    monkeypatch.setattr(git, "_run", run)
    assert await git._stash_record("repo", "stash@{1}") == ("stat", DIFF + "\n" + DIFF, OLD)
    assert len(calls) == 2

