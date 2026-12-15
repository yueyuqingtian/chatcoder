"""plan-20261213-agy-events：上报的计划和子代理活动必须能直播、重载且不污染主会话。"""

import asyncio
import json
from contextlib import asynccontextmanager
from copy import deepcopy

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.gateway.routers import collaboration as api
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import Round
from app.persistence.models.project import Project
from app.services.collaboration import agy_acp, catalog, cli, runtime
from app.services.collaboration.agy_progress import past_progress, plan_display_input
from app.services.collaboration.job import Job, close_job

STEPS = [
    {"status": "done", "title": "Create SVG scenery and character rigs"},
    {"status": "done", "title": "Build 5-act animation and VFX engine"},
    {"status": "done", "title": "Add interactive controls and procedural audio"},
    {"status": "done", "title": "Render and inspect keyframes in browser"},
    {"status": "done", "title": "Polish visuals and motion smoothness"},
]
CHECKLIST = [{"step": item["title"], "status": "completed"} for item in STEPS]
MEMBER = {"agent": "antigravity", "model": "g"}


def update(sid, event, **extra):
    return dict(sessionId=sid, update=dict(sessionUpdate=event, **extra))


def content(text):
    return dict(type="text", text=text)


def tool(sid, id, **args):
    return update(sid, "tool_call", toolCallId=id, title="计划", rawInput=args)


def child(sid, **patch):
    return update("root", "subagent_update", sessionId=sid, **patch)


def client(job):
    rpc = agy_acp.Client(None, job)
    rpc.session_id = "root"
    job.context = "root"
    return rpc


def test_plan_titles_and_typed_input_ignore_delayed_frames_and_failing_tools():
    job = Job(MEMBER, {})
    rpc = client(job)
    rpc._dispatch(tool("root", "plan1", steps=[dict(title="初始", status="active")]))
    assert job.data["plan"] == [{"step": "初始", "status": "in_progress"}]
    rpc._dispatch(tool("root", "plan2", args=json.dumps({"steps": STEPS})))
    assert job.data["plan"] == CHECKLIST
    assert job.data["tools"][1]["summary"] == "执行计划 · 5 / 5"
    rpc._dispatch(
        update(
            "root",
            "tool_call_update",
            toolCallId="plan1",
            status="completed",
            rawInput={"steps": [dict(title="较早", status="done")]},
        )
    )
    assert job.data["plan"] == CHECKLIST
    rpc._dispatch(tool("root", "plan3", steps=[dict(title="失败", status="active")]))
    rpc._dispatch(update("root", "tool_call_update", toolCallId="plan3", status="failed"))
    assert job.data["plan"] == CHECKLIST
    rpc._dispatch(update("root", "plan", entries=[dict(content="新计划", status="pending")]))
    rpc._dispatch(update("root", "plan", entries=[dict(priority="low")]))
    assert job.data["plan"] == [dict(step="新计划", status="pending")]
    rpc._dispatch(update("root", "plan", entries=[]))
    rpc._dispatch(tool("root", "fs", content=json.dumps(dict(steps=STEPS))))
    assert not job.data["plan"]


def test_copied_markdown_steps_only_recovered_as_tool_display_input():
    def copied(payload):
        return json.dumps(payload, indent=2).replace("\n", "\\\r\n").replace("\n ", "\n&#x20;")

    args = copied({"steps": STEPS})
    job = Job(MEMBER, {})
    rpc = client(job)
    rpc._dispatch(update("root", "tool_call", toolCallId="p", rawInput=args, status="completed"))
    assert job.data["plan"] == CHECKLIST
    assert json.loads(job.data["tools"][0]["args"]) == {"steps": STEPS}
    stored = {"agent": "antigravity", "tools": [{"args": args, "state": "done"}]}
    rows = [dict(jobs=[stored])]
    past_progress(rows)
    assert rows[0]["jobs"][0]["plan"] == CHECKLIST
    assert json.loads(rows[0]["jobs"][0]["tools"][0]["args"]) == {"steps": STEPS}
    assert stored["tools"][0]["args"] == args
    for other in [
        args[:-1],
        copied({"steps": STEPS, "command": "echo"}),
        copied({"content": args}),
    ]:
        assert plan_display_input(other) == other


