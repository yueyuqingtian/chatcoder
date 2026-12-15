"""plan-20261213-collab-context：以 agy 的 ACP v1 订阅可见思考、工具与原生会话。"""

from __future__ import annotations

import asyncio
import base64
import difflib
import re
from contextlib import suppress

from app.core.config import settings

from . import cli, resources
from .agy_progress import session_message, update_child, valid_id
from .job import extract_tool_paths
from .tool_arguments import field_name


class UnsupportedACP(Exception):
    """仅在提交任务前发现当前 CLI 不支持所需的协议或配置。"""


def _option_value(option, targets):
    choices = []
    for entry in option.get("options") or []:
        if isinstance(entry, dict):
            choices.extend(entry.get("options") or [entry])
    for target in targets:
        if not target:
            continue
        for field in ("value", "name"):
            for entry in choices:
                if str(entry.get(field, "")).casefold() == target.casefold():
                    return entry["value"]
    raise UnsupportedACP


async def _configure(rpc, session, member):
    options = {o["id"]: o for o in session.get("configOptions") or []}

    async def select(key, *targets):
        option = options.get(key)
        if not option:
            raise UnsupportedACP
        value = _option_value(option, targets)
        if option.get("currentValue") != value:
            result = await rpc.request("session/set_config_option", configId=key, value=value)
            # plan-20261213-collab-context：换模型后可选思考档也会改变，不能沿用原模型的列表。
            if "configOptions" in result:
                options.clear()
                options.update((o["id"], o) for o in result["configOptions"])
            if key in options and options[key].get("currentValue", value) != value:
                raise UnsupportedACP
        return value

    model, variant = member["model"], member.get("variant")
    chosen = await select("model", model, variant, member.get("name"))
    effort = member.get("effort")
    if effort and ("thought_level" in options or chosen != variant or variant == model):
        await select("thought_level", effort, "extra" if effort == "xhigh" else "", variant)
    mode = getattr(settings, "collab_agy_mode", "auto") or "auto"
    if "mode" in options:
        await select("mode", mode)
    else:
        modes = session.get("modes") or {}
        if mode not in {m["id"] for m in modes.get("availableModes", [])}:
            raise UnsupportedACP
        if modes.get("currentModeId") != mode:
            await rpc.request("session/set_mode", modeId=mode)


def _tool(job, update):
    key = update.get("toolCallId")
    if not key:
        return
    status = update.get("status")
    kinds = {
        "read": "read",
        "edit": "write",
        "delete": "write",
        "move": "write",
        "search": "search",
        "execute": "command",
        "fetch": "web",
    }
    kind = kinds.get(update.get("kind"))
    diffs, outputs = [], []
    paths = extract_tool_paths(update.get("locations") or [])
    for item in update.get("content") or []:
        if item.get("type") == "diff" and item.get("path"):
            path = item["path"]
            paths.append(path)
            kind = "write"
            before, after = item.get("oldText") or "", item.get("newText") or ""
            # plan-20261213-collab-context：仅为预览做有限比较，不阻塞消息循环或下载大文件。
            if len(before) + len(after) <= 100000 and len(diffs) < 10:
                lines = difflib.unified_diff(
                    before.splitlines(), after.splitlines(), "a/" + path, "b/" + path, lineterm=""
                )
                diffs.append("\n".join(lines)[:8000])
        elif item.get("type") == "content":
            content = item.get("content") or {}
            if content.get("type") == "text" and content.get("text"):
                outputs.append(content["text"])
    title = update.get("title") or update.get("name") or ""
    if field_name(update.get("name") or title) == "invokesubagent" or any(
        item.get("type") == "session" for item in update.get("content") or []
    ):
        kind = "agent"
    job.tool(
        str(key),
        title,
        update.get("rawInput"),
        "\n".join(outputs) or update.get("rawOutput"),
        done=status in ("completed", "failed", "cancelled"),
        failed=status in ("failed", "cancelled"),
        kind=kind,
        path=next(iter(paths), None),
        diff="\n\n".join(diffs),
        paths=paths,
    )


def update_job(job, update):
    kind = update.get("sessionUpdate")
    if kind in ("agent_thought_chunk", "agent_message_chunk"):
        content = update.get("content") or {}
        if content.get("type") != "text" or not content.get("text"):
            return
        key = update.get("messageId")
        if kind == "agent_thought_chunk":
            job.think(content["text"], key=key)
        else:
            job.delta(content["text"], key)
    elif kind in ("tool_call", "tool_call_update"):
        _tool(job, update)
    elif kind == "plan":
        job.set_plan(update.get("entries", update.get("steps")))
    elif kind == "usage_update":
        job.usage(update.get("used"), None, update.get("size"))
    _turn_usage(job, update)


