"""模型结果判定、重试通知和增量文本分隔。"""
import asyncio
import logging
import re
from app.models.schemas import ChatRequest
from app.orchestration.call_recovery import Failure as CallFailure

logger = logging.getLogger("app.orchestration.agent_loop")


MAX_TOOL_OUTPUT_CHARS = 16000  # v15: 与 fs_read 上限(settings.tool_output_chars_read)对齐；历史上曾为 8000
# 估算校准系数（real / est）已迁移到 token_counter 并按模型落盘（plan-527-2218）：
# 重启后不必从 1.0 重新校准，前置压缩判断从第一步起就是准的。
# subagent_inspect 诊断 JSON 的单次展示上限（超出时显式提示，结论全文走 collect_results 分段）
_INSPECT_PAYLOAD_CHARS = 8000
_STREAM_CHUNK_SIZE = 80
_STREAM_INTERVAL = 0.01

# v3.1 (plan-102): 规划模式纠偏参数——模型未写 ai/chatcoder-plan-*.md 时的重试上限，
# 及注入纠偏消息的思考草稿字符上限（防止思考过长撑爆上下文）。
_PLAN_CORRECTION_MAX = 3
_PLAN_CORRECTION_DRAFT_CHARS = 8000

# v9: 写盘工具集合——执行时记录前后内容（精确回滚依据）


_READ_PATH_TOOLS = ("fs_read", "view_image", "read_attachment")
# v35: 写工具的必需参数——模型误发缺参调用（如 fs_write 无 content）时
# 必然失败或写空文件，过滤器直接丢弃（见 _filter_degenerate_tool_calls）
_WRITE_TOOL_REQUIRED_ARGS = {"fs_write": ("content",)}
_PATH_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,6}$")


async def _broadcast_turn_status(session_id: int, turn_id: int, thread_id: int | None, text: str) -> None:
    """v35: 广播 turn 级状态提示（重试/恢复等），前端在流式状态行展示。

    与 _emit_agent_msg 的区别：不落库、不进消息流——重试过程是瞬态信息，
    持久化成普通消息会污染时间线（用户反馈：不应作为普通消息展示）。
    text 为空串表示清除当前状态。
    """
    from .agent_loop import broadcast

    await broadcast(session_id, {
        "event": "turn.status",
        "payload": {"turn_id": turn_id, "thread_id": thread_id, "text": text},
    })


async def _wait_retry_interval(cancel_event: asyncio.Event | None, seconds: float | None = None) -> bool:
    """v35/v45: 重试前等待指定秒数。

    seconds=None 时取配置序列的首个间隔（兼容旧调用）；中断信号可立即唤醒等待，
    被中断返回 False（调用方应停止重试），正常等待完成返回 True。
    """
    if seconds is None:
        seconds = _retry_wait_seconds(1)
    total = max(0.0, float(seconds))
    if cancel_event is None:
        await asyncio.sleep(total)
        return True
    if cancel_event.is_set():
        return False
    if total <= 0:
        return True
    # plan-20261112-retry-policy-1：一次准确等待避免固定步长向上取整与累计调度误差。
    try:
        await asyncio.wait_for(cancel_event.wait(), timeout=total)
    except asyncio.TimeoutError:
        return not cancel_event.is_set()
    return False


def _retry_wait_seconds(attempt: int) -> float:
    """v45: 第 attempt 次重试（1-based）前的等待秒数，取间隔标签序列的对应项；序列为空时为 0。"""
    from .agent_loop import settings

    intervals = settings.agent_retry_interval_list
    if not intervals:
        return 0.0
    idx = min(max(int(attempt), 1), len(intervals)) - 1
    return max(0.0, float(intervals[idx]))


def _retry_plan() -> list[float]:
    """v45: 统一重试计划——每次重试前的等待秒数序列，个数即重试次数。

    任何报错（模型异常 / 空响应 / 超时中断）都按该序列依次重试，穷尽后才停止并显示报错。
    间隔为空时不自动重试。
    """
    from .agent_loop import settings

    return list(settings.agent_retry_interval_list)


def _retry_exhausted_text(reason: str, attempts: int) -> str:
    """plan-20261112-retry-policy-1：提前终止也只展示实际完成的重试次数。"""
    attempts = max(0, int(attempts))
    if not attempts:
        return reason
    return f"{reason}（已自动重试 {attempts} 次仍失败）"


