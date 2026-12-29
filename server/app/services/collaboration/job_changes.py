"""成员工具分类、路径与差异归一化；仅处理事件数据。"""

from __future__ import annotations

import json
import re
from contextlib import suppress

from .tool_arguments import WRAPPERS, argument_fields, display_arguments, summarize_arguments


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
