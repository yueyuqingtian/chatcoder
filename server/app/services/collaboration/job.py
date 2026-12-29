"""plan-20261213-collab-overhaul：统一可见输出、思考流、分类工具调用与实时上下文用量。"""

from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from collections.abc import Callable
from contextlib import suppress as suppress

from .agy_progress import normalize_plan, plan_display_input, plan_summary, tool_plan
from .timeline import JobTimeline
from .tool_arguments import (
    INCOMPLETE,
    WRAPPERS as WRAPPERS,
    argument_fields as argument_fields,
    display_arguments,
    short_text,
    summarize_arguments,
)

from .job_changes import (
    _ABS_RE as _ABS_RE,
    _HUNK_RE as _HUNK_RE,
    _WIN_PATH_RE as _WIN_PATH_RE,
    _parse_single_unified_block as _parse_single_unified_block,
    _path_key as _path_key,
    _project_rel_path as _project_rel_path,
    classify_tool as classify_tool,
    extract_diff_file_changes as extract_diff_file_changes,
    extract_tool_path as extract_tool_path,
    extract_tool_paths as extract_tool_paths,
    finalize_job_file_changes as finalize_job_file_changes,
    summarize_tool as summarize_tool,
)


# Gemini 4 Neon 的 ACP 事件可能上报模型标称容量；协作使用的是 Antigravity 的 512K 可用窗口。
_AGY_NEON_WINDOW = 512_000
_AGY_NEON_ID = re.compile(r"(?<![a-z0-9])gemini[\s_-]+4[\s_-]+neon(?![a-z0-9])", re.I)


def effective_context_window(agent, window, *model_labels):
    if agent != "antigravity" or not any(_AGY_NEON_ID.search(str(label or "")) for label in model_labels):
        return window
    return min(window, _AGY_NEON_WINDOW) if type(window) is int and window > 0 else _AGY_NEON_WINDOW


def with_effective_context_window(data):
    window = effective_context_window(
        data.get("agent"), data.get("window"), data.get("model"), data.get("model_name"), data.get("name")
    )
    return {**data, "window": window} if window != data.get("window") else data


def now():
    return int(time.time() * 1000)


def preview(value, limit=3000):
    if value is None:
        return ""
    text = (
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, default=str, indent=2)
    )
    return text if len(text) <= limit else text[:limit] + "\n…（已截断）"


def close_job(data, state, cwd: str = "", *, native_changes: list[dict] | None = None):
    data.update(state=state, ended=now(), stage="")
    # 会话连接关闭不等于所有子代理已执行成功。
    for child in data.get("subagents", []):
        if child["state"] in ("running", "requires_action"):
            child["state"] = "unknown"
    for tool in data["tools"]:
        if tool["state"] == "running":
            tool.update(state="stopped", ended=now())
    # plan-20261213-collab-flow-overhaul：仅在成员完成态固化文件变更，未完成成员不展示变更卡。
    if state == "done":
        data["file_changes"] = finalize_job_file_changes(data, cwd, native_changes)
        data["files"] = [item["path"] for item in data["file_changes"]]
    else:
        data.pop("file_changes", None)


