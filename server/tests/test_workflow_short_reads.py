"""短读连接按请求归还；保留历史工作流程序、节点和尝试读取契约。"""

import pytest
from fastapi import HTTPException
from sqlalchemy import event
from sqlalchemy.exc import MultipleResultsFound
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.gateway.routers import workflows
from app.orchestration.workflow import store, store_view
from app.persistence.database import Base
from app.persistence.models.message import Session
from app.persistence.models.workflow import WorkflowAttempt, WorkflowNode, WorkflowRun


@pytest.fixture
async def brief_history(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'history.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(store_view, "engine", engine)
    monkeypatch.setattr(store_view, "async_session_factory", factory)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with factory() as db:
            db.add(Session(id=1, title="fixture"))
            await db.flush()
            db.add(WorkflowRun(id=1, session_id=1, status="waiting_human"))
            await db.flush()
            db.add(WorkflowRun(id=2, session_id=1, parent_run_id=1, kind="flow",
                               package_key="dev", status="paused"))
            await db.flush()
            db.add_all([
                WorkflowNode(id=3, run_id=2, node_key="ready", kind="check"),
                WorkflowNode(id=4, run_id=2, node_key="waiting", kind="execute"),
            ])
            await db.flush()
            db.add_all([
                WorkflowAttempt(id=5, node_id=3, attempt_no=4, mode="manual", status="failed",
                                reason="synthetic", tool_trace_json=[{"unused": "v" * 4096}]),
                WorkflowAttempt(id=6, node_id=3, attempt_no=1, mode="fresh", status="done"),
            ])
            await db.commit()
        sql, leases = [], []
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
        event.listen(engine.sync_engine, "checkout", lambda *_: leases.append(1))
        event.listen(engine.sync_engine, "checkin", lambda *_: leases.append(-1))
        yield sql, leases, factory
    finally:
        await engine.dispose()


async def test_projection_order_and_session_return(brief_history):
    sql, leases, _ = brief_history
    expected = await store.list_node_attempts(1, "dev", "ready")
    sql.clear()
    leases.clear()
    result = await workflows.list_node_attempts(1, "dev", "ready")
    assert result == expected and [a["attempt_no"] for a in result] == [4, 1]
    assert len(sql) == 2 and leases == [1, -1]
    assert all(line.lstrip().upper().startswith("SELECT") for line in sql)
    assert all(x not in q for q in sql for x in ("tool_trace_json", "graph_json", "inputs_json"))
    assert await workflows.list_node_attempts(1, "dev", "waiting") == []
    assert await store.program_counts() == {"running": 1, "paused": 0}
    assert sum(leases) == 0


@pytest.mark.parametrize("pid, flow, message", [
    (1, "dev", "节点不存在"), (1, "gone", "节点不存在"),
    (2, "dev", "工作流不存在"), (99, "dev", "工作流不存在"),
])
async def test_lookup_errors_keep_404_scope(brief_history, pid, flow, message):
    sql, leases, _ = brief_history
    with pytest.raises(HTTPException) as caught:
        await workflows.list_node_attempts(pid, flow, "unknown")
    assert caught.value.status_code == 404 and caught.value.detail == message
    assert len(sql) == 1 and leases == [1, -1]


async def test_duplicate_flow_is_not_arbitrarily_selected(brief_history):
    sql, leases, factory = brief_history
    async with factory() as db:
        db.add(WorkflowRun(id=7, session_id=1, parent_run_id=1, kind="flow", package_key="dev"))
        await db.commit()
    with pytest.raises(MultipleResultsFound):
        await workflows.list_node_attempts(1, "dev", "ready")
    assert sum(leases) == 0


async def test_workflow_panel_keeps_existing_transaction_and_direct_calls(brief_history):
    from app.orchestration.workflow import drift_read

    _, leases, factory = brief_history
    card = await workflows.get_program(1)
    programs = await workflows.list_session_workflows(1)
    async with factory() as db:
        async with db.begin():
            root = await db.get(WorkflowRun, 1)
            root.title = "uncommitted"
            await db.flush()
            assert (await store.load_program(1, session=db))["run"]["title"] == "uncommitted"
            assert (await store.list_programs(1, session=db))[0]["title"] == "uncommitted"
            assert await store.program_events(1, session=db) == []
            assert (await drift_read.load_scope(1, session=db)).record == {}
            assert db.in_transaction() and sum(leases) == 1
            await db.rollback()
    assert await workflows.get_program(1) == card
    assert await workflows.list_session_workflows(1) == programs
    assert await workflows.get_events(1) == []
    assert sum(leases) == 0


async def test_workflow_panel_only_uses_a_single_slot_for_actual_get():
    from starlette.requests import Request
    from app.persistence import database as db

    for endpoint in (workflows.get_program, workflows.get_events, workflows.list_session_workflows,
                     workflows.get_drift, workflows.get_drift_diff):
        scope = {"type": "http", "method": "GET", "endpoint": endpoint}
        assert not db._borrow_panel_slot({**scope, "method": "POST"})
        assert not db._borrow_panel_slot({**scope, "type": "websocket"})
        assert not db._borrow_panel_slot({**scope, "endpoint": workflows.start_program})
        if db.engine is db.io_engine:
            assert not db._borrow_panel_slot(scope)
            continue
        async def fail(*, session):
            assert session.bind is db.engine
            assert not db._borrow_panel_slot(scope)
            raise ValueError("synthetic")

        with pytest.raises(ValueError, match="synthetic"):
            await workflows._panel_read(Request(scope), fail)
        assert db._borrow_panel_slot(scope)
        db._PANEL_SLOT.release()
