"""子代理面板的工作流节点头（设计 §7.6）：节点、子工作流与程序、尝试模式、评估结论与产出摘要。"""

from app.orchestration.workflow import store
from app.orchestration.workflow.executor import NodeResult
from tests.test_workflow_runtime import (
    ScriptedExecutor,
    _backend_plan,
    _runtime,
    _session,
)


async def test_node_briefs_describe_the_latest_attempt_verdict_and_output(tmp_path):
    executor = ScriptedExecutor(
        {"impl": [NodeResult(status="done", output={"summary": "实现完成"})]}
    )
    rt = _runtime(executor)
    pid = await rt.create_program(
        session_id=await _session(), plan=_backend_plan(), workspace=str(tmp_path)
    )
    await rt.start(pid)
    await rt.run_until_idle(timeout=20)

    snap = await store.load_program(pid)
    nodes = {n["key"]: n for f in snap["flows"] for n in f["nodes"]}
    briefs = await store.node_briefs([nodes["impl"]["id"], nodes["review"]["id"]])

    impl = briefs[nodes["impl"]["id"]]
    assert impl["mode"] == "新建"
    assert impl["summary"] == "实现完成"
    assert impl["flow_title"] == "后端"
    assert impl["program_id"] == pid and impl["program_title"] == "积分兑换"

    review = briefs[nodes["review"]["id"]]
    assert review["verdict"] == "pass"
    assert review["kind"] == "review"


async def test_node_briefs_ignore_unknown_ids():
    assert await store.node_briefs([]) == {}
    assert await store.node_briefs([987654]) == {}


async def test_session_state_shows_the_most_urgent_workflow(tmp_path):
    sid = await _session()
    rt = _runtime(ScriptedExecutor())
    draft = await rt.create_program(session_id=sid, plan=_backend_plan(), workspace=str(tmp_path))
    assert (await store.session_workflow_states([sid]))[sid] == "draft"

    paused = await rt.create_program(session_id=sid, plan=_backend_plan(), workspace=str(tmp_path))
    await store.update_run(paused, status="paused")
    assert (await store.session_workflow_states([sid]))[sid] == "paused"

    waiting = await rt.create_program(session_id=sid, plan=_backend_plan(), workspace=str(tmp_path))
    await store.update_run(waiting, status="waiting_human")
    assert (await store.session_workflow_states([sid]))[sid] == "attention"

    await store.update_run(waiting, status="succeeded")
    await store.update_run(paused, status="cancelled")
    assert (await store.session_workflow_states([sid]))[sid] == "draft"
    assert draft is not None
    assert await store.session_workflow_states([]) == {}


async def test_the_session_list_carries_the_workflow_state_for_the_sidebar(tmp_path):
    from app.gateway.routers.sessions import list_sessions
    from app.persistence.database import async_session_factory

    sid = await _session()
    plain = await _session()
    rt = _runtime(ScriptedExecutor())
    pid = await rt.create_program(session_id=sid, plan=_backend_plan(), workspace=str(tmp_path))

    async with async_session_factory() as db:
        rows = await list_sessions(db=db)
    states = {row.id: row.workflow_state for row in rows}

    assert states[sid] == "draft", "有待确认的工作流的会话带上侧栏标记"
    assert states[plain] is None, "没有工作流的会话不带标记"

    await store.update_run(pid, status="running")
    async with async_session_factory() as db:
        rows = await list_sessions(db=db)
    assert {row.id: row.workflow_state for row in rows}[sid] == "running", "进行中的工作流"


async def test_briefs_one_projection_latest_row_and_orphan_fallback(tmp_path, monkeypatch):
    from sqlalchemy import event
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.orchestration.workflow import store_nodes
    from app.persistence.database import Base
    from app.persistence.models.message import Session
    from app.persistence.models.workflow import WorkflowAttempt, WorkflowNode, WorkflowRun

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'cards.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(store_nodes, "async_session_factory", factory)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with factory() as db:
            db.add(Session(id=1, title="fixture"))
            await db.flush()
            db.add(WorkflowRun(id=1, session_id=1, title="program"))
            await db.flush()
            db.add(WorkflowRun(id=2, session_id=1, kind="flow", parent_run_id=1,
                               title="", package_key="backend", graph_json={"unused": "x" * 1024}))
            await db.flush()
            db.add_all([
                WorkflowNode(id=17, run_id=2, node_key="check", kind="review", status="done",
                             verdict_json={"issues": [None, *({"line": i} for i in range(50))]},
                             output_json={"text": "summary" * 100}),
                # 容忍旧库中节点直接挂到顶层程序、父链不存在的情况。
                WorkflowNode(id=18, run_id=1, node_key="code", kind="execute",
                             output_json={"verification": ["t" * 202] * 42}),
            ])
            await db.flush()
            db.add_all([
                WorkflowAttempt(id=1, node_id=17, attempt_no=8, mode="manual"),
                WorkflowAttempt(id=2, node_id=17, attempt_no=1, mode="checkpoint"),
            ])
            await db.commit()
        reads = []
        event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: reads.append(a[2]))
        assert await store.node_briefs([0]) == {} and not reads
        result = await store.node_briefs([17, 18, 17, 123])
        assert len(reads) == 1 and reads[0].lstrip().upper().startswith("SELECT")
        assert all(f not in reads[0] for f in (
            "graph_json", "tool_trace_json", "pending_json", "conflict_json", "workflow_nodes.task",
        ))
        assert set(result) == {17, 18}
        review = result[17]
        assert review["mode"] == "续跑"
        assert review["flow_title"] == "backend" and review["program_id"] == 1
        assert len(review["summary"]) == 400
        assert [item["line"] for item in review["detail"]["issues"]] == list(range(20))
        assert result[18]["program_id"] is None and result[18]["mode"] == ""
        assert result[18]["detail"]["verification"] == ["t" * 200] * 20
    finally:
        await engine.dispose()
