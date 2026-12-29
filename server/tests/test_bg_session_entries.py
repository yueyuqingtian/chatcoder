"""后台条目的内存视图及两个 ASGI 入口；不启动命令或实际停止任何进程。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.gateway.routers import sessions
from app.orchestration.tools import bg_process as bg


def _entry(key="entry", sid=1, start=12.0):
    return bg._BgEntry(key, SimpleNamespace(stdin=None), "说明" * 350, "mock", sid,
                       turn_id=42, started_at=start)


def test_poll_after_window_rollover_delivers_only_new_output():
    registry = bg.BgProcessRegistry()
    item = registry._entries["entry"] = _entry()
    limit = bg._MAX_BUFFER_CHARS
    item.append_output("文" * limit)
    first = registry.poll("entry")
    assert first["next_offset"] == limit
    item.append_output("新\n")
    next_page = registry.poll("entry", first["next_offset"])
    assert next_page["log"] == "新\n" and next_page["next_offset"] == limit + 2
    assert registry.poll("entry", next_page["next_offset"])["log"] == ""
    assert registry.status("entry", first["next_offset"])["log"] == "新\n"
    assert registry.poll("entry", 0)["log"] == "文" * (limit - 2) + "新\n"


def test_single_oversized_chunk_is_bounded_and_cursor_remains_absolute():
    item = _entry()
    count = 2 * bg._MAX_BUFFER_CHARS
    source = "甲" * count + "乙\r\n🌲"
    item.append_output(source)
    assert sum(map(len, item.buffer)) == bg._MAX_BUFFER_CHARS
    assert item.read_from(-1) == (source[-bg._MAX_BUFFER_CHARS:], len(source))
    assert item.read_from(count) == ("乙\r\n🌲", len(source))
    assert item.read_from(count + 500) == ("", len(source))


def test_many_wraps_match_suffix_model():
    item = _entry()
    full = ""
    for i in range(300):
        before = len(full)
        part = ("甲" * (i * 103 % 3000)) + "🌲\n" if i % 16 else ""
        item.append_output(part)
        full += part
        assert item.read_from(before) == (part, len(full))
        oldest = max(0, len(full) - bg._MAX_BUFFER_CHARS)
        for cursor in (-1, oldest, oldest + 1, before, len(full), len(full) + 10):
            assert item.read_from(cursor) == (full[max(oldest, cursor):], len(full))
    assert item.total_chars > bg._MAX_BUFFER_CHARS * 5


def test_session_index_tracks_overwrites_restore_and_pruning():
    registry = bg.BgProcessRegistry()
    entries = registry._entries
    entries.update({"A": _entry("A", 2), "B": _entry("B", 1), "C": _entry("C", 1, 9.5)})
    entries["A"] = _entry("A", 1)
    entries["B"] = _entry("B", 1)
    assert not registry.list_session(2)
    assert [r["shell_id"] for r in registry.list_session(1)] == ["C", "A", "B"]
    saved = dict(entries)
    entries.clear()
    assert not registry.list_session(1)
    entries.update(saved)
    for k in ("B", "C"):
        entries[k].returncode = 0
        entries[k].finished_at = 5 if k == "B" else 6
    registry._prune_exited(keep=1)
    assert list(entries) == ["A", "C"]
    assert [r["shell_id"] for r in registry.list_session(1)] == ["A"]
    del entries["A"]
    assert not registry.list_session(1)
    entries.pop("C")
    assert len(entries) == 0 and not entries._groups


@pytest.mark.asyncio
async def test_in_memory_list_and_stop_contract(monkeypatch):
    registry = bg.BgProcessRegistry()
    registry._entries.update({"a": _entry("a", 1), "b": _entry("b", 2), "done": _entry("done", 1)})
    registry._entries["done"].returncode = 0
    stopped = AsyncMock(side_effect=[{"killed": True, "returncode": 1},
                                      {"killed": False, "returncode": None}, None])
    monkeypatch.setattr(registry, "kill", stopped)
    monkeypatch.setattr(registry, "_elapsed", lambda entry: 1.5)
    monkeypatch.setattr(bg, "bg_process_registry", registry)
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api")
    base = "/api/sessions/1/bg-processes"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        response = await ac.get(base)
        assert response.status_code == 200
        assert response.json() == {"items": [{"shell_id": "a", "command": "说明" * 250, "cwd": "mock",
                                             "started_at": 12.0, "elapsed": 1.5, "turn_id": 42}]}
        assert (await ac.get("/api/sessions/3/bg-processes")).json() == {"items": []}
        for key in ("b", "missing"):
            assert (await ac.post(f"{base}/{key}/stop")).status_code == 404
        stopped.assert_not_awaited()
        for expected in ({"ok": True, "stopped": True, "returncode": 1},
                         {"ok": True, "stopped": False, "returncode": None}):
            saved = await ac.post(f"{base}/a/stop")
            assert saved.status_code == 200 and saved.json() == expected
        assert (await ac.post(f"{base}/a/stop")).status_code == 404
        assert stopped.await_count == 3
        stopped.assert_awaited_with("a", by="user")
