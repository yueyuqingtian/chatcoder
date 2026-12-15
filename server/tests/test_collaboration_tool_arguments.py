"""plan-20261213-tool-arguments：原图字段、旧版封包、ACP 增量与敏感参数回归。"""

import json

import pytest

from app.services.collaboration import agy_acp, cli
from app.services.collaboration.job import Job, extract_tool_paths, summarize_tool

FILE = r"D:\aiChat\chatcoderchat\pelican-bike-antigravity.html"


@pytest.mark.parametrize("encode", [lambda v: v, json.dumps, lambda v: json.dumps(json.dumps(v))])
def test_original_command_and_path_are_not_json_rows(encode):
    job = Job({"agent": "antigravity"}, {})
    for key, kind, params in (
        ("1", "execute", {"CommandLine": "Get-ChildItem -Force"}),
        ("2", "edit", {"Path": FILE}),
    ):
        agy_acp.update_job(
            job,
            dict(
                sessionUpdate="tool_call",
                toolCallId=key,
                kind=kind,
                rawInput=encode(params),
                status="in_progress",
            ),
        )
        agy_acp.update_job(
            job, dict(sessionUpdate="tool_call_update", toolCallId=key, status="completed")
        )
    command, edit = job.data["tools"]
    assert command["summary"] == "Get-ChildItem -Force"
    assert edit["summary"] == edit["path"] == FILE
    assert job.data["files"] == [FILE]


def test_legacy_wrapper_and_long_content_have_a_short_semantic_title():
    job = Job({"agent": "antigravity"}, {})
    params = {"content": "a" * 4500, "Path": FILE}
    cli.agy_event(
        job,
        dict(
            event="step_update",
            step_type="tool",
            step_index=0,
            state="DONE",
            tool_info={"name": "write_to_file", "parameters": {"Arguments": json.dumps(params)}},
        ),
    )
    tool = job.data["tools"][0]
    assert "已截断" in tool["args"]
    assert tool["summary"] == tool["path"] == FILE
    assert extract_tool_paths({"rawInput": {"Input": {"Path": FILE}}}) == [FILE]
    assert extract_tool_paths({"Input": "not-a-file", "cwd": "other"}) == []


def test_job_replaces_incomplete_snapshot_never_credits_cwd():
    job = Job({"agent": "antigravity"}, {})
    job.tool("a", "工具", '{"CommandLine":"echo')
    assert not job.data["tools"][0]["summary"]
    job.tool("a", "", {"args": {"command_line": "echo hello", "Path": "temp"}})
    job.tool("a", "", done=True)
    (tool,) = job.data["tools"]
    assert tool["kind"] == "command" and tool["summary"] == "echo hello"
    assert not tool["path"] and not job.data["files"]


def test_late_native_parameters_fill_only_the_matching_visible_tool():
    job = Job({"agent": "chatcoder"}, {})
    key = "tc_000000000001"
    call = dict(
        tool="fs_write", call_key=key, turn_id=1, args_preview='{"content":"abc\n...(已截断)'
    )
    job.native_event(dict(event="tool.call", payload=call))
    job.native_event(dict(event="tool.result", payload=dict(call, ok=True)))
    job.delta("已保存")
    content = dict(call_key=key, tool="fs_write", args={"Path": FILE, "Token": "fake-secret"})

    def notify(turn, thread_id=None):
        msg = dict(
            sender_type="agent",
            msg_type="tool_call",
            turn_id=turn,
            thread_id=thread_id,
            content=content,
        )
        job.native_event(dict(event="message.created", payload=dict(msg=msg)))

    notify(2)
    notify(1, 7)
    assert not job.data["tools"][0]["summary"]
    notify(1)
    (tool,) = job.data["tools"]
    assert tool["summary"] == FILE and "fake-secret" not in tool["args"]
    assert tool["state"] == "done" and job.data["stage"] == "回复中"
    assert [b["kind"] for b in job.data["timeline"]] == ["tool", "text"]


def test_codex_and_native_projections_mask_secret_fields_and_flags_without_mutating_input():
    job = Job({"agent": "codex"}, {})
    args = {"Query": "主题", "Token": "fake-secret", "extra": {"apiKey": "fake-secret"}}
    cli.codex_event(
        job, "item/completed", {"item": {"type": "mcpToolCall", "id": "m", "arguments": args}}
    )
    assert job.data["tools"][0]["summary"] == "主题"
    assert args["Token"] == "fake-secret"
    native = Job({"agent": "chatcoder"}, {})
    native.native_event(
        dict(
            event="tool.call",
            payload=dict(
                tool="terminal_exec",
                args={"args": {"commandLine": "test --api-key fake-secret --verbose"}},
            ),
        )
    )
    assert native.data["tools"][0]["summary"] == "test --api-key ••• --verbose"
    for item in (job, native):
        assert "fake-secret" not in json.dumps(item.data["tools"])
    assert summarize_tool("x", {"args": {"unknown": [1, 2]}}) == ""
    assert summarize_tool("run_command", {"cmd": ["python", "-V"]}) == "python -V"
    assert (
        summarize_tool("run_command", {"argv": ["test", "--token", "fake"]}) == "test --token •••"
    )
    assert summarize_tool("run_command", "[Console]::WriteLine(0)") == "[Console]::WriteLine(0)"
