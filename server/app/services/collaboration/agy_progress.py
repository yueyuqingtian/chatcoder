"""plan-20261213-agy-events：只展示协议明确返回的步骤与子代理，不读取日志或推测执行结果。"""

from __future__ import annotations

import json
import re

from .tool_arguments import argument_fields, display_arguments, field_name, masked_text


def _label(raw, limit=240):
    return masked_text(raw.strip())[:limit] if isinstance(raw, str) else ""


def normalize_plan(steps):
    if not isinstance(steps, list):
        return None
    statuses = {
        "inprogress": "in_progress",
        "active": "in_progress",
        "running": "in_progress",
        "completed": "completed",
        "done": "completed",
        "pending": "pending",
    }
    result = []
    for raw in steps[:200]:
        if not isinstance(raw, dict):
            continue
        item = {field_name(k): v for k, v in raw.items()}
        title = _label(item.get("step") or item.get("content") or item.get("title"))
        if title:
            status = statuses.get(field_name(item.get("status")), "pending")
            result.append({"step": title, "status": status})
    # 半包或无关字段不应擦除已有计划；协议明确给出的空列表表示清除。
    return result if result or not steps else None


def plan_display_input(raw):
    """旧记录复制时的整段 Markdown 转义。绝不对正文、命令或任意对象做通用解码。"""
    if (
        not isinstance(raw, str)
        or len(raw) > 64000
        or not raw.lstrip().startswith("{\\")
        or "&#x20;" not in raw
    ):
        return raw
    cleaned = re.sub(r"\\(\r?\n)", r"\1", raw)
    cleaned = re.sub(r"^(?:&#x20;)+", "", cleaned, flags=re.M)
    try:
        obj = json.loads(cleaned)
    except (ValueError, RecursionError):
        return raw
    if not isinstance(obj, dict) or list(obj) != ["steps"]:
        return raw
    rows = obj["steps"]
    if not isinstance(rows, list) or not 0 < len(rows) <= 200:
        return raw
    if not all(
        isinstance(row, dict)
        and row.keys() == {"title", "status"}
        and all(isinstance(v, str) and v.strip() for v in row.values())
        for row in rows
    ):
        return raw
    return obj


def tool_plan(args):
    fields = argument_fields(args)
    raw = fields.get("steps")
    if not isinstance(raw, list) or not raw:
        return None
    # 仅匹配上游结构化参数，答复正文、代码、文件内容、嵌套 JSON 示例都不是计划事件。
    if not all(
        isinstance(item, dict) and any(field_name(k) == "status" for k in item)
        for item in raw[:200]
    ):
        return None
    return normalize_plan(raw)


def plan_summary(steps):
    completed = sum(s["status"] == "completed" for s in steps)
    return f"执行计划 · {completed} / {len(steps)}"


def past_progress(rounds):
    """仅在旧版未存储进度时投影可核验参数。不要改变 ORM 返回的 dict 或写回历史。"""
    for row in rounds:
        if row.get("running"):
            continue
        for index, job in enumerate(row["jobs"]):
            if job.get("agent") != "antigravity" or "progress_version" in job:
                continue
            tools = list(job.get("tools") or [])
            plan = None
            for i, tool in enumerate(tools):
                raw = tool.get("args") or tool.get("summary")
                source = plan_display_input(raw)
                arguments = display_arguments(source)
                candidate = tool_plan(arguments)
                if candidate and tool.get("state") == "done":
                    plan = candidate
                    tools[i] = {**tool, "summary": plan_summary(plan)}
                    if source is not raw:
                        tools[i]["args"] = json.dumps(arguments, ensure_ascii=False)
                if field_name(tool.get("name")) == "invokesubagent":
                    tools[i] = {**tools[i], "kind": "agent"}
            if tools != job.get("tools") or plan:
                previous = list(row["jobs"])
                previous[index] = {**job, "tools": tools, "plan": job.get("plan") or plan or []}
                row["jobs"] = previous


