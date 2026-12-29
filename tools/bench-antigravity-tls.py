"""plan-20261217-kernel。用回环验证 Google 授权、目录和额度。一次性证书只进测试程序。"""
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
        assert not url.query
        op=path.split(":")[-1]
        calls[op]+=1
        raw=self.rfile.read(int(self.headers.get("Content-Length","0"))).decode("utf8")
        if path=="/oauth2.googleapis.com/token":
            assert post and "Authorization" not in self.headers
            body=parse_qs(raw)
            assert body["client_secret"]==["synthetic-client"] and body["client_id"]==["test.apps.googleusercontent.com"]
            digest=hashlib.sha256(body["code_verifier"][0].encode()).digest()
            assert body["code"]==[base64.urlsafe_b64encode(digest).decode().rstrip("=")]
            uri=urlsplit(body["redirect_uri"][0])
            assert uri.scheme=="http" and uri.hostname=="127.0.0.1" and uri.port and uri.path=="/callback"
            data=dict(access_token=token,expires_in=1800)
        elif path=="/openidconnect.googleapis.com/v1/userinfo":
            assert not post and self.headers["Authorization"]=="Bearer "+token
            data=dict(sub="test",email="local@example.invalid",email_verified=True)
        else:
            assert post and path.startswith("/daily-cloudcode-pa.googleapis.com/v1internal:")
            if self.headers["Authorization"]=="Bearer redirect-test" and op=="loadCodeAssist":
                self.send_response(307)
                self.send_header("Location","/denied")
                self.end_headers()
                return
            assert self.headers["Authorization"]=="Bearer "+token
            body=json.loads(raw)
            if op!="loadCodeAssist":
                assert body=={"project":"project1"}
            if op=="loadCodeAssist":
                assert body["metadata"]["ideType"]=="ANTIGRAVITY"
                data=dict(currentTier=dict(id="pro"),cloudaicompanionProject="project1")
            elif op=="fetchAvailableModels":
                data=dict(models=dict(alpha={},tab_x={},image={}),imageGenerationModelIds=["image"])
            elif op=="retrieveUserQuotaSummary":
                data=dict(groups=[dict(displayName="测试池",buckets=[dict(window="5h",displayName="小时",remainingFraction=0.4)])])
            elif op=="retrieveUserQuota":
                data=dict(buckets=[dict(modelId="alpha",remainingFraction=0.2)])
            else:
                raise AssertionError("未知请求")
        data["sensitive"]=token
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())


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
    token="synthetic-"+secrets.token_hex(24)
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        server.socket=identity(out).wrap_socket(server.socket,server_side=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            proc=subprocess.run([str(args.test_exe.resolve(strict=True)),"--ignored","--exact","antigravity::tests::desktop_over_tls"],
                cwd=out,timeout=50,env=dict(os.environ,CC_TEST_TLS_DIR=str(out),CC_TEST_TLS_PORT=str(server.server_port),
                CC_TEST_KEY=token),stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            assert token.encode() not in proc.stdout
            print(proc.stdout.decode("utf8","replace"))
            proc.check_returncode()
        finally:
            server.shutdown()
            thread.join()
    assert calls=={"loadCodeAssist":3,"fetchAvailableModels":2,"retrieveUserQuotaSummary":3,
        "retrieveUserQuota":3,"/oauth2.googleapis.com/token":1,"/openidconnect.googleapis.com/v1/userinfo":1},calls
    assert all(token.encode() not in f.read_bytes() for f in out.glob("antigravity.db*"))
    (out/"report.json").write_text(json.dumps(dict(test="antigravity::tests::desktop_over_tls",calls=calls,
        plaintext_in_store=False,scope_verified=True,challenge_verified=True),indent=2),encoding="utf8")
