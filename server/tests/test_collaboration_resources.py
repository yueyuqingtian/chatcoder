"""附件模型侧真实磁盘路径、显示侧最小载荷、定向扩展与连接器协议。所有模型和服务端点均为离线替身。"""

import asyncio
import base64
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.core.config import settings
from app.gateway.routers import collaboration as api
from app.gateway.routers import turns, upload
from app.gateway.schemas import TurnCreate, TurnInjectBody
from app.orchestration import agent_loop, context_manager, engine
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import Room
from app.persistence.models.message import Message, Session
from app.persistence.models.model_reg import Model
from app.persistence.models.project import Project
from app.persistence.models.skill import McpServer, Skill
from app.services import session_service, turn_service
from app.services.collaboration import agy_acp, cli, resources, runtime

pytestmark = pytest.mark.asyncio


@pytest.fixture
def staged(workspace, monkeypatch):
    folder = workspace.parent / "执行主机 uploads"
    monkeypatch.setattr(settings, "uploads_dir", str(folder))
    info = upload._store_upload("原始文件 12.zip", b"test")
    return info, folder / info["path"]


async def room_for(workspace, agents):
    project = await orm_add(Project, path=str(workspace), name="项目")
    members = [dict(agent=a, model=m, effort="") for a, m in agents]
    return await orm_add(Room, project_id=project, members=members, title="验证", updated=123456789)


async def test_collaboration_file_binding_and_handoff(workspace, staged, monkeypatch):
    info, path = staged
    local = workspace / "测试空格.ts"
    local.write_text("test", encoding="utf-8")
    rid = await room_for(workspace, [("codex", "sample"), ("antigravity", "sample")])
    await orm_add(Skill, name="layout", content="布局核验说明")
    await orm_add(McpServer, name="docs", transport="http", url="https://example.org/mcp")
    captured = []

    async def invoke(self, job, prompt):
        captured.append((job.agent, prompt, getattr(job, "external_mcp", [])))
        job.context = "isolated"
        job.delta("完成")

    monkeypatch.setattr(runtime.Run, "invoke", invoke)
    body = api.Send(
        prompt="请查看所选文件。",
        targets=["codex"],
        attachments=[dict(file_id=info["file_id"], filename=info["filename"])],
        project_paths=[local.name],
        extensions=[
            dict(kind=k, name=n, agents=["codex"])
            for k, n in [("skill", "layout"), ("mcp", "docs")]
        ],
    )
    snap = await api.send(rid, body)
    await runtime.active[rid].task
    assert str(path) in captured[0][1] and str(local) in captured[0][1]
    assert "布局核验说明" in captured[0][1]
    assert captured[0][2][0]["url"] == "https://example.org/mcp"
    assert snap["prompt"] == body.prompt
    assert snap["resources"]["attachments"] == [info]
    assert all(
        value not in str(snap["resources"])
        for value in (str(path.parent), "布局核验说明", "example.org")
    )
    async with async_session_factory() as db:
        page = await api.history(rid, db=db, limit=1)
        assert page["rounds"][0]["resources"] == snap["resources"]
    await api.send(rid, api.Send(prompt="全部"))
    await runtime.active[rid].task
    assert captured[2][0] == "antigravity"
    assert all(
        str(path) not in note and "布局核验说明" not in note and not urls
        for _, note, urls in captured[1:]
    )
    assert await session_service.remove_orphan_uploads({info["file_id"]}) == 0
    assert path.exists()
    assert await api.remove_room(rid)
    assert not path.exists()


