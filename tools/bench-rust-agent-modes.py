"""plan-fix21-1 只在临时项目和本机回环模型验证计划、工作流、记忆及上下文用量。"""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

import httpx


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions" and not self.headers.get("Authorization")
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        tools = {t["function"]["name"] for t in request.get("tools", [])}
        prompt = messages[-1]["content"]
        message = dict(role="assistant", content="已核对")
        code = "stop"
        if messages[-1]["role"] == "tool":
            assert messages[-1]["tool_call_id"] == "test-1"
        elif prompt in ("复查压缩", "复查恢复"):
            texts = [m["content"] for m in messages[:-1]]
            assert ("很早的约定" + "早" * 1500 in texts) == (prompt == "复查恢复")
            assert any("<compacted-summary>" in t and "很早的约定" in t for t in texts) == (prompt == "复查压缩")
            assert "最近两轮" in texts and "触发压缩" in texts
        elif prompt == "计划检查":
            assert "fs_read" in tools and "fs_write" not in tools
            message["content"] = "# 检查计划\n核对测试目录。"
        elif prompt.startswith("原始任务："):
            assert "fs_write" in tools and "检查计划" in prompt
        elif prompt in ("规划流程", "记录偏好", "关闭后尝试"):
            name = "plan_workflow" if prompt == "规划流程" else "memory_write"
            assert name in tools
            args = dict(title="验证流程", goal="核对输出", steps=[
                dict(kind="explore", title="检查", task="检查输入"),
                dict(kind="execute", title="写入", task="生成结果", write_scope=["result.txt"]),
                dict(kind="review", title="核对", task="评估结果"),
            ]) if name == "plan_workflow" else dict(text="关闭时不应新增" if prompt == "关闭后尝试" else "合成项目只使用纯文本", candidate=True)
            message["content"] = ""
            message["tool_calls"] = [dict(id="test-1", type="function", function=dict(
                name=name, arguments=json.dumps(args, ensure_ascii=False)))]
            code = "tool_calls"
        elif "生成结果" in prompt and "fs_write" in tools:
            message["content"] = json.dumps(dict(summary="完成", files=[dict(path="result.txt", content="合成结果")]))
        elif "评估结果" in prompt:
            message["content"] = json.dumps(dict(decision="pass", summary="验证通过", criteria=[], issues=[]))
        answer = dict(choices=[dict(message=message, finish_reason=code)],
                      usage=dict(prompt_tokens=57600 if prompt == "触发压缩" else 321 if messages[-1]["role"] == "tool" else 111, completion_tokens=9))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(answer).encode())


