"""plan-20261213-collab-overhaul：统一可见输出、思考流、分类工具调用与实时上下文用量。"""

from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from collections.abc import Callable
from contextlib import suppress

from .agy_progress import normalize_plan, plan_display_input, plan_summary, tool_plan
from .timeline import JobTimeline
from .tool_arguments import (
    INCOMPLETE,
    WRAPPERS,
    argument_fields,
    display_arguments,
    short_text,
    summarize_arguments,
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


def classify_tool(name: str, args=None) -> str:
    low = re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name or "").lower()
    if low in {
        "read",
        "read_file",
        "fs_read",
        "view_file",
        "read_file_range",
        "view_file_outline",
        "view_code_item",
        "imageview",
        "image_view",
        "查看图片",
        "读取文件",
    }:
        return "read"
    if low in {
        "fs_write",
        "fs_edit",
        "fs_patch",
        "apply_patch",
        "patch_file",
        "write",
        "edit",
        "multi_edit",
        "delete_file",
        "move_file",
        "write_to_file",
        "write_file",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
        "editor_apply_diff",
        "filechange",
        "file_change",
        "编辑文件",
        "写入文件",
    }:
        return "write"
    if low in {
        "terminal_exec",
        "run_command",
        "commandexecution",
        "command_execution",
        "shell",
        "bash",
        "执行命令",
    }:
        return "command"
    if low in {
        "fs_grep",
        "grep_search",
        "fs_list",
        "list_dir",
        "find_by_name",
        "glob",
        "git_diff",
        "git_status",
        "codegraph_explore",
        "搜索内容",
        "浏览目录",
    }:
        return "search"
    if low in {"web_search", "web_fetch", "websearch", "read_url_content", "搜索网页", "读取网页"}:
        return "web"
    if "mcp" in low or low.startswith("mcp_"):
        return "mcp"
    if low in {"collabagenttoolcall", "collab_agent_tool_call", "invoke_subagent", "子代理"}:
        return "agent"
    if {"commandline", "command", "cmd", "argv"} & argument_fields(args).keys():
        return "command"
    return "other"


def extract_tool_paths(args) -> list[str]:
    """只取已知文件字段；命令工作目录、文件内容和任意输出都不是变更路径。"""
    paths: dict[str, None] = {}

    def add(raw):
        if isinstance(raw, str) and raw.strip() and "\n" not in raw:
            paths[raw.strip()] = None

    def patch(raw):
        if isinstance(raw, str):
            for match in re.finditer(
                r"^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$", raw, re.M
            ):
                add(match.group(1))

    def visit(value, depth=0):
        if depth > 5 or len(paths) >= 200:
            return
        if isinstance(value, str):
            if value.lstrip().startswith(("{", "[")):
                with suppress(ValueError, RecursionError):
                    visit(json.loads(value), depth + 1)
            elif value.lstrip().startswith("*** Begin Patch"):
                patch(value)
            elif depth:
                add(value)
        elif isinstance(value, list):
            for item in value[:200]:
                visit(item, depth + 1)
        elif isinstance(value, dict):
            for key, raw in value.items():
                key = str(key).replace("_", "").lower()
                if key in {
                    "path",
                    "filepath",
                    "targetfile",
                    "absolutepath",
                    "filename",
                    "oldpath",
                    "newpath",
                    "destinationpath",
                    "movepath",
                    "destination",
                }:
                    add(raw)
                elif (
                    key
                    in {
                        "paths",
                        "files",
                        "changes",
                        "edits",
                        "locations",
                        "filechanges",
                        "file",
                        "writepaths",
                        "changedfiles",
                        "changestat",
                    }
                    or key in WRAPPERS
                    and (
                        isinstance(raw, (dict, list))
                        or (isinstance(raw, str) and raw.lstrip().startswith(("{", "[")))
                    )
                ):
                    visit(raw, depth + 1)
                elif key in {"patch", "patchtext", "input"}:
                    patch(raw)

    visit(args)
    return list(paths)[:200]