class Job:
    def __init__(
        self, member, contexts, on_change: Callable[[bool], None] | None = None, *, cwd: str = ""
    ):
        self.member = member
        self.cwd = cwd
        self.agent = member["agent"]
        self.contexts = contexts
        self._on_change = on_change
        self.native_changes: list[dict] | None = None
        self.native_stop_event: asyncio.Event | None = None
        self.native_setup_task: asyncio.Task | None = None
        ctx = self.context
        self.data = dict(
            agent=self.agent,
            model=member.get("model", ""),
            model_name=member.get("name", ""),
            effort=member.get("effort", ""),
            state="queued",
            stage="",
            text="",
            thinking="",
            tools=[],
            plan=[],
            files=[],
            continued=bool(ctx),
            context_id=str(ctx) if ctx is not None else "",
            compacted=False,
            window=effective_context_window(
                self.agent, member.get("window"), member.get("model"), member.get("name")
            ),
        )
        if self.agent == "antigravity":
            self.data["progress_version"] = 1
        self._plan_events: dict[int, list[dict]] = {}
        self._pending_paths: dict[str, list[str]] = {}
        self._pending_previews: set[tuple[int, str]] = set()
        self.timeline = JobTimeline(self.data)
        self.closed_codex_thoughts: set[str] = set()
        self.pending = None
        self.decision = None

    def _emit(self, urgent: bool = False):
        if self._on_change:
            self._on_change(urgent)

    @property
    def context(self):
        return self.contexts.get(self.agent)

    @context.setter
    def context(self, value):
        if value:
            self.contexts[self.agent] = value
            self.data["context_id"] = str(value)
            self._emit(True)

    def stage(self, label):
        if self.data.get("stage") != label:
            self.data["stage"] = label
            self._emit(True)

    def think(self, text: str | None, replace: bool = False, *, key=None):
        if not isinstance(text, str) or not text:
            return
        self.timeline.write("thinking", text, key, replace=replace)
        self.data["stage"] = "思考中"
        self._emit(False)

    def codex_thought_delta(self, text, key):
        if (key is not None and str(key) in self.closed_codex_thoughts) or self.timeline.is_historical("thinking", key):
            return
        self.think(text, key=key)

    def split_codex_thought(self, key):
        if str(key) not in self.closed_codex_thoughts and self.timeline.append_separator("thinking", key):
            self._emit(False)

    def finish_codex_thought(self, text, key):
        if key is not None:
            key = str(key)
            self.closed_codex_thoughts.add(key)
        historical = self.timeline.is_historical("thinking", key)
        # 结算只补齐原步骤，不把旧思考重新标成当前阶段。
        self.timeline.write("thinking", text, key, replace=True)
        self.timeline.discard_empty("thinking", key)
        if not historical and self.data["stage"] == "思考中":
            self.data["stage"] = "整理结果"
        self._emit(False)

    def delta(self, text, key=None):
        self.timeline.write("text", text, key)
        self.data["stage"] = "回复中"
        self._emit(False)

    def message(self, text, key):
        if text:
            self.timeline.write("text", text, key, replace=True)
            self.data["stage"] = "回复中"
            self._emit(False)

    def usage(
        self,
        prompt,
        output,
        window=None,
        *,
        cached_input=None,
        reasoning_output=None,
        total_input=None,
        total_output=None,
        total_cached_input=None,
    ):
        if window is not None:
            window = effective_context_window(
                self.agent, window, self.data.get("model"), self.data.get("model_name")
            )
        changed = False
        for key, value in (
            ("input", prompt),
            ("output", output),
            ("window", window),
            ("cached_input", cached_input),
            ("reasoning_output", reasoning_output),
            ("total_input", total_input),
            ("total_output", total_output),
            ("total_cached_input", total_cached_input),
        ):
            if value is not None and self.data.get(key) != value:
                self.data[key] = value
                changed = True
        if changed:
            self._emit(True)

    def mark_compacted(self):
        self.data["compacted"] = True
        self.data["stage"] = "压缩上下文"
        self._emit(True)

    def add_files(self, paths: list[str]):
        files = self.data.setdefault("files", [])
        added = False
        for p in paths:
            clean = str(p or "").strip()
            if clean and clean not in files:
                files.append(clean)
                added = True
        if added:
            self._emit(True)

    def set_plan(self, steps: list[dict] | None):
        if (normalized := normalize_plan(steps)) is None:
            return
        # 计划快照位于已收到的工具之后。旧工具的延迟结束帧不能回滚新计划。
        if self.agent == "antigravity":
            self._plan_events = {len(self.data["tools"]) * 2: normalized}
        if self.data.get("plan") != normalized:
            self.data["plan"] = normalized
            self._emit(True)

    def tool(
        self,
        key,
        name,
        args=None,
        output=None,
        done=False,
        failed=False,
        *,
        kind: str | None = None,
        summary: str | None = None,
        path: str | None = None,
        paths: list[str] | None = None,
        diff: str | None = None,
        change_stat: dict | None = None,
        returncode: int | None = None,
        exit_note: str | None = None,
        enrich_only: bool = False,
    ):
        tools = self.data["tools"]
        existing = next((tool for tool in reversed(tools) if tool["key"] == key), None)
        name = name or (existing or {}).get("name") or "工具"
        # plan-20261213-tool-arguments：外部软件可用参数对象或多层 JSON 文本，先提取语义再截断。
        if self.agent == "antigravity":
            args = plan_display_input(args)
        args = display_arguments(args)
        resolved_kind = kind or classify_tool(name, args)
        if resolved_kind == "other" and existing:
            resolved_kind = existing["kind"]
        paths = list(paths or [])
        if resolved_kind != "command":
            paths.extend(extract_tool_paths(args))
        if path and path not in paths:
            paths.insert(0, path)
        resolved_path = paths[0] if paths else ""
        resolved_summary = short_text(summary) or summarize_arguments(
            args, resolved_path, command=resolved_kind == "command"
        )
        if not existing:
            existing = dict(
                key=key,
                name=name,
                kind=resolved_kind,
                summary=resolved_summary,
                path=resolved_path,
                args="",
                output="",
                diff="",
                started=now(),
                state="running",
            )
            self.timeline.tool(len(tools), key)
            tools.append(existing)
        else:
            if name and existing.get("name") in ("", "工具"):
                existing["name"] = name
            if resolved_kind != "other" and existing.get("kind", "other") == "other":
                existing["kind"] = resolved_kind
            if resolved_path and not existing.get("path"):
                existing["path"] = resolved_path
            if resolved_summary and (not existing.get("summary") or args or summary):
                existing["summary"] = resolved_summary
        if self.agent == "antigravity" and (args or failed):
            plan = tool_plan(args)
            if plan or failed:
                position = tools.index(existing) * 2 + 1
                if plan:
                    existing["summary"] = plan_summary(plan)
                if existing["state"] == "failed" or (failed and existing["state"] == "running"):
                    self._plan_events.pop(position, None)
                elif plan:
                    self._plan_events[position] = plan
                self.data["plan"] = self._plan_events.get(max(self._plan_events, default=-1), [])
        if args and (not existing.get("args") or args != INCOMPLETE):
            existing["args"] = preview(args)
        if output:
            existing["output"] = preview(output, 6000)
        if diff:
            existing["diff"] = preview(diff, 8000)
            # plan-20261213-collab-flow-overhaul：长补丁截断前按文件统计，快照只传数字和有限预览。
            existing.pop("diff_stats", None)
            if resolved_kind == "write" and isinstance(diff, str) and len(diff) > 8000:
                stats = extract_diff_file_changes(diff, self.cwd, existing.get("path") or "")
                for stat in stats:
                    stat.pop("patch", None)
                if stats:
                    existing["diff_stats"] = stats
        if isinstance(change_stat, dict) and change_stat.get("path"):
            existing["change_stat"] = {
                "path": str(change_stat["path"]),
                "additions": int(change_stat.get("additions") or 0),
                "deletions": int(change_stat.get("deletions") or 0),
            }
        if returncode is not None:
            existing["returncode"] = returncode
        if exit_note:
            existing["exit_note"] = str(exit_note)
        # plan-20261213-tool-arguments：延迟的开始帧可补参数，但不能复活已完成的调用。
        if existing["state"] != "running":
            self._emit(False)
            return
        # plan-20261213-collab-context：开工只是候选路径，尤其审批拒绝或工具失败时不能算已写入。
        if resolved_kind == "write" and paths:
            self._pending_paths[key] = list(
                dict.fromkeys([*self._pending_paths.get(key, []), *paths])
            )
        if done:
            written = self._pending_paths.pop(key, [])
            if written and not failed:
                self.add_files(written)
            existing.update(state="failed" if failed else "done", ended=now())
            # plan-20261213-collab-flow-overhaul：并发工具中先完成一项时，保留仍在运行工具的阶段名。
            still_running = next((t for t in reversed(tools) if t["state"] == "running"), None)
            self.data["stage"] = still_running["name"] if still_running else "整理结果"
        elif not enrich_only:
            self.data["stage"] = name
        self._emit(True)

    def output(self, key, chunk):
        if not chunk:
            return
        for tool in reversed(self.data["tools"]):
            if tool["key"] == key:
                tool["output"] = (tool["output"] + chunk)[-6000:]
                self._emit(False)
                break

    async def approve(self, label, detail):
        self.pending = dict(id=uuid.uuid4().hex, agent=self.agent, label=label, detail=detail)
        self.decision = asyncio.get_running_loop().create_future()
        self._emit(True)
        try:
            return await asyncio.wait_for(self.decision, 600)
        finally:
            self.pending = None
            self.decision = None
            self._emit(True)

    def native_event(self, event):
        kind, p = event.get("event"), event.get("payload") or {}
        if kind == "token.delta" and not p.get("thread_id"):
            self.delta(p.get("delta"))
        elif kind == "thinking.delta" and not p.get("thread_id"):
            delta = p.get("delta")
            if delta:
                self.think(delta)
            else:
                self.stage("思考中")
        elif kind == "message.created" and self._pending_previews:
            # 原生 tool.call 只带 200 字预览；同轮落库通知补齐参数，不新增或移动工具条目。
            msg = p.get("msg") or {}
            if (
                msg.get("thread_id") is not None
                or msg.get("sender_type") != "agent"
                or msg.get("msg_type") != "tool_call"
            ):
                return
            content = msg.get("content") or {}
            key = content.get("call_key")
            marker = (msg.get("turn_id"), key)
            if marker in self._pending_previews and content.get("args"):
                self._pending_previews.discard(marker)
                self.tool(key, content.get("tool"), content["args"], enrich_only=True)
        elif kind == "turn.failed":
            self.data["error"] = p.get("error") or "执行失败"
            self._emit(True)
        elif kind == "context.compacted":
            self.mark_compacted()
        elif kind == "todo.updated":
            self.set_plan(p.get("todos"))
        elif kind == "file.change":
            self.add_files(extract_tool_paths(p))
        elif kind == "usage.update" and p.get("agent_kind") != "sub":
            # plan-20261213-collab-context：原生引擎发的是 cached_input_tokens；缺报并不等于零命中。
            cached = p.get(
                "cached_input_tokens", p.get("cached_tokens", p.get("cache_read_tokens"))
            )
            self.data["estimated"] = str(p.get("usage_source", "")).startswith("est")
            if cached is None or (not cached and p.get("cache_read_reported") is False):
                cached = None
                self.data.pop("cached_input", None)
            self.usage(
                p.get("prompt_tokens"),
                p.get("completion_tokens"),
                p.get("context_window"),
                cached_input=cached,
                reasoning_output=p.get("reasoning_tokens"),
            )
        elif kind == "approval.request":
            self._emit(True)
        elif kind in {"tool.call", "tool.output", "tool.result"}:
            name, key = p.get("tool"), p.get("call_key")
            tools = self.data["tools"]
            if kind == "tool.call":
                raw_args = p.get("args") or p.get("args_preview")
                self.tool(
                    key or f"pending-{len(tools)}",
                    name,
                    raw_args,
                    path=p.get("path"),
                )
                if (
                    key
                    and p.get("turn_id") is not None
                    and isinstance(raw_args, str)
                    and raw_args.endswith("...(已截断)")
                ):
                    self._pending_previews.add((p["turn_id"], key))
                return
            current = next((t for t in tools if t["key"] == key), None)
            if not current:
                current = next(
                    (
                        t
                        for t in tools
                        if t["name"] == name
                        and t["state"] == "running"
                        and t["key"].startswith("pending-")
                    ),
                    None,
                )
                if current and key:
                    if current["key"] in self._pending_paths:
                        self._pending_paths[key] = self._pending_paths.pop(current["key"])
                    self.timeline.rekey(current["key"], key)
                    current["key"] = key
            key = key or (current or {}).get("key") or f"result-{len(tools)}"
            if kind == "tool.output":
                self.output(key, p.get("chunk") or "")
            else:
                change = p.get("change_stat") or {}
                diff_text = p.get("diff") or ""
                paths = extract_tool_paths(change)
                if paths and p.get("ok"):
                    self.add_files(paths)
                path_val = paths[0] if paths else ""
                self.tool(
                    key,
                    name,
                    output=p.get("output_preview"),
                    done=True,
                    failed=not p.get("ok"),
                    path=path_val or None,
                    diff=diff_text or None,
                    change_stat=change if change and p.get("ok") else None,
                    returncode=p.get("returncode"),
                    exit_note=p.get("exit_note"),
                )
