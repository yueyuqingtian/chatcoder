"""只读项目面板：字段裁剪、连接归还、工作树归属与文本预览字符规则。"""
from pathlib import Path
import threading

from fastapi import HTTPException
import pytest
from sqlalchemy import event

from app.gateway.routers import projects
from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.services.preview_service import TEXT_LIMIT, decode_text


@pytest.fixture
async def panel(tmp_path):
    home, alt = tmp_path / "root", tmp_path / "work"
    home.mkdir()
    alt.mkdir()
    (home / "main.ts").write_bytes("首行".encode())
    (alt / "branch.ts").write_bytes("另一个目录".encode())
    async with async_session_factory() as db:
        main = Project(name="main", path=str(home), rules_docs=["x" * 65536])
        other = Project(name="other", path=str(tmp_path / "other"))
        db.add_all([main, other])
        await db.flush()
        fork = Session(project_id=main.id, title="linked", worktree_path=str(alt))
        foreign = Session(project_id=other.id, title="foreign", worktree_path=str(alt))
        stale = Session(project_id=main.id, title="gone", worktree_path=str(tmp_path / "gone"))
        db.add_all([fork, foreign, stale])
        await db.flush()
        value = (main.id, fork.id, foreign.id, stale.id, home, alt)
        await db.commit()
    return value


@pytest.mark.asyncio
async def test_one_select_only_returns_authorized_path_and_own_txn(panel):
    pid, sid, foreign, stale, home, alt = panel
    reads = []

    def trace(_conn, _cursor, sql, *_):
        reads.append(sql)

    event.listen(engine.sync_engine, "before_cursor_execute", trace)
    try:
        async with async_session_factory() as db:
            assert await projects._view_path(db, pid, sid) == str(alt)
            assert not db.in_transaction()
            assert len(reads) == 1 and "rules_docs" not in reads[0] and "fork_info" not in reads[0]
            assert "CASE WHEN" in reads[0]
            assert await projects._view_path(db, pid) == str(home)
            assert not db.in_transaction()
            for project, session, status in ((pid, foreign, 403), (pid, -1, 404), (-1, sid, 404)):
                with pytest.raises(HTTPException) as err:
                    await projects._view_path(db, project, session)
                assert err.value.status_code == status and not db.in_transaction()
            async with db.begin():
                assert await projects._view_path(db, pid, sid) == str(alt)
                assert db.in_transaction()
            with pytest.raises(HTTPException) as err:
                await projects.project_file_search(pid, "test", 8, False, stale, db=db)
            assert err.value.status_code == 404
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", trace)


@pytest.mark.asyncio
async def test_no_connection_held_during_preview(panel, monkeypatch):
    pid, _, _, _, home, _ = panel
    original = projects.safe_project_path
    threads = []
    borrowed, returned = [], []

    def checkout(_, entry, proxy):
        borrowed.append(entry)

    def checkin(_, entry):
        returned.append(entry)

    def resolve(*a):
        threads.append(threading.get_ident())
        assert borrowed and borrowed == returned
        return original(*a)

    monkeypatch.setattr(projects, "safe_project_path", resolve)
    event.listen(engine.sync_engine, "checkout", checkout)
    event.listen(engine.sync_engine, "checkin", checkin)
    try:
        async with async_session_factory() as db:
            assert (await projects.project_stat(pid, "main.ts", db))["exists"]
            result = await projects.project_read_file(pid, "main.ts", db)
            assert result["content"] == "首行" and Path(result["path"]) == home / "main.ts"
    finally:
        event.remove(engine.sync_engine, "checkout", checkout)
        event.remove(engine.sync_engine, "checkin", checkin)
    assert len(borrowed) == len(returned) == 2
    assert len(threads) == 2 and threading.get_ident() not in threads


@pytest.mark.parametrize("control", range(8))
def test_original_binary_cutoff_tail(control):
    with pytest.raises(HTTPException) as exc:
        decode_text(b"a" * (TEXT_LIMIT - 1) + bytes([control]), truncated=True)
    assert exc.value.status_code == 415


def test_encoded_and_partial_text_unchanged():
    text = "中英\n测试"
    for encoding in ("utf-16", "gb18030", "utf-8-sig"):
        assert decode_text(text.encode(encoding)) == text
    assert decode_text("a中".encode()[:-1], truncated=True) == "a"
    assert decode_text(b"\x08\t\n\r") == "\x08\t\n\r"


def test_python_path_filter_keeps_casefold_suffix_and_directory_match(tmp_path, monkeypatch):
    monkeypatch.setattr(projects.settings, "enhanced_search", False)
    folder = tmp_path / "脚本 Straße"
    folder.mkdir()
    (folder / "abc.TS").write_bytes(b"match")
    (folder / "abc.json").write_bytes(b"x")
    (tmp_path / "first.ts").write_bytes(b"x")
    search = projects._search_project_files
    assert search(tmp_path, "Strasse/AB", 3, False, "path", "ts") == ["脚本 Straße/abc.TS"]
    assert search(tmp_path, "first", 3, False, "path", "ts") == ["first.ts"]
    assert search(tmp_path, "MaTCH", 3, False, "content", ".Ts") == ["脚本 Straße/abc.TS"]

