"""验证符号检索、骨架及诊断 GET 用临时工作区时不会创建或重写索引。"""

import argparse
import ast
import json
import runpy
import sqlite3
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
CORE = runpy.run_path(str(TOOLS / "bench-python-history.py"))
_DIGEST = "e1b0a4eee7ba5714571d8075c865626aafc2134792e9805887fca10dd0e631df"
STAMP = {"services/symbol_index_service.py": _DIGEST}
SEARCH = "/api/symbol-index/search"
OUTLINE = "/api/symbol-index/outline"
STATS = "/api/diagnostics/symbol-index"
SCENARIOS = {
    "never": (SEARCH, "unbuilt", {"query": "alpha"}),
    "deleted": (OUTLINE, "removed", {"path": "src/main.py"}),
    "disabled": (STATS, "disabled", {}),
    "search": (SEARCH, "active", {"query": "alpha", "limit": 4}),
    "filtered": (SEARCH, "active", {"query": "alpha", "kind": "class", "file_glob": "lib/**"}),
    "outline": (OUTLINE, "active", {"path": r"src\main.py"}),
    "stats": (STATS, "active", {}),
    "wal": (SEARCH, "live", {"query": "alpha", "limit": 2}),
}
HOT = ("never", "outline", "stats", "search")


def schema():
    module = TOOLS.parent / "server/app/services/symbol_index_service.py"
    tree = ast.parse(module.read_text("utf8"))
    return next(
        ast.literal_eval(node.value)
        for node in tree.body
        if isinstance(node, ast.Assign)
        and isinstance(node.targets[0], ast.Name)
        and node.targets[0].id == "_SCHEMA"
    )


def setup(stack, count):
    root = Path(
        stack.enter_context(tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-"))
    ).resolve()
    db, _ = stack.enter_context(CORE["HISTORY"]["make_db"](root, 2048, 0))
    base = root / "合成索引 #25%"
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE projects SET archived=1")
        for name in sorted({row[1] for row in SCENARIOS.values()}):
            path = base / name
            if name != "removed":
                path.mkdir(parents=True)
            conn.execute(
                """INSERT INTO projects(name,path,auto_scan_rules,archived,pinned,is_worktree)
                            VALUES(?,?,0,0,0,0)""",
                (name, str(path)),
            )
    for name in ("active", "live"):
        output = base / name / ".chatcoder" / "symbols.db"
        output.parent.mkdir()
        with closing(sqlite3.connect(output)) as conn, conn:
            conn.executescript(schema())
            conn.executemany(
                """INSERT INTO symbols(
                file_path,kind,name,qualified_name,line_start,line_end,signature,doc,parent_id
            ) VALUES(?,?,?,?,?,?,NULL,NULL,NULL)""",
                [
                    ("src/main.py", "function", "alpha_abc", "demo.alpha_abc", 11, 16),
                    ("src/main.py", "function", "alpha", "demo.alpha", 3, 9),
                    ("lib/base.py", "class", "AlphaBase", "lib.AlphaBase", 10, 100),
                    ("lib/view.py", "function", "xalpha", "lib.xalpha", 1, 8),
                ],
            )
            conn.executemany(
                """INSERT INTO symbols(file_path,kind,name)
                                    VALUES('other.py','function',?)""",
                [(f"other_{i}",) for i in range(count)],
            )
            conn.execute("INSERT INTO files(file_path,updated_at) VALUES('src/main.py',77.5)")
    live = stack.enter_context(
        closing(sqlite3.connect(base / "live" / ".chatcoder" / "symbols.db"))
    )
    assert live.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    return base, db, live


def read(client, base, key):
    endpoint, folder, params = SCENARIOS[key]
    workspace = str(base / folder)
    start = perf_counter_ns()
    response = client.get(endpoint, params={"workspace": workspace, **params})
    duration = (perf_counter_ns() - start) / 1e6
    assert response.status_code == 200, (key, response.status_code, response.text[:100])
    result = response.json()
    if endpoint == STATS:
        assert result["workspace"] == workspace
        result["workspace"] = folder
    return result, duration


def run(args):
    files = {}
    fixtures = {}
    peers = {}
    expected = {}
    effects = {}
    with ExitStack() as stack:
        for lane, source in (("A", args.before), ("B", args.after)):
            base, db, live = setup(stack, args.rows)
            fixtures[lane] = (base, db, live)
            client, files[lane] = stack.enter_context(
                CORE["service"](db, lane, source, stamp=STAMP, extras=())
            )
            peers[lane] = client
            current = {k: read(client, base, k)[0] for k in SCENARIOS}
            if lane == "A":
                expected = current
            else:
                assert current == expected
            assert current["never"] == {"hits": []}
            assert current["deleted"] == {"symbols": []}
            assert current["disabled"] == {
                "ok": True,
                "workspace": "disabled",
                "available": True,
                "files": 0,
                "symbols": 0,
                "last_updated": None,
            }
            assert current["stats"]["symbols"] == args.rows + 4 and current["stats"]["files"] == 1
            assert current["stats"]["last_updated"] == 77.5
            assert [e["name"] for e in current["outline"]["symbols"]] == ["alpha", "alpha_abc"]
            assert [e["name"] for e in current["filtered"]["hits"]] == ["AlphaBase"]
            assert [e["name"] for e in current["search"]["hits"]] == [
                "alpha",
                "AlphaBase",
                "alpha_abc",
                "xalpha",
            ]
            created = sum(1 for p in base.glob("*/.chatcoder/symbols.db")) - 2
            assert created == (3 if lane == "A" else 0)
            assert (base / "removed").exists() == (lane == "A")
            with closing(sqlite3.connect(base / "active" / ".chatcoder" / "symbols.db")) as conn:
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                assert mode == ("wal" if lane == "A" else "delete")
            effects[lane] = {
                "new_db": created,
                "rebuilt_directory": (base / "removed").exists(),
                "original_journal": "delete",
                "final_journal": mode,
            }
        records = [{k: [] for k in HOT} for _ in "ABBA"]
        for _ in range(args.rounds):
            for key in HOT:
                for n, lane in enumerate("ABBA"):
                    reply, ms = read(peers[lane], fixtures[lane][0], key)
                    assert reply == expected[key]
                    records[n][key].append(ms)
        samples = []
        for lane, record in zip("ABBA", records, strict=True):
            samples.append(
                {"lane": lane, **{k: CORE["HISTORY"]["summary"](v) for k, v in record.items()}}
            )
        changes = {}
        for lane, (base, db, live) in fixtures.items():
            with live:
                live.execute(
                    "UPDATE symbols SET name='changed',qualified_name='changed' WHERE id=2"
                )
            changes[lane] = read(peers[lane], base, "wal")[0]
            assert changes[lane] != expected["wal"]
            assert live.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert changes["A"] == changes["B"]
    return {
        "files": files,
        "rows": args.rows,
        "cases": 2 * len(SCENARIOS) + 4 * len(HOT) * args.rounds + 2,
        "effects": effects,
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
    parser.add_argument("--rows", type=int, default=4096, choices=(24, 4096, 16384))
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    print(json.dumps(run(parser.parse_args()), separators=(",", ":")))
