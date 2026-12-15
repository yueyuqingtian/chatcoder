import asyncio

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.gateway.routers import collaboration as api
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import Room, Round
from app.persistence.models.model_reg import Model, Provider, ProviderCredential
from app.persistence.models.project import Project
from app.services.collaboration import catalog, cli, runtime
from app.services.collaboration.job import Job

pytestmark = pytest.mark.asyncio


async def setup_room(workspace, monkeypatch):
    project = await orm_add(Project, path=str(workspace), name="测试")

    async def discover(agent):
        return dict(models=[dict(id="test", name="模型", efforts=["low"], default="low")])

    monkeypatch.setattr(catalog, "discover", discover)
    members = [api.Member(agent=a, model="test") for a in ("codex", "antigravity")]
    room = await api.create(api.Create(project=project, members=members))
    return room, members


async def test_catalog_integrity(workspace, monkeypatch):
    empty = await orm_add(Provider, name="已禁用凭据")
    await orm_add(ProviderCredential, provider_id=empty, is_active=False)
    await orm_add(Model, name="无凭据", source_type="manual", provider_id=empty)
    provider = await orm_add(Provider, name="未启用", is_active=False)
    await orm_add(Model, name="隐藏", source_type="manual", provider_id=provider)
    await orm_add(Model, name="启用", source_type="manual", reasoning_efforts=["low", "high"])
    assert [m["name"] for m in await catalog.local_models()] == ["启用"]
    room, members = await setup_room(workspace, monkeypatch)
    assert room["members"][0]["effort"] == "low"
    with pytest.raises(HTTPException):
        await catalog.validate(members[:1] * 2)
    with pytest.raises(HTTPException):
        await catalog.validate([api.Member(agent="codex", model="test", effort="high")])
    with pytest.raises(HTTPException):
        await api.edit(room["id"], api.Edit(add=members[:1]))
    with pytest.raises(HTTPException):
        await api.send(room["id"], api.Send(prompt="测试", targets=["chatcoder"]))


async def test_relay_and_private(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    calls = []

    async def invoke(self, job, prompt):
        calls.append((job.agent, job.context, prompt))
        job.delta(f"{job.agent} 完成")
        job.context = job.agent + "-id"

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    for body in [api.Send(prompt="私有任务", targets=["antigravity"]), api.Send(prompt="共享任务")]:
        await api.send(rid, body)
        await runtime.active[rid].task
    assert [c[0] for c in calls] == ["antigravity", "codex", "antigravity"]
    assert "私有任务" not in calls[1][2]
    assert calls[-1][1] == "antigravity-id"
    assert "codex 完成" in calls[-1][2]
    async with async_session_factory() as db:
        data = await api.history(rid, db=db, limit=1)
        assert data["more"] and not data["rounds"][0]["running"]
        assert all(j["state"] == "done" for j in data["rounds"][0]["jobs"])
        assert (await db.get(Room, rid)).title == "私有任务"


async def test_error_approval_stop(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    waiting = asyncio.Event()

    async def invoke(self, job, prompt):
        if job.agent == "codex":
            raise cli.AgentError("不可用")
        waiting.set()
        await job.approve("检查", {})

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="开始"))
    run = runtime.active[rid]
    await asyncio.wait_for(waiting.wait(), 3)
    with pytest.raises(HTTPException):
        await api.send(rid, api.Send(prompt="重复"))
    with pytest.raises(HTTPException):
        await api.answer(rid, api.Answer(id="other", approved=True))
    assert run.snapshot()["pending"]["label"] == "检查"
    await api.stop(rid)
    await run.task
    assert rid not in runtime.active
    async with async_session_factory() as db:
        row = await db.scalar(select(Round))
        assert [j["state"] for j in row.jobs] == ["failed", "stopped"]
        assert not row.running


