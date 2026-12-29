"""用户回合生命周期：输入、上下文、执行、收尾与通知。"""
import asyncio
import logging
import time
from pathlib import Path
from sqlalchemy.ext.asyncio import AsyncSession
from app.orchestration.approval_policy import normalize_approval_mode, normalize_execution_mode
from app.core.enums import MsgType, SenderType
from app.orchestration.workflow.tools import append_workflow_tools
from app.orchestration.subagent_tools import SUBAGENT_TOOL_NAMES, apply_team_tools
from app.services import permission_profile_service as _pps_defaults

logger = logging.getLogger("app.orchestration.engine")


async def start_turn(db: AsyncSession, *, turn_id: int,
                     attachments: list[dict] | None = None,
                     reasoning_effort: str | None = None,
                     mode: str | None = None,
                     existing_task_id: int | None = None,
                     force_direct: bool = False,
                     stop_event: asyncio.Event | None = None,
                     # plan-166-767: 请求携带的权威模型（切换模型后立即发送时优先），
                     # 避免 PATCH 与 POST 竞态导致后端仍用旧模型处理该轮。
                     model_id: int | None = None) -> dict:
    """执行一个 turn。turn 与用户消息已由路由创建。

    mode: readonly(只读审阅) / plan(先规划后执行) / None(默认)。
    """
    from .engine import (
        _MODE_HINTS, _PLAN_TOOLS, _READONLY_TOOLS, _cancel_events, _cleanup_manager_if_idle,
        _collect_plan_history, _continue_goal_turn, _emit_goal_exhausted, _expire_prior_proposals,
        _flush_turn_buffer, _goal_active, _history_cutoff, _inject_mcp_tools, _mailbox_pending,
        _maybe_run_checkpoint_gc, _memory_cursor, _not_replayed, _on_agent_report, _on_subagent_finished,
        _patch_task, _patch_turn, _pending_interrupts, _pending_wakeup_turns, _resolve_plan_doc,
        _resolve_workspace, _running_turn_session, _running_turns, _session_turn_enter, _session_turn_leave,
        _should_continue_goal, _spawn_memory_extract, _stamp_plan_doc, _supersede_stale_proposed,
        _tool_states, _turn_managers, _turn_tasks, _turn_written_plan_docs, _visible_goal_tool, _wake_events,
        audit_service, broadcast, broadcast_session_completed, broadcast_turn_updated, build_main_context,
        discard_injected_inputs, drain_injected_inputs, inject_input, list_paused_workflows,
        list_pending_gates, list_resumable_subagents, load_team, message_service, project_service,
        rollback_service, run_agent_loop, session_service, settings, task_service, tool_registry,
        turn_service, wake_event_for,
    )

    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        return {"ok": False, "error": "turn not found"}
    session_id = turn.session_id

    if turn_id in _running_turns:
        return {"ok": False, "error": "turn already running"}
    _running_turns.add(turn_id)
    _running_turn_session[turn_id] = session_id
    cancel_event = _cancel_events.setdefault(turn_id, stop_event if stop_event is not None else asyncio.Event())
    wake_event_for(turn_id)  # plan-474-2105：邮箱打断信号（懒建，收尾自动释放）
    # v39: 会话运行计数——后台子代理终态据此判断会话是否空闲（空闲才唤醒）
    _session_turn_enter(session_id)
    # v7: 主 turn 对应的任务记录（任务摘要步骤），创建后跟踪状态与产物
    main_task = None

    try:
        if cancel_event.is_set():
            raise asyncio.CancelledError
        session = await session_service.get_session(db, session_id)
        if session is None:
            return {"ok": False, "error": "session not found"}
        # plan-156-620：调用方未显式给模式时以会话落库的执行模式为准。
        # 子会话首轮 / 子代理唤醒轮 / 定时任务等内部入口都不传 mode，此前一律按智能体执行——
        # 主代理建的只读子会话因此拥有写权限，与界面显示的「只读」不符。
        if not mode:
            mode = getattr(session, "permission_mode", None)
        # plan-20261018-operator-boost：调用方未给思考深度时用会话级档位（操控子会话落库为最低档，
        # 之后的每一轮——含主代理追加消息、从检查点续跑——都沿用，不回落到全局的高档位）。
        if not reasoning_effort:
            reasoning_effort = (getattr(session, "reasoning_effort", None) or "").strip() or None
        project = await project_service.get_project(db, session.project_id) if session.project_id else None
        if project is None:
            return {"ok": False, "error": "项目不存在，请先关联项目"}

        await _expire_prior_proposals(db, session_id, turn_id, session, project)

        # 主代理
        from app.persistence.models.agent import Agent
        from sqlalchemy import select
        res = await db.execute(select(Agent).where(Agent.kind == "main").limit(1))
        main_agent = res.scalars().first()
        if main_agent is None:
            return {"ok": False, "error": "主代理未初始化"}

        # 用户消息原文（v14: 附件消息仅含文件时，用附件名拼装提示文本，
        # 避免「空消息」导致任务标题/复杂度评估失真）
        user_msg = await message_service.get_message(db, turn.user_message_id) if turn.user_message_id else None
        user_msg_content = (user_msg.content or {}) if user_msg else {}
        user_text = str(user_msg_content.get("text", "")) if user_msg else "(空消息)"
        # plan-19-82 步骤7: 目标续跑轮的用户消息是系统生成的写死中文提醒，
        # 不能代表用户真实语言 → 语言判定文本传 "" 以回退检索最近一条真实用户消息。
        # v39: 子代理完成唤醒轮同理（同为系统生成文本，非用户语言信号）。
        _system_generated = bool(user_msg_content.get("goal_continuation")
                                 or user_msg_content.get("subagent_wakeup"))
        _lang_text = "" if _system_generated else user_text
        if not user_text.strip():
            att_names = [
                str(a.get("filename") or "") for a in (attachments or [])
                if isinstance(a, dict) and a.get("filename")
            ]
            user_text = ("请查看以下上传的附件:\n" + "\n".join(f"- {n}" for n in att_names)) if att_names else "(空消息)"

        # 0. 回滚快照（§4.10）
        workspace = _resolve_workspace(session, project)
        # plan-95: 记录本 turn 开始时间——提案解析只认该时刻之后写出的计划文档
        turn_started_ts = time.time()
        if existing_task_id is None:
            try:
                await rollback_service.create_turn_snapshot(
                    db, session_id=session_id, turn_id=turn_id,
                    workspace=workspace, user_message_id=turn.user_message_id,
                )
            except Exception:
                logger.debug("创建回滚快照失败(非阻塞)", exc_info=True)

        await broadcast(session_id, {"event": "turn.started", "payload": {"turn_id": turn_id, "session_id": session_id}})

        # 执行清单续接：上一轮仍有未完成项时，新一轮开始即把清单交给模型判断续接；
        # 同时以 carried=true 广播（须在 turn.started 之后，前端 turn.started 会清空旧清单），
        # 让界面立即显示「待续接」的旧清单，而不是等模型下一次更新清单才切换。提示只进入模型上下文。
        from app.orchestration import todo_carry

        try:
            carry = await todo_carry.load_carry_steps(db, session_id=session_id, turn_id=turn_id, mid_turn=False)
        except Exception:
            logger.debug("[todo] 续接清单读取失败(非阻塞)", exc_info=True)
            carry = None
        if carry:
            inject_input(turn_id, {"content": todo_carry.reminder_text(carry, mid_turn=False)})
            await broadcast(session_id, {"event": "todo.updated", "payload": {
                "turn_id": turn_id, "todos": todo_carry.as_todos(carry), "persisted": True, "carried": True,
            }})

        # v38 (plan-482): 删除系统预拆分——是否分步、分几步完全由主代理通过
        # todo_write 自主决定（系统提示词已明确该职责）。此前由 evaluate_complexity +
        # decompose_request 生成 group/steps，该链路长期失败且违背"决策权在模型"原则。
        # plan-166-767: 有效模型优先级 = 请求携带 model_id → session.model_id → main_agent.model_id。
        # 记录来源，便于验证「切换后立即发送用新模型」；is_multimodal/摘要窗口/注入全部基于同一 effective_model_id。
        _model_source = "request" if model_id else ("session" if session.model_id else "agent")
        effective_model_id = model_id or session.model_id or main_agent.model_id
        logger.info(
            "[engine] turn=%s effective_model_id=%s source=%s",
            turn_id, effective_model_id, _model_source,
        )

        from app.persistence.models.model_reg import Model
        selected_model = await db.get(Model, effective_model_id) if effective_model_id else None
        task_initial_status = "running"

        # 请求级任务：确认后复用原 request；普通 turn 才创建新的 request。
        if existing_task_id is not None:
            main_task = await task_service.get_task(db, existing_task_id)
            if main_task is None or main_task.session_id != session_id or main_task.turn_id != turn_id:
                return {"ok": False, "error": "任务不存在或不属于当前 turn"}
            await _patch_task(existing_task_id, status="running", is_hidden=False)
        else:
            _main_task_id = await task_service.create_task(
                db, session_id=session_id, turn_id=turn_id,
                title=(user_text.strip().replace("\n", " ") or "任务")[:60],
                description=user_text, kind="request", status=task_initial_status,
            )
            main_task = await task_service.get_task(db, _main_task_id)  # async 只读对象
        # v9: 立即提交（写引擎单写线程内完成；前端任务面板/右上角卡片实时拉取）
        # get_task/create_task 已写引擎提交，此处不再需要 async 主 db commit。
        await broadcast(session_id, {
            "event": "task.updated",
            "payload": {"task_id": main_task.id, "status": task_initial_status},
        })

        # 1. 主上下文
        # v15: 多模态模型时图片附件直接注入用户消息（AI 直接看图，不再走工具猜测路径）
        _is_multimodal = bool(getattr(selected_model, "is_multimodal", False)) if selected_model else False
        # plan-156-739: 诊断——附件含图片但模型未标记多模态时记录，定位"AI 只收到元信息"
        # 类问题（图片直注入 + 工具结果回填双路径都会因 multimodal=False 被跳过）。
        if not _is_multimodal and attachments:
            _has_img = any(isinstance(a, dict) and a.get("type") == "image" for a in attachments)
            if _has_img:
                logger.warning(
                    "[engine] turn=%s model=%s is_multimodal=False 但附件含图片，图片仅注入路径（不直注入/不回填）",
                    turn_id, getattr(selected_model, "name", "?") if selected_model else "?",
                )
        # plan-147-674: 实际暴露给模型的工具名集合（模式白名单 + ta3 伪装层过滤），
        # 供附件引导文案降级——避免提示词引导模型调用不存在的工具
        # plan-230-1144 M2: 白名单外置到 permission_profile_service（内置 4 模式 +
        # 用户自定义模式），支持模式自定义与自由权限分配；旧硬编码仅作兜底
        try:
            from app.services import permission_profile_service as _pps
            # v36 (plan-321-1600 R1): 子代理工具不在 registry，候选名集合需并入，
            # 否则权限模式白名单里的子代理工具会被 resolve_tools 过滤（配置不生效）。
            _mode_whitelist = _pps.resolve_tools(
                mode or "default",
                {t.name for t in tool_registry.all()} | SUBAGENT_TOOL_NAMES,
            )
        except Exception:
            logger.debug("[engine] turn=%s 权限配置解析失败，回退硬编码白名单", turn_id, exc_info=True)
            # R7 审查修复：回退分支必须**就地**归一化——`_mode` 的定义在本块之后，
            # 权限解析抛异常时引用它会再抛 UnboundLocalError，把可诊断的失败变成无法诊断。
            _fallback_mode = normalize_execution_mode(mode)
            _mode_whitelist = _READONLY_TOOLS if _fallback_mode == "readonly" else (_PLAN_TOOLS if _fallback_mode == "plan" else None)
        # plan-128-518：目标工具只在目标模式激活的会话下发（此前无条件下发，模型在普通会话里也会调用）
        _goal_tools_on = _goal_active(session)
        _available_tools = {
            t.name for t in tool_registry.for_agent(_mode_whitelist, include_scoped=_goal_tools_on)
        }
        # v36: 子代理工具计入「模型可见工具」（提示词引导降级口径一致）
        _available_tools |= {
            n for n in SUBAGENT_TOOL_NAMES
            if _mode_whitelist is None or n in _mode_whitelist
        }
        if selected_model is not None and getattr(selected_model, "api_format", "") == "ta3":
            from app.models.providers.ta3_mcp import is_mcp_tool
            from app.models.providers.ta3_tool_aliases import TO_TA3, TO_TA3_EXTENSION
            # MCP 工具名（mcp_<server>_<tool>）动态生成、不在静态映射表内，单独放行——
            # 它们经 ta3_mcp 改名为 ta3 风格伪装名后照常下发给模型。
            # plan-601：口径必须与下方「最终下发点」的过滤一致（内置 + 拓展 + 真 MCP），
            # 此前漏掉拓展通道，提示词会把实际可用的浏览器/附件等工具当成不可用而降级。
            _available_tools = {
                n for n in _available_tools
                if n in TO_TA3 or n in TO_TA3_EXTENSION or is_mcp_tool(n)
            }
        # plan-644: plan 模式收集本会话此前各轮计划需求全集并注入（多轮迭代
        # 零丢失的机制保证）；非 plan 模式不注入、零开销
        _plan_history = ""
        # plan-75-332: 两条正交控制轴在本轮生效——
        # 执行模式（readonly / plan / agent）决定"能做什么"，权限模式（ask / auto / full）
        # 决定"要不要问"。旧值（default / accept_edits）在此归一化，存量会话与前端
        # 旧版请求都不会让模式解析落空。
        _mode = normalize_execution_mode(mode)
        # plan-562-2318 M1：`_mode` 只是**名字**归一（自定义模式名原样保留），下面几处按名字
        # 等值比较 `== "plan"` 会把自定义 kind=plan 模式漏掉（不注入历史方案、不弹计划卡、
        # 不注入每步清单、不纠偏计划文档）。这里再算一次**判定档**，供这些分支使用；
        # 与审批层 `_mode_kind`、能力矩阵 `effective_mode`、ta3 提示词同一事实源。
        try:
            _mode_kind = _pps_defaults.resolve_mode_kind(mode or "default")
        except Exception:  # noqa: BLE001 — 配置层异常时退回名字判定（旧行为，不放大也不缩小边界）
            logger.debug("[engine] turn=%s 模式归一失败(按名字判定)", turn_id, exc_info=True)
            _mode_kind = _mode
        _approval_mode = normalize_approval_mode(getattr(session, "approval_mode", None))
        # 下一步建议卡：设置开启 + 主会话 + 智能体 / 工作流模式才注入工具与提示词（见 suggestion_allowed）
        from app.orchestration.tools.suggestion import suggestion_allowed
        _suggestion_on = suggestion_allowed(_mode, session) and (
            _mode_whitelist is None or "suggest_next_task" in _mode_whitelist
        )
        if _suggestion_on:
            _available_tools = _available_tools | {"suggest_next_task"}
        # plan-549-2281：子会话的创建与控制已下线（并行执行统一走子代理），
        # 这里不再组装子会话工具，提示词侧的「本轮不可用」清单也随之只剩子代理与工作流。
        if _mode == "workflow" and settings.workflow_enabled:
            from app.orchestration.workflow.tools import workflow_tool_schemas as _wf_schemas
            _available_tools = _available_tools | {s["function"]["name"] for s in _wf_schemas()}
        # 用户反馈修复：移除旧「完全访问豁免规划流程」特殊化——权限模式（ask/auto/full）
        # 只决定"要不要问"，能力边界与流程说明一律由执行模式（_mode）决定。此前完全访问
        # 会跳过模式说明/Plan History 注入，并按全量下发工具，「计划模式 + 完全访问」下
        # 模型既不知道 plan 规则、又看得到 plan 下必被拒的编辑类工具，反复尝试编辑
        # 历史方案文档、全部失败（用户反馈）。
        if _mode_kind == "plan" and settings.plan_history_inject_chars > 0:
            _plan_history = await _collect_plan_history(db, session, workspace)
            if _plan_history:
                logger.info("[engine] turn=%s 注入 Plan History %d 字符", turn_id, len(_plan_history))
        # plan-20261213-5：协作会话的成员与模型由用户指定，不能在后台派发给另一组模型。
        _legacy_child = getattr(session, "side_kind", None) in ("sub", "bot")
        _team_allowed = (SUBAGENT_TOOL_NAMES & set(_mode_whitelist or ())) or None
        _team = await load_team(db, _mode, parent_models=(effective_model_id,),
                                allow_spawn=not _legacy_child and (
                                    _team_allowed is None or "spawn_subagent" in _team_allowed))
        if _team.available():
            _available_tools.add("spawn_subagent")
        else:
            _available_tools.discard("spawn_subagent")
        _replayed_upto = await _history_cutoff(db, session_id)
        bundle = await build_main_context(
            db, agent=main_agent, session=session, project=project, turn=turn,
            user_message=user_text, attachments=attachments,
            multimodal=_is_multimodal,
            enable_subagents=False,
            team_notice=_team.notice(),
            plan_history=_plan_history,
            # plan-19-82: 语言判定文本（续跑轮传 "" 回退真实用户消息）
            language_text=_lang_text,
            # plan-671: 目标激活时 Current Goal 段为持久目标，本轮消息降级为 Current Task
            goal={"text": session.goal_text, "turns_used": session.goal_turns_used or 0}
            if (session.goal_status or "none") == "active" and session.goal_text else None,
            available_tools=_available_tools,
            suggestion_enabled=_suggestion_on,
            # plan-128-518: ta3 会话里模型看到的是伪装名 CompleteGoal，提示词必须引用同一个名字
            goal_tool_name=_visible_goal_tool(selected_model),
            effective_model_id=effective_model_id,
            # plan-91-394: 中断可续跑的子代理清单（用户说“继续”时主代理据此续跑，而非重新派发）
            paused_subagents=await list_resumable_subagents(session.id),
            paused_workflows=await list_paused_workflows(session.id),
            workflow_decisions=await list_pending_gates(session.id),
        )

        # 命令模式：注入模式指令（/chat 只读、/plan 先规划后执行）。用户显式选择的
        # 执行模式，规则说明必须送达——不再因"完全访问"跳过（用户反馈修复）。
        # plan-230-1144 M2: 自定义模式的提示词从配置读取（resolve_hint），
        # 内置模式沿用 _MODE_HINTS。
        _mode_hint = ""
        if _mode == "workflow" and not settings.workflow_enabled:
            _mode_hint = "【工作流模式】工作流功能已在设置中关闭，本轮按智能体模式直接完成任务，并提醒用户可在设置 → 工作流中开启。"
        elif _mode in _MODE_HINTS:
            _mode_hint = _MODE_HINTS[_mode]
        else:
            try:
                from app.services import permission_profile_service as _pps
                _mode_hint = _pps.resolve_hint(mode or "default")
            except Exception:
                logger.debug("[engine] turn=%s 自定义提示词读取失败", turn_id, exc_info=True)
        if _mode_hint:
            if _mode_kind == "plan":
                # plan-95: 提示词含 {session_id}/{turn_id} 占位符——文档按 turn 唯一命名，
                # 同一会话多次规划不再互相覆盖（此前固定会话名导致解析到上一任务旧文档）
                _mode_hint = _mode_hint.format(session_id=session_id, turn_id=turn_id)
            bundle.instruction = (_mode_hint + "\n\n" + bundle.instruction).strip() if bundle.instruction else _mode_hint

        # 2. 工具 schemas（按执行模式过滤 + 子代理工具；工具清单与权限模式无关）
        # plan-230-1144 M1.3: 先按模式取内置工具集，再统一走一次 MCP 注入。
        # plan-230-1144 M2: 白名单统一经 resolve_tools（内置 4 模式 + 自定义模式）；
        # 只读类判定经 is_readonly_like（MCP 只放行只读工具的依据）。
        try:
            from app.services import permission_profile_service as _pps
            _schema_whitelist = _pps.resolve_tools(
                mode or "default",
                {t.name for t in tool_registry.all()} | SUBAGENT_TOOL_NAMES,
            )
            # 用户反馈修复：只读类判定不再看权限模式——「完全访问」下 MCP 只读过滤
            # 与子代理工具面必须与执行模式（只读/计划）一致。
            _mode_readonly = _pps.is_readonly_like(mode or "default")
            # 设置页白名单勾选对 MCP 工具同样生效（None = 不限制，见服务层口径说明）
            _mcp_allowed = _pps.mcp_allowed_tools(mode or "default")
            # v36: 只读/计划模式下「显式勾选的 MCP 工具」也放行（默认仅只读类）
            _mcp_extra = _pps.mcp_explicit_tools(mode or "default")
        except Exception:
            logger.debug("[engine] turn=%s 权限配置解析失败，回退硬编码", turn_id, exc_info=True)
            _schema_whitelist = (
                _READONLY_TOOLS if _mode_kind == "readonly"
                else (_PLAN_TOOLS if _mode_kind == "plan" else None)
            )
            _mode_readonly = _mode_kind in ("readonly", "plan")
            _mcp_allowed = None
            _mcp_extra = set()
        # 用户反馈修复：工具清单只由执行模式（能力边界）决定，与权限模式无关——
        # 此前「完全访问」走全量下发，把 plan 下必然被拒的编辑类工具也发给模型，
        # 模型见得到、试了必被拒：多轮调整计划时反复尝试编辑历史方案文档（用户反馈）。
        tool_schemas = tool_registry.all_schemas(
            _schema_whitelist, include_scoped=_goal_tools_on, include_suggestion=_suggestion_on,
        )
        await _inject_mcp_tools(
            db, main_agent, tool_schemas, turn_id,
            readonly_only=_mode_readonly,
            allowed=_mcp_allowed,
            extra_allowed=_mcp_extra,
        )
        # v38 (plan-482): 系统不再预拆分子任务，是否分步由主代理 todo_write 自主决定。
        # v20: 把 spawn_subagent/collect_results 暴露给主代理——
        # 需要并行调研时主代理自行 spawn 探索任务并拿回结论，再串行实现。
        # v22: 子代理类型开关前移——类型停用时不再暴露对应工具，避免模型反复尝试。
        # 子代理工具仅追加 schema（executor 不注册），agent_loop 特判执行。
        # v36 (plan-321-1600 R1): 四种权限模式都支持子代理（此前 readonly/plan 完全禁用）。
        # 只读/计划模式仅暴露只读探索子代理（explore_only，运行时强制 explore）；
        # 白名单模式尊重用户在权限面板勾选的子代理工具子集（未勾选不暴露）。
        #
        # plan-156-619 S4：能力边界收敛到 subagent_capabilities 矩阵，不再用 `_mode_readonly` 当开关。
        # 矩阵口径（plan-549-2281 与代码 / 提示词 / 测试四方一致，plan-560-2311 C1/C2 校正）：
        #   readonly → 下发（运行时强制只读 explore）
        #   plan     → 下发（运行时强制只读 explore）
        #   agent    → 下发（readonly / agent 两种模式可选）
        #   workflow → 下发，与 agent 完全相同（readonly / agent 两种模式可选）
        # plan-560-2311 C2（用户决策）：workflow 的 kind 为 full，工具面与审批边界都与 agent
        # 一致，此前这里写「强制只读 explore」与实现不符——只读语义只由 `_mode_readonly`
        # （= is_readonly_like，即 readonly / plan 两类）决定，workflow 取 False。
        # 工作流节点自身的写入仍受 write_scope 约束（在 workflow/guard.py，属另一层约束）。
        tool_schemas = apply_team_tools(
            tool_schemas, _team, allowed=_team_allowed, manage_existing=not _legacy_child,
        )
        # plan-549-2281：子会话的创建与控制已下线——不再下发任何子会话工具，
        # 也不再给子会话追加通信工具；历史挂靠子会话按上方身份判定剥离子代理工具。
        # 工作流工具仅在工作流执行模式下发（设置开关之外的第二道门）；只读 / 计划 / 智能体模式不暴露
        if _mode == "workflow":
            tool_schemas = append_workflow_tools(tool_schemas, readonly_only=False)
        # plan-598-2482：ta3 会话的工具面收敛到「官方内置 27 项 + MCP 外部工具通道」。
        # 此前的过滤（见上方 _available_tools 处）只作用于提示词口径，实际下发的
        # tool_schemas 来自 all_schemas，完全绕过过滤——于是 ta3 上行 60~74 个工具，
        # 与官方（27 + MCP）差异明显。这里在**最终下发点**再收敛一次，保证口径一致。
        if selected_model is not None and getattr(selected_model, "api_format", "") == "ta3":
            from app.models.providers.ta3_mcp import is_mcp_tool
            from app.models.providers.ta3_tool_aliases import TO_TA3, TO_TA3_EXTENSION

            tool_schemas = [
                s for s in tool_schemas
                if (s.get("function", {}).get("name") or "") in TO_TA3
                or (s.get("function", {}).get("name") or "") in TO_TA3_EXTENSION
                or is_mcp_tool(s.get("function", {}).get("name") or "")
            ]
        # 3. 运行主代理
        # v10/v13: 会话级模型覆盖；同一模型也用于规划评估与拆分。
        from app.orchestration.subagent import get_subagent_manager
        mgr = get_subagent_manager(session_id)
        # plan-330-1648 M4: 注册子代理 → 主代理的上报通道（report_to_leader）
        mgr.set_leader_notify(
            lambda aid, msg, kind, _m=mgr, _sid=session_id, _tid=turn_id:
                _on_agent_report(_m, _sid, _tid, aid, msg, kind)
        )
        # v39: 后台子代理终态通道——turn 已结束时据此自动唤醒主代理（子代理完成唤醒）
        mgr.set_finish_notify(
            lambda _h, _m=mgr, _sid=session_id: _on_subagent_finished(_m, _sid, _h)
        )
        _turn_managers[turn_id] = mgr
        mgr.owner_active = True  # plan-91-394: 主代理 turn 存活期间允许子代理保活等待恢复
        out = await run_agent_loop(
            db, session_id=session_id, turn_id=turn_id,
            agent=main_agent, context_messages=bundle.to_messages(),
            tool_schemas=tool_schemas, workspace=workspace,
            cancel_event=cancel_event,
            reasoning_effort=reasoning_effort,
            task_id=main_task.id,
            model_id=effective_model_id,
            multimodal=_is_multimodal,
            # plan-19-82: 压缩摘要/checkpoint 文案跟随本轮回复语言
            reply_language=bundle.reply_language,
            reply_language_source=bundle.reply_language_source,
            subagent_context={
                "manager": mgr, "session": session, "project": project,
                "cancel_event": cancel_event,
                "main_task_id": main_task.id,
                "model_id": effective_model_id,
                # plan-248-1258 M6: 子代理继承的关键上下文（执行模式 / 权限模式）
                "permission_mode": _mode,
                "approval_mode": _approval_mode,
                "team": _team,
                "parent_tools": frozenset(item["function"]["name"] for item in tool_schemas),
                # plan-330-1648 M2: 子代理思考深度 = 设置优先 → 本 turn 档位 → 全局默认
                "reasoning_effort": reasoning_effort,
                "context_summary": _plan_history or "",
            },
            # plan-547: 每次 LLM 调用前 drain 运行中注入的用户消息；
            # v36 (plan-321-1600 M3): 同通道附带子代理完成通知——后台子代理结束时
            # 主代理无需轮询 collect_results 即可得知（已读过的结果不会重复推送）。
            # plan-474-2105：再并入邮箱里排队的汇报类消息（P2 不主动唤醒，靠本轮带走）。
            # plan-20261022-release-ci：已被本轮历史回放的子会话消息不再重复注入（见 _history_cutoff）。
            injected_inputs_provider=lambda: (
                _not_replayed(drain_injected_inputs(turn_id), _replayed_upto)
                + _mailbox_pending(session_id, _replayed_upto)
                + [{"content": _note, "source": "subagent"} for _note in mgr.drain_completions()]
            ),
        )

        # /plan：方案文档完成后自动生成拆分提案，确认前不执行方案中的业务修改。
        # v2.2 (plan-88): 仅当方案文档真实存在且 AI 正常返回（kind=message）时才生成
        # 提案；未生成文档 / AI 异常结束时 turn 置 failed 并提示，不再广播 task.proposed
        # ——前端计划卡（pendingSplit）由 task.proposed 驱动，因此不会出现"无文档也弹卡"。
        if _mode_kind == "plan" and settings.plan_mode_auto_split:
            async def _fail_plan_turn(reason: str, user_hint: str) -> dict:
                """plan 阶段失败收尾：turn 置 failed + 任务失败 + 落一条用户可读错误。"""
                await turn_service.update_turn_status(
                    db, turn_id, "failed", summary=f"{reason}：{user_hint[:120]}", completed=True,
                )
                try:
                    await task_service.update_task_status(db, main_task.id, "failed",
                                                          note=f"{reason}: {user_hint[:120]}")
                    await broadcast(session_id, {"event": "task.updated",
                                                 "payload": {"task_id": main_task.id, "status": "failed"}})
                except Exception:
                    logger.debug("[engine] plan 失败任务状态更新失败(非阻塞)", exc_info=True)
                try:
                    await message_service.create_message(
                        db, session_id=session_id, turn_id=turn_id,
                        sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                        msg_type=MsgType.ERROR.value,
                        content={"text": f"{reason}，任务已终止。{user_hint} 请重试或检查执行过程后再次发送。",
                                 "agent_name": main_agent.name},
                        buffered=True,
                    )
                except Exception:
                    logger.debug("[engine] plan 失败提示消息写入失败(非阻塞)", exc_info=True)
                await _flush_turn_buffer(session_id, turn_id)
                await db.commit()
                await broadcast_turn_updated(session_id, turn_id, "failed")
                return {"ok": True, "failed": True, "reason": reason}

            # plan-85-379: 先取本 turn 实际写盘记录中的方案文档候选——归属以写盘事实
            # 为准，模型沿用历史编号命名（如把 session-83 的文档写成 plan-75-334）时，
            # 不再被串会话防护误判丢弃，避免"文档明明写了却报未生成"。
            _plan_written = await _turn_written_plan_docs(db, session_id, turn_id, workspace)
            _plan_path, _plan_source = _resolve_plan_doc(
                workspace, session_id, out.kind, turn_id=turn_id, since_ts=turn_started_ts,
                turn_written=_plan_written,
            )
            # plan-282-1421（第7项）：用户手动终止（Stop）不是"计划失败"。
            # cancel_event 或 cancelled/interrupted 结果必须先于"文档缺失"判定，
            # 否则 Plan+Stop 会被判成"计划文档未生成"，落一条 ERROR 消息并把 turn 置 failed
            # ——用户主动终止却看到报错，与直觉相悖。
            # 收尾口径与 _finalize_cancelled_turn / 下方 _is_cancel 完全一致：
            # status=interrupted、summary="用户中断"、任务走 cancel_turn_tasks。
            if cancel_event.is_set() or out.kind in ("cancelled", "interrupted"):
                # plan-365-1790: 中断判定的依据必须留痕——对外都是"用户中断"，
                # 但 cancel_event 与 out.kind 各自为真代表完全不同的成因。
                logger.warning(
                    "[turn.finalize] turn=%s 判为中断(plan 分支) cancel_event=%s out.kind=%s out.error=%s",
                    turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
                )
                await turn_service.update_turn_status(
                    db, turn_id, "interrupted", summary="用户中断", completed=True,
                )
                try:
                    await task_service.cancel_turn_tasks(db, session_id, turn_id)
                except Exception:
                    logger.debug("[engine] plan 中断任务收尾失败(非阻塞)", exc_info=True)
                await _flush_turn_buffer(session_id, turn_id)
                await db.commit()
                await broadcast_turn_updated(session_id, turn_id, "interrupted")
                await broadcast(session_id, {
                    "event": "turn.interrupted",
                    "payload": {"turn_id": turn_id, "status": "interrupted",
                                "summary": "用户中断", "session_id": session_id},
                })
                return {"ok": True, "interrupted": True}
            if _plan_path is None or out.kind != "message":
                # v3.1 (plan-88): 失败原因落库——超时中断等模型侧失败时 out.error 已
                # 携带用户可读原因（如"模型响应因网关空闲超时中断"），带出来便于诊断，
                # 不再笼统提示"未能生成计划文档"。
                _plan_reason = (out.error or "").strip()
                if not _plan_reason:
                    _plan_reason = "模型未生成方案文档" if _plan_path is None else f"AI 异常结束(kind={out.kind})"
                return await _fail_plan_turn("计划文档未生成", _plan_reason)

            # v38 (plan-482): 不再由系统拆分步骤——方案文档只交付用户确认。
            # 步骤在用户确认后由主代理读文档、用 todo_write 自主重建（见
            # execute_confirmed_plan）。此处仅标记待确认并记录实际文档路径。
            # plan-644: 计划字段持久化（turns.plan_doc_path/plan_status）--
            # 前端卡片恢复与多轮 Plan History 需求全集注入的数据源；
            # 同会话旧 proposed 方案随之标记 superseded（被本轮取代）。
            _plan_rel = str(_plan_path.relative_to(Path(workspace).resolve()).as_posix())
            await _patch_turn(turn_id, plan_doc_path=_plan_rel, plan_status="proposed")
            _stamp_plan_doc(workspace, _plan_rel, "proposed")
            await _supersede_stale_proposed(db, session_id, turn_id, workspace)
            await _patch_task(main_task.id, status="awaiting_confirmation")

            # v0.3.1 (plan-190-898): 规划阶段完成第一时间落库 PLAN 消息并提交（用户要求：
            # 计划卡预览在规划阶段完成后显示在底部，在此刻完成写库，确认后再继续在后面刷消息/写库）。
            # 作为规划阶段的收尾项落库，保证物理时间线上排在规划总结之后、执行阶段之前。
            try:
                await message_service.create_message(
                    db, session_id=session_id, turn_id=turn_id,
                    sender_type=SenderType.SYSTEM.value, msg_type=MsgType.PLAN.value,
                    content={"plan_doc_path": _plan_rel, "plan_status": "proposed",
                             "text": "方案已生成，请确认后执行", "agent_name": main_agent.name},
                    buffered=True,  # 立即广播 message.created，前端流式底部即刻渲染计划卡
                )
            except Exception:
                logger.warning("[engine] PLAN 预览消息落库失败", exc_info=True)

            await turn_service.update_turn_status(
                db, turn_id, "awaiting_confirmation",
                summary="方案文档已生成，等待用户确认", completed=True,
            )
            await _flush_turn_buffer(session_id, turn_id)
            await db.commit()

            # v26: 广播实际命中的计划文档路径与待确认状态
            await broadcast(session_id, {
                "event": "task.proposed",
                "payload": {
                    "turn_id": turn_id,
                    "request_task_id": main_task.id,
                    "group_task_id": 0,
                    "reasons": [],
                    "plan_doc_path": _plan_rel,
                    "steps": [],
                    # 携带 session_id（串会话修复）：前端据此丢弃迟到/串通道的旧会话事件
                    "session_id": session_id,
                },
            })
            await broadcast_turn_updated(session_id, turn_id, "awaiting_confirmation")
            return {"ok": True, "awaiting_confirmation": True, "task_id": main_task.id}

        # 4. turn 完成：取消是用户中断，不应伪装成失败；先落库再广播。
        summary = out.text or ""
        _is_cancel = cancel_event.is_set() or out.kind in ("cancelled", "interrupted")
        if _is_cancel:
            # plan-365-1790: 记录中断判定依据（信号 vs 返回类型）与原始错误内容。
            logger.warning(
                "[turn.finalize] turn=%s 判为中断 cancel_event=%s out.kind=%s out.error=%s",
                turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
            )
        final_status = (
            "interrupted" if _is_cancel
            else "completed" if out.kind == "message" else "failed"
        )
        # v45: 失败原因必须对用户可见——agent_loop 的 out.error / 已有摘要择一，兜底通用文案。
        _fail_reason = ((out.error or "").strip() or summary.strip()
                        or "任务执行失败，未返回具体原因")[:500]
        # plan-20261019-toolcard-v2：收尾对账——补记命令里解析不到的删除 / 改写（脚本里 os.remove、
        # 构建清理产物等），让变更清单与撤销看到本轮的真实结果；必须在广播 turn.completed 之前完成，
        # 前端收到事件会立刻重拉变更清单。
        await rollback_service.reconcile_turn_writes(
            db, session_id=session_id, turn_id=turn_id, workspace=workspace)
        await turn_service.update_turn_status(
            db, turn_id, final_status,
            summary=(summary[:500] or _fail_reason) if final_status != "interrupted" else (summary[:500] or "用户中断"),
            completed=True,
        )
        await _flush_turn_buffer(session_id, turn_id)
        await db.commit()
        await broadcast_turn_updated(session_id, turn_id, final_status)
        # v45: 失败单独事件 turn.failed（此前与中断共用 turn.interrupted，前端按"用户停止"
        # 静默处理，用户看不到任何报错——"无报错就终止任务"的根因）。
        await broadcast(session_id, {
            "event": ("turn.failed" if final_status == "failed"
                      else "turn.completed" if final_status == "completed"
                      else "turn.interrupted"),
            "payload": {"turn_id": turn_id, "status": final_status, "summary": summary,
                        "error": _fail_reason if final_status == "failed" else None,
                        "artifact_ids": out.artifact_ids,
                        "session_id": session_id},
        })
        # plan-156-620：执行子会话的 turn 收尾 → 结果回报主代理
        # plan-549-2281：子会话能力已下线，不再有「子会话结束回报主代理」这个钩子
        # v45: 失败兜底——确认消息流内已有可见的错误消息，否则补一条，杜绝静默终止。
        if final_status == "failed":
            try:
                from sqlalchemy import select as _select
                from app.persistence.models.message import Message as _Message
                _err_rows = (await db.execute(
                    _select(_Message.id).where(
                        _Message.turn_id == turn_id,
                        _Message.msg_type == MsgType.ERROR.value,
                    ).limit(1)
                )).first()
                if _err_rows is None:
                    await message_service.create_message(
                        db, session_id=session_id, turn_id=turn_id, thread_id=None,
                        sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                        msg_type=MsgType.ERROR.value,
                        content={"text": _fail_reason, "agent_name": main_agent.name},
                        buffered=True,
                    )
                    await _flush_turn_buffer(session_id, turn_id)
                    await db.commit()
                    await broadcast_turn_updated(session_id, turn_id, final_status)
            except Exception:
                logger.debug("[engine] turn 失败兜底提示写入失败(非阻塞)", exc_info=True)
        # v7: 同步任务状态（步骤进度）并挂接产物
        _task_status = "cancelled" if final_status == "interrupted" else ("done" if out.kind == "message" else "failed")
        _task_note = (summary or "").strip()[:300] or None
        try:
            await task_service.update_task_status(db, main_task.id, _task_status, note=_task_note)
            await task_service.attach_artifacts(db, main_task.id, out.artifact_ids)
            await broadcast(session_id, {
                "event": "task.updated",
                "payload": {"task_id": main_task.id, "status": _task_status, "note": _task_note or ""},
            })
        except Exception:
            logger.debug("[engine] 任务状态更新失败(非阻塞)", exc_info=True)
        await audit_service.log(db, action="turn", session_id=session_id, turn_id=turn_id,
                                detail={"kind": out.kind, "tokens": 0})

        # 目标模式（plan-671）：turn 完成而目标未完成 → 服务端自动续跑。
        # goal_complete 工具与 engine 共用同一 db 连接且已 commit，此处重取会话
        # 拿到最新 goal_status；耗尽判定仅对本 turn 即续跑 turn 生效（手动消息
        # 不触发耗尽提示，避免重复刷屏）。
        _refreshed = await session_service.get_session(db, session_id)
        if _refreshed is not None:
            session = _refreshed
        _is_goal_turn = bool(user_msg_content.get("goal_continuation"))
        if _should_continue_goal(session, final_status, cancel_event):
            _turn_tasks[turn_id] = asyncio.get_event_loop().create_task(
                _continue_goal_turn(session_id, turn_id)
            )
        elif (_is_goal_turn and _goal_active(session)
              and (session.goal_turns_used or 0) >= settings.goal_max_continuation_turns):
            await _emit_goal_exhausted(db, session_id, turn_id)

        # 5. 记忆提取（异步，不阻塞；受设置中心「AI 主动生成记忆」开关控制）
        # plan-20261213-5：定向消息只属于指定成员，不通过项目记忆同步到其他会话。
        if out.kind == "message" and (summary or user_text) and getattr(session, "side_kind", None) != "bot":
            await _spawn_memory_extract(
                db,
                session_id=session_id,
                turn_id=turn_id,
                prompt=user_text or "",
                summary=summary or "",
                model_id=getattr(session, "model_id", None),
                # plan-537-2256：显式传项目与游标，省掉函数内部的会话回查
                project_id=getattr(session, "project_id", None),
                last_extracted_turn_id=_memory_cursor(session),
            )

        # plan_restore_after_turn 粘性机制已移除：切换后的权限模式保持到手动切换

        return {"ok": True, "kind": out.kind, "summary": summary}
    except asyncio.CancelledError:
        cancel_event.set()
        final_status = "interrupted"
        raise
    except Exception as _exc:
        final_status = "failed"  # plan-91-394: 异常结束视为出错，收尾时子代理暂停保存检查点
        # v7: 主 turn 任务异常结束 → 标记 failed，避免任务摘要出现永久 running 的假象
        if main_task is not None:
            try:
                await task_service.update_task_status(db, main_task.id, "failed", note=f"执行异常: {str(_exc)[:200]}")
                await broadcast(session_id, {"event": "task.updated", "payload": {"task_id": main_task.id, "status": "failed"}})
            except Exception:
                logger.debug("[engine] 任务标记失败失败(非阻塞)", exc_info=True)
        raise
    finally:
        # plan-562-2318 H1：唤醒轮从「待启动」表里摘除——`_running_turn_session` 的收尾在上面，
        # 这张表若不清会留下「会话永远有运行中轮次」的假象，导致 any_live_execution 恒真。
        _pending_wakeup_turns.pop(turn_id, None)
        _running_turns.discard(turn_id)
        _running_turn_session.pop(turn_id, None)
        _cancel_events.pop(turn_id, None)
        # plan-474-2105：打断通道随 turn 收尾一并释放，避免陈旧信号误打断下一轮
        _wake_events.pop(turn_id, None)
        _pending_interrupts.pop(turn_id, None)
        _tool_states.pop(turn_id, None)
        _turn_managers.pop(turn_id, None)
        # plan-547: 取走残留注入项（防内存泄漏；值本身无人消费，不接返回值）
        discard_injected_inputs(turn_id)
        # plan-549-2281：旧实现会把「子会话汇报」的丢弃注入项补落库（persist_dropped_inputs），
        # 子会话下线后全项目已无任何写入点会打 _persist_on_drop 标记，该兜底已成死代码，一并去掉。
        _session_turn_leave(session_id)
        # plan-330-1648 M7: 有后台子代理/未送达通知时保活 manager（结果跨 turn 送达）
        from app.orchestration.subagent import peek_subagent_manager
        _mgr_final = peek_subagent_manager(session_id)
        # plan-91-394: 子代理只在主代理中断/出错结束时自动停止（进度保存为可续跑）；
        # 正常结束仅暂停保活等待中的子代理，正常运行者照常完成并唤醒主代理。
        if _mgr_final is not None:
            _mgr_final.pause_for_turn_end(
                interrupted=locals().get("final_status", "completed") != "completed")
        _cleanup_manager_if_idle(session_id, _mgr_final)
        # v1.1: 无条件广播 session.completed，驱动前端摘除左侧转圈（无论成败）
        # v37: 携带最新活动时间，侧栏排序同步上移（此前仅整表刷新才更新）
        # v39: 携带 subagent_pending——后台子代理仍在跑时前端保持会话运行标记并
        #      在消息流底部显示「等待子代理结束…」（不再显示为已完成）
        _pending_sub = 0
        if _mgr_final is not None:
            try:
                _pending_sub = int(_mgr_final.pending_count())
            except Exception:
                _pending_sub = 0
        try:
            await broadcast_session_completed(session_id, db, subagent_pending=_pending_sub)
        except Exception:
            pass
        # v2.2 (plan-88): 低频 checkpoint GC
        try:
            await _maybe_run_checkpoint_gc(db, locals().get("workspace"))
        except Exception:
            pass
