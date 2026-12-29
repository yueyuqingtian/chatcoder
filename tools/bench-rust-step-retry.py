"""显式授权的合成只读步骤。专属临时 SQLite、HTTP、WS、回环无凭证模型，不执行命令。"""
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

harness=runpy.run_path(str(Path(__file__).with_name("bench-rust-workflows.py")))
service,post,wait=harness["service"],harness["post"],harness["wait"]


class Model(BaseHTTPRequestHandler):
    calls=[]
    held=threading.Event()
    def log_message(self,*args):pass
    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert "tools" not in data and len(data["messages"])==2
        task=data["messages"][-1]["content"]
        self.calls.append(task)
        if task.startswith("等待"):self.held.wait(15)
        if task=="上游失败":
            self.send_error(503)
            return
        reply={"choices":[{"message":{"role":"assistant","content":"复核:"+task},"finish_reason":"stop"}],
               "usage":{"prompt_tokens":9,"completion_tokens":7}}
        try:
            self.send_response(200)
            self.send_header("Content-Type","application/json")
            self.end_headers()
            self.wfile.write(json.dumps(reply).encode())
        except OSError:pass


def fixture(db,sid,mid):
    assert db.parent.name.startswith("chatcoder-workflows-") and db.name=="isolated.db"
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO turns(id,session_id,status,token_usage) VALUES(19,?,'done',0)",(sid,))
        for n,title in enumerate(["等待取消","只读成功","上游失败","执行型","等待全停","等待重启"],1):
            c.execute("""INSERT INTO agents(id,session_id,turn_id,model_id,kind,subagent_mode,name,status)
              VALUES(?,?,19,?,'sub',?,'QA','failed')""",(n,sid,mid,"agent" if n==4 else "readonly"))
            c.execute("""INSERT INTO tasks(id,session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage)
              VALUES(?,?,19,'step',0,?,?,'failed',1,0)""",(n,sid,title,n))
        c.execute("INSERT INTO agents(id,session_id,turn_id,model_id,kind,name,status) VALUES(88,?,19,?,'sub','QA','running')",(sid,mid))
        c.execute("INSERT INTO tasks(id,session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage) VALUES(88,?,19,'sub',0,'遗留',88,'in_progress',1,0)",(sid,))
        c.execute("INSERT INTO agents(id,session_id,turn_id,model_id,kind,name,status) VALUES(89,?,19,?,'main','QA','running')",(sid,mid))


def row(db,n):
    with closing(sqlite3.connect(db)) as c:
        return c.execute("SELECT t.status,t.agent_id,t.note,a.status FROM tasks t JOIN agents a ON t.agent_id=a.id WHERE t.id=?",(n,)).fetchone()


async def scenario(url,project,base,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=10) as ac:
        mid=(await post(ac,"models",name="qa-chat",base_url=base,context_window=8192))["id"]
        pid=(await post(ac,"projects",name="合成",path=str(project)))["id"]
        sid=(await post(ac,"sessions",project_id=pid,title="QA",model_id=mid))["id"]
        fixture(db,sid,mid)
        def retry(n):return "turns/19/tasks/"+str(n)+"/retry"
        def cancel(a,s=sid):return "turns/sessions/"+str(s)+"/subagents/"+str(a)+"/cancel"
        async def status(n,s):
            async def check():return row(db,n)[0]==s
            await wait(check)
        async def sent(name):
            async def check():return name in Model.calls
            await wait(check)
        await post(ac,retry(4),409)
        assert row(db,4)[0]=="failed" and not Model.calls
        async with websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
            replies=await asyncio.gather(*(ac.post(retry(1)) for _ in range(6)))
            assert sorted(r.status_code for r in replies)==[200]+[409]*5,[r.status_code for r in replies]
            await sent("等待取消")
            aid=row(db,1)[1]
            assert not (await post(ac,cancel(aid,sid+1)))["healed"]
            assert row(db,1)[0]=="running"
            assert (await ac.delete(f"sessions/{sid}?permanent=true")).status_code==409
            assert row(db,1)[0]=="running"
            assert (await post(ac,cancel(aid)))["result"]=="cancelled"
            assert not (await post(ac,cancel(aid)))["healed"]
            assert row(db,1)[0::3]==("cancelled","terminated")
            assert (await post(ac,cancel(88)))["healed"] and not (await post(ac,cancel(88)))["healed"]
            assert row(db,88)[0::3]==("cancelled","terminated")
            assert not (await post(ac,cancel(89)))["healed"]
            await post(ac,retry(2))
            await status(2,"done")
            assert row(db,2)[2:] == ("复核:只读成功","done"),row(db,2)
            await post(ac,retry(2),409)
            messages=[]
            for _ in range(20):
                event=json.loads(await asyncio.wait_for(ws.recv(),4))
                messages.append(event["event"])
                if event["event"]=="task.updated" and event["payload"]["status"]=="done":break
            assert messages.count("message.created")==1 and "token.delta" not in messages,messages
        await post(ac,retry(3))
        await sent("上游失败")
        await status(3,"failed")
        await post(ac,retry(5))
        await sent("等待全停")
        assert (await post(ac,f"sessions/{sid}/stop"))["agent_managers"]==1
        await status(5,"cancelled")
        await post(ac,retry(6))
        await sent("等待重启")
        assert len(Model.calls)==5


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-workflows-") as tmp, ThreadingHTTPServer(("127.0.0.1",0),Model) as server:
        root=Path(tmp)
        base=f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(root,base,workflows=True,steps=True) as (url,db):
                asyncio.run(scenario(url,root,base,db))
            Model.held.set()
            with service(root,base,workflows=True,steps=True,restart=True) as (url,db):
                assert row(db,6)[0::3]==("cancelled","terminated")
                with closing(sqlite3.connect(db)) as c:
                    assert c.execute("SELECT status FROM agents WHERE id=89").fetchone()==("running",)
                    assert c.execute("SELECT thread_id,sender_id,token_usage FROM messages").fetchall()==[(row(db,2)[1],row(db,2)[1],16)]
                    assert c.execute("SELECT count(*) FROM tasks WHERE status='running'").fetchone()==(0,)
                assert len(Model.calls)==5
            print(json.dumps(dict(requests=5,repeated=6,accepted=1,success=1,failed=1,cancelled=3,
                restart=True,interruptedReissued=0,manualHeal=1,wrongScope=0)))
        finally:
            Model.held.set()
            server.shutdown()


if __name__=="__main__":
    main()
