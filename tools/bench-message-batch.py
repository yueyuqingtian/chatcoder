"""plan-20261216-native-qa：只在同一临时合成库跑两版只读服务，以 ABBA 消除单向缓存优势。"""
import argparse
import json
import math
import os
import runpy
import sqlite3
import statistics
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
SCHEMA = runpy.run_path(str(TOOLS / "bench-addon-schema.py"))
MSG = "/api/turns/sessions/1/messages"
STATS = "/api/usage/stats?start=2026-01-01&end=2026-12-31"
PATHS = {
    "full": MSG,
    "page": MSG + "/page?limit=200",
    "thread": MSG + "?thread_id=7",
    "before": MSG + "/page?before_id=1000&limit=32",
    "around": MSG + "/page?around_id=1024&limit=33",
    "after": MSG + "/page?after_id=1050&limit=17",
    "turn": MSG + "/page?turn_id=10&limit=50",
    "tool": MSG + "/page?after_id=1300&limit=3",
    "stats": STATS,
    "activity": STATS + "&view=activity",
}
HOT = ("full", "page", "stats", "activity")


def item(mid: int):
    thread = 7 if mid % 53 == 0 else None
    deleted = int(mid % 89 == 0)
    kind = "text"
    body = {"text": f"合成 {mid}\n" + '消息「甲」🌿"\\测试; ' * 18,
            "nested": [mid, None, True, False, {"rank": mid * 0.125}]}
    if mid in (1299, 1301):
        kind = "tool_call" if mid == 1299 else "tool_result"
        body["call_key"] = "fixture-key"
    if mid % 100 == 0:
        body["attachments"] = [{"path": "中文目录/file.txt"},
                               {"path": "ready.txt", "abs_path": "fixture"},
                               {"name": "no-path"}]
    return mid, thread, kind, json.dumps(body, ensure_ascii=mid % 5 == 0), deleted


@contextmanager
def make_db(root, rows, usage):
    db = root / "fixture.db"
    assert root.name.startswith("chatcoder-synthetic-batch-") and not db.exists()
    with closing(sqlite3.connect(db)) as c:
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA wal_autocheckpoint=0")
        SCHEMA["build"](c, SCHEMA["Case"]("current", "current"))
        c.executemany("""INSERT INTO messages(
            id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted
            ) VALUES(?,1,10,?,'user',?,?,1,?)""", (item(i) for i in range(100, rows + 100)))
        c.executemany("""INSERT INTO usage_records(
            id,session_id,turn_id,model_id,model_name,provider_name,
            prompt_tokens,completion_tokens,created_at
            ) VALUES(?,1,10,?,'sample','fixture',20,8,?)""",
                      ((i, i % 3, f"2026-{i % 12 + 1:02d}-{(i // 12) % 27 + 1:02d} 03:15:00")
                       for i in range(100, usage + 100)))
        c.commit()
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        ids = [mid for mid, in c.execute("SELECT id FROM messages WHERE thread_id IS NULL "
                                        "AND deleted=0 ORDER BY id")]
        # 保持 WAL 活跃，避免首次打开只读连接时新建空 WAL 干扰前后哈希对照。
        assert Path(str(db) + "-wal").stat().st_size > 32
        yield db, ids


@contextmanager
def server(exe, db):
    root = db.parent
    env = COMMON["isolated_env"](root)
    env.update(CHATCODER_SQLITE=str(db), SERVER_PORT="0")
    with subprocess.Popen([exe], cwd=root, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc, ThreadPoolExecutor(1) as pool:
        try:
            hello = json.loads(pool.submit(proc.stdout.readline).result(timeout=15))
            assert hello["event"] == "ready" and hello["pid"] == proc.pid
            assert hello["engine"] == "rust" and hello["writable"] is False
            assert 0 < hello["port"] <= 65535
            with closing(HTTPConnection("127.0.0.1", hello["port"], timeout=30)) as client:
                yield client
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)


def request(client, name):
    start = perf_counter_ns()
    client.request("GET", PATHS[name])
    response = client.getresponse()
    raw = response.read()
    elapsed = (perf_counter_ns() - start) / 1e6
    assert response.status == 200, (name, response.status, raw[:128])
    assert response.getheader("Content-Type").split(";")[0] == "application/json"
    process = float(response.getheader("X-Process-Time-Ms"))
    assert process >= 0
    return raw, process, elapsed


