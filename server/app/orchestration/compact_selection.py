"""压缩前的选择、记忆解析、检查点构建与配对不变量。"""
from app.core.enums import MsgType, SenderType
from app.orchestration.prompts import SUMMARY_CLOSE_TAG, SUMMARY_OPEN_TAG, get_checkpoint_preamble
from app.orchestration.token_counter import estimate_message_tokens_from_model


# 参与压缩的消息类型（plan-19-82 步骤5：纳入 THINKING——此前既不参与压缩候选，
# 重建历史时又被保留，导致 thinking 占用被永久保留、压缩后占用居高不下）。
# LLM 摘要连续失败达到该次数后，同一次压缩内不再调用 LLM（参照 zcode 的压缩熔断）
_LLM_FAIL_LIMIT = 3

_COMPACT_KEEP_TYPES = {
    MsgType.TEXT.value, MsgType.TOOL_CALL.value, MsgType.TOOL_RESULT.value,
    MsgType.THINKING.value,
}
# 摘要时可忽略的消息类型（不进入重放/transcript）
_SUMMARY_SKIP_TYPES = {
    MsgType.THINKING.value, MsgType.ARTIFACT.value, MsgType.ERROR.value,
}


def _call_key(m) -> str:
    """从消息提取 tool_call/tool_result 的配对 key。"""
    content = m.content if isinstance(m.content, dict) else {}
    return str(content.get("call_key") or "")


def _collect_attachment_lines(messages: list) -> list[str]:
    """从被压缩消息里提取附件清单（文件名 + 绝对路径）。

    plan-527-2218：压缩后正文只剩摘要，附件路径若不写进 checkpoint，模型既不知道
    有这些文件、也没有路径可重读——这正是「压缩后彻底忘了早期发过的文档」的直接原因。
    """
    try:
        from app.orchestration.context_manager import _attachment_abs_path
    except Exception:  # noqa: BLE001 — 路径工具不可用时退化为原始相对路径
        def _attachment_abs_path(rel: str) -> str:  # type: ignore[misc]
            return rel

    lines: list[str] = []
    seen: set[tuple[str, str]] = set()
    for m in messages:
        content = m.content if isinstance(m.content, dict) else {}
        if m.msg_type != MsgType.TEXT.value and not (
            m.msg_type == MsgType.TOOL_RESULT.value and content.get("tool") == "ask_user_question"
        ):
            continue
        atts = content.get("attachments") or []
        if not isinstance(atts, list):
            continue
        for a in atts:
            if not isinstance(a, dict):
                continue
            rel = str(a.get("path") or "")
            if not rel:
                continue
            abs_path = str(_attachment_abs_path(rel))
            name = str(a.get("filename") or rel)
            key = (name, abs_path)
            if key in seen:
                continue
            seen.add(key)
            lines.append(f"- {name}: `{abs_path}` (message #{m.id})")
    return lines


def _build_checkpoint_frame(summary_text: str, language: str, shadowed: list) -> str:
    """拼接 checkpoint 帧：前言 + 摘要 + 附件清单。

    附件清单无条件写入，不依赖 LLM 是否在摘要里提到——压缩后正文消失，
    路径是模型重新读取早期文档的唯一线索。
    """
    frame = (f"{get_checkpoint_preamble(language)}\n\n"
             f"{SUMMARY_OPEN_TAG}\n{summary_text}\n{SUMMARY_CLOSE_TAG}")
    att_lines = _collect_attachment_lines(shadowed)
    if att_lines:
        title = ("## 已压缩区间的附件清单（需要原文时用 read_attachment 按路径重读）"
                 if language == "zh" else
                 "## Attachments in the compacted span (re-read via read_attachment)")
        frame += "\n\n" + title + "\n" + "\n".join(att_lines)
    return frame


