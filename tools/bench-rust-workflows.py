"""本机合成文本 DAG：真实 HTTP+WS、回环模型、取消与重启；不运行工具或外部请求。"""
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
    requests=[]
    gate=threading.Event()
    bad_once=True
    def log_message(self,*args):pass
    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert not body.get("tools")
        messages=body["messages"]
        source=json.loads(messages[1]["content"])
        label=source["task"]
        Model.requests.append((label,messages))
        if label=="失败一次" and Model.bad_once:
            Model.bad_once=False
            self.send_error(503)
            return
        if label.startswith("等待") and len(messages)==2:
            Model.gate.wait(15)
        sent={"choices":[{"message":{"content":"答复:"+label},"finish_reason":"stop"}],
              "usage":{"prompt_tokens":9,"completion_tokens":7}}
        try:
            self.send_response(200)
            self.send_header("Content-Type","application/json")
            self.end_headers()
            self.wfile.write(json.dumps(sent).encode())
        except OSError:pass


def seed(db,sid,pid,steps):
    assert db.parent.name.startswith("chatcoder-workflows-") and db.name=="isolated.db"
    graph={"flows":[{"key":"main","nodes":[{"key":step[0]} for step in steps]}]}
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("""INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,
          rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq,graph_json)
          VALUES(?,?,'program','QA','合成','文本','draft',0,0,0,10000,'','shared',1,0,?)""",(pid,sid,json.dumps(graph)))
        c.execute("""INSERT INTO workflow_runs(id,session_id,parent_run_id,package_key,kind,title,goal,rationale,status,resume_count,
          rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
          VALUES(?,?,?,'main','flow','主流程','','','draft',0,0,0,0,'','shared',1,0)""",(pid+1,sid,pid))
        for key,kind,task,deps in steps:
            c.execute("""INSERT INTO workflow_nodes(run_id,node_key,title,kind,task,inputs_json,status,attempt_no,
             rework_round,token_used,updated_seq,question) VALUES(?,?,?,?,?,?,'pending',0,0,0,0,?)""",
                (pid+1,key,key,kind,task,json.dumps(deps),"继续吗？" if kind=="gate" else None))


async def wait(fn):
    for _ in range(260):
        value=await fn()
        if value:return value
        await asyncio.sleep(.05)
    raise AssertionError("等待合成流程超时")


def root(pid):return f"workflows/{pid}"


async def observe(ac,pid,status):
    async def check():
        reply=await ac.get(root(pid))
        snap=reply.json()
        assert reply.status_code==200,snap
        if snap["run"]["status"]=="failed" and status!="failed":raise AssertionError(snap["flows"])
        return snap if snap["run"]["status"]==status else None
    return await wait(check)


async def post(ac,path,/,code=200,**body):
    reply=await ac.post(path,json=body or None)
    assert reply.status_code==code,(path,reply.status_code,reply.text[:400])
    return reply.json()

