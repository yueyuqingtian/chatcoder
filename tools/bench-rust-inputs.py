"""只在新建临时库、回环模型上验证运行中追加/建议消费/同轮恢复/去重与泄漏。"""
import asyncio
from contextlib import closing
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading

import httpx
import websockets

service=runpy.run_path(str(Path(__file__).with_name("bench-rust-generation.py")))["service"]


class Model(BaseHTTPRequestHandler):
    log=[]
    gate=threading.Event()

    def log_message(self,*args):pass

    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        msgs=body["messages"]
        prompt=msgs[-1]["content"]
        Model.log.append([(m["role"],m["content"]) for m in msgs])
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.end_headers()
        def send(**data):
            self.wfile.write(("data: "+json.dumps(data,ensure_ascii=False)+"\n\n").encode())
        try:
            if prompt=="确认":
                args=json.dumps({"questions":[{"question":"下一步？"}]})
                delta={"tool_calls":[{"index":0,"id":"ask","type":"function","function":{"name":"ask_user_question","arguments":args}}]}
                reason="tool_calls"
            else:
                delta={"content":"第一个回答" if prompt=="等待" else "执行结束"}
                reason="stop"
            send(choices=[{"delta":delta}])
            if prompt=="等待":
                assert Model.gate.wait(10)
            send(choices=[{"finish_reason":reason,"delta":{}}],usage={"prompt_tokens":6,"completion_tokens":4})
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:pass