async def _report_credential(db, provider, failure: CallFailure | None = None,
                             ok_reported: set[int] | None = None, *,
                             allow_cooldown: bool = True) -> None:
    """plan-20261126-credential-retry：剩余重试仍需要凭据，失败先记账，预算耗尽才允许冷却。"""
    cid = getattr(provider, "credential_row_id", None)
    if cid is None:
        return
    legacy = bool(getattr(provider, "credential_legacy", False))
    try:
        from app.services import credential_service as _cred_svc

        if failure is None:
            if legacy:
                if ok_reported is not None:
                    if cid in ok_reported:
                        return
                    ok_reported.add(cid)
                await _cred_svc.mark_ok(db, cid)
            else:
                _cred_svc.report_success(cid)
        elif legacy:
            if failure.counted and _cred_svc.is_retryable_error(failure.text):
                if ok_reported is not None:
                    ok_reported.discard(cid)
                await _cred_svc.mark_failed(db, cid, failure.text, allow_cooldown=allow_cooldown)
        else:
            _cred_svc.report_failure(cid, failure.text, reset_at=failure.reset_at,
                                     counted=failure.counted, allow_cooldown=allow_cooldown)
    except Exception:  # noqa: BLE001 - 记账失败不影响调用
        logger.debug("[agent] 凭据记账失败(非阻塞)", exc_info=True)


async def _retry_stream_call(*, db, model, state: dict, api_messages, tool_schemas,
                             session_id, turn_id, step, agent_id, agent_name,
                             thread_id, cancel_event, reasoning_effort, thinking,
                             workspace, effort, failed_creds: set[int], multimodal: bool = False):
    """一次已授权的重试：失败凭据可切换，再走与首次相同的流式管线。

    - R5：messages 用调用方传入的 api_messages（build_api_copy 后的同一份 payload），
      不再重发未做落盘保护/旧推理剥离的原始 messages；
    - R6：统一走 _stream_chat_and_broadcast，长思考模型不会被网关总超时截断，UI 也有流式反馈。
    """
    from .agent_loop import (
        _broadcast_turn_status, _stream_chat_and_broadcast, get_model_registry, settings,
    )

    provider = state["provider"]
    _cur_cid = getattr(provider, "credential_row_id", None)
    # plan-20261112-retry-policy-1：换 Key 必须发生在已授权的重试内，不能额外增加调用。
    _must_switch = _cur_cid is not None and _cur_cid in failed_creds
    if _must_switch and model is not None:
        try:
            _np, _nreason, _ncid = await get_model_registry().next_provider_for_model(
                db, model, exclude=failed_creds,
            )
            if _np is None and len(failed_creds) > 1:
                # plan-20261112-retry-policy-1：下一次授权调用可重新轮换已试凭据，不能卡在末尾 Key。
                failed_creds.clear()
                failed_creds.add(_cur_cid)
                _np, _nreason, _ncid = await get_model_registry().next_provider_for_model(
                    db, model, exclude=failed_creds,
                )
            if _np is not None:
                state["provider"] = provider = _np
                logger.warning("[agent] turn=%s 已切换到备用凭据 #%s", turn_id, _ncid)
                await _broadcast_turn_status(
                    session_id, turn_id, thread_id, "当前凭据请求失败，已切换备用凭据…",
                )
        except Exception:  # noqa: BLE001 - 切换失败沿用当前凭据
            logger.warning("[agent] turn=%s 凭据切换失败，沿用当前凭据重试", turn_id,
                           exc_info=True)
    # v29: 降档序列里的 "none" 显式关闭思考；有档位时开启；空档位沿用原三态
    _eff_l = (effort or "").strip().lower()
    _retry_thinking = False if _eff_l == "none" else (True if _eff_l else thinking)
    from app.orchestration.history_sequence import prepare_history
    from app.orchestration.question_attachments import project_answer_images
    api_messages = prepare_history(api_messages)
    # 与「用户直接发图」同一套判据：只看 multimodal。trae 通道的图片块降级由
    # TraeProvider._convert_message 自己兜底（追加「请用 read_attachment 读取」提示），
    # 调用处再拦一次会让 ta3 等多模态通道被误判成不能看图。
    api_messages = await project_answer_images(
        api_messages, images=multimodal,
        read_tool=any(schema.get("function", {}).get("name") == "read_attachment"
                      for schema in tool_schemas or ()),
    )
    _retry_req = ChatRequest(
        messages=api_messages, model="",
        tools=tool_schemas or None,
        temperature=settings.agent_tool_temperature if tool_schemas else settings.agent_text_temperature,
        reasoning_effort=effort or reasoning_effort or (
            settings.agent_reasoning_effort if tool_schemas else None),
        max_tokens=settings.agent_max_output_tokens or None,
        session_id=(f"{session_id}:subagent:{thread_id}" if thread_id and getattr(provider, "api_format", "") == "ta3" else str(session_id)),
        message_id=f"{session_id}-{turn_id}-{step}-retry",
        thinking=_retry_thinking,
        workspace_dir=workspace or None,  # plan-270-1358: ta3 x-ws-id
    )
    return await _stream_chat_and_broadcast(
        provider, _retry_req,
        session_id=session_id, turn_id=turn_id,
        agent_id=agent_id, agent_name=agent_name,
        cancel_event=cancel_event, thread_id=thread_id,
    )


