"""仅在临时用户检验内存任务栏与输出缓冲；不启动执行节点、调度、Git 或外部服务。"""
from types import SimpleNamespace
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import sys
from time import perf_counter_ns

WORK = Path.cwd().resolve()
LANE = WORK.parent
REPO = LANE / "workspace"
VERSION, POSITION, ROUNDS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
assert LANE.parent.name.startswith("chatcoder-synthetic-background-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


def local_only(event, params):
    if event == "subprocess.Popen":
        raise RuntimeError("background fixture must not start processes")
    if event == "socket.connect":
        # Windows asyncio 事件循环由本机 socketpair 唤醒，不允许任何外部地址。
        address = params[1]
        if not isinstance(address, tuple) or address[0] not in {"127.0.0.1", "::1"}:
            raise RuntimeError("background fixture must not call external hosts")


sys.addaudithook(local_only)


async def run():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from app.gateway.routers import sessions
    from app.orchestration.tools import bg_process as bg

    registry = bg.BgProcessRegistry()
    # 只创建普通内存对象，不存在 OS 进程、终端、句柄或系统进程 ID。
    def entry(i, session_id):
        return bg._BgEntry(f"item{i}", SimpleNamespace(stdin=None), f"任务{i}", "local",
                           session_id, turn_id=i, started_at=1000 + (i % 3))

    stops = []

    async def fake_stop(shell_id, by):
        assert shell_id == "item0" and by == "user"
        stops.append(shell_id)
        return {"killed": True, "returncode": 1}

    registry.kill = fake_stop
    registry._elapsed = lambda row: 1200 - row.started_at
    bg.bg_process_registry = registry
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api")
    url = "/api/sessions/1/bg-processes"
    outcomes, timing = [], {}

    def summarize(name, values):
        values = sorted(values)
        timing[name] = {"p50_ms": round(statistics.median(values), 6),
                        "p95_ms": round(values[math.ceil(len(values)*.95)-1], 6)}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as ac:
        async def http(path, code, method="GET"):
            t = perf_counter_ns()
            response = await ac.request(method, path)
            elapsed = (perf_counter_ns() - t) / 1e6
            assert response.status_code == code
            outcomes.append([method, code, hashlib.sha256(response.content).hexdigest()])
            return elapsed

        await http(url, 200)
        for n, label in ((100, "normal"), (4096, "pressure")):
            registry._entries.clear()
            for i in range(n):
                row = entry(i, i // 4 + 1)
                if n == 100 and i >= 8:
                    row.returncode = 0
                    row.finished_at = 1200
                registry._entries[row.shell_id] = row
            await http(url, 200)
            await http(url + "/item9/stop", 404, "POST")
            await http(url + "/missing/stop", 404, "POST")
            assert [d["shell_id"] for d in registry.list_session(1)] == ["item0", "item3", "item1", "item2"]
            for key in ("GET", "POST"):
                path = url if key == "GET" else url + "/item0/stop"
                summarize(label + "_" + key, [await http(path, 200, key) for _ in range(ROUNDS)])
            samples = []
            for _ in range(ROUNDS):
                stamp = perf_counter_ns()
                for _ in range(100):
                    rows = registry.list_session(1)
                samples.append((perf_counter_ns() - stamp) / 1e8)
                assert len(rows) == 4
            summarize(label + "_list", samples)
    assert len(stops) == 2 * ROUNDS

    # 固定滚动前的内容，分别验证已追平和少量增量的读取时间。
    log = entry(0, 1)
    for i in range(2048):
        log.append_output("文" * 32)
    assert log.total_chars == bg._MAX_BUFFER_CHARS
    for size in (0, 32):
        samples = []
        for _ in range(ROUNDS):
            stamp = perf_counter_ns()
            for _ in range(100):
                chunk, cursor = log.read_from(bg._MAX_BUFFER_CHARS - size)
            samples.append((perf_counter_ns() - stamp) / 1e8)
            assert chunk == "文" * size and cursor == bg._MAX_BUFFER_CHARS
        summarize(f"tail_{size}", samples)
    log.append_output("新\n")
    chunk, end = log.read_from(bg._MAX_BUFFER_CHARS)
    if VERSION == "B":
        assert chunk == "新\n" and end == bg._MAX_BUFFER_CHARS + 2
    else:
        assert not chunk and end < bg._MAX_BUFFER_CHARS
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing, "fakeStopCalls": len(stops),
            "rollover": {"before": bg._MAX_BUFFER_CHARS, "after": end, "delivered": len(chunk)}}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
