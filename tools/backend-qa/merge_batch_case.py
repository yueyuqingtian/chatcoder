"""Copied by bench-merge-batch.py, never runs against the checkout or existing Git repositories."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path

import httpx
from fastapi import FastAPI
import pytest

from test_worktree_service import repo, db, _git, _seed_project
from app.services import worktree_service as ws

HOME = Path(os.environ["MERGE_TEST_HOME"]).resolve()
assert HOME.name.startswith("chatcoder-synthetic-") and Path.cwd() == HOME / "server"
assert Path.home().parent == HOME and os.environ["GIT_ALLOW_PROTOCOL"] == ""


def check(root):
    return (_git(root, "rev-parse", "HEAD"), _git(root, "--no-optional-locks", "status", "--porcelain"),
            _git(root, "ls-files", "--stage"),
            {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*")
             if p.is_file() and not ({".git", ".chatcoder"} & set(p.relative_to(root).parts))})


@pytest.fixture
async def trees(repo, db):
    assert repo.resolve().is_relative_to(HOME)
    pid = await _seed_project(db, repo)
    (repo / "z.txt").write_bytes(b"before\n")
    (repo / "gone.md").write_bytes(b"remove\n")
    _git(repo, "add", "--", "z.txt", "gone.md")
    _git(repo, "commit", "-m", "more")
    res = await ws.create_worktree_for_project(db, pid, name="linked")
    right = Path(res["path"])
    assert right.resolve().is_relative_to(HOME)
    (right / "app.txt").write_bytes(b"first\n")
    (right / "z.txt").write_bytes(b"second\n")
    _git(right, "add", "--", "app.txt", "z.txt")
    _git(right, "commit", "-m", "input")
    (repo / "other.md").write_bytes(b"staged\n")
    _git(repo, "add", "--", "other.md")
    (repo / "other.md").write_bytes(b"staged\nlocal\n")
    (repo / "untracked.md").write_bytes(b"keep\n")
    return repo, right, res["project_id"]


def changes():
    return [{"path": "app.txt", "content": "first\n"}, {"path": "z.txt", "content": "second\n"}]


async def test_negative_control_no_partial_write(trees, db):
    left, right, pid = trees
    files = changes()
    files[-1]["content"] = "<<<<<<< ours\npartial\n=======\nother\n>>>>>>> theirs\n"
    before = check(left), check(right)
    with pytest.raises(ValueError):
        await ws.merge_apply(db, pid, files)
    assert (check(left), check(right)) == before


async def test_negative_control_no_unrelated_commit(trees, db):
    left, right, pid = trees
    before = check(right)
    result = await ws.merge_apply(db, pid, changes())
    assert result["ok"] and result["committed"]
    assert _git(left, "diff", "--cached", "--name-only").strip() == "other.md"
    assert _git(left, "show", ":other.md") == "staged\n"
    assert (left / "other.md").read_bytes() == b"staged\nlocal\n"
    assert (left / "untracked.md").read_bytes() == b"keep\n"
    assert check(right) == before


@asynccontextmanager
async def api(db, pid):
    from app.gateway.routers import projects
    from sqlalchemy.ext.asyncio import async_sessionmaker
    async def new_session():
        async with async_sessionmaker(db.bind, expire_on_commit=False)() as s:
            yield s
    app = FastAPI()
    app.include_router(projects.router, prefix="/api")
    app.dependency_overrides[projects.get_db] = new_session
    base = f"http://test/api/projects/worktrees/{pid}/merge/"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=base,
                                 trust_env=False) as client:
        yield client


async def preview(client, **kwargs):
    result = await client.post("preview", json=dict(for_apply=True, **kwargs))
    assert result.status_code == 200, result.text
    p = result.json()
    assert p.get("preview_id"), p
    return p["preview_id"]


async def test_http_contract_and_exactly_one_accept(trees, db):
    left, right, pid = trees
    before = check(left), check(right)
    async with api(db, pid) as client:
        assert "preview_id" not in (await client.post("preview", json={})).raise_for_status().json()
        assert (await client.post("apply", json={"files": changes()})).status_code == 409
        receipt = await preview(client)
        payload = {"files": changes(), "preview_id": receipt}
        assert (await client.post("apply", json=dict(payload, direction="from_main"))).status_code == 409
        assert (check(left), check(right)) == before
        results = await asyncio.gather(*(client.post("apply", json=payload) for _ in range(3)))
        assert sorted(r.status_code for r in results) == [200, 409, 409], [r.text for r in results]
        ok = next(r.json() for r in results if r.status_code == 200)
        assert ok == {"ok": True, "written": ["app.txt", "z.txt"], "committed": True}
        assert (await client.post("apply", json=payload)).status_code == 409
    assert _git(left, "rev-parse", "HEAD^") == before[0][0]
    assert _git(left, "diff", "--cached", "--name-only").strip() == "other.md"
    assert check(right) == before[1]


async def test_stale_source_target_and_untracked_guard(trees, db):
    left, right, pid = trees
    async with api(db, pid) as client:
        for path in [right/"z.txt", left/"z.txt"]:
            token = await preview(client)
            old = path.read_bytes()
            path.write_bytes(b"x" * len(old))
            before = check(left), check(right)
            result = await client.post("apply", json={"preview_id": token, "files": changes()})
            assert result.status_code == 409 and (check(left), check(right)) == before
            if path.parent == left:
                denied = (await client.post("preview", json={"for_apply": True})).raise_for_status().json()
                assert not denied.get("preview_id")
            path.write_bytes(old)
        (right / "untracked.md").write_bytes(b"do not overwrite")
        denied = (await client.post("preview", json={"for_apply": True})).raise_for_status().json()
        assert not denied.get("preview_id") and (left / "untracked.md").read_bytes() == b"keep\n"


async def test_request_validation(trees, db):
    from app.services import merge_publish as pub, merge_receipts as mr
    left, right, pid = trees
    async with api(db, pid) as client:
        batch = mr._pool[await preview(client)]
    initial = check(left), check(right)
    async def submit(files):
        with pytest.raises(mr.Conflict):
            await asyncio.to_thread(pub.apply, batch, files, "unit", automatic_only=False)
    a, b = changes()
    for tail in [dict(b, content=None), dict(b, content=""), dict(b, content=123),
                 dict(b, content="NUL\0"), dict(b, deleted=True), dict(b, deleted="0"),
                 dict(b, content="<<<<<<<\ntext"), dict(b, path="other.md"),
                 dict(b, path="../not-a-name"), a, {"path":"z.txt"}, dict(b, allow_empty=1)]:
        await submit([a, tail])
    await submit([b])
    assert initial == (check(left), check(right))


async def test_rollback_faults(trees, db, monkeypatch):
    from app.services import merge_publish as pub, merge_receipts as mr
    left, right, pid = trees
    async with api(db, pid) as client:
        batch = mr._pool[await preview(client)]
    initial = check(left), check(right)
    index = left/".git"/"index"
    original = index.read_bytes()
    for point in ["second", "add", "commit"]:
        with monkeypatch.context() as mp:
            real_install, real_git = pub.install, pub.git
            def fail_write(root, tmp, n, edit, made):
                real_install(root, tmp, n, edit, made)
                if point == "second" and n == 1:
                    raise PermissionError("synthetic write failure")
            def fail_git(root, *args, **kwargs):
                if point in args:
                    raise PermissionError("synthetic Git failure")
                return real_git(root, *args, **kwargs)
            mp.setattr(pub, "install", fail_write)
            mp.setattr(pub, "git", fail_git)
            with pytest.raises(mr.Conflict):
                await asyncio.to_thread(pub.apply, batch, changes(), "unit", automatic_only=False)
        assert index.read_bytes() == original and initial == (check(left), check(right))
        assert not (left / ".git/index.lock").exists()
        assert not list((left/".git").glob("chatcoder-merge-*"))
    lock = left / ".git/index.lock"
    lock.write_bytes(b"foreign lock")
    with pytest.raises(mr.Conflict):
        await asyncio.to_thread(pub.apply, batch, changes(), "unit", automatic_only=False)
    assert lock.read_bytes() == b"foreign lock" and initial == (check(left), check(right))


async def test_nested_create_delete_and_confirmed_empty(trees, db):
    left, right, pid = trees
    (right / "gone.md").unlink()
    (right / "folder").mkdir()
    (right / "folder/目录 test.md").write_bytes(b"new\n")
    files = changes() + [dict(path="gone.md", deleted=True), dict(path="folder/目录 test.md", content="new\n")]
    files[0].update(content="", allow_empty=True)
    before = check(right)
    async with api(db, pid) as client:
        r = await client.post("apply", json=dict(files=files, preview_id=await preview(client)))
        assert r.status_code == 200 and r.json()["committed"], r.text
    assert not (left / "gone.md").exists() and (left / "folder/目录 test.md").read_bytes() == b"new\n"
    assert (left / "app.txt").read_bytes() == b""
    assert _git(left, "diff", "--cached", "--name-only").strip() == "other.md"
    assert check(right) == before


async def test_non_text_and_rename_are_read_only(trees, db):
    left, right, pid = trees
    (right / "binary.dat").write_bytes(b"\0\xff")
    async with api(db, pid) as client:
        p = (await client.post("preview", json={"for_apply":True})).raise_for_status().json()
        assert not p.get("preview_id") and any(f["binary"] for f in p["files"])
        (right / "binary.dat").unlink()
        (right / "gone.md").rename(right / "copy.md")
        p = (await client.post("preview", json={"for_apply":True})).raise_for_status().json()
        assert not p.get("preview_id") and any(f["status"] == "renamed" for f in p["files"])
        assert "z.txt" in {f["path"] for f in p["files"]}
    assert (left / "gone.md").read_bytes() == b"remove\n"