def extract_tool_path(args) -> str:
    return next(iter(extract_tool_paths(args)), "")


def summarize_tool(name: str, args=None, path: str = "") -> str:
    values = display_arguments(args)
    return summarize_arguments(values, path, command=classify_tool(name, values) == "command")


_ABS_RE = re.compile(r"^(?:[A-Za-z]:|/|\\\\)")
_WIN_PATH_RE = re.compile(r"^(?:[A-Za-z]:|//)")
_HUNK_RE = re.compile(r"^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@")


def _project_rel_path(raw: str | None, cwd: str = "", *, require_absolute: bool = False) -> str:
    """plan-20261213-collab-flow-overhaul：把成员报告的文件路径归一化为项目内相对路径并拒绝越界。"""
    if not raw or not isinstance(raw, str) or any(ch in raw for ch in ("\r", "\n", "\x00")):
        return ""
    trimmed = raw.strip()
    if require_absolute and not _ABS_RE.match(trimmed):
        return ""
    base = cwd.replace("\\", "/").rstrip("/")
    value = trimmed.replace("\\", "/")
    if value.startswith("//?/"):
        value = value[4:]
    if _WIN_PATH_RE.match(base) and re.match(r"^/[a-zA-Z]:/", value):
        value = value[1:]
    if _ABS_RE.match(value):
        if not base:
            return ""
        is_win = bool(_WIN_PATH_RE.match(base))
        prefix = base + "/"
        if (value.lower() if is_win else value).startswith(prefix.lower() if is_win else prefix):
            value = value[len(prefix) :]
        else:
            return ""
    parts: list[str] = []
    for seg in value.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if not parts:
                return ""
            parts.pop()
        elif re.match(r"^[A-Za-z]:", seg):
            return ""
        else:
            parts.append(seg)
    return "/".join(parts)


def _path_key(rel: str, cwd: str = "") -> str:
    return rel.lower() if _WIN_PATH_RE.match(cwd.replace("\\", "/")) else rel


def _parse_single_unified_block(block: str, cwd: str = "", fallback_path: str = "") -> dict | None:
    """校验单个 unified diff 块，提取路径、动作与增删行数。"""
    lines = block.splitlines()
    first = next((i for i, line in enumerate(lines) if line.startswith("@@ ")), -1)
    if first < 0:
        return None
    header = lines[:first]
    old_raw = next(
        (line[4:].split("\t")[0].strip() for line in header if line.startswith("--- ")), ""
    )
    new_raw = next(
        (line[4:].split("\t")[0].strip() for line in header if line.startswith("+++ ")), ""
    )

    def clean_hdr(val: str) -> str:
        if not val or val == "/dev/null":
            return ""
        if val.startswith(("a/", "b/")):
            val = val[2:]
        return _project_rel_path(val, cwd)

    old_rel = clean_hdr(old_raw)
    new_rel = clean_hdr(new_raw)
    if old_raw and old_raw != "/dev/null" and not old_rel:
        return None
    if new_raw and new_raw != "/dev/null" and not new_rel:
        return None
    rel = new_rel or old_rel or _project_rel_path(fallback_path, cwd)
    if not rel:
        return None
    if old_rel and new_rel and _path_key(old_rel, cwd) != _path_key(new_rel, cwd):
        rel = new_rel

    before = 0
    after = 0
    additions = 0
    deletions = 0
    for line in lines[first:]:
        m = _HUNK_RE.match(line)
        if m:
            if before or after:
                return None
            before = int(m.group(1) or 1)
            after = int(m.group(2) or 1)
        elif line.startswith("+"):
            additions += 1
            after -= 1
        elif line.startswith("-"):
            deletions += 1
            before -= 1
        elif line.startswith(" "):
            before -= 1
            after -= 1
        elif line and not line.startswith("\\ "):
            return None
        if before < 0 or after < 0:
            return None
    if before or after:
        return None

    action = "modified"
    if old_raw == "/dev/null":
        action = "added"
    elif new_raw == "/dev/null":
        action = "deleted"
    return {
        "path": rel,
        "action": action,
        "additions": additions,
        "deletions": deletions,
        "patch": block.strip("\r\n"),
    }