# plan-91-394: 瞬时故障判定——只有网络/网关/超时/空响应/流丢帧类失败才允许子代理保活等待恢复。
# 确定性失败（输出达到上限、仅生成思考、鉴权、模型不可用、上下文溢出）即使重试也不会好转，不保活。
# plan-20261020-retry-cred-perf R10: 补齐 500 / at capacity / peer closed 等常见文案；
# 「不可用」不再算永久失败——真实案例「503 所有渠道均不可用」被误判永久，子代理因此不保活。
_TRANSIENT_HINTS = (
    "超时", "网关", "空响应", "断流", "丢帧", "截断", "中断", "限流", "过载",
    "timeout", "timed out", "connection", "connect", "reset", "eof", "broken pipe",
    "gateway", "500", "502", "503", "504", "429", "rate limit", "overloaded",
    "temporarily", "at capacity", "peer closed", "remote disconnected", "unavailable",
)
_PERMANENT_HINTS = (
    "401", "403", "unauthorized", "forbidden", "invalid api key", "authentication",
    "token 上限", "仅生成思考", "model not found", "overflow", "context length",
    # plan-565-2323 G5：凭据/鉴权类失败不会因为等待而好转，必须判永久。
    # 事故复盘：provider_credential_unavailable 含 "unavailable"，被上面的瞬时表命中，
    # 子代理进入无上限保活循环、永久显示「执行中」（配合 subagent.py 的保活上限一并收紧）。
    # 这里只写 credential 一个词即可覆盖 provider_credential_unavailable /
    # provider_credentials_all_disabled 两种取值；永久表优先于瞬时表匹配。
    "credential", "api key", "鉴权", "凭据",
)


def _is_transient_failure_text(text: str) -> bool:
    """plan-91-394: 失败文案是否属于瞬时故障（见 _TRANSIENT_HINTS / _PERMANENT_HINTS）。"""
    low = (text or "").lower()
    if any(h in low for h in _PERMANENT_HINTS):
        return False
    return any(h in low for h in _TRANSIENT_HINTS)


