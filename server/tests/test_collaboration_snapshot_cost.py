"""协作消息流在只有侧栏订阅时，不应反复复制完整工具时间线。"""
from types import SimpleNamespace

import pytest

from app.services.collaboration import runtime


class _Counter:
    def __init__(self):
        self.copies = 0

    def __deepcopy__(self, memo):
        self.copies += 1
        return "snapshot"


def _run(tmp_path):
    member = dict(agent="codex", name="codex", model="fixture", effort="low")
    room = SimpleNamespace(id=246810, project_id=10, members=[member], contexts={}, updated=10)
    run = runtime.Run(room, str(tmp_path), "单轮", [member], [])
    run.row_id = 45
    run.jobs[0]["state"] = "running"
    return run


def test_sidebar_without_room_does_not_copy_timeline(tmp_path, monkeypatch):
    run = _run(tmp_path)
    watch = _Counter()
    run.jobs[0]["data"] = watch
    global_events = []
    room_events = []
    monkeypatch.setattr(runtime, "global_sockets", {object()})
    monkeypatch.setattr(runtime, "room_sockets", {})
    monkeypatch.setattr(runtime, "push_global", global_events.append)
    monkeypatch.setattr(runtime, "push_room", lambda _, event: room_events.append(event))
    for _ in range(80):
        run.notify(urgent=True)
    assert watch.copies == 0 and not room_events
    assert len(global_events) == 1 and global_events[0]["event"] == "rooms.changed"
    run.members[0].pending = {"id": "fixture", "agent": "codex"}
    run.notify(urgent=True)
    run.notify(urgent=True)
    assert len(global_events) == 2 and watch.copies == 0
    runtime.room_sockets[run.room.id] = {object()}
    run.notify(urgent=True)
    assert len(room_events) == 1 and watch.copies == 1
    payload = room_events[0]["payload"]
    assert payload["rev"] == 83 and payload["pending"]["id"] == "fixture"
    assert payload["jobs"][0]["data"] == "snapshot"
    run.jobs[0]["data"] = "changed"
    assert payload["jobs"][0]["data"] == "snapshot"


@pytest.mark.asyncio
async def test_late_flush_after_unsubscribe_does_not_copy_payload(tmp_path, monkeypatch):
    run = _run(tmp_path)
    watch = _Counter()
    run.plan = {"steps": [watch]}
    monkeypatch.setattr(runtime, "room_sockets", {run.room.id: {object()}})
    monkeypatch.setattr(runtime, "global_sockets", set())
    run.notify()
    handle = run._flush_handle
    assert handle is not None
    handle.cancel()
    runtime.room_sockets.clear()
    run._flush_scheduled()
    assert run._flush_handle is None and watch.copies == 0
    assert run.snapshot()["rev"] == 2 and watch.copies == 1


def test_snapshot_preserves_aliases_and_extension_types(tmp_path):
    run = _run(tmp_path)
    shared = {"text": ["draft"], 7: (2**80, b"raw")}
    run.jobs[0]["a"] = shared
    run.jobs[0]["b"] = shared
    run.jobs[0]["when"] = SimpleNamespace(seq=9)
    run.jobs[0]["c"] = [shared, run.jobs]
    snap = run.snapshot()
    job = snap["jobs"][0]
    assert job["a"] is job["b"] is job["c"][0]
    assert job["c"][1] is snap["jobs"]
    assert job["a"] is not shared and job["a"][7] == (2**80, b"raw")
    run.jobs[0]["when"].seq += 1
    shared["text"].append("changed")
    assert job["a"]["text"] == ["draft"] and job["when"].seq == 9