async def test_recover_queued(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    await runtime.run_write_locked(runtime.begin(room["id"], api.Send(prompt="未完成")))
    await runtime.recover()
    async with async_session_factory() as db:
        row = await db.scalar(select(Round))
        assert not row.running and all(j["state"] == "stopped" for j in row.jobs)


async def test_protocol():
    models = cli.agy_models("g-4-high\tG (High)\ng-4-low\tG (Low)\nother\t另一个")
    assert len(models) == 2 and models[0]["variants"]["high"] == "g-4-high"
    job = Job({"agent": "antigravity"}, {})
    cli.agy_event(
        job,
        dict(
            event="step_update",
            step_update=dict(
                step_index=4,
                step_type="tool",
                state="DONE",
                tool_info={"name": "read", "output": "内容"},
            ),
        ),
    )
    assert job.data["tools"][0]["output"] == "内容"
    assert cli.agy_event(job, dict(event="result", result=dict(status="SUCCESS", response="结果")))
    job = Job({"agent": "codex"}, {})
    cli.codex_event(job, "item/agentMessage/delta", dict(delta="答", itemId="1"))
    cli.codex_event(
        job, "item/completed", dict(item=dict(type="agentMessage", text="回答", id="1"))
    )
    assert job.data["text"] == "回答"
    cli.codex_event(
        job, "thread/tokenUsage/updated", dict(tokenUsage=dict(last=dict(inputTokens=5)))
    )
    assert job.data["input"] == 5


async def test_approval_and_removal(workspace, monkeypatch):
    from app.services import archive_service

    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    ready = asyncio.Event()

    async def invoke(self, job, prompt):
        ready.set()
        assert await job.approve("执行命令", {"command": "echo"})
        job.delta("已允许")

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="审批", targets=["codex"]))
    run = runtime.active[rid]
    await asyncio.wait_for(ready.wait(), 3)
    await api.answer(rid, api.Answer(id=run.pending()["id"], approved=True))
    await run.task
    assert run.jobs[0]["text"] == "已允许"
    await api.edit(rid, api.Edit(archived=True))
    with pytest.raises(HTTPException):
        await api.send(rid, api.Send(prompt="已归档"))
    await api.edit(rid, api.Edit(archived=False))
    await archive_service.purge(project_ids=[room["project"]], session_ids=[])
    async with async_session_factory() as db:
        assert not await db.get(Room, rid)
        assert not await db.scalar(select(Round))


async def test_close_running_and_queued(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    calls = []
    ready = asyncio.Event()

    async def invoke(self, job, prompt):
        calls.append(job.agent)
        ready.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="执行"))
    await asyncio.wait_for(ready.wait(), 3)
    await runtime.shutdown()
    async with async_session_factory() as db:
        row = await db.scalar(select(Round))
        assert not row.running
        assert [j["state"] for j in row.jobs] == ["stopped", "stopped"]
    assert calls == ["codex"]


async def test_chatcoder_session_isolation(workspace, monkeypatch):
    from app.gateway.ws import manager
    from app.orchestration import engine
    from app.persistence.models.message import Session
    from app.services import session_service, turn_service

    project = await orm_add(Project, path=str(workspace), name="测试")
    model = await orm_add(Model, name="配置模型", source_type="manual", reasoning_efforts=["high"])
    config = api.Create(project=project, members=[api.Member(agent="chatcoder", model=str(model))])
    a, b = await api.create(config), await api.create(config)
    ids = []

    async def start(db, *, turn_id, model_id, reasoning_effort, **kwargs):
        assert model_id == model and reasoning_effort == "high"
        turn = await turn_service.get_turn(db, turn_id)
        sid = turn.session_id
        ids.append(sid)
        await manager.broadcast(
            sid, {"event": "tool.call", "payload": {"tool": "fs_read", "call_key": "1"}}
        )
        await manager.broadcast(
            sid,
            {"event": "tool.result", "payload": {"tool": "fs_read", "call_key": "1", "ok": True}},
        )
        await manager.broadcast(sid, {"event": "token.delta", "payload": {"delta": "收到"}})
        return {"kind": "message"}

    monkeypatch.setattr(engine, "start_turn", start)
    for room in (a, a, b):
        await api.send(room["id"], api.Send(prompt="定向"))
        run = runtime.active[room["id"]]
        await run.task
        assert run.jobs[0]["text"] == "收到"
        assert run.jobs[0]["tools"][0]["state"] == "done"
    assert ids[0] == ids[1] != ids[2]
    assert not manager.room_listeners
    async with async_session_factory() as db:
        assert not await session_service.list_sessions(db, project)
        assert (await db.get(Session, ids[0])).side_kind == "bot"


