"""工作台列表的 SQL 数量、投影、长列表和兼容口径。只在 pytest 临时库的未提交事务内运行。"""
from contextlib import asynccontextmanager

import pytest
from sqlalchemy import event, insert, select

from app.persistence.database import async_session_factory
from app.persistence.models.message import Session, Message
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.services import session_service, worktree_service


@asynccontextmanager
async def queries(db):
    statements = []
    conn = (await db.connection()).sync_connection

    def trace(_connection, _cursor, sql, _params, _context, _many):
        statements.append(sql)

    event.listen(conn, "before_cursor_execute", trace)
    try:
        yield statements
    finally:
        event.remove(conn, "before_cursor_execute", trace)


@pytest.mark.asyncio
async def test_flags_use_one_projection_per_batch_and_empty_pages_do_nothing():
    async with async_session_factory() as db:
        # 批量插入，避免测试自己逐条提交。
        await db.execute(insert(Session), [{"title": f"批次-{i}"} for i in range(501)])
        rows = (await db.scalars(select(Session).order_by(Session.id.desc()).limit(501))).all()
        assert len(rows) == 501
        async with queries(db) as statements:
            assert await session_service.session_flags_batch(db, []) == {}
            assert not statements
            batch = await session_service.session_flags_batch(db, [*rows, rows[0]])
        assert len(statements) == 2
        assert len(batch) == 501
        assert batch[rows[0].id].last_activity_at == rows[0].created_at
        assert not batch[rows[0].id].has_running


@pytest.mark.asyncio
async def test_flags_choose_latest_active_earliest_pending_and_skip_deleted():
    async with async_session_factory() as db:
        row = Session(title="状态")
        db.add(row)
        await db.flush()
        statuses = ("running", "awaiting_confirmation", "running", "interrupted", "awaiting_confirmation")
        turns = [Turn(session_id=row.id, status=s, started_at=f"2026-03-0{i+1}") for i, s in enumerate(statuses)]
        db.add_all(turns)
        await db.flush()
        for date, deleted in (("2026-05-05", False), ("2026-05-03", False), ("2026-05-07", True)):
            db.add(Message(session_id=row.id, turn_id=turns[0].id, sender_type="user", msg_type="text",
                           content={}, created_at=date, deleted=deleted))
        await db.flush()
        async with queries(db) as statements:
            flags = await session_service.session_flags(db, row)
        assert len(statements) == 1
        assert flags == (await session_service.session_flags_batch(db, [row]))[row.id]
        assert flags.running_started_at == "2026-03-03" and flags.has_running
        assert flags.has_interrupted_turn and flags.plan_awaiting
        assert flags.plan_awaiting_turn_id == turns[1].id
        assert flags.last_activity_at == "2026-05-05" and not flags.workflow_running
        for turn in turns:
            turn.status = "done"
        await db.flush()
        fresh = await session_service.session_flags(db, row)
        assert not (fresh.plan_awaiting or fresh.has_running or fresh.has_interrupted_turn)


@pytest.mark.asyncio
async def test_worktree_parents_on_one_query_even_with_missing_directories(tmp_path):
    async with async_session_factory() as db:
        parents = [Project(name="主", path=str(tmp_path/f"p-{n}"), archived=n == 1) for n in range(4)]
        db.add_all(parents)
        await db.flush()
        children = [Project(name="树", path=str(tmp_path/f"w-{n}"), parent_project_id=p.id,
                            is_worktree=True) for n, p in enumerate(parents)]
        db.add_all(children)
        await db.flush()
        async with queries(db) as statements:
            result = await worktree_service.list_worktrees(db)
        assert len(statements) == 1
        assert "rules_docs" not in statements[0]
        ids = {v.id for v in children}
        current = [r for r in result if r["id"] in ids]
        assert [r["id"] for r in current] == sorted(ids)
        assert [r["parent_path"] for r in current] == [p.path for p in parents]
        assert all(r["repos"] == [] and not r["dirty"] for r in current)