def compute_compacted_floor(
    all_msgs: list, compacted_ids: set[int], prev_exceptions: list[int] | None = None,
) -> tuple[int, list[int]]:
    """计算压缩水位与例外集合（plan-527-2218）。

    - 水位 ``floor`` = 已被遮蔽的最大消息 id。``id > floor`` 的消息一条都没被压缩，
      可以从 SQL 下界直接查起，已压缩的整段历史不必读进内存。
    - 例外 ``exceptions`` = 水位以下但**没有**被遮蔽的消息 id。主要是含图片附件的消息
      （按 plan-166-767 不进压缩候选）：它们必须随下界查询一起带回，否则会从上下文
      静默消失。数量取决于会话里的图片消息，通常个位数。

    查询条件因此是 ``id > floor OR id IN (exceptions)``：大段已压缩历史整段跳过，
    少量例外单独取回，兼顾正确性与成本。

    早先实现用「未被遮蔽的最小 id - 1」，一旦最老消息恰好是图片消息，水位就永远停在
    它前面、优化彻底失效（会话 464 正是如此）。改为最大遮蔽 id 后水位能正常推进。
    """
    if not compacted_ids:
        return 0, []
    floor = max(compacted_ids)
    prev = {i for i in (prev_exceptions or []) if isinstance(i, int) and i <= floor}
    cur = {m.id for m in all_msgs if m.id <= floor and m.id not in compacted_ids}
    return floor, sorted(prev | cur)


def estimate_effective_tokens(messages: list) -> int:
    """按真实出站估算，保留全部未压缩思考并折算工具输出。"""
    from app.orchestration.token_counter import estimate_outbound_tokens_db

    return estimate_outbound_tokens_db(messages)


def select_compactable_range(messages: list, retain_tokens: int) -> tuple[int, int] | None:
    """按 token 预算 + tool 配对边界选择压缩范围（参照 deepseek-harness region.ts）。

    从尾部向前累计 token 至 retain_tokens 得初始切点 k0，再向后移动切点
    找到第一个"配对平衡"位置 k：已有 tool_call/tool_result 不跨区，
    保留区 [k:] 内没有孤立的 tool_result，历史中断调用可进入压缩区。

    Args:
        messages: 按时间正序的消息列表（DB Message）。
        retain_tokens: 最近尾部原样保留的 token 预算。

    Returns:
        (start, end) 被压缩的闭区间索引；无可压缩范围时返回 None。
    """
    if not messages:
        return None

    # plan-20261109-compact-structure：推理链实际回传，预算不能预先排除旧思考。
    keep_from = len(messages)
    acc = 0
    for i in range(len(messages) - 1, -1, -1):
        acc += estimate_message_tokens_from_model(messages[i])
        keep_from = i
        if acc >= retain_tokens:
            break
    if keep_from == 0:
        return None

    # 2. 向后找第一个配对平衡切点（压缩区收缩，保留区扩大，收益仍满足预算）
    k = keep_from
    while k <= len(messages):
        if _is_pairing_balanced(messages, k):
            break
        k += 1
    if k <= 1 or k > len(messages):
        return None
    return (0, k - 1)


def _is_pairing_balanced(messages: list, k: int) -> bool:
    """切点 k 是否配对平衡。

    1. 压缩区 [0,k-1] 内 tool_call 已存在的结果不能落在保留区
       （历史中断后没有结果的调用不构成跨区配对）；
    2. 保留区 [k:] 内每个 tool_result 的配对 call 也必须在保留区内且在其前
       （call 落在压缩区 = 保留区出现孤立 result，不合法）。
    """
    if (0 < k < len(messages) and messages[k].msg_type in
            (MsgType.TOOL_CALL.value, MsgType.THINKING.value, MsgType.TEXT.value)
            and getattr(messages[k], "sender_type", None) != SenderType.USER.value):
        prev = messages[k - 1]
        if (getattr(prev, "turn_id", None) == getattr(messages[k], "turn_id", None)
                and prev.msg_type in (MsgType.THINKING.value, MsgType.TEXT.value)
                and getattr(prev, "sender_type", None) != SenderType.USER.value):
            return False
    open_ids: set[str] = set()
    for m in messages[:k]:
        if m.msg_type == MsgType.TOOL_CALL.value:
            open_ids.add(_call_key(m))
        elif m.msg_type == MsgType.TOOL_RESULT.value:
            open_ids.discard(_call_key(m))
    # plan-20261117-compact-trigger：中断的 ask_user_question 等调用可能永远没有结果。
    # 把它们当成跨区配对会使所有后续切点失效，只能内存压缩，下一轮又载入全部旧历史。
    # 只拦截结果真实存在于保留区的调用，仍由下方检查防止保留区出现孤立结果。
    retained_result_ids = {_call_key(m) for m in messages[k:]
                           if m.msg_type == MsgType.TOOL_RESULT.value}
    if open_ids & retained_result_ids:
        return False
    call_keys: set[str] = set()
    for m in messages[k:]:
        if m.msg_type == MsgType.TOOL_CALL.value:
            call_keys.add(_call_key(m))
        elif m.msg_type == MsgType.TOOL_RESULT.value:
            if _call_key(m) not in call_keys:
                return False
    return True


