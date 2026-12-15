"""plan-20261213-tool-arguments：按事件记录每个成员的可见步骤，工具只引用一次。"""

from __future__ import annotations

THOUGHT_LIMIT = 24000


def _clip_thinking(entries, *, separator=0):
    """沿用协作面板的思考预览上限，不在时间轴中额外保留被裁掉的内容。"""
    remaining = THOUGHT_LIMIT
    for node in reversed(entries):
        if node["kind"] != "thinking":
            continue
        node["text"] = node["text"][-remaining:] if remaining > 0 else ""
        remaining -= len(node["text"]) + separator
    entries[:] = [node for node in entries if node["kind"] != "thinking" or node["text"]]


def tool_ref(index, key):
    return {"kind": "tool", "index": index, "key": key}


def _reports_by_tool(entries):
    """每个工具之前的进度文本数，最后一个位置表示工具后的回答。"""
    counts = [0]
    for block in entries:
        if block["kind"] == "tool":
            counts.append(0)
        elif block["kind"] == "text" and block["text"].strip():
            counts[-1] += 1
    return counts


def _covers_live_stream(steps, live):
    # 落库只剩最终回答时，即便文本条数相同，也不能用它顶掉工具之前的进展。
    if [b["key"] for b in live if b["kind"] == "tool"] != [
        b["key"] for b in steps if b["kind"] == "tool"
    ]:
        return False
    return all(
        saved >= streamed
        for saved, streamed in zip(_reports_by_tool(steps), _reports_by_tool(live), strict=True)
    )


def native_sequence(rows, job, *, historical=False):
    """仅采用同一原生轮次中有完整依据的顺序；不根据自然段数、耗时或字数猜测。"""
    positions = {tool["key"]: i for i, tool in enumerate(job["tools"])}
    seen = set()
    steps = []
    for kind, text, key in rows:
        if kind == "tool_call":
            if key not in positions or key in seen:
                return None
            seen.add(key)
            steps.append(tool_ref(positions[key], key))
        elif kind in ("text", "thinking") and isinstance(text, str) and text.strip():
            steps.append({"kind": kind, "text": text})
    if len(seen) != len(job["tools"]):
        return None
    texts = [s["text"] for s in steps if s["kind"] == "text"]
    delivered = job.get("text") or ""
    if not texts or (historical and "\n\n".join(texts) != delivered):
        return None
    if not historical and (live := job.get("timeline")) and not _covers_live_stream(steps, live):
        return None
    # 只复用成员已经公开的思考预览；不从旧记录补出新的文本或额外内部数据。
    _clip_thinking(steps, separator=0 if historical else 2)
    thoughts = [s["text"] for s in steps if s["kind"] == "thinking"]
    visible = (job.get("thinking") or "").strip()
    if visible not in (
        "".join(thoughts).strip(),
        "\n\n".join(thoughts).strip(),
    ):
        return None
    return steps


class JobTimeline:
    """流式增量按相邻块拼接，已知 ID 的完成快照只更新原位置。"""

    def __init__(self, data):
        self.data = data
        self.entries = data["timeline"] = []
        self._by_id = {}

    def reserve(self, kind, key):
        """记住开始位置；无可见文字的占位不会在前端渲染。"""
        ident = (kind, str(key))
        if key is not None and ident not in self._by_id:
            block = {"kind": kind, "text": ""}
            self.entries.append(block)
            self._by_id[ident] = block

    def is_historical(self, kind, key):
        block = self._by_id.get((kind, str(key))) if key is not None else None
        return block is not None and block is not self.entries[-1]

    def append_separator(self, kind, key):
        last = self.entries[-1] if self.entries else None
        block = self._by_id.get((kind, str(key))) if key is not None else last
        if block and block is last and block["kind"] == kind and block["text"].strip() and not block["text"].endswith("\n"):
            self.write(kind, "\n", key)
            return True
        return False

    def discard_empty(self, kind, key):
        ident = (kind, str(key))
        block = self._by_id.get(ident) if key is not None else None
        if block is not None and not block["text"]:
            self._by_id.pop(ident, None)
            self.entries[:] = [item for item in self.entries if item is not block]

    def write(self, kind, text, key=None, *, replace=False):
        if not isinstance(text, str) or not text:
            return
        last = self.entries[-1] if self.entries else None
        ident = (kind, str(key)) if key is not None else None
        previous = self._by_id.get(ident) if ident else last
        if previous and previous["kind"] == kind and (replace or previous is last):
            was_empty = not previous["text"]
            previous["text"] = text if replace else previous["text"] + text
            if replace or was_empty:
                self.data[kind] = "\n\n".join(
                    block["text"] for block in self.entries if block["kind"] == kind and block["text"]
                )
            else:
                self.data[kind] += text
        else:
            block = {"kind": kind, "text": text}
            self.entries.append(block)
            if ident:
                self._by_id[ident] = block
            self.data[kind] += ("\n\n" if self.data[kind] else "") + text
        if kind == "thinking" and len(self.data[kind]) > THOUGHT_LIMIT:
            self.data[kind] = self.data[kind][-THOUGHT_LIMIT:]
            _clip_thinking(self.entries, separator=2)
            self._by_id = {k: v for k, v in self._by_id.items() if v["text"]}

    def tool(self, index, key):
        self.entries.append(tool_ref(index, key))

    def rekey(self, old, new):
        for block in self.entries:
            if block["kind"] == "tool" and block["key"] == old:
                block["key"] = new
                return

    def final_answer(self, text):
        """仅对齐尾部回答，不拿最终快照覆盖之前的进展或挪动工具。"""
        if not text or text.strip() == self.data["text"].strip():
            return
        earlier = (
            self.entries[:-1]
            if self.entries and self.entries[-1]["kind"] == "text"
            else self.entries
        )
        prefix = "\n\n".join(e["text"] for e in earlier if e["kind"] == "text")
        if prefix and text.startswith(prefix + "\n\n"):
            text = text[len(prefix) + 2 :]
        self.write("text", text, replace=True)

    def settle_native(self, rows, summary):
        steps = native_sequence(rows, self.data)
        if steps:
            self.entries[:] = steps
            self.data["text"] = "\n\n".join(e["text"] for e in steps if e["kind"] == "text")
        else:
            # 某些流式渠道只保存最后一条，或取消前只写入一部分。保留已经收到的先后关系。
            saved_keys = [key for kind, _, key in rows if kind == "tool_call"]
            live_keys = [b["key"] for b in self.entries if b["kind"] == "tool"]
            if saved_keys and saved_keys != live_keys:
                return
            for kind, text, _ in reversed(rows):
                if kind == "tool_call":
                    return
                if kind == "text" and text and text.strip():
                    if not saved_keys and any(
                        b["kind"] == "text" and b["text"] == text for b in self.entries
                    ):
                        return
                    self.final_answer(text)
                    return
            if not self.data["text"]:
                self.final_answer(summary)
