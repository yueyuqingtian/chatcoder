import asyncio
from contextlib import suppress

import pytest

from app.gateway.routers import collaboration as api
from app.gateway.ws import manager
from app.orchestration import engine
from app.orchestration.agent_loop import _anext_with_cancel, _poll_cancel_or_wake
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.collaboration import Round
from app.persistence.models.model_reg import Model
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.services import turn_service
from app.services.collaboration import runtime


@pytest.mark.asyncio
@pytest.mark.parametrize("model_stream", [True, False])
async def test_cancelled_parent_does_not_leave_model_or_tool_running(model_stream):
    started = asyncio.Event()
    released = asyncio.Event()
    cancel = asyncio.Event()
    worker = None

    async def wait():
        nonlocal worker
        worker = asyncio.current_task()
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            released.set()

    async def consume():
        if model_stream:
            async def stream():
                await wait()
                yield {}
            async for _ in _anext_with_cancel(stream(), cancel):
                pass
        else:
            await _poll_cancel_or_wake(asyncio.create_task(wait()), cancel)

    task = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert released.is_set()
    finally:
        cancel.set()
        if worker is not None and not worker.done():
            worker.cancel()
            with suppress(asyncio.CancelledError):
                await worker


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["relay", "orchestrated"])
async def test_native_stop_cancels_only_selected_room_and_preserves_queue(workspace, monkeypatch, mode):
    model = await orm_add(Model, name="native-stop-test", source_type="manual")
    project = await orm_add(Project, path=str(workspace), name="native-stop-test")
    choice = api.Member(agent="chatcoder", model=str(model))
    a = await api.create(api.Create(project=project, members=[choice], default_mode=mode))
    b = await api.create(api.Create(project=project, members=[choice]))
    started = asyncio.Queue()
    finish = asyncio.Event()
    stopped = []

    async def start(db, *, turn_id, stop_event=None, **_):
        turn = await turn_service.get_turn(db, turn_id)
        sid = turn.session_id
        await manager.broadcast(sid, {
            "event": "tool.call", "payload": {"tool": "terminal_exec", "call_key": "1"}
        })
        await started.put((turn_id, sid, stop_event))
        try:
            await finish.wait()
        except asyncio.CancelledError:
            assert stop_event is not None and stop_event.is_set()
            raise
        await manager.broadcast(sid, {"event": "token.delta", "payload": {"delta": "finished"}})
        return {"kind": "message"}

    async def cleanup(sid):
        stopped.append(sid)

    monkeypatch.setattr(engine, "start_turn", start)
    monkeypatch.setattr(engine, "stop_session_execution", cleanup)
    try:
        first = await api.send(a["id"], api.Send(prompt="stop only this room"))
        turn_a, sid_a, signal_a = await asyncio.wait_for(started.get(), timeout=3)
        run_a = runtime.active[a["id"]]
        await api.queue_send(a["id"], api.Send(prompt="keep this queued"))
        await api.send(b["id"], api.Send(prompt="keep running"))
        _, _, signal_b = await asyncio.wait_for(started.get(), timeout=3)
        run_b = runtime.active[b["id"]]

        await api.stop(a["id"], round_id=first["id"] + 1)
        assert not run_a.stopping
        await api.stop(a["id"], round_id=first["id"])
        await api.stop(a["id"], round_id=first["id"])
        await asyncio.wait_for(asyncio.shield(run_a.task), timeout=3)
        assert signal_a.is_set() and not signal_b.is_set()
        assert stopped == [sid_a]
        assert sid_a not in manager.room_listeners
        assert a["id"] not in runtime.active and not run_b.task.done()
        assert [q["prompt"] for q in runtime.queue_info(a["id"])] == ["keep this queued"]
        async with async_session_factory() as db:
            saved = await db.get(Round, first["id"])
            assert not saved.running and saved.jobs[0]["state"] == "stopped"
            assert saved.jobs[0]["tools"][0]["state"] == "stopped"
            assert (await db.get(Turn, turn_a)).status == "interrupted"
    finally:
        finish.set()
        await runtime.shutdown()
        runtime.clear_queue(a["id"])


@pytest.mark.asyncio
async def test_native_stop_during_turn_creation_does_not_leave_running_turn(workspace, monkeypatch):
    model = await orm_add(Model, name="bootstrap-test", source_type="manual")
    project = await orm_add(Project, path=str(workspace), name="bootstrap-test")
    room = await api.create(api.Create(project=project, members=[api.Member(agent="chatcoder", model=str(model))]))
    create = turn_service.create_turn
    created_turn = asyncio.Queue()
    can_finish_setup = asyncio.Event()

    async def create_turn(*args, **kwargs):
        turn_id = await create(*args, **kwargs)
        await created_turn.put(turn_id)
        await can_finish_setup.wait()
        return turn_id

    async def unexpected_start(*args, **kwargs):
        pytest.fail("model must not start after stop during database setup")

    monkeypatch.setattr(turn_service, "create_turn", create_turn)
    monkeypatch.setattr(engine, "start_turn", unexpected_start)
    await api.send(room["id"], api.Send(prompt="stop at the database boundary"))
    run = runtime.active[room["id"]]
    try:
        turn_id = await asyncio.wait_for(created_turn.get(), timeout=3)
        await api.stop(room["id"])
        can_finish_setup.set()
        await asyncio.wait_for(asyncio.shield(run.task), timeout=3)
        async with async_session_factory() as db:
            assert (await db.get(Turn, turn_id)).status == "interrupted"
        assert run.jobs[0]["state"] == "stopped"
    finally:
        can_finish_setup.set()
        await runtime.shutdown()


@pytest.mark.asyncio
async def test_foreground_command_cancellation_reaps_owned_process(workspace, monkeypatch):
    import sys

    from app.orchestration.tools import terminal
    from app.orchestration.tools.base import ToolContext

    # Use a dedicated test process, never an actual application or user command.
    launched = asyncio.Event()
    kill = terminal.kill_process_tree
    reaped = []
    spawn = asyncio.create_subprocess_exec

    async def spawn_test_process(*args, **kwargs):
        if args[0] != "isolated_test_shell":
            return await spawn(*args, **kwargs)
        return await spawn(
            sys.executable, "-u", "-c", "import time; print('ready'); time.sleep(20)",
            **kwargs,
        )

    async def reap(proc):
        await kill(proc, timeout=3)
        reaped.append(proc.returncode)

    async def on_output(text):
        if "ready" in text:
            launched.set()

    monkeypatch.setattr(terminal, "shell_kind", lambda: "pwsh")
    monkeypatch.setattr(terminal, "resolve_shell", lambda: "isolated_test_shell")
    monkeypatch.setattr(terminal, "kill_process_tree", reap)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn_test_process)
    ctx = ToolContext(
        workspace_root=str(workspace), session_id=10, task_id=1,
        agent_id=1, agent_name="test", on_tool_output=on_output,
    )
    task = asyncio.create_task(terminal.TerminalExecTool().run({"command": "echo ready"}, ctx))
    try:
        await asyncio.wait_for(launched.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
        assert len(reaped) == 1 and reaped[0] is not None
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
