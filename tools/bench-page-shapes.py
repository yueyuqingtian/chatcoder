"""消息游标窗口真实回环对照。数据库、上传目录和两个独立服务均在临时目录。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
from time import perf_counter_ns

BASE = runpy.run_path(str(Path(__file__).resolve().with_name("bench-message-projection.py")))
CORE, HISTORY, summary = BASE["CORE"], BASE["HISTORY"], BASE["summary"]
STAMP = {"services/message_window.py": "b1182f0d3bb16b2ca6caa293c16047e0335d9fe43d635d56211cf7075b073934"}
PAGE = CORE["FULL"] + "/page?"
ROUTES = {key: (url, 200) for key, url in CORE["ROUTES"].items() if "/page?" in url}
ROUTES.update({
    "default": (PAGE[:-1], 200),
    "one": (PAGE + "around_id=1&limit=1", 200),
    "first": (PAGE + "after_id=99&limit=3", 200),
    "start": (PAGE + "after_id=0&limit=3", 200),
    "tail": (PAGE + "after_id=999999", 200),
    "thread": (PAGE + "thread_id=7&limit=23", 200),
    "empty": (PAGE + "thread_id=0", 200),
    "cross": (PAGE + "thread_id=7&around_id=990&limit=21", 200),
    "other": (PAGE.replace("/sessions/1/", "/sessions/987654/")[:-1], 404),
    "missing-turn": (PAGE + "turn_id=999999", 404),
    "invalid": (PAGE + "turn_id=10&after_id=0", 400),
    "both": (PAGE + "before_id=1000&around_id=1024", 400),
    "large-limit": (PAGE + "limit=201", 422),
})
HOT = ("default", "page", "before", "around", "after", "turn", "tool", "thread")
MIX = ("page", "around", "thread", "tool")


def read(client, key, expected=None):
    url, status = ROUTES[key]
    t = perf_counter_ns()
    res = client.get(url)
    elapsed = (perf_counter_ns() - t) / 1e6
    assert res.status_code == status, (key, status, res.status_code)
    assert res.headers["content-type"].split(";")[0] == "application/json"
    if expected is not None:
        assert res.content == expected[key], key
    return res.content, elapsed


def compare(root, args):
    with HISTORY["make_db"](root, args.rows, 0) as (db, ids), ExitStack() as stack:
        payload = {"text": "合成首屏\n🌿", "large": 2**88 + 9, "float": -0.0,
                   "attachments": [None, "旧记录", {"path": "sub/中文.txt"}]}
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE messages SET content=? WHERE id=101", [json.dumps(payload, ensure_ascii=False)])
        clients, sources = {}, {}
        for side, folder in (("A", args.before), ("B", args.after)):
            clients[side], sources[side] = stack.enter_context(
                CORE["service"](db, side, folder, stamp=STAMP, extras=(), flat=True))
        assert CORE["snapshot"](clients["A"]) == CORE["snapshot"](clients["B"])
        report = {"rows": args.rows, "sources": sources, "first": {}, "samples": [], "calls": 0}
        original = {}
        for key in ROUTES:
            raw, first = read(clients["A"], key)
            original[key] = raw
            _, second = read(clients["B"], key, original)
            report["first"][key] = {"A": round(first, 3), "B": round(second, 3), "bytes": len(raw)}
            report["calls"] += 2
        for key in ("page", "tool"):
            HISTORY["verify"](key, original[key], original, ids, root, "A")
        assert next(m for m in json.loads(original["first"])["items"] if m["id"] == 101)["content"]["large"] == payload["large"]
        assert not json.loads(original["empty"])["items"] and not json.loads(original["tail"])["items"]
        assert all(item["thread_id"] == 7 for item in json.loads(original["cross"])["items"])
        assert len(json.loads(original["default"])["items"]) == 100
        report["block_size"] = args.block_size or args.rounds
        assert args.rounds % report["block_size"] == 0 and report["block_size"] % 4 == 0
        segments = [{k: [] for k in (*HOT, "mixed")} for _ in "ABBA"]
        with ThreadPoolExecutor(4) as pool:
            for _ in range(args.rounds // report["block_size"]):
                for index, side in enumerate("ABBA"):
                    client = clients[side]
                    chunk = segments[index]
                    for key in HOT:
                        chunk[key].extend(read(client, key, original)[1] for _ in range(report["block_size"]))
                    for _ in range(report["block_size"] // 4):
                        jobs = [pool.submit(read, client, key, original) for key in MIX]
                        chunk["mixed"].extend(job.result()[1] for job in jobs)
        for segment, side in zip(segments, "ABBA", strict=True):
            sample = {k: summary(v) for k, v in segment.items()}
            sample["side"] = side
            report["calls"] += sum(len(v) for v in segment.values())
            report["samples"].append(sample)
            print(side, {k: sample[k]["p95"] for k in (*HOT, "mixed")}, flush=True)
        report["pooled"] = {
            side: {key: summary([ms for pos, group in enumerate(segments)
                                  if "ABBA"[pos] == side for ms in group[key]])
                   for key in (*HOT, "mixed")} for side in "AB"
        }
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE messages SET content=? WHERE id=101", [json.dumps({"text": "fresh"})])
            c.execute("UPDATE messages SET deleted=1 WHERE id=102")
            assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        changed = read(clients["A"], "first")[0]
        assert original["first"] != changed == read(clients["B"], "first")[0]
        report["calls"] += 2
        rows = {row["id"]: row for row in json.loads(changed)["items"]}
        assert rows[101]["content"] == {"text": "fresh"} and 102 not in rows
        report.update(fresh=True, bytes_equal=True)
        return report


if __name__ == "__main__":
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rows", type=int, choices=(2048, 8192, 16384), default=8192)
    parser.add_argument("--rounds", type=int, choices=range(4, 201, 4), default=40)
    parser.add_argument("--block-size", type=int, choices=range(4, 201, 4))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as folder:
        result = compare(Path(folder).resolve(), parser.parse_args())
        print("WIRE_JSON=" + json.dumps(result))

