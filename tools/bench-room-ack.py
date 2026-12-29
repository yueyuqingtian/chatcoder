"""合成 Rust 房间的创建、响应丢失、显式发送、重连与落库检查。绝不自动补发 POST。"""
import asyncio
from contextlib import closing
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading

import httpx
import websockets

base_script=runpy.run_path(str(Path(__file__).with_name("bench-rust-rooms.py")))
Mock=base_script["Mock"]
service=base_script["service"]


class LostAck(httpx.AsyncHTTPTransport):
    # 上游真实完成后，仅在客户端传输层丢弃响应；不模拟服务端状态、归属或重试。
    async def handle_async_request(self,request):
        assert request.method=="POST" and request.url.host=="127.0.0.1"
        res=await super().handle_async_request(request)
        try:
            await res.aread()
            assert res.status_code==200,res.status_code
        finally:
            await res.aclose()
        raise httpx.ReadError("synthetic acknowledgement lost",request=request)


async def run(url,root,base,db):
    baseurl=url+"/api/"
    async with httpx.AsyncClient(base_url=baseurl,trust_env=False,timeout=6) as client:
        async def lose(path,body):
            async with httpx.AsyncClient(base_url=baseurl,timeout=6,trust_env=False,
                                         transport=LostAck(trust_env=False,retries=0)) as unreliable:
                try:
                    await unreliable.post(path,json=body)
                except httpx.ReadError as e:
                    assert str(e)=="synthetic acknowledgement lost"
                else:
                    raise AssertionError("acknowledgement should not arrive")
        async def get(path):
            return (await client.get(path)).raise_for_status().json()
        async def create(path,/,**body):
            return (await client.post(path,json=body)).raise_for_status().json()

        mid=(await create("models",name="qa-chat",base_url=base,context_window=8192))["id"]
        pid=(await create("projects",name="合成",path=str(root)))["id"]
        rooms="collaboration/rooms"
        args=dict(project=pid,title="仅创建，不执行",members=[dict(agent="chatcoder",model=str(mid))])
        bad=await client.post(rooms,json={**args,"project":pid+999})
        assert bad.status_code==404 and await get(rooms)==[] and not Mock.calls
        # 先建一个同名同配置房间，禁止仅靠标题猜测新建是否成功。
        known=await create(rooms,**args)
        before={r["id"] for r in await get(rooms)}
        assert before=={known["id"]}
        await lose(rooms,args)
        fresh=[r for r in await get(rooms) if r["id"] not in before]
        assert len(fresh)==1 and fresh[0]["title"]==args["title"]
        assert fresh[0]["project"]==pid and fresh[0]["members"]==known["members"]
        rid=fresh[0]["id"]
        room=f"{rooms}/{rid}"
        assert not (await get(room))["rounds"] and not Mock.calls
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("SELECT count(*) FROM collaboration_rooms").fetchone()==(2,)
            assert conn.execute("SELECT count(*) FROM collaboration_rounds").fetchone()==(0,)
        prompt="?手动发送"
        ws_url="ws"+url[4:]+f"/ws/collaboration/{rid}"
        async with websockets.connect(ws_url,proxy=None):
            await lose(room+"/send",{"prompt":prompt})
            repeats=await asyncio.gather(*(client.post(room+"/send",json={"prompt":prompt}) for _ in range(4)))
            assert all(r.status_code==409 for r in repeats)
        async with websockets.connect(ws_url,proxy=None):
            for _ in range(100):
                rounds=(await get(room))["rounds"]
                if rounds and rounds[0].get("pending"):
                    break
                await asyncio.sleep(.02)
            assert len(rounds)==1 and rounds[0]["prompt"]==prompt and len(Mock.calls)==1
            assert rounds[0]["pending"]
            await create(room+"/answer",id=rounds[0]["pending"]["id"],approved=True,answers={"0":"是"})
            for _ in range(100):
                final=(await get(room))["rounds"]
                if not final[0]["running"]:
                    break
                await asyncio.sleep(.02)
            assert len(final)==1 and final[0]["jobs"][0]["state"]=="done"
            assert len(Mock.calls)==2 and [row[1] for row in Mock.calls]==[False,True]
        async with websockets.connect(ws_url,proxy=None):
            assert len((await get(room))["rounds"])==1
            assert not (await get(f"{rooms}/{known['id']}"))["rounds"]
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("SELECT room_id,prompt,running FROM collaboration_rounds").fetchall()==[(rid,prompt,0)]
        print(json.dumps(dict(rejected=1,lostAck=2,sameNameRoomRecovered=1,noSendOnCreate=True,
            repeatConflict=4,reconnects=2,rounds=1,modelStarts=1,modelResumes=1)))


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-rooms-ack-") as temp, ThreadingHTTPServer(("127.0.0.1",0),Mock) as server:
        base=f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(Path(temp),base,questions=True) as (url,db):
                asyncio.run(run(url,Path(temp),base,db))
        finally:
            server.shutdown()


if __name__=="__main__":
    main()
