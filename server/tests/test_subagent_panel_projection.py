"""子代理卡片窄查询：会话筛选、空卡、分叉与运行中标记。"""
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.gateway.routers.turn_history import list_session_subagents
from app.orchestration import subagent
from app.orchestration.workflow import store
from app.persistence.database import Base
from app.persistence.models.agent import Agent
from app.persistence.models.message import Message, Session
from app.persistence.models.task import Task
from app.persistence.models.turn import Turn


@pytest.fixture
async def cards_db(tmp_path, monkeypatch):
    db_file = tmp_path / "cards.sqlite"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            db.add_all([
                Session(id=1, title="empty"),
                Session(id=2, title="fork", fork_snapshot={
                    "agents": [{"turn_id": 1, "agent_id": 41}, {"turn_id": 2, "agent_id": 42}],
                    "other": ["x" * 4096],
                }),
                Session(id=3, title="local"),
            ])
            await db.flush()
            db.add(Turn(id=1, session_id=3, status="completed"))
            db.add_all([
                Agent(id=1, session_id=3, kind="main", name="main", turn_id=1),
                Agent(id=2, session_id=3, kind="sub", name="standalone", turn_id=1,
                      status="paused", checkpoint_json={"spec": {"subagent_profile_name": "draft"}}),
                Agent(id=3, session_id=3, kind="sub", name="live", turn_id=1,
                      workflow_node_id=7, status="failed", checkpoint_json={"spec": {"subagent_role": "old"}}),
                Agent(id=4, session_id=3, kind="sub", name="orphan", turn_id=333, status="done"),
            ])
            db.add(Task(agent_id=2, session_id=3, title="check", turn_id=1, status="failed", token_usage=25))
            for i in range(4):
                db.add(Message(id=5 + i, session_id=3, thread_id=2, msg_type="text", sender_type="agent",
                               content={"text": "x"}, deleted=i % 2 == 1))
            await db.commit()
            db.expunge_all()
            sql = []
            event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
            active = SimpleNamespace(status="running", files_touched=["a"], run_spec={"subagent_role": "new"})
            monkeypatch.setattr(subagent, "peek_subagent_manager", lambda _sid: {3: active})

            async def briefs(node_ids, *, session):
                assert session is db
                assert node_ids == [7]
                return {7: {"kind": "review"}}

            monkeypatch.setattr(store, "node_briefs", briefs)
            yield db, sql
    finally:
        await engine.dispose()


async def test_empty_and_fork_projection(cards_db):
    db, sql = cards_db
    for sid, tid, expected in [(1, None, []), (2, None, [41, 42]), (2, 2, [42]), (3, 7, []), (99, None, [])]:
        sql.clear()
        got = await list_session_subagents(sid, turn_id=tid, db=db)
        assert [v["agent_id"] for v in got] == expected
        assert len(sql) == 1 and "json_extract" in sql[0].lower()


async def test_task_status_anchor_and_active_metadata(cards_db):
    db, sql = cards_db
    got = await list_session_subagents(3, db=db)
    assert [r["agent_id"] for r in got] == [2, 3, 4]
    assert got[0]["status"] == "paused" and got[0]["subagent_profile_name"] == "draft"
    assert got[0]["message_count"] == 4 and got[0]["spawn_message_id"] == 5
    assert got[0]["turn_status"] == "completed" and got[0]["token_usage"] == 25
    assert got[1]["status"] == "running" and got[1]["subagent_role"] == "new"
    assert got[1]["files_count"] == 1 and got[1]["subagent_mode"] == "readonly"
    assert got[2]["turn_status"] is None and got[2]["spawn_message_id"] is None
    assert len(sql) == 2 and all(q.lstrip().startswith("SELECT") for q in sql)
    assert all(field not in sql[1] for field in ("messages.content", "tasks.description", "agents.learned_facts"))

async def test_borrowed_session_remains_with_request(cards_db, monkeypatch):
    from app.orchestration.workflow import store_nodes

    db, sql = cards_db

    def no_new_connection():
        raise AssertionError("不能额外建立工作流连接")

    monkeypatch.setattr(store_nodes, "async_session_factory", no_new_connection)
    assert await store_nodes.node_briefs([], session=db) == {}
    assert not sql
    async with db.begin() as tx:
        assert await store_nodes.node_briefs([7, 7, 0], session=db) == {}
        assert len(sql) == 1 and "workflow_nodes" in sql[0]
        assert tx.is_active and (await db.get(Session, 3)).title == "local"
