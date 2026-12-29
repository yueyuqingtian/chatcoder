"""plan-20261217-kernel。仅本机 TLS，临时根只传给 Rust 测试客户端。"""
import argparse
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import threading
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID


def identity(out):
    def make(name, issuer=None):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        now = datetime.now(timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(subject)
                .issuer_name(issuer[0].subject if issuer else subject)
                .public_key(key.public_key()).serial_number(x509.random_serial_number())
                .not_valid_before(now-timedelta(minutes=10)).not_valid_after(now+timedelta(hours=1))
                .add_extension(x509.BasicConstraints(ca=not issuer, path_length=None), critical=True))
        if issuer:
            cert = cert.add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), False)
            cert = cert.add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
        return cert.sign(issuer[1] if issuer else key, hashes.SHA256()), key
    root = make("ChatCoder temporary test root")
    cert, key = make("byok.invalid", root)
    pem = serialization.Encoding.PEM
    (out/"root.der").write_bytes(root[0].public_bytes(serialization.Encoding.DER))
    path = out/"local.pem"
    path.write_bytes(cert.public_bytes(pem)+key.private_bytes(pem, serialization.PrivateFormat.PKCS8,
                                                              serialization.NoEncryption()))
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(path)
    path.unlink()
    return ctx


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        body = json.loads(raw)
        received.append(dict(path=self.path, key=self.headers.get_all("Authorization")==["Bearer "+token],
                             clean=token.encode() not in raw, model=body["model"],
                             prompt=body["messages"][-1]["content"]=="回环验证"))
        # plan-core4-1228：两次请求都必须回到原始地址，不能沿着 307 向别处发送凭据。
        if len(received)>=2:
            self.send_response(307)
            self.send_header("Location", "/redirected")
            self.end_headers()
            return
        event = dict(choices=[dict(delta=dict(content="已收到回环请求"), finish_reason="stop")])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("data: "+json.dumps(event)+"\n\ndata: [DONE]\n\n").encode())


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("test_exe", type=Path)
    parser.add_argument("out", type=Path)
    args=parser.parse_args()
    if not __debug__:
        parser.error("须启用断言")
    out=args.out.resolve()
    out.mkdir(exist_ok=False, parents=True)
    received=[]
    token="synthetic-"+secrets.token_hex(20)
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        server.socket=identity(out).wrap_socket(server.socket,server_side=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            result=subprocess.run([str(args.test_exe.resolve(strict=True)),"--ignored","--exact",
                "generation::provider_send_tests::dialogue_over_tls"],cwd=out,timeout=40,
                env=dict(os.environ,CC_TEST_TLS_DIR=str(out),CC_TEST_TLS_PORT=str(server.server_port),
                         CC_TEST_KEY=token),stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            assert token.encode() not in result.stdout
            print(result.stdout.decode("utf8","replace"))
            result.check_returncode()
        finally:
            server.shutdown()
            thread.join()
    assert received==[dict(path="/v1/chat/completions",key=True,clean=True,model="example",prompt=True)]*3,received
    assert all(token.encode() not in p.read_bytes() for p in out.glob("dialogue.db*"))
    (out/"report.json").write_text(json.dumps(dict(received=received, retries=1, redirect_followed=False,
        plaintext_in_store=False),indent=2),encoding="utf8")
