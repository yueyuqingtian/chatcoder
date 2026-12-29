"""plan-20261216-native-qa：按需核对已登记目录；只读合成库与工作区独立索引。"""
import argparse
import json
import os
import runpy
import sqlite3
import tempfile
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from time import perf_counter_ns
from urllib.parse import urlencode

TOOLS = Path(__file__).resolve().parent
MSG = runpy.run_path(str(TOOLS / "bench-message-batch.py"))
SCHEMA = MSG["SCHEMA"]


def make(root, n):
    ws = root / "project"
    hidden = root / "archived"
    data = ws / ".chatcoder"
    data.mkdir(parents=True)
    hidden.mkdir()
    db = root / "projects.db"
    with closing(sqlite3.connect(db)) as c, c:
        SCHEMA["build"](c, SCHEMA["Case"]("current", "current"))
        sql = """INSERT INTO projects(id,name,path,pinned,archived,auto_scan_rules,is_worktree)
             VALUES(?,'fixture',?,?,?,0,0)"""
        c.executemany(sql, ((i + 2, str(root / f"sample{i}"), 0, 0) for i in range(n)))
        c.execute(sql, (n + 2, str(ws), 1, 0))
        c.execute(sql, (n + 3, str(hidden), 0, 1))
        plan = [r[3] for r in c.execute("EXPLAIN QUERY PLAN SELECT path FROM projects WHERE "
                                       "path=? AND archived=0", (str(ws),))]
        assert any("SEARCH projects USING INDEX" in row for row in plan), plan
    index = data / "symbols.db"
    with closing(sqlite3.connect(index)) as c, c:
        c.executescript("""CREATE TABLE symbols(id INTEGER PRIMARY KEY,file_path TEXT,kind TEXT,
                 name TEXT,qualified_name TEXT,line_start INTEGER,line_end INTEGER,
                 signature TEXT,doc TEXT,parent_id INTEGER);
                 CREATE INDEX idx_symbols_file ON symbols(file_path);
                 CREATE TABLE files(file_path TEXT PRIMARY KEY,updated_at REAL);
                 INSERT INTO files VALUES('demo.py',1);
                 INSERT INTO symbols VALUES(
                 1,'demo.py','function','sum_pair','demo.sum_pair',1,2,'sum_pair(a,b)',NULL,NULL);""")
    return db, index, ws, hidden


def sample(client, route, status):
    started = perf_counter_ns()
    client.request("GET", route)
    response = client.getresponse()
    payload = response.read()
    elapsed = (perf_counter_ns() - started) / 1e6
    assert response.status == status, (status, response.status)
    return payload, elapsed


def run(files, n, rounds):
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-symbols-") as folder:
        root = Path(folder).resolve()
        assert root.name.startswith("chatcoder-synthetic-symbols-")
        db, index, ws, hidden = make(root, n)
        before = [SCHEMA["source_bytes"](f) for f in (db, index)]
        diagnostics = "/api/diagnostics/symbol-index"
        api = "/api/symbol-index/"
        current = "?" + urlencode({"workspace": str(ws)})
        checks = {
            "outline": (api + "outline" + current + "&path=demo.py", 200),
            "search": (api + "search" + current + "&query=sum_pair", 200),
            "diagnostics": (diagnostics + current, 200),
            "first": (diagnostics, 200),
            "alternate": (diagnostics + "?" + urlencode({"workspace": str(ws) + "/"}), 200),
            "not-active": (diagnostics + "?" + urlencode({"workspace": str(hidden)}), 403),
            "missing": (api + "search?query=q", 422),
            "empty": (api + "search?workspace=&query=q", 400),
        }
        original, tests = {}, []
        for side in "ABBA":
            values = {"side": side}
            with MSG["server"](files[side], db) as client:
                for label, (path, expected) in checks.items():
                    raw, _ = sample(client, path, expected)
                    if label not in original:
                        original[label] = raw
                    assert original[label] == raw, label
                    if label in ("diagnostics", "first", "alternate"):
                        assert json.loads(raw)["symbols"] == 1
                    if label in ("outline", "search"):
                        key = "symbols" if label == "outline" else "hits"
                        assert json.loads(raw)[key][0]["name"] == "sum_pair"
                    if label in ("outline", "search", "diagnostics", "first"):
                        times = []
                        for _ in range(rounds):
                            payload, elapsed = sample(client, path, expected)
                            assert payload == raw
                            times.append(elapsed)
                        values[label] = MSG["summary"](times)
            assert before == [SCHEMA["source_bytes"](f) for f in (db, index)]
            tests.append(values)
            print(n, side, values["outline"], values["diagnostics"], flush=True)
        return tests


def main():
    if os.name != "nt" or not __debug__:
        raise SystemExit("需要 Windows 和启用断言的 Python")
    p = argparse.ArgumentParser()
    p.add_argument("--baseline-exe", required=True, type=Path)
    p.add_argument("--exe", required=True, type=Path)
    p.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    args = p.parse_args()
    files = {"A": args.baseline_exe.resolve(strict=True), "B": args.exe.resolve(strict=True)}
    hashes = {side: sha256(file.read_bytes()).hexdigest() for side, file in files.items()}
    report = {"sha256": hashes}
    for n in (5, 20000):
        report[str(n)] = run(files, n, args.rounds)
    assert hashes == {side: sha256(file.read_bytes()).hexdigest() for side, file in files.items()}
    print("SYMBOLS_JSON=" + json.dumps(report, separators=(",", ":")))
    print("PASS: small/large project catalogues, exact matching, alternate slash and archived rows")


if __name__ == "__main__":
    main()
