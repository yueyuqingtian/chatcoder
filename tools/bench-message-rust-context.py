"""同一功能的两个原生只读服务。只打开新建的合成 WAL，不碰用户会话。"""

import argparse
import json
import runpy
from contextlib import ExitStack
from hashlib import sha256
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
PAIR = runpy.run_path(str(TOOLS / "bench-message-call-http.py"))
CORE = PAIR["CORE"]["HISTORY"]
URL = "/api/turns/sessions/1/messages/page?"
OTHER = {
    "first": "thread_id=8800&after_id=0&limit=8",
    "mixed": "thread_id=8800&after_id=2000088&limit=16",
    "around": "thread_id=8800&around_id=2000100&limit=24",
    "one": "thread_id=8800&after_id=2000039&limit=1",
    "plain": "thread_id=8801&limit=40",
    "multi": "thread_id=8802&after_id=3000003&limit=4",
    "unbound": "thread_id=8802&after_id=3000007&limit=1",
}
INSERT = """INSERT INTO messages (
   id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted,created_at
   ) VALUES (?,1,?,?,?,?,?,0,?,'2026-12-12')"""


def seed(conn, count):
    for thread, base in ((8800, 2000000), (8801, 2100000)):

        def records(thread_id, first):
            for i in range(count):
                system = thread_id == 8800 and (i in (0, 2, 5, 9, 12) or i % 137 == 0)
                yield (
                    first + i,
                    810 + i % 8,
                    thread_id,
                    "system" if system else "agent",
                    "text",
                    '{"text":"sample"}',
                    int(i == 5),
                )

        conn.executemany(INSERT, records(thread, base))
    pairs = [
        (610, "system", "text", ""),
        (610, "agent", "tool_call", "a"),
        (611, "system", "text", ""),
        (611, "agent", "tool_call", "b"),
        (610, "agent", "tool_call", "c"),
        (610, "agent", "tool_result", "a"),
        (611, "agent", "tool_result", "b"),
        (610, "agent", "tool_result", "c"),
        (None, "agent", "tool_result", "a"),
    ]
    conn.executemany(
        INSERT,
        (
            (3000000 + i, t, 8802, role, kind, json.dumps({"call_key": k}), 0)
            for i, (t, role, kind, k) in enumerate(pairs)
        ),
    )
    conn.commit()


def paths():
    paths = {k: URL + v for k, v in OTHER.items()}
    for shape, name in PAIR["SHAPES"].items():
        sid = 70000 + shape if shape > 3 else 1
        paths[name] = PAIR["METHOD"].format(sid)
        if shape in (2, 3):
            paths[name] += f"&thread_id={shape}"
    return paths


def read(client, path, expected=None):
    start = perf_counter_ns()
    client.request("GET", path)
    response = client.getresponse()
    raw = response.read()
    elapsed = (perf_counter_ns() - start) / 1e6
    assert response.status == 200, (path, response.status, raw[:100])
    assert float(response.getheader("X-Process-Time-Ms")) >= 0
    if expected is not None:
        assert raw == expected, (path, "different bytes")
    return raw, elapsed


def digest(exe):
    assert exe.is_file() and not exe.is_symlink()
    return sha256(exe.read_bytes()).hexdigest()


def run(args):
    with ExitStack() as stack:
        (a, first), (b, second) = PAIR["fixture"](stack, args)
        seed(a, args.rows)
        seed(b, args.rows)
        binaries = {"A": args.old, "B": args.new}
        hashes = {tag: digest(path) for tag, path in binaries.items()}
        assert hashes["A"] != hashes["B"]
        clients = {
            "A": stack.enter_context(CORE["server"](args.old, first)),
            "B": stack.enter_context(CORE["server"](args.new, second)),
        }
        urls = paths()
        original = {}
        for name, path in urls.items():
            original[name] = read(clients["A"], path)[0]
            read(clients["B"], path, original[name])
        for shape, name in PAIR["SHAPES"].items():
            PAIR["verify"](original[name], shape, deleted=False)
        expected = {
            "first": [],
            "mixed": [2000000, 2000002],
            "around": [2000000, 2000002],
            "one": [2000000],
            "plain": [],
            "multi": [3000001, 3000003, 3000000, 3000002],
            "unbound": [],
        }
        for name, ids in expected.items():
            found = [m["id"] for m in json.loads(original[name])["context"]]
            assert found == ids, (name, found, ids)
        records = [{name: [] for name in urls} for _ in "ABBA"]
        for _ in range(args.rounds):
            for name, path in urls.items():
                for n, lane in enumerate("ABBA"):
                    records[n][name].append(read(clients[lane], path, original[name])[1])
        samples = []
        for lane, record in zip("ABBA", records, strict=True):
            samples.append({"lane": lane, **{k: CORE["summary"](v) for k, v in record.items()}})
        for conn, indexed in ((a, False), (b, True)):
            with conn:
                conn.executemany(
                    "UPDATE messages SET deleted=1 WHERE id=?",
                    [(s * 100000,) for s in PAIR["SHAPES"]],
                )
                conn.execute("UPDATE messages SET deleted=1 WHERE id=2000002")
            PAIR["check"](conn, indexed)
        for shape, name in PAIR["SHAPES"].items():
            current = read(clients["A"], urls[name])[0]
            assert current != original[name]
            PAIR["verify"](current, shape, deleted=True)
            read(clients["B"], urls[name], current)
        updated = read(clients["A"], urls["mixed"])[0]
        assert [m["id"] for m in json.loads(updated)["context"]] == [2000000]
        read(clients["B"], urls["mixed"], updated)
        assert hashes == {tag: digest(path) for tag, path in binaries.items()}
    return {
        "files": hashes,
        "rows": args.rows,
        "cases": len(urls) * (2 + 4 * args.rounds) + 12,
        "identical": True,
        "fresh": True,
        "samples": samples,
    }


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("请启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--old", type=Path, required=True)
    parser.add_argument("--new", type=Path, required=True)
    parser.add_argument("--rows", type=int, default=16384, choices=(1024, 8192, 16384, 32768))
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    print(json.dumps(run(parser.parse_args()), separators=(",", ":")))