def test_headless_exact_plan_fixture_and_child_metadata_are_separate_from_tool_success():
    job = Job(MEMBER, {})
    cli.agy_event(job, dict(event="init", conversation_id="root"))
    cli.agy_event(
        job,
        dict(
            event="step_update",
            step_update=dict(
                step_type="tool",
                step_index=0,
                state="DONE",
                tool_name="update_plan",
                tool_info={"parameters": json.dumps({"steps": STEPS})},
            ),
        ),
    )
    assert job.data["plan"] == CHECKLIST
    details = [
        {"type_name": "Agent", "role": role, "conversation_id": sid, "log_uri": "DO_NOT_FETCH"}
        for role, sid in (("生成", "A"), ("检查", "B"))
    ]
    for state in ("ACTIVE", "DONE"):
        cli.agy_event(
            job,
            dict(
                event="step_update",
                step_update=dict(
                    conversation_id="root",
                    step_type="tool",
                    step_index=2,
                    state=state,
                    subagent_info=dict(subagents=details),
                ),
            ),
        )
    assert [a["id"] for a in job.data["subagents"]] == ["A", "B"]
    assert job.data["tools"][1]["state"] == "done"
    assert job.data["tools"][1]["kind"] == "agent"
    assert all(child["state"] == "unknown" for child in job.data["subagents"])
    assert "DO_NOT_FETCH" not in json.dumps(job.data)
    assert job.context == "root" and len(job.data["tools"]) == 2


def test_child_parentage_scoping_typed_messages_and_reuse():
    job = Job(MEMBER, {})
    rpc = client(job)
    send = rpc._dispatch
    send(update("x", "subagent_update", sessionId="unrelated"))
    send(update("x", "agent_message_chunk", content=content("其他会话")))
    assert not rpc.children and not job.data["text"]
    send(child("a", title="审阅", state={"state": "running"}))
    send(child("b", title="审阅"))
    send(update("a", "subagent_update", sessionId="c", title="孙会话"))
    send(update("c", "subagent_update", sessionId="a", title="错误归属"))
    send(update("a", "subagent_update", sessionId="root", title="循环"))
    send(update("b", "subagent_update", sessionId="c", title="换父级"))
    send(update("a", "usage_update", used=19, size=42))
    for sid in ("a", "b", "root"):
        send(update(sid, "agent_message_chunk", messageId="m", content=content("回答" + sid)))
        send(update(sid, "tool_call", toolCallId="1", title="工具" + sid, kind="read"))
        send(
            update(
                sid,
                "session_message",
                messageId="direct",
                senderSessionId="a",
                recipientSessionId="root",
            )
        )
        send(
            update(sid, "session_message_chunk", messageId="direct", content=content("消息" + sid))
        )
    a, b, c = job.data["subagents"]
    assert a["title"] == "审阅" and c["parent_id"] == "a" and c["title"] == "孙会话"
    assert a["input"] == 19 and not job.data.get("input")
    assert a["tools"][0]["name"] == "工具a" and b["tools"][0]["name"] == "工具b"
    assert a["text"] == "回答a" and b["text"] == "回答b" and job.data["text"] == "回答root"
    assert a["messages"][0]["text"] == "消息a" and b["messages"][0]["text"] == "消息b"
    send(
        update(
            "a",
            "session_message",
            messageId="direct",
            content=[content("替换")],
            senderSessionId=None,
        )
    )
    assert a["messages"] == [{"id": "direct", "recipient": "root", "text": "替换"}]
    send(update("a", "session_message", messageId="direct", content=None))
    assert not a["messages"][0]["text"]
    send(
        child(
            "a",
            title=None,
            state={"state": "idle", "stopReason": "error", "error": {"message": "读取失败"}},
        )
    )
    assert a["error"] == "读取失败" and a["title"] == "" and a.get("ended")
    send(child("a", state={"state": "running"}))
    assert "error" not in a and "ended" not in a and "stop_reason" not in a
    send(child("b", state=None))
    assert b["state"] == "unknown"
    close_job(job.data, "done")
    assert a["state"] == "unknown" and a["tools"][0]["state"] == "running"


