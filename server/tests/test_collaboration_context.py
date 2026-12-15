"""plan-20261213-collab-context：离线协议回放与原生会话增量交接回归。"""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.gateway.routers import collaboration as api
from app.persistence.database import orm_add
from app.persistence.models.project import Project
from app.services.collaboration import agy_acp, catalog, cli, runtime
from app.services.collaboration.job import Job, extract_tool_paths

MEMBER = dict(agent="antigravity", model="g", name="G", variant="g-high", effort="high")


def test_neon_context_caps_acp_and_historical_window_without_changing_token_counts():
    from app.services.collaboration.job import with_effective_context_window

    neon = {"agent": "antigravity", "model": "gemini-4-neon", "name": "Gemini 4 Neon"}
    job = Job(neon, {})
    agy_acp.update_job(job, dict(sessionUpdate="usage_update", used=195_000, size=1_048_576))
    assert job.data["window"] == 512_000
    assert job.data["input"] == 195_000
    cli._apply_agy_usage(job, {"contextWindow": 1_000_000, "inputTokens": 600_000}, aggregate=True)
    assert job.data["window"] == 512_000
    assert job.data["input"] == 195_000 and job.data["total_input"] == 600_000
    existing = {**neon, "window": 1_000_000, "input": 180_000}
    assert with_effective_context_window(existing) == {**existing, "window": 512_000}
    assert existing["window"] == 1_000_000
    assert with_effective_context_window({**existing, "window": 256_000})["window"] == 256_000
    for other in ({**existing, "agent": "chatcoder"}, {**existing, "model": "other", "name": "Other"}):
        assert with_effective_context_window(other) == other


def test_headless_checkpoint_usage_is_not_the_context():
    # 官方 headless 示例的事件结构：主回复之后还有小型辅助请求，最终 result 是累计量。
    job = Job(MEMBER, {})
    for index, (kind, tokens, cached, thinking) in enumerate(
        [("agent_response", 10302, 8113, 551), ("checkpoint", 116, 0, 0)]
    ):
        cli.agy_event(
            job,
            dict(
                event="step_update",
                step_update=dict(
                    step_index=index,
                    conversation_id="sid",
                    state="DONE",
                    step_type=kind,
                    usage=dict(
                        input_tokens=tokens, cache_read_tokens=cached, thinking_tokens=thinking
                    ),
                ),
            ),
        )
    assert cli.agy_event(
        job,
        dict(
            event="result",
            result=dict(
                conversation_id="sid",
                status="SUCCESS",
                response="结果",
                usage=dict(
                    input_tokens=10418,
                    output_tokens=589,
                    thinking_tokens=551,
                    cache_read_tokens=8113,
                ),
            ),
        ),
    )
    assert job.context == "sid"
    assert job.data["input"] == 10302 and job.data["total_input"] == 10418
    assert job.data["cached_input"] == 8113 and job.data["reasoning_output"] == 551
    assert job.data["thinking"] == "" and job.data["text"] == "结果"
    with pytest.raises(cli.AgentError, match="其他会话"):
        cli.agy_event(job, {"event": "init", "conversation_id": "wrong"})
    assert job.context == "sid"


def test_headless_snapshot_and_codex_steps_keep_earlier_thoughts():
    job = Job(MEMBER, {})
    for step, fields in [
        (2, dict(thinking_delta="检查")),
        (2, dict(thinking="检查依赖")),
        (3, dict(step_type="reasoning", text_delta="补测试")),
    ]:
        cli.agy_event(job, dict(event="step_update", step_index=step, **fields))
    assert job.data["thinking"] == "检查依赖\n\n补测试"
    assert not job.data["text"]
    job = Job(dict(agent="codex"), {})
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="a", delta="检查"))
    for key, summary in (("a", "检查依赖"), ("b", "补测试")):
        cli.codex_event(
            job, "item/completed", dict(item=dict(id=key, type="reasoning", summary=[summary]))
        )
    assert job.data["thinking"] == "检查依赖\n\n补测试"