async def run(url,root,base,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=8) as client:
        async def post(path,/,code=200,**body):
            r=await client.post(path,json=body or None)
            assert r.status_code==code,(path,r.status_code,r.text[:180])
            return r.json()
        mid=(await post("models",name="qa-chat",base_url=base,context_window=8192))["id"]
        pid=(await post("projects",name="测试",path=str(root)))["id"]
        async def create(model=mid):
            return (await post("sessions",project_id=pid,title="测试",model_id=model))["id"]
        async def watch(sid):
            return await websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None)
        async def until(ws,kind):
            events=[]
            for _ in range(128):
                e=json.loads(await asyncio.wait_for(ws.recv(),5))
                events.append(e)
                if e["event"]==kind:return events
            raise AssertionError(kind)
        def suggest(sid,key):
            with closing(sqlite3.connect(db)) as c,c:
                c.execute("INSERT INTO task_suggestions(id,session_id,payload_json,status) VALUES(?,?,?,'pending')",
                    (key,sid,json.dumps({"title":"合成建议","summary":"继续改进","steps":["检查","补充"]})))
        sid=await create()
        ws=await watch(sid)
        try:
            tid=(await post("turns",session_id=sid,content="等待"))["id"]
            await until(ws,"token.delta")
            path=f"turns/{tid}/inputs"
            await post(path,content="不支持",attachments=[{}],code=409)
            assert all(r["queued"] for r in await asyncio.gather(
                *(post(path,request_id="same",content="追加一") for _ in range(8))))
            await post(path,request_id="same",content="重复编号",code=409)
            assert (await post(path,request_id="second",content="追加二",model_id=mid))["queued"]
            suggest(sid,1)
            assert await post("suggestions/1/accept")=={"session_id":sid,"turn_id":tid,"title":"合成建议"}
            await post("suggestions/1/accept",code=400)
            Model.gate.set()
            events=await until(ws,"session.completed")
            assert events[-2]["event"]=="turn.completed"
            assert [e["payload"]["request_id"] for e in events if e["event"]=="user_input.injected"]==["same","second"]
            users=[e["payload"]["msg"] for e in events if e["event"]=="message.created" and e["payload"]["msg"]["sender_type"]=="user"]
            assert len(users)==3 and all(m["turn_id"]==tid for m in users)
            assert Model.log[1]==[("user","等待"),("assistant","第一个回答"),("user","追加一"),("user","追加二"),
                ("user","[用户接受了下一步建议「合成建议」]\n继续改进\n步骤：\n1. 检查\n2. 补充")],Model.log
            assert (await post(path,request_id="stale",content="关闭后"))["queued"] is False
            with closing(sqlite3.connect(db)) as c:
                assert c.execute("SELECT token_usage FROM turns WHERE id=?",(tid,)).fetchone()==(20,)
                assert c.execute("SELECT count(*) FROM messages WHERE session_id=? AND turn_id=?",(sid,tid)).fetchone()==(6,)
            # 等待提问时追加，在工具回复之后、下一次推理之前消费。
            tid=(await post("turns",session_id=sid,content="确认",mode="agent"))["id"]
            question=(await until(ws,"approval.request"))[-1]["payload"]["approval_id"]
            assert (await post(f"turns/{tid}/inputs",content="附加说明"))["queued"]
            await ws.send(json.dumps({"event":"approval.response","payload":{"approval_id":question,"approved":True,"answer":{"0":"同意"}}}))
            await until(ws,"session.completed")
            assert Model.log[-1][-1]==("user","附加说明") and Model.log[-1][-2][0]=="tool"
            # 空闲接受只新建一轮；并发请求即使触发重试也不能重复执行。
            suggest(sid,2)
            results=await asyncio.gather(*(client.post("suggestions/2/accept") for _ in range(4)))
            assert sorted(r.status_code for r in results)==[200,400,400,400],[r.status_code for r in results]
            await until(ws,"session.completed")
            assert Model.log[-1][-1]==("user","继续改进\n步骤：\n1. 检查\n2. 补充")
        finally:
            Model.gate.set()
            await ws.close()
        no_model=await create(None)
        suggest(no_model,3)
        await post("suggestions/3/accept",code=400)
        resume=await create()
        with closing(sqlite3.connect(db)) as c,c:
            msg=c.execute("INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,'user','text',?,0,0)",
                          (resume,json.dumps({"text":"原始任务","model_id":mid}))).lastrowid
            tid=c.execute("INSERT INTO turns(session_id,user_message_id,inherited,status,token_usage,started_at) VALUES(?,?,0,'interrupted',0,CURRENT_TIMESTAMP)",
                          (resume,msg)).lastrowid
            c.execute("UPDATE messages SET turn_id=? WHERE id=?",(tid,msg))
        # tool_calls 按会话/任务/时间归属，没有 turn_id 列。造一条同会话外部操作，必须拒绝续跑。
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("INSERT INTO tool_calls(session_id,call_key,tool_name,status) VALUES(?,'synthetic','not-executed','completed')",(resume,))
        await post(f"turns/{tid}/resume",code=409)
        with closing(sqlite3.connect(db)) as c,c:
            assert c.execute("SELECT status FROM turns WHERE id=?",(tid,)).fetchone()==("interrupted",)
            c.execute("DELETE FROM tool_calls WHERE session_id=? AND call_key='synthetic'",(resume,))
        ws=await watch(resume)
        try:
            started=await post(f"turns/{tid}/resume")
            assert started["id"]==tid and started["user_message_id"]==msg and started["status"]=="running"
            events=await until(ws,"session.completed")
            assert events[-2]["event"]=="turn.completed"
            assert Model.log[-1]==[("user","原始任务")]
            assert not any(e["event"]=="message.created" and e["payload"]["msg"]["sender_type"]=="user" for e in events)
            await post(f"turns/{tid}/resume",code=400)
        finally:await ws.close()
        with closing(sqlite3.connect(db)) as c:
            assert c.execute("SELECT id,status FROM task_suggestions ORDER BY id").fetchall()==[(1,"accepted"),(2,"accepted"),(3,"pending")]
            assert c.execute("SELECT count(*) FROM turns WHERE status='running'").fetchone()==(0,)
            assert c.execute("SELECT count(*) FROM messages WHERE session_id=? AND sender_type='user'",(resume,)).fetchone()==(1,)
            assert c.execute("SELECT status,count(*) FROM turns GROUP BY status").fetchall()==[("completed",4)]
        # 此处以本进程新建的文本会话操作；绝不在用户数据库调用回滚。
        ws=await watch(resume)
        try:
            view=(await client.get(f"turns/{tid}/rollback_preview")).json()
            assert view["affected"]=={"tasks":0,"messages":2} and view["files"]==[]
            with closing(sqlite3.connect(db)) as c,c:
                c.execute("INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary) VALUES(?,?,'synthetic','missing.txt',0)",(resume,tid))
            await post(f"turns/{tid}/rollback?allow_partial=true",code=409)
            with closing(sqlite3.connect(db)) as c,c:
                assert c.execute("SELECT count(*) FROM messages WHERE session_id=? AND NOT deleted",(resume,)).fetchone()==(2,)
                c.execute("DELETE FROM rollback_writes WHERE session_id=? AND turn_id=? AND tool='synthetic'",(resume,tid))
            rolled=await post(f"turns/{tid}/rollback")
            assert rolled["user_message"]=="原始任务" and rolled["rolled_back_msgs"]==2
            e=json.loads(await asyncio.wait_for(ws.recv(),4))
            assert e["event"]=="turn.rolled_back" and e["payload"]["turn_id"]==tid
            await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
            a=json.loads(await asyncio.wait_for(ws.recv(),4))
            b=json.loads(await asyncio.wait_for(ws.recv(),4))
            assert a==e and b["event"]=="sync.response" and b["payload"]["count"]==1
            await post(f"turns/{tid}/rollback",code=400)
        finally:await ws.close()
        assert len(Model.log)==6
        print(json.dumps({"turns":4,"model":6,"concurrentDuplicateInputs":8,"concurrentAcceptance":4,
                          "accepted":2,"pendingAfterRefusal":1,"orphan":0,"resumed":1,"rollback":1,"rollbackReplay":1}))


if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="chatcoder-input-") as root,ThreadingHTTPServer(("127.0.0.1",0),Model) as server:
        base=f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(Path(root),base,questions=True) as (url,db):
                asyncio.run(run(url,Path(root),base,db))
        finally:server.shutdown()
