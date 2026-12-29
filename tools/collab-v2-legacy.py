"""plan-co2d-1 用旧版房间的回环模型和独立资料验证真实常规会话与协作会话互不串流。"""
import asyncio
from contextlib import closing
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory
import threading

import httpx
import websockets

fixture = runpy.run_path(str(Path(__file__).with_name("bench-rust-rooms.py")))
Mock, service = fixture["Mock"], fixture["service"]


async def verify(url, root, base, db):
    async with httpx.AsyncClient(base_url=url + "/api/", trust_env=False, timeout=8) as client:
        async def api(route, data=None, method=None, status=200):
            reply = await client.request(method or ("POST" if data is not None else "GET"), route, json=data)
            assert reply.status_code == status, (route, reply.status_code, reply.text[:200])
            return reply.json()

        mid = (await api("models", dict(name="qa-chat", base_url=base, context_window=8192)))["id"]
        pid = (await api("projects", dict(name="合成", path=str(root))))["id"]
        sid = (await api("sessions", dict(project_id=pid, model_id=mid, title="独立会话")))["id"]
        rooms = "collaboration/rooms"
        rid = (await api(rooms, dict(project=pid, members=[dict(agent="chatcoder", model=str(mid))])))["id"]
        assert rid == sid
        room = f"{rooms}/{rid}"
        queue = room + "/queue"

        async def state(prompt, expected):
            for _ in range(180):
                data = await api(room)
                for row in data["rounds"]:
                    if row["prompt"] == prompt and row["jobs"][0]["state"] == expected:
                        return data
                await asyncio.sleep(.02)
            raise AssertionError((prompt, expected))

        async def question(ws):
            for _ in range(100):
                e = json.loads(await asyncio.wait_for(ws.recv(), 4))
                if e["event"] == "round.snapshot" and e["payload"].get("pending"):
                    return e["payload"]["pending"]["id"]
            raise AssertionError("缺少问题")

        async with websockets.connect("ws"+url[4:]+f"/ws/collaboration/{rid}", proxy=None) as ws, \
                   websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}", proxy=None) as other:
            await api(room + "/send", dict(prompt="错误来源", targets=["codex"]), status=409)
            first = await api(room + "/send", dict(prompt="?首轮", mode="parallel"))
            assert first["running"] and first["mode"] == "relay"
            key = await question(ws)
            await api(room + "/answer", dict(id="过期", approved=True), status=409)
            for n in range(20):
                item = await api(queue, dict(prompt=f"排队{n}"))
                assert item["queued"] and len(item["queue"]) == n+1
            await api(queue, dict(prompt="溢出"), status=422)
            for entry in item["queue"][2:]:
                assert (await api(queue+"/"+entry["id"], method="DELETE"))["removed"]
            await api(room + "/answer", dict(id=key, approved=True, answers={"0":"是"}))
            result = await state("排队1", "done")
            assert [r["prompt"] for r in result["rounds"]] == ["?首轮","排队0","排队1"]
            assert not result["queue"] and result["rounds"][-1]["jobs"][0]["continued"]
            await api(room + "/send", dict(prompt="?显式停止"))
            await question(ws)
            z = (await api(queue, dict(prompt="手动恢复")))["item"]
            await api(room+"/stop", {})
            result = await state("?显式停止","stopped")
            assert result["queue"] == [z]
            assert (await api(queue+"/"+z["id"]+"/flush", {}))["started"]
            await state("手动恢复","done")
            try:
                await asyncio.wait_for(other.recv(), .2)
            except TimeoutError:
                pass
            else:
                raise AssertionError("常规会话收到协作消息")
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("SELECT count(*),sum(running) FROM collaboration_rounds").fetchone() == (5,0)
            assert conn.execute("SELECT count(*) FROM messages").fetchone() == (0,)
        print("通过 旧单成员 5 轮、同号常规会话隔离、问答、20 项队列、停止和手动续跑")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="chatcoder-room-compat-") as temp:
        root = Path(temp)
        release = root / "release"
        release.mkdir()
        binary = Path(sys.argv[1]).resolve(strict=True)
        shutil.copyfile(binary, release / binary.name)
        os.environ["CARGO_TARGET_DIR"] = temp
        with ThreadingHTTPServer(("127.0.0.1", 0), Mock) as server:
            base = f"http://127.0.0.1:{server.server_port}/v1"
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with service(root, base, questions=True) as (url, db):
                    asyncio.run(verify(url, root, base, db))
            finally:
                server.shutdown()