async def test_collaboration_unsafe_or_stale_selections_rejected(workspace, staged):
    info, _ = staged
    rid = await room_for(workspace, [("codex", "sample"), ("antigravity", "sample")])
    await orm_add(Skill, name="old", content="no", is_active=False)
    await orm_add(Skill, name="active", content="safe")
    await orm_add(
        McpServer,
        name="private",
        transport="sse",
        url="https://example.org/sse?token=test",
        tools=[{"name": "a"}],
    )
    await orm_add(
        McpServer,
        name="process",
        command="not-executable",
        transport="stdio",
        env={"HIDDEN": "do-not-share"},
    )
    async with async_session_factory() as db:
        catalog = await api.resources(db)
    assert (
        "do-not-share" not in str(catalog)
        and "token=test" not in str(catalog)
        and "old" not in str(catalog)
    )
    assert all("codex" not in item["agents"] for item in catalog if item["kind"] == "mcp")
    with pytest.raises(ValidationError):
        api.Send(prompt="测试", attachments=[info])
    cases = [
        dict(attachments=[{"file_id": info["file_id"], "filename": "../out"}]),
        dict(attachments=[{"file_id": info["file_id"], "filename": "wrong.zip"}]),
        dict(project_paths=["../out"]),
        dict(project_paths=[str(workspace.parent)]),
        dict(project_paths=["missing"]),
        dict(extensions=[dict(name="old", kind="skill", agents=["codex"])]),
        dict(extensions=[dict(name="active", kind="skill", agents=["antigravity"])]),
        dict(extensions=[dict(name="private", kind="mcp", agents=["codex"])]),
        dict(extensions=[dict(name="process", kind="mcp", agents=["codex"])]),
    ]
    for case in cases:
        with pytest.raises(HTTPException) as err:
            await api.send(rid, api.Send(prompt="测试", targets=["codex"], **case))
        assert err.value.status_code == 422 and rid not in runtime.active


async def test_regular_initial_queue_and_immediate_file_only(workspace, staged, monkeypatch):
    info, path = staged
    spoofed = {**info, "path": "C:/browser-local/fake.zip", "type": "image", "url": "about:blank"}
    project = await orm_add(Project, path=str(workspace), name="项目")
    sid = await orm_add(Session, project_id=project, title="会话")
    admitted = []

    async def start(db, **kw):
        admitted.append(kw["attachments"])

    monkeypatch.setattr(engine, "start_turn", start)
    async with async_session_factory() as db:
        for text in ("", "出队后常规发送"):
            result = await turns.create_turn(
                TurnCreate(session_id=sid, content=text, attachments=[spoofed]), db=db
            )
            await engine._turn_tasks.pop(result.id)
            assert admitted[-1] == [info]
            msg = await db.get(Message, result.user_message_id)
            assert msg.content["attachments"] == [info]
        bundle = await context_manager.build_main_context(
            db,
            agent=NS(id=1, model_id=None, name="main"),
            session=await db.get(Session, sid),
            project=await db.get(Project, project),
            turn=await turn_service.get_turn(db, result.id),
            user_message="",
            attachments=admitted[-1],
        )
        assert str(path) in "\n".join(bundle.turn_parts)
        monkeypatch.setattr(engine, "running_turn_id", lambda _: result.id)
        queued = []
        monkeypatch.setattr(
            engine, "inject_input", lambda _, payload: queued.append(payload) or True
        )
        await turns.inject_turn_input(
            result.id, TurnInjectBody(content="", attachments=[spoofed]), db=db
        )
        assert queued[0]["attachments"] == [info]
        text, suffix, blocks = await agent_loop._injected_content(queued[0], False)
        assert not text and not blocks and str(path) in suffix and "browser-local" not in suffix
        with pytest.raises(HTTPException):
            await turns.inject_turn_input(
                result.id,
                TurnInjectBody(content="", attachments=[dict(info, filename="lost.zip")]),
                db=db,
            )


async def test_native_upload_and_refs(workspace, staged, monkeypatch):
    from app.gateway.ws import manager

    info, path = staged
    model = await orm_add(Model, name="测试模型", source_type="manual")
    rid = await room_for(workspace, [("chatcoder", str(model))])
    await orm_add(Skill, name="sample", content="本地说明")
    await orm_add(McpServer, name="local", tools=[{"name": "demo"}], transport="stdio")
    captured = []

    async def start(db, *, turn_id, attachments, **kw):
        turn = await turn_service.get_turn(db, turn_id)
        message = await db.get(Message, turn.user_message_id)
        captured.append((attachments, message.content))
        await manager.broadcast(
            turn.session_id, {"event": "token.delta", "payload": {"delta": "收到"}}
        )
        return {"kind": "message"}

    monkeypatch.setattr(engine, "start_turn", start)
    await api.send(
        rid,
        api.Send(
            prompt="查看文件",
            attachments=[dict(file_id=info["file_id"], filename=info["filename"])],
            extensions=[
                dict(kind=k, name=n, agents=["chatcoder"])
                for k, n in [("skill", "sample"), ("mcp", "local")]
            ],
        ),
    )
    await runtime.active[rid].task
    assert captured[0][0] == [info]
    assert captured[0][1]["attachments"] == [info]
    assert [r["value"] for r in captured[0][1]["refs"]] == ["sample", "local"]
    assert str(path) not in captured[0][1]["text"]


