"""plan-20261213-collab-context：保留原生会话，分离思考、工具与上下文用量。"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import signal
import subprocess
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from app.core.config import settings
from app.core.http_client import get_proxy_url

from . import resources
from .agy_progress import record_headless_children
from .job import extract_tool_paths


class AgentError(Exception):
    pass


_desktop_codex = None


def locate_codex():
    global _desktop_codex
    if os.name == "nt" and (_desktop_codex is None or not _desktop_codex.is_file()):
        # plan-20261213-5：PATH 中的旧 npm 版本可能无法读取新版桌面端配置。
        powershell = (
            Path(os.environ["SYSTEMROOT"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        )
        try:
            location = (
                subprocess.check_output(
                    [
                        str(powershell),
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "(Get-AppxPackage -Name OpenAI.Codex).InstallLocation",
                    ],
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    stderr=-3,
                    timeout=4,
                )
                .decode(errors="replace")
                .strip()
            )
            if location and Path(location).is_absolute():
                _desktop_codex = Path(location) / "app/resources/codex.exe"
        except (OSError, subprocess.SubprocessError):
            pass


def executable(agent: str) -> list[str]:
    # plan-20261213-collab-overhaul：优先使用设置页指定的自定义 CLI 路径。
    custom = (
        getattr(settings, "collab_codex_path", "")
        if agent == "codex"
        else getattr(settings, "collab_agy_path", "")
    ).strip()
    if custom:
        custom_path = Path(custom).expanduser()
        if custom_path.is_file():
            return [str(custom_path)]
        raise AgentError(f"自定义路径不可用：{custom}")
    if agent == "codex" and _desktop_codex and _desktop_codex.is_file():
        return [str(_desktop_codex)]
    name = "codex" if agent == "codex" else "agy"
    roots = [Path.home() / ".local/bin", Path.home() / ".nvmd/bin", Path.home() / ".codex/bin"]
    if os.name == "nt":
        if os.getenv("LOCALAPPDATA"):
            roots.insert(0, Path(os.environ["LOCALAPPDATA"]) / "agy/bin")
        if os.getenv("APPDATA"):
            roots.append(Path(os.environ["APPDATA"]) / "npm")
    else:
        roots.extend([Path("/opt/homebrew/bin"), Path("/usr/local/bin")])
    filename = name + (".exe" if os.name == "nt" else "")
    # plan-20261213-5：避免 Windows 在当前项目里优先找到同名文件。
    search = [p for p in os.get_exec_path() if os.path.isabs(p)]
    for root in [*(Path(p) for p in search), *roots]:
        path = root / filename
        if path.is_file() and os.access(path, os.X_OK):
            return [str(path)]
        if os.name == "nt" and agent == "codex":
            js = root / "node_modules/@openai/codex/bin/codex.js"
            node = shutil.which("node.exe", path=os.pathsep.join(search))
            if js.is_file() and node:
                return [node, str(js)]
    raise AgentError(
        "未找到 Codex CLI，请安装后运行 codex login"
        if agent == "codex"
        else "需要 Antigravity CLI，请安装并运行 agy login"
    )


@asynccontextmanager
async def process(agent, args, cwd=None):
    if agent == "codex" and not _desktop_codex:
        await asyncio.to_thread(locate_codex)
    env = os.environ.copy()
    proxy = get_proxy_url()
    if proxy:
        env.update(HTTPS_PROXY=proxy, HTTP_PROXY=proxy)
    for key in ("CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_MANAGED_BY_NPM"):
        env.pop(key, None)
    flags = (
        {"creationflags": subprocess.CREATE_NO_WINDOW}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    proc = await asyncio.create_subprocess_exec(
        *executable(agent),
        *args,
        cwd=cwd or Path.home(),
        env=env,
        stdin=-1,
        stdout=-1,
        stderr=subprocess.DEVNULL,
        limit=16 * 1024 * 1024,
        **flags,
    )
    try:
        yield proc
    finally:
        if proc.returncode is None:
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 0.4)
            except asyncio.TimeoutError:
                # plan-20261213-5：Windows 的启动器会另外派生引擎，停止时须一起结束。
                if os.name == "nt":
                    await asyncio.to_thread(
                        subprocess.run,
                        [
                            str(Path(os.environ["SYSTEMROOT"]) / "System32/taskkill.exe"),
                            "/PID",
                            str(proc.pid),
                            "/T",
                            "/F",
                        ],
                        capture_output=True,
                        creationflags=subprocess.CREATE_NO_WINDOW,
                    )
                else:
                    with suppress(ProcessLookupError):
                        os.killpg(proc.pid, signal.SIGKILL)
                if proc.returncode is None:
                    with suppress(ProcessLookupError):
                        proc.kill()
                await proc.communicate()


async def write(proc, obj):
    proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
    await proc.stdin.drain()


async def read(proc):
    timeout = getattr(settings, "collab_member_timeout_sec", 900)
    coro = proc.stdout.readline()
    while True:
        line = await (asyncio.wait_for(coro, timeout) if timeout and timeout > 0 else coro)
        if not line:
            break
        try:
            value = json.loads(line)
        except ValueError:
            coro = proc.stdout.readline()
            continue
        if isinstance(value, dict):
            return value
        coro = proc.stdout.readline()
    raise AgentError("命令行提前退出，请检查登录、网络及 CLI 版本")


class Codex:
    def __init__(self, proc):
        self.proc = proc
        self.seq = 0

    async def send(self, method, **params):
        self.seq += 1
        await write(self.proc, {"id": self.seq, "method": method, "params": params})

    async def request(self, method, **params):
        await self.send(method, **params)
        while True:
            obj = await read(self.proc)
            if obj.get("id") == self.seq and "method" not in obj:
                if obj.get("error"):
                    raise AgentError(obj["error"].get("message") or "Codex 请求失败")
                return obj["result"]

    async def init(self):
        await self.request(
            "initialize", clientInfo={"name": "chatcoder", "title": "ChatCoder", "version": "1.0"}
        )
        await write(self.proc, {"method": "initialized"})


async def codex_models():
    async with process("codex", ["app-server"]) as proc:
        rpc = Codex(proc)
        await rpc.init()
        auth = await rpc.request("account/read")
        if not auth.get("account") and auth.get("requiresOpenaiAuth"):
            raise AgentError("请先在终端执行 codex login")
        models = []
        cursor = None
        while True:
            data = await rpc.request("model/list", cursor=cursor)
            for m in data["data"]:
                if not m.get("hidden"):
                    models.append(
                        dict(
                            id=m["model"],
                            name=m.get("displayName") or m["model"],
                            efforts=[e["reasoningEffort"] for e in m["supportedReasoningEfforts"]],
                            default=m.get("defaultReasoningEffort"),
                            preferred=m.get("isDefault", False),
                        )
                    )
            cursor = data.get("nextCursor")
            if not cursor:
                return sorted(models, key=lambda m: not m["preferred"])


def agy_models(raw):
    groups = {}
    levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
    for row in raw.splitlines():
        parts = re.split(r"\s+", row.strip(), maxsplit=1)
        if len(parts) != 2 or not re.fullmatch(r"[a-z0-9][a-z0-9_.-]*", parts[0]):
            continue
        key, label = parts
        family, _, level = key.rpartition("-")
        if not family or level not in levels:
            family, level = key, ""
        m = groups.setdefault(
            family, dict(id=family, name=label, efforts=[], default="", variants={})
        )
        if level:
            m["name"] = re.sub(r"\s*\(" + level + r"\)$", "", label, flags=re.I)
            m["variants"][level] = key
            m["efforts"] = sorted(m["variants"], key=levels.index)
            m["default"] = "medium" if "medium" in m["efforts"] else m["efforts"][0]
    return list(groups.values())


async def antigravity_models():
    async with process("antigravity", ["models"]) as proc:
        data, _ = await proc.communicate()
        models = agy_models(data.decode(errors="replace"))
        if proc.returncode or not models:
            raise AgentError("未能读取模型，请运行 agy login 并检查 agy models")
        return models


def _codex_file_changes(item: dict) -> tuple[list[str], str]:
    changes = item.get("changes") or []
    paths: list[str] = []
    diffs: list[str] = []
    for c in changes:
        if not isinstance(c, dict):
            continue
        p = str(c.get("path") or "").strip()
        if p:
            paths.append(p)
        change_kind = c.get("kind")
        kind_type = (
            str(change_kind.get("type") or "").lower()
            if isinstance(change_kind, dict)
            else str(change_kind or "").lower()
        )
        if isinstance(change_kind, dict) and change_kind.get("movePath"):
            paths.append(str(change_kind["movePath"]))
        d = c.get("diff")
        if isinstance(d, str) and d.strip():
            body = d.strip("\r\n")
            # plan-20261213-collab-flow-overhaul：为缺少 ---/+++ 头的补丁补全标准 unified diff 头，
            # 让单文件与多文件解析器都能准确判定 added / deleted / modified 与增删行数。
            if p and not body.startswith(("--- ", "diff --git ")):
                norm = p.replace("\\", "/")
                if kind_type in ("add", "added", "create", "created"):
                    header = f"--- /dev/null\n+++ b/{norm}\n"
                elif kind_type in ("delete", "deleted", "remove", "removed"):
                    header = f"--- a/{norm}\n+++ /dev/null\n"
                else:
                    header = f"--- a/{norm}\n+++ b/{norm}\n"
                diffs.append(header + body)
            else:
                diffs.append(body)
    return paths, "\n\n".join(diffs)


def _codex_command_meta(item: dict) -> tuple[str, str, str]:
    actions = item.get("commandActions") or []
    if actions and isinstance(actions[0], dict):
        act = actions[0]
        atype = act.get("type")
        if atype == "read":
            return "read", "读取文件", str(act.get("path") or "")
        if atype == "listFiles":
            return "search", "浏览目录", str(act.get("path") or "")
        if atype == "search":
            return "search", "搜索内容", str(act.get("query") or act.get("path") or "")
    return "command", "执行命令", str(item.get("command") or "")


def _codex_reasoning_summary(item):
    for parts in (item.get("summary"), item.get("content")):
        if not isinstance(parts, list):
            continue
        texts = [part.get("text") if isinstance(part, dict) else part for part in parts]
        if summary := "\n".join(text for text in texts if isinstance(text, str) and text.strip()):
            return summary
    return ""


def codex_event(job, method, params):
    item = params.get("item", {})
    kind = item.get("type")
    if method == "item/agentMessage/delta":
        job.delta(params.get("delta"), params.get("itemId"))
    elif method in ("item/reasoning/summaryTextDelta", "item/reasoning/textDelta"):
        job.codex_thought_delta(params.get("delta"), params.get("itemId"))
    elif method == "item/reasoning/summaryPartAdded":
        job.split_codex_thought(params.get("itemId"))
    elif method == "thread/tokenUsage/updated":
        usage = params.get("tokenUsage") or {}
        last = usage.get("last") or {}
        total = usage.get("total") or {}
        job.usage(
            last.get("inputTokens"),
            last.get("outputTokens"),
            usage.get("modelContextWindow"),
            cached_input=last.get("cachedInputTokens"),
            reasoning_output=last.get("reasoningOutputTokens"),
            total_input=total.get("inputTokens"),
            total_output=total.get("outputTokens"),
            total_cached_input=total.get("cachedInputTokens"),
        )
    elif method == "thread/compacted":
        job.mark_compacted()
    elif method == "turn/plan/updated":
        job.set_plan(params.get("plan"))
    elif method == "turn/diff/updated":
        diff = str(params.get("diff") or "")
        paths = re.findall(r"^\+\+\+ b/(.+)$", diff, flags=re.M)
        paths += re.findall(r"^--- a/(.+)\n\+\+\+ /dev/null\r?$", diff, flags=re.M)
        if paths:
            job.add_files(paths)
    elif method in ("item/started", "item/completed"):
        done = method == "item/completed"
        if kind == "agentMessage" and done:
            job.message(item.get("text"), item["id"])
        elif kind == "reasoning":
            key = item.get("id")
            if not done:
                if str(key) not in job.closed_codex_thoughts:
                    job.timeline.reserve("thinking", key)
                    if not job.timeline.is_historical("thinking", key):
                        job.stage("思考中")
            else:
                job.finish_codex_thought(_codex_reasoning_summary(item), key)
        elif kind in (
            "commandExecution",
            "fileChange",
            "mcpToolCall",
            "webSearch",
            "dynamicToolCall",
            "collabAgentToolCall",
            "imageView",
            "contextCompaction",
        ):
            names = {
                "commandExecution": "执行命令",
                "fileChange": "编辑文件",
                "webSearch": "搜索网页",
                "imageView": "查看图片",
                "contextCompaction": "压缩上下文",
                "collabAgentToolCall": "子代理",
                "mcpToolCall": "MCP 工具",
                "dynamicToolCall": "工具调用",
            }
            tool_kind = None
            tool_name = item.get("tool") or names.get(kind, kind)
            tool_path = ""
            tool_diff = ""
            tool_summary = ""
            if kind == "fileChange":
                tool_kind = "write"
                paths, tool_diff = _codex_file_changes(item)
                args = paths or item.get("path")
                tool_path = paths[0] if paths else str(item.get("path") or "")
                if paths:
                    tool_summary = ", ".join(paths[:3]) + (
                        f" 等 {len(paths)} 个文件" if len(paths) > 3 else ""
                    )
            elif kind == "commandExecution":
                tool_kind, inferred_name, inferred_summary = _codex_command_meta(item)
                tool_name = item.get("tool") or inferred_name
                tool_summary = inferred_summary
                args = item.get("command") or item.get("arguments")
            else:
                args = (
                    item.get("command")
                    or item.get("arguments")
                    or item.get("query")
                    or item.get("path")
                )
            if kind == "contextCompaction" and done:
                job.mark_compacted()
            job.tool(
                item["id"],
                tool_name,
                args,
                item.get("aggregatedOutput") or item.get("result") or item.get("error"),
                done,
                item.get("status") in ("failed", "declined") or bool(item.get("exitCode")),
                kind=tool_kind,
                summary=tool_summary or None,
                path=tool_path or None,
                diff=tool_diff or None,
                returncode=item.get("exitCode") if kind == "commandExecution" else None,
            )
    elif method in ("item/commandExecution/outputDelta", "item/fileChange/outputDelta"):
        job.output(params.get("itemId"), params.get("delta") or "")
    elif method == "item/mcpToolCall/progress":
        msg = params.get("message")
        if msg:
            job.output(params.get("itemId"), msg + "\n")


def codex_turn_input(job, prompt: str) -> list[dict]:
    """plan-20261213-collab-queue-attachments：为 Codex turn/start 构造原生多模态输入。

    - 光栅图片（粘贴/拖拽/项目引用）通过 `localImage` 透传，绕过沙箱目录限制并直达视觉模型；
    - 音频文件通过 `localAudio` 透传；
    - 非图片可读上传附件（文本/PDF/Word/Excel/CSV/SVG）注入正文摘录，避免沙箱拒读 uploads 目录。
    """
    text = resources.with_extracted_uploads(job, prompt)
    items: list[dict] = [{"type": "text", "text": text}]
    for path, _ in resources.raster_image_paths(job):
        items.append({"type": "localImage", "path": str(path)})
    for path, _ in resources.audio_paths(job):
        items.append({"type": "localAudio", "path": str(path)})
    return items


async def run_codex(job, cwd, prompt):
    # 进程级配置只在本次 app-server 中有效，不修改用户的 config.toml。
    args = ["app-server"]
    for item in getattr(job, "external_mcp", []):
        key = f"mcp_servers.{item['name']}"
        args.extend(["-c", f"{key}.url={json.dumps(item['url'])}", "-c", f"{key}.required=true"])
    async with process("codex", args, cwd) as proc:
        rpc = Codex(proc)
        await rpc.init()
        sandbox = getattr(settings, "collab_codex_sandbox", "workspace-write") or "workspace-write"
        approval = getattr(settings, "collab_codex_approval", "on-request") or "on-request"
        options = dict(
            cwd=cwd,
            model=job.member["model"],
            approvalPolicy=approval,
            sandbox=sandbox,
        )
        if job.context:
            # plan-20261213-collab-context：本地已有历史，只取恢复结果，避免大对话回放整条线程。
            start = await rpc.request(
                "thread/resume", threadId=job.context, excludeTurns=True, **options
            )
        else:
            start = await rpc.request("thread/start", **options)
        if job.context and start["thread"]["id"] != job.context:
            raise AgentError("Codex 未恢复原会话，已停止以避免重复消耗")
        job.context = start["thread"]["id"]
        job.stage("处理中")
        # plan-20261213-collab-overhaul：续聊时同步成员新选择的模型与思考深度。
        # plan-20261213-collab-queue-attachments：构造含 localImage/localAudio/摘录的多模态输入。
        # 思考增量或审批请求可能早于 turn/start 的响应，不能在等待响应时丢掉。
        turn_input = await asyncio.to_thread(codex_turn_input, job, prompt)
        await rpc.send(
            "turn/start",
            threadId=job.context,
            input=turn_input,
            model=job.member["model"],
            effort=job.member["effort"] or None,
            approvalPolicy=approval,
        )
        while True:
            event = await read(proc)
            method, params = event.get("method"), event.get("params") or {}
            if not method and event.get("id") == rpc.seq:
                if event.get("error"):
                    raise AgentError(event["error"].get("message") or "Codex 请求失败")
                continue
            if params.get("threadId") and params["threadId"] != job.context and "id" not in event:
                continue
            if method and "id" in event:
                reply = {"id": event["id"]}
                if method in (
                    "item/commandExecution/requestApproval",
                    "item/fileChange/requestApproval",
                ):
                    detail = {
                        k: params[k]
                        for k in ("command", "cwd", "reason", "grantRoot")
                        if params.get(k)
                    }
                    accepted = await job.approve(
                        "执行命令" if "command" in detail else "编辑文件", detail
                    )
                    reply["result"] = {"decision": "accept" if accepted else "decline"}
                else:
                    reply["error"] = {"code": -32601, "message": "暂不支持此交互"}
                await write(proc, reply)
            elif method == "turn/completed":
                turn = params["turn"]
                if turn["status"] != "completed":
                    raise AgentError((turn.get("error") or {}).get("message") or "Codex 已中断")
                return
            elif method:
                codex_event(job, method, params)


def _apply_agy_usage(job, usage: dict | None, *, aggregate=False):
    if not isinstance(usage, dict):
        return

    def count(*keys):
        for key in keys:
            value = usage.get(key)
            if type(value) is int and value >= 0:
                return value
        return None

    prompt = count("input_tokens", "prompt_tokens", "inputTokens", "promptTokenCount")
    output = count("output_tokens", "completion_tokens", "outputTokens", "candidatesTokenCount")
    cached = count(
        "cached_input_tokens",
        "cache_read_tokens",
        "cache_read_input_tokens",
        "cachedInputTokens",
        "cacheReadTokens",
        "cachedReadTokens",
        "cachedContentTokenCount",
    )
    reasoning = count(
        "reasoning_tokens",
        "thinking_tokens",
        "thoughtTokens",
        "thinkingTokens",
        "reasoningTokens",
        "thoughtsTokenCount",
    )
    window = count("context_window", "model_context_window", "contextWindow")
    if aggregate:
        # plan-20261213-collab-context：result 是进程累计值，不能覆盖最后一次模型调用的窗口。
        job.usage(
            None,
            output if job.data.get("output") is None else None,
            window,
            total_input=prompt,
            total_output=output,
            total_cached_input=cached,
            reasoning_output=reasoning,
        )
    else:
        if prompt is not None and cached is None:
            job.data.pop("cached_input", None)
        job.usage(prompt, output, window, cached_input=cached, reasoning_output=reasoning)


def _agy_context(job, source):
    sid = source.get("conversation_id") or source.get("session_id")
    if sid and job.context and job.context != sid:
        raise AgentError("Antigravity 返回了其他会话，未覆盖原上下文，请核对账号或重置该成员")
    if sid and not job.context:
        job.context = sid


def agy_event(job, event):
    kind = event.get("event") or event.get("type")
    if kind == "init":
        _agy_context(job, event)
        _agy_context(job, event.get("init") or {})
        job.stage("处理中")
    if kind == "step_update":
        step = event.get("step_update") or event
        _agy_context(job, step)
        info = step.get("tool_info") or step.get("tool_call") or {}
        key = str(step["step_index"]) if step.get("step_index") is not None else None
        stype = str(step.get("step_type") or "").lower()
        thought = stype in ("thinking", "thought", "reasoning")
        delta = step.get("thinking_delta") or step.get("thought_delta")
        full = step.get("thinking") or step.get("thought")
        if thought:
            delta = delta or step.get("text_delta")
            full = full or step.get("text")
        if isinstance(full, str) and full:
            job.think(full, replace=True, key=key)
        elif isinstance(delta, str):
            job.think(delta, key=key)

        has_children = record_headless_children(job, step)
        if stype == "plan":
            job.set_plan(step.get("entries", step.get("steps")))
        elif stype in ("tool", "tool_execution", "tool_use") or info or has_children:
            raw_state = str(step.get("state") or info.get("state") or "").upper()
            done = raw_state in ("DONE", "ERROR", "FAILED", "SUCCESS", "COMPLETED")
            failed = bool(info.get("error")) or raw_state in ("ERROR", "FAILED")
            args = info.get("parameters")
            if args is None:
                args = info.get("arguments")
            out = info.get("output")
            if out is None:
                out = info.get("result")
            if out is None:
                out = info.get("error")
            job.tool(
                key or str(info.get("id") or len(job.data["tools"])),
                step.get("tool_name")
                or info.get("name")
                or ("invoke_subagent" if has_children else "工具"),
                args,
                out,
                done,
                failed,
                kind="agent" if has_children else None,
                diff=info.get("diff"),
                paths=extract_tool_paths(info.get("changes") or info.get("files")),
            )
        elif stype in ("agent_response", "assistant", "message"):
            if isinstance(step.get("text"), str) and step["text"]:
                job.message(step["text"], key)
            elif step.get("text_delta"):
                job.delta(step["text_delta"], key)
        # checkpoint 通常是短小的会话摘要等辅助请求，不是主模型的最新输入。
        if stype != "checkpoint" and step.get("usage"):
            _apply_agy_usage(job, step["usage"])
    if kind == "result":
        result = event.get("result") or event
        _agy_context(job, result)
        status = str(result.get("status") or "").upper()
        if status and status != "SUCCESS":
            raise AgentError(str(result.get("error") or "Antigravity 执行失败"))
        _apply_agy_usage(job, result.get("usage") or result.get("total_usage"), aggregate=True)
        resp = result.get("response") or result.get("output")
        if resp:
            job.timeline.final_answer(str(resp).strip())
            job._emit(True)
        return True
    return False


async def run_antigravity(job, cwd, prompt):
    from . import agy_acp

    if await agy_acp.run(job, cwd, prompt):
        return
    if getattr(job, "external_mcp", None):
        raise AgentError("当前 Antigravity 不支持通过 ACP 转交 MCP，请取消该成员的 MCP 引用后重试")
    job.data["transport"] = "stream-json"
    variant = job.member.get("variant") or job.member["model"]
    effort = job.member.get("effort") or ""
    args = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        variant,
        "--disable-slash-commands",
    ]
    if effort and variant == job.member["model"]:
        args.extend(["--effort", effort])
    agy_mode = getattr(settings, "collab_agy_mode", "auto") or "auto"
    if agy_mode in ("auto", "accept-edits", "plan"):
        args.extend(["--mode", agy_mode])
    if getattr(settings, "collab_agy_skip_permissions", False):
        args.append("--dangerously-skip-permissions")
    if getattr(settings, "collab_agy_sandbox", False):
        args.append("--sandbox")
    for extra_dir in resources.upload_dirs(job):
        args.extend(["--add-dir", extra_dir])
    if job.context:
        args.extend(["--conversation", job.context])
    enriched = await asyncio.to_thread(resources.with_extracted_uploads, job, prompt)
    async with process("antigravity", args, cwd) as proc:
        await write(proc, {"event": "user", "message": {"content": enriched}})
        proc.stdin.close()
        while not agy_event(job, await read(proc)):
            pass
