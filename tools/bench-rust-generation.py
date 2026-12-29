"""仅在本机新进程上的 OpenAI 兼容合成模型验证真实 POST /turns，不需要凭证或 Python 服务。"""
import asyncio
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import sys
import threading
import time

import httpx
import websockets


class Local(BaseHTTPRequestHandler):
    calls=[]
    def log_message(self,*args):
        pass

    def do_POST(self):
        assert self.path=="/v1/chat/completions"
        assert not self.headers.get("Authorization")
        query=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert query["model"]=="offline-mock" and query["stream"] and query["messages"][-1]["role"]=="user"
        assert query["temperature"]==0.35 and query["max_tokens"]==1400
        kind=query["messages"][-1]["content"]
        Local.calls.append(kind)
        if kind=="reply-json":
            assert [item["role"] for item in query["messages"]]==["user","assistant","user"]
            body=json.dumps({"choices":[{"message":{"content":"JSON reply"},"finish_reason":"stop"}]}).encode()
            self.send_response(200);self.send_header("Content-Type","application/json");self.end_headers()
            self.wfile.write(body)
            return
        if kind=="unavailable":
            self.send_response(503);self.end_headers()
            return
        self.send_response(200);self.send_header("Content-Type","text/event-stream");self.end_headers()
        def send(data):
            msg=("data: "+json.dumps(data,ensure_ascii=False)+"\r\n\r\n").encode("utf8")
            # 刻意从 Unicode 码点中间分块，检查 SSE 解码器对不同 TCP 切片的容忍。
            idx=msg.find("林".encode("utf8"))+1
            self.wfile.write(msg[:idx]);self.wfile.flush();time.sleep(.002)
            self.wfile.write(msg[idx:]);self.wfile.flush()
        def delta(**parts):
            send({"choices":[{"delta":parts}]})
        try:
            delta(reasoning_content="步骤")
            delta(content="林")
            if kind=="break":return
            if kind.startswith("cancel"):time.sleep(1.0)
            if kind=="hold":time.sleep(1.5)
            delta(content="海🧩")
            send({"choices":[{"finish_reason":"stop","delta":{}}]})
            send({"choices":[],"usage":{"prompt_tokens":102,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":32}}})
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:
            return

def approved():
    stub = Path(__file__).resolve().parent/"backend-qa/mcp-offline.py"
    return {"name":"isolated","command":sys.executable,"args":["-I","-B",str(stub)]}


@contextmanager
def service(root,base,*,formats=False,questions=False,workflows=False,restart=False,steps=False,plans=False,documents=False):
    target=Path(os.environ.get("CARGO_TARGET_DIR",Path(__file__).resolve().parents[1]/"server-rs/target"))
    exe=target/"release"/("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs")
    db=root/"isolated.db"
    env={k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","PATHEXT","SYSTEMDRIVE"}}
    env.update(CHATCODER_SQLITE=str(db),CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions",
               SERVER_PORT="0",HOME=str(root),TEMP=str(root),TMP=str(root),USERPROFILE=str(root))
    if workflows:
        assert root.name.startswith("chatcoder-workflows-") and root.parent.resolve()==Path(tempfile.gettempdir()).resolve()
        assert base.startswith("http://127.0.0.1:") and base.endswith("/v1")
        env["CHATCODER_LOCAL_WORKFLOWS"]="1"
    if steps:
        assert workflows and root.name.startswith("chatcoder-workflows-")
        env["CHATCODER_LOCAL_STEP_RETRY"]="1"
    if plans:
        assert root.name.startswith("chatcoder-plan-") and root.parent.resolve()==Path(tempfile.gettempdir()).resolve()
        assert base.startswith("http://127.0.0.1:") and base.endswith("/v1")
        env["CHATCODER_LOCAL_PLAN_ROOT"]=str(root)
    if documents:
        assert root.name.startswith("chatcoder-docs-") and root.parent.resolve()==Path(tempfile.gettempdir()).resolve()
        assert base.startswith("http://127.0.0.1:") and base.endswith("/v1")
        env.update(UPLOADS_DIR=str(root/"uploads"),CHATCODER_LOCAL_TEXT_UPLOAD_ROOT=str(root/"uploads"))
    if restart:
        assert (workflows or plans or documents) and db.is_file() and not db.is_symlink()
    if questions:
        env["CHATCODER_LOCAL_QUESTIONS"]="1"
    if formats:
        assert base.startswith("http://127.0.0.1:") and base.endswith("/v1")
        env.update(CHATCODER_LOCAL_RESPONSES_URL=base+"/responses",CHATCODER_LOCAL_MESSAGES_URL=base+"/messages",
                   CHATCODER_LOCAL_OLLAMA_URL=base[:-3]+"/api/chat",CHATCODER_LOCAL_GEMINI_ROOT=base+"beta")
    env["CHATCODER_LOCAL_MCP_CATALOG"]=json.dumps([approved()])
    with (root/"server.log").open("wb") as log:
        p=subprocess.Popen([str(exe.resolve(strict=True)),"--writable" if restart else "--init-empty"],cwd=root,env=env,stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        try:
            ready=json.loads(p.stdout.readline())
            assert ready["pid"]==p.pid and ready["engine"]=="rust"
            url="http://127.0.0.1:"+str(int(ready["port"]))
            yield url,db
            if os.getenv("CHATCODER_QA_PROOF"):
                import runpy
                file=Path(__file__).resolve().parent/"backend-qa"/"http_observations.py"
                runpy.run_path(str(file))["observe"](url,exe,root.parent)
        finally:
            if p.poll() is None:p.terminate()
            p.wait(timeout=5)


async def check(url,root,base):
    report={}
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=5) as ac:
        async def req(method,path,body=None,status=200):
            reply=await ac.request(method,path,json=body)
            assert reply.status_code==status,(path,reply.status_code,reply.text[:150])
            return reply.json()
        await req("PUT","settings/global",{"agent_text_temperature":0.35,"agent_max_output_tokens":1400})
        model=await req("POST","models",{"name":"offline-mock","base_url":base,"context_window":16000})
        pid=(await req("POST","projects",{"name":"合成","path":str(root)}))["id"]
        async def create():
            return (await req("POST","sessions",{"project_id":pid,"title":"合成","model_id":model["id"]}))["id"]
        sid=await create()
        root_path=f"turns/sessions/{sid}"
        async def chat(text,status=200,s=sid):
            return await req("POST","turns",{"content":text,"session_id":s},status)
        async def receive(ws):
            return json.loads(await asyncio.wait_for(ws.recv(),5))
        await chat("no session",404,999)
        await req("POST","turns",{"session_id":sid,"content":"attachment","attachments":[{}]},409)
        assert not await req("GET",root_path+"/messages")
        async with websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
            await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
            assert (await receive(ws))["event"]=="sync.response"
            for mode,outcome in [
                ("hello","completed"),("reply-json","completed"),("cancel-rest","cancelled"),
                ("cancel-ws","cancelled"),("cancel-session","cancelled"),("break","failed"),("unavailable","failed"),("recover","completed")]:
                before=time.perf_counter()
                turn=await chat(mode)
                tid=turn["id"]
                assert turn["status"]=="running"
                events=[];texts=[];cancelled=False;started=None
                while True:
                    m=await receive(ws);ev=m["event"];data=m["payload"]
                    events.append(ev)
                    if ev=="token.delta":
                        texts.append(data["delta"])
                        if outcome=="cancelled" and not cancelled:
                            await chat("must-not-create",409)
                            cancelled=True;started=time.perf_counter()
                            if mode=="cancel-rest":
                                assert (await req("POST",f"turns/{tid}/cancel?source=main"))["ok"]
                            elif mode=="cancel-session":
                                assert (await req("POST",f"sessions/{sid}/stop"))=={"ok":True,"turns":1,"workflows_paused":0,"wakeup_cancelled":0,"agent_managers":0}
                            else:
                                await ws.send(json.dumps({"event":"cancel","payload":{"turn_id":tid}}))
                    if ev=="session.completed":break
                assert events[:3]==["session.updated","message.created","turn.started"],events
                assert events[-3:]==["turn.updated",{"completed":"turn.completed","cancelled":"turn.interrupted","failed":"turn.failed"}[outcome],"session.completed"]
                if mode=="cancel-ws":assert "ack" in events
                if mode in ("hello","recover"):assert "".join(texts)=="林海🧩"
                if mode=="reply-json":assert "".join(texts)=="JSON reply"
                if outcome=="cancelled":assert texts==["林"]
                elapsed=round((time.perf_counter()-(started or before))*1000,1)
                if started:assert elapsed<700
                saved=(await req("GET",root_path))[0]
                assert saved["status"]==outcome
                if mode=="hello":
                    assert saved["token_usage"]==117
                    records=await req("GET","usage/records")
                    assert records["total"]==1 and records["items"][0]["cached"]==32
                msgs=[m for m in await req("GET",root_path+"/messages") if m["turn_id"]==tid]
                assert msgs[0]["content"]["text"]==mode and msgs[0]["id"]==turn["user_message_id"]
                if texts:assert [m["content"]["text"] for m in msgs if m["msg_type"]=="text" and m["sender_type"]=="agent"]==["".join(texts)]
                if outcome=="failed":assert msgs[-1]["sender_type"]=="system"
                report[mode]={"status":outcome,"events":len(events),"cancelMs" if started else "durationMs":elapsed}
        # 4 路模型均等待时，一次业务读仍可取得连接；第 5 路立即限流，不能排长队。
        extra=[await create() for _ in range(5)]
        results=await asyncio.gather(*(chat("hold",s=s) for s in extra[:4]))
        before=time.perf_counter()
        await chat("throttled",429,extra[-1]);await req("GET","sessions")
        wait=round((time.perf_counter()-before)*1000,1)
        assert wait<900
        for t in results:assert (await req("POST",f"turns/{t['id']}/cancel"))["ok"]
        for _ in range(50):
            if not any(s["has_running"] for s in await req("GET","sessions")):break
            await asyncio.sleep(.02)
        else:raise AssertionError("取消后仍有执行中的记录")
        summary=await req("GET",f"diagnostics/context?session_id={sid}")
        assert summary["events"] and all(e["session_id"]==sid and e["messages"]==len(e["roles"]) and e["last"]=="user" for e in summary["events"])
        assert all("content" not in e and "text" not in e and "arguments" not in e for e in summary["events"])
        assert (await req("GET","diagnostics/context?session_id=999999"))["events"]==[]
        report["shapeOnly"]=len(summary["events"])
        report["fourPending"]={"overflow":429,"readMs":wait,"outstanding":0}
        # 手动运行进入同一原生文本引擎，不改变原排程。
        scheduled=await req("POST","scheduled-tasks",{"session_id":sid,"name":"本地合成排程","prompt":"scheduled","cron":"30 6 * * *"})
        result=await req("POST","scheduled-tasks/1/run")
        assert result["task_id"]==scheduled["id"] and result["ok"]
        for _ in range(50):
            current=(await req("GET","scheduled-tasks"))[0]
            if current["last_status"]=="ok":break
            await asyncio.sleep(.02)
        else:raise AssertionError("试跑未完成")
        assert current["next_run_at"]==scheduled["next_run_at"]
        final=await req("GET",root_path+"/messages")
        assert final[-3]["content"]["scheduled_task_name"]=="本地合成排程"
        report["scheduled"]={"status":"ok","unchanged":True}
        server=await req("POST","mcp-servers",{**approved(),"is_active":False})
        path=f"mcp-servers/{server['id']}"
        refreshed=await req("POST",path+"/refresh-tools")
        assert refreshed["count"]==2
        assert [tool["name"] for tool in refreshed["server"]["tools"]]==["sample_0","sample_1"]
        reads=[asyncio.create_task(req("POST",path+"/refresh-tools",status=409)) for _ in range(2)]
        await asyncio.sleep(.09)
        before=time.perf_counter()
        await req("POST",path+"/refresh-tools",status=429)
        await req("GET","sessions")
        changed=await req("PATCH",path,{"args":["unapproved"]})
        assert changed["tools"] is None
        ms=round(1000*(time.perf_counter()-before),1)
        assert ms<250
        await asyncio.gather(*reads)
        await req("POST",path+"/refresh-tools",status=403)
        await req("DELETE",path)
        report["mcp"]={"pages":2,"tools":2,"stale":409,"overflow":429,"notApproved":403,"busyReadAndWriteMs":ms}
    return report


def main():
    root=Path(tempfile.mkdtemp(prefix="chatcoder-native-generation-")).resolve()
    print("本地合成夹具",root,flush=True)
    with ThreadingHTTPServer(("127.0.0.1",0),Local) as stub:
        threading.Thread(target=stub.serve_forever,daemon=True).start()
        base="http://127.0.0.1:"+str(stub.server_port)+"/v1"
        try:
            with service(root,base) as (url,db):
                report=asyncio.run(check(url,root,base))
        finally:
            stub.shutdown()
    with sqlite3.connect(db) as c:
        assert c.execute("PRAGMA quick_check").fetchone()[0]=="ok"
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        assert c.execute("SELECT count(*) FROM turns").fetchone()[0]==13
        assert c.execute("SELECT count(*) FROM usage_records").fetchone()[0]==3
        assert c.execute("SELECT count(*) FROM audit_logs WHERE action='turn.cancel'").fetchone()[0]==6
        assert c.execute("SELECT count(*) FROM audit_logs WHERE action='turn.cancel' AND json_extract(detail,'$.source')='stop_all'").fetchone()[0]==1
        assert c.execute("SELECT count(*) FROM agents WHERE status='running'").fetchone()[0]==0
    assert "throttled" not in Local.calls and "must-not-create" not in Local.calls
    (root/"metrics.json").write_text(json.dumps(report,indent=2),encoding="utf8")
    print(json.dumps(report))
if __name__=="__main__":
    main()