async def test_in_session_model_switch_reorder_remove_reset_pin_delete(workspace, monkeypatch):
    project = await orm_add(Project, path=str(workspace), name="切换测试")

    async def discover(agent):
        return dict(
            models=[
                dict(id="m1", name="模型一", efforts=["low", "medium"],
                     default="low", window=128000),
                dict(id="m2", name="模型二", efforts=["medium", "high"],
                     default="high", window=200000),
            ]
        )

    monkeypatch.setattr(catalog, "discover", discover)
    room = await api.create(
        api.Create(
            project=project,
            members=[
                api.Member(agent="codex", model="m1", effort="low"),
                api.Member(agent="antigravity", model="m1", effort="medium"),
            ],
        )
    )
    rid = room["id"]

    async def invoke(self, job, prompt):
        job.context = f"{job.agent}-ctx-1"
        job.delta(f"使用 {job.member['model']}({job.member['effort']})")

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="首轮"))
    await runtime.active[rid].task

    # 会话内切换 Codex 模型与思考深度，应保留原有上下文 ID
    edited = await api.edit(
        rid,
        api.Edit(
            update=[api.Member(agent="codex", model="m2", effort="high")],
            pinned=True,
            default_mode="parallel",
        ),
    )
    assert edited["pinned"] is True
    assert edited["default_mode"] == "parallel"
    assert edited["contexts"]["codex"] == "codex-ctx-1"
    codex_m = next(m for m in edited["members"] if m["agent"] == "codex")
    assert codex_m["model"] == "m2" and codex_m["effort"] == "high" and codex_m["window"] == 200000

    # 重排成员顺序
    reordered = await api.edit(rid, api.Edit(order=["antigravity", "codex"]))
    assert [m["agent"] for m in reordered["members"]] == ["antigravity", "codex"]

    # 重置单个成员上下文后再重置全员
    reset_one = await api.edit(rid, api.Edit(reset_contexts=["codex"]))
    assert "codex" not in reset_one["contexts"] and "antigravity" in reset_one["contexts"]
    reset_all = await api.edit(rid, api.Edit(reset_contexts=["*"]))
    assert reset_all["contexts"] == {}

    # 移出一位成员，并校验不能移出最后一位
    removed = await api.edit(rid, api.Edit(remove=["antigravity"]))
    assert [m["agent"] for m in removed["members"]] == ["codex"]
    with pytest.raises(HTTPException):
        await api.edit(rid, api.Edit(remove=["codex"]))

    # 永久删除会话
    assert await api.remove_room(rid) is True
    async with async_session_factory() as db:
        assert not await db.get(Room, rid)
        assert not await db.scalar(select(Round).where(Round.room_id == rid))


async def test_parallel_mode_and_handoff(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    started = set()
    both_started = asyncio.Event()
    prompts = {}

    async def invoke(self, job, prompt):
        prompts[job.agent] = prompt
        started.add(job.agent)
        if len(started) == 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), 3)
        job.delta(f"{job.agent} 独立回复")
        job.add_files([f"{job.agent}.py"])

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    snap = await api.send(rid, api.Send(prompt="并行对比方案", mode="parallel"))
    assert snap["mode"] == "parallel"
    await runtime.active[rid].task
    assert len(started) == 2
    assert "本轮交接" not in prompts["codex"] and "本轮交接" not in prompts["antigravity"]

    async with async_session_factory() as db:
        info = await api.handoff(rid, db=db)
        assert len(info["shared_rounds"]) == 1
        assert info["shared_rounds"][0]["mode"] == "parallel"