# ---------------------------------------------------------------------------
# 摘要构建
# ---------------------------------------------------------------------------

def _fallback_summary(messages: list, language: str = "auto") -> str:
    """硬编码降级摘要（LLM 不可用/失败时）。

    plan-19-82: 固定文案按语言选择（中文会话用中文文案，避免英文摘要污染回复语言）。
    """
    from collections import defaultdict

    zh = language == "zh"
    parts: list[str] = []
    tool_names: list[str] = []
    files: set[str] = set()
    for m in messages:
        c = m.content if isinstance(m.content, dict) else {}
        if m.msg_type == MsgType.TOOL_CALL.value:
            tool_names.append(str(c.get("tool") or "?"))
            args = c.get("args")
            if isinstance(args, dict):
                path = args.get("path") or args.get("repo")
                if path:
                    files.add(str(path))
        elif m.msg_type == MsgType.TOOL_RESULT.value:
            out = str(c.get("output") or c.get("error") or "")
            if out.strip():
                parts.append(f"  result: {out[:100]}")
        elif m.msg_type == MsgType.TEXT.value:
            text = str(c.get("text") or "")
            if text.strip():
                speaker = "user" if m.sender_type == SenderType.USER.value else "assistant"
                parts.append(f"[{speaker}] {text[:200]}")
    lines = ["以下是之前对话的摘要：" if zh else "Summary of earlier conversation:"]
    if tool_names:
        counts = defaultdict(int)
        for n in tool_names:
            counts[n] += 1
        items = ", ".join(f"{k}({v}次)" if zh else f"{k} x{v}" for k, v in counts.items())
        lines.append(("已调用工具: " if zh else "Tools called: ") + items)
    if files:
        lines.append(("涉及文件: " if zh else "Files involved: ") + ", ".join(sorted(files)[:20]))
    if parts:
        lines.append(("关键内容:\n" if zh else "Key content:\n") + "\n".join(parts[:30]))
    return "\n".join(lines)


def _build_transcript(messages: list) -> str:
    """把待压缩消息转成摘要用文本（降级路径，参照旧 auto_compact）。"""
    from collections import defaultdict

    lines: list[str] = []
    tool_names: list[str] = []
    files: set[str] = set()
    for m in messages:
        c = m.content if isinstance(m.content, dict) else {}
        if m.msg_type == MsgType.TOOL_CALL.value:
            tool = str(c.get("tool") or "?")
            tool_names.append(tool)
            args = c.get("args")
            args_str = ""
            if isinstance(args, dict):
                import json
                try:
                    args_str = json.dumps(args, ensure_ascii=False)[:150]
                except (TypeError, ValueError):
                    args_str = str(args)[:150]
                path = args.get("path") or args.get("repo")
                if path:
                    files.add(str(path))
            lines.append(f"[tool_call] {tool}({args_str})")
        elif m.msg_type == MsgType.TOOL_RESULT.value:
            out = str(c.get("output") or c.get("error") or "")
            lines.append(f"[tool_result] {out[:200]}")
        elif m.msg_type == MsgType.TEXT.value:
            text = str(c.get("text") or "")
            if text.strip():
                speaker = "user" if m.sender_type == SenderType.USER.value else "assistant"
                lines.append(f"[{speaker}] {text[:300]}")
    if tool_names:
        counts = defaultdict(int)
        for n in tool_names:
            counts[n] += 1
        lines.insert(0, "已调用工具: " + ", ".join(f"{k}({v}次)" for k, v in counts.items()))
    if files:
        lines.insert(1, "涉及文件: " + ", ".join(sorted(files)[:20]))
    return "\n".join(lines)


