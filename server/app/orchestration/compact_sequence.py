"""历史消息次序、工具片段配对、收敛与重复检测。"""
import logging
from app.models.schemas import ChatMessage
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.models.schemas import ChatResponse

logger = logging.getLogger("app.orchestration.compaction")


# ---------------------------------------------------------------------------
# 边际效应递减检测器（v1.0: 重新引入，替代已删除的旧版实现）
# ---------------------------------------------------------------------------

class DiminishingReturnsDetector:
    """检测 agent loop 是否进入空转状态（v1.1: 前移预警）。

    判定空转的条件（满足任一即触发）：
    1. 连续 N 步无工具调用且内容高度相似（重复输出）
    2. 连续 N 步无工具调用且内容为空或极短
    3. 连续 N 步工具调用完全相同（由 agent_runtime 的 _called_tool_keys 处理）

    v1.1 改进：
    - max_idle_steps 从 5 降到 3
    - 新增"步效信号"：连续 2 步无新工具调用且无新 artifact 时提前预警
    - should_warn() 返回 True 时注入提示而非直接停止
    """

    def __init__(self, max_idle_steps: int = 3, similarity_threshold: float = 0.85, warn_steps: int = 2):
        self._max_idle_steps = max_idle_steps
        self._warn_steps = warn_steps
        self._similarity_threshold = similarity_threshold
        self._consecutive_no_tool: int = 0
        self._last_content: str = ""
        self._last_artifact_count: int = 0
        self._should_stop: bool = False
        self._should_warn: bool = False

    def observe(self, step: int, response: "ChatResponse", artifact_count: int = 0) -> None:
        """观察一步的模型响应，更新内部状态。

        Args:
            step: 当前步数
            response: 模型响应
            artifact_count: 累计 artifact 数（用于步效信号）
        """
        has_tools = bool(response.tool_calls)
        content = (response.content or "").strip()
        has_new_artifact = artifact_count > self._last_artifact_count
        self._last_artifact_count = artifact_count

        if has_tools:
            self._consecutive_no_tool = 0
            self._should_warn = False
            self._last_content = content
            return

        self._consecutive_no_tool += 1

        # 步效信号：连续 warn_steps 步无工具且无新 artifact -> 预警
        if self._consecutive_no_tool >= self._warn_steps and not has_new_artifact:
            self._should_warn = True
            logger.info("[DRDetector] step=%s 连续 %d 步无新工具调用且无新 artifact，预警",
                        step, self._consecutive_no_tool)

        # 条件 2: 内容为空或极短
        if len(content) < 10:
            if self._consecutive_no_tool >= self._max_idle_steps:
                self._should_stop = True
                logger.info("[DRDetector] step=%s 连续 %d 步无工具调用且内容极短，判定空转",
                            step, self._consecutive_no_tool)
            self._last_content = content
            return

        # 条件 1: 内容与上一步高度相似
        if self._last_content and self._similarity(content, self._last_content) > self._similarity_threshold:
            if self._consecutive_no_tool >= 2:
                self._should_stop = True
                logger.info("[DRDetector] step=%s 连续 %d 步输出高度相似，判定空转",
                            step, self._consecutive_no_tool)

        self._last_content = content

    def should_stop(self) -> bool:
        return self._should_stop

    def should_warn(self) -> bool:
        """返回是否应注入预警提示（不停止，仅引导）。"""
        if self._should_warn:
            self._should_warn = False
            return True
        return False

    @staticmethod
    def _similarity(a: str, b: str) -> float:
        """简单的字符级相似度（Jaccard on character trigrams）。"""
        if not a or not b:
            return 0.0
        # 对长文本取前 500 字符比较（性能考虑）
        a, b = a[:500], b[:500]
        if a == b:
            return 1.0
        set_a = {a[i:i+3] for i in range(len(a) - 2)}
        set_b = {b[i:i+3] for i in range(len(b) - 2)}
        if not set_a or not set_b:
            return 0.0
        intersection = len(set_a & set_b)
        union = len(set_a | set_b)
        return intersection / union if union > 0 else 0.0


