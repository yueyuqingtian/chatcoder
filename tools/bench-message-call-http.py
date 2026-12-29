"""临时 WAL 的实际 HTTP 查询对照。两端源码相同，只有 B 有候选索引。"""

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
SQL = runpy.run_path(str(TOOLS / "bench-message-call-index.py"))
_WINDOW = "537269dda8f1fadf6007b53ccd50d7609943bc14b52fcc1e57c39afe9625b185"
STAMP = {"services/message_window.py": _WINDOW}
METHOD = "/api/turns/sessions/{}/messages/page?after_id=940000&limit=1"
SHAPES = {1: "sparse", 2: "thread_many", 3: "thread_long", 4: "main_many", 5: "main_long"}
NAME = "ix_messages_tool_calls"


def fixture(stack, args):
    a, _ = SQL["open_db"](stack, args, False)
    database = Path(a.execute("PRAGMA database_list").fetchone()[2])
    second = (
        Path(
            stack.enter_context(tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-"))
        ).resolve()
        / "fixture.db"
    )
    assert not second.exists() and second != database
    b = stack.enter_context(closing(sqlite3.connect(second)))
    with a:
        for shape in SHAPES:
            sid = 70000 + shape if shape > 3 else 1
            thread = shape if shape in (2, 3) else None
            result = json.dumps({"call_key": "key-0", "output": "ok"})
            a.execute(SQL["WRITE"], (950000 + shape, sid, 10, thread, "tool_result", result, 0))
    a.backup(b)
    assert b.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    with b:
        b.execute(SQL["CREATE"])
    return (a, database), (b, second)


def check(conn, indexed):
    assert (
        bool(
            conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name=?", (NAME,)
            ).fetchone()
        )
        == indexed
    )
    assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert not conn.execute("PRAGMA foreign_key_check").fetchall()


def fetch(client, shape, expected=None):
    sid = 70000 + shape if shape > 3 else 1
    url = METHOD.format(sid)
    if shape in (2, 3):
        url += f"&thread_id={shape}"
    start = perf_counter_ns()
    reply = client.get(url)
    duration = (perf_counter_ns() - start) / 1e6
    assert reply.status_code == 200, (shape, reply.status_code, reply.text[:120])
    assert float(reply.headers["x-process-time-ms"]) >= 0
    if expected is not None:
        assert reply.content == expected, ("different HTTP bytes", shape)
    return reply.content, duration


def verify(response, shape, *, deleted):
    page = json.loads(response)
    items = page["items"]
    assert [m["id"] for m in items] == [950000 + shape]
    assert items[0]["msg_type"] == "tool_result"
    assert page["before_id"] == page["after_id"] == 950000 + shape
    assert page["has_before"] and not page["has_after"]
    context = [item["id"] for item in page["context"] if item["msg_type"] == "tool_call"]
    assert context == ([] if deleted else [100000 * shape]), (shape, context)


def run(args):
    with ExitStack() as stack:
        (a, first), (b, second) = fixture(stack, args)
        clients = {}
        files = {}
        for lane, db in (("A", first), ("B", second)):
            clients[lane], files[lane] = stack.enter_context(
                CORE["service"](db, lane, None, stamp=STAMP, extras=())
            )
            assert files[lane] == STAMP
        baseline = {}
        for shape in SHAPES:
            baseline[shape] = fetch(clients["A"], shape)[0]
            verify(baseline[shape], shape, deleted=False)
            fetch(clients["B"], shape, baseline[shape])
        records = [{name: [] for name in SHAPES.values()} for _ in "ABBA"]
        for _ in range(args.rounds):
            for shape, name in SHAPES.items():
                for i, lane in enumerate("ABBA"):
                    records[i][name].append(fetch(clients[lane], shape, baseline[shape])[1])
        samples = []
        for lane, record in zip("ABBA", records, strict=True):
            values = {name: CORE["HISTORY"]["summary"](v) for name, v in record.items()}
            samples.append({"lane": lane, **values})
        for conn, indexed in ((a, False), (b, True)):
            with conn:
                conn.executemany(
                    "UPDATE messages SET deleted=1 WHERE id=?", [(s * 100000,) for s in SHAPES]
                )
            check(conn, indexed)
        for shape in SHAPES:
            current = fetch(clients["A"], shape)[0]
            assert current != baseline[shape]
            verify(current, shape, deleted=True)
            fetch(clients["B"], shape, current)
    return {
        "files": files,
        "rows": args.rows,
        "cases": len(SHAPES) * (4 + args.rounds * 4),
        "identical": True,
        "fresh": True,
        "samples": samples,
    }


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, default=16384, choices=(1024, 8192, 16384, 32768))
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    print(json.dumps(run(parser.parse_args()), separators=(",", ":")))
