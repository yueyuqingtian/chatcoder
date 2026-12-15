from types import SimpleNamespace

import pytest

from app.services.collaboration import runtime


@pytest.mark.asyncio
async def test_sidebar_projects_actual_round_mode_and_notifies_actor_changes(tmp_path, monkeypatch):
    members = [
        dict(agent="codex", model="c", name="codex", effort="low"),
        dict(agent="antigravity", model="a", name="antigravity", effort="low"),
        dict(agent="chatcoder", model="m", name="chatcoder", effort="low"),
    ]
    room = SimpleNamespace(
        id=971, project_id=8, updated=1, title="Sidebar", archived=False,
        default_mode="relay", contexts={}, members=members,
    )
    run = runtime.Run(room, str(tmp_path), "test", members[:2], [], mode="parallel")
    run.row_id = 1002
    monkeypatch.setitem(runtime.active, room.id, run)
    emitted = []
    monkeypatch.setattr(runtime, "push_global", emitted.append)

    def sidebar_events():
        assert all(event == {"event": "rooms.changed", "payload": {"room_id": room.id}} for event in emitted)
        return len(emitted)

    projection = runtime.room_info(room)
    assert projection["default_mode"] == "relay"
    assert projection["active_mode"] == "parallel"
    assert projection["active_targets"] == ["codex", "antigravity"]
    assert projection["active"] == []

    run.jobs[0].update(state="running", stage="连接")
    run._flush_now()
    assert sidebar_events() == 1
    assert [j["agent"] for j in runtime.room_info(room)["active"]] == ["codex"]

    run.jobs[0]["stage"] = "读取"
    run._flush_now()
    assert sidebar_events() == 1  # per-token updates do not force a global reload

    run.jobs[1]["state"] = "running"
    run._flush_now()
    assert sidebar_events() == 2
    assert [j["agent"] for j in runtime.room_info(room)["active"]] == ["codex", "antigravity"]

    run.jobs[0]["state"] = "done"
    run._flush_now()
    assert sidebar_events() == 3
    assert [j["agent"] for j in runtime.room_info(room)["active"]] == ["antigravity"]

    monkeypatch.delitem(runtime.active, room.id)
    idle = runtime.room_info(room)
    assert idle["default_mode"] == "relay" and idle["active_mode"] is None
    assert idle["active_targets"] == idle["active"] == []
