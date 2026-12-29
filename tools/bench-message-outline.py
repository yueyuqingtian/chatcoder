"""临时 WAL 双 Python 服务：对照大纲、短消息页及四并发组合；不读工作库。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-message-projection.py"))
CORE = COMMON["CORE"]
SUMMARY = COMMON["summary"]
SESSION = "/api/turns/sessions/1"
OUTLINE = SESSION + "/outline"
STAMP = {
    "services/message_window.py": "537269dda8f1fadf6007b53ccd50d7609943bc14b52fcc1e57c39afe9625b185",
    "gateway/routers/turn_history.py": "4f9b931cfa6377884817a9f4ca81ad1b141a05505f81c10f05a3a90d5acd05cd",
}
URLS = {
    "outline": OUTLINE,
    "thread_outline": OUTLINE + "?thread_id=7",
    "empty_outline": OUTLINE + "?thread_id=0",
    "search": SESSION + "/messages/search?q=合成",
    "around": CORE["ROUTES"]["around"],
    "page": CORE["ROUTES"]["page"],
}
HOT = ("outline", "thread_outline", "page")


def edge_cases(db):
    fixture = {
        101: {"text": "正文\n引用文件：项目\n\n",
              "attachments": [None, {"filename": "中文", "url": "local", "size": 4096,
                                     "token": "filter", "kind": "hidden_field"}],
              "refs": ["old", {"kind": "file", "value": "A", "project_label": "项目"}]},
        102: {"text": "隐藏", "workflow_wakeup": True},
        103: {"text": "隐藏", "subagent_wakeup": True},
        104: {"text": "隐藏", "goal_continuation": True},
        105: {"text": "保留", "subagent_wakeup": 1},
        107: {"text": "🧩" * 210 + "\n使用连接器：无"},
        108: {"text": False, "attachments": 4},
    }
    with closing(sqlite3.connect(db)) as c, c:
        c.executemany("UPDATE messages SET content=? WHERE id=?",
                      ((json.dumps(v, ensure_ascii=False), k) for k, v in fixture.items()))
        c.execute("UPDATE messages SET sender_type='agent' WHERE id=109")
        c.execute("UPDATE messages SET deleted=1 WHERE id=110")


def check(receipts):
    visible = json.loads(receipts["outline"])
    rows = {msg["message_id"]: msg for msg in visible["items"]}
    assert rows[101]["text"] == "正文"
    assert rows[101]["refs"][0]["project_label"] == "项目"
    assert len(rows[101]["attachments"]) == 1 and "token" not in rows[101]["attachments"][0]
    assert not set(rows) & {102, 103, 104, 106, 109, 110}
    assert rows[105]["text"] == "保留" and rows[107]["text"] == "🧩"*200 + "…"
    assert rows[108]["text"] == ""
    assert json.loads(receipts["empty_outline"]) == {"items": [], "revision": visible["revision"]}
    assert 106 in [m["message_id"] for m in json.loads(receipts["thread_outline"])["items"]]
    return len(rows)


def run(root, args):
    CORE["ROUTES"].update(URLS)
    read = CORE["read"]
    with COMMON["HISTORY"]["make_db"](root, args.rows, 0) as (db, _), ExitStack() as stack:
        edge_cases(db)
        clients, files = {}, {}
        for side, folder in (("A", args.before), ("B", args.after)):
            clients[side], files[side] = stack.enter_context(
                CORE["service"](db, side, folder, stamp=STAMP, extras=(), flat=True)
            )
        assert CORE["snapshot"](clients["A"]) == CORE["snapshot"](clients["B"])
        report = {"rows": args.rows, "order": "ABBA", "files": files, "cold": {}, "samples": []}
        original = {}
        for key in URLS:
            raw, first = read(clients["A"], key)
            original[key] = raw
            _, second = read(clients["B"], key, original)
            report["cold"][key] = {"bytes": len(raw), "A": round(first, 3), "B": round(second, 3)}
        report["visible"] = check(original)
        for path, status in (("/api/turns/sessions/999999/outline", 404),
                             (OUTLINE + "?thread_id=abc", 422)):
            a, b = [client.get(path) for client in clients.values()]
            assert a.status_code == b.status_code == status and a.content == b.content
        for side in report["order"]:
            client = clients[side]
            sample = {"side": side}
            for key in HOT:
                sample[key] = SUMMARY([read(client, key, original)[1] for _ in range(args.rounds)])
            mixed = []
            with ThreadPoolExecutor(4) as pool:
                for _ in range((args.rounds + 3) // 4):
                    jobs = [pool.submit(read, client, key, original)
                            for key in ("outline", "page", "outline", "thread_outline")]
                    mixed.extend(job.result()[1] for job in jobs)
            sample["mixed"] = SUMMARY(mixed)
            report["samples"].append(sample)
            print(side, {k: sample[k]["p95"] for k in (*HOT, "mixed")}, flush=True)
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE sessions SET message_revision=91 WHERE id=1")
            c.execute("UPDATE messages SET content=? WHERE id=101", [json.dumps({"text": "fresh"})])
            c.execute("UPDATE messages SET deleted=1 WHERE id=105")
            assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        latest = read(clients["A"], "outline")[0]
        assert latest == read(clients["B"], "outline")[0] != original["outline"]
        items = {m["message_id"]: m for m in json.loads(latest)["items"]}
        assert items[101]["text"] == "fresh" and 105 not in items
        assert json.loads(latest)["revision"] == 91
        report["fresh"] = report["bytes_equal"] = True
        return report


if __name__ == "__main__":
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--rows", type=int, choices=(2048, 8192, 16384), default=2048)
    parser.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as folder:
        result = run(Path(folder).resolve(), parser.parse_args())
        print("WIRE_JSON=" + json.dumps(result))
