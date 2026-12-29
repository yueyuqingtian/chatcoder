"""Original upload + HTTP turn + WS + synthetic model + persisted metadata. No external endpoint."""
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

service = runpy.run_path(str(Path(__file__).with_name("bench-rust-generation.py")))["service"]


class Local(BaseHTTPRequestHandler):
    calls = []
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions" and not self.headers.get("Authorization")
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert payload["model"] == "document-test" and "tools" not in payload
        self.calls.append(payload["messages"])
        response = {"choices":[{"message":{"role":"assistant","content":"文件已读"},"finish_reason":"stop"}],
                    "usage":{"prompt_tokens":8,"completion_tokens":3}}
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(response).encode())


async def upload(client, name, raw):
    response = await client.post("upload", files={"file":(name,raw,"application/octet-stream")})
    assert response.status_code == 200, response.text[:150]
    ref = response.json()
    assert ref["size"] == len(raw) and ref["filename"] == name
    return ref


def counts(db):
    with closing(sqlite3.connect(db)) as c:
        return tuple(c.execute("SELECT (SELECT count(*) FROM messages),(SELECT count(*) FROM turns),"
                               "(SELECT sum(message_revision) FROM sessions)").fetchone())


async def rejected(ac, db, body, code):
    before = counts(db)
    calls = len(Local.calls)
    response = await ac.post("turns",json=body)
    assert response.status_code == code,(response.status_code,response.text[:120],code)
    assert before == counts(db) and len(Local.calls) == calls


async def exercise(uri, db, root, base):
    async with httpx.AsyncClient(base_url=uri+"/api/",trust_env=False,timeout=12) as ac:
        async def create(path,body):
            r = await ac.post(path,json=body)
            r.raise_for_status()
            return r.json()["id"]
        mid = await create("models",{"name":"document-test","base_url":base,"context_window":16000})
        pid = await create("projects",{"name":"synthetic","path":str(root)})
        sid, other = [await create("sessions",{"project_id":pid,"title":title,"model_id":mid})
                      for title in ("A","B")]
        text = "附录仅用于本机合成检查 🌳"
        raw = text.encode()
        first = await upload(ac, "说明 甲.md", raw)
        second = await upload(ac, "row.csv", b"n,val\n1,ok\n")
        fake = {**first,"path":"ignored","url":"invalid","type":"unknown","size":0}
        payload = {"session_id":sid,"content":"阅读两份资料","attachments":[fake,first,second],"mode":"agent"}
        for alternate, code in [
            ({"mode":"plan"},409),({"refs":[{"kind":"file","value":"unused"}]},409),
            ({"attachments":[{}]},422),({"attachments":[{**first,"filename":"other.txt"}]},422),
            ({"attachments":[await upload(ac,"not-a-text.png",b"empty")]},422),
            ({"attachments":[await upload(ac,"invalid.txt",b"a\x00b")]},422),
            ({"attachments":[await upload(ac,"bad.txt",b"\xff\xfe")]},422),
            ({"attachments":[await upload(ac,"large.md",b"a"*65537)]},422),
            ({"attachments":[await upload(ac,"huge.md",b"x"*20000)]},413),
            ({"attachments":[first]*17},413),
            ({"attachments":[await upload(ac,str(i)+".txt",b"five") for i in range(5)]},413),
            ({"attachments":[await upload(ac,str(i)+".txt",b"x"*50000) for i in range(3)]},413),
            ({"session_id":9999},404),
        ]:
            await rejected(ac,db,{**payload,**alternate},code)
        path = root/"uploads"/first["file_id"]/first["filename"]
        assert path.is_file() and path.read_bytes() == raw
        path.write_bytes(b"x"*len(raw))
        await rejected(ac,db,payload,422)
        path.write_bytes(raw)
        async with websockets.connect("ws"+uri[4:]+f"/ws/sessions/{sid}",proxy=None) as ws:
            await ws.send(json.dumps({"event":"sync.request","payload":{"last_seq":0}}))
            assert json.loads(await asyncio.wait_for(ws.recv(),5))["event"]=="sync.response"
            t = await create("turns",payload)
            seen = []
            while True:
                e = json.loads(await asyncio.wait_for(ws.recv(),8))
                seen.append(e["event"])
                assert text not in json.dumps(e,ensure_ascii=False)
                if e["event"]=="message.created" and e["payload"]["msg"]["sender_type"]=="user":
                    assert e["payload"]["msg"]["content"]["attachments"]==[first,second]
                if e["event"]=="session.completed":
                    break
            assert seen[:3]==["session.updated","message.created","turn.started"] and seen[-2]=="turn.completed"
        assert len(Local.calls)==1
        prompt = Local.calls[0][-1]["content"]
        assert prompt.startswith(payload["content"]+"\n") and "invalid" not in prompt and str(root) not in prompt
        files = json.loads(prompt.split("：\n",1)[1])
        assert files==[{"filename":first["filename"],"text":text},{"filename":"row.csv","text":"n,val\n1,ok\n"}]
        with closing(sqlite3.connect(db)) as sql:
            raw = sql.execute("""SELECT content FROM messages WHERE sender_type='user' AND turn_id=?""",[t]).fetchone()[0]
            assert json.loads(raw)=={"text":payload["content"],"attachments":[first,second],"model_id":mid}
            assert text not in raw
        await rejected(ac,db,{**payload,"session_id":other},422)
        t2 = await create("turns",{"session_id":sid,"content":"简短追问"})
        for _ in range(250):
            rows = (await ac.get(f"turns/sessions/{sid}")).raise_for_status().json()
            if any(t["id"]==t2 and t["status"]=="completed" for t in rows):
                break
            await asyncio.sleep(.02)
        else:
            raise AssertionError("follow-up not completed")
        assert len(Local.calls)==2 and text not in json.dumps(Local.calls[-1],ensure_ascii=False)
        return payload, len(seen)


def main():
    model=ThreadingHTTPServer(("127.0.0.1",0),Local)
    thread=threading.Thread(target=model.serve_forever,daemon=True)
    thread.start()
    base=f"http://127.0.0.1:{model.server_port}/v1"
    async def stale(uri,db,body):
        async with httpx.AsyncClient(base_url=uri+"/api/",trust_env=False) as ac:
            await rejected(ac,db,body,422)
    try:
        with tempfile.TemporaryDirectory(prefix="chatcoder-docs-") as name:
            root=Path(name).resolve()
            with service(root,base,questions=True,documents=True) as (uri,db):
                body, events=asyncio.run(exercise(uri,db,root,base))
            with service(root,base,questions=True,documents=True,restart=True) as (uri,db):
                asyncio.run(stale(uri,db,body))
            print(json.dumps({"calls":len(Local.calls),"events":events,"uploaded":2,"dedup":True,
                              "cross_session":"refused","stale_after_restart":"refused","subsequent_replay":False,
                              "content_changed_same_length":"refused","persisted":"original text + normalized metadata"}))
    finally:
        model.shutdown()
        model.server_close()
        thread.join(timeout=5)


if __name__ == "__main__":
    main()