async def test_rich_events_thinking_diff_plan_usage():
    # Codex：思考增量 + 文件 diff + 计划 + 详细 token + 上下文压缩
    job = Job({"agent": "codex", "model": "gpt-5", "name": "GPT-5", "effort": "high"}, {})
    cli.codex_event(job, "item/reasoning/summaryTextDelta", dict(delta="先检查配置"))
    cli.codex_event(
        job, "turn/plan/updated", dict(plan=[dict(step="定位根因", status="inProgress")])
    )
    cli.codex_event(
        job,
        "item/completed",
        dict(
            item=dict(
                id="fc-1",
                type="fileChange",
                status="completed",
                changes=[dict(path="src/app.py", kind="update", diff="@@ -1 +1 @@\n-old\n+new")],
            )
        ),
    )
    cli.codex_event(
        job,
        "thread/tokenUsage/updated",
        dict(
            tokenUsage=dict(
                modelContextWindow=200000,
                last=dict(
                    inputTokens=12000, cachedInputTokens=4000, outputTokens=800,
                    reasoningOutputTokens=300,
                ),
                total=dict(inputTokens=25000, outputTokens=1500),
            )
        ),
    )
    cli.codex_event(job, "thread/compacted", {})
    assert "先检查配置" in job.data["thinking"]
    assert job.data["plan"][0] == {"step": "定位根因", "status": "in_progress"}
    assert job.data["tools"][0]["kind"] == "write"
    assert "+new" in job.data["tools"][0]["diff"]
    assert "src/app.py" in job.data["files"]
    assert job.data["cached_input"] == 4000 and job.data["reasoning_output"] == 300
    assert job.data["compacted"] is True

    # Antigravity：思考与 tool_info(arguments/result)
    agy_job = Job({"agent": "antigravity", "model": "g-4", "name": "G4", "effort": "high"}, {})
    cli.agy_event(
        agy_job,
        dict(
            type="step_update",
            step_index=1,
            step_type="tool_execution",
            thinking="分析依赖关系",
            tool_info=dict(
                name="grep_search", arguments={"query": "foo"}, result="hit.py:1", state="DONE"
            ),
            usage=dict(prompt_tokens=3000, completion_tokens=200),
        ),
    )
    assert agy_job.data["thinking"] == "分析依赖关系"
    assert agy_job.data["tools"][0]["kind"] == "search"
    assert agy_job.data["tools"][0]["output"] == "hit.py:1"
    assert agy_job.data["input"] == 3000 and agy_job.data["output"] == 200

    # ChatCoder native_event：thinking.delta + todo.updated + context.compacted
    cc_job = Job({"agent": "chatcoder", "model": "1", "name": "本地", "effort": "medium"}, {})
    cc_job.native_event({"event": "thinking.delta", "payload": {"delta": "排查步骤一"}})
    cc_job.native_event({
        "event": "todo.updated",
        "payload": {"todos": [{"content": "补测", "status": "completed"}]},
    })
    cc_job.native_event({"event": "context.compacted", "payload": {}})
    assert cc_job.data["thinking"] == "排查步骤一"
    assert cc_job.data["plan"] == [{"step": "补测", "status": "completed"}]
    assert cc_job.data["compacted"] is True


