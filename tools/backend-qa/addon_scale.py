"""Run only from bench-addon-scale.py. Never sample memory of anything but this fixture server."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
from threading import Barrier
import json
import math
import os
import sqlite3
import statistics
import sys
import time

import httpx

from differential import baseline_server, HERE, ROOT, start


def memory(pid):
    if sys.platform.startswith("linux"):
        lines = Path(f"/proc/{pid}/status").read_text().splitlines()
        stat = {s.split(":")[0]: int(s.split()[1]) * 1024 for s in lines if s.startswith(("VmHWM:", "VmRSS:"))}
        return [stat["VmRSS"], stat["VmHWM"]]
    if os.name != "nt":
        return [None, None]
    import ctypes as c
    from ctypes.wintypes import BOOL, DWORD, HANDLE

    class Counters(c.Structure):
        _fields_ = [("cb", DWORD), ("faults", DWORD), ("peak", c.c_size_t), ("rss", c.c_size_t),
                    ("unused", c.c_size_t * 6)]

    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (DWORD, BOOL, DWORD)
    kernel.OpenProcess.restype = HANDLE
    kernel.CloseHandle.argtypes = (HANDLE,)
    kernel.K32GetProcessMemoryInfo.argtypes = (HANDLE, c.POINTER(Counters), DWORD)
    handle = kernel.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION, only the spawned process
    if not handle:
        raise c.WinError(c.get_last_error())
    try:
        counters = Counters()
        counters.cb = c.sizeof(counters)
        if not kernel.K32GetProcessMemoryInfo(handle, c.byref(counters), counters.cb):
            raise c.WinError(c.get_last_error())
        return [counters.rss, counters.peak]
    finally:
        kernel.CloseHandle(handle)


def populate(db, size):
    def values(i):
        name = f"catalog-{i:05}"
        return (i, name, "示例 " + name, "Entry 000", ("manual", "qoder", "repo", "fixture")[i % 4],
                "data" * 128, json.dumps({"market_icon_url": "icon.png", "num": i}) if i % 3 else None)

    with sqlite3.connect(db) as c:
        prev = c.execute("SELECT count(*) FROM skills").fetchone()[0]
        assert prev < size
        c.execute("UPDATE skills SET description='Entry 000' WHERE id=1")
        c.executemany("INSERT INTO skills(id,name,display_name,description,source,content,meta,tools,tags,is_active,auto_load)"
                      " VALUES(?,?,?,?,?,?,?,'[]','[\"local\"]',0,0)", (values(i) for i in range(prev + 1, size + 1)))
        assert c.execute("SELECT count(*) FROM skills").fetchone()[0] == size


def query_plans(db, size):
    # Same synthetic file as the measured server, independent Python SQLite planner.
    # Both the legacy OR and split-filter templates are explained in each lane.
    queries = {
        "id": (" WHERE id=?1 AND (?2 IS NULL OR source=?2)", (size, None)),
        "source_or": (" WHERE ?1 IS NULL OR source=?1 ORDER BY source,name", ("manual",)),
        "source": (" WHERE source=?1 ORDER BY source,name", ("manual",)),
        "all": (" ORDER BY source,name", ()),
    }
    out = {"sqlite_probe": sqlite3.sqlite_version}
    with sqlite3.connect(db) as c:
        c.execute("PRAGMA query_only=ON")
        for table, extra in (("skills", "auto_load"), ("mcp_servers", "transport")):
            sql = ("EXPLAIN QUERY PLAN SELECT id,name,display_name,description,source,is_active," + extra +
                   ",CASE WHEN json_type(meta,'$.market_icon_url')='text' THEN "
                   "json_object('market_icon_url',json_extract(meta,'$.market_icon_url')) END FROM " + table)
            out[table] = {key: [s[3] for s in c.execute(sql + where, args)]
                          for key, (where, args) in queries.items()}
    return out


def stats(samples):
    return {"n": len(samples), "p50_ms": round(statistics.median(samples), 3),
            "p95_ms": round(sorted(samples)[math.ceil(.95 * len(samples)) - 1], 3),
            "max_ms": round(max(samples), 3)}


def call(client, query, write=None):
    start_ns = time.perf_counter_ns()
    if write is None:
        response = client.get("/api/skills" + query)
    else:
        response = client.patch("/api/skills/1", json={"description": write})
    ms = (time.perf_counter_ns() - start_ns) / 1e6
    assert response.status_code == 200, (query, response.status_code)
    if write is not None:
        assert response.json()["description"] == write
    return ms, response.content


def measure(client, query, count, rounds, summary):
    first, body = call(client, query)
    rows = json.loads(body)
    assert len(rows) == count
    keys = [(r["source"], r["name"]) for r in rows]
    assert keys == sorted(keys)
    for row in rows:
        if summary:
            assert "content" not in row and "tools" not in row
        else:
            assert row["content"] == "data" * 128
    digest = sha256(json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    del rows, keys
    samples = []
    for _ in range(rounds):
        ms, data = call(client, query)
        assert len(data) == len(body) and data == body
        samples.append(ms)
    return {**stats(samples), "first_ms": round(first, 3), "bytes": len(body)}, digest


def mixed(url, query, groups, length):
    reads, writes = [], []
    # Every group issues four synchronized reads and one equal-size description replacement.
    gate = Barrier(5, timeout=40)

    def worker(number):
        times = []
        with httpx.Client(base_url=url, timeout=40, trust_env=False) as client:
            assert client.get("/api/health").is_success
            for i in range(groups):
                gate.wait()
                title = f"Entry {i+1:03}" if number == 4 else None
                ms, data = call(client, query, title)
                if title is None:
                    assert len(data) == length
                times.append(ms)
                del data
        return times

    with ThreadPoolExecutor(max_workers=5) as pool:
        submitted = [pool.submit(worker, i) for i in range(5)]
        for i, f in enumerate(submitted):
            (writes if i == 4 else reads).extend(f.result(timeout=180))
    return {"read": stats(reads), "write": stats(writes)}


def main():
    side, exe, rounds, groups, *sizes = sys.argv[1:]
    home = Path.home()
    assert home == ROOT / side and side in {"python", "rust", "baseline"}
    assert ROOT.parent.name.startswith("chatcoder-synthetic-")
    assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
    db = HERE / (side + ".db")
    assert not db.exists()
    result = {}
    with start("fresh", {}, [exe, "--init-empty"], db):
        pass
    cmd = [sys.executable, "-B", "-u", __file__, "serve"] if side == "python" else [exe, "--writable"]
    with start(side, {}, cmd, db) as url:
        with httpx.Client(base_url=url, trust_env=False, timeout=40) as client:
            # start() already asserts this exact PID matches the process it created.
            pid = client.get("/api/health").json()["pid"]
            for size in map(int, sizes):
                populate(db, size)
                rec = {"sha256": {}, "sequential": {}, "mixed": {}, "rss_peak": {"start": memory(pid)}}
                routes = [("detail", f"?id={size}", 1),
                          ("filtered", "?summary=true&source=manual", size // 4),
                          ("summary", "?summary=true", size), ("full", "", size)]
                for name, query, count in routes:
                    sample, digest = measure(client, query, count, int(rounds), name in ("summary", "filtered"))
                    rec["sha256"][name] = digest
                    rec["sequential"][name] = sample
                    rec["rss_peak"][name] = memory(pid)
                for name, query, _ in routes[-2:]:
                    rec["mixed"][name] = mixed(url, query, int(groups), rec["sequential"][name]["bytes"])
                    rec["rss_peak"]["mixed_" + name] = memory(pid)
                    assert client.get("/api/skills?id=1").json()[0]["description"] == f"Entry {int(groups):03}"
                    # Distinct starting value for the next mixed run.
                    with sqlite3.connect(db) as c:
                        c.execute("UPDATE skills SET description='Entry 000' WHERE id=1")
                rec["writes"] = sum(v["write"]["n"] for v in rec["mixed"].values())
                rec["plans"] = query_plans(db, size)
                result[str(size)] = rec
                print(side, size, "verified", flush=True)
    (home / "scale.json").write_text(json.dumps(result), encoding="utf8")


if __name__ == "__main__":
    if sys.argv[1:] == ["serve"]:
        baseline_server()
    else:
        main()