async def test_mcp_protocol_no_global_config_or_silent_fallback(workspace, monkeypatch):
    server = {
        "name": "chatcoder_sample",
        "url": "https://example.org/mcp",
        "type": "http",
        "headers": [],
    }
    job = NS(external_mcp=[server], context=None, member={"model": "test"}, data={})
    client = agy_acp.Client(None, job)
    monkeypatch.setattr(agy_acp, "_configure", AsyncMock())
    calls = []
    supported = False

    async def request(method, **params):
        calls.append((method, params))
        if method == "initialize":
            return {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "mcpCapabilities": {"http": supported},
                    "sessionCapabilities": {"resume": {}},
                },
            }
        return {"sessionId": "session"}

    monkeypatch.setattr(client, "request", request)
    with pytest.raises(cli.AgentError):
        await client.prepare(workspace)
    supported = True
    for method in ("session/new", "session/resume"):
        await client.prepare(workspace)
        assert calls[-1][0] == method and calls[-1][1]["mcpServers"] == [server]
        job.context = "session"

    @asynccontextmanager
    async def fake_process(agent, args, cwd):
        calls.append((agent, args))
        raise cli.AgentError("offline")
        yield

    monkeypatch.setattr(cli, "process", fake_process)
    with pytest.raises(cli.AgentError, match="offline"):
        await cli.run_codex(job, workspace, "example")
    assert 'mcp_servers.chatcoder_sample.url="https://example.org/mcp"' in calls[-1][1]
    assert "mcp_servers.chatcoder_sample.required=true" in calls[-1][1]
    monkeypatch.setattr(agy_acp, "run", AsyncMock(return_value=False))
    with pytest.raises(cli.AgentError, match="MCP"):
        await cli.run_antigravity(job, workspace, "example")