def test_native_cache_zero_missing_and_context_compaction():
    job = Job({"agent": "chatcoder"}, {})
    for cached in (512, 0):
        job.native_event(
            dict(
                event="usage.update",
                payload=dict(
                    prompt_tokens=2048, cached_input_tokens=cached, cache_read_reported=True
                ),
            )
        )
        assert job.data["cached_input"] == cached
    job.native_event(
        dict(
            event="usage.update",
            payload=dict(prompt_tokens=1024, cached_input_tokens=0, cache_read_reported=False),
        )
    )
    assert "cached_input" not in job.data
    job.native_event(
        dict(
            event="usage.update",
            payload=dict(prompt_tokens=32, agent_kind="sub", cached_input_tokens=8),
        )
    )
    assert job.data["input"] == 1024 and "cached_input" not in job.data
    job.native_event(dict(event="context.compacted"))
    assert job.data["compacted"]


def test_tool_changes_only_report_successful_writes_and_actual_file_events():
    job = Job({"agent": "chatcoder"}, {})
    args = json.dumps({"TargetFile": "a.py", "edits": [{"filePath": "b.py"}], "cwd": "bad"})
    job.native_event(dict(event="tool.call", payload=dict(tool="WriteToFile", args=args)))
    assert job.data["tools"][0]["path"] == "a.py"
    assert not job.data["files"]
    job.native_event(
        dict(event="tool.result", payload=dict(tool="WriteToFile", ok=True, call_key="t1"))
    )
    assert job.data["files"] == ["a.py", "b.py"]
    patch = "*** Begin Patch\n*** Update File: a.py\n*** Add File: c.py\n*** End Patch"
    job.tool("bad", "apply_patch", dict(patch=patch), done=True, failed=True)
    assert "c.py" not in job.data["files"]
    job.tool("ok", "apply_patch", dict(patch=patch), done=True)
    job.native_event(dict(event="file.change", payload=dict(path="d.py")))
    job.native_event(
        dict(
            event="tool.result",
            payload=dict(
                tool="terminal_exec", call_key="t2", change_stat={"path": "e.py"}, ok=True
            ),
        )
    )
    assert job.data["files"] == ["a.py", "b.py", "c.py", "d.py", "e.py"]
    assert extract_tool_paths({"cwd": "root", "directory": "temp"}) == []
    assert extract_tool_paths({"AbsolutePath": "dir/名称.txt"}) == ["dir/名称.txt"]


def _config(key, current, *choices):
    return dict(
        id=key,
        currentValue=current,
        type="select",
        options=[{"value": c, "name": c.title()} for c in choices],
    )


def _update(event_type, sid="same", **data):
    return dict(
        method="session/update",
        params=dict(sessionId=sid, update=dict(sessionUpdate=event_type, **data)),
    )