async def scenario(url,project,base,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=10) as ac:
        mid=(await post(ac,"models",name="qa-chat",base_url=base,context_window=8192))["id"]
        project_id=(await post(ac,"projects",name="合成",path=str(project)))["id"]
        sid=(await post(ac,"sessions",project_id=project_id,title="QA",model_id=mid))["id"]
        r=await ac.put("settings/global",json={"workflow_max_concurrent_global":2,
            "workflow_max_concurrent_per_session":1,"workflow_max_parallel_nodes_per_flow":1})
        assert r.status_code==200,r.status_code
        seed(db,sid,1,[("first","explore","等待补充",[]),("confirm","gate","",["first"]),("review","review","审阅",["first","confirm"])])
        seed(db,sid,3,[("first","explore","排队",[])])
        async with websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
            start=await post(ac,root(1)+"/start")
            assert start["run"]["status"]=="running"
            await post(ac,root(1)+"/start",409)
            async def requests():
                return bool(Model.requests)
            await wait(requests)
            await post(ac,root(3)+"/start")
            pool=(await ac.get("workflows/pool")).json()
            assert pool["session"]["in_use"]=={str(sid):1} and pool["queued"]==1,pool
            assert len(Model.requests)==1
            await post(ac,root(1)+"/nodes/main/first/note",content="补充事实")
            await post(ac,root(1)+"/nodes/main/confirm/note",409,content="不应送达")
            Model.gate.set()
            await observe(ac,1,"waiting_human")
            await observe(ac,3,"done")
            assert (await ac.get("workflows/pool")).json()["programs"]=={"running":1,"paused":0}
            assert Model.requests[1][1][-1]=={"role":"user","content":"补充事实"}
            await post(ac,root(1)+"/gates/main/confirm",409,decision="rework")
            await post(ac,root(1)+"/gates/main/confirm",decision="approve")
            done=await observe(ac,1,"done")
            assert done["run"]["token_used"]==48,done["run"]
            assert len(Model.requests)==4 and Model.requests[-1][0]=="审阅"
            assert "答复:等待补充" in Model.requests[-1][1][1]["content"]
            events=(await ac.get(root(1)+"/events")).json()
            assert [e["seq"] for e in events]==list(range(1,len(events)+1))
            assert len(events)==done["run"]["last_seq"]
            real=[]
            while len(real)<len(events):
                item=json.loads(await asyncio.wait_for(ws.recv(),4))
                assert item["event"] not in {"token.delta","message.created"}
                if item["payload"].get("run_id")==1:
                    real.append((item["event"],item["payload"]["run_seq"]))
            assert real==[(e["type"],e["seq"]) for e in events]
            assert sum(e["type"]=="workflow.gate.opened" for e in events)==1
        seed(db,sid,5,[("first","explore","失败一次",[])])
        await post(ac,root(5)+"/start")
        await observe(ac,5,"failed")
        await post(ac,root(5)+"/nodes/main/first/retry",mode="fresh")
        await observe(ac,5,"done")
        attempts=(await ac.get(root(5)+"/nodes/main/first/attempts")).json()
        assert [a["status"] for a in attempts]==["failed","done"],attempts
        seed(db,sid,7,[("gate","gate","",[])])
        await post(ac,root(7)+"/start")
        await observe(ac,7,"waiting_human")
        await post(ac,root(7)+"/gates/main/gate",decision="abort")
        await observe(ac,7,"failed")
        seed(db,sid,9,[("unsafe","execute","不应调用",[])])
        await post(ac,root(9)+"/start",409)
        assert (await ac.get(root(9))).json()["run"]["status"]=="draft"
        assert not any(x[0]=="不应调用" for x in Model.requests)
        for run_id,action in [(11,"pause"),(13,"cancel"),(15,"restart")]:
            Model.gate.clear()
            label="等待"+action
            seed(db,sid,run_id,[("work","explore",label,[])])
            await post(ac,root(run_id)+"/start")
            async def sent():
                return Model.requests[-1][0]==label
            await wait(sent)
            if action=="restart":break
            await post(ac,root(run_id)+"/"+action)
            await observe(ac,run_id,"paused" if action=="pause" else "cancelled")
            assert (await ac.get("workflows/pool")).json()["global"]["in_use"]==0
            Model.gate.set()
            if action=="pause":
                await post(ac,root(run_id)+"/resume",note="保留")
                snap=await observe(ac,run_id,"done")
                assert snap["run"]["resume_count"]==1
        return len(events)

async def recover(url,db):
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=10) as ac:
        paused=await observe(ac,15,"paused")
        assert paused["run"]["pause_kind"]=="restart"
        assert paused["flows"][0]["nodes"][0]["status"]=="interrupted"
        await post(ac,root(15)+"/resume",note="继续")
        await observe(ac,15,"done")
        assert (await ac.get("workflows/pool")).json()["global"]["in_use"]==0
        attempts=(await ac.get(root(15)+"/nodes/main/work/attempts")).json()
        assert [a["status"] for a in attempts]==["interrupted","done"],attempts
        assert attempts[1]["mode"]=="checkpoint"
        with closing(sqlite3.connect(db)) as c:
            assert c.execute("SELECT count(*) FROM agents WHERE status='running'").fetchone()==(0,)
            assert c.execute("SELECT count(*) FROM workflow_nodes WHERE status IN ('queued','running')").fetchone()==(0,)
            assert c.execute("SELECT count(*) FROM messages").fetchone()==(0,)
            assert c.execute("SELECT count(*) FROM workflow_messages WHERE kind='note'").fetchone()==(1,)
            assert not c.execute("PRAGMA foreign_key_check").fetchall()


if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="chatcoder-workflows-") as name,ThreadingHTTPServer(("127.0.0.1",0),Model) as server:
        base=f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        rootdir=Path(name)
        try:
            with service(rootdir,base,workflows=True) as (url,db):
                events=asyncio.run(scenario(url,rootdir,base,db))
            Model.gate.set()
            with service(rootdir,base,workflows=True,restart=True) as (url,db):
                asyncio.run(recover(url,db))
            print(json.dumps({"programs":8,"modelCalls":len(Model.requests),"firstWS":events,"gate":2,
              "queue":1,"note":1,"retry":1,"restart":1,"cancel":1,"stale":0,"orphan":0}))
        finally:
            Model.gate.set()
            server.shutdown()
