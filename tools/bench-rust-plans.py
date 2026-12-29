"""Windows 本机纯文本计划：不提权、无工具，合成独立工作区与回环模型。"""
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


class Model(BaseHTTPRequestHandler):
    calls=[]
    release=threading.Event()
    def log_message(self,*args):pass
    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert "tools" not in data and len(data["messages"])==2
        assert data["model"]=="offline-mock"
        prompt=data["messages"][-1]["content"]
        execute=prompt.startswith("原始任务：")
        self.calls.append((prompt,execute))
        if execute and "等待" in prompt:self.release.wait(20)
        text="文本成果" if execute else "# 合成计划 🌲\n"+prompt
        result={"choices":[{"message":{"role":"assistant","content":text},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":8,"completion_tokens":11}}
        try:
            self.send_response(200)
            self.send_header("Content-Type","application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())
        except OSError:pass

async def request(ac,path,body=None,code=200):
    result=await ac.request("POST" if body is not None else "GET",path,json=body)
    assert result.status_code==code,(path,result.status_code,result.text[:180])
    return result.json()

async def wait(ac,sid,tid,status):
    path=f"turns/sessions/{sid}"
    for _ in range(200):
        found=next(t for t in await request(ac,path) if t["id"]==tid)
        if found["status"]==status:return found
        await asyncio.sleep(.025)
    raise AssertionError((tid,status,found["status"],found["summary"]))

def plans(ac,sid):
    async def make(prompt):
        value=await request(ac,"turns",{"mode":"plan","session_id":sid,"content":prompt})
        tid=value["id"]
        state=await wait(ac,sid,tid,"awaiting_confirmation")
        assert state["plan_status"]=="proposed"
        assert state["plan_doc_path"]==f"ai/chatcoder-plan-{sid}-{tid}.md"
        return tid
    return make

def status(db,tid):
    with closing(sqlite3.connect(db)) as c:
        return c.execute("""SELECT s.permission_mode,t.status,t.plan_status,k.status,a.status
             FROM turns t JOIN sessions s ON s.id=t.session_id
             JOIN tasks k ON k.turn_id=t.id JOIN agents a ON a.id=k.agent_id WHERE t.id=?""",(tid,)).fetchone()

async def first(url,base,root,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=5) as ac:
        model=await request(ac,"models",{"name":"offline-mock","base_url":base,"context_window":32000})
        async def setup(dir,title):
            return (await request(ac,"projects",{"name":title,"path":str(dir)}))["id"]
        pid=await setup(root,"QA")
        elsewhere=root/"other"
        elsewhere.mkdir()
        wrong=await setup(elsewhere,"Other")
        async def session(project,mode):
            return (await request(ac,"sessions",{"project_id":project,"model_id":model["id"],"permission_mode":mode}))["id"]
        sid=await session(pid,"plan")
        def body(s):return {"mode":"plan","content":"不应发送","session_id":s}
        await request(ac,"turns",body(sid),409)
        folder=root/"ai"
        folder.mkdir()
        for s in (await session(wrong,"plan"),await session(pid,"readonly")):
            await request(ac,"turns",body(s),409)
            assert await request(ac,f"turns/sessions/{s}")==[]
        assert not Model.calls
        propose=plans(ac,sid)
        async with websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
            tid=await propose("编写验收说明")
            events=[]
            while True:
                raw=json.loads(await asyncio.wait_for(ws.recv(),5))
                events.append(raw["event"])
                if raw["event"]=="turn.updated" and raw["payload"]["status"]=="awaiting_confirmation":break
            assert events.count("task.proposed")==1 and "turn.interrupted" not in events,events
        file=folder/f"chatcoder-plan-{sid}-{tid}.md"
        assert file.read_text(encoding="utf-8")=="# 合成计划 🌲\n编写验收说明"
        confirm=f"turns/{tid}/plan/confirm"
        assert status(db,tid)==("plan","awaiting_confirmation","proposed","awaiting_confirmation","idle")
        before=file.read_bytes()
        file.write_text("已编辑，必须重新审核",encoding="utf8")
        await request(ac,confirm,{"accepted":True},409)
        assert len(Model.calls)==1 and status(db,tid)[1]=="awaiting_confirmation"
        file.write_bytes(before)
        await request(ac,confirm,{},422)
        await request(ac,confirm,{"accepted":"true"},422)
        results=await asyncio.gather(*(ac.post(confirm,json={"accepted":True}) for _ in range(6)))
        assert sum(r.is_success for r in results)==1 and all(r.status_code in (200,409,429) for r in results),[r.status_code for r in results]
        assert next(r.json() for r in results if r.is_success)=={"ok":True,"mode":"confirmed","permission_mode":None}
        assert (await wait(ac,sid,tid,"completed"))["plan_status"]=="done"
        assert status(db,tid)==("plan","completed","done","done","idle")
        assert len(Model.calls)==2 and Model.calls[1][1] and before.decode() in Model.calls[1][0]
        await request(ac,confirm,{"accepted":True},409)
        assert len(await request(ac,f"turns/sessions/{sid}"))==1
        messages=await request(ac,f"turns/sessions/{sid}/messages")
        assert [m["content"]["plan_status"] for m in messages if m["msg_type"]=="plan"]==["proposed","confirmed"]
        assert sum(m["sender_type"]=="user" for m in messages)==1
        assert messages[-1]["content"]["text"]=="文本成果"
        old=await propose("过期")
        decline=await propose("拒绝")
        assert status(db,old)[1:4]==("cancelled","superseded","cancelled")
        await request(ac,f"turns/{old}/plan/confirm",{"accepted":True},409)
        assert await request(ac,f"turns/{decline}/plan/confirm",{"accepted":False})=={"ok":True,"mode":"cancelled","permission_mode":None}
        assert status(db,decline)==("plan","cancelled","cancelled","cancelled","idle")
        assert len(Model.calls)==4
        # 模型正常产出时不能覆盖已有文件。
        reserved=folder/f"chatcoder-plan-{sid}-{decline+1}.md"
        reserved.write_text("保留",encoding="utf-8")
        collision=(await request(ac,"turns",body(sid)))["id"]
        await wait(ac,sid,collision,"failed")
        assert reserved.read_text(encoding="utf-8")=="保留" and status(db,collision)[2] is None
        return sid,await propose("重启待确认")

async def second(url,sid,tid):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=5) as ac:
        await request(ac,f"turns/{tid}/plan/confirm",{"accepted":True})
        await wait(ac,sid,tid,"completed")
        pending=await plans(ac,sid)("等待中断")
        await request(ac,f"turns/{pending}/plan/confirm",{"accepted":True})
        for _ in range(100):
            if Model.calls[-1][1] and "等待中断" in Model.calls[-1][0]:return pending
            await asyncio.sleep(.02)
        raise AssertionError("upstream not called")

def audit_index(db,sid,tid):
    """Only the synthetic DB, while the service is stopped."""
    import time
    assert db.name=="isolated.db" and db.parent.name.startswith("chatcoder-plan-")
    assert db.parent.parent.resolve()==Path(tempfile.gettempdir()).resolve()
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("""WITH RECURSIVE toy(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM toy WHERE n<50000)
            INSERT INTO audit_logs(session_id,turn_id,action,detail)
            SELECT CASE WHEN n%10=0 THEN ? ELSE NULL END, NULL,'fixture.test','{}' FROM toy""",(sid,))
        recent="SELECT id,session_id,turn_id,action,detail,created_at FROM audit_logs WHERE session_id=? ORDER BY id DESC LIMIT 200"
        owned="SELECT 1 FROM audit_logs WHERE session_id=? AND turn_id=? AND action='native.plan.proposed'"
        saved={}
        for name,sql,args in [("recent",recent,(sid,)),("owned",owned,(sid,tid))]:
            plan=[row[3] for row in c.execute("EXPLAIN QUERY PLAN "+sql,args)]
            assert not any("SCAN audit_logs" in row or "B-TREE" in row for row in plan),plan
            assert any("idx_rs_audit_" in row for row in plan),plan
            actual=c.execute(sql,args).fetchall()
            assert len(actual)==(200 if name=="recent" else 1)
            data={}
            for kind,stmt in [("table",sql.replace("FROM audit_logs","FROM audit_logs NOT INDEXED")),("index",sql)]:
                samples=[]
                for _ in range(20):
                    start=time.perf_counter()
                    assert c.execute(stmt,args).fetchall()==actual
                    samples.append((time.perf_counter()-start)*1000)
                data[kind]=round(sorted(samples)[18],3)
            saved[name]={"plan":plan,"p95_ms":data}
        print(json.dumps(saved))

def main():
    host=ThreadingHTTPServer(("127.0.0.1",0),Model)
    threading.Thread(target=host.serve_forever,daemon=True).start()
    base=f"http://127.0.0.1:{host.server_port}/v1"
    try:
        with tempfile.TemporaryDirectory(prefix="chatcoder-plan-") as folder:
            root=Path(folder).resolve(strict=True)
            with service(root,base,plans=True) as (url,db):sid,tid=asyncio.run(first(url,base,root,db))
            audit_index(db,sid,tid)
            with service(root,base,plans=True,restart=True) as (url,db):retry=asyncio.run(second(url,sid,tid))
            calls=len(Model.calls)
            Model.release.set()
            with service(root,base,plans=True,restart=True) as (url,db):
                assert status(db,retry)==("plan","failed","confirmed","failed","idle")
                assert len(Model.calls)==calls
                assert httpx.post(url+f"/api/turns/{retry}/plan/confirm",json={"accepted":True},trust_env=False).status_code==409
                assert len(Model.calls)==calls
            print(json.dumps({"calls":calls,"confirmConcurrent":6,"confirmUnique":1,"stale":1,"decline":1,"unchangedMode":True,"tamperRejected":1,"collisionPreserved":1,"restart":2,"reissued":0}))
    finally:
        Model.release.set()
        host.shutdown()
        host.server_close()

if __name__=="__main__":main()
