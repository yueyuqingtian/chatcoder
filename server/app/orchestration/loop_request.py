"""单步请求准备与上下文预算。"""
import logging
from app.models.schemas import ChatMessage, ChatRequest
from .loop_frame import LoopScope, LoopState, StepRequest

logger = logging.getLogger("app.orchestration.agent_loop")


async def prepare_step(scope: LoopScope, state: LoopState, step: int) -> StepRequest:
    """接收插入消息、按预算压缩，构造本步的工具和提示上下文。"""
    from .agent_loop import (
        _BG_REMINDER_STEP_GAP, _SUBAGENT_REMINDER_STEP_GAP, _build_bg_running_reminder,
        _build_subagent_quota_reminder, _build_subagent_running_reminder, _compact_persistent_or_fallback,
        _injected_content, _mode_kind, _should_emit_running_reminder, broadcast, resolve_compact_thresholds,
        resolve_used_tokens, settings,
    )

    # plan-547: drain 运行中注入的用户消息（前端"立即发送"），
    # 作为 user 消息进入本次调用的上下文——下次 AI 调用前传达
    if scope.injected_inputs_provider is not None:
        try:
            for _inj in scope.injected_inputs_provider():
                _txt, _suffix, _blocks = await _injected_content(_inj, scope.multimodal)
                if not _txt and not _blocks and not _suffix:
                    continue
                # plan-156-621：用户排队消息补一条并行分派提醒；子会话汇报等系统注入项不加。
                # plan-20261022-release-ci：邮箱 / 子代理完成通知带 source 标记——此前只认旧的
                # _persist_on_drop，子会话的提问、汇报、结论每条都被附上「请并行分派子会话」，
                # 主代理读到结论反被催着再派一轮
                if scope.parallel_reminder and not (_inj.get("_persist_on_drop") or _inj.get("source")):
                    _suffix = f"{_suffix}\n\n{scope.parallel_reminder}"
                _msg = ChatMessage(role="user", content=(_txt + _suffix).strip() or None)
                if _blocks:
                    _msg.content_blocks = _blocks
                state.messages.append(_msg)
                logger.info(
                    "[agent] turn=%s step=%s 注入用户消息 (%d chars, images=%d, model_id=%s)",
                    scope.turn_id, step, len(_txt), len(_blocks or []), _inj.get("model_id"),
                )
        except Exception:
            logger.warning("[agent] turn=%s 注入消息 drain 失败(非阻塞)", scope.turn_id, exc_info=True)

    # 上下文压缩（v6.4: 移除每步开头的估算式 should_auto_compact 检查）
    # 根因：估算 token 与 API 真实 prompt_tokens 偏差大，且当 model.context_window
    # 配置较小时会过早触发 auto_compact（用户反馈 20k 就摘要）。
    # 改为仅在 API 响应后用精确 prompt_tokens 判断（见下方 step 后段）。
    agent_window = 0
    try:
        from app.orchestration.compaction import build_api_copy, ensure_tool_pairing, normalize_tool_sequence, repair_tool_call_ids, take_last_reclaim as _take_reclaim
        from app.orchestration.token_counter import get_agent_context_window, estimate_messages_tokens as _est_tokens
        # v16: 窗口口径 = 实际调用的模型（effective model_id），与前端占用百分比、
        # 压缩阈值、重建窗口预算完全一致（此前用 agent 兜底模型，口径分裂）
        agent_window = await get_agent_context_window(scope.db, scope.agent, model_id=scope.model_id)
        # v6.4: 最小窗口保护 —— 若 model.context_window 配置过小，用默认值兜底
        # 避免因模型窗口配置错误导致压缩阈值过低、过早摘要
        if agent_window < 100000:
            logger.warning(
                "[agent] turn=%s agent_window=%d 过小(<100k)，用默认 500000 兜底",
                scope.turn_id, agent_window,
            )
            agent_window = 500000
        # plan-20261118-runtime-question-cache：正常配对直接复用历史，异常时才复制并修补。
        from app.orchestration.history_sequence import HistorySequenceError, validate_tool_sequence
        try:
            validate_tool_sequence(state.messages)
        except HistorySequenceError:
            state.messages = repair_tool_call_ids([m.model_copy(deep=True) for m in state.messages])
            state.messages = ensure_tool_pairing(state.messages)
        # v8 根治: 强制 assistant(tool_calls) 后紧跟 tool 结果，杜绝 400
        state.messages = normalize_tool_sequence(state.messages)
        # v16: build_api_copy 不再按占用占比折叠历史（隐式压缩已移除），
        # 只保留单条超长工具结果的落盘保护；压缩仅由超设置阈值的
        # 落库式压缩（可见压缩卡片）完成。
        # plan-20261020-pts：超长结果落盘到本会话工作区，模型按占位提示 fs_read 才读得回
        api_messages = build_api_copy(state.messages, scope.workspace, preserve_reasoning=True)
        # plan-282-1441：把本轮"上下文回收"如实告知用户（此前静默折叠，
        # 用户只看到占用突然降几十 k，误以为丢历史——即"隐藏压缩"的观感来源）。
        try:
            _reclaim = _take_reclaim()
            if _reclaim and (_reclaim.get("folded") or _reclaim.get("reasoning_stripped")
                             or _reclaim.get("est_tokens_saved", 0) > 2000):
                await broadcast(scope.session_id, {
                    "event": "context.folded",
                    "payload": {
                        "agent_id": scope.agent_id, "agent_name": scope.agent_name,
                        "turn_id": scope.turn_id,
                        "folded_results": _reclaim.get("folded", 0),
                        # plan-282-0: 旧工具回合的 reasoning 被出站剥离的条数
                        "reasoning_stripped": _reclaim.get("reasoning_stripped", 0),
                        "est_tokens_saved": _reclaim.get("est_tokens_saved", 0),
                        "budget_tokens": _reclaim.get("budget"),
                        "context_window": agent_window,
                    },
                })
        except Exception:  # noqa: BLE001 —— 提示失败不影响请求
            logger.debug("[agent] 上下文回收提示广播失败", exc_info=True)

        # v6.5: 前置压缩检查 -- 用校准系数调整估算，超阈值则先压缩
        # plan-282-0: **必须把 tools schema 计入**——它随每次请求独立发送，
        # 不属于 messages，此前完全漏算（实测 57 个工具占掉近半 prompt），
        # 是「压缩器自报 14.4% 而真实占用 69%」口径缺口的重要来源。
        from app.orchestration.token_counter import estimate_tools_tokens as _est_tools
        _tools_tokens = _est_tools(scope.tool_schemas)
        _est_raw = _est_tokens(api_messages) + _tools_tokens
        _est_prompt = int(_est_raw * state.budget.calib_factor)
        # 阈值 = 总窗口 × 设置百分比；「单次最大输出」不参与计算（plan-599-2520）。
        # 前置与后置（真实占用）共用同一份阈值，界面上看到多少就按多少触发。
        _th = resolve_compact_thresholds(
            agent_window, settings.auto_compact_threshold_ratio,
        )
        _pre_threshold = _th["pre_threshold"]
        # 「已使用」口径：有上一次 API 真实 prompt_tokens 时以它为基数，只补本次新增；
        # 全量估算 × 校准系数会把历史偏差重复放大（实测 76% 显示 / 82% 判断）。
        _used_tokens = resolve_used_tokens(
            est_raw=_est_raw, calib=state.budget.calib_factor,
            last_est_raw=state.budget.last_est_raw, last_real_prompt=state.budget.last_real_prompt,
        )
        if _used_tokens >= _pre_threshold or state.budget.pending_compact_tokens:
            state.budget.pending_compact_tokens = 0
            logger.info(
                "[agent] turn=%s step=%s 前置已使用 %d (est_raw=%d calib=%.3f "
                "last_real=%d) >= 阈值 %d (%.0f%%)，调用前压缩",
                scope.turn_id, step, _used_tokens, _est_raw, state.budget.calib_factor,
                state.budget.last_real_prompt, _pre_threshold,
                _pre_threshold / agent_window * 100 if agent_window else 0,
            )
            await broadcast(scope.session_id, {"event": "compact.started", "payload": {"agent_id": scope.agent_id, "agent_name": scope.agent_name, "turn_id": scope.turn_id, "used_tokens": _used_tokens, "context_window": agent_window, "ratio": round(_used_tokens / agent_window * 100, 1)}})
            # v30: 优先落库式压缩（持久化 checkpoint），失败回退内存式 auto_compact
            # plan-560-2311 A2：带上线程身份，子代理不做落库式压缩
            _cc_pre, state.messages = await _compact_persistent_or_fallback(
                scope.db, session_id=scope.session_id, provider=state.provider, agent_window=agent_window,
                used_tokens=_used_tokens, agent_id=scope.agent_id, agent_name=scope.agent_name,
                turn_id=scope.turn_id, messages=state.messages, trigger="pressure",
                reply_language=scope.reply_language,
                thread_id=scope.thread_id, agent_kind=scope.agent_kind,
                # plan-20261115-compact-tools：把 tools schema 计入压缩的固定开销与验收口径
                tool_schemas=scope.tool_schemas,
            )
            state.messages = repair_tool_call_ids(state.messages)
            state.messages = ensure_tool_pairing(state.messages)
            state.messages = normalize_tool_sequence(state.messages)
            api_messages = build_api_copy(state.messages, scope.workspace, preserve_reasoning=True)
            _est_after = int((_est_tokens(api_messages) + _tools_tokens) * state.budget.calib_factor)
            logger.info("[agent] turn=%s step=%s 前置压缩后 prompt=%d -> %d (persistent=%s)", scope.turn_id, step, _used_tokens, _est_after, bool(_cc_pre))
            # 上下文已被重写，真实基数与估算增量都失效：下一次退回全量估算口径
            state.budget.last_real_prompt = 0
            state.budget.last_est_raw = 0
            await broadcast(scope.session_id, {"event": "usage.update", "payload": {"agent_id": scope.agent_id, "agent_name": scope.agent_name, "turn_id": scope.turn_id, "prompt_tokens": _est_after, "completion_tokens": 0, "total_tokens": _est_after, "context_window": agent_window, "usage_source": "est_after_compact", "cached_input_tokens": 0, "reasoning_tokens": 0, "agent_kind": scope.agent_kind}})
            await broadcast(scope.session_id, {"event": "compact.completed", "payload": {"agent_id": scope.agent_id, "agent_name": scope.agent_name, "turn_id": scope.turn_id,
                **{k: v for k, v in (_cc_pre or {}).items() if k not in ("checkpoint_text", "retained_ids")}}})
        else:
            logger.debug("[agent] turn=%s step=%s 前置已使用 %d (est_raw=%d calib=%.3f last_real=%d) < 阈值 %d，不压缩", scope.turn_id, step, _used_tokens, _est_raw, state.budget.calib_factor, state.budget.last_real_prompt, _pre_threshold)
    except Exception:
        logger.error("[agent] stage=context_projection turn=%s step=%s 上下文构建失败", scope.turn_id, step, exc_info=True)
        raise

    # plan-19-82 增强（对齐 ZCode runtime-reminders）：周期性重申语言纪律与规则优先级。
    # 只在本步骤首次进入该区间时注入，注入后更新游标（避免同一提醒连续多步重复）。
    # 注意：api_messages 在上方可能已被压缩重建，这里追加到末尾——位置贴近当次
    # 模型调用，正是 ZCode 强调的"贴近动作点"约束。
    if (scope.reply_language != "auto"
            and settings.language_reminder_interval > 0
            and step - state.hints.lang_reminded_at_step >= settings.language_reminder_interval):
        from app.orchestration.prompts import build_language_reminder
        api_messages = [*api_messages, ChatMessage(
            role="system", content=build_language_reminder(
                scope.reply_language, source=scope.reply_language_source,
            ),
        )]
        state.hints.lang_reminded_at_step = step
        logger.info("[agent] turn=%s step=%s 注入语言重申（间隔 %d 步，lang=%s）",
                    scope.turn_id, step, settings.language_reminder_interval, scope.reply_language)
    if (settings.rules_reminder_interval > 0
            and step - state.hints.rules_reminded_at_step >= settings.rules_reminder_interval):
        from app.orchestration.prompts import build_rules_reminder
        api_messages = [*api_messages, ChatMessage(
            role="system", content=build_rules_reminder(scope.reply_language),
        )]
        state.hints.rules_reminded_at_step = step
        logger.info("[agent] turn=%s step=%s 注入规则重申（间隔 %d 步）",
                    scope.turn_id, step, settings.rules_reminder_interval)

    # v2.2: todo 提醒——存在清单且连续 N 步未更新 → 注入 system 提醒
    # （对齐 ZCode buildTodoReminderBody：防模型"开清单后跑偏"）
    if state.hints.todo_active and step - state.hints.todo_updated_at_step >= settings.todo_reminder_interval:
        api_messages = [*api_messages, ChatMessage(
            role="system",
            content=(
                "[任务清单提醒] 本任务存在执行清单，但最近几步未调用 todo_write 更新。"
                "请审视当前进度：已完成步骤标记 completed，进行中步骤标记 in_progress，"
                "必要时调整清单内容后再继续执行。"
            ),
        )]
        state.hints.todo_updated_at_step = step  # 重置计数，避免每步重复注入
        logger.info(
            "[agent] turn=%s step=%s 注入 todo 提醒（清单 %d 步未更新）",
            scope.turn_id, step, settings.todo_reminder_interval,
        )
    # plan-64-291: 运行中子代理提醒——等待期纪律「持续在场」。
    # 节流：运行集合变化（新派发/完工）立即注入一次；集合不变时每
    # _SUBAGENT_REMINDER_STEP_GAP 步才重复一次，避免每步都占上下文。
    if scope.reminder_manager is not None:
        try:
            _running_now = scope.reminder_manager.running_snapshot()
        except Exception:
            _running_now = []
        _running_sig = tuple(sorted(int(_r.get("agent_id", 0)) for _r in _running_now))
        if _should_emit_running_reminder(
            has_running=bool(_running_now), sig=_running_sig,
            last_sig=state.hints.subagent_reminded_sig, step=step,
            last_step=state.hints.subagent_reminded_at_step,
        ):
            state.hints.pending_reminders.append(
                _build_subagent_running_reminder(
                    _running_now,
                    # plan-549-2281：把额度一并告知（上限取当前设置，占用取实时数）
                    max_conc=max(1, min(30, int(getattr(settings, "max_concurrent_subagents", 4) or 4))),
                    pending=int(scope.reminder_manager.pending_count()),
                )
            )
            state.hints.subagent_reminded_sig = _running_sig
            state.hints.subagent_reminded_at_step = step
        elif not _running_now:
            # 全部结束：复位签名，下一批新派发的子代理能立即触发一次提醒
            state.hints.subagent_reminded_sig = ()
            # plan-20261115-subagent-quota：没有子代理在跑时也要让主代理看到额度。
            # 此前额度只出现在「有子代理在跑」的提醒与「已满被拒」的错误里，
            # 派发前是盲区，模型只能一次派满、撞墙才知道上限（用户反馈）。
            if step - state.hints.subagent_quota_reminded_at_step >= _SUBAGENT_REMINDER_STEP_GAP:
                state.hints.pending_reminders.append(_build_subagent_quota_reminder(
                    max(1, min(30, int(getattr(settings, "max_concurrent_subagents", 4) or 4))),
                    pending=int(scope.reminder_manager.pending_count()),
                ))
                state.hints.subagent_quota_reminded_at_step = step

    # plan-20261020-bgtask：本轮自己启动、仍在运行的后台命令——长驻服务用完必须主动停。
    # 只在主线程提醒（子代理线程不替主代理管命令）；只提醒**本轮**启动的，
    # 前几轮有意留给用户使用的服务不再纠缠。节流同子代理提醒：集合变化立即提醒一次，
    # 不变时每 _BG_REMINDER_STEP_GAP 步才重复，避免占上下文。
    if scope.thread_id is None:
        try:
            from app.orchestration.tools.bg_process import bg_process_registry as _bg_registry

            _bg_mine = [r for r in _bg_registry.list_session(scope.session_id) if r.get("turn_id") == scope.turn_id]
        except Exception:  # noqa: BLE001 — 提醒失败不影响主循环
            _bg_mine = []
        _bg_sig = tuple(sorted(str(r.get("shell_id")) for r in _bg_mine))
        if _bg_mine and (_bg_sig != state.hints.bg_reminded_sig
                         or step - state.hints.bg_reminded_at_step >= _BG_REMINDER_STEP_GAP):
            state.hints.pending_reminders.append(_build_bg_running_reminder(_bg_mine))
            state.hints.bg_reminded_sig = _bg_sig
            state.hints.bg_reminded_at_step = step
        elif not _bg_mine:
            state.hints.bg_reminded_sig = ()

    # v2.2: 注入待发的重复调用提醒（上一步工具执行中检测到）
    if state.hints.pending_reminders:
        api_messages = [*api_messages, *[
            ChatMessage(role="system", content=r) for r in state.hints.pending_reminders
        ]]
        # S12（plan-41-197）：就地清空（而非重新绑定）——审批回调等闭包共享
        # 同一列表引用，重新绑定会让闭包持有的引用失效（钩子注入丢失）。
        state.hints.pending_reminders.clear()

    # plan-547 C3: plan 模式每次调用注入计划全集与状态标记——
    # 模型在任意一步都看得到完整清单与进度，防止长规划跑偏或遗漏步骤
    # plan-562-2318 M1：判定改走**判定档**（`_mode_kind`，按 kind 归一）——
    # 此前用原始模式名比较，自定义 kind=plan 模式拿不到这份每步清单。
    if _mode_kind(scope.permission_mode) == "plan" and state.hints.last_todos:
        _plan_lines = []
        for _t in state.hints.last_todos:
            _c_item = str(_t.get("content") or "").strip()
            if _c_item:
                _plan_lines.append(f"- [{_t.get('status', 'pending')}] {_c_item}")
        if _plan_lines:
            api_messages = [*api_messages, ChatMessage(
                role="system",
                content="[计划状态全集] 当前执行清单（plan 模式，每步随请求提供）：\n"
                        + "\n".join(_plan_lines)
                        + "\n请对照清单继续：完成一项立即用 todo_write 标记 completed；"
                          "全部完成后输出方案总结并结束本轮。",
            )]

    from app.orchestration.history_sequence import prepare_history
    api_messages = prepare_history(api_messages)
    from app.orchestration.question_attachments import project_answer_images
    # 同上：trae 的图片降级在 provider 内完成，这里只按 multimodal 判定。
    api_messages = await project_answer_images(
        api_messages,
        images=scope.multimodal,
        read_tool=any(schema.get("function", {}).get("name") == "read_attachment"
                      for schema in scope.tool_schemas or ()),
    )
    request = ChatRequest(
        messages=api_messages, model="",
        tools=scope.tool_schemas or None,
        temperature=settings.agent_tool_temperature if scope.tool_schemas else settings.agent_text_temperature,
        reasoning_effort=scope.reasoning_effort or (settings.agent_reasoning_effort if scope.tool_schemas and scope.member_tool_names is None else None),
        max_tokens=settings.agent_max_output_tokens or None,
        # TRAE create_agent_task 要求稳定的云端会话/消息标识；其它 Provider 忽略。
        session_id=(f"{scope.session_id}:subagent:{scope.thread_id}" if scope.thread_id and getattr(state.provider, "api_format", "") == "ta3" else str(scope.session_id)),
        message_id=f"{scope.session_id}-{scope.turn_id}-{step}",
        # v21: thinking 模式（provider 会据此发 thinking 参数并移除 temperature）
        thinking=scope.thinking_flag,
        # plan-270-1358: ta3 x-ws-id 需要工作目录指纹（其它 Provider 忽略）
        workspace_dir=scope.workspace or None,
    )
    # v6.4 临时诊断：打印实际发送给 API 的消息数和角色分布
    if step == 1:
        _role_counts = {}
        for _m in api_messages:
            _role_counts[_m.role] = _role_counts.get(_m.role, 0) + 1
        logger.warning(
            "[agent] turn=%s step=1 发送给API的消息数=%d 角色分布=%s",
            scope.turn_id, len(api_messages), _role_counts,
        )

    return StepRequest(request=request, api_messages=api_messages, agent_window=agent_window)