def _filter_degenerate_tool_calls(response) -> None:
    """就地丢弃退化工具调用：模型把自身正文片段误发成工具参数的毛刺。

    真实案例（msg 44680）：模型输出总结正文后附带
    fs_read(path="视角(工作区根解析相对路径): 文件不存在 → 即原失败根因")，
    参数是正文一行的逐字复制。该调用必然失败，还会在消息流渲染出误导性
    工具卡片（用户误以为"正常消息被识别成工具调用"）。
    判据全部满足才丢弃（宁可漏放不可错杀）：
    只读路径类工具；path ≥16 字符且逐字出现在同响应正文中；
    不含路径分隔符与文件扩展名；含空白与 CJK 字符（正文特征）。
    真实路径要么带分隔符/扩展名，要么是短文件名，均不会命中。

    v35: 写工具缺必需参数的退化调用同样丢弃（真实案例 msg 46408/46410：
    模型输出总结正文时误发 fs_write(path="工具写文件**")、
    fs_write(path="写入才算完成")——参数为正文片段且无 content 键，
    执行后 0 字节文件被真实创建，并渲染出误导性工具卡片）。
    缺 schema required 参数的调用必然失败或产生空写入，丢弃安全：
    模型下一步会重新正确调用。
    """
    calls = response.tool_calls
    if not calls:
        return
    kept = []
    for tc in calls:
        args = tc.get("arguments") or {}
        # v35: 写工具缺必需参数（如 fs_write 无 content）→ 必然失败/写空文件
        if any(k not in args for k in _WRITE_TOOL_REQUIRED_ARGS.get(tc.get("name"), ())):
            logger.warning(
                "[agent] 丢弃退化工具调用 %s(args=%r) —— 缺少必需参数 %s，"
                "疑似模型把正文片段误发成工具调用",
                tc.get("name"), str(args)[:80],
                _WRITE_TOOL_REQUIRED_ARGS.get(tc.get("name"), ()),
            )
            continue
        path = args.get("path")
        if (tc.get("name") in _READ_PATH_TOOLS
                and isinstance(path, str)
                and len(path) >= 16
                and response.content and path in response.content
                and "/" not in path and "\\" not in path
                and not _PATH_EXT_RE.search(path)
                and re.search(r"\s", path)
                and re.search(r"[\u4e00-\u9fff]", path)):
            logger.warning(
                "[agent] 丢弃退化工具调用 %s(path=%r) —— 参数为同响应正文逐字片段",
                tc.get("name"), path[:60],
            )
            continue
        kept.append(tc)
    response.tool_calls = kept


def _present_tool_output(text: object, *, tool_name: str, session_id: int, call_key: str) -> str:
    """工具结果进入模型上下文与落库的统一形态（plan-156-620）。

    此前：上下文里是「头尾各半 + 中间截断」，落库是「只取开头、无标记」——下一轮从库里重建的
    历史与本轮模型看到的不一致；被截掉的中间部分也没有任何办法取回。
    现在：两处用同一份文本；超出预算时完整输出落盘，结果里写明总字数与 read_attachment 续读方式。

    plan-522-2209：预算解析与呈现规则收口到 output_paging（budget_for_tool / present_for_model），
    历史重建路径调用同一个函数，避免两处口径再次分叉。
    """
    from app.orchestration.output_paging import present_for_model

    return present_for_model(
        str(text or ""), tool_name=tool_name, session_id=session_id,
        tag=f"{tool_name}-{call_key or 'call'}",
    )


# v33: 上下文溢出错误识别（对齐 deepseek-harness CONTEXT_WINDOW_EXCEEDED_CODE）。
# 只有真正超出上下文窗口的错误才值得走紧急压缩（context-overflow）；429/503/
# 连接失败等瞬时故障压缩无济于事，且会造成"低占用异常压缩"与"压缩后 AI 中断"。
_CONTEXT_OVERFLOW_MARKERS = (
    "context_length", "context length", "context_window", "context window",
    "maximum context", "max context", "too long for context",
    "token limit", "maximum tokens", "max tokens", "too many tokens",
    "token count exceeds", "prompt is too long", "request too large",
    "context_length_exceeded", "上下文长度", "上下文窗口",
    "超出上下文", "上下文超出", "上下文长度超出",
)


def _is_context_overflow_error(err_msg: str) -> bool:
    """判断模型调用错误是否为上下文溢出类。

    供异常恢复分支决策：溢出错误 → 紧急压缩后重试；其他错误（瞬时网关故障）
    不压缩直接重试，避免在低占用时产生异常压缩块并拖垮 turn。
    """
    if not err_msg:
        return False
    lowered = err_msg.lower()
    return any(marker in lowered for marker in _CONTEXT_OVERFLOW_MARKERS)


# v19: 部分网关把思考内容以 <thinking>…</thinking> 标签混入正文文本，
# 落库/广播前剥离，思考部分并入 thinking 消息（ThinkingBlock 展示），正文只保留干净文本。
# v27: 兼容未闭合/嵌套标签（gpt-5.6-luna 等模型只输出 <thinking> 前缀或嵌套复用标签），
# 不再要求标签闭合；<thinking> 到文本末尾的截断内容同样视为思考块。
_INLINE_THINKING_TAG_RE = re.compile(r"<(?:/?)(?:thinking|thought)>", re.IGNORECASE)
_INLINE_THINKING_TAGS = ("<thinking>", "<thought>", "</thinking>", "</thought>")


