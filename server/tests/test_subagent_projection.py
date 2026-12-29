"""中断恢复列表只加载标题与检查点字段；不访问任何外部工具。"""
import pytest
from sqlalchemy import event

from app.orchestration import subagent
from app.persistence.database import async_session_factory, engine
from app.persistence.models.agent import Agent
from app.persistence.models.message import Session


@pytest.mark.asyncio
async def test_continuation_projection_keeps_order_title_steps_and_session_boundaries():
    async with async_session_factory() as db:
        owner = Session(title="当前")
        other = Session(title="其他")
        db.add_all([owner,other])
        await db.flush()
        payload = {
            "messages": [
                {"role": "user", "content": "hello"},
                {"role": "assistant", "tool_calls": [{"id": "a"}, {"id": "b"}]},
                {"role": "assistant", "tool_calls": []},
                {"role": "assistant", "tool_calls": [{"id": "c"}]},
            ],
            "spec": {"task_title": "原任务"},
            "reason": "等待", "saved_at": "2026-12-16",
        }
        rows = []
        for sid, status, node, ck in (
            (owner.id,"paused",None,payload), (owner.id,"paused",None,{"messages":[{"role":"user"}]}),
            (owner.id,"paused",None,None), (other.id,"paused",None,payload),
            (owner.id,"running",None,payload), (owner.id,"paused",1,payload),
        ):
            rows.append(Agent(session_id=sid, name="子任务", kind="sub", workflow_node_id=node,
                              status=status, checkpoint_json=ck, learned_facts=["x" * 65536]))
        db.add_all(rows)
        await db.flush()
        sid, first, second = owner.id, rows[0].id, rows[1].id
        await db.commit()

    traces = []
    def capture(_conn, _cursor, sql, _params, _context, _many):
        if "FROM agents" in sql:
            traces.append(sql)

    event.listen(engine.sync_engine, "before_cursor_execute", capture)
    try:
        result = await subagent.list_resumable_subagents(sid)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", capture)
    assert len(traces) == 1
    assert all(key not in traces[0] for key in ("learned_facts", "skill_ids", "mcp_server_ids"))
    assert result == [
        {"agent_id":second, "title":"子任务", "steps":0, "reason":"", "saved_at":""},
        {"agent_id":first, "title":"原任务", "steps":2, "reason":"等待", "saved_at":"2026-12-16"},
    ]
    # 保留既有语义：SQL 先取最新 N 条，再跳过空检查点，不用更早的记录补齐。
    assert await subagent.list_resumable_subagents(sid, limit=1) == []