def run(ac, project, base, db):
    def post(path, /, **body):
        result = ac.post(path, json=body or None)
        assert result.status_code == 200, (path, result.status_code, result.text[:300])
        return result.json()

    def read(sql, *args):
        with closing(sqlite3.connect(db)) as conn:
            return conn.execute(sql, args).fetchall()

    def wait(sql, item, want):
        for _ in range(180):
            data = read(sql, item)
            if data and data[0][0] == want:
                return
            if data and data[0][0] == "failed":
                break
            time.sleep(.04)
        raise AssertionError((sql, want, data, read("SELECT status,summary FROM turns"),
                              read("SELECT msg_type,substr(content,1,240) FROM messages ORDER BY id DESC LIMIT 4")))

    model = post("models", name="offline-mock", base_url=base, context_window=64000)["id"]
    pid = post("projects", name="测试", path=str(project))["id"]
    assert ac.put("settings/global", json={"memory_enabled": True, "workflow_isolation_default": "shared"}).is_success
    turn = "SELECT status FROM turns WHERE id=?"
    for mode, prompt in [("plan", "计划检查"), ("workflow", "规划流程"), ("agent", "记录偏好")]:
        sid = post("sessions", project_id=pid, model_id=model, permission_mode=mode)["id"]
        if mode == "agent":
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("UPDATE sessions SET approval_mode='auto_edit' WHERE id=?", (sid,))
        tid = post("turns", session_id=sid, mode=mode, content=prompt)["id"]
        if mode == "plan":
            wait(turn, tid, "awaiting_confirmation")
            doc = project / f"ai/chatcoder-plan-{sid}-{tid}.md"
            assert "检查计划" in doc.read_text(encoding="utf-8")
            post(f"turns/{tid}/plan/confirm", accepted=True)
        wait(turn, tid, "completed")
        if mode == "workflow":
            rows = read("SELECT id,status FROM workflow_runs WHERE kind='program' AND session_id=?", sid)
            assert rows and rows[0][1] == "draft", read("SELECT content FROM messages WHERE turn_id=?", tid)
            rid = rows[0][0]
            assert not (project / "result.txt").exists()
            post(f"workflows/{rid}/start")
            wait("SELECT status FROM workflow_runs WHERE id=?", rid, "done")
            assert (project / "result.txt").read_text(encoding="utf-8") == "合成结果"
        elif mode == "agent":
            assert read("SELECT text,candidate FROM memory_entries WHERE turn_id=?", tid) == [("合成项目只使用纯文本", 1)]
            assert read("SELECT last_prompt_tokens FROM sessions WHERE id=?", sid) == [(321,)]
            assert ac.put("settings/global", json={"memory_enabled": False}).is_success
            next_id = post("turns", session_id=sid, mode=mode, content="关闭后尝试")["id"]
            wait(turn, next_id, "completed")
            assert not read("SELECT text FROM memory_entries WHERE turn_id=?", next_id)
        print(mode, "通过")
    sid = post("sessions", project_id=pid, model_id=model, permission_mode="agent")["id"]
    for prompt in ("很早的约定" + "早" * 1500, "最近两轮", "触发压缩", "复查压缩", "复查恢复"):
        tid = post("turns", session_id=sid, mode="agent", content=prompt)["id"]
        wait(turn, tid, "completed")
        if prompt == "触发压缩":
            blocks = ac.get(f"sessions/{sid}/compactions").json()
            assert len(blocks) == 1 and blocks[0]["saved_tokens"] > 0, blocks
            assert ac.get(f"turns/sessions/{sid}/usage").json()["source"] == "est"
        if prompt == "复查压缩":
            result = post(f"sessions/{sid}/compactions/{blocks[0]['compaction_id']}/restore")
            assert result["restored_messages"] == 2, result
    print("跨轮压缩、摘要注入和原文恢复通过")


def main(exe):
    if not __debug__:
        raise RuntimeError("请关闭 Python 优化模式以启用断言")
    with tempfile.TemporaryDirectory(prefix="chatcoder-modes-") as folder:
        root = Path(folder).resolve()
        project = root / "project"
        project.mkdir()
        db = root / "isolated.db"
        with ThreadingHTTPServer(("127.0.0.1", 0), Model) as host:
            threading.Thread(target=host.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{host.server_port}/v1"
            env = {k: v for k, v in os.environ.items() if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "SYSTEMDRIVE"}}
            env.update(CHATCODER_SQLITE=str(db), CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions",
                       SERVER_PORT="0", HOME=str(root), TEMP=str(root), TMP=str(root), USERPROFILE=str(root),
                       CHATCODER_LOCAL_WORKFLOWS="1", CHATCODER_DESKTOP_INTERACTIVE="1", CHATCODER_AGENT_TOOLS="1",
                       CHATCODER_USER_CONFIG=str(root/"settings.json"))
            with (root/"server.log").open("wb") as log:
                p = subprocess.Popen([str(Path(exe).resolve(strict=True)), "--init-empty"], cwd=root, env=env,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log,
                                     creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                try:
                    port = int(json.loads(p.stdout.readline())["port"])
                    with httpx.Client(base_url=f"http://127.0.0.1:{port}/api/", trust_env=False) as ac:
                        run(ac, project, base, db)
                finally:
                    if p.poll() is None:
                        p.terminate()
                    p.wait(timeout=5)
                    host.shutdown()


if __name__ == "__main__":
    main(sys.argv[1])
