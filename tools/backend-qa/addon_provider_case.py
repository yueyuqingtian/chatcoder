"""In-process simulated model service; accepts only the two fixed loopback operations."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import sqlite3
from threading import Thread


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.reply(None)

    def do_POST(self):
        size = int(self.headers["Content-Length"])
        assert size < 1000
        self.reply(json.loads(self.rfile.read(size)))

    def reply(self, body):
        assert "authorization" not in self.headers and "x-api-key" not in self.headers
        self.server.calls.append([self.command, self.path, self.headers.get("anthropic-version"), body])
        status, raw = self.server.response
        self.send_response(status)
        if status == 307:
            self.send_header("Location", "/not-followed")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


@contextmanager
def fixture():
    assert Path.home().parent.parent.name.startswith("chatcoder-synthetic-")
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        base = f"http://127.0.0.1:{server.server_port}/v1"
        server.calls = []
        server.response = 200, b'{"data":[]}'
        attrs = dict(CHATCODER_LOCAL_CHAT_URL=base + "/chat/completions",
                     CHATCODER_LOCAL_MESSAGES_URL=base + "/messages",
                     CHATCODER_ADDON_MODEL_FIXTURE_PORT=str(server.server_port))
        assert all(k not in os.environ for k in attrs)
        os.environ.update(attrs)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": .05}, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(3)
            for key in attrs:
                os.environ.pop(key, None)


def verify(server, client, events, db, profile):
    assert db.parent.parent == profile.parent and profile.parent.parent.name.startswith("chatcoder-synthetic-")
    base = f"http://127.0.0.1:{server.server_port}/v1"
    with sqlite3.connect(db) as c:
        c.executemany("INSERT INTO providers(id,tenant_id,name,api_format,base_url,is_active,proxy_mode,credential_strategy) "
                      "VALUES(?,1,'fixture',?,?,1,'direct','sticky')", [
                          (810, "openai", base), (811, "anthropic", base + "/"),
                          (812, "openai", None), (813, "ta3", None)])
        c.executemany("INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format) "
                      "VALUES(?,?,?,0,'custom',?,0,'openai')", [(811, 811, "claude-demo", 1), (812, 810, "ignore", 0)])

    def call(pid, mode, code=200):
        path = f"/api/providers/{pid}/{mode}"
        r = client.post(path)
        assert r.status_code == code, (path, r.status_code, r.text[:400])
        item = r.json()
        if mode == "test" and item.get("ok"):
            assert isinstance(item["latency_ms"], int) and 0 <= item["latency_ms"] < 10000
            item["latency_ms"] = "$LATENCY"
        events.append(["POST", path, code, item])
        return item

    for action in ("test", "scan"):
        call("invalid", action, 422)
        call(99999, action, 404)
        call(812, action, 400)
        call(813, action, 400)
    assert server.calls == []
    assert call(810, "test")["via"] == "models"
    assert call(810, "scan") == {"models": []}
    assert server.calls.pop() == ["GET", "/v1/models", None, None]
    assert server.calls.pop() == ["GET", "/v1/models", None, None]
    server.response = 200, json.dumps({"data": [
        {"name": "z", "context_window": -1, "context_length": 99},
        {"id": "gpt-4o", "owned_by": "example", "multimodal": True},
        None, {}, {"name": "a", "max_input_tokens": 123}, {"id": "gpt-4o-mini", "max_context_tokens": 300}
    ]}).encode()
    data = call(811, "scan")["models"]
    assert [r["id"] for r in data] == ["a", "gpt-4o", "gpt-4o-mini", "z"]
    assert [r["context_window"] for r in data] == [123, 128000, 300, 99]
    assert call(811, "test")["model"] == "claude-demo"
    assert server.calls == [["GET", "/v1/models", "2023-06-01", None]] * 2
    server.calls.clear()
    with sqlite3.connect(db) as c:
        c.execute("INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format) "
                  "VALUES(814,810,'demo-1',0,'custom',1,0,'openai')")
    assert call(810, "test")["via"] == "chat"
    expected = {"model": "demo-1", "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1, "stream": False}
    assert server.calls.pop() == ["POST", "/v1/chat/completions", None, expected]
    server.response = 200, b'{"other":[]}'
    call(810, "scan", 400)
    for code in (307, 429):
        server.response = code, b""
        assert not call(810, "test")["ok"]
        call(810, "scan", 502)
    assert len(server.calls) == 5
    assert all(row[1] in {"/v1/models", "/v1/chat/completions"} for row in server.calls)
    if profile.name == "rust":
        server.calls.clear()
        with sqlite3.connect(db) as c:
            c.execute("UPDATE providers SET proxy_mode='inherit' WHERE id=810")
            c.execute("UPDATE providers SET base_url=? WHERE id=811", (base + "/unselected",))
        for pid in (810, 811):
            for action in ("scan", "test"):
                assert client.post(f"/api/providers/{pid}/{action}").status_code == 409
        assert server.calls == []
