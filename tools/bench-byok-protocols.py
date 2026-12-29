"""plan-20261217-kernel：真实 Axum 桌面入口 + 隔离 SQLite + 合成 HTTPS 服务。
只有 Rust 测试程序能临时信任回环根证书。无真实账户、系统信任修改或生产重放。
"""
import argparse
from contextlib import closing, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import secrets
import sqlite3
import subprocess
import threading
import time

identity = runpy.run_path(str(Path(__file__).with_name("bench-byok-tls.py")))["identity"]
PATHS = {
    "/v1/chat/completions": "openai",
    "/v1/responses": "openai-responses",
    "/v1/messages": "anthropic",
    "/v1beta/models/qa-gemini:streamGenerateContent?alt=sse": "gemini",
}
TEXT = "合成回执🌲"
HOLD = "等待断开，不可重发"
DRAFT = "验证计划"
CONFIRM = f"原始任务：\n{DRAFT}\n\n已确认的计划：\n{TEXT}"


def events(kind):
    if kind == "openai":
        yield {"choices": [{"delta": {"content": TEXT}, "finish_reason": "stop"}]}
    elif kind == "openai-responses":
        yield {"type": "response.output_text.delta", "sequence_number": 1, "delta": TEXT}
        yield {"type": "response.completed", "sequence_number": 2, "response": {"status": "completed"}}
    elif kind == "anthropic":
        yield {"type": "content_block_delta", "delta": {"type": "text_delta", "text": TEXT}}
        yield {"type": "message_delta", "delta": {"stop_reason": "end_turn"}}
        yield {"type": "message_stop"}
    else:
        yield {"candidates": [{"content": {"parts": [{"text": TEXT}]}, "finishReason": "STOP"}]}


def project(kind, body):
    if kind == "gemini":
        rows = body["contents"]
        system = body.get("systemInstruction", {}).get("parts", [{}])[0].get("text")
        return rows[-1]["parts"][0]["text"], system, [row["role"] for row in rows]
    assert body["model"] == "qa-" + kind and body["stream"] is True
    if kind == "openai-responses":
        assert body["store"] is False
    rows = body.get("input", body.get("messages"))
    system = body.get("system")
    if kind in ("openai", "openai-responses") and rows[0]["role"] == "system":
        system = rows[0]["content"]
        rows = rows[1:]
    return rows[-1]["content"], system, [row["role"] for row in rows]


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        kind = PATHS[self.path]
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        assert all(value.encode() not in raw for value in self.server.keys.values())
        key = self.server.keys[kind]
        header = {"anthropic": "x-api-key", "gemini": "x-goog-api-key"}.get(kind, "authorization")
        for name in ("authorization", "x-api-key", "x-goog-api-key"):
            want = ("Bearer " if name == "authorization" else "") + key
            assert self.headers.get_all(name) == ([want] if name == header else None)
        if kind == "anthropic":
            assert self.headers.get_all("anthropic-version") == ["2023-06-01"]
        prompt, system, roles = project(kind, json.loads(raw))
        # plan-align23-1 当前纯文本计划的草稿和确认有不同的权限说明，须逐协议核对指令层与行为约束。
        expected = {
            DRAFT: ("请只提供供用户审阅的 Markdown 计划正文", "不能直接读写项目", "等待人工确认", "不要声称已经写盘或执行计划"),
            CONFIRM: ("该计划已由用户确认", "未开启本机工具能力", "不要声称已修改文件或执行命令"),
        }.get(prompt)
        valid = roles == ["user"] and (
            isinstance(system, str) and system.startswith(expected[0]) and all(item in system for item in expected[1:])
            if expected else system is None)
        self.server.calls.append({"protocol": kind, "prompt": prompt, "roles": roles, "system_ok": valid})
        if prompt == HOLD:
            self.server.received.set()
            self.server.release.wait(15)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events(kind):
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())


