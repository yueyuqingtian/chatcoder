"""新消息关闭旧计划时只读所需字段，持久化必须先于通知。"""
from types import SimpleNamespace

import pytest
from sqlalchemy import event, select
from sqlalchemy.engine import Engine

from app.orchestration import engine
from app.persistence.database import async_session_factory
from app.persistence.models.message import Session
from app.persistence.models.task import Task
from app.persistence.models.turn import Turn


@pytest.mark.asyncio
async def test_expire_old_proposals_projects_only_needed_columns_and_notifies_after_commit(workspace, monkeypatch):
    (workspace / "ai").mkdir()
    path = "ai/chatcoder-plan-1-11.md"
    (workspace / path).write_text("# 早期方案", encoding="utf-8")
    large = "只在详情中读取" * 16000
    async with async_session_factory() as db:
        db.add_all([Session(id=1, title="当前"), Session(id=2, title="其他")])
        await db.flush()
        for tid, sid, status, plan in (
            (11, 1, "awaiting_confirmation", "proposed"),
            (12, 1, "completed", "proposed"),
            (13, 2, "awaiting_confirmation", "proposed"),
            (14, 1, "completed", "done"),
            (15, 1, "awaiting_confirmation", "proposed"),
        ):
            db.add(Turn(
                id=tid, session_id=sid, status=status, summary=large, plan_status=plan,
                plan_doc_path=path if tid == 11 else None,
            ))
        await db.flush()
        for task_id, sid, tid, parent, status in (
            (21, 1, 11, None, "proposed"),
            (22, 1, 11, 21, "proposed"),
            (23, 1, 11, 21, "done"),
            (24, 2, 13, None, "proposed"),
            (25, 1, 15, None, "proposed"),
        ):
            db.add(Task(
                id=task_id, session_id=sid, turn_id=tid, parent_task_id=parent, title="步骤",
                kind="group" if parent is None else "step", status=status, description=large,
            ))
        await db.commit()

    notices = []
    selects = []

    async def published(session_id, turn_id, state):
        async with async_session_factory() as observer:
            snapshot = await observer.execute(
                select(Turn.id, Turn.status, Turn.plan_status).where(Turn.id == turn_id)
            )
            notices.append((session_id, turn_id, state, tuple(snapshot.one())))
        if turn_id == 11:
            raise RuntimeError("第一条合成通知故意失败")

    def inspect_query(conn, cursor, sql, params, context, many):
        if sql.startswith("SELECT ") and ("FROM turns" in sql or "FROM tasks" in sql):
            selects.append(sql.split("FROM ", 1)[0])

    monkeypatch.setattr(engine, "broadcast_turn_updated", published)
    session = SimpleNamespace(worktree_path=str(workspace))
    event.listen(Engine, "before_cursor_execute", inspect_query)
    try:
        async with async_session_factory() as db:
            await engine._expire_prior_proposals(db, 1, 15, session, None)
    finally:
        event.remove(Engine, "before_cursor_execute", inspect_query)

    assert notices == [
        (1, 11, "cancelled", (11, "cancelled", "superseded")),
        (1, 12, "cancelled", (12, "completed", "superseded")),
    ]
    assert len(selects) >= 6
    assert all("tasks.description" not in sql and "turns.summary" not in sql for sql in selects)
    assert "superseded" in (workspace / path).read_text(encoding="utf-8")

    async with async_session_factory() as db:
        tasks = (await db.execute(select(Task).order_by(Task.id))).scalars().all()
        turns = (await db.execute(select(Turn).order_by(Turn.id))).scalars().all()
    assert [(t.status, t.is_hidden) for t in tasks] == [
        ("cancelled", True), ("cancelled", True), ("done", False), ("proposed", False), ("proposed", False),
    ]
    assert turns[0].completed_at
    assert [(t.status, t.plan_status) for t in turns[2:]] == [
        ("awaiting_confirmation", "proposed"), ("completed", "done"), ("awaiting_confirmation", "proposed"),
    ]
    assert all(t.description == large for t in tasks)
    assert all(t.summary == large for t in turns)
    async with async_session_factory() as db:
        await engine._expire_prior_proposals(db, 1, 15, session, None)
    assert len(notices) == 2