# ---------------------------------------------------------------------------
# 消息规范化（每轮调用前执行，纯内存操作，无 LLM 开销）
# ---------------------------------------------------------------------------

def repair_tool_call_ids(messages: list[ChatMessage]) -> list[ChatMessage]:
    """重分配重复/缺失的 tool_call id（在 ensure_tool_pairing 之前调用）。

    Gemini 等严格网关要求 function call id 在整段对话中唯一且非空：
    - 旧版 provider 用 f"call_{idx:02d}" 兜底生成 id，idx 每轮从 0 开始，
      跨轮次重复 → 网关 400 "Please ensure that function call `X` has been
      called exactly once"
    - 网关偶发返回空 id 落库后，重建上下文时出现空 id / 重复空 id

    处理：
    1. assistant(tool_calls) 中缺失的 id 分配 uuid
    2. 跨消息重复的 id 重分配为 uuid（保留首次出现的 id 及其 tool 配对）
    3. 在同一调用批次内同步改写 tool 消息 tool_call_id，
       保持 assistant(tool_calls) 与 tool 消息的配对一致
    """
    if not messages:
        return messages

    import uuid as _uuid

    # plan-20261105-tool-pairing：压缩可能丢掉前一批结果，不能按全局出现次数
    # 把后一批真实结果重命名给前一批；映射只在当前调用批次内消费。
    from collections import deque

    reserved = {tc.get("id") for m in messages for tc in (m.tool_calls or []) if tc.get("id")}
    seen: set[str] = set()
    pending: dict[str, deque[str]] = {}
    for m in messages:
        if m.role == "assistant" and m.tool_calls:
            pending = {}
            for tc in m.tool_calls:
                old_id = tc.get("id") or ""
                new_id = old_id
                if not new_id or new_id in seen:
                    new_id = "call_" + _uuid.uuid4().hex[:12]
                    while new_id in reserved:
                        new_id = "call_" + _uuid.uuid4().hex[:12]
                    reserved.add(new_id)
                    tc["id"] = new_id
                seen.add(new_id)
                pending.setdefault(old_id, deque()).append(new_id)
        elif m.role == "tool":
            queue = pending.get(m.tool_call_id or "")
            if queue:
                m.tool_call_id = queue.popleft()
    return messages


def ensure_tool_pairing(messages: list[ChatMessage]) -> list[ChatMessage]:
    """按调用批次补齐结果、删除孤儿和重复结果，并将夹层消息移到结果之后。"""
    if not messages:
        return messages

    # plan-20261105-tool-pairing：整段历史有同 ID 的结果不代表当前批次已闭合；
    # 下一批调用是硬边界，不能挪用它的结果，也不能让缺失项拖住后续所有调用。
    fixed: list[ChatMessage] = []
    i = 0
    while i < len(messages):
        m = messages[i]
        if m.role != "assistant" or not m.tool_calls:
            if m.role != "tool":
                fixed.append(m)
            i += 1
            continue
        expected = {tc.get("id") for tc in m.tool_calls if tc.get("id")}
        results: dict[str, ChatMessage] = {}
        deferred: list[ChatMessage] = []
        j = i + 1
        while j < len(messages):
            item = messages[j]
            if item.role == "assistant" and item.tool_calls:
                break
            if item.role == "tool":
                if item.tool_call_id in expected:
                    results.setdefault(item.tool_call_id, item)
            else:
                deferred.append(item)
            j += 1
        fixed.append(m)
        for tc in m.tool_calls:
            key = tc.get("id")
            if not key:
                continue
            name = tc.get("name", "unknown")
            result = results.get(key)
            if result is None:
                result = ChatMessage(
                    role="tool",
                    content=f"[系统提示: 工具 {name} 的调用结果因上下文压缩已丢失，请勿依赖此结果做决策]",
                    tool_call_id=key,
                    name=name,
                )
            fixed.append(result)
        fixed.extend(deferred)
        i = j
    return fixed


