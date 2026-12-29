"""流式调用、取消与消息广播。"""
import asyncio
import logging
import time

logger = logging.getLogger("app.orchestration.agent_loop")


def _is_stream_timeout(exc: Exception) -> bool:
    """判断流式调用异常是否为空闲/分块超时（ta3 ReadTimeout、openai chunk timeout）。

    ta3 把 httpx.ReadTimeout 转成 RuntimeError("模型请求超时：ReadTimeout")，
    openai_compatible 转成 RuntimeError("model gateway error: stream chunk timeout")，
    消息/类型均含超时关键字；asyncio.TimeoutError 直接命中 isinstance。
    """
    if isinstance(exc, TimeoutError):
        return True
    name = type(exc).__name__.lower()
    msg = str(exc).lower()
    return "timeout" in name or "timeout" in msg or "超时" in msg


def _response_failure_reason(response, has_progress: bool = False) -> tuple[str, bool] | None:
    """模型响应健康检查：返回 (用户可见原因, 是否致命) 或 None（健康）。

    v28: 空响应（无 content/thinking/tool_calls）与输出截断/超时中断不再静默完成。
    fatal=True：turn 必须终止并标记失败（空响应）；fatal=False：提示后继续
    （超时但有部分内容、max_tokens/length 截断——部分内容仍落库展示）。
    v31 (plan-89): 对齐 zcode/AI SDK 语义——本 turn 已有工具产出（has_progress）
    时，finish_reason=stop 的空响应是模型"任务已完成、主动结束对话"的正常信号，
    视为健康直接结束，不触发重试/报错（任务完成后误报"模型返回空响应"的根因）。
    v966: 上述豁免仅适用于"网关已下发数据帧"的应答。若 provider 报告零帧
    （frames_received == 0，如 ta3 网关 HTTP 200 空流/仅 [DONE]），说明请求期间
    网络卡顿或服务器处理超时——模型根本没有应答，不能判定为"结束"，
    必须 fatal 走多次重试（与访问异常重试一致），否则任务会静默中断。
    frames_received=None（provider 未提供信号）时保持旧逻辑不变。
    v967: "仅思考无正文"（thinking 有实质推理内容、content 为空、无 tool_calls、
    finish=stop）不再视为健康结束。真正"任务完成主动结束"会产出最终正文；只有思考
    说明推理结束后流被截断或输出预算被思考吃光，用户什么都没拿到。
    纳入 fatal → 按统一重试计划重试（重试带 effort 降档，通常可恢复），穷尽后由
    调用方显式提示异常，不做"把思考提升为正文"的兜底。>10 字符的门槛用于与上方
    "残缺思考片段"判据互斥。
    v968: 撤销 v31 的 has_progress 豁免——实测网关截断输出流时（HTTP 200 但无
    content/thinking/tool_calls、无 usage），只要本 turn 执行过工具就会被判
    "任务完成、主动结束"，turn 静默收尾：用户视角是"回了几句话后无故中断"，
    既无报错也无重试。真正"任务完成主动结束"必然产出最终正文，完全空响应几乎
    只来自流截断；一律纳入 fatal 走统一重试计划（次数即间隔序列长度），
    重试穷尽后由调用方显式报错。
    """
    finish = response.finish_reason or "stop"

    # 畸形流检测：网关声明 finish_reason=tool_calls 但工具调用为空，或流截断只返回极短思考
    if finish == "tool_calls" and not response.tool_calls:
        return "网关响应异常 (finish_reason=tool_calls 但无工具调用数据，流丢帧)", True

    if not response.content and not response.tool_calls and response.thinking and len(response.thinking.strip()) <= 10:
        return "网关流式输出异常截断 (仅返回残缺思考片段)", True

    # v967: 仅思考无正文——有实质推理产出，却没有任何正文/工具调用且 finish=stop。
    # 这不是"任务完成主动结束"（那会给出最终正文），多为推理阶段结束后网关截断 SSE
    # 或输出预算被思考吃光。此前该形态漏过上方两条判据（全空分支要求 thinking 为空），
    # 落到函数末尾被判健康，表现为"会话突然中断且无报错"。现纳入 fatal，走统一重试计划。
    if (finish == "stop" and not response.content and not response.tool_calls
            and response.thinking and len(response.thinking.strip()) > 10):
        return "模型仅生成思考未输出正文 (finish_reason=stop)，任务可能未完成", True

    if not response.content and not response.thinking and not response.tool_calls:
        # v966: 零帧断流优先判定（即使 finish=stop/有产出）——网关未应答即异常
        if response.frames_received == 0:
            return (
                "模型长时间未返回任何数据（网关断流或网络异常），任务未完成",
                True,
            )
        if finish in ("timeout", "thinking_timeout"):
            return ("模型思考超时，未生成任何内容" if finish == "thinking_timeout"
                    else "模型响应因网关空闲超时中断，未生成任何内容"), True
        # v968: 撤销 v31 的 has_progress 豁免（原语义：本 turn 已有工具产出时，
        # stop 空响应 = 模型"任务完成、主动结束"→ 健康）。实测该响应无
        # content/thinking/tool_calls 且无 usage，是网关截断输出流的特征——被
        # 静默当"任务完成"后，用户看到"回了几句话后无故中断"（无报错、无重试）。
        if finish == "stop" and has_progress:
            return (
                "模型返回空响应 (finish_reason=stop)，未生成内容或工具调用；"
                "本 turn 已有执行产出，疑似网关截断输出流，任务未完成",
                True,
            )
        return f"模型返回空响应 (finish_reason={finish})，未生成内容或工具调用", True
    # plan-20261020-retry-cred-perf R2: 超时/思考超时且**无正文、无工具调用**一律致命——
    # 即使已经有思考内容。长思考模型的典型断流形态就是“思考完、正文一个字符没出”，
    # 旧逻辑此时 `return …, False` → 不重试、turn 静默收尾，用户什么都拿不到。
    # 带正文的部分输出仍保留并提示（非致命），避免重试后 UI 文字重复。
    if finish in ("timeout", "thinking_timeout") and not response.content and not response.tool_calls:
        return ("模型思考超时，未生成任何内容" if finish == "thinking_timeout"
                else "模型响应因网关空闲超时中断，未生成任何内容"), True
    if finish == "timeout":
        return "响应因网关空闲超时中断，以上为已生成的部分内容", False
    if finish in ("max_tokens", "length"):
        if response.tool_calls:
            return None  # 已有工具调用，截断不影响本轮动作
        if not response.content:
            # v45: 截断且零正文——推理模型的 thinking 先耗尽了输出预算（实测 finish=length、
            # content_len=0）。旧逻辑判非致命→只提示不重试，用户看到"输出达到 token 上限"后任务中断。
            # 改为致命，交给统一重试计划（默认 10/20/30 秒）重试，通常可恢复。
            return "输出达到 token 上限且未生成正文（推理可能已耗尽输出预算）", True
        return "输出达到 token 上限，可能不完整", False
    return None


