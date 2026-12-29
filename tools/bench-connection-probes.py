"""plan-20261217-kernel。隔离桌面数据库，仅监听 IPv4 回环，按协议返回自制数据。"""
import argparse
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import json
import runpy
import secrets
import socketserver
import sqlite3
import struct
import threading
import time

bench = runpy.run_path(str(Path(__file__).with_name("bench-key-vault.py")))
service = bench["service"]
checks = []
password = "db-" + secrets.token_hex(20)
audit = dict(checks=checks, secrets_to_check=(password, "synthetic-wrong"))
queries = []
destinations = []


@contextmanager
def listener(handler):
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler) as sock:
        thread = threading.Thread(target=sock.serve_forever, daemon=True)
        thread.start()
        try:
            yield sock.server_address[1]
        finally:
            sock.shutdown()
            thread.join()


def frame(tag, body):
    return tag + struct.pack("!I", 4+len(body)) + body


class Postgres(socketserver.StreamRequestHandler):
    def handle(self):
        def packet():
            size, = struct.unpack("!I", self.rfile.read(4))
            assert 4 <= size <= 8192
            return self.rfile.read(size-4)
        self.request.settimeout(4)
        assert packet() == struct.pack("!I", 80877103)
        self.wfile.write(b"N")
        startup = packet()
        assert b"user\0tester\0" in startup and b"database\0sandbox\0" in startup
        self.wfile.write(frame(b"R", struct.pack("!I", 3)))
        assert self.rfile.read(1) == b"p"
        if packet() != password.encode()+b"\0":
            self.wfile.write(frame(b"E", b"SFATAL\0C28P01\0Mdenied\0\0"))
            return
        self.wfile.write(frame(b"R", bytes(4))+frame(b"Z", b"I"))
        assert self.rfile.read(1) == b"Q"
        query = packet()
        queries.append(query.decode().rstrip("\0"))
        assert query == b"SELECT version()\0"
        desc = b"\0\1version\0"+struct.pack("!IhIhih", 0, 0, 25, -1, -1, 0)
        ver = b"PostgreSQL local-fixture"
        self.wfile.write(frame(b"T", desc)+frame(b"D", struct.pack("!hI", 1, len(ver))+ver)+
                         frame(b"C", b"SELECT 1\0")+frame(b"Z", b"I"))


class Slow(socketserver.BaseRequestHandler):
    def handle(self):
        time.sleep(1.8)


class Probe(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_GET(self):
        assert not self.headers.get("Authorization") and not self.headers.get("x-api-key")
        destinations.append(self.path)
        self.send_response(503 if "bad" in self.path else 307 if "move" in self.path else 401)
        self.send_header("Location","/unexpected")
        self.end_headers()


def exercise(exe,out):
    root = out/"profile"
    root.mkdir(parents=True)
    db = root/"chatcoder.sqlite3"
    with service(root,exe,True,**audit) as req:
        assert req("GET","health")["desktop_capabilities"]["key_storage"]
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'local',?,0,0,0,0)",[str(out)])
    with listener(Postgres) as port,listener(Slow) as slow,listener(Probe) as http,service(root,exe,False,**audit) as req:
        req("POST","db/connections/999/test",{},404)
        new = dict(project_id=1,kind="postgresql",host="127.0.0.1",port=port,database="sandbox",
                   username="tester",password=password,name="探测")
        item = req("POST","db/connections",new)
        conn = "db/connections/"+str(item["id"])
        assert req("GET","db/connections?project_id=1")[0]["has_password"]
        req("PATCH",conn,{"host":"other.invalid"},409)
        req("POST",conn+"/test",{"host":"other.invalid"},422)
        assert req("POST",conn+"/test",{}) == {"ok":True,"server":"PostgreSQL local-fixture"}
        req("PATCH",conn,{"password":"synthetic-wrong"})
        assert not req("POST",conn+"/test",{})["ok"]
        req("PUT","db/policy?project_id=1",{"timeout_s":1})
        req("PATCH",conn,{"port":slow,"password":password})
        assert "超时" in req("POST",conn+"/test",{})["error"]
        for engine in ("mysql","sqlserver"):
            req("PATCH",conn,{"port":slow,"kind":engine,"password":""})
            assert not req("POST",conn+"/test",{})["ok"]
        assert req("DELETE",conn)["ok"]
        req("POST","providers/12345/proxy-test",{},404)
        base = f"http://127.0.0.1:{http}"
        p = req("POST","providers",dict(name="local",base_url=base+"/v1",api_format="openai",proxy_mode="direct"))
        provider = f'providers/{p["id"]}'
        test = provider+"/proxy-test"
        req("POST",test,{},403,identity="0"*64)
        req("POST",test,{"base_url":"https://other.invalid"},422)
        result = req("POST",test,{})
        assert result["ok"] and result["http_status"]==401 and not result["proxy"]
        req("PATCH",provider,dict(proxy_mode="custom",proxy_url=base))
        result = req("POST",test,{})
        assert result["ok"] and result["proxy"]==base
        for path,code in [("bad",503),("move",307)]:
            req("PATCH",provider,dict(base_url=base+"/"+path))
            result = req("POST",test,{})
            assert not result["ok"] and result["http_status"]==code
        assert destinations==["/v1/models",base+"/v1/models",base+"/bad/models",base+"/move/models"],destinations
        assert queries==["SELECT version()"]
    for f in [*root.glob("chatcoder.sqlite3*"),out/"service.log"]:
        assert password.encode() not in f.read_bytes()
    (out/"report.json").write_text(json.dumps(dict(checks=checks,queries=queries,destinations=destinations,
        mysql="仅超时",sqlserver="仅超时",plaintext=False),ensure_ascii=False,indent=2),encoding="utf8")
    print("探测请求核对完成",len(checks))


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("exe",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    if not __debug__:
        parser.error("必须启用断言")
    exercise(args.exe.resolve(strict=True),args.out.resolve())
