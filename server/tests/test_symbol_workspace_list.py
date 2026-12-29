"""索引目录 GET 只读语义。仅用本用例临时目录，不运行索引器。"""

import sqlite3
import threading
from contextlib import closing

import pytest
from sqlalchemy import text

from app.persistence.database import async_session_factory
from app.persistence.models.project import Project
from app.services import symbol_index_manager as manager
from app.services import symbol_workspaces as view
from app.services.symbol_index_service import _db_path


@pytest.fixture(autouse=True)
def _clean_registry(monkeypatch):
    monkeypatch.setattr(manager, "_registry", {})
    monkeypatch.setattr(manager, "_migrated", set())


async def _add(*projects: Project):
    async with async_session_factory() as db:
        db.add_all(projects)
        await db.commit()


def _make(path, **values):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(manager._STATE_SCHEMA)
        db.executemany("INSERT INTO index_state VALUES(?,?)", values.items())


async def test_get_never_initialises_or_recreates_workspaces(tmp_path, monkeypatch):
    deleted = tmp_path / "missing"
    active = tmp_path / "代码 #4"
    archive = tmp_path / "archived"
    history = tmp_path / "history"
    active.mkdir()
    await _add(
        Project(name="removed", path=str(deleted)),
        Project(name="本地", path=str(active), pinned=True),
        Project(name="skip", path=str(archive), archived=True),
        Project(name="duplicate", path=str(active) + "/."),
        Project(name="empty", path=""),
    )
    # Only path/name are needed. Parsing an unrelated damaged field can hide the list.
    async with async_session_factory() as db:
        await db.execute(text("UPDATE projects SET rules_docs='not-json'"))
        await db.commit()
    manager._registry[manager._norm(active)] = {}
    manager._registry[manager._norm(history)] = {}
    loop_thread = threading.get_ident()
    worker_ids = []
    original = view.inventory

    def checked(*args):
        worker_ids.append(threading.get_ident())
        return original(*args)

    monkeypatch.setattr(view, "inventory", checked)
    rows = await manager.list_workspaces()
    assert worker_ids and loop_thread not in worker_ids
    assert [x["name"] for x in rows] == ["本地", "removed", "history"]
    assert [x["exists"] for x in rows] == [True, False, False]
    assert all(x["status"] == "off" and not x["enabled"] for x in rows)
    assert not any(p.exists() for p in (deleted, archive, history))
    assert not list(active.iterdir()) and not manager._migrated


async def test_legacy_status_is_visible_before_explicit_migration(tmp_path):
    ws = tmp_path / "旧版 # 50%"
    await _add(Project(name="legacy", path=str(ws)))
    legacy = _db_path(ws)
    current = legacy.with_name("index_state.db")
    _make(legacy, enabled="1", status="ready", files="17", symbols="28", last_updated="101.25")
    initial = legacy.read_bytes()
    (row,) = await manager.list_workspaces()
    assert row["enabled"] and row["exists"] and row["files"] == 17 and row["symbols"] == 28
    assert row["last_updated"] == 101.25
    assert legacy.read_bytes() == initial and not current.exists() and not manager._migrated
    state = manager.get_state(ws)
    assert current.is_file()
    assert row == {**state, "name": "legacy", "exists": True}
    assert [row] == await manager.list_workspaces()


async def test_index_progress_follows_committed_wal(tmp_path):
    ws = tmp_path / "live"
    await _add(Project(name="active", path=str(ws)))
    current = _db_path(ws).with_name("index_state.db")
    _make(current, enabled="1", status="parsing", files_scanned="3", files_total="17", files="4")
    with closing(sqlite3.connect(current)) as db:
        assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        db.execute("UPDATE index_state SET value='7' WHERE key='files_scanned'")
        db.commit()
        (row,) = await manager.list_workspaces()
        assert row["files_scanned"] == 7 and row["files_total"] == 17
        db.execute("UPDATE index_state SET value='ready' WHERE key='status'")
        db.commit()
        (ready,) = await manager.list_workspaces()
        assert ready["status"] == "ready" and ready["files_scanned"] == ready["files_total"] == 0
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]


async def test_damaged_counters_and_nonempty_state_are_isolated(tmp_path):
    a, b, c = [tmp_path / label for label in ("bad", "empty-status", "ok")]
    await _add(*[Project(name=x.name, path=str(x)) for x in (a, b, c)])
    _make(_db_path(a).with_name("index_state.db"), files="unknown", symbols="6", last_updated="nan")
    _make(_db_path(b), enabled="1", status="queued")
    _make(_db_path(b).with_name("index_state.db"), job_key="1234")
    _make(_db_path(c).with_name("index_state.db"), enabled="1", files="67")
    data = {x["name"]: x for x in await manager.list_workspaces()}
    assert data["bad"]["files"] == 0 and data["bad"]["symbols"] == 6
    assert data["bad"]["last_updated"] is None
    assert not data["empty-status"]["enabled"]
    assert data["ok"]["files"] == 67
