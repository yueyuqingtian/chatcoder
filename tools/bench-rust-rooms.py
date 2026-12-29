"""合成房间，真实 Rust + WebSocket + 仅进程内回环 SSE。覆盖队列抢占/恢复、提问、隔离与持久化。"""
import asyncio
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading
import httpx
import websockets

service=runpy.run_path(str(Path(__file__).with_name("bench-rust-generation.py")))["service"]


class Mock(BaseHTTPRequestHandler):
    calls=[]
    def log_message(self,*args):
        pass

    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages=data["messages"]
        prompt=next(m["content"] for m in reversed(messages) if m["role"]=="user")
        resume=messages[-1]["role"]=="tool"
        Mock.calls.append((prompt,resume,len(messages)))
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.end_headers()
        def emit(**delta):
            body=json.dumps({"choices":[{"delta":delta}]},ensure_ascii=False)
            self.wfile.write(("data: "+body+"\n\n").encode())
        if prompt.startswith("?") and not resume:
            assert data["tools"][0]["function"]["name"]=="ask_user_question"
            args=json.dumps({"questions":[{"question":"确认？","choices":["是","否"],"allowCustom":False}]})
            emit(content="提问")
            emit(tool_calls=[{"index":0,"id":"qa","type":"function","function":{"name":"ask_user_question","arguments":args}}])
            reason="tool_calls"
        elif prompt=="断流":
            emit(content="incomplete")
            return
        else:
            if resume:
                assert json.loads(messages[-1]["content"].split("\n",1)[1])=={"0":"是"}
            emit(reasoning_content="思考")
            emit(content="收到"+prompt)
            reason="stop"
        self.wfile.write(("data: "+json.dumps({"choices":[{"delta":{},"finish_reason":reason}]})+"\n\ndata: [DONE]\n\n").encode())