async def test_multimodal_attachments_visible_to_codex_and_antigravity(workspace, monkeypatch):
    """plan-20261213-collab-queue-attachments：验证图片、音频与文档对各引擎原生可见。"""
    uploads = workspace.parent / "multimodal_uploads"
    monkeypatch.setattr(settings, "uploads_dir", str(uploads))

    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    avif_bytes = b"\x00\x00\x00\x1cftypavif" + b"\x00" * 16
    svg_text = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'
    note_text = "重要需求：确保粘贴的图片和文档对协作引擎可见"
    mp3_bytes = b"ID3" + b"\x00" * 24

    png_info = upload._store_upload("screen.png", png_bytes)
    avif_info = upload._store_upload("photo.avif", avif_bytes)
    svg_info = upload._store_upload("vector.svg", svg_text.encode())
    txt_info = upload._store_upload("notes.txt", note_text.encode())
    mp3_info = upload._store_upload("voice.mp3", mp3_bytes)
    png_path = uploads / png_info["path"]
    avif_path = uploads / avif_info["path"]
    mp3_path = uploads / mp3_info["path"]
    assert avif_info["type"] == "image"
    assert avif_info["mime_type"] == "image/avif"

    proj_img = workspace / "docs" / "diagram.png"
    proj_img.parent.mkdir(parents=True, exist_ok=True)
    proj_img.write_bytes(png_bytes)

    rid = await room_for(workspace, [("codex", "sample"), ("antigravity", "sample")])
    captured_jobs = {}

    async def fake_codex(job, cwd, prompt):
        captured_jobs["codex"] = (job, prompt)
        job.message("codex ok")

    async def fake_agy(job, cwd, prompt):
        captured_jobs["antigravity"] = (job, prompt)
        job.message("agy ok")

    monkeypatch.setattr(runtime.cli, "run_codex", fake_codex)
    monkeypatch.setattr(runtime.cli, "run_antigravity", fake_agy)

    body = api.Send(
        prompt="请查看图片、音频和说明文档",
        attachments=[
            {"file_id": x["file_id"], "filename": x["filename"]}
            for x in (png_info, avif_info, svg_info, txt_info, mp3_info)
        ],
        project_paths=["docs/diagram.png"],
    )
    snap = await api.send(rid, body)
    # 公开快照只保留上传元信息，不泄露宿主机目录或大段正文摘录。
    assert str(uploads) not in str(snap["resources"])
    assert note_text not in str(snap["resources"])
    await runtime.active[rid].task

    # 1) Codex turn/start.input：原生 localImage（排除 SVG）+ localAudio + 文本摘录
    codex_job, codex_prompt = captured_jobs["codex"]
    codex_items = cli.codex_turn_input(codex_job, codex_prompt)
    assert codex_items[0]["type"] == "text"
    assert note_text in codex_items[0]["text"]
    assert "<circle" in codex_items[0]["text"]
    local_images = [i["path"] for i in codex_items if i["type"] == "localImage"]
    assert {str(png_path.resolve()), str(avif_path.resolve()), str(proj_img.resolve())} == {
        str(Path(p).resolve()) for p in local_images
    }
    assert not any(p.endswith(".svg") for p in local_images)
    local_audios = [i["path"] for i in codex_items if i["type"] == "localAudio"]
    assert [str(Path(p).resolve()) for p in local_audios] == [str(mp3_path.resolve())]

    # 2) Antigravity ACP：原生 image/audio base64 块 + embeddedContext resource（不重复拼正文）
    agy_job, agy_prompt = captured_jobs["antigravity"]
    acp_blocks = agy_acp.acp_prompt_blocks(
        agy_job,
        agy_prompt,
        {"image": True, "audio": True, "embeddedContext": True},
    )
    assert acp_blocks[0]["type"] == "text"
    assert note_text not in acp_blocks[0]["text"]
    img_blocks = [b for b in acp_blocks if b["type"] == "image"]
    assert len(img_blocks) == 3
    assert {b["mimeType"] for b in img_blocks} == {"image/png", "image/avif"}
    assert base64.b64decode(img_blocks[0]["data"]) == png_bytes
    aud_blocks = [b for b in acp_blocks if b["type"] == "audio"]
    assert len(aud_blocks) == 1 and aud_blocks[0]["mimeType"] == "audio/mpeg"
    assert base64.b64decode(aud_blocks[0]["data"]) == mp3_bytes
    res_blocks = [b["resource"] for b in acp_blocks if b["type"] == "resource"]
    assert any(note_text in r["text"] for r in res_blocks)
    assert any("<circle" in r["text"] for r in res_blocks)

    # 3) ACP 无多模态能力时自动回退为文本摘录；--add-dir 仅限本轮文件子目录，不暴露上传根目录
    fallback_blocks = agy_acp.acp_prompt_blocks(
        agy_job, agy_prompt, {"image": False, "audio": False, "embeddedContext": False}
    )
    assert len(fallback_blocks) == 1 and note_text in fallback_blocks[0]["text"]
    dirs = resources.upload_dirs(agy_job)
    assert str(uploads.resolve()) not in dirs
    assert str(png_path.parent.resolve()) in dirs

    # 4) ChatCoder 内联图片块排除 SVG，避免视觉接口报 400
    blocks, notes = context_manager._load_inline_image_blocks([png_info, svg_info])
    assert len(blocks) == 1 and any("SVG" in n for n in notes)