def test_legacy_projection_does_not_edit_database_or_override_explicit_clear():
    original = {
        "agent": "antigravity",
        "plan": [],
        "tools": [
            {
                "key": "m",
                "state": "done",
                "name": "update_plan",
                "args": json.dumps(dict(steps=STEPS)),
            },
            {"key": "a", "state": "done", "name": "invoke_subagent", "kind": "other"},
        ],
    }
    original_jobs = [original, {**original, "progress_version": 1}, {**original, "agent": "codex"}]
    rows = [dict(jobs=original_jobs)]
    past_progress(rows)
    assert rows[0]["jobs"][0]["plan"] == CHECKLIST
    assert rows[0]["jobs"][0]["tools"][1]["kind"] == "agent"
    assert not original["plan"] and original["tools"][1]["kind"] == "other"
    assert all(not j["plan"] for j in rows[0]["jobs"][1:])


class LocalReplay:
    """ACP v1 字节级回放。客户端只能回答一次性授权，不得给子代理发 prompt。"""

    def __init__(self):
        self.stdout = asyncio.StreamReader()
        self.stdin = self
        self.sent = []
        self.pending = asyncio.Event()

    @asynccontextmanager
    async def process(self, *args, **kwargs):
        yield self

    def emit(self, payload):
        self.stdout.feed_data((json.dumps(payload) + "\n").encode())

    def notify(self, payload):
        self.emit({"method": "session/update", "params": payload})

    async def drain(self):
        pass

    def write(self, data):
        msg = json.loads(data)
        self.sent.append(msg)
        method = msg.get("method")
        if not method:
            return
        if method == "initialize":
            assert msg["params"]["clientCapabilities"]["subagents"] == {}
            result = {"protocolVersion": 1}
        elif method == "session/new":
            result = {
                "sessionId": "root",
                "configOptions": [
                    dict(id=k, currentValue=v, options=[dict(value=v, name=v)])
                    for k, v in [("model", "g"), ("mode", "auto")]
                ],
            }
        elif method == "session/prompt":
            self.notify(tool("root", "p", steps=STEPS))
            self.notify(update("root", "tool_call_update", toolCallId="p", status="completed"))
            self.notify(child("a", title="审阅", state={"state": "running"}))
            self.notify(update("a", "plan", entries=[dict(content="复核", status="in_progress")]))
            self.notify(update("a", "agent_message_chunk", content=content("子任务")))
            self.notify(update("root", "agent_message_chunk", content=content("主回答")))
            self.pending.set()
            result = {"stopReason": "end_turn"}
        else:
            raise AssertionError(method)
        self.emit({"id": msg["id"], "result": result})


class ResumeReplay(LocalReplay):
    def __init__(self, fail=False):
        super().__init__()
        self.fail = fail

    def write(self, data):
        msg = json.loads(data)
        self.sent.append(msg)
        method = msg.get("method")
        if method == "initialize":
            result = dict(
                protocolVersion=1, agentCapabilities={"sessionCapabilities": {"resume": {}}}
            )
        elif method == "session/resume":
            assert msg["params"]["sessionId"] == "root"
            self.notify(child("a", title="审阅", state={"state": "running"}))
            self.notify(update("a", "agent_message_chunk", content=content("检查")))
            self.notify(update("root", "agent_message_chunk", content=content("旧消息")))
            if self.fail:
                self.emit({"id": msg["id"], "error": {"code": -32002}})
                return
            result = {
                "configOptions": [
                    dict(id=k, currentValue=v, options=[dict(value=v, name=v)])
                    for k, v in [("model", "g"), ("mode", "auto")]
                ],
            }
        else:
            raise AssertionError(method)
        self.emit({"id": msg["id"], "result": result})


@pytest.mark.asyncio
async def test_resume_accepts_announcements_before_response_only_on_success(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "collab_agy_mode", "auto")
    failed = Job(MEMBER, {"antigravity": "root"})
    with pytest.raises(cli.AgentError):
        await agy_acp.Client(ResumeReplay(fail=True), failed).prepare(tmp_path)
    assert not failed.data.get("subagents")
    job = Job(MEMBER, {"antigravity": "root"})
    rpc = agy_acp.Client(ResumeReplay(), job)
    await rpc.prepare(tmp_path)
    assert job.data["text"] == ""
    assert job.data["subagents"][0]["text"] == "检查"
    rpc.proc.notify(child("a", state={"state": "idle", "stopReason": "cancelled"}))
    rpc.proc.notify(update("root", "session_message", messageId="m", content=content("已取消")))
    await asyncio.wait_for(rpc._finish_children(), 2)
    assert job.data["subagents"][0]["stop_reason"] == "cancelled"
    assert job.data["messages"][0]["text"] == "已取消"


