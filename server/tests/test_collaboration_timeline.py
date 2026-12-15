"""plan-20261213-tool-arguments：并行成员、交错汇报、乱序结束和旧快照的离线专项。"""

from copy import deepcopy

from sqlalchemy import select

from app.gateway.routers import collaboration as api
from app.gateway.ws import manager
from app.orchestration import engine
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import Room, Round
from app.persistence.models.message import Message
from app.persistence.models.model_reg import Model
from app.persistence.models.project import Project
from app.services import turn_service
from app.services.collaboration import agy_acp, catalog, cli, runtime
from app.services.collaboration.job import Job


def sequence(job):
    return [s.get("text", s.get("index")) for s in job.data["timeline"]]


def test_codex_late_completion_changes_original_slot_and_never_duplicates_a_tool():
    job = Job({"agent": "codex"}, {})
    cli.codex_event(job, "item/agentMessage/delta", {"itemId": "first", "delta": "先查"})
    cmd = dict(type="commandExecution", id="a", command="pwd")
    cli.codex_event(job, "item/started", dict(item=cmd))
    cli.codex_event(job, "item/agentMessage/delta", {"itemId": "last", "delta": "完成"})
    for _ in range(2):
        cli.codex_event(job, "item/completed", dict(item={**cmd, "status": "completed"}))
        cli.codex_event(
            job, "item/completed", dict(item=dict(type="agentMessage", id="first", text="先检查"))
        )
    cli.codex_event(job, "item/started", dict(item=cmd))
    assert sequence(job) == ["先检查", 0, "完成"]
    assert job.data["tools"][0]["state"] == "done"
    assert job.data["text"] == "先检查\n\n完成"


def test_codex_late_reasoning_does_not_resume_or_move_the_top_block():
    job = Job({"agent": "codex"}, {})
    item = dict(type="reasoning", id="old")
    cli.codex_event(job, "item/started", dict(item=item))
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="old", delta="先检查"))
    cli.codex_event(job, "item/started", dict(item=dict(type="commandExecution", id="cmd", command="pwd")))
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="old", delta="迟到的分片"))
    assert sequence(job) == ["先检查", 0]
    cli.codex_event(job, "item/agentMessage/delta", dict(itemId="answer", delta="已经完成检查"))
    cli.codex_event(job, "item/completed", dict(item={**item, "summary": ["先检查配置"]}))
    assert sequence(job) == ["先检查配置", 0, "已经完成检查"]
    assert job.data["stage"] == "回复中"
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="old", delta="重复"))
    assert sequence(job) == ["先检查配置", 0, "已经完成检查"]

    next_item = dict(type="reasoning", id="new")
    cli.codex_event(job, "item/started", dict(item=next_item))
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="new", delta="再核对"))
    assert job.data["stage"] == "思考中"
    cli.codex_event(job, "item/completed", dict(item={**next_item, "summary": ["再核对一遍"]}))
    assert sequence(job)[-1] == "再核对一遍"
    assert job.data["stage"] != "思考中"


def test_codex_reasoning_without_deltas_is_finalized_in_place():
    job = Job({"agent": "codex"}, {})
    item = dict(type="reasoning", id="old")
    cli.codex_event(job, "item/started", dict(item=item))
    cli.codex_event(job, "item/agentMessage/delta", dict(itemId="answer", delta="正文"))
    cli.codex_event(job, "item/completed", dict(item={**item, "summary": [{"text": "思考摘要"}]}))
    assert sequence(job) == ["思考摘要", "正文"]
    assert job.data["stage"] == "回复中"


def test_codex_summary_divider_is_scoped_to_an_existing_text_block():
    job = Job({"agent": "codex"}, {})
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(itemId="old", delta="先检查"))
    for _ in range(2):
        cli.codex_event(job, "item/reasoning/summaryPartAdded", dict(itemId="old"))
    assert sequence(job) == ["先检查\n"]
    cli.codex_event(job, "item/agentMessage/delta", dict(itemId="answer", delta="正文"))
    cli.codex_event(job, "item/reasoning/summaryPartAdded", dict(itemId="new"))
    assert sequence(job) == ["先检查\n", "正文"]
    assert job.data["stage"] == "回复中"


