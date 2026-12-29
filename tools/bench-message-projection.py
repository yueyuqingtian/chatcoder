"""隔离本地双服务，使用同一合成 WAL；历史窗口、正文与锚点逐字节对照。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
import hashlib
import json
from math import ceil
from pathlib import Path
import runpy
import sqlite3
from statistics import median
import tempfile

TOOLS = Path(__file__).resolve().parent
CORE = runpy.run_path(str(TOOLS / "bench-python-history.py"))
HISTORY = CORE["HISTORY"]
STAMP = {
    "services/message_history.py": "8947129f9b029b3c5920af731a1fb7ee0be43bd19209d4b4c34a7c521e9e456e",
    "services/message_window.py": "537269dda8f1fadf6007b53ccd50d7609943bc14b52fcc1e57c39afe9625b185",
}
HOT = ("full", "thread", "page", "around")


def summary(values):
    return {"n": len(values), "p50": round(median(values), 3),
            "p95": round(sorted(values)[ceil(.95 * len(values)) - 1], 3)}


def run(root, args):
    stamp = dict(STAMP)
    if getattr(args, "cursor", False):
        stamp["services/message_window.py"] = "dd0b73be01a137081e26f33ec4db76f17d9ba1c23bf48c6d4388efd60aba39b1"
    with HISTORY["make_db"](root, args.rows, 0) as (db, ids), ExitStack() as stack:
        payload = {"text": "中文\r\n\t🧩", "large": 2**88 + 9, "float": -0.0,
                   "attachments": [None, "旧记录", {"path": "sub/示例.md"}, {"path": "", "abs_path": "原值"}]}
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE messages SET content=? WHERE id=101", [json.dumps(payload, ensure_ascii=False)])
        clients, files = {}, {}
        for side, folder in (("A", args.before), ("B", args.after)):
            clients[side], files[side] = stack.enter_context(
                CORE["service"](db, side, folder, stamp=stamp, extras=(), flat=True)
            )
        assert CORE["snapshot"](clients["A"]) == CORE["snapshot"](clients["B"])
        report = {"rows": args.rows, "order": "ABBA", "files": files, "cold": {}, "samples": []}
        original = {}
        for key in CORE["ROUTES"]:
            raw, first = CORE["read"](clients["A"], key)
            if key in ("full", "thread", "page", "tool"):
                HISTORY["verify"](key, raw, original, ids, root, "A")
            original[key] = raw
            _, second = CORE["read"](clients["B"], key, original)
            report["cold"][key] = {"bytes": len(raw), "A": round(first, 3), "B": round(second, 3)}
        assert all(json.loads(original[k]) == [] for k in ("missing", "empty", "zero"))
        assert next(m for m in json.loads(original["full"]) if m["id"] == 101)["content"]["large"] == payload["large"]
        # 每组 20 次以上；二轮按反序，以减小同机负载和温度偏置。
        for side in report["order"]:
            client = clients[side]
            sample = {"side": side}
            for key in HOT:
                sample[key] = summary([CORE["read"](client, key, original)[1] for _ in range(args.rounds)])
            mixed = []
            with ThreadPoolExecutor(4) as pool:
                for _ in range(ceil(args.rounds / 4)):
                    jobs = [pool.submit(CORE["read"], client, key, original)
                            for key in ("full", "thread", "full", "page")]
                    mixed.extend(job.result()[1] for job in jobs)
            sample["mixed"] = summary(mixed)
            report["samples"].append(sample)
            print(side, {k: sample[k]["p95"] for k in (*HOT, "mixed")}, flush=True)
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE messages SET content=? WHERE id=101", [json.dumps({"text": "fresh"})])
            c.execute("UPDATE messages SET deleted=1 WHERE id=102")
            assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        updated = CORE["read"](clients["A"], "full")[0]
        assert original["full"] != updated == CORE["read"](clients["B"], "full")[0]
        rows = {m["id"]: m for m in json.loads(updated)}
        assert rows[101]["content"] == {"text": "fresh"} and 102 not in rows
        report["fresh"] = True
        report["bytes_equal"] = True
        report["full_sha"] = hashlib.sha256(original["full"]).hexdigest()
        return report


if __name__ == "__main__":
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--cursor", action="store_true")
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rows", type=int, choices=(2048, 8192, 16384), default=2048)
    parser.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as folder:
        result = run(Path(folder).resolve(), parser.parse_args())
        print("WIRE_JSON=" + json.dumps(result))

