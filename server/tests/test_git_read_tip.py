"""提交列表和贮藏列表可共享只读根探测，但不能共享跨请求工作状态。"""
import pytest

from app.services import git_service as git


@pytest.mark.asyncio
async def test_read_tip_preserves_empty_and_new_head_without_cache(tmp_path, monkeypatch):
    root = tmp_path.as_posix()
    outputs = [root + "\n", root + "\n" + "c" * 40 + "\n", root + "\n" + "d" * 64 + "\n"]

    async def command(cwd, *args):
        assert cwd == str(tmp_path)
        assert args == ("rev-parse", "--show-toplevel", "--revs-only", "HEAD")
        return 0, outputs.pop(0), ""

    monkeypatch.setattr(git, "_run", command)
    assert await git._history_root(str(tmp_path)) is None
    assert await git._history_root(str(tmp_path)) == root
    assert await git._history_root(str(tmp_path)) == root
    assert not outputs


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", ["", "dir\nbad-object", "dir\n" + "b" * 40 + "\nextra"])
async def test_read_tip_rechecks_unexpected_git_formats(tmp_path, monkeypatch, raw):
    calls = []

    async def command(*args):
        return 0, raw, ""

    async def legacy(path):
        calls.append(path)
        return "legacy"

    async def verify(path):
        calls.append(path)
        return False

    monkeypatch.setattr(git, "_run", command)
    monkeypatch.setattr(git, "repo_root", legacy)
    monkeypatch.setattr(git, "_has_head", verify)
    assert await git._history_root(str(tmp_path)) is None
    assert calls == [str(tmp_path), "legacy"]


@pytest.mark.asyncio
async def test_read_tip_old_errors_and_no_remote_query_for_plain_decorations(tmp_path, monkeypatch):
    with pytest.raises(git.GitError, match="项目目录不存在"):
        await git.log(str(tmp_path / "missing"))
    calls = []
    labels = ["HEAD -> main", "tag: v1"]
    remotes = ["upstream\n", "another\n"]

    async def command(cwd, *args):
        return 0, tmp_path.as_posix() + "\n" + "c" * 40, ""

    async def output(cwd, *args):
        calls.append(args[0])
        if args[0] == "remote":
            return remotes.pop(0)
        assert args[0] == "log"
        return "".join(f"abc\x1fa\x1fu\x1fdate\x1fmsg\x1f\x1f{label}\x1e" for label in labels)

    monkeypatch.setattr(git, "_run", command)
    monkeypatch.setattr(git, "_must", output)
    first = await git.log(str(tmp_path))
    assert first[1]["refs"][0]["kind"] == "tag"
    assert calls == ["log"]
    labels[:] = ["upstream/dev", "feature/panel"]
    second = await git.log(str(tmp_path))
    assert [r["refs"][0]["kind"] for r in second] == ["remote", "branch"]
    third = await git.log(str(tmp_path))
    assert [r["refs"][0]["kind"] for r in third] == ["branch", "branch"]
    assert calls == ["log", "log", "remote", "log", "remote"]

