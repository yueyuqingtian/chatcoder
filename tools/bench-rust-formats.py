"""其它四种原生文本协议：隔离本机假服务，验证实际 HTTP/WS/落库。不接入真实模型或账号。"""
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
ENDPOINTS={"openai-responses":"/v1/responses","anthropic":"/v1/messages",
           "ollama":"/api/chat","gemini":"/v1beta/models/qa-gemini:streamGenerateContent?alt=sse"}
TEXT="森林🧩"


def lines(fmt,mode):
    if fmt=="openai-responses":
        d={"type":"response.output_text.delta","sequence_number":3,"delta":"森"}
        yield d
        yield d
        if mode=="tool":
            yield {"type":"response.output_item.added","item":{"type":"function_call"}}
            return
        yield dict(d,sequence_number=4,delta="林🧩")
        if mode=="broken":
            yield {"type":"response.incomplete"}
            return
        yield {"type":"response.completed","sequence_number":5,"response":{"status":"completed",
            "output":[{"type":"message","content":[{"type":"output_text","text":TEXT}]}],
            "usage":{"input_tokens":31,"output_tokens":12,"input_tokens_details":{"cached_tokens":5},
                     "output_tokens_details":{"reasoning_tokens":4}}}}
    elif fmt=="anthropic":
        yield {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1,
               "cache_read_input_tokens":5,"cache_creation_input_tokens":1}}}
        if mode=="tool":
            yield {"type":"content_block_start","content_block":{"type":"tool_use"}}
            return
        yield {"type":"content_block_start","content_block":{"type":"text","text":""}}
        for text in ("森","林🧩"):
            yield {"type":"content_block_delta","delta":{"type":"text_delta","text":text}}
        yield {"type":"content_block_stop"}
        if mode=="broken":
            return
        yield {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}
        yield {"type":"message_stop"}
    elif fmt=="ollama":
        if mode=="tool":
            yield {"message":{"tool_calls":[{}]}}
            return
        yield {"message":{"content":"森"},"done":False}
        yield {"message":{"content":"林🧩"},"done":True,"done_reason":"stop" if mode!="broken" else "length",
               "prompt_eval_count":31,"eval_count":12}
    else:
        if mode=="tool":
            yield {"candidates":[{"content":{"parts":[{"functionCall":{}}]}}]}
            return
        yield {"candidates":[{"content":{"parts":[{"text":"不可见","thought":True},{"text":"森"}]}}]}
        yield {"candidates":[{"content":{"parts":[{"text":"林🧩"}]},"finishReason":"STOP" if mode!="broken" else "MAX_TOKENS"}],
               "usageMetadata":{"promptTokenCount":31,"cachedContentTokenCount":5,"thoughtsTokenCount":4,"candidatesTokenCount":8}}


class Mock(BaseHTTPRequestHandler):
    calls=[]

    def log_message(self,*args):
        pass

    def do_POST(self):
        fmt=next(k for k,v in ENDPOINTS.items() if v==self.path)
        assert not self.headers.get("Authorization") and not self.headers.get("x-api-key")
        body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if fmt=="gemini":
            mode=body["contents"][-1]["parts"][0]["text"]
            assert body["generationConfig"]=={"temperature":0.35,"maxOutputTokens":1400}
        else:
            assert body["model"]=="qa-"+fmt and body["stream"]
            messages=body.get("input",body.get("messages"))
            mode=messages[-1]["content"]
            if fmt=="openai-responses":
                assert body["store"] is False and body["max_output_tokens"]==1400 and body["temperature"]==0.35
            elif fmt=="anthropic":
                assert self.headers.get("anthropic-version")=="2023-06-01" and body["max_tokens"]==1400
            else:
                assert body["options"]=={"temperature":0.35,"num_predict":1400}
        Mock.calls.append((fmt,mode))
        self.send_response(200)
        self.send_header("Content-Type","application/x-ndjson" if fmt=="ollama" else "text/event-stream")
        self.end_headers()
        try:
            for data in lines(fmt,mode):
                txt=json.dumps(data,ensure_ascii=False)
                payload=(txt+"\r\n" if fmt=="ollama" else ":ping\r\nevent: delta\r\ndata: "+txt+"\r\n\r\n").encode()
                cut=payload.find("森".encode())+1
                self.wfile.write(payload[:cut]);self.wfile.flush()
                self.wfile.write(payload[cut:]);self.wfile.flush()
        except OSError:
            pass


async def run(url,temp,origin,db):
    tested=[]
    async with httpx.AsyncClient(base_url=url+"/api/",trust_env=False,timeout=5) as client:
        async def req(verb,route,**data):
            r=await client.request(verb,route,json=data or None)
            assert r.status_code==200,(route,r.status_code,r.text[:120])
            return r.json()
        await req("PUT","settings/global",agent_text_temperature=.35,agent_max_output_tokens=1400)
        pid=(await req("POST","projects",name="离线测试",path=str(temp)))["id"]
        for fmt in ENDPOINTS:
            base=origin+{"ollama":"","gemini":"/v1beta"}.get(fmt,"/v1")
            mid=(await req("POST","models",name="qa-"+fmt,api_format=fmt,base_url=base,context_window=8192))["id"]
            for mode in ("text","broken","tool"):
                sid=(await req("POST","sessions",title="合成",project_id=pid,model_id=mid))["id"]
                ok=mode=="text"
                async with websockets.connect("ws"+url[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
                    turn=await req("POST","turns",session_id=sid,content=mode)
                    events=[];parts=[]
                    while True:
                        msg=json.loads(await asyncio.wait_for(ws.recv(),5))
                        event=msg["event"]
                        events.append(event)
                        if event=="token.delta":parts.append(msg["payload"]["delta"])
                        if event=="session.completed":break
                    assert events[-2]==("turn.completed" if ok else "turn.failed"),(fmt,mode,events)
                    assert "thinking.delta" not in events and "tool.result" not in events
                    if ok:assert "".join(parts)==TEXT,(fmt,parts)
                ctx=await req("GET",f"diagnostics/context?session_id={sid}")
                assert ctx["events"][0]["protocol"]==fmt and len(ctx["events"])==1
                with sqlite3.connect(db) as c:
                    tid=turn["id"]
                    state,tokens=c.execute("SELECT status,token_usage FROM turns WHERE id=?",(tid,)).fetchone()
                    assert state==("completed" if ok else "failed")
                    if ok:
                        assert tokens==43
                        usage=c.execute("SELECT prompt_tokens,completion_tokens,cached_tokens,reasoning_tokens FROM usage_records WHERE turn_id=?",(tid,)).fetchone()
                        assert usage==(31,12,0 if fmt=="ollama" else 5,4 if fmt in ("openai-responses","gemini") else 0),(fmt,usage)
                        texts=c.execute("SELECT json_extract(content,'$.text') FROM messages WHERE turn_id=? AND sender_type='agent'",(tid,)).fetchall()
                        assert texts==[(TEXT,)]
                c.close()
                tested.append((fmt,mode))
        assert tested==Mock.calls
        print(json.dumps({"native_text_streams":list(ENDPOINTS),"requests":len(tested),"passed":len(tested)}))


def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-protocol-") as temp,ThreadingHTTPServer(("127.0.0.1",0),Mock) as server:
        origin="http://127.0.0.1:"+str(server.server_port)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with service(Path(temp),origin+"/v1",formats=True) as (url,db):
                asyncio.run(run(url,Path(temp),origin,db))
        finally:
            server.shutdown()


if __name__=="__main__":
    main()