class LocalReplay:
    """代替子进程管道，实际经过 cli.read/write 与协作入口，不调用远端模型。"""

    def __init__(self, *, failed=False, unsupported=False, bad_id=False):
        self.stdout = asyncio.StreamReader()
        self.stdin = self
        self.sent = []
        self.starts = []
        self.failed = failed
        self.unsupported = unsupported
        self.bad_id = bad_id
        self.options = [
            _config("model", "old", "g", "old"),
            _config("mode", "plan", "auto", "plan"),
        ]

    @asynccontextmanager
    async def process(self, agent, args, cwd):
        assert agent == "antigravity"
        self.starts.append(args)
        yield self

    async def drain(self):
        pass

    def close(self):
        pass

    def emit(self, payload):
        self.stdout.feed_data((json.dumps(payload) + "\n").encode())

    def write(self, data):
        req = json.loads(data)
        self.sent.append(req)
        method = req.get("method")
        params = req.get("params", {})
        if req.get("event") == "user":
            self.emit(
                dict(
                    event="result",
                    result=dict(status="SUCCESS", response="兼容回复", conversation_id="same"),
                )
            )
            return
        if not method:
            return
        if method == "initialize":
            result = dict(
                protocolVersion=1,
                agentCapabilities=dict(
                    sessionCapabilities={} if self.unsupported else {"resume": {}}
                ),
            )
        elif method in ("session/resume", "session/new"):
            self.emit(_update("agent_message_chunk", content=dict(type="text", text="往轮重放")))
            result = dict(configOptions=self.options, sessionId="wrong" if self.bad_id else "same")
        elif method == "session/set_config_option":
            key, value = params["configId"], params["value"]
            opt = next(o for o in self.options if o["id"] == key)
            opt["currentValue"] = value
            if key == "model":
                self.options.append(_config("thought_level", "low", "low", "high"))
            result = dict(configOptions=self.options)
        elif method == "session/prompt":
            if self.failed:
                self.emit(dict(id=req["id"], error=dict(code=-32602, message="提交后中断")))
                return
            self.emit(
                _update(
                    "agent_message_chunk", sid="other", content=dict(type="text", text="其他会话")
                )
            )
            self.emit(
                _update(
                    "agent_thought_chunk", messageId="a", content=dict(type="text", text="检查")
                )
            )
            self.emit(
                _update(
                    "agent_thought_chunk", messageId="a", content=dict(type="text", text="依赖")
                )
            )
            self.emit(
                dict(
                    id=100,
                    method="session/request_permission",
                    params=dict(
                        sessionId="same",
                        toolCall=dict(title="修改", rawInput={"path": "a.py"}),
                        options=[
                            dict(kind="allow_always", optionId="all"),
                            dict(kind="allow_once", optionId="once"),
                            dict(kind="reject_once", optionId="reject"),
                        ],
                    ),
                )
            )
            self.emit(
                _update(
                    "tool_call",
                    toolCallId="1",
                    title="编辑",
                    kind="edit",
                    locations=[dict(path="a.py"), dict(path="b.py")],
                )
            )
            self.emit(
                _update(
                    "tool_call_update",
                    toolCallId="1",
                    status="completed",
                    content=[dict(type="diff", path="a.py", oldText="x", newText="y")],
                )
            )
            self.emit(_update("usage_update", used=12000, size=128000))
            self.emit(_update("agent_message_chunk", content=dict(type="text", text="答复")))
            result = dict(
                stopReason="end_turn",
                _meta={
                    "antigravity": {
                        "turnUsage": dict(
                            inputTokens=22000, outputTokens=600, cacheReadTokens=10000
                        )
                    }
                },
            )
        else:
            raise AssertionError(method)
        self.emit(dict(id=req["id"], result=result))


@pytest.mark.parametrize("continued", [False, True])
async def test_acp_real_entry_replay_preserves_mode_effort_and_scopes_permissions(
    monkeypatch, continued, workspace
):
    proc = LocalReplay()
    monkeypatch.setattr(cli, "process", proc.process)
    monkeypatch.setattr(settings, "collab_agy_mode", "auto")
    job = Job(MEMBER, {"antigravity": "same"} if continued else {})

    async def approve(label, detail):
        assert detail["args"]["path"] == "a.py"
        return True

    monkeypatch.setattr(job, "approve", approve)
    await cli.run_antigravity(job, str(workspace), "用户任务")
    assert len(proc.starts) == 1 and proc.starts[0][0] == "acp"
    methods = [r.get("method") for r in proc.sent]
    assert methods[1] == ("session/resume" if continued else "session/new")
    assert methods.count("session/prompt") == 1
    assert [
        r["params"]["value"] for r in proc.sent if r.get("method") == "session/set_config_option"
    ] == ["g", "high", "auto"]
    assert proc.sent[-1]["result"]["outcome"] == {"outcome": "selected", "optionId": "once"}
    assert job.data["text"] == "答复" and job.data["thinking"] == "检查依赖"
    assert job.data["files"] == ["a.py", "b.py"] and "+y" in job.data["tools"][0]["diff"]
    assert job.data["input"] == 12000 and job.data["window"] == 128000
    assert job.data["total_input"] == 22000 and job.data["total_cached_input"] == 10000
    assert job.context == "same" and job.data["continued"] is continued