async def test_job_file_changes_and_concurrent_stage(workspace):
    from app.services.collaboration.job import close_job

    # 1. 并发工具：第一个完成时保留仍在运行的工具阶段，全部完成才切回「整理结果」
    job = Job({"agent": "codex", "model": "m", "name": "M", "effort": "low"}, {})
    job.tool("t1", "view_file", {"path": "src/a.ts"}, done=False)
    job.tool("t2", "run_command", {"command": "npm test"}, done=False)
    job.tool("t1", "view_file", output="ok", done=True)
    assert job.data["stage"] == "run_command"
    job.tool("t2", "run_command", output="ok", done=True)
    assert job.data["stage"] == "整理结果"

    # 2. 写文件期间未结算 file_changes；仅在成员 done 态才固化统计与补丁，并拒绝越界路径
    patch_a1 = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+line2"
    patch_a2 = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n new\n-line2\n+line2_v2"
    patch_b = (
        "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n"
        "+export const x = 1;\n+export const y = 2;"
    )
    job.tool(
        "e1", "edit_file", {"path": "src/a.ts"},
        done=True, kind="write", path="src/a.ts", diff=patch_a1,
    )
    job.tool(
        "e2", "edit_file", {"path": "src/a.ts"},
        done=True, kind="write", path="src/a.ts", diff=patch_a2,
    )
    job.tool(
        "e3", "write_file", {"path": "src/new.ts"},
        done=True, kind="write", path="src/new.ts", diff=patch_b,
    )
    job.add_files(["../secret.txt"])
    assert "file_changes" not in job.data

    close_job(job.data, "done", cwd=str(workspace))
    by_path = {item["path"]: item for item in job.data["file_changes"]}
    assert set(by_path) == {"src/a.ts", "src/new.ts"}
    assert by_path["src/a.ts"]["additions"] == 3 and by_path["src/a.ts"]["deletions"] == 2
    assert "patch" not in by_path["src/a.ts"]
    assert by_path["src/new.ts"]["action"] == "added"
    assert by_path["src/new.ts"]["additions"] == 2 and by_path["src/new.ts"]["deletions"] == 0
    assert by_path["src/new.ts"]["patch"] == patch_b

    # 3. 失败成员不生成 file_changes
    failed_job = Job({"agent": "antigravity", "model": "m", "name": "M", "effort": "low"}, {})
    failed_job.tool(
        "w1", "write_file", {"path": "src/x.ts"},
        done=True, kind="write", path="src/x.ts", diff=patch_b,
    )
    close_job(failed_job.data, "failed", cwd=str(workspace))
    assert "file_changes" not in failed_job.data

    # 4. ChatCoder native_event 保留 tool.result 的 change_stat 并结算行数
    cc = Job({"agent": "chatcoder", "model": "1", "name": "本地", "effort": "medium"}, {})
    cc.native_event({
        "event": "tool.call",
        "payload": {"tool": "editor_apply_diff", "call_key": "k1", "args": {"path": "src/c.ts"}},
    })
    cc.native_event({
        "event": "tool.result",
        "payload": {
            "tool": "editor_apply_diff",
            "call_key": "k1",
            "ok": True,
            "change_stat": {"path": "src/c.ts", "additions": 7, "deletions": 3},
        },
    })
    stat = cc.data["tools"][0]["change_stat"]
    assert stat == {"path": "src/c.ts", "additions": 7, "deletions": 3}
    close_job(cc.data, "done", cwd=str(workspace))
    assert cc.data["file_changes"] == [
        {"path": "src/c.ts", "action": "modified", "additions": 7, "deletions": 3}
    ]


async def test_relay_emits_per_agent_changes_and_monotonic_rev(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    seen_snapshots = []
    orig_push = runtime.push_room

    def capture(room_id, event):
        if room_id == rid and event.get("event") == "round.snapshot":
            seen_snapshots.append(event["payload"])
        orig_push(room_id, event)

    monkeypatch.setattr(runtime, "push_room", capture)
    second_started = asyncio.Event()
    release_second = asyncio.Event()

    async def invoke(self, job, prompt):
        if job.agent == "codex":
            patch = "--- a/src/one.ts\n+++ b/src/one.ts\n@@ -1 +1 @@\n-a\n+b"
            job.tool(
                "w1", "edit_file", {"path": "src/one.ts"},
                done=True, kind="write", path="src/one.ts", diff=patch,
            )
            job.delta("codex 完成")
        else:
            second_started.set()
            await release_second.wait()
            job.delta("agy 完成")

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="接力测试"))
    run = runtime.active[rid]
    await asyncio.wait_for(second_started.wait(), 3)
    # 此时 codex 已完成、antigravity 仍在运行：codex 已拥有 file_changes，antigravity 尚未拥有
    mid = run.snapshot()
    assert run.snapshot()["rev"] > mid["rev"]
    assert mid["jobs"][0]["state"] == "done" and len(mid["jobs"][0]["file_changes"]) == 1
    assert mid["jobs"][1]["state"] == "running" and "file_changes" not in mid["jobs"][1]
    release_second.set()
    await run.task
    revs = [s["rev"] for s in seen_snapshots if "rev" in s]
    assert revs == sorted(revs) and revs[-1] > 0