def extract_diff_file_changes(diff_text: str, cwd: str = "", fallback_path: str = "") -> list[dict]:
    """plan-20261213-collab-flow-overhaul：拆分单/多文件 unified diff，提取统计与补丁。"""
    if not diff_text or "@@ " not in diff_text:
        return []
    # plan-20261213-collab-flow-overhaul：删除行也可能以 --- 开头，末尾单空格是有效上下文。
    boundary = (
        r"(?m)(?=^diff --git )" if re.search(r"^diff --git ", diff_text, re.M)
        else r"(?m)(?=^--- [^\n]*\n\+\+\+ [^\n]*\n@@ )"
    )
    blocks = [part.strip("\r\n") for part in re.split(boundary, diff_text) if "@@ " in part]
    out: list[dict] = []
    for block in blocks:
        parsed = _parse_single_unified_block(
            block, cwd, fallback_path if len(blocks) == 1 else ""
        )
        if parsed:
            out.append(parsed)
    return out


def finalize_job_file_changes(
    data: dict, cwd: str = "", native_changes: list[dict] | None = None
) -> list[dict]:
    """plan-20261213-collab-flow-overhaul：在成员完成后按成员维度结算文件变更清单。

    优先级：
    1. ChatCoder 原生引擎通过 rollback_service 结算的净变更（精确 action / additions / deletions）；
    2. 已完成写盘工具上的 change_stat 与可验证 unified diff（支持多文件补丁与同文件多次编辑累加）；
    3. 成员报告的 files 与已完成子代理的合法绝对路径写盘。
    """
    entries: dict[str, dict] = {}

    def ensure(rel: str) -> dict:
        key = _path_key(rel, cwd)
        item = entries.get(key)
        if item is None:
            item = {"path": rel, "action": "modified", "_edits": 0, "_measured": False}
            entries[key] = item
        return item

    # 原生清单为空代表整轮没有净变更；只有读取失败时才允许按工具推断。
    for nc in native_changes or []:
        rel = _project_rel_path(nc.get("path"), cwd)
        if not rel:
            continue
        item = ensure(rel)
        action = nc.get("action")
        if action in ("added", "modified", "deleted"):
            item["action"] = action
        if isinstance(nc.get("additions"), int) and isinstance(nc.get("deletions"), int):
            item["additions"] = nc["additions"]
            item["deletions"] = nc["deletions"]
            item["_measured"] = True

    # 2. 收集主工具与已完成子代理的写盘工具
    incomplete_keys: set[str] = set()

    def is_write_tool(tool: dict) -> bool:
        return (
            tool.get("kind") == "write"
            or classify_tool(tool.get("name") or "", tool.get("args")) == "write"
        )

    def iter_write_tools():
        for t in data.get("tools") or []:
            if is_write_tool(t):
                yield t, False
        for child in data.get("subagents") or []:
            for t in child.get("tools") or []:
                if is_write_tool(t):
                    yield t, True

    for t, require_abs in iter_write_tools():
        raw_paths: list[str] = []
        if t.get("path"):
            raw_paths.append(t["path"])
        raw_paths.extend(extract_tool_paths(t.get("args")))
        diff_blocks = []
        if not require_abs and t.get("diff_stats"):
            diff_blocks = t["diff_stats"]
        elif t.get("diff") and t.get("state") == "done":
            diff_blocks = extract_diff_file_changes(t.get("diff") or "", cwd, t.get("path") or "")
            if require_abs:
                diff_blocks = [
                    b
                    for b in diff_blocks
                    if any(
                        _path_key(_project_rel_path(rp, cwd, require_absolute=True), cwd)
                        == _path_key(b["path"], cwd)
                        for rp in raw_paths
                    )
                ]
        rels = [
            rel
            for rp in raw_paths
            if (rel := _project_rel_path(rp, cwd, require_absolute=require_abs))
        ]
        if t.get("state") != "done":
            for rel in rels:
                incomplete_keys.add(_path_key(rel, cwd))
            continue

        by_diff = {_path_key(b["path"], cwd): b for b in diff_blocks}
        stat = t.get("change_stat") if isinstance(t.get("change_stat"), dict) else None
        stat_rel = (
            _project_rel_path(stat.get("path"), cwd, require_absolute=require_abs)
            if stat
            else ""
        )
        extra_stat = [stat_rel] if stat_rel else []
        all_rels = {}
        for rel in [*rels, *(b["path"] for b in diff_blocks), *extra_stat]:
            all_rels.setdefault(_path_key(rel, cwd), rel)
        for key, rel in all_rels.items():
            if native_changes is not None and key not in entries:
                continue
            item = ensure(rel)
            item["_edits"] += 1
            if native_changes is not None:
                # 原生引擎已提供整轮精确净变更，仅补充单次可验证补丁
                blk = by_diff.get(key)
                if blk and blk.get("patch") and item["_edits"] == 1:
                    item["patch"] = blk["patch"]
                elif item["_edits"] > 1:
                    item.pop("patch", None)
                continue
            blk = by_diff.get(key)
            if blk:
                if item["_edits"] == 1:
                    item["action"] = blk["action"]
                    item["additions"] = blk["additions"]
                    item["deletions"] = blk["deletions"]
                    if blk.get("patch"):
                        item["patch"] = blk["patch"]
                    item["_measured"] = True
                else:
                    # 多次编辑同一文件：累加统计，不再把最后一份补丁冒充整轮补丁
                    item.pop("patch", None)
                    if item["_measured"]:
                        item["additions"] = item.get("additions", 0) + blk["additions"]
                        item["deletions"] = item.get("deletions", 0) + blk["deletions"]
                    if blk["action"] == "deleted":
                        item["action"] = "deleted"
            elif stat and stat_rel and _path_key(stat_rel, cwd) == key:
                adds = stat.get("additions")
                dels = stat.get("deletions")
                if (
                    isinstance(adds, int)
                    and isinstance(dels, int)
                    and (item["_edits"] == 1 or item["_measured"])
                ):
                    item["additions"] = item.get("additions", 0) + adds
                    item["deletions"] = item.get("deletions", 0) + dels
                    item["_measured"] = True
                item.pop("patch", None)
            else:
                # 该次编辑未提供可靠统计：若此前已统计则保持不捏造总量，避免失真
                item.pop("patch", None)
                if item["_edits"] > 1:
                    item.pop("additions", None)
                    item.pop("deletions", None)
                    item["_measured"] = False

    # 3. 补齐 files 列表（排除未完成/失败候选）
    extra_files = []
    if native_changes is None:
        extra_files.extend(data.get("files") or [])
        for child in data.get("subagents") or []:
            for raw in child.get("files") or []:
                if isinstance(raw, str) and _ABS_RE.match(raw.strip()):
                    extra_files.append(raw)
    for raw in extra_files:
        rel = _project_rel_path(raw, cwd)
        if not rel:
            continue
        key = _path_key(rel, cwd)
        if key not in entries and key not in incomplete_keys:
            ensure(rel)

    result: list[dict] = []
    for item in entries.values():
        out = {"path": item["path"], "action": item["action"]}
        if item.get("_measured") and "additions" in item and "deletions" in item:
            out["additions"] = item["additions"]
            out["deletions"] = item["deletions"]
        if item.get("patch"):
            out["patch"] = item["patch"]
        result.append(out)
    return result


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