async def test_legacy_headless_fallback_only_before_submitting(monkeypatch, workspace):
    job = Job(MEMBER, {"antigravity": "same"})
    proc = LocalReplay(unsupported=True)
    monkeypatch.setattr(cli, "process", proc.process)
    await cli.run_antigravity(job, str(workspace), "用户任务")
    assert len(proc.starts) == 2 and proc.starts[-1][-2:] == ["--conversation", "same"]
    assert sum(r.get("event") == "user" for r in proc.sent) == 1
    assert all(r.get("method") != "session/prompt" for r in proc.sent)
    assert job.data["text"] == "兼容回复"


@pytest.mark.parametrize("bad_id", [True, False])
async def test_no_resend_or_silent_thread_switch_after_error(monkeypatch, workspace, bad_id):
    job = Job(MEMBER, {"antigravity": "same"})
    proc = LocalReplay(failed=True, bad_id=bad_id)
    monkeypatch.setattr(cli, "process", proc.process)
    with pytest.raises(cli.AgentError, match="未恢复原会话" if bad_id else "提交后中断"):
        await cli.run_antigravity(job, str(workspace), "用户任务")
    assert len(proc.starts) == 1 and job.context == "same"
    assert sum(r.get("method") == "session/prompt" for r in proc.sent) == (0 if bad_id else 1)


async def test_approval_decline_never_grants_session_permission():
    job = Job(MEMBER, {})
    proc = LocalReplay()
    rpc = agy_acp.Client(proc, job)
    rpc.session_id = "same"
    event = dict(
        id=100,
        method="session/request_permission",
        params=dict(
            sessionId="same",
            toolCall=dict(title="修改"),
            options=[dict(kind="allow_always", optionId="all")],
        ),
    )
    await rpc._reply(event, True)
    assert proc.sent[-1]["result"]["outcome"] == {"outcome": "cancelled"}


async def test_api_relay_only_delivers_missing_peer_context_once(monkeypatch, workspace):
    project = await orm_add(Project, path=str(workspace), name="续聊测试")

    async def discover(agent):
        return dict(models=[dict(id="g", name="G", efforts=["high"], default="high")])

    monkeypatch.setattr(catalog, "discover", discover)
    monkeypatch.setattr(settings, "collab_handoff_rounds", 4)
    room = await api.create(
        api.Create(
            project=project,
            members=[api.Member(agent=a, model="g") for a in ("codex", "antigravity")],
        )
    )
    rid = room["id"]
    prompts = []

    async def invoke(self, job, prompt):
        prompts.append(prompt)
        job.context = job.context or f"{job.agent}-{len(prompts)}"
        job.delta(f"回答#{len(prompts)}")

    monkeypatch.setattr(runtime.Run, "invoke", invoke)

    async def send(prompt, **kw):
        await api.send(rid, api.Send(prompt=prompt, **kw))
        await runtime.active[rid].task

    await send("第一轮")
    await send("第二轮")
    await send("第三轮", mode="parallel")
    assert "回答#1" in prompts[1] and "回答#2" in prompts[2]
    assert "第一轮" not in prompts[2] and "回答#1" not in prompts[3]
    assert "回答#3" in prompts[3] and "回答#4" in prompts[4]
    assert "回答#2" not in prompts[4] and "回答#3" not in prompts[5]
    await send("定向", targets=["codex"])
    assert "回答#6" in prompts[6]
    await send("第四轮")
    assert "回答#6" not in prompts[7] and "回答#5" in prompts[8]
    assert "定向" not in prompts[8] and "回答#7" not in prompts[8]
    await api.edit(rid, api.Edit(reset_contexts=["codex"]))
    await send("已重置")
    assert "回答#" not in prompts[9]


