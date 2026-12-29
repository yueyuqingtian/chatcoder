"""只读回滚预览和多轮变更审核。只使用临时目录与合成 SQLite。"""
from pathlib import Path

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.persistence.database import Base
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.persistence.models.review import FileReview
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
from app.services import rollback_actions, rollback_review


@pytest.fixture
async def local_db(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'preview.sqlite'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            db.add(Project(id=1, name="fixture", path=str(tmp_path / "project"), rules_docs=[{"body": "large"}]))
            await db.flush()
            db.add_all([
                Session(id=1, title="project", project_id=1),
                Session(id=2, title="worktree", project_id=1, worktree_path=str(tmp_path / "tree")),
                Session(id=3, title="detached"),
            ])
            await db.flush()
            for tid in (1, 2, 3, 4):
                db.add(TurnSnapshot(session_id=min(tid, 3), turn_id=tid, rolled_back=tid == 4,
                                    file_list=[{"path": "unused"}], new_files=["unused"]))
            await db.commit()
            db.expunge_all()
            sql = []
            event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
            yield db, sql
    finally:
        await engine.dispose()


async def test_preview_loads_only_the_required_header(local_db, monkeypatch):
    db, sql = local_db
    selected = []

    async def plan(_db, sid, tid, workspace):
        selected.append((sid, tid, Path(workspace).name))

    monkeypatch.setattr(rollback_actions, "_preview_plan_for_turn", plan)
    monkeypatch.setattr(rollback_actions, "_conflict_list", lambda _plan: [])
    monkeypatch.setattr(rollback_actions, "plan_preview_rows", lambda _plan: [])
    for tid in (1, 2, 3):
        sql.clear()
        data = await rollback_actions.build_turn_preview(db, tid)
        assert data == {"files": [], "conflicts": [], "affected": {"tasks": 0, "messages": 0}}
        assert len(sql) == 2 and all(q.startswith("SELECT") for q in sql)
        assert "file_list" not in sql[0] and "new_files" not in sql[0] and "rules_docs" not in sql[0]
    assert selected == [(1, 1, "project"), (2, 2, "tree")]
    with pytest.raises(ValueError, match="已回滚"):
        await rollback_actions.build_turn_preview(db, 4)
    with pytest.raises(LookupError, match="无快照"):
        await rollback_actions.build_turn_preview(db, 999)
    assert len(selected) == 2


async def test_review_batch_merges_aliases_and_ignores_unrelated_turns(local_db, tmp_path):
    db, sql = local_db
    db.add_all([
        RollbackWrite(session_id=1, turn_id=1, path="docs/a.py", old_content="a", new_content="b",
                      op="modify", tool="fs_write"),
        RollbackWrite(session_id=1, turn_id=2, path="docs/b.py", old_content="c", new_content="d",
                      op="modify", tool="fs_write"),
        FileReview(turn_id=1, path="docs/a.py", reviewed=False),
        FileReview(turn_id=2, path="docs\\a.py", reviewed=True),
        FileReview(turn_id=3, path="docs/a.py", reviewed=False),
        FileReview(turn_id=4, path="docs/b.py", reviewed=True),
    ])
    await db.commit()
    db.expunge_all()
    sql.clear()
    rows = await rollback_review.list_turn_changes(
        db, session_id=1, turn_id=1, extra_turn_ids=[3, 2, 1, 2], workspace=str(tmp_path),
    )
    assert [(r["path"], r["reviewed"]) for r in rows] == [("docs/a.py", True), ("docs/b.py", False)]
    assert len(sql) == 2 and all(q.startswith("SELECT") for q in sql)
    assert "file_reviews.path" in sql[1] and "file_reviews.updated_at" not in sql[1]
    assert not (tmp_path / "docs").exists()


async def test_workspace_missing_snapshot_reads_only_path(local_db, tmp_path):
    from app.services.rollback_view_target import resolve_review_workspace
    db, sql = local_db
    db.add(RollbackWrite(session_id=2, turn_id=999, tool="fs_write", path="a.py",
                         op="modify", old_content="x" * 65536, new_content="y" * 65536))
    await db.commit()
    db.expunge_all()
    sql.clear()
    assert await resolve_review_workspace(db, 999) == (2, str(tmp_path / "tree"))
    assert len(sql) == 2 and all(q.startswith("SELECT") for q in sql)
    assert all("old_content" not in q and "new_content" not in q for q in sql)
    assert await resolve_review_workspace(db, 888) == (None, "")
    assert await resolve_review_workspace(db, 3) == (3, "")
    assert await resolve_review_workspace(db, 1) == (1, str(tmp_path / "project"))
