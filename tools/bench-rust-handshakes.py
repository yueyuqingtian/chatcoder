"""临时 Rust 实例：握手返回后立即提交，不靠 sleep 等待 WS 服务器就绪。"""
import asyncio
import json
from pathlib import Path
import runpy

import httpx
import websockets

local=runpy.run_path(str(Path(__file__).with_name("bench-rust-config.py")))
ROUNDS=100


async def test(url,config):
    async with httpx.AsyncClient(base_url=url,timeout=5,trust_env=False) as client:
        async def post(path,/,**data):
            r=await client.post(path,json=data or None)
            assert r.status_code==200,(path,r.status_code)
            return r.json()
        profile=await post("profiles",name="测试",scope="global",data={"tasks":{"max":2},"quality":"medium"})
        pid=(await post("projects",name="测试",path=str(config.parent/"workspace")))["id"]
        sid=(await post("sessions",title="动态重连",project_id=pid))["id"]
        endpoint="ws"+url[4:].removesuffix("/api/")+f"/ws/sessions/{sid}"
        last=0
        for i in range(ROUNDS):
            async with websockets.connect(endpoint,proxy=None) as active:
                ok=await post(f"profiles/sessions/{sid}/profile?profile_id={profile['id']}")
                assert ok["ok"]
                e=json.loads(await asyncio.wait_for(active.recv(),4))
                assert e["event"]=="config.changed" and e["payload"]["session_id"]==sid
                assert e["payload"]["changed_keys"]==["tasks","quality"]
                assert e["seq"]>last
                last=e["seq"]
        async with websockets.connect(endpoint,proxy=None) as active:
            await active.send(json.dumps({"event":"sync.request","payload":{"last_seq":last-2}}))
            for expected in (last-1,last):
                e=json.loads(await asyncio.wait_for(active.recv(),4))
                assert e["seq"]==expected and e["event"]=="config.changed"
            reply=json.loads(await asyncio.wait_for(active.recv(),4))
            assert reply["event"]=="sync.response" and reply["payload"]["count"]==2
        print(json.dumps({"handshakes":ROUNDS,"firstEvent":ROUNDS,"replay":2}))


if __name__=="__main__":
    with local["local"](local["DEFAULT"]) as (url,config):
        asyncio.run(test(url,config))
