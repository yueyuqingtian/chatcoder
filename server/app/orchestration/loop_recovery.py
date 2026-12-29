"""单步流式调用、错误分类与现有重试策略。"""
import logging
from app.core.enums import MsgType
from app.models.schemas import ChatMessage
from app.orchestration.call_recovery import (
    Failure as CallFailure, RecoveryCancelled, RetryBudget, classify_failure, recover_model_call,
)
from .loop_frame import AgentOutput, LoopScope, LoopState, StepRequest
from app.orchestration.compaction import ensure_tool_pairing, normalize_tool_sequence, repair_tool_call_ids

logger = logging.getLogger("app.orchestration.agent_loop")


async def request_step(scope: LoopScope, state: LoopState, step: int, prepared: StepRequest):
    """发送当前请求。取消或失败直接返回最终输出，修复后的消息与窗口留给记账。"""
    from .agent_loop import (
        _broadcast_turn_status, _compact_persistent_or_fallback, _emit_agent_msg, _is_context_overflow_error,
        _is_transient_failure_text, _report_credential, _response_failure_reason, _retry_exhausted_text,
        _retry_plan, _retry_stream_call, _split_inline_thinking, _stream_chat_and_broadcast,
        _wait_retry_interval, settings,
    )

    _retry_budget = RetryBudget(_retry_plan())
    _state = {"provider": state.provider}

    async def _record_failed_attempt(failed_provider, failure: CallFailure) -> None:
        if not failure.counted or (scope.cancel_event and scope.cancel_event.is_set()):
            return
        cid = getattr(failed_provider, "credential_row_id", None)
        if cid is not None:
            state.failed_creds.add(cid)
        await _report_credential(scope.db, failed_provider, failure, state.ok_reported,
                                 allow_cooldown=_retry_budget.exhausted)

    async def _retry_outcome(_attempt, _response, failure):
        if failure is not None:
            await _record_failed_attempt(_state["provider"], failure)

    def _retry_health(resp):
        failure = _response_failure_reason(resp, state.tools.executed)
        if failure is not None and failure[1]:
            return classify_failure(failure[0])
        return None

    try:
        response = await _stream_chat_and_broadcast(
            state.provider, prepared.request,
            session_id=scope.session_id, turn_id=scope.turn_id,
            agent_id=scope.agent_id, agent_name=scope.agent_name,
            cancel_event=scope.cancel_event,
            thread_id=scope.thread_id,
            reply_language=scope.reply_language,
        )
        if response.finish_reason == "language_mismatch" and scope.reply_language in ("zh", "en"):
            from app.orchestration.prompts import build_language_reminder
            prepared.request.messages = [*prepared.request.messages, ChatMessage(
                role="system",
                content=build_language_reminder(scope.reply_language, source=scope.reply_language_source)
                + " 上一次正文开头语言不符，尚未展示给用户。请从头用目标语言重写。",
            )]
            response = await _stream_chat_and_broadcast(
                state.provider, prepared.request,
                session_id=scope.session_id, turn_id=scope.turn_id,
                agent_id=scope.agent_id, agent_name=scope.agent_name,
                cancel_event=scope.cancel_event,
                thread_id=scope.thread_id,
                reply_language="auto",
            )
        # v19: 兜底剥离内联思考标签（流式路径已剥离则为 no-op）
        if response.content:
            _c, _t = _split_inline_thinking(response.content)
            if _t:
                response.content = _c or None
                response.thinking = (response.thinking + "\n" + _t).strip() if response.thinking else _t
        # v6.4: 流式调用被用户中断 → 立即退出循环
        if scope.cancel_event and scope.cancel_event.is_set():
            logger.warning("[agent] turn=%s 流式调用后检测到中断信号，退出循环", scope.turn_id)
            state.final_text = response.content or ""
            if state.final_text:
                await _emit_agent_msg(scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                                      agent_id=scope.agent_id, agent_name=scope.agent_name,
                                      msg_type=MsgType.TEXT,
                                      content={"text": state.final_text, "agent_name": scope.agent_name})
            return AgentOutput(kind="cancelled", error="任务被用户中断")
        # v28: 模型响应健康检查——空响应/超时中断/输出截断必须对用户可见，
        # 不再静默结束 turn（修复"突然停止且无报错"）。
        _failure = _response_failure_reason(response, state.tools.executed)
        if _failure is not None:
            _reason, _fatal = _failure
            logger.warning("[agent] turn=%s 模型响应异常: %s", scope.turn_id, _reason)
            # v29 (plan-78): 空响应/思考超时中断多为瞬时故障——kimi-k3 等长思考
            # 模型思考阶段被网关提前终结 SSE 流（无任何产出帧）。旧逻辑直接 fatal
            # 杀死整个 turn，表现为"经常中断报错"。改为按降档序列自动重试：
            # 每次降低思考档位（默认 high→low→关闭），提高拿到内容/工具调用的概率。
            # v45: 统一异常重试——任何 fatal 响应（空响应/超时中断/零帧断流）
            # 都按配置的重试计划（默认 10/20/30 秒）依次重试，穷尽后才停止并显示报错。
            # 重试时按降档序列降低思考强度（effort），提高拿到有效响应的概率。
            # R7: 空响应/断流也是凭据失败——记一次并换下一个 Key（旧逻辑只在异常路径记账）
            if _fatal:
                await _record_failed_attempt(state.provider, classify_failure(_reason))
            _retry_waits = _retry_budget.intervals
            if _fatal and _retry_waits:
                _efforts = settings.agent_empty_retry_effort_list

                try:
                    _rec = await recover_model_call(
                        call=lambda _att: _retry_stream_call(
                            db=scope.db, model=scope.model, state=_state,
                            api_messages=prepared.api_messages, tool_schemas=scope.tool_schemas,
                            session_id=scope.session_id, turn_id=scope.turn_id, step=step,
                            agent_id=scope.agent_id, agent_name=scope.agent_name,
                            thread_id=scope.thread_id, cancel_event=scope.cancel_event,
                            reasoning_effort=scope.reasoning_effort, thinking=scope.thinking_flag,
                            workspace=scope.workspace, effort=_att.effort,
                            failed_creds=state.failed_creds, multimodal=scope.multimodal,
                        ),
                        check=_retry_health,
                        intervals=_retry_waits,
                        wait=lambda _s: _wait_retry_interval(scope.cancel_event, _s),
                        cancelled=lambda: bool(scope.cancel_event and scope.cancel_event.is_set()),
                        efforts=_efforts,
                        budget=_retry_budget,
                        on_status=lambda _t: _broadcast_turn_status(
                            scope.session_id, scope.turn_id, scope.thread_id, _t),
                        on_outcome=_retry_outcome,
                    )
                except RecoveryCancelled:
                    logger.warning(
                        "[agent] turn=%s 响应异常重试期间收到中断信号，停止重试（原始原因：%s）",
                        scope.turn_id, _reason,
                    )
                    return AgentOutput(kind="cancelled", error="任务被用户中断")
                state.provider = _state["provider"]
                if _rec.ok:
                    response = _rec.response
                    _failure = None
                    logger.info("[agent] turn=%s step=%s 响应异常重试成功 (attempts=%d)",
                                scope.turn_id, step, _rec.attempts)
                    # v35: 重试成功 → 状态行切换为恢复提示（流式 delta 到达后前端自动清除）
                    await _broadcast_turn_status(
                        scope.session_id, scope.turn_id, scope.thread_id, "已恢复正常，继续执行…",
                    )
                elif _rec.failure is not None and _rec.failure.is_client:
                    # 重试途中变成请求内容问题（上下文溢出等）：交回外层修复后重试（R4）
                    logger.warning("[agent] turn=%s 重试期间转为请求内容问题: %s",
                                   scope.turn_id, _rec.failure.text[:200])
                    raise RuntimeError(_rec.failure.text)
                else:
                    if _rec.failure is not None:
                        _reason = _rec.failure.text
                    logger.warning("[agent] turn=%s step=%s 响应异常重试仍失败（attempts=%d）: %s",
                                   scope.turn_id, step, _rec.attempts, _reason)
            if _failure is not None:
                # v968: 按配置次数重试穷尽后报错——文案注明已重试次数，
                # 用户能明确知道系统已尽力（而非再次误以为"无故中断"）。
                _err_text = _reason
                if _fatal and _retry_waits:
                    _err_text = _retry_exhausted_text(
                        _reason, _retry_budget.attempts)
                # plan-365-1790: 致命响应终止前记录诊断字段——
                # 以 finish/frames/usage 三者组合区分「网关截断」与「模型真无输出」。
                logger.warning(
                    "[agent] turn=%s step=%s 响应异常终止 fatal=%s finish=%s frames=%s "
                    "usage=%s tool_calls=%d content_len=%d thinking_len=%d reason=%s",
                    scope.turn_id, step, _fatal, response.finish_reason,
                    response.frames_received, response.usage is not None,
                    len(response.tool_calls or []), len(response.content or ""),
                    len(response.thinking or ""), _reason,
                )
                await _emit_agent_msg(
                    scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                    agent_id=scope.agent_id, agent_name=scope.agent_name,
                    msg_type=MsgType.ERROR,
                    content={"text": _err_text, "agent_name": scope.agent_name},
                )
                if _fatal:
                    return AgentOutput(kind="error", error=_err_text,
                                       transient=_is_transient_failure_text(_reason),
                                       retry_handled=True)
    except Exception as api_err:
        from app.orchestration.history_sequence import HistorySequenceError
        if isinstance(api_err, HistorySequenceError):
            raise
        logger.warning("[agent] turn=%s 模型调用失败，尝试修复/压缩: %s", scope.turn_id, str(api_err)[:200])
        # 先兜底初始化：下方 except 分支会读它们，若在赋值前就抛异常不能变成 NameError
        _repair_waits = _retry_budget.intervals
        _rec = None
        try:
            _err_msg = str(api_err)
            # R7: 进入恢复流程前先记一次失败。client 类（溢出/function-call 400）
            # 不计入凭据健康、也不换 Key——修请求内容才有用。
            await _record_failed_attempt(state.provider, classify_failure(_err_msg))
            if _retry_budget.exhausted:
                raise api_err  # 未配置重试：交回外层按失败收尾
            # plan-20261112-retry-policy-1：修复/压缩后的调用继续消耗同一次失败的剩余预算。
            for _repair_round in range(1, 3):
                if _retry_budget.exhausted:
                    raise api_err
                _fc_400 = (
                    "Please ensure that function call" in _err_msg
                    or "called exactly once" in _err_msg
                    or "must be followed by tool" in _err_msg
                    or "role 'tool' must be a response" in _err_msg
                    or any(hint in _err_msg.lower() for hint in (
                        "unexpected tool_result", "unexpected tool_use_id", "tool_result blocks",
                        "must start with a user", "assistant prefill", "assistant message prefill",
                        "missing reasoning_content", "reasoning_content must be passed",
                    ))
                )
                if _fc_400:
                    if _repair_round > 1:
                        raise api_err
                    _before_repair = [m.model_dump() for m in prepared.api_messages]
                    from app.orchestration.compaction import (
                        build_api_copy as _build_api_fc,
                        ensure_tool_pairing as _ensure_pairing,
                        normalize_tool_sequence as _norm_fc,
                        repair_tool_call_ids as _repair_fc,
                    )
                    state.messages = _repair_fc(state.messages)
                    state.messages = _ensure_pairing(state.messages)
                    state.messages = _norm_fc(state.messages)
                    # v37: 重试发送前同样构建 api_messages 副本
                    prepared.api_messages = _build_api_fc(state.messages, scope.workspace, preserve_reasoning=True)
                    if scope.thread_id is None and scope.agent_kind == "main":
                        from app.orchestration.checkpoint_projection import load_checkpoints, project_checkpoints
                        from app.persistence.models.message import Session as _RepairSession
                        _repair_session = await scope.db.get(_RepairSession, scope.session_id)
                        if _repair_session is not None:
                            await scope.db.refresh(_repair_session)
                            _repair_ctx = _repair_session.shared_context or {}
                            state.messages = project_checkpoints(state.messages, await load_checkpoints(scope.db, _repair_ctx),
                                                           _repair_ctx.get("compacted_ids") or [])
                            prepared.api_messages = _build_api_fc(state.messages, scope.workspace, preserve_reasoning=True)
                    if [m.model_dump() for m in prepared.api_messages] == _before_repair:
                        raise api_err
                    logger.info("[agent] stage=structure_recovery turn=%s 请求已改变，使用剩余重试预算", scope.turn_id)
                elif _is_context_overflow_error(_err_msg):
                    # v33: 仅真正的上下文溢出才走紧急压缩（对齐 deepseek-harness：
                    # context-overflow 只对 provider 确认的溢出恢复触发）。
                    from app.orchestration.compaction import (
                        build_api_copy as _build_api_dc,
                    )
                    from app.orchestration.token_counter import get_agent_context_window
                    # v16: 与主循环同口径——实际调用模型的窗口
                    prepared.agent_window = await get_agent_context_window(scope.db, scope.agent, model_id=scope.model_id)
                    # v30: 溢出恢复优先落库式（保留最近6回合 + LLM 摘要 + 限次重试），
                    # 失败回退旧硬编码 emergency_compact。
                    # plan-560-2311 A2：带上线程身份，子代理不做落库式压缩
                    _cc_ovf, state.messages = await _compact_persistent_or_fallback(
                        scope.db, session_id=scope.session_id, provider=state.provider, agent_window=prepared.agent_window,
                        used_tokens=None, agent_id=scope.agent_id, agent_name=scope.agent_name,
                        turn_id=scope.turn_id, messages=state.messages, trigger="context-overflow",
                        reply_language=scope.reply_language,
                        thread_id=scope.thread_id, agent_kind=scope.agent_kind,
                        # plan-20261115-compact-tools：溢出恢复同口径计入 tools schema
                        tool_schemas=scope.tool_schemas,
                    )
                    # 紧急压缩后同样修复 id + 补齐配对 + 规范化工具消息序列，
                    # 防止孤立 tool / 夹层消息（plan-599-2520：缺 ensure 时
                    # normalize 会把缺结果的后续 tool 成批丢弃，压缩后首次请求即报错）
                    state.messages = repair_tool_call_ids(state.messages)
                    state.messages = ensure_tool_pairing(state.messages)
                    state.messages = normalize_tool_sequence(state.messages)
                    # R5: 与首次同一份 payload（含超长结果落盘保护、旧推理剥离）
                    prepared.api_messages = _build_api_dc(state.messages, scope.workspace, preserve_reasoning=True)
                    logger.info("[agent] turn=%s 上下文溢出已压缩，进入重试", scope.turn_id)
                elif classify_failure(_err_msg).is_client:
                    # plan-20261112-retry-policy-1：请求未能改变时，等待或换 Key 都不能修复确定性错误。
                    raise api_err
                else:
                    # v33: 429/503/连接/超时等瞬时故障——压缩无意义且会拖垮 turn
                    logger.warning(
                        "[agent] turn=%s step=%s 模型调用失败(非溢出，不压缩): %s",
                        scope.turn_id, step, _err_msg[:200],
                    )

                try:
                    _rec = await recover_model_call(
                        call=lambda _att: _retry_stream_call(
                            db=scope.db, model=scope.model, state=_state,
                            api_messages=prepared.api_messages, tool_schemas=scope.tool_schemas,
                            session_id=scope.session_id, turn_id=scope.turn_id, step=step,
                            agent_id=scope.agent_id, agent_name=scope.agent_name,
                            thread_id=scope.thread_id, cancel_event=scope.cancel_event,
                            reasoning_effort=scope.reasoning_effort, thinking=scope.thinking_flag,
                            workspace=scope.workspace, effort=_att.effort,
                            failed_creds=state.failed_creds, multimodal=scope.multimodal,
                        ),
                        check=_retry_health,
                        intervals=_repair_waits,
                        wait=lambda _s: _wait_retry_interval(scope.cancel_event, _s),
                        cancelled=lambda: bool(scope.cancel_event and scope.cancel_event.is_set()),
                        budget=_retry_budget,
                        on_status=lambda _t: _broadcast_turn_status(
                            scope.session_id, scope.turn_id, scope.thread_id, _t),
                        on_outcome=_retry_outcome,
                    )
                except RecoveryCancelled:
                    logger.warning(
                        "[agent] turn=%s 调用异常重试等待期间收到中断信号，停止重试（原始错误：%s）",
                        scope.turn_id, str(api_err)[:200],
                    )
                    return AgentOutput(kind="cancelled", error="任务被用户中断")
                state.provider = _state["provider"]
                if _rec.ok:
                    response = _rec.response
                    logger.info("[agent] turn=%s step=%s 模型调用恢复成功（attempts=%d）",
                                scope.turn_id, step, _rec.attempts)
                    # v35: 重试成功 → 清除重试状态（下一次流式 delta 或 turn 结束也会兜底清除）
                    await _broadcast_turn_status(scope.session_id, scope.turn_id, scope.thread_id, "")
                    break
                if (_rec.failure is not None and _rec.failure.is_client
                        and _repair_round < 2):
                    # 换 Key/等待都无效，属于请求内容问题：再修一次请求后重进引擎
                    _err_msg = _rec.failure.text
                    logger.warning(
                        "[agent] turn=%s 恢复失败仍属请求内容问题，重新修复后重试: %s",
                        scope.turn_id, _err_msg[:200])
                    continue
                raise api_err
            if _rec is None or not _rec.ok:
                raise api_err
            # 重试路径同样剥离内联思考标签
            if response.content:
                _c, _t = _split_inline_thinking(response.content)
                if _t:
                    response.content = _c or None
                    response.thinking = (response.thinking + "\n" + _t).strip() if response.thinking else _t
        except RecoveryCancelled:
            return AgentOutput(kind="cancelled", error="任务被用户中断")
        except Exception as retry_err:
            logger.error("[agent] turn=%s 紧急压缩重试失败: %s", scope.turn_id, retry_err)
            _last_failure = _retry_budget.failure
            _final_err = _retry_exhausted_text(
                (_last_failure.text if _last_failure else str(api_err))[:200],
                _retry_budget.attempts)
            await _emit_agent_msg(scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                                  agent_id=scope.agent_id, agent_name=scope.agent_name,
                                  msg_type=MsgType.ERROR,
                                  content={"text": f"模型调用失败: {_final_err}", "agent_name": scope.agent_name})
            return AgentOutput(kind="error", error=f"模型调用失败: {_final_err}",
                               transient=_is_transient_failure_text(_final_err),
                               retry_handled=True)
    return response