# plan-548-2277：压缩的同一次调用顺带产出一份「会话记忆」。
# 分工：摘要每轮都进上下文，必须短（≤3000 字符、8 段）；记忆只在需要时被检索，可以详细。
_MAX_SESSION_MEMORIES = 12
_MAX_MEMORY_TEXT = 1200
_MIN_MEMORY_TEXT = 20
_MEMORY_KINDS = ("fact", "convention", "pitfall", "decision")


def _parse_session_memories(block: str) -> list[dict]:
    """解析 <session-memory> 里的 JSON 数组；任何非法情况都返回空列表。

    记忆是压缩的附加收益，绝不能因为它让压缩失败——所以这里全程吞异常。
    """
    import json
    import re

    block = (block or "").strip()
    if not block:
        return []
    data = None
    try:
        data = json.loads(block)
    except Exception:
        match = re.search(r"\[.*\]", block, re.DOTALL)
        if match:
            try:
                data = json.loads(match.group(0))
            except Exception:
                data = None
    if not isinstance(data, list):
        return []

    out: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if len(text) < _MIN_MEMORY_TEXT:
            continue
        kind = str(item.get("kind") or "fact")
        if kind not in _MEMORY_KINDS:
            kind = "fact"
        kws = item.get("keywords")
        if isinstance(kws, str):
            kws = [k.strip() for k in re.split(r"[,，、;；\s]+", kws) if k.strip()]
        elif isinstance(kws, list):
            kws = [str(k).strip() for k in kws if str(k).strip()]
        else:
            kws = []
        out.append({"text": text[:_MAX_MEMORY_TEXT], "kind": kind, "keywords": kws[:8]})
        if len(out) >= _MAX_SESSION_MEMORIES:
            break
    return out


def _split_summary_and_memories(text: str, max_chars: int) -> tuple[str, list[dict]]:
    """把模型输出拆成 (checkpoint 摘要, 会话记忆列表)。

    模型只给摘要（没有 <session-memory> 段）是兼容路径，不是错误：
    旧提示词、以及模型偶尔忘记第二段，都按「无记忆」处理，压缩照常成功。
    """
    from app.orchestration.prompts.summary import (
        SESSION_MEMORY_CLOSE_TAG,
        SESSION_MEMORY_OPEN_TAG,
    )

    raw = str(text or "")
    start = raw.find(SESSION_MEMORY_OPEN_TAG)
    if start < 0:
        return raw.strip()[:max_chars], []
    end = raw.find(SESSION_MEMORY_CLOSE_TAG, start + len(SESSION_MEMORY_OPEN_TAG))
    block = raw[start + len(SESSION_MEMORY_OPEN_TAG): end if end >= 0 else len(raw)]
    body = raw[:start]
    if end >= 0:
        body += raw[end + len(SESSION_MEMORY_CLOSE_TAG):]
    return body.strip()[:max_chars], _parse_session_memories(block)


async def _roll_checkpoint_frame(db, context, summary, language, shadowed):
    # plan-20261109-compact-structure：旧摘要的原文已被遮蔽，合并标志必须与正文继承绑定。
    from app.orchestration.checkpoint_projection import load_checkpoints
    previous = await load_checkpoints(db, context)
    if previous:
        import re
        bodies = []
        for message in previous:
            text = message.content or ""
            match = re.search(r"<compacted-summary>\s*(.*)\s*</compacted-summary>", text, re.S)
            bodies.append((match.group(1).strip() + "\n" + text[match.end():].strip()) if match else text)
        summary = "\n\n".join([*bodies, summary])
    return _build_checkpoint_frame(summary, language, shadowed)
