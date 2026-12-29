"""plan-20261217-kernel。用一次性回环服务校验 Ta+3 请求、组织和额度操作。不建立系统浏览器会话。"""
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
import argparse,base64,hashlib,json,os,runpy,secrets,subprocess,threading

identity=runpy.run_path(str(Path(__file__).with_name("bench-byok-tls.py")))["identity"]


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*_):
        pass

    def do_GET(self):
        self.api(False)

    def do_POST(self):
        self.api(True)

    def api(self,post):
        url=urlsplit(self.path)
        path=url.path
        assert path.startswith("/ta3api/")
        path=path[len("/ta3api"):]
        calls[path]+=1
        body=parse_qs(self.rfile.read(int(self.headers.get("Content-Length","0"))).decode("utf8"))
        query=parse_qs(url.query)
        if path=="/api/oauth/revoke":
            assert post and not query and "Authorization" not in self.headers
            assert body==dict(client_id=["ide-vscode"], token=[token+"-renewed"])
            data=dict(ok=True)
        elif path=="/api/oauth/token" and body.get("grant_type")==["refresh_token"]:
            assert post and not query and "Authorization" not in self.headers
            assert body==dict(client_id=["ide-vscode"],grant_type=["refresh_token"],refresh_token=[token])
            data=dict(access_token=token+"-new",refresh_token=token+"-renewed",expires_in=3600)
        elif path=="/api/oauth/token":
            assert post and not query and "Authorization" not in self.headers
            verifier=body["code_verifier"][0]
            uri=urlsplit(body["redirect_uri"][0])
            assert uri.hostname=="localhost" and uri.path=="/callback" and uri.port
            assert body["client_id"]==["ide-vscode"] and body["grant_type"]==["authorization_code"] and body["code"]==["synthetic-grant"]
            assert base64.urlsafe_b64encode(hashlib.new("sm3", verifier.encode()).digest()).rstrip(b"=")== (out/"challenge").read_bytes()
            data=dict(access_token=token,refresh_token=token,expires_in=3600,userName="合成用户",org_id="personal")
        else:
            # plan-auth23-2 首次目录 401 才允许续期，再次同步的 403 不触发刷新。
            if path=="/ai/continue/ide/list-organizations" and calls[path] in (1,3):
                assert self.headers.get_all("Authorization")==["Bearer "+(token if calls[path]==1 else token+"-new")]
                self.send_response(401 if calls[path]==1 else 403)
                self.send_header("Content-Length","0")
                self.end_headers()
                return
            expected=token+"-new"
            assert self.headers.get_all("Authorization")==["Bearer "+expected]
            if path.startswith("/ai/continue/ide/"):
                assert post and self.headers.get("X-Client-Type")=="app" and not body
            else:
                assert self.headers.get("lcappid")=="org2" and self.headers.get("x-app-id")=="org2"
            if path=="/ai/continue/ide/list-organizations":
                data=dict(data=dict(organizations=[dict(id="org1"),dict(id="org2")]))
            elif path=="/ai/continue/ide/list-assistants":
                assert query==dict(appId=["org"+str(calls[path])])
                if query["appId"]==["org1"]:
                    self.send_response(503)
                    self.send_header("Content-Length","0")
                    self.end_headers()
                    return
                models=[dict(model="deepseek-test",protocol="openai",apiKey=token+"-model",
                             apiBaseOpenAI="https://newcoder-inner.yinhaiyun.com/ta3api/ai/dispatch/v2",
                             requestOptions=dict(headers=dict(Authorization=token))),
                        dict(id="claude-test",protocol="openai",apiBase="https://example.invalid",supportsImages=True)]
                data=dict(assistants=[] if query["appId"]==["org1"] else [dict(configResult=dict(config=dict(models=models)))])
            elif path=="/ai/v1/quota":
                assert not post and not query
                data=dict(windows=[dict(window="DAILY",percentUsed=100,canOverdraft=True,private=token),
                                   dict(window="WEEKLY",percentUsed=100,canReset=True),dict(window="MONTHLY",percentUsed=40,canReset=False)])
            elif path=="/ai/v1/quota/trend":
                assert not post and query==dict(period=["DAILY"],callSource=["CLI"])
                data=dict(points=[dict(date="2026-12-17",tokenCount=33)])
            elif path=="/ai/v1/model-status":
                assert not post and query==dict(model=["alpha & beta"],protocol=["OPENAI"])
                data=dict(models=[dict(model="alpha & beta",load=dict(grade="LOW"))])
            elif path=="/ai/v1/quota/reset":
                assert post and body==dict(windowType=["WEEKLY"])
                data=dict(status="PENDING")
            elif path=="/ai/v1/quota/overdraft":
                assert post and body==dict(remark=["合成测试"])
                data=dict(status="APPLIED")
            else:
                raise AssertionError("未知请求")
        data["sensitive"]=token
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())


class RejectProxy(BaseHTTPRequestHandler):
    def log_message(self,*_):
        pass
    def reject(self):
        proxy_hits["calls"]+=1
        self.send_response(502)
        self.send_header("Content-Length","0")
        self.end_headers()
    do_GET=do_POST=do_CONNECT=reject

if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("test_exe",type=Path)
    cli.add_argument("out",type=Path)
    args=cli.parse_args()
    if not __debug__:
        cli.error("须启用断言")
    out=args.out.resolve()
    out.mkdir(exist_ok=False,parents=True)
    calls=Counter()
    proxy_hits=Counter()
    token="synthetic-"+secrets.token_hex(24)
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server, ThreadingHTTPServer(("127.0.0.1",0),RejectProxy) as proxy:
        proxy_url=f"http://127.0.0.1:{proxy.server_port}"
        poison_env={k:v for k,v in os.environ.items() if k.upper() not in {"HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY"}}
        poison_env.update(HTTP_PROXY=proxy_url,HTTPS_PROXY=proxy_url,ALL_PROXY=proxy_url,NO_PROXY="")
        proxy_thread=threading.Thread(target=proxy.serve_forever,daemon=True)
        proxy_thread.start()
        server.socket=identity(out).wrap_socket(server.socket,server_side=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            proc=subprocess.run([str(args.test_exe.resolve(strict=True)),"--ignored","--exact","ta3::tests::desktop_over_tls"],
                cwd=out,timeout=50,env=dict(poison_env,CC_TEST_TLS_DIR=str(out),CC_TEST_TLS_PORT=str(server.server_port),
                CC_TEST_KEY=token),stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            assert token.encode() not in proc.stdout
            print(proc.stdout.decode("utf8","replace"))
            proc.check_returncode()
        finally:
            server.shutdown()
            thread.join()
            proxy.shutdown()
            proxy_thread.join()
    assert proxy_hits["calls"]==0,"A supplier request ignored its explicit direct setting"
    assert calls=={"/api/oauth/token":2,"/api/oauth/revoke":1,"/ai/continue/ide/list-organizations":3,"/ai/continue/ide/list-assistants":2,
        "/ai/v1/quota":3,"/ai/v1/quota/trend":1,"/ai/v1/model-status":1,"/ai/v1/quota/overdraft":1,"/ai/v1/quota/reset":1},calls
    assert all(token.encode() not in f.read_bytes() for f in out.glob("ta3.db*"))
    (out/"report.json").write_text(json.dumps(dict(test="ta3::tests::desktop_over_tls",calls=calls,
        plaintext_in_store=False,scope_verified=True,challenge_verified=True,direct_proxy_hits=proxy_hits["calls"]),indent=2),encoding="utf8")