def test_acp_keyless_chunks_interleaved_with_thinking_and_tool_updates():
    job = Job({"agent": "antigravity"}, {})

    def chunk(text, kind="agent_message_chunk"):
        agy_acp.update_job(job, dict(sessionUpdate=kind, content=dict(type="text", text=text)))

    chunk("先")
    chunk("检查")
    agy_acp.update_job(job, dict(sessionUpdate="tool_call", toolCallId="x", kind="read"))
    chunk("继续", "agent_thought_chunk")
    chunk("处理")
    agy_acp.update_job(
        job, dict(sessionUpdate="tool_call_update", toolCallId="x", status="completed")
    )
    assert sequence(job) == ["先检查", 0, "继续", "处理"]
    assert job.data["tools"][0]["state"] == "done"
    job.think("甲" * 24050, key="last")
    assert len(job.data["thinking"]) == 24000
    assert sum(len(b["text"]) for b in job.data["timeline"] if b["kind"] == "thinking") == 24000


def test_headless_final_snapshot_only_replaces_tail():
    job = Job({"agent": "antigravity"}, {})
    for i, step in enumerate(
        (
            dict(step_type="agent_response", text="对齐页面"),
            dict(step_type="tool", tool_info={"name": "read"}, state="DONE"),
            dict(step_type="agent_response", text_delta="完成"),
        )
    ):
        cli.agy_event(job, dict(event="step_update", step_index=i, **step))
    cli.agy_event(job, dict(event="result", response="完成复核"))
    assert sequence(job) == ["对齐页面", 0, "完成复核"]
    cli.agy_event(job, dict(event="result", response="对齐页面\n\n完成复核"))
    assert sequence(job) == ["对齐页面", 0, "完成复核"]


def test_native_pending_key_is_rebound_without_reordering():
    job = Job({"agent": "chatcoder"}, {})
    job.native_event(dict(event="token.delta", payload={"delta": "查阅"}))
    job.native_event(dict(event="tool.call", payload={"tool": "fs_read"}))
    job.native_event(dict(event="token.delta", payload={"delta": "整理"}))
    job.native_event(
        dict(event="tool.result", payload=dict(tool="fs_read", call_key="real", ok=True))
    )
    job.timeline.settle_native([("text", "整理完成", None)], "")
    assert sequence(job) == ["查阅", 0, "整理完成"]
    assert job.data["timeline"][1]["key"] == job.data["tools"][0]["key"] == "real"


def test_native_partial_persistence_preserves_progress_and_ignores_stale_prefix():
    job = Job({"agent": "chatcoder"}, {})
    job.delta("先核对")
    job.tool("k", "fs_read", done=True)
    tool = ("tool_call", None, "k")
    job.timeline.settle_native([tool, ("text", "完成核对", None)], "")
    assert sequence(job) == ["先核对", 0, "完成核对"]
    stale = ("text", "先核对", None)
    job.timeline.settle_native([stale, tool], "")
    job.timeline.settle_native([stale], "")
    assert sequence(job) == ["先核对", 0, "完成核对"]


async def test_collaboration_outline_is_room_scoped_and_omits_jobs(workspace):
    project = await orm_add(Project, path=str(workspace), name="定位条")
    room = await orm_add(Room, project_id=project, title="当前", members=[], updated=1)
    other = await orm_add(Room, project_id=project, title="另一个", members=[], updated=2)
    await orm_add(Round, room_id=other, prompt="另一个会话", jobs=[], started=1)
    first = await orm_add(Round, room_id=room, prompt="长" * 800, jobs=[{"text": "不应出现在大纲"}], started=2)
    second = await orm_add(Round, room_id=room, prompt="下一条", jobs=[], started=3)
    async with async_session_factory() as db:
        outline = await api.outline(room, db)
    assert outline == [
        dict(id=first, prompt="长" * 500, started=2, resources=None),
        dict(id=second, prompt="下一条", started=3, resources=None),
    ]