def test_shared_budget_and_membership_boundary(monkeypatch):
    monkeypatch.setattr(settings, "collab_handoff_max_chars", 1000)
    members = [dict(agent=a) for a in ("codex", "antigravity", "chatcoder")]
    room = SimpleNamespace(members=members, updated=0, contexts={})
    run = runtime.Run(room, ".", "任务", members, [])
    for job in run.jobs[:2]:
        job.update(state="done", text="文" * 8000)
    prompt = run.task_prompt(run.members[2], 2)
    assert prompt.count("文") < 1000 and prompt.count("本轮交接") == 2
    private = runtime.Run(room, ".", "定向", members[:2], [])
    room.members = members[:2]
    assert not runtime._shared(SimpleNamespace(jobs=private.jobs), room)


async def test_codex_resume_replays_no_history_and_keeps_early_notifications(
    monkeypatch, workspace
):
    member = dict(agent="codex", model="model", effort="high")
    job = Job(member, {"codex": "thread"})
    proc = LocalReplay()

    @asynccontextmanager
    async def process(agent, args, cwd):
        assert agent == "codex" and args == ["app-server"]
        yield proc

    def write(data):
        req = json.loads(data)
        proc.sent.append(req)
        method = req.get("method")
        if method == "initialize":
            proc.emit(dict(id=req["id"], result={}))
        elif method == "thread/resume":
            assert req["params"]["threadId"] == "thread" and req["params"]["excludeTurns"]
            proc.emit(dict(id=req["id"], result=dict(thread=dict(id="thread"))))
        elif method == "turn/start":
            assert req["params"]["input"] == [{"type": "text", "text": "新问题"}]
            for thread in ("another", "thread"):
                proc.emit(
                    dict(
                        method="item/reasoning/summaryTextDelta",
                        params=dict(threadId=thread, itemId="thought", delta=thread),
                    )
                )
            proc.emit(dict(id=req["id"], result=dict(turn=dict(id="t"))))
            proc.emit(
                dict(
                    method="thread/tokenUsage/updated",
                    params=dict(
                        threadId="thread",
                        tokenUsage=dict(
                            last=dict(inputTokens=42, cachedInputTokens=0),
                            total=dict(inputTokens=999, cachedInputTokens=128),
                        ),
                    ),
                )
            )
            proc.emit(
                dict(
                    method="item/agentMessage/delta",
                    params=dict(threadId="thread", itemId="a", delta="答复"),
                )
            )
            proc.emit(
                dict(
                    method="turn/completed",
                    params=dict(threadId="thread", turn=dict(id="t", status="completed")),
                )
            )

    monkeypatch.setattr(proc, "write", write)
    monkeypatch.setattr(cli, "process", process)
    await cli.run_codex(job, str(workspace), "新问题")
    assert [r["method"] for r in proc.sent] == [
        "initialize",
        "initialized",
        "thread/resume",
        "turn/start",
    ]
    assert job.data["thinking"] == "thread" and job.data["text"] == "答复"
    assert job.data["input"] == 42 and job.data["cached_input"] == 0
    assert job.data["total_input"] == 999 and job.data["total_cached_input"] == 128


async def test_cancel_transmits_cancel_signal_without_replaying(monkeypatch):
    job = Job(MEMBER, {})
    proc = LocalReplay()
    rpc = agy_acp.Client(proc, job)
    rpc.session_id = "s"

    async def stop(method, **kwargs):
        assert method == "session/prompt"
        raise asyncio.CancelledError

    monkeypatch.setattr(rpc, "request", stop)
    monkeypatch.setattr(proc, "write", lambda data: proc.sent.append(json.loads(data)))
    with pytest.raises(asyncio.CancelledError):
        await rpc.prompt("用户任务")
    assert proc.sent == [dict(jsonrpc="2.0", method="session/cancel", params={"sessionId": "s"})]
