"""plan-20261217-kernel。仅测试构建可将 Kiro 积分请求定向到隔离的回环 TLS 服务。"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit

identity = runpy.run_path(str(Path(__file__).with_name("bench-byok-tls.py")))["identity"]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        valid = (url.path == "/getUsageLimits" and self.headers.get_all("Authorization") == ["Bearer " + token]
                 and parse_qs(url.query) == dict(isEmailRequired=["false"], origin=["AI_EDITOR"],
                     resourceType=["AGENTIC_REQUEST"],
                     profileArn=["arn:aws:codewhisperer:us-east-1:123456789012:profile/test"]))
        calls.append(valid)
        n = len(calls)
        if n == 4:
            (out/"waiting").touch()
            # 直到另一轮开始才退出，避免用固定等待时间判断取消。
            stop.wait(15)
            return
        if n == 8:
            (out/"in-flight").touch()
            for _ in range(200):
                if (out/"released").exists():
                    break
                time.sleep(0.02)
        self.send_response({1: 401, 2: 307}.get(n, 200))
        if n == 2:
            self.send_header("Location", "/other")
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        body = {"sensitive": token}
        if n > 3:
            body["usageBreakdownList"] = [dict(resourceType="CREDIT", currentUsageWithPrecision=n, usageLimit=100)]
        self.wfile.write(json.dumps(body).encode())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("test_exe", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("须启用断言")
    out = args.out.resolve()
    out.mkdir(exist_ok=False, parents=True)
    calls = []
    stop = threading.Event()
    token = "synthetic-" + secrets.token_hex(24)
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.socket = identity(out).wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            proc = subprocess.run([str(args.test_exe.resolve(strict=True)), "--ignored", "--exact",
                "kiro::tests::import_over_tls"], cwd=out, timeout=45,
                env=dict(os.environ, CC_TEST_TLS_DIR=str(out), CC_TEST_TLS_PORT=str(server.server_port),
                         CC_TEST_KEY=token), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            assert token.encode() not in proc.stdout
            print(proc.stdout.decode("utf8", "replace"))
            proc.check_returncode()
        finally:
            stop.set()
            server.shutdown()
            thread.join()
    assert calls == [True]*8, calls
    assert all(token.encode() not in p.read_bytes() for p in out.glob("kiro.db*"))
    (out/"report.json").write_text(json.dumps(dict(requests=len(calls), test="kiro::tests::import_over_tls",
        all_targets_and_headers_valid=True, redirect_followed=False, plaintext_in_store=False), indent=2), encoding="utf8")