async def test_collaboration_queue_drain_stop_and_flush(workspace, monkeypatch):
    """plan-20261213-collab-queue-attachments：验证执行中排队、自动出队、普通停止保留队列与插队。"""
    uploads = workspace.parent / "queue_uploads"
    monkeypatch.setattr(settings, "uploads_dir", str(uploads))
    img_info = upload._store_upload("queued.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
    rid = await room_for(workspace, [("codex", "sample"), ("antigravity", "sample")])

    gates: list[asyncio.Event] = []
    seen_runs: list[tuple[str, str, list[str]]] = []

    async def fake_run(job, cwd, prompt):
        gate = asyncio.Event()
        gates.append(gate)
        att_names = [f["filename"] for f in getattr(job, "uploaded_files", [])]
        seen_runs.append((job.agent, prompt, att_names))
        await gate.wait()
        job.message(f"{job.agent} 完成")

    monkeypatch.setattr(runtime.cli, "run_codex", fake_run)
    monkeypatch.setattr(runtime.cli, "run_antigravity", fake_run)

    # 1) 空闲态调用 /queue 直接启动执行，返回 queued=False
    first = await api.queue_send(rid, api.Send(prompt="第一轮任务", targets=["codex"]))
    assert first["queued"] is False
    for _ in range(100):
        if gates:
            break
        await asyncio.sleep(0.01)

    # 2) 运行中调用 /queue（含无效附件应返回 422）
    with pytest.raises(HTTPException) as bad:
        await api.queue_send(
            rid,
            api.Send(
                prompt="坏附件",
                attachments=[{"file_id": "1" * 16, "filename": "missing.png"}],
            ),
        )
    assert bad.value.status_code == 422

    # 3) 运行中排队两条消息（第一条带图片与并行模式）
    q1 = await api.queue_send(
        rid,
        api.Send(
            prompt="排队任务一",
            targets=["codex", "antigravity"],
            mode="parallel",
            attachments=[{"file_id": img_info["file_id"], "filename": img_info["filename"]}],
        ),
    )
    assert q1["queued"] is True and len(q1["queue"]) == 1
    q2 = await api.queue_send(rid, api.Send(prompt="排队任务二", targets=["codex"]))
    assert q2["queued"] is True and len(q2["queue"]) == 2
    assert img_info["file_id"] in runtime.queued_attachment_ids(rid)

    # 房间详情与列表均暴露队列信息
    async with async_session_factory() as db:
        hist = await api.history(rid, limit=20, db=db)
        assert len(hist["queue"]) == 2
        rooms_list = await api.rooms(db=db)
        assert next(r for r in rooms_list if r["id"] == rid)["queued"] == 2

    # 移除排队任务二
    rem = await api.queue_remove(rid, q2["item"]["id"])
    assert rem["removed"] is True and len(rem["queue"]) == 1

    # 4) 第一轮正常结束 -> 自动拉起排队任务一（携带图片与并行双成员）
    gates[0].set()
    for _ in range(100):
        if len(seen_runs) >= 3:
            break
        await asyncio.sleep(0.02)
    assert len(seen_runs) == 3
    assert seen_runs[1][2] == ["queued.png"] and seen_runs[2][2] == ["queued.png"]
    assert runtime.queue_info(rid) == []

    # 5) 再次排队两条，普通停止当前轮次 -> 队列保持完整不丢失
    qa = await api.queue_send(rid, api.Send(prompt="保留任务 A", targets=["codex"]))
    qb = await api.queue_send(rid, api.Send(prompt="插队任务 B", targets=["codex"]))
    assert qa["queued"] is True and qb["queued"] is True
    await api.stop(rid)
    for _ in range(100):
        if rid not in runtime.active:
            break
        await asyncio.sleep(0.02)
    assert [x["prompt"] for x in runtime.queue_info(rid)] == ["保留任务 A", "插队任务 B"]

    # 6) 空闲状态下对任务 B 点击立即发送 -> 优先启动任务 B，任务 A 仍在队列
    flushed = await api.queue_flush(rid, qb["item"]["id"])
    assert flushed["started"] is True
    for _ in range(100):
        if len(seen_runs) >= 4:
            break
        await asyncio.sleep(0.02)
    assert "插队任务 B" in seen_runs[3][1]
    assert [x["prompt"] for x in runtime.queue_info(rid)] == ["保留任务 A"]

    # 7) 运行中再排队任务 C 并对 C 插队 -> 停止任务 B 并立即拉起任务 C
    qc = await api.queue_send(rid, api.Send(prompt="运行中插队 C", targets=["codex"]))
    flushed2 = await api.queue_flush(rid, qc["item"]["id"])
    assert flushed2["flushing"] is True
    for _ in range(100):
        if len(seen_runs) >= 5:
            break
        await asyncio.sleep(0.02)
    assert "运行中插队 C" in seen_runs[4][1]

    # 清理收尾
    await api.stop(rid)
    for _ in range(100):
        if rid not in runtime.active:
            break
        await asyncio.sleep(0.02)
    runtime.clear_queue(rid)
