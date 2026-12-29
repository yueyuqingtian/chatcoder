"""工作树路径投影、授权条件、连接释放和扫描边界。"""
import pytest
from fastapi import HTTPException
from sqlalchemy import event

from app.gateway.routers import git
from app.persistence import database as db
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.services.git_repository import find_nested_repos


@pytest.mark.asyncio
async def test_authorization_and_projection_do_not_load_large_columns(tmp_path):
    project, tree, other = (tmp_path / name for name in ("甲", "工作树", "乙"))
    for path in (project, tree, other):
        path.mkdir()

    def seed(conn):
        home = Project(name="甲", path=str(project), rules_docs=["long" * 2000])
        foreign = Project(name="乙", path=str(other))
        conn.add_all([home, foreign])
        conn.flush()
        ids = [home.id]
        for pid, path in ((home.id, tree), (foreign.id, other), (home.id, tmp_path / "missing")):
            row = Session(project_id=pid, worktree_path=str(path), fork_info={"x": "long" * 2000})
            conn.add(row)
            conn.flush()
            ids.append(row.id)
        conn.commit()
        return ids

    pid, own, wrong, missing = await db.run_write_locked(seed)
    statements = []

    def observe(_, __, statement, *args):
        statements.append(statement)

    event.listen(db.engine.sync_engine, "before_cursor_execute", observe)
    try:
        async with db.async_session_factory() as session:
            for sid, target in ((None, project), (0, project), (-1, project), (own, tree),
                                (wrong, project), (missing, project)):
                statements.clear()
                assert await git._workspace(session, pid, sid) == str(target)
                assert not session.in_transaction()
                assert len(statements) == 1
                assert "fork_info" not in statements[0] and "rules_docs" not in statements[0]
            with pytest.raises(HTTPException) as err:
                await git._workspace(session, -1, own)
            assert err.value.status_code == 404 and not session.in_transaction()
            async with session.begin():
                assert await git._workspace(session, pid, own) == str(tree)
                assert session.in_transaction()
    finally:
        event.remove(db.engine.sync_engine, "before_cursor_execute", observe)


def test_nested_layout_handles_git_files_and_depth(tmp_path):
    def add(folder: str, gitfile=False):
        path = tmp_path / folder / ".git"
        path.parent.mkdir(parents=True, exist_ok=True)
        if gitfile:
            path.write_bytes(b"gitdir: placeholder")
        else:
            path.mkdir()

    add("apps/Web", gitfile=True)
    for name in ("backend", "backend/ignored", ".hidden", "node_modules/a", "dist/build",
                 "store/A", "store/b", "too/deep/repo"):
        add(name)
    for index in range(20):
        (tmp_path / f"file{index}").touch()
    assert find_nested_repos(tmp_path, 0) == []
    assert find_nested_repos(tmp_path, 1) == [tmp_path / "backend"]
    assert [p.relative_to(tmp_path).as_posix() for p in find_nested_repos(tmp_path)] == [
        "apps/Web", "backend", "store/A", "store/b",
    ]



def test_unavailable_entry_does_not_hide_other_repositories(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from types import SimpleNamespace
    from app.services import git_repository

    valid = tmp_path / "ok"
    (valid / ".git").mkdir(parents=True)

    def fail():
        raise PermissionError("fixture")

    @contextmanager
    def scan(path):
        assert path == tmp_path
        yield [SimpleNamespace(name="bad", is_dir=fail),
               SimpleNamespace(name="ok", path=str(valid), is_dir=lambda: True)]

    monkeypatch.setattr(git_repository, "os", SimpleNamespace(scandir=scan))
    assert find_nested_repos(tmp_path, 1) == [valid]
