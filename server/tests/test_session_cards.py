"""合成空库的会话列表：不需第二条连接，不投影大快照，保留所有侧栏状态。"""

import pytest
from sqlalchemy import event, insert, text

from app.gateway.routers.sessions import list_sessions
from app.persistence.database import async_session_factory
from app.persistence.models.message import Message, Session
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.persistence.models.workflow import WorkflowRun


@pytest.mark.asyncio
async def test_long_list_uses_one_query_excluding_large_fields_and_one_shared_snapshot(tmp_path):
    async with async_session_factory() as db:
        p = Project(name="source", path=str(tmp_path / "project"))
        db.add(p)
        await db.flush()
        await db.execute(
            insert(Session),
            [{"title": f"card-{i}", "project_id": p.id} for i in range(510)],
        )
        target = Session(
            project_id=p.id,
            title="目标",
            pinned=True,
            pinned_at="2026-03-01",
            fork_info={"unchanged": True},
            shared_context={"large": "x" * 100_000},
            fork_snapshot={"large": "y" * 100_000},
            permission_mode="default",
        )
        db.add(target)
        await db.flush()
        active = Turn(session_id=target.id, status="running", started_at="2026-03-01")
        pending = Turn(session_id=target.id, status="awaiting_confirmation")
        root = WorkflowRun(session_id=target.id, status="draft")
        db.add_all([active, pending, root])
        await db.flush()
        db.add_all(
            [
                Turn(session_id=target.id, status="awaiting_confirmation"),
                Turn(session_id=target.id, status="interrupted"),
                WorkflowRun(session_id=target.id, status="paused"),
                WorkflowRun(session_id=target.id, status="waiting_human"),
                WorkflowRun(session_id=target.id, status="running", parent_run_id=root.id),
                Message(
                    session_id=target.id,
                    sender_type="user",
                    msg_type="text",
                    content={},
                    created_at="2026-03-03",
                ),
                Message(
                    session_id=target.id,
                    sender_type="user",
                    msg_type="text",
                    content={},
                    created_at="2026-03-06",
                    deleted=True,
                ),
            ]
        )
        await db.flush()
        if db.get_bind().dialect.name == "sqlite":
            # A JSON load of these two unused fields would break the read.
            await db.execute(
                text(
                    "UPDATE sessions SET shared_context='not-json', "
                    "fork_snapshot='not-json' WHERE id=:i"
                ),
                {"i": target.id},
            )
        connection = (await db.connection()).sync_connection
        statements = []

        def trace(_conn, _cur, sql, _params, *_):
            statements.append(sql)

        event.listen(connection, "before_cursor_execute", trace)
        try:
            items = await list_sessions(db=db, project_id=p.id)
        finally:
            event.remove(connection, "before_cursor_execute", trace)
        assert len(items) == 511 and len(statements) == 1
        sql = statements[0].lower()
        assert not any(x in sql for x in ("shared_context", "fork_snapshot", "messages.content"))
        first = items[0]
        assert first.id == target.id and first.fork_info == {"unchanged": True}
        assert first.workflow_state == "attention" and first.workflow_running
        assert first.plan_awaiting and first.plan_awaiting_turn_id == pending.id
        assert first.running_started_at == "2026-03-01" and first.has_running
        assert first.has_interrupted_turn and first.last_activity_at == "2026-03-03"
        assert all(row.workflow_state is None for row in items[1:])


@pytest.mark.asyncio
async def test_archive_side_and_parent_workflow_filters(tmp_path):
    async with async_session_factory() as db:
        p = Project(name="workspace", path=str(tmp_path / "workspace"))
        db.add(p)
        await db.flush()
        active = Session(project_id=p.id, title="active", created_at="fallback")
        archive = Session(project_id=p.id, title="archived", status="archived")
        db.add_all([active, archive])
        await db.flush()
        root = WorkflowRun(session_id=active.id, status="succeeded")
        db.add_all(
            [
                root,
                Session(project_id=p.id, title="side", side_parent_id=active.id),
                Message(
                    session_id=active.id,
                    sender_type="user",
                    msg_type="text",
                    content={},
                    created_at="",
                ),
            ]
        )
        await db.flush()
        db.add(WorkflowRun(session_id=active.id, parent_run_id=root.id, status="running"))
        await db.flush()
        rows = await list_sessions(db=db, project_id=p.id)
        assert [r.id for r in rows] == [active.id]
        assert rows[0].workflow_running and rows[0].workflow_state is None
        assert rows[0].last_activity_at == "fallback"
        rows = await list_sessions(
            db=db, project_id=p.id, include_archived=True, archived_only=True
        )
        assert [r.id for r in rows] == [archive.id]
        rows = await list_sessions(db=db, project_id=p.id, include_archived=True)
        assert {r.id for r in rows} == {active.id, archive.id}
        assert not await list_sessions(db=db, project_id=-1)