async def run(url,root,base,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=6) as client:
        async def api(path,/,method=None,code=200,**body):
            res=await client.request(method or ("POST" if body else "GET"),path,json=body or None)
            assert res.status_code==code,(path,res.status_code,code,res.text[:200])
            return res.json()
        mid=(await api("models",name="qa-chat",base_url=base,context_window=8192))["id"]
        pid=(await api("projects",name="合成",path=str(root)))["id"]
        rooms="collaboration/rooms"
        rid=(await api(rooms,project=pid,title="",members=[dict(agent="chatcoder",model=str(mid))]))["id"]
        room=f"{rooms}/{rid}"
        events=[]
        async def read(ws,kind,pred=lambda p:True):
            for _ in range(160):
                e=json.loads(await asyncio.wait_for(ws.recv(),4))
                events.append(e)
                if e["event"]==kind and pred(e["payload"]):
                    return e["payload"]
            raise AssertionError(kind)
        async def state(prompt,expected):
            for _ in range(160):
                history=await api(room)
                if any(r["prompt"]==prompt and r["jobs"][0]["state"]==expected for r in history["rounds"]):
                    return history
                await asyncio.sleep(.015)
            raise AssertionError((prompt,expected,history))
        async with websockets.connect("ws"+url[4:]+f"/ws/collaboration/{rid}",proxy=None) as ws, \
                   websockets.connect("ws"+url[4:]+f"/ws/sessions/{rid}",proxy=None) as other:
            await api(room+"/send",code=422,prompt="invalid",targets=["codex"])
            await api(room+"/send",code=409,prompt="invalid",mode="orchestrated")
            await api(room+"/send",code=409,prompt="invalid",project_paths=["unavailable"])
            first=await api(room+"/send",prompt="?首轮",mode="parallel")
            assert first["running"] and first["mode"]=="relay"
            snap=await read(ws,"round.snapshot",lambda p:p.get("pending"))
            assert snap["id"]==first["id"] and snap["jobs"][0]["text"]=="提问"
            key=snap["pending"]["id"]
            assert (await api(room))["rounds"][0]["pending"]["id"]==key
            assert (await api(rooms))[0]["waiting"] and not (await api("approvals/pending"))["total"]
            await api(room+"/send",code=409,prompt="冲突")
            await api(room+"/answer",code=409,id="stale",approved=True)
            await api(room+"/answer",code=422,id=key,approved=True,answers={"0":"错误"})
            await api(room+"/stop?round_id=900",method="POST")
            queue=room+"/queue"
            for n in range(20):
                item=await api(queue,prompt=f"排队{n}")
                assert item["queued"] and len(item["queue"])==n+1
            await api(queue,code=422,prompt="溢出")
            assert (await api(rooms))[0]["queued"]==20
            await api(room,method="DELETE",code=409)
            for x in item["queue"][2:]:
                assert (await api(queue+"/"+x["id"],method="DELETE"))["removed"]
            assert not (await api(queue+"/missing",method="DELETE"))["removed"]
            await api(queue+"/missing/flush",method="POST",code=404)
            await api(room+"/answer",id=key,approved=True,answers={"0":"是"})
            await api(room+"/answer",id=key,approved=True,answers={"0":"是"},code=409)
            result=await state("排队1","done")
            initial=result["rounds"]
            assert [r["prompt"] for r in initial]==["?首轮","排队0","排队1"]
            assert initial[0]["jobs"][0]["text"]=="提问收到?首轮"
            assert not result["queue"] and initial[-1]["jobs"][0]["continued"]
            assert Mock.calls[:4]==[("?首轮",False,1),("?首轮",True,3),("排队0",False,3),("排队1",False,5)],Mock.calls
            assert not (await api(queue,prompt="?抢占"))["queued"]
            await read(ws,"round.snapshot",lambda p:p["prompt"]=="?抢占" and p.get("pending"))
            await api(queue,prompt="留待之后")
            y=(await api(queue,prompt="提前执行"))["item"]
            res=await api(queue+"/"+y["id"]+"/flush",method="POST")
            assert res["flushing"] and not res["started"]
            result=await state("留待之后","done")
            assert [(r["prompt"],r["jobs"][0]["state"]) for r in result["rounds"][-3:]]==[
                ("?抢占","stopped"),("提前执行","done"),("留待之后","done")]
            await api(room+"/send",prompt="?显式停止")
            await read(ws,"round.snapshot",lambda p:p["prompt"]=="?显式停止" and p.get("pending"))
            z=(await api(queue,prompt="手动恢复"))["item"]
            assert await api(room+"/stop",method="POST")
            result=await state("?显式停止","stopped")
            assert result["queue"]==[z]
            assert (await api(queue+"/"+z["id"]+"/flush",method="POST"))["started"]
            await state("手动恢复","done")
            await api(room+"/send",prompt="断流")
            await state("断流","failed")
            await read(ws,"round.snapshot",lambda p:p["prompt"]=="断流" and not p["running"])
            if events:
                rev={}
                for e in events:
                    if e["event"]=="round.snapshot":
                        s=e["payload"]
                        assert s["rev"]>rev.get(s["id"],0)
                        rev[s["id"]]=s["rev"]
                assert len(rev)==9 and any(e["event"]=="room.queue" for e in events)
            try:
                msg=await asyncio.wait_for(other.recv(),.2)
            except asyncio.TimeoutError:
                pass
            else:
                raise AssertionError(("room leak",msg[:100]))
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("SELECT count(*),sum(running) FROM collaboration_rounds").fetchone()==(9,0)
            assert conn.execute("SELECT title FROM collaboration_rooms").fetchone()==("?首轮",)
            assert conn.execute("SELECT count(*) FROM messages").fetchone()==(0,)
        print(json.dumps(dict(rounds=9,requests=len(Mock.calls),events=len(events),queue_limit=20,
            scope="loopback/local-chat",pending=0,orphan=0,leak=0)))


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-rooms-") as temp, ThreadingHTTPServer(("127.0.0.1",0),Mock) as server:
        base=f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(Path(temp),base,questions=True) as (url,db):
                asyncio.run(run(url,Path(temp),base,db))
        finally:
            server.shutdown()


if __name__=="__main__":
    main()
