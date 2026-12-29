"""plan-20261229-at-mentions：仅启动临时空库和回环模型，验证出站、工具、注入和撤回。"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx


class Model(BaseHTTPRequestHandler):
    started = threading.Event()
    release = threading.Event()
    child_read = threading.Event()
    requests = []
    target = None

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Model.requests.append(body)
        latest = next(m for m in reversed(body["messages"]) if m["role"]!="system")
        if latest.get("tool_call_id")=="child-test":
            Model.child_read.wait(3)
        if latest.get("tool_call_id")=="child-ref-1":
            Model.child_read.set()
        if latest.get("content") == "等候补充":
            Model.started.set()
            Model.release.wait(15)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        delta = {"content": "已收到"}
        finish = "stop"
        if latest.get("content") == "核对历史":
            finish = "tool_calls"
            delta = {"tool_calls": [{"index": 0, "id": "lookup", "type": "function", "function": {
                "name": "read_session_context", "arguments": json.dumps({"session_id": self.target})}}]}
        if latest.get("content") == "读取配置":
            finish = "tool_calls"
            delta={"tool_calls":[{"index":0,"id":"read-ci","type":"function","function":{
                "name":"fs_read","arguments":json.dumps({"path":".github/ci.yml"})}}]}
        if latest.get("content") == "模拟派发":
            finish = "tool_calls"
            delta = {"tool_calls":[{"index":0,"id":"child-test","type":"function","function":{
                "name":"spawn_subagent","arguments":json.dumps({"name":"只读夹具","role":"explore","mode":"readonly","prompt":"模拟子任务"})}}]}
        if latest.get("content") == "模拟子任务":
            finish = "tool_calls"
            delta = {"tool_calls":[{"index":i,"id":f"child-ref-{i}","type":"function","function":{
                "name":"read_session_context","arguments":json.dumps({"session_id":target})}} for i,target in enumerate((self.target,99999))]}
        for frame in [{"choices": [{"delta": delta}]}, {"choices": [{"delta": {}, "finish_reason": finish}]}]:
            self.wfile.write(("data: " + json.dumps(frame, ensure_ascii=False) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def run(root, process, base):
    db = root / "test.db"
    ready = json.loads(process.stdout.readline())
    assert ready["pid"] == process.pid
    url = "http://127.0.0.1:" + str(ready["port"]) + "/api/"
    with httpx.Client(base_url=url, trust_env=False, timeout=12) as client:
        def post(path, status=200, /, **data):
            res = client.post(path, json=data)
            assert res.status_code == status, (path, res.status_code, res.text[:350])
            return res.json()

        def wait_done(tid, expected="completed"):
            for _ in range(160):
                with closing(sqlite3.connect(db)) as conn:
                    status = conn.execute("SELECT status,summary FROM turns WHERE id=?", (tid,)).fetchone()
                if status[0] != "running":
                    assert status[0] == expected, status
                    return
                time.sleep(.05)
            raise AssertionError("等待轮次结束超时")

        project = root / "project"
        project.mkdir()
        (project/"ai").mkdir()
        (project / "main.ts").write_text("main")
        (project / ".github").mkdir()
        (project / ".github" / "ci.yml").write_text("config")
        (project / ".env").write_text("dummy")
        mid = post("models", name="qa-chat", base_url=base, context_window=65536)["id"]
        pid = post("projects", name="测试", path=str(project))["id"]
        def session(title):
            return post("sessions", project_id=pid, title=title, model_id=mid, permission_mode="agent")["id"]
        sid = session("主对话")
        target = Model.target = session("新名称")
        refs = [{"kind": "session", "value": str(target), "label": "旧名称", "project_label": "测试",
                 "target_project_id": pid, "archived": False}]
        files = [{"kind": "file", "value": ".github/ci.yml", "label": "ci.yml"}]
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,'user','text',?,0,0)",
                         (target, json.dumps({"text": "历史证据"})))
        def paths(s, q=""):
            res = client.get(f"projects/{pid}/files/search", params={"mode":"mention","session_id":s,"q":q})
            assert res.status_code == 200, res.text
            return res.json()
        assert "main.ts" in paths(sid) and ".env" not in paths(sid) and ".github/ci.yml" in paths(sid, "ci")
        branch = root / "branch"
        branch.mkdir()
        (branch / "branch.ts").write_text("branch")
        tree = session("分支")
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE sessions SET worktree_path=? WHERE id=?", (str(branch), tree))
        assert paths(tree) == ["branch.ts"]
        bad = [{"kind":"file","label":".env","value":".env"}]
        post("turns", 422, session_id=sid, content="拒绝", refs=bad)
        post("turns", 409, session_id=sid, content="删除", refs=[{"kind":"file","value":"gone.ts","label":"gone.ts"}])
        post("turns", 409, session_id=sid, content="自身", refs=[dict(refs[0], value=str(sid))])
        tid = post("turns", session_id=sid, content="核对历史", refs=files+refs)["id"]
        wait_done(tid)
        sent = Model.requests[0]
        prompt = json.dumps(sent["messages"],ensure_ascii=False)
        assert all(x in prompt for x in ["历史证据",".github/ci.yml","新名称"]), prompt[:500]
        assert any(t["function"]["name"]=="read_session_context" for t in sent.get("tools",[]))
        results=[m for m in Model.requests[-1]["messages"] if m["role"]=="tool"]
        assert results and "历史证据" in results[-1]["content"], results
        check=session("文件读取")
        file_turn=post("turns",session_id=check,mode="readonly",content="读取配置",refs=files)["id"]
        wait_done(file_turn)
        result=[m for m in Model.requests[-1]["messages"] if m.get("tool_call_id")=="read-ci"]
        assert result and "config" in result[0]["content"],result
        print("已验证工作树隔离、配置文件、引用校验、真实文件和会话读取工具及模型请求")
        running = post("turns", session_id=sid, content="等候补充")["id"]
        assert Model.started.wait(8)
        path = f"turns/{running}/inputs"
        data = dict(content="补充说明", refs=refs, request_id="once")
        assert post(path, **data)["queued"] and post(path, **data)["queued"]
        post(path,409,**dict(data,refs=files))
        post(path,422,**dict(data,refs=bad,request_id="bad"))
        Model.release.set()
        wait_done(running)
        latest = next(m["content"] for m in reversed(Model.requests[-1]["messages"]) if m["role"]=="user")
        assert "历史证据" in latest and "补充说明" in latest, latest[:180]
        assert not post(path, **data)["queued"]
        with closing(sqlite3.connect(db)) as conn:
            rows = conn.execute("SELECT content FROM messages WHERE turn_id=? AND sender_type='user' ORDER BY id",(running,)).fetchall()
            assert len(rows)==2 and json.loads(rows[-1][0])["refs"][0]["label"]=="新名称",rows
        original = post(f"turns/{tid}/rollback?rollback_files=false")
        assert original["user_refs"][0]["value"]==".github/ci.yml"
        print("已验证轮中补充、去重、不同引用冲突、失效回执、节选投递和整轮撤回恢复")
        for mode in ("readonly","workflow"):
            current=session(mode)
            tid=post("turns",session_id=current,content="验证模式",mode=mode,refs=files+refs)["id"]
            wait_done(tid)
            sent=Model.requests[-1]
            assert "历史证据" in json.dumps(sent["messages"],ensure_ascii=False)
            names={t["function"]["name"] for t in sent.get("tools",[])}
            assert {"read_session_context","fs_read"}<=names
            if mode=="readonly":
                assert "fs_write" not in names
            print("已验证模式",mode)
        child_parent=post("sessions",project_id=pid,title="模拟子代理",model_id=mid,permission_mode="agent",approval_mode="full")["id"]
        marker=len(Model.requests)
        tid=post("turns",session_id=child_parent,content="模拟派发",refs=refs)["id"]
        wait_done(tid)
        for _ in range(60):
            child_requests=[r for r in Model.requests[marker:] if any(m.get("content")=="模拟子任务" for m in r["messages"])]
            if len(child_requests)>1:
                break
            time.sleep(.1)
        if len(child_requests)<2:
            with closing(sqlite3.connect(db)) as conn:
                print(conn.execute("SELECT kind,status FROM agents WHERE session_id=?",(child_parent,)).fetchall())
                print(conn.execute("SELECT msg_type,substr(content,1,420) FROM messages WHERE session_id=? AND thread_id IS NOT NULL",(child_parent,)).fetchall())
            raise AssertionError([r["messages"][-1] for r in Model.requests[marker:]])
        results=[m["content"] for m in child_requests[-1]["messages"] if m["role"]=="tool"]
        assert len(results)==2 and "历史证据" in results[0] and "未被明确引用" in results[1], results
        print("只读子代理在回环模型下成功读取已授权会话，拒绝未授权会话")
        current=session("规划")
        tid=post("turns",session_id=current,mode="plan",content="验证计划",refs=files+refs)["id"]
        wait_done(tid,"awaiting_confirmation")
        assert (project/"ai"/f"chatcoder-plan-{current}-{tid}.md").is_file()
        with closing(sqlite3.connect(db)) as conn,conn:
            conn.execute("UPDATE sessions SET title='归档后的名称',status='archived' WHERE id=?",(target,))
        post(f"turns/{tid}/plan/confirm",accepted=True)
        wait_done(tid)
        content=json.dumps(Model.requests[-1]["messages"],ensure_ascii=False)
        assert "历史证据" in content and "归档后的名称" in content
        print("计划确认后成功复核改名及归档的历史引用")



if __name__ == "__main__":
    exe = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="chatcoder-mentions-") as folder, ThreadingHTTPServer(("127.0.0.1",0), Model) as model:
        root = Path(folder).resolve(strict=True)
        base = f"http://127.0.0.1:{model.server_port}/v1"
        threading.Thread(target=model.serve_forever, daemon=True).start()
        env={k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","PATHEXT","SYSTEMDRIVE"}}
        env.update(CHATCODER_SQLITE=str(root/"test.db"), CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions",
                   SERVER_PORT="0", HOME=folder, TEMP=folder, TMP=folder, USERPROFILE=folder, CHATCODER_AGENT_TOOLS="1", CHATCODER_LOCAL_PLAN_ROOT=str(root/"project"))
        with (root/"server.log").open("wb") as log:
            proc=subprocess.Popen([str(exe),"--init-empty"],cwd=root,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
            try:
                run(root,proc,base)
            except Exception:
                print((root/"server.log").read_text(encoding="utf8",errors="replace")[-1800:])
                raise
            finally:
                Model.release.set()
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=10)
                model.shutdown()