def ensure_conversation_lead(messages: list[ChatMessage], language: str = "auto") -> list[ChatMessage]:
    """确保「首条非 system/developer 消息」是 user（幂等，plan-599-2520）。

    压缩会把早期 user 全部折进摘要，保留区常从 assistant(tool_calls) 起切；
    一旦整段一条 user 都没有，OpenAI / Anthropic / ta3 都会判请求非法，客户端
    只看到通用「AI服务异常，请稍后重试」，重试必然同样失败（历史事故 605/2520）。

    三条压缩路径（落库式、auto_compact、emergency_compact）统一在出口调用本函数，
    保证产物一定以 user 开场；已有 user 打头时原样返回。
    """
    if not messages:
        return messages
    _at = next(
        (i for i, m in enumerate(messages) if m.role not in ("system", "developer")),
        len(messages),
    )
    if _at < len(messages) and messages[_at].role == "user":
        return messages
    _zh = language == "zh"
    _lead = ChatMessage(
        role="user",
        content=("（上下文已压缩，请接着上面的进度继续当前任务。）" if _zh
                 else "(Context was compacted; continue the current task from the summary above.)"),
    )
    return messages[:_at] + [_lead] + messages[_at:]


def finalize_compacted_messages(
    messages: list[ChatMessage], language: str = "auto",
) -> list[ChatMessage]:
    """压缩产物的统一收尾（plan-599-2520，幂等）。

    历史缺陷：三条压缩路径各自只做了其中一部分修补——
    - 落库式：`_prune_messages_for_compaction` 只保证内存裁剪的配对平衡；
    - `auto_compact`：补占位之后才拼上 `pre_boundary`，边界尾部可能留下悬空
      `assistant(tool_calls)`；
    - `emergency_compact`：只 repair + ensure，既没有 user 承接也没做序列规范化。
    结果是「压缩成功后第一次请求就报错」，客户端只看到通用「AI服务异常」。

    这里把顺序固定成：补 id → 补齐/清理配对 → 规范化顺序 → 保证 user 开场。
    任何压缩路径在返回前都过一遍，出站序列由构造保证合法，而不是靠各路径自觉。
    """
    if not messages:
        return messages
    out = repair_tool_call_ids([m.model_copy(deep=True) for m in messages])
    out = ensure_tool_pairing(out)
    out = normalize_tool_sequence(out)
    out = ensure_conversation_lead(out, language)
    return out