async def _anext_with_cancel(stream, cancel_event: asyncio.Event | None):
    """逐项拉取流式事件；等待下一个事件期间可被 cancel_event 即时中断（问题5）。

    原实现 `async for event in provider.stream_structured(request)` 只在拿到事件后检查
    cancel_event——等待下一个 chunk（LLM 长思考/网关排队/网络空闲）期间取消不可达，
    停止要等一个 chunk 或 idle 超时。此处用 asyncio.wait 把「取下一事件」与
    cancel_event.wait() 竞速，cancel 命中即中断迭代（循环正常结束，由调用方根据
    cancel_event.is_set() 判定走 cancelled 收尾）。
    取消未完成的取事件任务会让底层 httpx 流在 CancelledError 时关闭连接。
    """
    it = stream.__aiter__()
    while True:
        if cancel_event is not None and cancel_event.is_set():
            return
        next_task = asyncio.ensure_future(it.__anext__())
        cancel_task = asyncio.ensure_future(cancel_event.wait()) if cancel_event is not None else None
        try:
            wait_tasks = [t for t in (next_task, cancel_task) if t is not None]
            done, _ = await asyncio.wait(wait_tasks, return_when=asyncio.FIRST_COMPLETED)
            if cancel_task is not None and cancel_task in done:
                return
            yield next_task.result()
        except StopAsyncIteration:
            return
        finally:
            if cancel_task is not None and not cancel_task.done():
                cancel_task.cancel()
            # Outer cancellation while awaiting asyncio.wait otherwise
            # leaves the HTTP read alive until the provider's own timeout.
            if not next_task.done():
                next_task.cancel()
                await asyncio.gather(next_task, return_exceptions=True)
            elif not next_task.cancelled():
                next_task.exception()


