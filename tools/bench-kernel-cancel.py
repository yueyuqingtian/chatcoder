"""plan-20261217-kernel。只在全新本机合成库测试断开后对共用读许可的影响。"""
import argparse
from contextlib import closing, ExitStack
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import runpy
import socket
import sqlite3
from statistics import median
import struct
from time import perf_counter, sleep

BENCH = runpy.run_path(str(Path(__file__).with_name("bench-kernel.py")))
API = "/api/turns/sessions/17/messages/search?q="
DIAG = "/api/diagnostics/performance"
DETAIL = "/api/sessions/1"


def query(c, path):
    start = perf_counter()
    c.request("GET", path)
    res = c.getresponse()
    payload = res.read()
    ms = round(1000 * (perf_counter() - start), 3)
    assert res.status == 200, (path, res.status, payload[:100])
    return json.loads(payload), ms


def one(port, turn):
    connect = lambda: HTTPConnection('127.0.0.1', port, timeout=8)
    with ExitStack() as stack, closing(connect()) as c:
        before = query(c, DIAG)[0]["search_cache"]
        assert before["enabled"]
        clients = [stack.enter_context(closing(connect())) for _ in range(4)]
        for n, client in enumerate(clients):
            client.request("GET", API + f"aborted-{turn}-{n}")
        deadline = perf_counter() + 3
        while perf_counter() < deadline:
            data = query(c, DIAG)[0]
            if data["search_cache"]["misses"] == before["misses"] + 4:
                break
            sleep(0.002)
        else:
            raise AssertionError("四次冷查未同时进入数据库，样本无效")
        live = next(r["active"] for r in data["resources"] if r["group"] == "interactive")
        assert live == 4, (live, "需放大样本规模或降低主机负荷")
        linger = struct.pack("hh" if os.name == "nt" else "ii", 1, 0)
        start = perf_counter()
        for client in clients:
            client.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, linger)
            client.close()
        control = query(c, "/api/health")
        detail, ms = query(c, DETAIL)
        elapsed = round(1000 * (perf_counter()-start), 3)
        assert control[0]["status"] == "ok" and detail["id"] == 1
        # 由后续真实查询验证同连接复用，不假设旧事务在 HTTP 断开时已停。
        checks = [query(c, DETAIL) for _ in range(5)]
        assert all(row["id"] == 1 for row, _ in checks)
        after = query(c, DIAG)[0]
        assert after["write_queue_pending"] == 0
        return {"control_ms": control[1], "detail_ms": ms, "to_reply_ms": elapsed,
                "later_ms": [span for _, span in checks],
                "cache_delta": after["search_cache"]["size"] - before["size"],
                "search_db": [r for r in after["database_phases"]["windows"] if r["route"].endswith("/search")],
                "cancel": after.get("read_cancellation")}


def exercise(exe, out, count, rounds):
    out.mkdir(parents=True,exist_ok=False)
    db = BENCH["seed"](out)
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("""WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?)
        INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 200000+i,17,'agent','text',json_object('text',?||i),0,0 FROM batch""",
                  (count, "合成测试：消息读许可在取消后释放。" * 4))
        assert c.execute("pragma integrity_check").fetchone() == ("ok",)
    with BENCH["service"](exe,out,db) as port:
        with closing(HTTPConnection("127.0.0.1",port,timeout=8)) as c:
            resp, full = query(c, API+"warmup")
            assert not resp["items"]
            first = query(c, DETAIL)
            assert first[0]["id"] == 1
        print("normal miss", full, flush=True)
        samples = []
        for i in range(rounds):
            sample = one(port, i)
            print(i, sample["detail_ms"], sample["cache_delta"], sample["cancel"], flush=True)
            samples.append(sample)
            sleep(min(1, max(.1, full/1000)))
        with closing(HTTPConnection("127.0.0.1",port,timeout=8)) as c:
            # 正常的冷查仍应跑完，且不被旧请求打断。
            complete, duration = query(c, API+"final")
            assert not complete["items"]
            report = query(c, DIAG)[0]
    result = {"hash":BENCH["digest"](exe),"messages":count,"full_ms":[full,duration],"samples":samples,
              "detail_median":median(p["detail_ms"] for p in samples),
              "cache":report["search_cache"],"cancel":report.get("read_cancellation")}
    (out/"cancel.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    print("summary",result["detail_median"],result["cache"],result["cancel"],flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("exe",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--messages", type=int, default=128000)
    p.add_argument("--rounds", type=int, default=5)
    args = p.parse_args()
    if not __debug__ or not (32000 <= args.messages <= 256000 and 1 <= args.rounds <= 10):
        p.error("需启用断言，32000 至 256000 条合成历史，1 至 10 轮")
    for name in list(os.environ):
        if name.upper() not in {"SYSTEMROOT","WINDIR","PATH","PATHEXT","TEMP","TMP","COMSPEC","OS",
                                "NUMBER_OF_PROCESSORS","SYSTEMDRIVE","PROCESSOR_ARCHITECTURE"}:
            del os.environ[name]
    exercise(args.exe.resolve(strict=True),args.out.resolve(),args.messages,args.rounds)