async def test_native_parallel_25_calls_and_seven_reports_survive_reload(workspace, monkeypatch):
    project = await orm_add(Project, path=str(workspace), name="时序")
    model = await orm_add(Model, name="测试模型", source_type="manual", reasoning_efforts=["high"])

    async def discover(agent):
        key = str(model) if agent == "chatcoder" else "mock"
        return dict(models=[dict(id=key, name=agent, efforts=["high"], default="high")])

    async def codex(job, cwd, prompt):
        job.delta("另一位成员")

    monkeypatch.setattr(catalog, "discover", discover)
    monkeypatch.setattr(cli, "run_codex", codex)
    room = await api.create(
        api.Create(
            project=project,
            members=[
                api.Member(agent="codex", model="mock"),
                api.Member(agent="chatcoder", model=str(model)),
            ],
        )
    )
    rid = room["id"]
    expected = []

    async def start(db, *, turn_id, **kwargs):
        turn = await turn_service.get_turn(db, turn_id)
        sid = turn.session_id

        def record(kind, thread_id=None, **content):
            db.add(
                Message(
                    session_id=sid,
                    turn_id=turn_id,
                    sender_type="agent",
                    msg_type=kind,
                    content=content,
                    thread_id=thread_id,
                )
            )

        async def emit(name, **data):
            await manager.broadcast(sid, dict(event=name, payload=data))

        i = 0
        for j, count in enumerate([3, 4, 3, 4, 4, 3, 4]):
            text = f"完成第 {j + 1} 次检查"
            await emit("token.delta", delta=text[:2])
            await emit("token.delta", delta=text[2:])
            record("text", text=text)
            expected.append(text)
            keys = []
            for _ in range(count):
                key = f"tc_{i:012x}"
                keys.append(key)
                expected.append(i)
                await emit("tool.call", tool="fs_read", call_key=key)
                record("tool_call", tool="fs_read", call_key=key)
                i += 1
            for key in reversed(keys):
                await emit("tool.result", tool="fs_read", call_key=key, ok=True)
        record("text", thread_id=7, text="不能混入子线程")
        await emit("token.delta", delta="最终")
        record("text", text="最终结果")
        snap = runtime.active[rid].snapshot()["jobs"][1]
        assert [s.get("text", s.get("index")) for s in snap["timeline"]] == expected + ["最终"]
        expected.append("最终结果")
        return {"kind": "message"}

    monkeypatch.setattr(engine, "start_turn", start)
    await api.send(rid, api.Send(prompt="并行检查", mode="parallel"))
    run = runtime.active[rid]
    await run.task
    assert run.jobs[1]["state"] == "done", run.jobs[1].get("error")
    assert sequence(run.members[1]) == expected
    assert sequence(run.members[0]) == ["另一位成员"]
    assert len(run.jobs[1]["tools"]) == 25

    async with async_session_factory() as db:

        async def reload_job():
            data = await api.history(rid, db=db, limit=20)
            return data["rounds"][0]["jobs"][1]

        assert (await reload_job())["timeline"] == run.jobs[1]["timeline"]
        row = await db.scalar(select(Round).where(Round.room_id == rid))
        old = deepcopy(row.jobs)
        old[1].pop("timeline")
        row.jobs = old
        await db.commit()
        assert (await reload_job())["timeline"] == run.jobs[1]["timeline"]
        assert "timeline" not in row.jobs[1]
        mismatch = deepcopy(old)
        mismatch[1]["text"] = "不对应的旧快照"
        row.jobs = mismatch
        await db.commit()
        assert "timeline" not in await reload_job()
        row.jobs = old
        db.add(
            Message(
                session_id=int(old[1]["context_id"]),
                turn_id=888,
                sender_type="agent",
                msg_type="tool_call",
                content={"call_key": "tc_000000000000"},
            )
        )
        await db.commit()
        assert "timeline" not in await reload_job()
