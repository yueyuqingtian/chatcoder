"""隔离验证提问：真实 Rust、回环 Chat 流与会话 WS；只向此进程的假模型发合成回答。"""
import asyncio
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
NAME="ask_user_question"
ANS={"0":["红","蓝"],"1":"合成答案"}


class Mock(BaseHTTPRequestHandler):
    calls=[]
    def log_message(self,*args):
        pass

    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        msgs=body["messages"]
        mode=msgs[0]["content"]
        resuming=msgs[-1]["role"]=="tool"
        assert ("tools" in body)==(mode!="readonly" and not (resuming and mode=="decline"))
        if "tools" in body:
            assert [t["function"]["name"] for t in body["tools"]]==[NAME] and body["parallel_tool_calls"] is False
        Mock.calls.append((mode,resuming))
        self.send_response(200);self.send_header("Content-Type","text/event-stream");self.end_headers()
        def event(payload):
            self.wfile.write(("data: "+json.dumps(payload,ensure_ascii=False)+"\n\n").encode())
        def delta(**fields):
            event({"choices":[{"delta":fields}]})
        try:
            if resuming:
                assert msgs[-1]["tool_call_id"]==msgs[-2]["tool_calls"][0]["id"]=="call_qa"
                assert msgs[-2]["content"]=="请确认"
                if mode=="decline":
                    assert "未批准" in msgs[-1]["content"]
                else:
                    assert mode in ("answer","replay")
                    assert json.loads(msgs[-1]["content"].split("\n",1)[1])==ANS
                delta(content="完成")
                reason="stop"
            else:
                delta(content="请确认")
                tool="not_available" if mode=="unsupported" else NAME
                args=json.dumps({"questions":[{"question":"颜色？","multiSelect":True,"allowCustom":False,
                    "choices":[{"label":"红"},"蓝"]},{"question":"其他？"}]},ensure_ascii=False)
                delta(tool_calls=[{"index":0,"id":"call_qa","type":"function","function":{"name":tool,"arguments":args[:20]}}])
                delta(tool_calls=[{"index":0,"function":{"arguments":args[20:]}}])
                if mode=="truncated":return
                reason="tool_calls"
            event({"choices":[{"delta":{},"finish_reason":reason}]})
            event({"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":3}}})
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:
            pass


