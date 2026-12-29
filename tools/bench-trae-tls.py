"""plan-20261217-kernel。一次性 TLS 模拟授权、模型同步与撤销失败。不打开真实站点。"""
from cryptography.hazmat.primitives.serialization import load_pem_public_key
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
        assert post
        calls[path]+=1
        body=json.loads(self.rfile.read(int(self.headers.get("Content-Length","0"))))
        if path=="/api.trae.cn/trae/api/v3/oauth/ExchangeToken":
            assert body["ClientID"]=="test-client" and "Authorization" not in self.headers
            digest=hashlib.sha256(body["CodeVerifier"].encode()).digest()
            assert body["AuthCode"]==base64.urlsafe_b64encode(digest).decode().rstrip("=")
            d=body["DeviceInfo"]
            device.update(d)
            assert load_pem_public_key(d["DevicePublicKey"].encode()).curve.name=="secp256r1"
            assert len(d["DeviceID"])==32 and len(d["MachineID"])==64
            data=dict(Result=dict(UserID=7,ScreenName="测试账号",AIRegion="cn",TokenExpireDuration=1200000,Token=token))
        elif path=="/trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param":
            assert self.headers["Authorization"]=="Cloud-IDE-JWT "+token
            assert self.headers["x-machine-id"]==device["MachineID"] and self.headers["x-device-id"]==device["DeviceID"]
            assert body["show_custom_model"] is False and self.headers["x-app-id"]=="test-app"
            row=dict(config_name="DeepSeek-V4-Flash",display_config=dict(multimodal=True),headers=dict(secret=token),
                reasoning_effort_config=dict(support_thinking=True,options=["light","high"]),prompt_max_tokens=128000)
            data=dict(data=dict(function_configs=[
                dict(function="assistant",config_info_list=[row,dict(config_name="skip",display_config=dict(is_custom_model=True))]),
                dict(function="builder",config_info_list=[row]),
                dict(function="other",config_info_list=[dict(config_name="ignore")])]))
        elif path=="/api.trae.cn/cloudide/api/v3/trae/oauth/ClearRefreshToken":
            assert self.headers["x-cloudide-token"]==token and body["ClientID"]=="test-client"
            assert body["DeviceID"]==device["DeviceID"] and body["MachineID"]==device["MachineID"]
            data=dict(Result=dict(Success=False))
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
    device={}
    token="synthetic-"+secrets.token_hex(24)
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        server.socket=identity(out).wrap_socket(server.socket,server_side=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            proc=subprocess.run([str(args.test_exe.resolve(strict=True)),"--ignored","--exact","trae::tests::desktop_over_tls"],
                cwd=out,timeout=50,env=dict(os.environ,CC_TEST_TLS_DIR=str(out),CC_TEST_TLS_PORT=str(server.server_port),
                CC_TEST_KEY=token),stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            assert token.encode() not in proc.stdout
            print(proc.stdout.decode("utf8","replace"))
            proc.check_returncode()
        finally:
            server.shutdown()
            thread.join()
    assert calls=={"/api.trae.cn/trae/api/v3/oauth/ExchangeToken":1,"/trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param":2,
        "/api.trae.cn/cloudide/api/v3/trae/oauth/ClearRefreshToken":1},calls
    assert all(token.encode() not in f.read_bytes() for f in out.glob("trae.db*"))
    (out/"report.json").write_text(json.dumps(dict(test="trae::tests::desktop_over_tls",calls=calls,
        plaintext_in_store=False,device_verified=True,remote_revoked=False,challenge_verified=True),indent=2),encoding="utf8")
