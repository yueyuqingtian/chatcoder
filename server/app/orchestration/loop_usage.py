"""单步用量、进度回执与预算结束。"""
import logging
from app.core.enums import MsgType
from .loop_frame import LoopScope, LoopState, StepRequest

logger = logging.getLogger("app.orchestration.agent_loop")


async def account_step(scope: LoopScope, state: LoopState, step: int,
                       prepared: StepRequest, response) -> bool:
    """记录用量并广播进度；预算耗尽返回 False，不再派发该响应中的工具。"""
    from .agent_loop import (
        _desktop_obs_scene, _emit_agent_msg, _filter_degenerate_tool_calls, _is_substantive_thinking,
        _report_credential, broadcast, resolve_compact_thresholds, settings,
    )


    # plan-20261126-credential-retry：空响应也可能正常返回，须等响应通过检查才清零失败。
    if not (scope.cancel_event and scope.cancel_event.is_set()):
        state.failed_creds.clear()
        await _report_credential(scope.db, state.provider, ok_reported=state.ok_reported)

    # 诊断日志：每步模型输出摘要
    logger.info(
        "[agent] turn=%s step=%s finish=%s calls=%s content_len=%s",
        scope.turn_id, step, response.finish_reason,
        [tc.get("name") for tc in (response.tool_calls or [])],
        len(response.content or ""),
    )

    # v34: 过滤退化工具调用（参数=正文逐字片段的只读调用），防止误导性工具卡片
    _filter_degenerate_tool_calls(response)

    # v6.5: token 统计与广播 -- 网关可能不返回 usage（stream 末尾无 usage chunk），
    # 此时用 estimate_messages_tokens 估算 prompt_tokens 兜底，确保：
    # 1) usage.update 总被广播（前端占用显示实时更新）
    # 2) auto_compact 压缩逻辑能基于真实占用触发（避免永不压缩）
    from app.orchestration.token_counter import estimate_messages_tokens as _est_tokens
    # plan-282-0: 兜底估算同样计入 tools schema（与前置判定口径一致）
    from app.orchestration.token_counter import estimate_tools_tokens as _est_tools
    _est_prompt = (_est_tokens(prepared.api_messages) + _est_tools(scope.tool_schemas)) if prepared.api_messages else 0
    _api_prompt = 0
    _api_completion = 0
    _api_total = 0
    _usage_source = "none"
    if response.usage:
        _api_prompt = response.usage.prompt_tokens or 0
        _api_completion = response.usage.completion_tokens or 0
        _api_total = response.usage.total_tokens or 0
        if _api_prompt > 0:
            _usage_source = "api"

    if _usage_source == "none":
        # 网关未返回 usage，用估算值兜底
        _final_prompt = _est_prompt
        _final_completion = 0
        logger.warning(
            "[agent] turn=%s step=%s 网关未返回 usage，用估算 prompt=%d (est) 兜底",
            scope.turn_id, step, _est_prompt,
        )
    else:
        _final_prompt = _api_prompt
        _final_completion = _api_completion
        # v6.5: 用 API 真实值更新校准系数（real/est），指数平滑避免抖动。
        # 下一次前置估算会更准，实现自适应精准压缩。
        # v33: 钳制到 [0.3, 3.0]——网关偶发把 cached/虚计值混入 prompt_tokens
        # 时，raw 系数会异常膨胀导致前置估算虚高、过早触发压缩（低占用就压缩）。
        if _est_prompt > 0 and _api_prompt > 0:
            from app.orchestration.token_counter import (
                update_calibration_factor as _update_calib,
            )
            # 本次实测比值（real/est）单独记录：它是判断估算口径是否漂移的直接依据
            _measured_factor = _api_prompt / _est_prompt
            state.budget.calib_factor = _update_calib(state.budget.calib_key, _api_prompt, _est_prompt)
            logger.debug(
                "[agent] turn=%s step=%s 校准系数更新: %.3f (real=%d est=%d measured=%.3f)",
                scope.turn_id, step, state.budget.calib_factor, _api_prompt, _est_prompt,
                _measured_factor,
            )

    state.budget.total_tokens += (_api_total or (_final_prompt + _final_completion))
    if scope.token_budget and state.budget.total_tokens > scope.token_budget:
        logger.warning("[agent] turn=%s token 预算熔断", scope.turn_id)
        state.final_text = response.content or "(预算耗尽，任务中止)"
        return False

    # v6.5: total_tokens 发送 prompt_tokens（真实当前上下文占用），
    # prompt_tokens 包含 system+history+tools+当前输入，是"窗口被占用了多少"的真实值。
    # v2.2 (对齐 zcode 3.10): 用量分类 breakdown（前端用量环 hover 展示分类条）
    _breakdown: dict = {}
    try:
        from app.orchestration.token_counter import estimate_breakdown
        _breakdown = estimate_breakdown(prepared.api_messages)
    except Exception:
        logger.debug("[agent] breakdown 估算失败(非阻塞)", exc_info=True)

    await broadcast(scope.session_id, {
        "event": "usage.update",
        "payload": {
            "agent_id": scope.agent_id, "agent_name": scope.agent_name, "turn_id": scope.turn_id,
            "prompt_tokens": _final_prompt,
            "completion_tokens": _final_completion,
            "total_tokens": _final_prompt,
            "context_window": prepared.agent_window,
            "usage_source": _usage_source,
            "cached_input_tokens": getattr(response.usage, 'cached_input_tokens', 0) or 0 if response.usage else 0,
            "cache_read_reported": bool(getattr(response.usage, "cache_read_reported", False)),
            "reasoning_tokens": getattr(response.usage, 'reasoning_tokens', 0) or 0 if response.usage else 0,
            "breakdown": _breakdown,
            # v19: 前端圆环仅统计主代理占用，子代理不覆盖
            "agent_kind": scope.agent_kind,
        },
    })
    logger.info(
        "[agent] turn=%s step=%s 上下文占用 prompt=%d (source=%s) / window=%d = %.1f%%",
        scope.turn_id, step, _final_prompt, _usage_source, prepared.agent_window,
        (_final_prompt / prepared.agent_window * 100) if prepared.agent_window > 0 else 0,
    )

    # L3.1（plan-340-1705）：电脑操控的「场景标签 × 思考量」观测埋点。
    # 只记录、不改变任何行为——本版明确不据此自动调整思考档位（依据不足时降档会伤准确率）。
    # 场景取自「紧邻的上一步对电脑做了什么」：刚看完界面只需挑动作，操作失败才需要诊断。
    if state.tools.observations:
        try:
            _obs_name = state.tools.observations[-1][0]
            _obs_scene = _desktop_obs_scene(state.tools.observations, scope.desktop_write_tools)
            logger.info(
                "[desktop-obs] turn=%s step=%s scene=%s last_tool=%s "
                "reasoning_tokens=%d prompt=%d completion=%d",
                scope.turn_id, step, _obs_scene, _obs_name,
                (getattr(response.usage, "reasoning_tokens", 0) or 0)
                if response.usage else 0,
                _final_prompt, _final_completion,
            )
        except Exception:
            logger.debug("[desktop-obs] 埋点失败(非阻塞)", exc_info=True)
        state.tools.observations = []

    # v1.1: 用量流水落库（全软件统计的数据源），失败不阻断主流程
    # v0.3.1: 改用独立会话——此前在主 db 上 commit 失败 → rollback 主 db，
    # 主 db 会话上已加载对象全部过期，后续属性访问触发同步 reload 抛
    # MissingGreenlet。write-behind 缓冲项只带标量，天然规避该问题。
    try:
        from app.persistence.models.usage_record import UsageRecord  # noqa: F401
        _model_name = ""
        _provider_name = ""
        _m = None
        _p = None
        if scope.model_id is not None:
            from app.persistence.models.model_reg import Model, Provider
            _m = await scope.db.get(Model, scope.model_id)
            _model_name = _m.name if _m else ""
            # plan-152-704: 供应商显示名，区分不同供应商的同名模型
            if _m is not None and _m.provider_id is not None:
                _p = await scope.db.get(Provider, _m.provider_id)
                _provider_name = _p.name if _p else ""
        # plan-20261021-usage-update：这次调用实际用的账号 / Key 快照，调用记录表展示用
        from app.services.usage_service import credential_snapshot as _cred_snapshot
        _cred_id, _cred_label, _cred_hint = await _cred_snapshot(
            scope.db, getattr(state.provider, "credential_row_id", None), _p, _m,
        )
        from app.persistence.write_behind import WriteItem, write_behind
        _buf = write_behind.get(scope.session_id, scope.turn_id)
        _buf.enqueue(WriteItem("usage", {
            "session_id": scope.session_id, "turn_id": scope.turn_id, "agent_id": scope.agent_id,
            "model_id": scope.model_id, "model_name": _model_name,
            "provider_name": _provider_name,
            "prompt_tokens": _final_prompt, "completion_tokens": _final_completion,
            "reasoning_tokens": (getattr(response.usage, "reasoning_tokens", 0) or 0) if response.usage else 0,
            "cached_tokens": (getattr(response.usage, "cached_input_tokens", 0) or 0) if response.usage else 0,
            "usage_source": _usage_source,
            "first_token_ms": getattr(response, "first_token_ms", None),
            "gen_ms": getattr(response, "gen_ms", None),
            "credential_id": _cred_id, "credential_label": _cred_label,
            "credential_hint": _cred_hint,
        }))
        # v1.1: 主代理同步持久化最后一次真实占用（重启/切会话后圆环口径一致）
        if scope.thread_id is None and _final_prompt > 0:
            from datetime import datetime, timezone
            _buf.enqueue(WriteItem("session_usage", {
                "session_id": scope.session_id,
                "last_prompt_tokens": _final_prompt,
                "last_usage_at": str(datetime.now(timezone.utc).replace(tzinfo=None)),
            }))
    except Exception:
        logger.debug("usage 流水落库失败(非阻塞)", exc_info=True)

    # 调用后真实占用驱动压缩 —— 用 API 精确 prompt_tokens 判断（plan-599-2520）。
    # 阈值口径与前置检查同一份：已使用 / 总窗口 >= 设置百分比；单次最大输出不参与。
    # 这里顺手记下「真实值 + 当次请求的原始估算」，供下一步前置检查做增量基数。
    if _final_prompt > 0 and prepared.agent_window > 0:
        _real_ratio = _final_prompt / prepared.agent_window
        _threshold = resolve_compact_thresholds(
            prepared.agent_window, settings.auto_compact_threshold_ratio,
        )["configured"] / prepared.agent_window
        if _usage_source == "api":
            state.budget.last_real_prompt = _final_prompt
            state.budget.last_est_raw = _est_prompt
        if _real_ratio >= _threshold:
            logger.info(
                "[agent] turn=%s step=%s 真实上下文占用 %.1f%% (p=%d/w=%d) >= %.0f%%，触发自动压缩",
                scope.turn_id, step, _real_ratio * 100, _final_prompt,
                prepared.agent_window, _threshold * 100,
            )
            # plan-20261109-compact-structure：本次响应与工具结果尚未落库，延至下一调用边界。
            state.budget.pending_compact_tokens = _final_prompt
        else:
            logger.debug(
                "[agent] turn=%s step=%s 上下文占用 %.1f%% (p=%d/w=%d) < %.0f%%，无需压缩",
                scope.turn_id, step, _real_ratio * 100, _final_prompt,
                prepared.agent_window, _threshold * 100,
            )

    # plan-547 C1: 进度提醒——连续多步只有工具调用、没有面向用户的文字时注入提醒
    if settings.agent_progress_reminder_interval > 0:
        if str(response.content or "").strip():
            state.budget.steps_since_last_text = 0
        else:
            state.budget.steps_since_last_text += 1
            if state.budget.steps_since_last_text >= settings.agent_progress_reminder_interval:
                state.hints.pending_reminders.append(
                    "[进度提醒] 已连续多步执行工具而未向用户输出任何文字。"
                    "请在继续执行的同时，用一两句话向用户简报当前进展与下一步计划。"
                )
                state.budget.steps_since_last_text = 0
                logger.info("[agent] turn=%s step=%s 注入进度提醒（连续 %d 步无文字输出）",
                            scope.turn_id, step, settings.agent_progress_reminder_interval)

    # plan-19-82 增强（对齐 ZCode "贴近输出点的分散约束"）：语言漂移即时纠正。
    # 周期性重申是"定时"，这里是"按需"——模型已实际输出与锚定语言不符的文字时，
    # 立即在下一步追问前拉回，而不是等到下一个间隔步。最多纠正 2 次：持续漂移
    # 通常意味着用户消息本身语言歧义（auto/混合），反复注入只会挤占上下文。
    if scope.reply_language != "auto" and state.hints.lang_drift_reminders < 2:
        _out_text = str(response.content or "").strip()
        if _out_text:
            from app.orchestration.prompts.language import detect_reply_language as _detect
            _out_lang = _detect(_out_text)
            if _out_lang != "auto" and _out_lang != scope.reply_language:
                state.hints.lang_drift_reminders += 1
                from app.orchestration.prompts import build_language_reminder
                state.hints.pending_reminders.append(build_language_reminder(
                    scope.reply_language, source=scope.reply_language_source,
                ))
                logger.info(
                    "[agent] turn=%s step=%s 检测到语言漂移（期望 %s，实际 %s），注入纠正提醒（第 %d 次）",
                    scope.turn_id, step, scope.reply_language, _out_lang, state.hints.lang_drift_reminders,
                )


    # 思考写入消息
    # plan-20261023-thinking-blank：纯空白思考不落库。旧判据 `if response.thinking:` 对
    # " " 这类占位是 truthy，于是库里留下一条只有一个空格的 thinking 消息——前端照常渲染
    # 「思考过程」行，展开却是空白块。落库按 strip 后判断，正文仍保留原文（含内部换行缩进）。
    _thinking_text = (response.thinking or "").strip()
    if _is_substantive_thinking(response.thinking) or response.thinking_blocks:
        await _emit_agent_msg(scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                              agent_id=scope.agent_id, agent_name=scope.agent_name,
                              msg_type=MsgType.THINKING,
                              content={"text": _thinking_text, "agent_name": scope.agent_name,
                                       "thinking": True, "thinking_blocks": response.thinking_blocks})

    # 工具调用
    return True
