"""真实回合入口 + 完全本地的输出和工具替身，不要求模型、宿主命令或网络。"""
import asyncio
from collections import defaultdict
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.core.enums import MsgType
from app.models.schemas import ChatMessage, ChatResponse, Usage
from app.orchestration import agent_loop as loop
from app.orchestration.tools.base import ToolResult
from app.persistence.database import async_session_factory
from app.persistence.models.message import Session

TOOL = "fixture_echo"


@pytest.fixture
async def harness(monkeypatch, tmp_path):
    streams, invocations, records, notices = (defaultdict(list) for _ in range(4))
    provider = SimpleNamespace(supports_thinking=lambda: False)
    registry = SimpleNamespace(get_provider_for_agent=AsyncMock(return_value=(provider, None)))
    monkeypatch.setattr(loop, "get_model_registry", lambda: registry)
    monkeypatch.setattr(loop, "_report_credential", AsyncMock())
    monkeypatch.setattr(loop.rollback_service, "list_turn_changes", AsyncMock(return_value=[]))
    monkeypatch.setattr(loop.hook_service, "run_hooks", AsyncMock(return_value=[]))
    buffer = SimpleNamespace(enqueue=lambda item: None, flush=AsyncMock())
    monkeypatch.setattr("app.persistence.write_behind.write_behind", SimpleNamespace(get=lambda *args: buffer))
    gate = asyncio.Event()
    modes, cancellations = {}, {}

    async def emit(*args, session_id, msg_type, **kwargs):
        if msg_type == MsgType.TEXT and modes[session_id] == "cancel_dispatch":
            cancellations[session_id].set()

    monkeypatch.setattr(loop, "_emit_agent_msg", emit)

    async def stream(selected, request, *, session_id, cancel_event, **kwargs):
        assert selected is provider
        sid = session_id
        streams[sid].append(request.model_copy(deep=True))
        count = len(streams[sid])
        assert count <= 2, "意外发起了第三次调用"
        if count == 1:
            if modes[sid] == "join":
                if sum(bool(streams[k]) for k, v in modes.items() if v == "join") == 2:
                    gate.set()
                await asyncio.wait_for(gate.wait(), 5)
            if modes[sid] == "cancel_reply":
                cancel_event.set()
            return ChatResponse(
                content="收到", finish_reason="tool_calls", frames_received=3,
                tool_calls=[{"id": f"echo-{sid}", "name": TOOL, "arguments": {"value": str(sid)}}],
                usage=Usage(prompt_tokens=11, completion_tokens=3, total_tokens=14),
            )
        return ChatResponse(
            content=f"完成{sid}", frames_received=2,
            usage=Usage(prompt_tokens=15, completion_tokens=3, total_tokens=18),
        )

    async def execute(*, tool_name, args, ctx, llm_call_id, **kw):
        sid = ctx.session_id
        assert tool_name == TOOL and args == {"value": str(sid)}
        assert llm_call_id == f"echo-{sid}"
        assert ctx.workspace_root == str(tmp_path)
        invocations[sid].append((ctx.turn_id, ctx.agent_id))
        return ToolResult(ok=True, output=f"echo-{sid}-result")

    async def record(db, *, session_id, msg_type, content, **kw):
        records[session_id].append((msg_type, content))

    async def notify(session_id, envelope, *args, **kw):
        notices[session_id].append(envelope)

    monkeypatch.setattr(loop, "_stream_chat_and_broadcast", stream)
    monkeypatch.setattr(loop.tool_executor, "execute", execute)
    monkeypatch.setattr(loop.message_service, "create_message", record)
    monkeypatch.setattr(loop, "broadcast", notify)

    async with async_session_factory() as db:
        db.add_all([Session(id=sid, title=f"隔离 {sid}") for sid in (31, 32)])
        await db.commit()

    async def run(sid, mode="tool"):
        modes[sid] = mode
        event = cancellations[sid] = asyncio.Event()
        if mode == "cancel_before":
            event.set()
        async with async_session_factory() as db:
            return await loop.run_agent_loop(
                db, session_id=sid, turn_id=800 + sid, workspace=str(tmp_path),
                agent=SimpleNamespace(id=100 + sid, kind="main", name="本地替身", model_id=None),
                context_messages=[ChatMessage(role="system", content="仅限测试"),
                                  ChatMessage(role="user", content=f"请求{sid}", context_kind="current_task")],
                tool_schemas=[{"type": "function", "function": {
                    "name": TOOL, "description": "本地替身",
                    "parameters": {"type": "object", "properties": {"value": {"type": "string"}}},
                }}],
                cancel_event=event, max_steps=3, token_budget=2 if mode == "budget" else None,
            )

    return SimpleNamespace(run=run, streams=streams, invocations=invocations, records=records, notices=notices)


@pytest.mark.asyncio
async def test_two_sessions_keep_their_tool_results_context_and_usage_separate(harness):
    ids = (31, 32)
    outputs = await asyncio.gather(*(harness.run(sid, "join") for sid in ids))
    for sid, out in zip(ids, outputs):
        assert out.kind == "message", out.error
        assert out.text == f"完成{sid}"
        assert out.tokens == 32
        assert harness.invocations[sid] == [(800 + sid, 100 + sid)]
        first, second = harness.streams[sid]
        assert first.message_id == f"{sid}-{800 + sid}-1"
        assert second.message_id == f"{sid}-{800 + sid}-2"
        tools = [m for m in second.messages if m.role == "tool"]
        assert [(m.tool_call_id, m.content) for m in tools] == [(f"echo-{sid}", f"echo-{sid}-result")]
        saved = harness.records[sid]
        assert [kind for kind, _ in saved] == [MsgType.TOOL_CALL.value, MsgType.TOOL_RESULT.value]
        assert saved[0][1]["call_key"] == saved[1][1]["call_key"]
        assert saved[1][1]["ok"] is True
        assert harness.notices[sid][-1]["event"] == "agent.completed"
        assert harness.notices[sid][-1]["payload"]["summary"] == out.text


@pytest.mark.asyncio
async def test_budget_stops_at_accounting_before_dispatch(harness):
    out = await harness.run(31, "budget")
    assert out.kind == "message" and out.text == "收到" and out.tokens == 14, out.error
    assert len(harness.streams[31]) == 1
    assert not harness.invocations[31] and not harness.records[31]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["cancel_before", "cancel_reply", "cancel_dispatch"])
async def test_cancel_before_actions_never_reaches_tool_executor(harness, mode):
    out = await harness.run(31, mode)
    assert out.kind == "cancelled", out.error
    assert not harness.invocations[31]
    if mode == "cancel_before":
        assert not harness.streams[31] and not harness.records[31]
    elif mode == "cancel_reply":
        # 回复还未进入本地历史，无需补造工具消息。
        assert len(harness.streams[31]) == 1 and not harness.records[31]
    else:
        # 回复中的工具调用已记入本地历史：需要成对补落库，但不能执行。
        assert len(harness.streams[31]) == 1
        saved = harness.records[31]
        assert [kind for kind, _ in saved] == [MsgType.TOOL_CALL.value, MsgType.TOOL_RESULT.value]
        assert saved[0][1]["call_key"] == saved[1][1]["call_key"]
        assert saved[1][1]["ok"] is False
