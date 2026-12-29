"""只读符号预览。仅运行在每个用例自己的合成工作区。"""

import sqlite3
from contextlib import closing

import pytest

from app.gateway.routers import diagnostics, symbol_index
from app.services import symbol_index_service as service


@pytest.mark.parametrize("exists", [False, True])
async def test_empty_snapshots_do_not_build_an_index(tmp_path, exists):
    root = tmp_path / "尚未启用 #25%"
    if exists:
        root.mkdir()
    assert await symbol_index.search(str(root), "demo") == {"hits": []}
    assert await symbol_index.outline(str(root), "src/a.py") == {"symbols": []}
    assert service.index_stats(root) == {
        "available": True,
        "files": 0,
        "symbols": 0,
        "last_updated": None,
    }
    assert await diagnostics.symbol_index_status(str(root)) == {
        "ok": True,
        "workspace": str(root),
        "available": True,
        "files": 0,
        "symbols": 0,
        "last_updated": None,
    }
    assert root.exists() is exists
    assert not (root / ".chatcoder").exists()


async def test_incomplete_database_is_not_modified(tmp_path):
    path = service._db_path(tmp_path)
    path.parent.mkdir()
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE existing (id INTEGER PRIMARY KEY)")
    before = path.read_bytes()
    assert await symbol_index.search(str(tmp_path), "demo") == {"hits": []}
    assert await symbol_index.outline(str(tmp_path), "src/a.py") == {"symbols": []}
    assert not service.index_stats(tmp_path)["available"]
    assert path.read_bytes() == before and list(path.parent.iterdir()) == [path]


def _insert(conn, row_id, name):
    conn.execute(
        """INSERT INTO symbols(id,file_path,kind,name,qualified_name,line_start,line_end)
                    VALUES(?,'src/a.py','function',?,?,?,?)""",
        (row_id, name, "module." + name, row_id, row_id + 1),
    )


async def test_reads_do_not_change_existing_journal_mode(tmp_path):
    path = service._db_path(tmp_path)
    path.parent.mkdir()
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",)
        db.executescript(service._SCHEMA)
        _insert(db, 1, "alpha")
    before = path.read_bytes()
    found = await symbol_index.search(str(tmp_path), "alp", kind="function", file_glob="src/**")
    assert [item["name"] for item in found["hits"]] == ["alpha"]
    outline = await symbol_index.outline(str(tmp_path), r"src\a.py")
    assert [item["name"] for item in outline["symbols"]] == ["alpha"]
    assert service.index_stats(tmp_path)["symbols"] == 1
    assert path.read_bytes() == before and list(path.parent.iterdir()) == [path]
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA journal_mode").fetchone() == ("delete",)


async def test_ongoing_wal_snapshot_is_read_only_and_fresh(tmp_path):
    root = tmp_path / "正在更新 #10%"
    path = service._db_path(root)
    path.parent.mkdir(parents=True)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        db.executescript(service._SCHEMA)
        _insert(db, 2, "alpha_beta")
        db.commit()
        assert len(service.search_symbols(root, "alpha")) == 1
        _insert(db, 1, "alpha")
        assert len(service.search_symbols(root, "alpha")) == 1
        db.commit()
        assert [v["name"] for v in service.search_symbols(root, "alpha")] == ["alpha", "alpha_beta"]
        assert [v["id"] for v in service.outline_file(root, "src/a.py")] == [1, 2]
        assert service.index_stats(root)["symbols"] == 2
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