@pytest.mark.asyncio
async def test_lost_child_stream_is_unknown_not_failed_or_cancelled():
    job = Job(MEMBER, {})
    rpc = client(job)
    rpc.proc = LocalReplay()
    rpc._dispatch(child("a", state={"state": "running"}))
    rpc._dispatch(child("b", state={"state": "idle", "stopReason": "end_turn"}))
    rpc.proc.stdout.feed_eof()
    await rpc._finish_children()
    a, b = job.data["subagents"]
    assert a["state"] == "unknown" and not a.get("stop_reason")
    assert b["state"] == "idle" and b["stop_reason"] == "end_turn"


@pytest.mark.asyncio
async def test_authorization_requires_announced_child_and_retains_identity(monkeypatch):
    job = Job(MEMBER, {})
    rpc = client(job)
    rpc.proc = LocalReplay()
    rpc._dispatch(child("agent", title="审阅"))
    requests = []

    async def approve(label, detail):
        requests.append((label, detail))
        return True

    monkeypatch.setattr(job, "approve", approve)
    for i, sid in enumerate(("unknown", "agent")):
        await rpc._reply(
            dict(
                id=i,
                method="session/request_permission",
                params=dict(
                    sessionId=sid,
                    toolCall=dict(title="读取", rawInput=dict(path="test.md")),
                    options=[
                        dict(kind="allow_always", optionId="always"),
                        dict(kind="allow_once", optionId="once"),
                    ],
                ),
            ),
            True,
        )
    assert requests == [
        ("子代理 · 审阅 · 读取", dict(args=dict(path="test.md"), subagent_id="agent"))
    ]
    assert [reply["result"]["outcome"] for reply in rpc.proc.sent] == [
        dict(outcome="cancelled"),
        dict(outcome="selected", optionId="once"),
    ]


@pytest.mark.asyncio
async def test_stream_then_parent_returns_child_finishes_and_history_reloads(
    workspace, monkeypatch
):
    project = await orm_add(Project, path=str(workspace), name="协作")
    proc = LocalReplay()

    async def discover(agent):
        return dict(models=[dict(id="g", name="G", efforts=[], default="")])

    monkeypatch.setattr(catalog, "discover", discover)
    monkeypatch.setattr(cli, "process", proc.process)
    monkeypatch.setattr(settings, "collab_agy_mode", "auto")
    room = await api.create(
        api.Create(project=project, members=[api.Member(agent="antigravity", model="g")])
    )
    rid = room["id"]
    await api.send(rid, api.Send(prompt="协作检查"))
    run = runtime.active[rid]
    await asyncio.wait_for(proc.pending.wait(), 3)
    for _ in range(80):
        if run.jobs[0]["text"]:
            break
        await asyncio.sleep(0.01)
    snap = run.snapshot()["jobs"][0]
    assert snap["plan"] == CHECKLIST and snap["subagents"][0]["state"] == "running"
    assert snap["text"] == "主回答"
    proc.notify(update("a", "agent_message_chunk", content=content("结束")))
    proc.notify(child("a", state={"state": "idle", "stopReason": "end_turn"}))
    await asyncio.wait_for(run.task, 3)
    assert run.jobs[0]["state"] == "done", run.jobs[0].get("error")
    async with async_session_factory() as db:
        data = await api.history(rid, db=db, limit=20)
        job = data["rounds"][0]["jobs"][0]
        assert job["subagents"][0]["text"] == "子任务结束" and job["text"] == "主回答"
        assert job["subagents"][0]["stop_reason"] == "end_turn" and job["plan"] == CHECKLIST
        stored = await db.scalar(select(Round).where(Round.room_id == rid))
        old = deepcopy(stored.jobs)
        old[0].pop("progress_version")
        old[0]["plan"] = []
        stored.jobs = old
        await db.commit()
        restored = await api.history(rid, db=db, limit=20)
        assert restored["rounds"][0]["jobs"][0]["plan"] == CHECKLIST
        assert not stored.jobs[0]["plan"]