def _is_substantive_thinking(text: str | None) -> bool:
    """思考内容是否含有实质文字（plan-20261023-thinking-blank）。

    网关常用纯空白 reasoning 当占位（实测单个空格）；这类内容一旦被当有效值
    落库或广播，前端就会出现「思考过程 持续了几秒」+ 展开后一片空白的块。
    统一按 strip 后是否为空判定，调用点不再各自写 `if text:`。
    """
    return bool((text or "").strip())


def _split_inline_thinking(text: str) -> tuple[str, str]:
    """剥离正文中的内联思考标签，返回 (干净正文, 思考内容)。

    按标签扫描而非正则整块匹配：未闭合的 `<thinking>…`（截断到文本末尾）、
    嵌套 open 标签（按多个连续思考段拼接）、块外的孤立闭合标签均能正确处理。
    """
    if not text:
        return "", ""
    matches = list(_INLINE_THINKING_TAG_RE.finditer(text))
    if not matches:
        return text, ""
    clean_parts: list[str] = []
    think_parts: list[str] = []
    in_think = False
    pos = 0
    for m in matches:
        tag = m.group(0)
        closing = tag.startswith("</")
        if in_think:
            think_parts.append(text[pos:m.start()])
            if closing:
                in_think = False
        else:
            clean_parts.append(text[pos:m.start()])
            if not closing:
                in_think = True
        pos = m.end()
    if in_think:
        think_parts.append(text[pos:])
    else:
        clean_parts.append(text[pos:])
    return "".join(clean_parts).strip(), "\n".join(p.strip() for p in think_parts if p.strip())


class _InlineThinkingStreamSplitter:
    """流式剥离正文中的内联思考标签，标签可跨 chunk 拆分。

    部分模型把思考内容直接写进 content（带 <thinking> 标签），若原样透传，
    前端流式过程中会实时看到思考文本。feed(delta) 实时剥离：完整标签块转
    thinking 增量、块外文本透传为 content 增量；未闭合的思考块在 flush()
    时兜底转为 thinking。剥离结果仅用于实时广播，最终落库仍由
    _split_inline_thinking 对全量内容兜底（幂等，避免重复计入）。
    """

    def __init__(self) -> None:
        self._buf = ""
        self._in_think = False
        self._think_parts: list[str] = []

    def _tag_prefix_len(self) -> int:
        """buf 末尾最长的可作为某标签前缀的长度（0=无），避免半截标签被误发。"""
        for ln in range(len(self._buf), 0, -1):
            tail = self._buf[-ln:]
            if any(t.startswith(tail) for t in _INLINE_THINKING_TAGS):
                return ln
        return 0

    def feed(self, delta: str) -> tuple[str, str]:
        """输入一段 content 增量，返回 (content 增量, thinking 增量)。"""
        self._buf += delta
        content_parts: list[str] = []
        think_out: list[str] = []
        while self._buf:
            m = _INLINE_THINKING_TAG_RE.search(self._buf)
            if m is None:
                # 无完整标签：非标签前缀的文本立即输出，可能的半截标签留在缓冲等下一段
                keep = self._tag_prefix_len()
                emit, self._buf = (
                    (self._buf[:-keep], self._buf[-keep:])
                    if keep else (self._buf, "")
                )
                if self._in_think:
                    self._think_parts.append(emit)
                else:
                    content_parts.append(emit)
                break
            tag = m.group(0)
            closing = tag.startswith("</")
            if self._in_think:
                self._think_parts.append(self._buf[: m.start()])
                if closing:
                    self._in_think = False
                    think_out.append("".join(self._think_parts))
                    self._think_parts = []
            else:
                content_parts.append(self._buf[: m.start()])
                if not closing:
                    self._in_think = True
            self._buf = self._buf[m.end():]
        return "".join(content_parts), "".join(think_out)

    def flush(self) -> tuple[str, str]:
        """流结束调用；未闭合思考块转为 thinking，半截标签前缀丢弃。"""
        if self._in_think:
            think = "".join(self._think_parts)
            self._in_think = False
            self._think_parts = []
            return "", think
        self._buf = ""
        return "", ""
