"""plan-20261217-kernel：同一合成 WAL、两个独立可执行文件、真实本地 HTTP。
用例不得接收已有数据库路径。计时同时保留客户端、服务端及发压迟到量，不混用。
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
from http.client import HTTPConnection
import json
import math
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
from statistics import median
from threading import Barrier
from time import perf_counter, sleep

BENCH = runpy.run_path(str(Path(__file__).with_name("bench-kernel.py")))
PAGE = "/api/turns/sessions/{}/messages/page"
SEARCH = "/api/turns/sessions/{}/messages/search"
SESSION = "/api/sessions/{}"


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf8')


def seeded(out):
    seed = BENCH['seed'](out)
    with closing(sqlite3.connect(seed)) as c, c:
        assert c.execute("PRAGMA journal_mode").fetchone() == ('wal',)
        rows = [
            (1, 11, None, 'system', 'text', '{"text":"第一轮"}', 0),
            (2, 11, None, 'user', 'text', '{"text": "你好🙂"}', 0),
            (3, 11, None, 'agent', 'tool_call', '{"call_key":"a"}', 0),
            (4, 11, None, 'agent', 'text', '{"text":"已删除"}', 1),
            (5, 11, 55, 'agent', 'text', '{"text":"旁路"}', 0),
            (6, 11, None, 'agent', 'tool_result', '{"call_key":"a","output":"abc"}', 0),
            (7, 12, None, 'system', 'text', '{"text":"第二轮"}', 0),
            (8, 12, None, 'agent', 'tool_call', '{"call_key":"b"}', 0),
            (9, 12, None, 'agent', 'tool_result', '{"call_key":"b"}', 0),
            (10, 11, None, 'agent', 'tool_result', '{"call_key":"a"}', 0),
            (11, None, None, 'user', 'text', '{"attachments":[{"path":"folder/f.txt"}]}', 0),
            (12, None, None, 'user', 'text', '{"text":"\\u4e2d\\n\\"引号\\""}', 0),
            (13, None, None, 'user', 'text', '{"text":"a","text":"b"}', 0),
            (14, None, None, 'user', 'text', '[1,"甲",3.5]', 0),
            (15, None, None, 'agent', 'text', 'null', 0),
            (16, None, None, 'agent', 'text', '123', 0),
            (17, None, None, 'agent', 'text', '{"text":"a\\\\b"}', 0),
        ]
        statement = """INSERT INTO messages
            (id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(?,17,?,?,?,?,?,0,?)"""
        c.executemany(statement, rows)
        for k, count in enumerate((10, 350_000, 10, 180_000, 9, 180_000, 1), start=20):
            c.execute(statement, (k, 13, 56, 'agent', 'text',
                                  json.dumps({'text': '雪' * count}, ensure_ascii=False), 0))
        c.execute(statement, (30, 12, 57, 'agent', 'text', '{"text":"x"', 0))
        c.execute(statement, (31, 12, 57, 'agent', 'text', '{"text":"可用"}', 0))
        c.execute("UPDATE sessions SET message_revision=77 WHERE id=17")
        # 真实混合轮：无需模型，仅给额外的 200 条消息建立轮次和可见系统边界。
        for k in range(200):
            c.execute(statement, (40 + k, 20 + k // 4, 58,
                                  'system' if k % 4 == 0 else 'agent', 'text',
                                  json.dumps({'text': str(k)}), 0))
        assert c.execute("pragma integrity_check").fetchone() == ('ok',)
        assert not c.execute("pragma foreign_key_check").fetchall()
    return seed


def query(conn, path, payload=None, expected=200):
    t = perf_counter()
    conn.request("PATCH" if payload is not None else "GET", path,
                 json.dumps(payload) if payload is not None else None,
                 {"Content-Type": "application/json"})
    res = conn.getresponse()
    raw = res.read()
    elapsed = (perf_counter() - t) * 1000
    assert res.status == expected, (path, res.status, raw[:160])
    assert res.getheader("Content-Type").startswith("application/json")
    service_ms = float(res.getheader("x-process-time-ms"))
    assert math.isfinite(service_ms) and service_ms >= 0
    return json.loads(raw), raw, round(elapsed, 3), service_ms


def copy_seed(seed, root):
    root.mkdir()
    db = root / "sample.db"
    shutil.copyfile(seed, db)
    assert BENCH['digest'](seed) == BENCH['digest'](db)
    return db


def differential(exe, seed, root):
    db = copy_seed(seed, root)
    records = []

    def record(conn, path, expected=200, payload=None):
        obj, raw, _, _ = query(conn, path, payload, expected)
        records.append((path, expected, sha256(raw).hexdigest()))
        return obj

    with BENCH['service'](exe, root, db) as port, closing(HTTPConnection('127.0.0.1', port, timeout=8)) as c:
        path = PAGE.format(17)
        for thread in ("", "&thread_id=55", "&thread_id=58", "&thread_id=100"):
            for limit in (1, 2, 3, 5, 11, 80, 200):
                for suffix in ("", "&after_id=0", "&before_id=1", "&before_id=13",
                               "&after_id=4", "&after_id=8", "&after_id=999", "&around_id=1",
                               "&around_id=5", "&around_id=14", "&around_id=132", "&around_id=999"):
                    page = record(c, f"{path}?limit={limit}{suffix}{thread}")
                    ids = [m["id"] for m in page["items"]]
                    assert ids == sorted(set(ids)) and len(ids) <= limit and page["revision"] == 77
                    assert all(m["session_id"] == 17 for m in page["items"] + page["context"])
                    assert not set(ids).intersection(m["id"] for m in page["context"])
                    assert not set(ids).intersection({4, 30})
        for suffix, expected in [
            ("after_id=0", [20]), ("after_id=20", [21]), ("before_id=22", [21]),
            ("around_id=22&limit=3", [21, 22]), ("around_id=23&limit=4", [22, 23]),
            ("around_id=24&limit=5", [23, 24]), ("after_id=24", [25, 26]),
        ]:
            body = record(c, f"{path}?thread_id=56&{suffix}")
            assert [m["id"] for m in body["items"]] == expected, (suffix, body["before_id"], body["after_id"])
        assert [m["id"] for m in record(c, f"{path}?after_id=8&limit=2")["context"]] == [3, 8, 1, 7]
        assert [m["id"] for m in record(c, f"{path}?turn_id=12&limit=3")["items"]] == [6, 7, 8]
        assert record(c, f"{path}?after_id=10&limit=1")["items"][0]["content"]["attachments"][0]["abs_path"]
        assert record(c, f"{path}?thread_id=57&limit=1")["items"][0]["id"] == 31
        for args, status in [("thread_id=57", 500), ("after_id=3&before_id=6", 400),
                             ("turn_id=99", 404), ("turn_id=12&around_id=10", 400),
                             ("limit=0", 422), ("limit=201", 422), ("around_id=bad", 422)]:
            record(c, f"{path}?{args}", status)
        record(c, PAGE.format(10001), 404)
        session = SESSION.format(17)
        original = record(c, session)
        changed = record(c, session, payload={"title": "第一次重命名"})
        assert changed == {**original, "title": "第一次重命名"}
        for value in (None, "", "换名", "换名"):
            new = record(c, session, payload={"title": value})
            assert new == {**changed, "title": value if value is not None else changed["title"]}
            changed = new
        record(c, session, 422, {"title": 3})
        record(c, session, 422, {"title": "不得保存", "pinned": "yes"})
        record(c, session, 422, {"title": "不得保存", "model_id": []})
        assert record(c, session) == changed
        record(c, SESSION.format(10001), 404, {"title": "未找到"})
        # 置顶时间来自各自的 SQLite，不参与逐字节对比，但必须保留或清除。
        pinned = query(c, session, {"pinned": True, "title": "P"})[0]
        assert pinned["pinned"] and pinned["pinned_at"]
        renamed = query(c, session, {"title": "N"})[0]
        assert renamed == {**pinned, "title": "N"}
        assert query(c, session, {"pinned": True})[0] == renamed
        unpinned = record(c, session, payload={"pinned": False, "title": "final"})
        assert not unpinned["pinned"] and unpinned["pinned_at"] is None
        assert record(c, session) == unpinned
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("SELECT title,title_source,pinned,pinned_at,message_revision FROM sessions WHERE id=17").fetchone() == (
            "final", "auto", 0, None, 77)
        assert c.execute("pragma integrity_check").fetchone() == ("ok",)
    return records


def percentiles(values):
    values = sorted(values)
    return {f"p{q}": values[math.ceil(len(values)*q/100)-1] for q in (50, 95, 99)}


def load(exe, seed, root, lanes, cycles, interval):
    db = copy_seed(seed, root)
    start = Barrier(lanes, timeout=15)
    with BENCH['service'](exe, root, db) as port:
        def worker(s):
            history = PAGE.format(s)
            session = SESSION.format(s)
            results = []
            with closing(HTTPConnection('127.0.0.1', port, timeout=10)) as c:
                start.wait()
                launched = perf_counter()
                for k in range(cycles):
                    # 轮换游标、变换关键词，单列重复命中，不拿全命中推断冷查。
                    stop_id = 2000 - (k % 12) * 80
                    before = s * 10000 + stop_id + 1
                    search_id = (600 + k) if k % 5 == 0 else 1999
                    for name, path, payload in (
                        ('page', f"{history}?limit=80&before_id={before}", None),
                        ('detail', session, None),
                        ('vary' if k % 5 == 0 else 'repeat', SEARCH.format(s) + f"?q=record-{s:02}-{search_id:04}", None),
                        ('patch', session, {"title": f"verification-{lanes}-{s}-{k}"}),
                    ):
                        late = 0.0
                        if interval:
                            due = launched + len(results)*interval/1000
                            gap = due - perf_counter()
                            if gap > 0:
                                sleep(gap)
                            late = max(0.0, round((perf_counter()-due)*1000, 3))
                        obj, raw, client, service = query(c, path, payload)
                        if name == 'page':
                            assert [m["id"] for m in obj["items"]] == list(range(before-80, before))
                            assert not obj["context"] and all(m["session_id"] == s for m in obj["items"])
                            assert obj["has_before"] and obj["has_after"] == (stop_id < 2000)
                        elif name in ('vary', 'repeat'):
                            assert [m["id"] for m in obj["items"]] == [s*10000 + search_id]
                        else:
                            assert obj["id"] == s
                            if name == "patch" or k:
                                assert obj["title"] == f"verification-{lanes}-{s}-{k if name == 'patch' else k-1}"
                        results.append([s, k, name, client, service, len(raw), late])
            return results

        with ThreadPoolExecutor(lanes) as pool:
            began = perf_counter()
            samples = [r for lane in pool.map(worker, range(1, lanes+1)) for r in lane]
            duration = perf_counter()-began
        with closing(HTTPConnection('127.0.0.1', port, timeout=10)) as c:
            metrics = query(c, "/api/diagnostics/performance")[0]
        assert metrics["write_queue_pending"] == 0
        assert not any(r["errors"] or r["client_errors"] for r in metrics["http"])
        with closing(sqlite3.connect(db.as_uri()+"?mode=ro", uri=True)) as c:
            for sid in range(1, lanes+1):
                assert c.execute("SELECT title FROM sessions WHERE id=?", (sid,)).fetchone()[0] == (
                    f"verification-{lanes}-{sid}-{cycles-1}")
    (root/"samples.json").write_text(json.dumps(samples, separators=(',', ':')),encoding='utf8')
    dump(root/"metrics.json", metrics)
    hot = {}
    for name in ('page', 'detail', 'repeat', 'vary', 'patch'):
        rows = [r for r in samples if r[2] == name and r[1] >= 5]
        hot[name] = {"count": len(rows), **{key: percentiles(r[i] for r in rows)
                     for i, key in [(3, "client"), (4, "service"), (6, "late")]}}
    return {"lanes": lanes, "rps": round(len(samples)/duration, 1), "hot": hot,
            "cache": metrics["search_cache"], "count": len(samples)}


def aggregate(results, lanes, stamp):
    runs = [r for r in results if r["lanes"] == lanes and r["build"] == stamp]
    def combine(name, group, p):
        return round(median(r['hot'][name][group][p] for r in runs),4)
    out = {"rps": round(median(run["rps"] for run in runs),1)}
    for name in runs[0]["hot"]:
        out[name] = {group: {p: combine(name, group, p) for p in ("p50", "p95", "p99")}
                     for group in ("client", "service", "late")}
    return out


def main(args):
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    # 仅传运行时必要变量，不读取环境里的令牌、代理和日用用户目录。
    for key in list(os.environ):
        if key.upper() not in {"SYSTEMROOT","WINDIR","PATH","PATHEXT","TEMP","TMP","COMSPEC","OS",
                                "NUMBER_OF_PROCESSORS","SYSTEMDRIVE","PROCESSOR_ARCHITECTURE"}:
            del os.environ[key]
    os.environ["UPLOADS_DIR"] = str(out/"synthetic-uploads")
    seed = seeded(out)
    exe = {"A": args.before.resolve(strict=True), "B": args.after.resolve(strict=True)}
    hashes = {k: BENCH["digest"](p) for k, p in exe.items()}
    assert hashes["A"] != hashes["B"], "需要两个不同程序"
    records = {k: differential(p, seed, out/("cases-"+k)) for k,p in exe.items()}
    dump(out/"differential.json", records)
    assert len(records["A"]) == len(records["B"])
    assert records["A"] == records["B"], next((a,b) for a,b in zip(records["A"],records["B"]) if a!=b)
    print("equal", len(records["A"]), flush=True)
    runs = []
    for n in args.levels:
        for turn, k in enumerate("ABBA" * args.rounds):
            result = load(exe[k], seed, out/f"{n}-{turn}{k}", n, args.cycles, args.interval_ms)
            runs.append(dict(build=k, **result))
            print(n, turn, k, result["rps"], {key: v["service"]["p95"] for key, v in result["hot"].items()}, flush=True)
    assert hashes == {k: BENCH["digest"](p) for k,p in exe.items()}
    dump(out/"result.json", dict(builds=hashes, script=BENCH["digest"](Path(__file__)),
        seed=BENCH["digest"](seed), interval_ms=args.interval_ms, cycles=args.cycles,
        differential=len(records["A"]), runs=runs,
        medians={n: {k: aggregate(runs,n,k) for k in exe} for n in args.levels}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--cycles", type=int, default=80, choices=range(20, 501), metavar="20..500")
    parser.add_argument("--levels", type=int, nargs="*", default=[1,4,8,16], choices=(1,4,8,16))
    parser.add_argument("--interval-ms", type=float, default=0)
    parser.add_argument("--rounds", type=int, default=1, choices=(1,2,3))
    a = parser.parse_args()
    if not __debug__ or not (0 <= a.interval_ms <= 100) or len(a.levels) != len(set(a.levels)):
        parser.error("需启用断言、独立并发档以及 0 至 100 毫秒的节拍")
    main(a)
