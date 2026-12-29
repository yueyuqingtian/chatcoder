"""Interrupt/late-edit test cases loaded only by the isolated fixture runner."""
from test_merge_batch import trees, repo, db, _git, api, preview, check, changes

import asyncio
import json
import os
from pathlib import Path
import pytest

from app.services import git_merge_engine as ge, merge_publish as pub, merge_receipts as mr


async def test_no_partial_issue(trees, db, monkeypatch):
    left, right, pid = trees
    original = check(left)
    async with api(db, pid) as client:
        async def broken(*args, **kwargs):
            raise ge.GitMergeUnavailable("intentional")
        with monkeypatch.context() as mp:
            mp.setattr(ge, "snapshot_dirty", broken)
            response = await client.post("preview", json={"for_apply": True})
            assert response.status_code in (400, 409) and "preview_id" not in response.json()
        with monkeypatch.context() as mp:
            real = mr.seal
            def late(*args):
                (right / "late.txt").write_bytes(b"external")
                return real(*args)
            mp.setattr(mr, "seal", late)
            response = await client.post("preview", json={"for_apply": True})
            assert response.status_code == 200 and "preview_id" not in response.json()
    assert check(left) == original


async def test_dont_overwrite_late_editor(trees, db, monkeypatch):
    left, right, pid = trees
    async with api(db, pid) as client:
        receipt = await preview(client)
    previous = check(left)
    real = pub.install
    def fail(root, tmp, n, edit, made):
        real(root, tmp, n, edit, made)
        if n == 1:
            (left / "app.txt").write_bytes(b"simultaneous editor\n")
            raise PermissionError("synthetic failure")
    monkeypatch.setattr(pub, "install", fail)
    async with api(db, pid) as client:
        response = await client.post("apply", json={"preview_id":receipt, "files":changes()})
    assert response.status_code == 409
    assert response.headers["X-ChatCoder-Merge-State"] == "recovery-required"
    assert response.json()["error"]["merge_state"] == "recovery-required"
    assert "并发编辑" in response.json()["error"]["message"]
    state = check(left)
    assert state[0] == previous[0] and state[2] == previous[2]
    assert (left / "app.txt").read_bytes() == b"simultaneous editor\n"
    assert (left / "z.txt").read_bytes() == b"before\n"
    assert not (left / ".git/index.lock").exists()
    [saved] = (left / ".git").glob("chatcoder-merge-*")
    doc = json.loads((saved / "manifest.json").read_bytes())
    assert doc["paths"][0]["name"] == "app.txt"
    assert (saved / doc["paths"][0]["file"]).read_bytes() == previous[-1]["app.txt"]
    assert "line1" not in json.dumps(doc)


async def test_indeterminate_publish_no_reset(trees, db, monkeypatch):
    left, right, pid = trees
    async with api(db, pid) as client:
        receipt = await preview(client)
    previous = check(left)
    real = pub.os.replace
    def blocked(src, dest):
        if Path(dest) == left / ".git/index":
            raise PermissionError("synthetic index failure")
        return real(src, dest)
    with monkeypatch.context() as mp:
        mp.setattr(pub.os, "replace", blocked)
        async with api(db, pid) as client:
            response = await client.post("apply", json={"preview_id":receipt, "files":changes()})
        assert response.status_code == 409
        assert response.headers["X-ChatCoder-Merge-State"] == "commit-uncertain"
        assert response.json()["error"]["merge_state"] == "commit-uncertain"
        assert "待核对" in response.json()["error"]["message"]
    assert (left / ".git/index.lock").is_file()
    [saved] = (left / ".git").glob("chatcoder-merge-*")
    assert json.loads((saved / "manifest.json").read_bytes())["stage"] == "verify"
    assert _git(left, "rev-parse", "HEAD^") == previous[0]
    assert _git(left, "--no-optional-locks", "ls-files", "--stage") == previous[2]
    assert (left / "other.md").read_bytes() == previous[-1]["other.md"]


async def test_ai_clean_returns_same_token_without_inference(trees, db, monkeypatch):
    from app.services import worktree_service as service
    async def reject(*args, **kwargs):
        raise AssertionError("unexpected inference request")
    monkeypatch.setattr(service, "ai_merge_suggest", reject)
    left, right, pid = trees
    async with api(db, pid) as client:
        response = (await client.post("ai-all", json={"for_apply":True})).raise_for_status().json()
        assert response["preview_id"] and response["preview_id"] == response["preview"]["preview_id"]
        assert response["report"]["ai"] == 0


async def test_conflict_with_spaces_and_multiple_hunks(trees, db):
    left, right, pid = trees
    name = "a b"
    source = ["line-" + str(i) for i in range(50)]
    (right / name).write_text("\n".join(source), encoding="utf8")
    (left / name).write_bytes(b"diff")
    _git(right, "add", "--", name)
    _git(right, "commit", "-m", "source")
    _git(left, "add", "--", name)
    _git(left, "commit", "--only", "-m", "target", "--", name)
    state = check(left), check(right)
    async with api(db, pid) as client:
        response = (await client.post("preview", json={"for_apply": True})).raise_for_status().json()
        assert "preview_id" not in response
        assert any(f["path"] == name and f["conflict"] for f in response["files"])
    assert state == (check(left), check(right))
    base = "\n".join(source) + "\n"
    ours = base.replace("line-2\n", "X\n").replace("line-42\n", "X\n")
    theirs = base.replace("line-2\n", "Y\n").replace("line-42\n", "Y\n")
    result = await ge.merge_file(ours, base, theirs)
    assert not result["clean"] and result["content"].count("<<<<<<<") == 2


async def test_preflight_rejects_reparse_and_oversize(trees, db):
    left, right, pid = trees
    before = check(left)
    (right / "big.md").write_bytes(b"A" * (mr.MAX_FILE + 1))
    async with api(db, pid) as client:
        response = await client.post("preview", json={"for_apply": True})
        assert response.status_code in (400, 409) and not response.json().get("preview_id")
    assert check(left) == before
    for path in ("", ".", "name.", "a/../b", ".git/x", "one/NUL", "a:b", "a/b\\c", "aux.txt"):
        with pytest.raises(mr.Conflict):
            mr.checked(path)
    context = mr.Context(pid, 1, "to_main", "", left, right, "", "main", "qa")
    for names in (["path", "PATH"], ["café", "cafe\u0301"], ["file", "file/nested"]):
        assert mr.seal(context, [{"path": n} for n in names], {}, None).get("apply_disabled")
    # A file with another hard link must not be used as a merge target.
    os.link(right / "z.txt", right / "same.txt")
    with pytest.raises(mr.Conflict):
        mr.read(right, "z.txt")