async def run(url,root,base,db):
    tested=[]
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=5) as client:
        async def req(route,**body):
            r=await client.request("POST" if body else "GET",route,json=body or None)
            assert r.status_code==200,(route,r.status_code,r.text[:120])
            return r.json()
        mid=(await req("models",name="qa-chat",base_url=base,context_window=8192))["id"]
        pid=(await req("projects",name="合成",path=str(root)))["id"]
        async def create():
            return (await req("sessions",title="合成",project_id=pid,model_id=mid))["id"]
        async def connect(sid):
            return await websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None)
        async def expect(ws,name):
            for _ in range(40):
                msg=json.loads(await asyncio.wait_for(ws.recv(),4))
                if msg["event"]==name:return msg["payload"]
                if msg["event"]=="session.completed":raise AssertionError((name,msg))
            raise AssertionError(name)
        async def respond(ws,approval,approved=True,**extra):
            await ws.send(json.dumps({"event":"approval.response","payload":{"approval_id":approval,"approved":approved,**extra}}))
            return await expect(ws,"ack")

        assert await req("approvals/pending")=={"total":0,"items":[]}
        other=await connect(await create())
        try:
            for mode in ("answer","replay","decline","cancel","unsupported","readonly","truncated"):
                sid=await create()
                ws=await connect(sid)
                try:
                    tid=(await req("turns",session_id=sid,content=mode,mode="readonly" if mode=="readonly" else "agent"))["id"]
                    if mode in ("unsupported","readonly","truncated"):
                        await expect(ws,"turn.failed")
                    else:
                        call=await expect(ws,"tool.call")
                        assert call["call_key"]=="call_qa"
                        question=await expect(ws,"approval.request")
                        approval=question["approval_id"]
                        item=(await req("approvals/pending"))["items"][0]
                        assert item["approval_id"]==approval and item["session_id"]==sid and "answer" not in item["detail"]
                        assert item["detail"]["questions"][0]=={"question":"颜色？","multiple":True,"allow_custom":False,
                                                                     "options":["红","蓝"]}
                        if mode=="cancel":
                            assert (await req(f"turns/{tid}/cancel",source="main"))["ok"]
                            assert not (await expect(ws,"approval.response"))["approved"]
                            assert not (await expect(ws,"tool.result"))["ok"]
                            await expect(ws,"turn.interrupted")
                        else:
                            if mode=="replay":
                                await ws.close()
                                ws=await connect(sid)
                                await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
                                assert (await expect(ws,"approval.request"))["approval_id"]==approval
                                await expect(ws,"sync.response")
                            assert (await respond(other,approval,answer=ANS))["error"]=="session_mismatch"
                            for invalid in ({"0":"绿","1":"ok"},{"0":"红"},{"0":"蓝","1":"ok","3":"x"}):
                                assert not (await respond(ws,approval,answer=invalid))["resolved"]
                            assert (await req("approvals/pending"))["total"]==1
                            ok=mode!="decline"
                            assert (await respond(ws,approval,ok,answer={"0":[" 红 ","蓝","蓝"],"1":" 合成答案 "}))["resolved"]
                            assert (await expect(ws,"approval.response"))["approved"] is ok
                            assert (await expect(ws,"tool.result"))["ok"] is ok
                            await expect(ws,"turn.completed")
                    await expect(ws,"session.completed")
                    assert await req("approvals/pending")=={"total":0,"items":[]}
                    if mode in ("answer","replay","decline","cancel"):
                        assert not (await respond(ws,approval,answer=ANS))["resolved"]
                        messages=await req(f"turns/sessions/{sid}/messages")
                        assert [m["msg_type"] for m in messages]==["text","text","tool_call","tool_result"]+([] if mode=="cancel" else ["text"])
                        assert messages[2]["content"]["call_key"]==messages[3]["content"]["call_key"]=="call_qa"
                        with sqlite3.connect(db) as c:
                            counts=c.execute("SELECT prompt_tokens,completion_tokens,cached_tokens FROM usage_records WHERE turn_id=?",(tid,)).fetchone()
                            assert counts==((20,8,3) if mode=="cancel" else (40,16,6)),(mode,counts)
                        c.close()
                        trace=(await req(f"diagnostics/context?session_id={sid}"))["events"]
                        assert "合成答案" not in str(trace)
                        if mode!="cancel":assert trace[-1]["calls"]==trace[-1]["results"]==1
                    tested.append(mode)
                finally:
                    await ws.close()
        finally:
            await other.close()
        # 待答不应占住 4 个模型槽；连续挂起 5 路，取消后队列与运行标识都须归零。
        waiting=[]
        for index in range(5):
            sid=await create()
            tid=(await req("turns",session_id=sid,content="bulk",mode="agent"))["id"]
            waiting.append(tid)
            for _ in range(100):
                if (await req("approvals/pending"))["total"]==index+1:break
                await asyncio.sleep(.01)
            else:raise AssertionError("等待时没有释放模型槽")
        for tid in waiting:
            assert (await req(f"turns/{tid}/cancel",source="main"))["ok"]
        for _ in range(100):
            if not (await req("approvals/pending"))["items"] and not any(s["has_running"] for s in await req("sessions")):break
            await asyncio.sleep(.01)
        else:raise AssertionError("取消后仍有未决请求")
        assert len(Mock.calls)==15,Mock.calls
        print(json.dumps({"questions":tested,"requests":len(Mock.calls)}))


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-question-") as temp,ThreadingHTTPServer(("127.0.0.1",0),Mock) as server:
        base="http://127.0.0.1:"+str(server.server_port)+"/v1"
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(Path(temp),base,questions=True) as (url,db):
                asyncio.run(run(url,Path(temp),base,db))
        finally:
            server.shutdown()


if __name__=="__main__":
    main()