def _turn_usage(job, payload):
    # plan-20261213-collab-context：ACP used/size 才是上下文占用。轮消耗另存，不按窗口计。
    meta = (payload.get("_meta") or {}).get("antigravity") or {}
    usage = meta.get("turnUsage") or meta.get("usage") or payload.get("usage")
    if isinstance(usage, dict):
        cli._apply_agy_usage(job, usage, aggregate=True)


def acp_prompt_blocks(job, prompt: str, prompt_caps: dict | None = None) -> list[dict]:
    """plan-20261213-collab-queue-attachments：按 ACP initialize 协商能力构造多模态 prompt 块。"""
    caps = prompt_caps or {}
    use_embedded = bool(caps.get("embeddedContext"))
    docs = resources.readable_upload_texts(job) if use_embedded else []
    text = prompt if use_embedded else resources.with_extracted_uploads(job, prompt)
    blocks: list[dict] = [{"type": "text", "text": text}]
    if caps.get("image"):
        for path, mime in resources.raster_image_paths(job):
            try:
                b64 = base64.b64encode(path.read_bytes()).decode("ascii")
            except OSError:
                continue
            blocks.append({"type": "image", "data": b64, "mimeType": mime})
    if caps.get("audio"):
        for path, mime in resources.audio_paths(job):
            try:
                b64 = base64.b64encode(path.read_bytes()).decode("ascii")
            except OSError:
                continue
            blocks.append({"type": "audio", "data": b64, "mimeType": mime})
    if use_embedded:
        for doc in docs:
            blocks.append(
                {
                    "type": "resource",
                    "resource": {
                        "uri": doc["uri"],
                        "mimeType": doc["mime_type"],
                        "text": doc["text"],
                    },
                }
            )
    return blocks