async def test_native_changes_only_keep_net_edits():
    from app.services.collaboration.job import close_job

    for changes in ([], [{"path": "keep.ts", "action": "added", "additions": 1, "deletions": 0}]):
        job = Job({"agent": "chatcoder"}, {})
        job.tool("edit", "edit_file", {"path": "undone.ts"}, done=True)
        job.tool("new", "edit_file", {"path": "keep.ts"}, done=True)
        close_job(job.data, "done", "D:/Demo", native_changes=changes)
        assert job.data["file_changes"] == changes
        assert job.data["files"] == [item["path"] for item in changes]
        close_job(job.data, "stopped")
        assert "file_changes" not in job.data


async def test_codex_multi_file_diff_preserves_context_and_path_aliases():
    from app.services.collaboration.job import close_job

    job = Job({"agent": "codex"}, {})
    cli.codex_event(job, "item/completed", {"item": {
        "id": "fc-2", "type": "fileChange", "status": "completed",
        "changes": [
            {"path": "D:/Demo/src/Main.ts", "kind": "update",
             "diff": "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,2 +1,2 @@\n--- old\n+new\n \n"},
            {"path": "/D:/Demo/src/other.ts", "kind": {"type": "add"},
             "diff": "@@ -0,0 +1 @@\n+second"},
        ],
    }})
    close_job(job.data, "done", "D:/Demo")
    first, second = job.data["file_changes"]
    assert first["path"].lower() == "src/main.ts" and first["patch"].endswith("\n ")
    assert first["additions"] == first["deletions"] == 1
    assert second["path"] == "src/other.ts" and second["action"] == "added"
    assert second["additions"] == 1 and second["deletions"] == 0


async def test_parallel_pushes_only_finished_member_changes(workspace, monkeypatch):
    room, _ = await setup_room(workspace, monkeypatch)
    rid = room["id"]
    writing = asyncio.Event()
    finished = asyncio.Event()
    release = asyncio.Event()
    frames = []

    def capture(room_id, event):
        if room_id != rid or event["event"] != "round.snapshot":
            return
        frame = event["payload"]
        frames.append(frame)
        if frame["jobs"][0]["state"] == "done":
            finished.set()

    async def invoke(self, job, prompt):
        job.tool("edit", "edit_file", {"path": job.agent + ".ts"}, done=True)
        if job.agent == "antigravity":
            writing.set()
            await release.wait()
            raise cli.AgentError("没有完成")
        await writing.wait()
        job.delta("检查完成")

    monkeypatch.setitem(runtime.room_sockets, rid, {object()})
    monkeypatch.setattr(runtime, "push_room", capture)
    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    await api.send(rid, api.Send(prompt="并行检查", mode="parallel"))
    run = runtime.active[rid]
    try:
        await asyncio.wait_for(finished.wait(), 3)
        first, second = frames[-1]["jobs"]
        assert first["file_changes"] == [{"path": "codex.ts", "action": "modified"}]
        assert second["state"] == "running" and "file_changes" not in second
    finally:
        release.set()
        await run.task
    assert frames[-1]["jobs"][1]["state"] == "failed"
    assert all("file_changes" not in j for f in frames for j in f["jobs"] if j["state"] != "done")
    assert all(a["rev"] < b["rev"] for a, b in zip(frames, frames[1:], strict=False))
    async with async_session_factory() as db:
        row = await db.get(Round, run.row_id)
        assert row.jobs == frames[-1]["jobs"]


async def test_large_diff_counts_files_beyond_preview_without_partial_patch():
    from app.services.collaboration.job import close_job

    job = Job({"agent": "codex"}, {}, cwd="D:/Demo")
    patch = (
        "--- /dev/null\n+++ b/D:/Demo/big.ts\n@@ -0,0 +1,1000 @@\n"
        + "+long line\n" * 1000
        + "--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed"
    )
    job.tool("big", "apply_patch", {"path": "big.ts"}, done=True, diff=patch)
    assert "old.ts" not in job.data["tools"][0]["diff"]
    close_job(job.data, "done", "D:/Demo")
    assert job.data["file_changes"] == [
        {"path": "big.ts", "action": "added", "additions": 1000, "deletions": 0},
        {"path": "old.ts", "action": "deleted", "additions": 0, "deletions": 1},
    ]


