"""工作流暂停上下文及会话卡片只需程序级投影，节点总数由 SQL 分组求值。"""

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.orchestration.workflow import store, store_view
from app.persistence.database import Base
from app.persistence.models.message import Session
from app.persistence.models.workflow import WorkflowNode, WorkflowRun


@pytest.fixture
async def progress_db(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'workflow.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(store_view, "async_session_factory", factory)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with factory() as db:
            db.add_all([Session(id=1, title="mine"), Session(id=2, title="other")])
            await db.flush()
            db.add_all([
                WorkflowRun(id=1, session_id=1, title="empty", status="paused"),
                WorkflowRun(id=2, session_id=1, title="multi", status="paused",
                            graph_json={"flows": []}, fingerprint_json={"old": "x" * 2048},
                            pause_kind="budget", pause_reason="fixture"),
                WorkflowRun(id=3, session_id=1, title="live", status="running"),
                WorkflowRun(id=4, session_id=2, title="foreign", status="paused"),
            ])
            await db.flush()
            db.add_all([
                WorkflowRun(id=10, session_id=1, parent_run_id=2, kind="flow", status="paused"),
                WorkflowRun(id=11, session_id=1, parent_run_id=2, kind="flow", status="running"),
                WorkflowRun(id=12, session_id=2, parent_run_id=4, kind="flow", status="paused"),
            ])
            await db.flush()
            db.add_all([
                WorkflowNode(run_id=10, node_key="a", kind="check", status="done"),
                WorkflowNode(run_id=10, node_key="b", kind="review", status="failed"),
                WorkflowNode(run_id=11, node_key="c", kind="execute", status="skipped"),
                WorkflowNode(run_id=11, node_key="d", kind="check", status="waiting_human"),
                WorkflowNode(run_id=12, node_key="e", kind="review", status="done"),
            ])
            await db.commit()
        reads = []
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: reads.append(a[2]))
        yield reads
    finally:
        await engine.dispose()


async def test_pause_progress_is_bounded_by_two_statements(progress_db):
    rows = await store.list_paused_workflows(1)
    assert rows == [
        {"program_id": 2, "title": "multi", "pause_kind": "budget", "pause_reason": "fixture",
         "paused_at": "", "progress": {"done": 2, "total": 4}},
        {"program_id": 1, "title": "empty", "pause_kind": "", "pause_reason": "",
         "paused_at": "", "progress": {"done": 0, "total": 0}},
    ]
    assert len(progress_db) == 2 and "GROUP BY" in progress_db[1]
    assert not any(col in q for q in progress_db for col in ("graph_json", "inputs_json", "fingerprint_json"))
    assert await store.list_paused_workflows(1, limit=1) == rows[:1]


async def test_listing_preserves_graph_but_omits_internal_data(progress_db):
    rows = await store.list_programs(1)
    assert [row["id"] for row in rows] == [3, 2, 1]
    assert rows[1]["graph"] == {"flows": []}
    assert rows[1]["progress"] == {"done": 2, "total": 4}
    assert [rows[i]["progress"] for i in (0, 2)] == [{"done": 0, "total": 0}] * 2
    assert len(progress_db) == 2 and "fingerprint_json" not in progress_db[0]


async def test_empty_and_zero_limit_do_not_read_unrelated_nodes(progress_db):
    assert await store.list_paused_workflows(1, limit=0) == []
    assert await store.list_paused_workflows(9) == []
    assert await store.list_programs(9) == []
    assert len(progress_db) == 3 and all("workflow_nodes" not in q for q in progress_db)


async def test_gate_summaries_keep_user_choices_and_planned_order(progress_db):
    from app.orchestration.workflow import report

    async with store_view.async_session_factory() as db:
        db.add(WorkflowRun(id=5, session_id=1, title="waiting", status="waiting_human",
                           graph_json={"flows": [{"key": "dev", "nodes": [
                               {"key": "second"}, {"key": "first"},
                           ]}]}))
        db.add(WorkflowRun(id=6, session_id=2, title="foreign", status="waiting_human"))
        await db.flush()
        db.add_all([
            WorkflowRun(id=20, session_id=1, parent_run_id=5, kind="flow", package_key="dev"),
            WorkflowRun(id=21, session_id=2, parent_run_id=6, kind="flow", package_key="dev"),
        ])
        await db.flush()
        db.add_all([
            WorkflowNode(id=30, run_id=20, node_key="first", kind="review", rework_to="impl",
                         status="waiting_human", verdict_json={"issues": [{"problem": "fix"}]}),
            WorkflowNode(id=31, run_id=20, node_key="second", kind="gate", title="confirm",
                         status="waiting_human", conflict_json={"kind": "gate", "stage": "entry"}),
            WorkflowNode(id=32, run_id=20, node_key="extra", kind="review",
                         status="waiting_human", conflict_json={"kind": "integration"}),
            WorkflowNode(id=33, run_id=20, node_key="finished", kind="review", status="done"),
            WorkflowNode(id=34, run_id=21, node_key="other", kind="gate", status="waiting_human"),
        ])
        await db.commit()

    expected = report.pending_gates(await store.load_program(5))
    progress_db.clear()
    actual = await store.list_pending_gates(1)
    assert expected == actual
    assert [g["node_key"] for g in actual] == ["second", "first", "extra"]
    assert [g["options"] for g in actual] == [
        ["approve", "abort"], ["approve", "rework", "abort"], ["rework", "abort"],
    ]
    assert actual[1]["issues"] == [{"problem": "fix"}] and actual[0]["stage"] == "entry"
    assert len(progress_db) == 2
    assert all(x not in q for q in progress_db for x in ("output_json", "fingerprint_json", "inputs_json"))
    assert await store.list_pending_gates(1, limit=0) == []


async def test_snapshot_keeps_public_graph_without_private_columns(progress_db, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "workflow_token_budget_per_run", 73)
    snapshot = await store.load_program(2)
    assert len(progress_db) == 3
    assert "ORDER BY" not in progress_db[2]
    for stmt in progress_db[:2]:
        assert "graph_json" in stmt
        assert not any(col in stmt for col in ("fingerprint_json", "created_at", "token_budget"))
    assert snapshot["run"]["graph"] == {"flows": []}
    assert snapshot["run"]["token_budget"] == 73
    assert [f["run"]["id"] for f in snapshot["flows"]] == [10, 11]
    assert all(f["run"]["token_budget"] == 0 for f in snapshot["flows"])
    assert [[n["key"] for n in f["nodes"]] for f in snapshot["flows"]] == [["a", "b"], ["c", "d"]]
    assert (await store.load_program(1))["flows"] == []
    assert await store.load_program(10) is None
    assert await store.load_program(999) is None


async def test_fingerprint_projection_isolated_and_reloaded(progress_db):
    first = await store_view.load_fingerprint(2)
    assert first == {"old": "x" * 2048}
    first["old"] = "changed"
    assert await store_view.load_fingerprint(2) == {"old": "x" * 2048}
    assert await store_view.load_fingerprint(1) is None
    assert await store_view.load_fingerprint(999) is None
    assert len(progress_db) == 4
    for stmt in progress_db:
        assert "fingerprint_json" in stmt and "graph_json" not in stmt and "goal" not in stmt
    async with store_view.async_session_factory() as db:
        (await db.get(WorkflowRun, 2)).fingerprint_json = {}
        (await db.get(WorkflowRun, 10)).fingerprint_json = {"child": "value"}
        await db.commit()
    assert await store_view.load_fingerprint(2) is None
    assert await store_view.load_fingerprint(10) == {"child": "value"}