class Client:
    def __init__(self, proc, job):
        self.proc = proc
        self.job = job
        self.session_id = None
        self.seq = 0
        self.children = {}
        self._restored = []
        self.prompt_caps: dict = {}

    def _session(self, sid):
        if not valid_id(sid):
            return None
        return self.job if sid == self.session_id else self.children.get(sid)

    def _dispatch(self, data):
        sid, update = data.get("sessionId"), data.get("update")
        target = self._session(sid)
        if target is None or not isinstance(update, dict):
            return
        kind = update.get("sessionUpdate")
        if kind == "subagent_update":
            update_child(self.job, update, sid, self.children)
        elif kind in ("session_message", "session_message_chunk"):
            session_message(target, update)
        else:
            # plan-20261213-agy-events：子会话的工具键、用量与答复都独立，绝不并入主答复。
            update_job(target, update)

    async def _notify(self, event, active):
        if "id" in event:
            await self._reply(event, active)
        elif event["method"] == "session/update":
            data = event.get("params") or {}
            if active:
                self._dispatch(data)
            elif self.session_id and self.session_id == self.job.context:
                # resume 的响应前也允许报告现存子会话。恢复成功且配置就绪后再展示，
                # 避免回退时把失败连接上的代理或主会话旧答复带到本轮。
                kind = (data.get("update") or {}).get("sessionUpdate")
                if data.get("sessionId") != self.session_id or kind in (
                    "subagent_update",
                    "session_message",
                    "session_message_chunk",
                ):
                    self._restored.append(data)

    async def _finish_children(self):
        # ACP 允许主回答先结束。确认子会话仍执行时继续等，否则只排空紧随其后的回报。
        while self.children:
            running = any(
                c.data["state"] in ("running", "requires_action") for c in self.children.values()
            )
            try:
                if running:
                    event = await cli.read(self.proc)
                else:
                    event = await asyncio.wait_for(cli.read(self.proc), 0.1)
            except (cli.AgentError, asyncio.TimeoutError):
                if not running:
                    return
                # 流已失联，不把已成功的主回答改为失败或将子任务算成完成。
                for child in self.children.values():
                    if child.data["state"] in ("running", "requires_action"):
                        child.data["state"] = "unknown"
                self.job._emit(True)
                return
            if "method" in event:
                await self._notify(event, True)

    async def _reply(self, event, active):
        response = dict(jsonrpc="2.0", id=event["id"])
        params = event.get("params") or {}
        if event["method"] == "session/request_permission":
            outcome = {"outcome": "cancelled"}
            choices = {o["kind"]: o["optionId"] for o in params.get("options", [])}
            target = self._session(params.get("sessionId"))
            if active and target is not None and "allow_once" in choices:
                # plan-20261213-collab-context：界面只问本次授权，绝不映射为永久允许。
                call = params.get("toolCall") or {}
                try:
                    label = call.get("title") or "工具操作"
                    detail = {"args": call.get("rawInput") or call}
                    if target is not self.job:
                        detail["subagent_id"] = target.data["id"]
                        who = target.data.get("title") or target.data["id"]
                        label = f"子代理 · {who} · {label}"
                    ok = await self.job.approve(label, detail)
                except asyncio.TimeoutError:
                    ok = False
                except asyncio.CancelledError:
                    response["result"] = {"outcome": outcome}
                    with suppress(BrokenPipeError, ConnectionResetError):
                        await cli.write(self.proc, response)
                    raise
                option = choices.get("allow_once" if ok else "reject_once")
                if option is not None:
                    outcome = {"outcome": "selected", "optionId": option}
            response["result"] = {"outcome": outcome}
        else:
            response["error"] = {"code": -32601, "message": "暂不支持此交互"}
        await cli.write(self.proc, response)

    async def request(self, method, **params):
        self.seq += 1
        active = method == "session/prompt"
        if self.session_id:
            params["sessionId"] = self.session_id
        await cli.write(self.proc, dict(jsonrpc="2.0", id=self.seq, method=method, params=params))
        while True:
            event = await cli.read(self.proc)
            if "method" in event:
                await self._notify(event, active)
                continue
            if event.get("id") != self.seq:
                continue
            if error := event.get("error"):
                if not active and error.get("code") in (-32601, -32602):
                    raise UnsupportedACP
                if error.get("code") == -32002:
                    raise cli.AgentError("未找到原 Antigravity 会话，请核对账号或重置该成员上下文")
                raise cli.AgentError(str(error.get("message") or "Antigravity 执行失败"))
            return event.get("result") or {}

    async def prepare(self, cwd):
        try:
            hello = await asyncio.wait_for(
                self.request(
                    "initialize",
                    protocolVersion=1,
                    clientCapabilities={"subagents": {}},
                    clientInfo={"name": "chatcoder", "version": "1.0"},
                ),
                10,
            )
        except (cli.AgentError, asyncio.TimeoutError, BrokenPipeError, ConnectionResetError) as exc:
            raise UnsupportedACP from exc
        if hello.get("protocolVersion") != 1:
            raise UnsupportedACP
        self.prompt_caps = (hello.get("agentCapabilities") or {}).get("promptCapabilities") or {}
        if self.job.context:
            caps = (hello.get("agentCapabilities") or {}).get("sessionCapabilities") or {}
            if caps.get("resume") is None:
                raise UnsupportedACP
            self.session_id = self.job.context
            method = "session/resume"
        else:
            method = "session/new"
        servers = getattr(self.job, "external_mcp", [])
        capabilities = (hello.get("agentCapabilities") or {}).get("mcpCapabilities") or {}
        for server in servers:
            if capabilities.get(server["type"]) is not True:
                raise cli.AgentError(
                    f"当前 Antigravity 未声明支持 {server['type'].upper()} MCP，请取消引用"
                )
        session = await self.request(method, cwd=str(cwd), mcpServers=servers)
        sid = session.get("sessionId") or self.session_id
        if not isinstance(sid, str) or not sid:
            raise UnsupportedACP
        if self.session_id and self.session_id != sid:
            raise cli.AgentError("Antigravity 未恢复原会话，已停止以避免重复消耗")
        self.session_id = sid
        await _configure(self, session, self.job.member)
        for data in self._restored:
            self._dispatch(data)
        self._restored.clear()

    async def prompt(self, prompt):
        self.job.context = self.session_id
        self.job.data["transport"] = "acp"
        self.job.stage("处理中")
        blocks = await asyncio.to_thread(acp_prompt_blocks, self.job, prompt, self.prompt_caps)
        try:
            result = await self.request("session/prompt", prompt=blocks)
            if result.get("stopReason") == "end_turn":
                await self._finish_children()
        except (asyncio.CancelledError, asyncio.TimeoutError):
            # plan-20261213-collab-context：停止时先通知远端中止生成，再由进程管理器回收子进程。
            cancel = dict(
                jsonrpc="2.0", method="session/cancel", params={"sessionId": self.session_id}
            )
            with suppress(BrokenPipeError, ConnectionResetError, asyncio.TimeoutError):
                await asyncio.wait_for(cli.write(self.proc, cancel), 0.5)
            raise
        _turn_usage(self.job, result)
        if result.get("stopReason") != "end_turn":
            raise cli.AgentError("Antigravity 未完成：" + str(result.get("stopReason") or "已中断"))


async def run(job, cwd, prompt) -> bool:
    # plan-20261213-collab-context：旧路径禁用了命令展开，不能因切换协议执行意外的斜杠命令。
    if re.match(r"^\s*/", prompt):
        return False
    args = ["acp"]
    for extra_dir in resources.upload_dirs(job):
        args.extend(["--add-dir", extra_dir])
    if getattr(settings, "collab_agy_skip_permissions", False):
        args.append("--dangerously-skip-permissions")
    if getattr(settings, "collab_agy_sandbox", False):
        args.append("--sandbox")
    async with cli.process("antigravity", args, cwd) as proc:
        rpc = Client(proc, job)
        try:
            await rpc.prepare(cwd)
        except UnsupportedACP:
            return False
        # 提交后任何报错均交给用户处理，不改用另一条通道重发。
        await rpc.prompt(prompt)
        return True
