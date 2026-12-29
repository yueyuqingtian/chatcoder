"""产品摘要只读场景，工作区与旧轮次快照均临时合成。"""
import os

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.gateway.routers.turn_activity import list_session_products
from app.persistence.database import Base
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
from app.persistence.models.turn import Turn
from app.services.rollback_diff import turn_started_epoch


@pytest.fixture
async def products_db(tmp_path):
    db_file = tmp_path / "records.sqlite"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            tree = tmp_path / "tree"
            tree.mkdir()
            (tmp_path / "project-only.md").write_text("project", encoding="utf8")
            (tree / "worktree-only.md").write_text("worktree", encoding="utf8")
            db.add(Project(id=1, path=str(tmp_path), name="fixture", rules_docs=[{"body": "x" * 4096}]))
            await db.flush()
            db.add_all([
                Session(id=1, title="repo", project_id=1, fork_snapshot={"messages": ["x" * 8192]}),
                Session(id=2, title="tree", project_id=1, worktree_path=str(tree)),
                Session(id=3, title="detached"),
            ])
            await db.commit()
            queries = []
            event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: queries.append(a[2]))
            yield db, queries, tree
    finally:
        await engine.dispose()


def write(sid, tid, path, **metadata):
    return RollbackWrite(session_id=sid, turn_id=tid, path=path, tool="fs_write", **metadata)


async def test_projection_preserves_null_empty_window_and_order(products_db):
    db, sql, _ = products_db
    db.add_all([
        write(1, 30, "./docs\\name.md", op="modify"),
        write(1, 30, "old-empty", old_content=""),
        write(1, 30, "new-empty", new_content=""),
        write(1, 30, "window-empty", diff_after=""),
        write(1, 30, "window", diff_after=" "),
        write(1, 30, "bin", binary=True),
        write(1, 30, "docs//name.md", op="create"),
        write(1, 30, "temp.md", op="modify"),
        write(1, 30, "temp.md", op="delete"),
        write(1, 30, "project-only.md"),
        write(2, 40, "project-only.md"),
        write(2, 40, "worktree-only.md"),
        write(3, 50, "not-shown.md", op="create"),
    ])
    await db.commit()
    sql.clear()
    assert (await list_session_products(1, db))["files"] == [
        "docs/name.md", "new-empty", "window", "bin", "project-only.md",
    ]
    assert len(sql) == 2
    assert "old_content IS NOT NULL" in sql[1] and "new_content IS NOT NULL" in sql[1]
    assert all(key not in query for query in sql for key in ("fork_snapshot", "rules_docs", "diff_before"))
    assert (await list_session_products(2, db))["files"] == ["worktree-only.md"]
    assert await list_session_products(3, db) == await list_session_products(99, db) == {"files": []}


async def test_first_delete_uses_bounded_lookup_and_legacy_epoch(products_db):
    db, sql, tree = products_db
    marker = tree / "worktree-only.md"
    os.utime(marker, (1700000000, 1700000000))
    for i in range(258):
        tid, path = i + 1, f"item-{i}.md"
        start = {0: "2037-01-01T00:00:00+00:00", 1: "unknown", 2: ""}.get(i, "2000-01-01 00:00:00")
        if i != 3:
            db.add(Turn(id=tid, session_id=2, status="completed", started_at=start))
        if i != 4:
            db.add(TurnSnapshot(session_id=2, turn_id=tid, file_list=[{"path": path, "ckpt": str(marker)}]))
        db.add(write(2, tid, path, op="delete"))
        db.add(write(2, tid, path, op="create"))
    await db.commit()
    assert await turn_started_epoch(db, 2) is None
    assert await turn_started_epoch(db, 4) is None
    assert await turn_started_epoch(db, 6) == 946684800.0
    sql.clear()
    assert (await list_session_products(2, db))["files"] == [f"item-{i}.md" for i in range(5)]
    assert len(sql) == 4 and all(q.lstrip().upper().startswith("SELECT") for q in sql)
    assert all("turn_snapshots.new_files" not in q for q in sql)
    assert marker.read_text(encoding="utf8") == "worktree"
