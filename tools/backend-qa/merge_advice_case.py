"""合成双树，干净批次双端对照；仅本机替身处理冲突，不执行建议写入。"""
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading

import httpx
from websockets.sync.client import connect
from worktree_apply_case import qa, side, main, exe, home, db, seed, commit, state


class Local(BaseHTTPRequestHandler):
    calls = 0
    error = False

    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions" and "Authorization" not in self.headers
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        message, = body["messages"]
        assert message["role"] == "user" and body["model"] == "offline-merge" and "tools" not in body
        assert all(part in message["content"] for part in ("base", "left value", "right value"))
        Local.calls += 1
        content = "<<<<<<< still unresolved" if Local.error else "\x60\x60\x60txt\nmerged value\n\x60\x60\x60"
        value = json.dumps({"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(value)


@contextmanager
def service():
    with ThreadingHTTPServer(("127.0.0.1", 0), Local) as server:
        url = f"http://127.0.0.1:{server.server_port}/v1"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield url
        finally:
            server.shutdown()
            thread.join(10)


def compare(client):
    result = client.post("projects/1/worktrees", json={"name": "local", "branch": "dev/qa"})
    assert result.status_code == 200, result.status_code
    worktree = result.json()
    linked = Path(worktree["path"])
    assert linked == main / ".chatcoder/worktrees/local"
    path = f"projects/worktrees/{worktree['project_id']}/merge/"
    (linked / "new.md").write_bytes(b"new\n")
    (linked / "remove.md").unlink()
    commit(linked, ["remove.md", "new.md"])
    snapshot = state(main), state(linked)
    result = client.post(path + "ai-all", json={"for_apply": True})
    assert result.status_code == 200, result.status_code
    body = result.json()
    assert body["ok"] and body["merge_id"].startswith("m-") and body["preview_id"] == body["preview"]["preview_id"]
    report = body["report"]
    assert Local.calls == 0 and "remove.md" not in body["resolved"]
    assert len(body["preview_id"]) == 43 and report["total"] == report["git"] == 1
    assert (state(main), state(linked)) == snapshot
    pairs = [body["resolved"], {k: report[k] for k in ("git", "ai", "conflicted", "failed", "total", "skipped")},
             [(f["path"], f["status"]) for f in body["preview"]["files"]]]
    pairs[-1].sort()
    (home / "out.json").write_text(json.dumps(pairs), encoding="utf8")
    print(side, "clean batch: no model call, single-use preview, no automatic write")
    return path, linked


def native(client, base, path, linked):
    (main / "data.txt").write_bytes(b"left value\n")
    (linked / "data.txt").write_bytes(b"right value\n")
    commit(main, ["data.txt"])
    commit(linked, ["data.txt"])
    saved = state(main), state(linked)
    data = {"path": "data.txt", "model_id": 1}
    reply = client.post(path + "ai", json={**data, "hunk": {"ours": "left", "theirs": "right"}})
    assert reply.status_code == 200 and reply.json() == {
        "ok": True, "model": "offline-merge", "suggestion": "merged value"}, reply.json()
    assert client.post(path + "ai", json={**data, "model_id": 2}).json()["ok"] is False
    assert client.post(path + "ai", json={**data, "hunk": "invalid"}).status_code == 422
    assert client.post(path + "ai-all", json={"session_id": 2}).status_code == 403
    assert Local.calls == 1
    with connect("ws" + base[4:] + "/ws/sessions/1", proxy=None, open_timeout=10) as ws:
        response = client.post(path + "ai-all", json={"model_id": 1, "session_id": 1, "for_apply": True})
        result = response.json()
        assert response.status_code == 200 and result["ok"] and result["preview_id"] == result["preview"]["preview_id"]
        assert result["resolved"]["data.txt"] == "merged value" and result["report"]["ai"] == 1
        assert Local.calls == 2
        events = []
        for _ in range(30):
            event = json.loads(ws.recv(timeout=5))
            if event["event"] != "merge.progress":
                assert event["event"] not in ("token.delta", "thinking.delta")
                continue
            payload = event["payload"]
            assert payload["merge_id"] == result["merge_id"] and payload["session_id"] == 1
            assert "merged value" not in json.dumps(payload)
            events.append(payload["phase"])
            if events[-1] == "done":
                assert result["report"] == payload["summary"]
                break
        assert events[:2] == ["prepare", "detect"] and events[-1] == "done" and "tool" in events
    Local.error = True
    response = client.post(path + "ai-all", json={}).json()
    assert response["report"]["failed"] == 1 and "data.txt" not in response["resolved"]
    assert Local.calls == 3 and saved == (state(main), state(linked))
    print("native: local model, bounded failures, session progress", len(events), "events; no chat output or writes")


def run():
    assert os.environ["CHATCODER_WORKTREE_SUGGEST"] == "1"
    with qa.start("fresh", {}, [exe, "--init-empty"], db):
        pass
    seed()
    with service() as url:
        if side == "rust":
            os.environ["CHATCODER_LOCAL_CHAT_URL"] = url + "/chat/completions"
            with closing(sqlite3.connect(db)) as c, c:
                c.execute("""INSERT INTO models(id,name,base_url,intelligence_level,source_type,is_active,is_multimodal,api_format)
                          VALUES(1,'offline-merge',?,1,'local',1,0,'openai')""", [url])
                c.execute("""INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
                          VALUES(1,1,'active',0,'default',0,'none',0)""")
        cmd = [sys.executable, "-u", "-B", qa.__file__, "serve"] if side == "python" else [exe, "--writable"]
        with qa.start(side, {}, cmd, db) as base:
            with httpx.Client(base_url=base + "/api/", trust_env=False, timeout=60) as client:
                path, linked = compare(client)
                if side == "rust":
                    native(client, base, path, linked)
        if side == "rust":
            del os.environ["CHATCODER_WORKTREE_SUGGEST"]
            with qa.start("no-advice", {}, [exe, "--writable"], db) as base:
                with httpx.Client(base_url=base + "/api/", trust_env=False, timeout=10) as client:
                    assert client.post(path + "ai-all", json={}).status_code == 403
                    assert client.post(path + "ai", json={"path": "data.txt"}).status_code == 403
            assert Local.calls == 3
            print("independent suggestion switch: denied")


if __name__ == "__main__":
    run()