def verify(key, data, original, ids, root, label):
    kind = key if key != "activity" else "stats"
    parsed = json.loads(data)
    if key == "activity":
        expected = json.loads(original[kind])
        if label == "B":
            assert parsed == {"daily_all": expected["daily_all"]}
        else:
            assert parsed["daily_all"] == expected["daily_all"]
        return
    if key in original:
        assert data == original[key], (key, label, "different bytes")
    else:
        original[key] = data
    if key == "full":
        assert [row["id"] for row in parsed] == ids
        assert all(row["thread_id"] is None for row in parsed)
        files = next(row for row in parsed if row["id"] == 100)["content"]["attachments"]
        assert Path(files[0]["abs_path"]) == root / "uploads/中文目录/file.txt"
        assert files[1]["abs_path"] == "fixture" and "abs_path" not in files[2]
    if key == "page":
        assert [row["id"] for row in parsed["items"]] == ids[-200:]
    if key == "thread":
        assert parsed and all(row["thread_id"] == 7 for row in parsed)
    if key == "tool":
        assert any(row["id"] == 1299 for row in parsed["context"])


def summary(samples):
    values = sorted(samples)
    return {"n": len(values), "p50": round(statistics.median(values), 3),
            "p95": round(values[math.ceil(.95 * len(values)) - 1], 3)}


def mixed(client, frozen, rounds):
    def task(name):
        with closing(HTTPConnection("127.0.0.1", client.port, timeout=30)) as con:
            payload, _, elapsed = request(con, name)
            assert payload == frozen[name]
            return elapsed
    # 每组 8 路混读；不向真实用户服务发送请求。
    paths = ["full", "page", "activity", "before", "thread", "after", "page", "full"]
    with ThreadPoolExecutor(8) as pool:
        return list(pool.map(task, paths * rounds))


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("请使用本机 Windows 的非优化模式 Python")
    args = argparse.ArgumentParser()
    args.add_argument("--baseline-exe", required=True, type=Path)
    args.add_argument("--exe", required=True, type=Path)
    args.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    args.add_argument("--messages", type=int, choices=(2000, 10000, 30000), default=2000)
    args.add_argument("--usage", type=int, choices=(10000, 100000), default=10000)
    options = args.parse_args()
    files = {"A": options.baseline_exe.resolve(strict=True), "B": options.exe.resolve(strict=True)}
    hashes = {k: sha256(f.read_bytes()).hexdigest() for k, f in files.items()}
    output = {"order": "ABBA", "sha256": hashes, "rounds": options.rounds,
              "messages_added": options.messages, "usage_added": options.usage, "runs": []}
    original = {}
    with ExitStack() as stack:
        folder = stack.enter_context(tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-"))
        root = Path(folder).resolve()
        db, ids = stack.enter_context(make_db(root, options.messages, options.usage))
        source = SCHEMA["source_bytes"](db)
        output["visible"] = len(ids)
        for side in output["order"]:
            run, frozen = {"side": side}, {}
            assert sha256(files[side].read_bytes()).hexdigest() == hashes[side]
            with server(files[side], db) as client:
                for key in PATHS:
                    frozen[key], _, _ = request(client, key)
                    verify(key, frozen[key], original, ids, root, side)
                for key in HOT:
                    server_ms, roundtrip = [], []
                    for _ in range(options.rounds):
                        raw, process, elapsed = request(client, key)
                        assert raw == frozen[key]
                        server_ms.append(process)
                        roundtrip.append(elapsed)
                    run[key] = {"bytes": len(raw), "server_ms": summary(server_ms),
                                "http_ms": summary(roundtrip)}
                run["mixed_http_ms"] = summary(mixed(client, frozen, min(options.rounds, 5)))
            assert SCHEMA["source_bytes"](db) == source
            output["runs"].append(run)
            print(side, "full", run["full"], "activity", run["activity"],
                  "mixed ms", run["mixed_http_ms"], flush=True)
    print("BATCH_JSON=" + json.dumps(output, separators=(",", ":")))
    print("PASS: full, pagination, attachment, context and statistics equivalence; source unchanged")


if __name__ == "__main__":
    main()