@contextmanager
def desktop(exe, out, model, *, crash=False):
    marker = out / "port"
    if marker.exists():
        marker.unlink()
    root = out / "profile"
    token = secrets.token_hex(32)
    env = {k: v for k, v in os.environ.items()
           if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "SYSTEMDRIVE"}}
    env.update(CHATCODER_DESKTOP_PROFILE=str(root), CHATCODER_DESKTOP_TOKEN=token,
               CHATCODER_DESKTOP_ORIGIN="chatcoder-ui://workspace",
               CHATCODER_USER_CONFIG=str(root / "settings.json"),
               CHATCODER_LOCAL_PLAN_ROOT=str(out / "work"),
               CC_TEST_TLS_DIR=str(out), CC_TEST_TLS_PORT=str(model.server_port),
               USERPROFILE=str(root), HOME=str(root), TMP=str(out), TEMP=str(out))
    with (out / "host.log").open("ab") as log:
        proc = subprocess.Popen([exe, "--ignored", "--exact", "provider_protocol_tests::desktop"],
                                stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT,
                                cwd=out, env=env, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            until = time.monotonic() + 15
            while not marker.exists() or not marker.stat().st_size:
                assert proc.poll() is None and time.monotonic() < until, "测试入口未启动，请检查 host.log"
                time.sleep(.025)
            port = int(marker.read_text())

            def request(method, path, body=None, expected=200):
                with closing(HTTPConnection("127.0.0.1", port, timeout=6)) as conn:
                    headers = {"Content-Type": "application/json", "Origin": "chatcoder-ui://workspace",
                               "x-chatcoder-desktop": token}
                    conn.request(method, "/api/" + path, None if body is None else json.dumps(body), headers)
                    res = conn.getresponse()
                    data = res.read()
                    assert res.status == expected, (method, path, expected, res.status)
                    assert all(k.encode() not in data for k in model.keys.values()) and b"ccdp1:" not in data
                    return json.loads(data)
            yield request
        finally:
            if crash and proc.poll() is None:
                # 只中断本轮启动的测试子进程，验证上游已收到而本地未获回执的重启语义。
                proc.terminate()
            try:
                proc.communicate(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
                raise
            if not crash:
                assert proc.returncode == 0, "测试进程未正常关闭"


def turn(req, sid, tid):
    return next(t for t in req("GET", f"turns/sessions/{sid}") if t["id"] == tid)


def settled(req, sid, tid, want="completed"):
    until = time.monotonic() + 8
    while time.monotonic() < until:
        row = turn(req, sid, tid)
        if row["status"] != "running":
            assert row["status"] == want, (want, row["status"], row["summary"])
            return row
        time.sleep(.02)
    raise AssertionError("未收到轮次终态")


def body(pid, sid, model, prompt):
    return dict(project_id=pid, session_id=sid, model_id=model["id"],
                client_request_id=secrets.token_hex(16), provider_revision=model["provider_revision"],
                content=prompt, mode="plan" if prompt == DRAFT else "chat")


def projection(req, mid):
    return next(m for m in req("GET", "models?desktop=1") if m["id"] == mid)


def register(req, model, kind):
    base = f"https://byok.invalid:{model.server_port}"
    p = req("POST", "providers", {"name": "回环-" + kind, "api_format": kind, "base_url": base})
    pid = p["id"]
    key = req("POST", f"providers/{pid}/credentials", {"api_key": model.keys[kind]})
    mid = req("POST", "models", {"name": "qa-" + kind, "api_format": kind, "provider_id": pid})["id"]
    assert not projection(req, mid)["provider_authorized"]
    path = f"credentials/{key['id']}"
    grant = dict(allow_send_to=base, allow_format=kind, key_revision=key["key_revision"])
    req("PATCH", path, grant)
    current = projection(req, mid)
    assert current["provider_authorized"] and current["desktop_compatible"]
    return current, path, grant


def prepared(db, sid, request):
    # 严格在驱动新建、已关闭的独立资料库中合成“事务已提交，尚未出站”的中断点。
    assert db.name == "chatcoder.sqlite3" and db.parent.name == "profile"
    with closing(sqlite3.connect(db)) as conn, conn:
        assert not conn.execute("SELECT 1 FROM turns WHERE session_id=?", (sid,)).fetchone()
        mid = request["model_id"]
        content = json.dumps({"text": request["content"], "model_id": mid})
        uid = conn.execute("""INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(?,'user','text',?,0,0)""", (sid, content)).lastrowid
        tid = conn.execute("""INSERT INTO turns(session_id,user_message_id,status,token_usage,started_at)
            VALUES(?,?,'running',0,CURRENT_TIMESTAMP)""", (sid, uid)).lastrowid
        conn.execute("UPDATE messages SET turn_id=? WHERE id=?", (tid, uid))
        conn.execute("""INSERT INTO agents(session_id,turn_id,kind,name,status,model_id)
            VALUES(?,?,'main','Main','running',?)""", (sid, tid, mid))
        conn.execute("""INSERT INTO turn_snapshots(session_id,turn_id,user_message_id,file_list,new_files,rolled_back)
            VALUES(?,?,?,'[]','[]',0)""", (sid, tid, uid))
        audit = json.dumps({"project": request["project_id"], "revision": request["provider_revision"],
                            "request": request["client_request_id"], "delivery": "admitted"})
        conn.execute("""INSERT INTO audit_logs(session_id,turn_id,action,detail)
            VALUES(?,?,'native.provider.send',?)""", (sid, tid, audit))
        return tid


def execute(exe, out, model):
    db = out / "profile" / "chatcoder.sqlite3"
    expected = []
    cases = {}
    with desktop(exe, out, model, crash=True) as req:
        pid = req("POST", "projects", dict(name="隔离项目", path=str(out / "work"), auto_scan_rules=False))["id"]
        for kind in PATHS.values():
            data, key_path, grant = register(req, model, kind)

            def create():
                return req("POST", "sessions", {"model_id": data["id"], "project_id": pid})["id"]
            sid = create()
            text = "普通对话-" + kind
            message = body(pid, sid, data, text)
            req("POST", "turns", dict(message, project_id=pid + 1), 409)
            req("POST", "turns", dict(message, provider_revision="0" * 64), 409)
            assert req("GET", f"turns/sessions/{sid}") == []
            t = req("POST", "turns", message)
            assert settled(req, sid, t["id"])["summary"] == TEXT
            history = req("GET", f"turns/sessions/{sid}/messages")
            assert [m["content"]["text"] for m in history] == [text, TEXT]
            req("POST", "turns", message, 409)
            expected.append((kind, text))
            sid = create()
            tid = req("POST", "turns", body(pid, sid, data, DRAFT))["id"]
            pending = settled(req, sid, tid, "awaiting_confirmation")
            assert (out / "work" / pending["plan_doc_path"]).read_text(encoding="utf8") == TEXT
            confirm = f"turns/{tid}/plan/confirm"
            assert req("POST", confirm, {"accepted": True})["mode"] == "confirmed"
            assert settled(req, sid, tid)["plan_status"] == "done"
            req("POST", confirm, {"accepted": True}, 409)
            expected.extend([(kind, DRAFT), (kind, CONFIRM)])
            revoked = create()
            denied = req("POST", "turns", body(pid, revoked, data, DRAFT))["id"]
            settled(req, revoked, denied, "awaiting_confirmation")
            req("PATCH", key_path, {"allow_send_to": None})
            req("POST", f"turns/{denied}/plan/confirm", {"accepted": True}, 409)
            req("PATCH", key_path, grant)
            req("POST", f"turns/{denied}/plan/confirm", {"accepted": True}, 409)
            assert turn(req, revoked, denied)["status"] == "awaiting_confirmation"
            req("POST", f"turns/{denied}/plan/confirm", {"accepted": False})
            expected.append((kind, DRAFT))
            cur = projection(req, data["id"])
            assert cur["provider_revision"] != data["provider_revision"]
            cases[kind] = (create(), cur, key_path)
        chosen = cases["openai"][1]
        strand = req("POST", "sessions", {"model_id": chosen["id"], "project_id": pid})["id"]
        sent = body(pid, strand, chosen, HOLD)
        live = req("POST", "turns", sent)
        assert model.received.wait(8)
        expected.append(("openai", HOLD))
    model.release.set()
    fixture = {}
    for kind, (sid, cur, _) in cases.items():
        msg = body(pid, sid, cur, "续跑-" + kind)
        fixture[kind] = (prepared(db, sid, msg), msg)
    with desktop(exe, out, model) as req:
        phase = turn(req, strand, live["id"])["status"]
        details = {"after_dispatch": phase, "before_dispatch": {}, "resumed": []}
        req("POST", "turns", sent, 409)
        if phase == "interrupted":
            req("POST", f"turns/{live['id']}/resume", {}, 409)
        for kind, (sid, cur, path) in cases.items():
            tid, message = fixture[kind]
            status = turn(req, sid, tid)["status"]
            details["before_dispatch"][kind] = status
            if status != "interrupted":
                continue
            url = f"turns/{tid}/resume"
            other = cases["gemini" if kind != "gemini" else "openai"][1]["id"]
            req("PATCH", f"sessions/{sid}", {"model_id": other})
            req("POST", url, {}, 409)
            req("PATCH", f"sessions/{sid}", {"model_id": cur["id"]})
            assert req("POST", url, {})["id"] == tid
            assert settled(req, sid, tid)["summary"] == TEXT
            req("POST", url, {}, 400)
            req("POST", "turns", message, 409)
            expected.append((kind, message["content"]))
            details["resumed"].append(kind)
    assert [(entry["protocol"], entry["prompt"]) for entry in model.calls] == expected
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        details["running"] = conn.execute("SELECT count(*) FROM turns WHERE status='running'").fetchone()[0]
    for path in [*db.parent.glob("chatcoder.sqlite3*"), out / "host.log"]:
        raw = path.read_bytes()
        assert all(value.encode() not in raw for value in model.keys.values())
    report = dict(test_binary=sha256(exe.read_bytes()).hexdigest(), requests=model.calls,
                  recovery=details, plaintext_found=False, synthetic_pre_dispatch=True)
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    failures = sorted({entry["protocol"] for entry in model.calls if not entry["system_ok"]})
    print("各协议 HTTPS 请求：", len(model.calls), "系统指令分层错误：", failures, "重启：", details)
    assert not failures
    assert phase == "interrupted" and details["running"] == 0
    assert details["resumed"] == list(PATHS.values())


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("test_exe", type=Path)
    cli.add_argument("out", type=Path)
    args = cli.parse_args()
    if os.name != "nt" or not __debug__:
        cli.error("需要 Windows 和断言")
    out = args.out.resolve()
    out.mkdir(exist_ok=False, parents=True)
    (out / "profile").mkdir()
    (out / "work" / "ai").mkdir(parents=True)
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        model.socket = identity(out).wrap_socket(model.socket, server_side=True)
        model.keys = {fmt: "qa-" + secrets.token_hex(24) for fmt in PATHS.values()}
        model.calls = []
        model.received = threading.Event()
        model.release = threading.Event()
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            execute(args.test_exe.resolve(strict=True), out, model)
        finally:
            model.release.set()
            model.shutdown()
            thread.join()