async def _chat_with_cancel(provider, request, cancel_event: asyncio.Event | None):
    """非流式调用 provider.chat，等待期间可被 cancel_event 即时中断（问题5）。

    中断返回 None（调用方据此走 cancelled 收尾）；正常返回 ChatResponse。
    """
    if cancel_event is None:
        return await provider.chat(request)
    chat_task = asyncio.ensure_future(provider.chat(request))
    cancel_task = asyncio.ensure_future(cancel_event.wait())
    try:
        done, _ = await asyncio.wait({chat_task, cancel_task}, return_when=asyncio.FIRST_COMPLETED)
        if cancel_task in done:
            chat_task.cancel()
            try:
                await chat_task
            except BaseException:
                pass
            return None
        return chat_task.result()
    finally:
        if not cancel_task.done():
            cancel_task.cancel()


def _opening_language_mismatch(text: str, expected: str) -> bool:
    """开头已能判定、且与目标语言不同时返回 True。信号不足不算不符。"""
    if expected not in ("zh", "en"):
        return False
    from app.orchestration.prompts.language import detect_reply_language
    detected = detect_reply_language(text[:240])
    return detected not in ("auto", expected)


async def _stream_chat_and_broadcast(provider, request, *, session_id, turn_id, agent_id, agent_name,
                                     cancel_event: asyncio.Event | None = None,
                                     thread_id: int | None = None,
                                     reply_language: str = "auto"):
    """流式调用 provider，实时广播 thinking/content delta。

    v6.4: 支持 cancel_event —— 流式输出中检测到中断信号时立即终止，返回已收到的部分内容。
    v19: 事件 payload 携带 thread_id（子代理线程），前端据此将子代理流式内容分桶到右面板，
    不再混入主消息流；流式结束后统一剥离正文中的内联 <thinking> 标签。
    v28: 空闲/分块超时不再回退非流式，保留已收到的部分内容并以 finish_reason="timeout" 结束
    （长思考模型 30s 硬编码断流问题的修复点）。
    """
    from .agent_loop import (
        _InlineThinkingStreamSplitter, _is_substantive_thinking, _split_inline_thinking, broadcast,
        strip_context_marker,
    )

    from app.models.schemas import ChatResponse, Usage as UsageModel
    from app.orchestration.history_sequence import HistorySequenceError, structure_diagnostic
    from app.orchestration.history_sequence import prompt_route_context, request_diagnostic_context
    logger.info("[context-request] session=%s turn=%s message=%s provider=%s structure=%s",
                session_id, turn_id, request.message_id, getattr(provider, "name", "unknown"),
                structure_diagnostic(request.messages, protocol=getattr(provider, "name", "unknown")))
    full_content = ""
    full_thinking = ""
    signed_thinking = None
    tool_calls = []
    finish_reason = "stop"
    usage = UsageModel()
    _cancelled = False
    # v966: provider 报告的数据帧数（None=未提供信号，如非流式回退/其他 provider）
    frames_received: int | None = None
    # v27: 流式实时剥离正文内联思考标签——否则前端流式过程中会看到 <thinking> 原文。
    # 最终全量内容仍由下方 _split_inline_thinking 兜底（幂等），保证不重复计入。
    _splitter = _InlineThinkingStreamSplitter()
    _held = ""
    _released = False
    # plan-20261021-usage-update：计时。start = 开始等待首个事件（请求即将发出）；
    # Provider 在首个真实输出帧（含纯工具调用）写 request.timing["first"]；
    # 没接入的 Provider 以首个 thinking / content 事件到达时刻兜底；done 事件到达即流结束。
    _t_req = time.monotonic()
    request.timing = {"start": _t_req}
    _t_first_evt: float | None = None
    _t_end: float | None = None
    route_context = prompt_route_context.set((
        thread_id, getattr(provider, "provider_row_id", None), getattr(provider, "credential_row_id", None),
    ))
    diagnostic_context = request_diagnostic_context.set({
        "session_id": session_id, "turn_id": turn_id, "message_id": request.message_id,
        "provider": getattr(provider, "name", "unknown"),
        "compaction_ids": [m.checkpoint_id for m in request.messages if m.checkpoint_id],
    })
    try:
        async for event in _anext_with_cancel(provider.stream_structured(request), cancel_event):
            # v6.4: 流式输出中检查中断信号，立即停止（竞速后为幂等兜底）
            if cancel_event and cancel_event.is_set():
                logger.warning("[agent] turn=%s 流式输出中收到中断信号，停止接收", turn_id)
                _cancelled = True
                finish_reason = "cancelled"
                break
            if _t_first_evt is None and event["type"] in ("thinking", "content") and event.get("delta"):
                _t_first_evt = time.monotonic()
            if event["type"] == "thinking":
                delta = strip_context_marker(event.get("delta") or "")
                if not delta:
                    continue
                full_thinking += delta
                await broadcast(session_id, {
                    "event": "thinking.delta",
                    "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": delta,
                                "thread_id": thread_id},
                })
            elif event["type"] == "content":
                delta = strip_context_marker(event.get("delta") or "")
                if not delta:
                    continue
                _c, _t = _splitter.feed(delta)
                # 思考块在正文前广播：标签块总是先于其后正文闭合
                if _t:
                    await broadcast(session_id, {
                        "event": "thinking.delta",
                        "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": _t,
                                    "thread_id": thread_id},
                    })
                if _c:
                    if not _released and reply_language in ("zh", "en") and not request.tools:
                        _held += _c
                        if len(_held) < 80 and not _opening_language_mismatch(_held, reply_language):
                            continue
                        if _opening_language_mismatch(_held, reply_language):
                            continue  # 留待 done 事件确认没有工具调用后决定是否重试
                        _c = _held
                        _held = ""
                        _released = True
                    elif _held and not _released:
                        _c = _held + _c
                        _held = ""
                        _released = True
                    full_content += _c
                    await broadcast(session_id, {
                        "event": "token.delta",
                        "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": _c,
                                    "thread_id": thread_id},
                    })
            elif event["type"] == "done":
                _t_end = time.monotonic()
                _c, _t = _splitter.flush()
                if _t:
                    await broadcast(session_id, {
                        "event": "thinking.delta",
                        "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": _t,
                                    "thread_id": thread_id},
                    })
                if _c:
                    _held += _c
                # plan-20261127-1：回显的标记也可能单独出现在结束帧，先清理再判断有效内容。
                event_content = strip_context_marker(event.get("content") or "")
                # plan-20261023-thinking-blank：正文与思考同理——结束帧的 content 只有含实质文字时才覆盖
                # 流式累积值。网关截断 / 重试后常回一两个空白字符当占位，`or` 会把它当有效值，
                # 把已经广播给用户的正文覆盖成空白（消息流里正文凭空消失）。
                if event_content.strip():
                    full_content = event_content
                elif not full_content:
                    full_content = _held
                # plan-20261023-thinking-blank：结束帧的 thinking 只有含实质内容时才覆盖流式累积值。
                # 网关在重试 / 降档后常回一个纯空白 reasoning（如单个空格）当占位；旧写法用
                # `or` 判定，空白是非空字符串 → 被当成有效值，把已经广播给用户的完整思考覆盖掉。
                # 用户看到的过程就是「思考中 ticker 有内容，思考结束后展开一片空白」，落库同样只剩空格。
                _done_thinking = strip_context_marker(event.get("thinking") or "")
                if _is_substantive_thinking(_done_thinking):
                    full_thinking = _done_thinking
                signed_thinking = event.get("thinking_blocks")
                tool_calls = event.get("tool_calls", [])
                finish_reason = event.get("finish_reason", "stop")
                usage = event.get("usage", UsageModel())
                frames_received = event.get("frames")
                if not tool_calls:
                    if event_content.strip():
                        full_content = event_content
                    elif not full_content:
                        full_content = _held
                    if _opening_language_mismatch(full_content, reply_language):
                        return ChatResponse(
                            content=None,
                            thinking=(full_thinking if _is_substantive_thinking(full_thinking) else None),
                            finish_reason="language_mismatch", usage=usage,
                        )
                    # 增量此前均被缓冲；此时发送完整正文一次，不重复追加。
                    if full_content:
                        await broadcast(session_id, {
                            "event": "token.delta",
                            "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": full_content,
                                        "thread_id": thread_id},
                        })
                elif _held:
                    # 工具调用步骤的说明文字保留原有行为，不用最终回复语言门闩。
                    full_content = full_content or _held
                    await broadcast(session_id, {
                        "event": "token.delta",
                        "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": _held,
                                    "thread_id": thread_id},
                    })
                _held = ""
                _released = True
                break
        # 问题5: 若中断发生在「等待下一事件」窗口（_anext_with_cancel 正常结束迭代而非 break），
        # 循环退出时 cancel_event 已置位——此处统一判定，保证走 cancelled 收尾
        if not _cancelled and cancel_event is not None and cancel_event.is_set():
            _cancelled = True
            finish_reason = "cancelled"
    except Exception as e:
        if isinstance(e, HistorySequenceError):
            raise
        from app.orchestration.history_sequence import record_upstream_error
        record_upstream_error(e)
        if _cancelled:
            pass  # 中断导致的异常，忽略
        elif _is_stream_timeout(e):
            # v28: 长思考模型（kimi-k3/grok-4.6）SSE 空闲超时——保留已收到的
            # 部分内容直接结束，不再回退非流式（同一超时限制下必然再等一个周期）。
            _c, _t = _splitter.flush()
            if _t:
                full_thinking = (full_thinking + "\n" + _t).strip() if full_thinking else _t
            if _c:
                full_content += _c
            finish_reason = "timeout"
            logger.warning(
                "[agent] turn=%s 流式调用超时(%s:%s)，保留部分内容 thinking=%d content=%d",
                turn_id, type(e).__name__, str(e)[:120], len(full_thinking), len(full_content),
            )
        else:
            # plan-20261112-retry-policy-1：流式失败后的非流式补发同样是一次额外调用，
            # 必须交给共享重试预算，不能在关闭重试时仍然自动补发。
            logger.warning("[agent] turn=%s 流式调用失败，交给统一重试: %s",
                           turn_id, str(e)[:160])
            raise
    finally:
        request_diagnostic_context.reset(diagnostic_context)
        prompt_route_context.reset(route_context)

    # v19: 剥离正文中的内联思考标签（部分网关把思考写进 content）
    # 超时、取消或流异常若发生在 done 前，尚未释放的开头也必须保留；
    # 结束态不再重试，以免丢失已经生成的部分内容。
    if _held and not _released:
        full_content = full_content or _held
        if not _cancelled and finish_reason not in ("timeout", "cancelled"):
            await broadcast(session_id, {
                "event": "token.delta",
                "payload": {"agent_id": agent_id, "turn_id": turn_id, "delta": _held,
                            "thread_id": thread_id},
            })
    if full_content:
        _clean, _inline_think = _split_inline_thinking(full_content)
        if _inline_think:
            full_thinking = (full_thinking + "\n" + _inline_think).strip() if full_thinking else _inline_think
            full_content = _clean

    # plan-20261023-thinking-blank：纯空白思考不广播——前端收到 full_text 后会把它当成落库文本，
    # 覆盖掉流式累积的真实内容，思考块随即变成空白。
    if _is_substantive_thinking(full_thinking):
        await broadcast(session_id, {
            "event": "thinking.done",
            "payload": {"agent_id": agent_id, "turn_id": turn_id, "full_text": full_thinking,
                        "thread_id": thread_id},
        })
    if full_content.strip():
        await broadcast(session_id, {
            "event": "token.done",
            "payload": {"agent_id": agent_id, "turn_id": turn_id, "full_text": full_content,
                        "thread_id": thread_id},
        })
    # plan-20261021-usage-update：只有「流正常走到 done」才产生实测计时；取消 / 超时 / 异常回退
    # 非流式的响应没有可信的首字与结束时刻，交给用量页按时间戳估算。
    _first_ms: int | None = None
    _gen_ms: int | None = None
    _t_first = (request.timing or {}).get("first") or _t_first_evt
    if _t_first is not None and _t_end is not None and not _cancelled:
        _first_ms = max(0, int((_t_first - _t_req) * 1000))
        _gen_ms = max(0, int((_t_end - _t_first) * 1000))
    return ChatResponse(
        # plan-20261023-thinking-blank：正文与思考同一口径——只有含实质文字才作为有效内容返回。
        # 网关的空白占位一旦当正文返回，上游会落库成一条看不见内容的消息。
        content=(full_content if full_content.strip() else None),
        # plan-20261023-thinking-blank：只含空白的思考等同于没有思考——返回 None 后上游不会落库，
        # 也不会再生成一个展开后空白的思考块（历史库里的空格记录由前端时间线统一跳过）。
        thinking=(full_thinking if _is_substantive_thinking(full_thinking) else None),
        thinking_blocks=signed_thinking,
        tool_calls=tool_calls, finish_reason=finish_reason, usage=usage,
        frames_received=frames_received,
        first_token_ms=_first_ms, gen_ms=_gen_ms,
    )
