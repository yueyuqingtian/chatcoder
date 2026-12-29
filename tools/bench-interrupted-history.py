"""本地合成 SSE + WS：中途取消后的公开正文、思考隔离、精确重试锚点与回补。"""
import asyncio
from contextlib import closing
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading
from time import perf_counter

import httpx
import websockets

LOCAL = runpy.run_path(str(Path(__file__).resolve().with_name("bench-rust-generation.py")))


async def verify(url, root, base):
    results = []
    async with httpx.AsyncClient(base_url=url + "/api/", trust_env=False, timeout=6) as client:
        async def get(path):
            return (await client.get(path)).raise_for_status().json()

        async def post(path, body=None):
            return (await client.post(path, json=body)).raise_for_status().json()

        (await client.put("settings/global", json={"agent_text_temperature": 0.35,
                                                   "agent_max_output_tokens": 1400})).raise_for_status()
        model = await post("models", {"name": "offline-mock", "base_url": base, "context_window": 16000})
        project = await post("projects", {"name": "隔离", "path": str(root)})
        session = await post("sessions", {"project_id": project["id"], "title": "中断", "model_id": model["id"]})
        sid = session["id"]
        turns = f"turns/sessions/{sid}"
        path = turns + "/messages"
        previous = (await get(path + "/page"))["revision"]
        for mode in ("cancel-rest", "cancel-session", "cancel-ws", "recover"):
            stop = mode != "recover"
            expected_text = "林" if stop else "林海🧩"
            status = "cancelled" if stop else "completed"
            event_name = "turn.interrupted" if stop else "turn.completed"
            # 每轮重连一次，确保不用前一轮的客户端缓存补全回执。
            async with websockets.connect("ws" + url[4:] + f"/ws/sessions/{sid}", proxy=None) as ws:
                await ws.send(json.dumps({"event": "sync.request", "payload": {"last_seq": 0}}))
                while json.loads(await asyncio.wait_for(ws.recv(), 5))["event"] != "sync.response":
                    pass
                turn = await post("turns", {"session_id": sid, "content": mode})
                tid = turn["id"]
                user = turn["user_message_id"]
                text, events, created = [], [], []
                started = perf_counter()
                while True:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    event, data = msg["event"], msg["payload"]
                    events.append(event)
                    if event == "message.created" and data["msg"]["turn_id"] == tid:
                        created.append(data["msg"])
                    if event == "token.delta":
                        text.append(data["delta"])
                        if stop and len(text) == 1:
                            started = perf_counter()
                            if mode == "cancel-rest":
                                assert (await post(f"turns/{tid}/cancel"))["ok"]
                            elif mode == "cancel-session":
                                assert (await post(f"sessions/{sid}/stop"))["turns"] == 1
                            else:
                                await ws.send(json.dumps({"event": "cancel", "payload": {"turn_id": tid}}))
                    if event == event_name:
                        assert data["turn_id"] == tid and data["status"] == status
                        assert data["summary"] == expected_text
                    if event == "session.completed" and data["turn_id"] == tid:
                        break
                elapsed = round((perf_counter() - started) * 1000, 3)
                assert events[-3:] == ["turn.updated", event_name, "session.completed"]
                assert "".join(text) == expected_text

            current = (await get(turns))[0]
            assert (current["id"], current["user_message_id"], current["status"]) == (tid, user, status)
            full = [m for m in await get(path) if m["turn_id"] == tid]
            assert full == created
            assert [m["msg_type"] for m in full] == ["text", "thinking", "text"]
            assert [m["sender_type"] for m in full] == ["user", "agent", "agent"]
            assert [m["content"]["text"] for m in full] == [mode, "步骤", expected_text]
            assert full[0]["id"] == user and all(m["session_id"] == sid and m["thread_id"] is None for m in full)
            for suffix in ("", f"?turn_id={tid}", f"?around_id={user}"):
                page = await get(path + "/page" + suffix)
                assert [m for m in page["items"] if m["turn_id"] == tid] == full
                assert page["revision"] > previous and "boundary_turn_ids" in page
            previous = page["revision"]
            outline = await get(turns + "/outline")
            assert any(row["message_id"] == user and row["turn_id"] == tid for row in outline["items"])
            results.append({"mode": mode, "status": status, "publicChars": len(expected_text),
                            "receiptMs": elapsed, "revision": previous, "messages": len(full)})
        # 让晚到的模拟后续片段抵达，再验证三个已中断回合没有多余消息。
        await asyncio.sleep(1.05)
        full = await get(path)
        assert len(full) == 12
        assert [m["content"]["text"] for m in full if m["sender_type"] == "agent" and
                m["msg_type"] == "text"] == ["林", "林", "林", "林海🧩"]
    return results


def main():
    assert __debug__
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-interrupt-") as folder:
        root = Path(folder).resolve()
        with ThreadingHTTPServer(("127.0.0.1", 0), LOCAL["Local"]) as stub:
            threading.Thread(target=stub.serve_forever, daemon=True).start()
            base = "http://127.0.0.1:" + str(stub.server_port) + "/v1"
            try:
                with LOCAL["service"](root, base) as (url, db):
                    report = asyncio.run(verify(url, root, base))
            finally:
                stub.shutdown()
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()
            assert conn.execute("SELECT count(*) FROM turns WHERE status='cancelled'").fetchone()[0] == 3
            assert conn.execute("SELECT count(*) FROM messages WHERE msg_type='thinking'").fetchone()[0] == 4
        print(json.dumps(report))


if __name__ == "__main__":
    main()

