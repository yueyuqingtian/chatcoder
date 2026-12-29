"""只读索引目录回环基准。旧版会建目录，故 A/B 分离且所有根只用新建临时项目。"""

import argparse
import json
import runpy
import sqlite3
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
CORE = runpy.run_path(str(TOOLS / "bench-python-history.py"))
_BASE = "5bdf92321d9491bd67a20ef6d244305fe9b0d7c6c520d662d6ea6f8ab296fe96"
STAMP = {"services/symbol_index_manager.py": _BASE}
EXTRA = ("services/symbol_workspaces.py",)
URL = "/api/symbol-index/workspaces"
LIVE = "索引 # 50%"
OLD = "legacy"
GONE = "removed"
GHOST = "archived"


def setup(root, count, stack):
    db, _ = stack.enter_context(CORE["HISTORY"]["make_db"](root, 2048, 0))
    base = root / "project-fixtures"
    base.mkdir()
    names = [LIVE, OLD, GONE, *(f"未启用 {i:03}" for i in range(count)), GHOST]
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("UPDATE projects SET archived=1")
        for i, name in enumerate(names):
            path = base / name
            if name not in (GONE, GHOST):
                path.mkdir()
            conn.execute(
                """INSERT INTO projects(
                            name,path,auto_scan_rules,pinned,archived,is_worktree,updated_at)
                            VALUES(?,?,0,?,?,0,?)""",
                (
                    name,
                    str(path),
                    int(name == LIVE),
                    int(name == GHOST),
                    f"2026-10-25T12:{i // 60:02}:{i % 60:02}",
                ),
            )
        assert all(
            Path(row[0]).resolve().parent == base
            for row in conn.execute("SELECT path FROM projects WHERE archived=0")
        )
    for name, filename in ((OLD, "symbols.db"), (LIVE, "index_state.db")):
        path = base / name / ".chatcoder" / filename
        path.parent.mkdir()
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("CREATE TABLE index_state(key TEXT PRIMARY KEY,value TEXT)")
            conn.executemany(
                "INSERT INTO index_state VALUES(?,?)",
                (
                    ("enabled", "1"),
                    ("status", "scanning"),
                    ("files", "12"),
                    ("symbols", "34"),
                    ("files_scanned", "2"),
                    ("files_total", "42"),
                    ("last_updated", "55.25"),
                ),
            )
    writer = stack.enter_context(
        closing(sqlite3.connect(base / LIVE / ".chatcoder" / "index_state.db"))
    )
    assert writer.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    writer.execute("UPDATE index_state SET value='9' WHERE key='files_scanned'")
    writer.commit()
    return db, base, writer


def sample(client, base, lane, count, scanned):
    start = perf_counter_ns()
    result = client.get(URL)
    elapsed = (perf_counter_ns() - start) / 1e6
    payload = result.raise_for_status().json()
    assert float(result.headers["x-process-time-ms"]) >= 0
    assert list(payload) == ["workspaces"]
    rows = payload["workspaces"]
    assert len(rows) == count + 3
    assert rows[0]["name"] == LIVE
    expected_names = [LIVE, *(f"未启用 {i:03}" for i in reversed(range(count))), GONE, OLD]
    assert [row["name"] for row in rows] == expected_names
    for row in rows:
        name = row["name"]
        assert Path(row["workspace"]).relative_to(base) == Path(name)
        row["workspace"] = name
        if name == GONE:
            # Only intentional difference: the old service recreated this folder.
            assert row["exists"] is (lane == "A")
            row["exists"] = False
        else:
            assert row["exists"] is True
        if name in (LIVE, OLD):
            assert row["enabled"] and row["status"] == "scanning"
            assert row["files"] == 12 and row["symbols"] == 34 and row["last_updated"] == 55.25
            assert row["files_scanned"] == (scanned if name == LIVE else 2)
        else:
            assert not row["enabled"] and row["status"] == "off"
            assert row["files"] == row["symbols"] == row["files_scanned"] == 0
    return rows, elapsed


def run(args):
    dirs = {}
    baseline = {}
    clients = {}
    handles = {}
    files = {}
    output = {}
    with ExitStack() as stack:
        for lane, source in (("A", args.before), ("B", args.after)):
            root = Path(
                stack.enter_context(
                    tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-")
                )
            ).resolve()
            db, base, writer = setup(root, args.count, stack)
            clients[lane], files[lane] = stack.enter_context(
                CORE["service"](db, lane, source, stamp=STAMP, extras=EXTRA)
            )
            handles[lane] = (db, writer)
            dirs[lane] = base
            baseline[lane], initial = sample(clients[lane], base, lane, args.count, 9)
            assert not (base / GHOST).exists()
            assert (base / GONE).exists() == (lane == "A")
            assert (base / OLD / ".chatcoder" / "index_state.db").exists() == (lane == "A")
            created = sum(1 for x in base.glob("*/.chatcoder/index_state.db")) - 1
            assert created == (args.count + 2 if lane == "A" else 0)
            output[lane] = {
                "initial_ms": round(initial, 3),
                "new_databases": created,
                "deleted_directory_recreated": (base / GONE).exists(),
            }
        assert baseline["A"] == baseline["B"]
        samples = []
        for lane in "ABBA":
            times = []
            for _ in range(args.rounds):
                rows, elapsed = sample(clients[lane], dirs[lane], lane, args.count, 9)
                assert rows == baseline[lane]
                times.append(elapsed)
            samples.append({"lane": lane, "workspaces": CORE["HISTORY"]["summary"](times)})
        fresh = {}
        for lane, (db, writer) in handles.items():
            writer.execute("UPDATE index_state SET value='33' WHERE key='files_scanned'")
            writer.commit()
            fresh[lane], _ = sample(clients[lane], dirs[lane], lane, args.count, 33)
            assert fresh[lane] != baseline[lane]
            assert writer.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert fresh["A"] == fresh["B"]
        assert not (dirs["B"] / GONE).exists()
        assert len(list(dirs["B"].glob("*/.chatcoder/index_state.db"))) == 1
    return {
        "files": files,
        "rows": args.count + 3,
        "cases": 4 + 4 * args.rounds,
        "initial": output,
        "ignored": ["temporary workspace prefix", "deleted exists (asserted separately)"],
        "identical": True,
        "fresh": True,
        "samples": samples,
    }


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    parser.add_argument("--count", type=int, choices=range(1, 81), default=48)
    print(json.dumps(run(parser.parse_args()), separators=(",", ":")))