def normalize_tool_sequence(messages: list[ChatMessage]) -> list[ChatMessage]:
    """v8 + v36 + v37 根治：强制 OpenAI & Gemini 协议合规。
    
    规则：
    1. assistant(tool_calls) 必须紧跟对应的 tool 消息，中间不得夹杂任何非 tool 消息。
    2. tool 消息必须有前置的 assistant(tool_calls)，孤立的 tool 消息将被丢弃。
    3. 消除非法相邻同角色消息：
       - 连续 assistant 消息（纯文本、思考内容、tool_calls）进行智能合并，防止 Gemini 等网关报错：
         "Please ensure that function call turn comes immediately after a user turn or after a function response turn."
       - 连续 user 消息合并为单条。
    4. 确保 assistant(tool_calls) 的直接前驱必须是 user 或 tool 消息：
       - 若历史被截断/压缩导致 assistant(tool_calls) 紧随 system 消息或出现在开头，
         自动在前置插入合成 user 消息，保证 Gemini 校验通过。
    """
    if not messages:
        return messages

    # 第一阶段：消除工具调用与对应结果之间的夹层消息
    first_pass: list[ChatMessage] = []
    pending_ids: list[str] = []
    deferred: list[ChatMessage] = []

    def _flush_deferred() -> None:
        nonlocal deferred
        if deferred:
            first_pass.extend(deferred)
            deferred = []

    for m in messages:
        if pending_ids:
            if m.role == "tool" and m.tool_call_id in pending_ids:
                first_pass.append(m)
                pending_ids.remove(m.tool_call_id)
                if not pending_ids:
                    _flush_deferred()
                continue
            if m.role == "tool":
                # 孤立的 tool 消息（不在当前等待集）——丢弃
                logger.debug("[normalize] 丢弃孤立 tool 消息: %s", m.tool_call_id)
                continue
            # 非 tool 消息夹在 assistant(tool_calls) 与 tool 之间 → 延迟
            deferred.append(m)
            continue
        first_pass.append(m)
        if m.role == "assistant" and m.tool_calls:
            pending_ids = [tc.get("id") for tc in m.tool_calls if tc.get("id")]

    _flush_deferred()

    # 第二阶段：智能合并相邻的相同角色消息（解决 Gemini 400 校验限制）
    normalized: list[ChatMessage] = []
    for m in first_pass:
        if not normalized:
            normalized.append(m)
            continue

        prev = normalized[-1]

        # 连续两个 assistant 消息的处理
        if prev.role == "assistant" and m.role == "assistant":
            parts = [p for p in [prev.content, m.content] if p]
            new_content = "\n\n".join(parts) if parts else None

            r_parts = [r for r in [prev.reasoning_content, m.reasoning_content] if r]
            new_reasoning = "\n\n".join(r_parts) if r_parts else None

            new_tcs = None
            if prev.tool_calls or m.tool_calls:
                new_tcs = (prev.tool_calls or []) + (m.tool_calls or [])

            normalized[-1] = prev.model_copy(update={
                "content": new_content, "tool_calls": new_tcs, "reasoning_content": new_reasoning,
                "source_message_ids": list(dict.fromkeys(prev.source_message_ids + m.source_message_ids)),
                "content_blocks": (prev.content_blocks or []) + (m.content_blocks or []) or None,
                "thinking_blocks": (prev.thinking_blocks or []) + (m.thinking_blocks or []) or None,
            })
            continue

        # 连续两个 user 消息的处理：合并文本
        if prev.role == "user" and m.role == "user":
            parts = [p for p in [prev.content, m.content] if p]
            new_content = "\n\n".join(parts) if parts else None
            # plan-166-767: 合并时保留图片内容块（否则「注入 user 消息紧贴带图 user 消息」会被并掉图片）
            new_blocks = None
            if prev.content_blocks or m.content_blocks:
                new_blocks = (prev.content_blocks or []) + (m.content_blocks or [])
            normalized[-1] = prev.model_copy(update={
                "content": new_content, "content_blocks": new_blocks,
                "skill_load_snapshots": (prev.skill_load_snapshots or []) + (m.skill_load_snapshots or []) or None,
                "source_message_ids": list(dict.fromkeys(prev.source_message_ids + m.source_message_ids)),
                "context_kind": "current_task" if "current_task" in (prev.context_kind, m.context_kind) else prev.context_kind,
            })
            continue

        normalized.append(m)

    # 第三阶段：确保 assistant(tool_calls) 紧跟在 user 或 tool 之后（Gemini 协议硬性要求）
    final_msgs: list[ChatMessage] = []
    for m in normalized:
        if m.role == "assistant" and m.tool_calls:
            # 查找直接前驱消息
            if not final_msgs or final_msgs[-1].role not in ("user", "tool"):
                # 前驱是 system 或为空，插入合成 user 消息以满足协议
                logger.info("[normalize] assistant(tool_calls) 直接前驱不是 user/tool (当前为 %s)，自动插入上下文合成 user 消息", final_msgs[-1].role if final_msgs else "None")
                final_msgs.append(ChatMessage(role="user", content="[上下文历史记录]"))
        final_msgs.append(m)

    return final_msgs