def record_headless_children(job, step):
    """headless 的 DONE 表示委派工具返回，不能据此把并发任务标为已完成。"""
    details = step.get("subagent_info")
    if not isinstance(details, dict) or not isinstance(details.get("subagents"), list):
        return False
    found = False
    for info in details["subagents"][:128]:
        if not isinstance(info, dict):
            continue
        child_id = info.get("conversation_id")
        if not valid_id(child_id) or child_id == job.context:
            continue
        title = _label(info.get("type_name"), 120)
        role = _label(info.get("role"), 1000)
        children = job.data.setdefault("subagents", [])
        child = next((item for item in children if item["id"] == child_id), None)
        if child is None:
            if len(children) >= 128:
                continue
            child = dict(id=child_id, title="", state="unknown", source="stream-json")
            children.append(child)
        if title:
            child["title"] = title
        if role:
            child["description"] = role
        found = True
    if found:
        job._emit(True)
    return found


def valid_id(value):
    return isinstance(value, str) and 0 < len(value) <= 1024 and bool(value.strip())


def _body(value):
    if not isinstance(value, list):
        value = [value]
    return "".join(
        item["text"]
        for item in value
        if isinstance(item, dict)
        and item.get("type") == "text"
        and isinstance(item.get("text"), str)
    )


def session_message(target, update):
    """消息 ID 在本会话内唯一。整帧替换，增量追加，不转发、不推测接收方。"""
    key = update.get("messageId")
    if not valid_id(key):
        return
    messages = target.data.setdefault("messages", [])
    current = next((msg for msg in messages if msg["id"] == key), None)
    if current is None:
        if len(messages) >= 200:
            return
        current = {"id": key, "text": ""}
        messages.append(current)
    if update["sessionUpdate"] == "session_message_chunk":
        current["text"] = (current["text"] + _body(update.get("content")))[:12000]
    else:
        if "content" in update:
            current["text"] = _body(update["content"])[:12000]
        for wire, label in (("senderSessionId", "sender"), ("recipientSessionId", "recipient")):
            if wire in update:
                if valid_id(update[wire]):
                    current[label] = update[wire]
                else:
                    current.pop(label, None)
    target._emit(False)


def update_child(owner, update, parent_id, children):
    """仅接受由已知父会话声明的子会话。title、description、state 均为独立补丁。"""
    from .job import Job, now

    child_id = update.get("sessionId")
    if (
        not valid_id(child_id)
        or child_id == owner.context
        or child_id == parent_id
        or (parent_id != owner.context and parent_id not in children)
    ):
        return
    child = children.get(child_id)
    if child is None:
        if len(children) >= 128:
            return
        child = Job({"agent": "antigravity"}, {}, on_change=owner._emit)
        child.data.update(id=child_id, title="", state="unknown", source="acp")
        if parent_id != owner.context:
            child.data["parent_id"] = parent_id
        children[child_id] = child
        owner.data.setdefault("subagents", []).append(child.data)
    elif child.data.get("parent_id", owner.context) != parent_id:
        return
    data = child.data
    for field, limit in (("title", 120), ("description", 1000)):
        if field in update:
            data[field] = _label(update[field], limit)
    if "state" in update:
        state = update["state"]
        state = state if isinstance(state, dict) else {}
        value = state.get("state")
        data["state"] = value if value in ("idle", "running", "requires_action") else "unknown"
        data.pop("stop_reason", None)
        data.pop("error", None)
        if value in ("running", "requires_action"):
            if "ended" in data:
                data.pop("started", None)
            data.pop("ended", None)
            data.setdefault("started", now())
        elif value == "idle":
            data.setdefault("ended", now())
            if reason := _label(state.get("stopReason"), 60):
                data["stop_reason"] = reason
            error = state.get("error")
            if isinstance(error, dict) and (message := _label(error.get("message"), 500)):
                data["error"] = message
    owner._emit(True)
