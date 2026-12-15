"""出站脱敏标记被模型复述时，验证本地响应及文件操作（plan-20261127-1）。"""
import json

import pytest

from app.core.config import settings
from app.models.providers.tool_args import parse_tool_args
from app.models.response_text import ZERO_WIDTH_CHAR as ZW
from app.models.schemas import ChatRequest, ChatResponse
from app.orchestration import agent_loop
from app.orchestration.context_sanitizer import force_sanitize_context_text
from app.orchestration.tools.arg_normalizer import normalize_args
from app.orchestration.tools.base import ToolContext
from app.orchestration.tools.editor import EditorApplyDiffTool
from app.orchestration.tools.fs_write import FsWriteTool
from app.orchestration.tools.multi_edit import MultiFileEditTool


def test_nonstream_response_cleans_decoded_arguments_with_masking_disabled(monkeypatch):
    monkeypatch.setattr(settings, "context_sanitize_enabled", False)
    monkeypatch.setattr(settings, "context_sanitize_keywords", [])
    restored = "例子 👩\u200d💻"
    echoed = force_sanitize_context_text(restored, keywords=["例子"])
    args = parse_tool_args(json.dumps({"edits": [{"new_text": echoed}], "literal": r"\u200b"}))
    call = {"id": f"id{ZW}", "name": "multi_file_edit", "arguments": args,
            "thought_signature": f"sig{ZW}"}
    signed = {"type": "thinking", "thinking": echoed, "signature": f"sig{ZW}"}

    response = ChatResponse(content=echoed, thinking=echoed, tool_calls=[call],
                            thinking_blocks=[signed])

    assert response.content == response.thinking == restored
    assert response.tool_calls == [
        {**call, "arguments": {"edits": [{"new_text": restored}], "literal": r"\u200b"}},
    ]
    assert response.thinking_blocks == [signed]
    assert args["edits"][0]["new_text"] == echoed


@pytest.mark.parametrize("serialized_edits", [False, True])
async def test_stream_echo_writes_and_edits_clean_files(monkeypatch, tmp_path, serialized_edits):
    def mask(text: str) -> str:
        return force_sanitize_context_text(text, keywords=["例子"])

    path = "例子.txt"
    edits = [{"path": mask(path), "old_text": mask("例子更新"),
              "new_text": mask("例子完成 👩\u200d💻") + r" \u200b"}]
    calls = [
        {"id": "write", "name": "fs_write",
         "arguments": {"path": mask(path), "content": mask("例子新建")}},
        {"id": "edit", "name": "editor_apply_diff",
         "arguments": {"path": mask(path), "old_text": mask("例子新建"),
                       "new_text": mask("例子更新")}},
        {"id": "batch", "name": "multi_file_edit",
         "arguments": {"edits": json.dumps(edits) if serialized_edits else edits}},
    ]

    class Provider:
        async def stream_structured(self, request):
            yield {"type": "thinking", "delta": mask("准备写入例子")}
            yield {"type": "content", "delta": ZW}
            yield {"type": "content", "delta": f"例子{ZW}已处理"}
            yield {"type": "done", "content": ZW, "thinking": ZW,
                   "tool_calls": calls, "finish_reason": "tool_calls"}

    events = []

    async def collect(_session_id, event):
        events.append(event)

    monkeypatch.setattr(agent_loop, "broadcast", collect)
    response = await agent_loop._stream_chat_and_broadcast(
        Provider(), ChatRequest(messages=[], model="test"),
        session_id=1, turn_id=1, agent_id=1, agent_name="测试",
    )
    assert response.content == "例子已处理"
    assert response.thinking == "准备写入例子"
    assert [event["payload"]["delta"] for event in events if "delta" in event["payload"]] == [
        "准备写入例子", "例子已处理",
    ]

    ctx = ToolContext(workspace_root=str(tmp_path), session_id=1, task_id=1,
                      agent_id=1, agent_name="测试")
    tools = [FsWriteTool(), EditorApplyDiffTool(), MultiFileEditTool()]
    for tool, call in zip(tools, response.tool_calls, strict=True):
        args = normalize_args(tool, call["arguments"]).args
        result = await tool.run(args, ctx)
        assert result.ok, result.error

    assert list(tmp_path.iterdir()) == [tmp_path / path]
    assert (tmp_path / path).read_text(encoding="utf-8") == r"例子完成 👩‍💻 \u200b"
