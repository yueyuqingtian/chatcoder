"""plan-20261217-kernel。自制登录、企业和个人积分、目录、签到与延迟应答，禁止对外访问。"""
import argparse
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json, os, runpy, secrets, subprocess, threading, time
from urllib.parse import parse_qs, urlsplit

identity = runpy.run_path(str(Path(__file__).with_name("bench-byok-tls.py")))["identity"]


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*_):
        pass

    def do_POST(self):
        assert json.loads(self.rfile.read(int(self.headers["Content-Length"]))) == {}
        self.handle_api(True)

    def do_GET(self):
        self.handle_api(False)

    def handle_api(self,post):
        url=urlsplit(self.path)
        path=url.path
        query=parse_qs(url.query)
        calls[path]+=1
        n=calls[path]
        assert self.headers["X-Domain"]=="copilot.tencent.com"
        header=self.headers.get_all("Authorization")
        reply={"code":0,"sensitive":token}
        if path=="/v2/plugin/auth/state":
            assert post and not header and query=={"platform":["workbuddy"]}
            if n==1:
                self.send_response(307)
                self.send_header("Location","/unexpected")
                self.end_headers()
                return
            domain="copilot.tencent.com" if n>2 else "copilot.tencent.com.invalid"
            reply["data"]=dict(authUrl=f"https://{domain}/login?state=attempt-{n}",state=f"attempt-{n}")
        elif path=="/v2/plugin/auth/token":
            assert not post and not header and query==dict(state=[f"attempt-{n+2}"])
            if n==1:
                reply["code"]="RetryFetchToken"
            else:
                reply["data"]=dict(accessToken=f"{token}-{n+2}",refreshToken=token)
        elif path=="/v2/plugin/auth/token/refresh":
            assert post and header==[f"Bearer {token}-6"] and self.headers["X-Refresh-Token"]==token
            assert self.headers["X-Auth-Refresh-Source"]=="plugin"
            reply["data"]=dict(accessToken=token+"-new",refreshToken=token+"-renewed")
        elif path=="/v2/plugin/login/account":
            i=n+3
            assert not post and header==[f"Bearer {token}-{i}"] and query==dict(state=[f"attempt-{i}"])
            if n==1:
                (out/"waiting").touch()
                for _ in range(300):
                    if (out/"released").exists():
                        break
                    time.sleep(.02)
            reply["data"]=dict(uid=f"u{i}",nickname=f"用户{i}",enterpriseId="ent" if i==6 else "")
        else:
            if path=="/v3/config" and n==1:
                assert header==[f"Bearer {token}-6"]
                self.send_response(401)
                self.send_header("Content-Length","0")
                self.end_headers()
                return
            ent=path.endswith(("/get-enterprise-user-usage","/daily-checkin","/v3/config"))
            i=6 if ent else 5
            assert header==[f"Bearer {token}-new" if ent else f"Bearer {token}-5"] and self.headers["X-User-Id"]==f"u{i}"
            assert not query and self.headers.get("X-Enterprise-Id")==("ent" if ent else None)
            if path=="/v3/config":
                assert not post
                reply["data"]=dict(agents=[dict(name="cli",models=["first"])],
                    models=[dict(id="first",maxInputTokens=8000,supportsImages=True,secret=token),
                            dict(id="second",tags=["craft"],supportsReasoning=True),
                            dict(id="custom-local:private",tags=["craft"]),dict(id="other")])
            elif post and path=="/billing/meter/get-user-resource-summary":
                reply["data"]=dict(Packages=[dict(CycleRemainCapacity="12.25"),dict(CycleRemainCapacity=-1)])
            elif post and path=="/v2/billing/meter/get-enterprise-user-usage":
                reply["data"]=dict(limit_num=50,used_num=8)
            elif post and path=="/v2/billing/meter/daily-checkin":
                reply["code"]=0 if n!=2 else 1
                reply["data"]=dict(credit=2) if n==1 else {}
            else:
                raise AssertionError("意外路径")
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(reply).encode())


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("test_exe",type=Path)
    cli.add_argument("out",type=Path)
    args=cli.parse_args()
    if not __debug__:
        cli.error("需启用断言")
    out=args.out.resolve()
    out.mkdir(exist_ok=False,parents=True)
    token="synthetic-"+secrets.token_hex(22)
    calls=Counter()
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        server.socket=identity(out).wrap_socket(server.socket,server_side=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            proc=subprocess.run([str(args.test_exe.resolve(strict=True)),"--ignored","--exact","workbuddy::tests::flow_over_tls"],
                cwd=out,timeout=65,env=dict(os.environ,CC_TEST_TLS_DIR=str(out),CC_TEST_TLS_PORT=str(server.server_port),
                CC_TEST_KEY=token),stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            assert token.encode() not in proc.stdout
            print(proc.stdout.decode("utf8","replace"))
            proc.check_returncode()
        finally:
            server.shutdown()
            thread.join()
    assert calls=={"/v2/plugin/auth/state":6,"/v2/plugin/auth/token":4,"/v2/plugin/login/account":3,
                   "/v3/config":3,"/v2/plugin/auth/token/refresh":1,"/billing/meter/get-user-resource-summary":1,
                   "/v2/billing/meter/get-enterprise-user-usage":1,"/v2/billing/meter/daily-checkin":3},calls
    assert all(token.encode() not in path.read_bytes() for path in out.glob("wb.db*"))
    (out/"report.json").write_text(json.dumps(dict(test="workbuddy::tests::flow_over_tls",calls=calls,
        plaintext_in_store=False,redirect_followed=False),indent=2),encoding="utf8")
