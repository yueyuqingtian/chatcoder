"""Agent 推理循环（v2：主/子代理统一，当前实际生效实现）。

职责：流式模型调用 + 思考/文本广播 + 工具执行 + token 预算 + 产物抽取 + 回滚写盘埋点。
由 engine.start_turn（主代理）与 subagent.SubagentManager（子代理）统一调用。
旧版 agent_runtime.py（v0.1 团队编排路径）已废弃删除。
"""
import asyncio
import json as json
import logging as logging
import re as re
import time as time
import uuid as uuid
from collections.abc import Callable
from dataclasses import dataclass as dataclass, field as field
from types import SimpleNamespace as SimpleNamespace
from sqlalchemy import select as select
from sqlalchemy.ext.asyncio import AsyncSession
from app.services.attachment_service import run_attachment_io as run_attachment_io
from app.core.config import settings
from app.core.enums import MsgType, SenderType
from app.gateway.ws import manager as _ws_manager
from app.models.registry import get_model_registry
from app.models.response_text import strip_context_marker as strip_context_marker
from app.models.schemas import ChatMessage, ChatRequest as ChatRequest
from app.orchestration.agent_events import broadcast
from app.orchestration.call_recovery import (
    Failure as _CallFailure, RecoveryCancelled as RecoveryCancelled, RetryBudget as RetryBudget,
    classify_failure as classify_failure, recover_model_call as recover_model_call,
)
from app.orchestration.approval_policy import (
    can_run_in_parallel as can_run_in_parallel, normalize_approval_mode, normalize_execution_mode,
)
from app._diag import log_tool_error as log_tool_error, summarize_args as summarize_args
from app.persistence.database import async_session_factory
from app.orchestration.tools import ToolContext as ToolContext, ToolResult as ToolResult, tool_executor as tool_executor
from app.orchestration.tools.read_cache import read_cache_for as read_cache_for
from app.orchestration.tools.registry import tool_registry as tool_registry
from app.orchestration.workflow.tools import (
    WORKFLOW_TOOL_NAMES as WORKFLOW_TOOL_NAMES, run_workflow_tool as run_workflow_tool,
)
from app.services import hook_service, message_service, rollback_service, task_service as task_service

# 兼容原导出；所有阶段都接收同一个运行状态，不引入全局会话表。
from .loop_response import (
    MAX_TOOL_OUTPUT_CHARS as MAX_TOOL_OUTPUT_CHARS, _CONTEXT_OVERFLOW_MARKERS as _CONTEXT_OVERFLOW_MARKERS,
    _INLINE_THINKING_TAGS as _INLINE_THINKING_TAGS, _INLINE_THINKING_TAG_RE as _INLINE_THINKING_TAG_RE,
    _INSPECT_PAYLOAD_CHARS as _INSPECT_PAYLOAD_CHARS,
    _InlineThinkingStreamSplitter as _InlineThinkingStreamSplitter, _PATH_EXT_RE as _PATH_EXT_RE,
    _PERMANENT_HINTS as _PERMANENT_HINTS, _PLAN_CORRECTION_DRAFT_CHARS as _PLAN_CORRECTION_DRAFT_CHARS,
    _PLAN_CORRECTION_MAX as _PLAN_CORRECTION_MAX, _READ_PATH_TOOLS as _READ_PATH_TOOLS,
    _STREAM_CHUNK_SIZE as _STREAM_CHUNK_SIZE, _STREAM_INTERVAL as _STREAM_INTERVAL,
    _TRANSIENT_HINTS as _TRANSIENT_HINTS, _WRITE_TOOL_REQUIRED_ARGS as _WRITE_TOOL_REQUIRED_ARGS,
    _broadcast_turn_status as _broadcast_turn_status,
    _filter_degenerate_tool_calls as _filter_degenerate_tool_calls,
    _is_context_overflow_error as _is_context_overflow_error,
    _is_substantive_thinking as _is_substantive_thinking,
    _is_transient_failure_text as _is_transient_failure_text, _present_tool_output as _present_tool_output,
    _report_credential as _report_credential, _retry_exhausted_text as _retry_exhausted_text,
    _retry_plan as _retry_plan, _retry_stream_call as _retry_stream_call,
    _retry_wait_seconds as _retry_wait_seconds, _split_inline_thinking as _split_inline_thinking,
    _wait_retry_interval as _wait_retry_interval,
)
from .loop_history import (
    _compact_persistent_or_fallback as _compact_persistent_or_fallback,
    _is_memory_pairing_balanced as _is_memory_pairing_balanced,
    _prune_messages_for_compaction as _prune_messages_for_compaction,
    resolve_compact_thresholds as resolve_compact_thresholds, resolve_used_tokens as resolve_used_tokens,
)
from .loop_runtime import (
    ABORTED_BEFORE_DISPATCH as ABORTED_BEFORE_DISPATCH, _INTERRUPT_SOURCE_LABEL as _INTERRUPT_SOURCE_LABEL,
    _NEVER_PARALLEL_TOOLS as _NEVER_PARALLEL_TOOLS, _PARALLEL_TOOL_LIMIT as _PARALLEL_TOOL_LIMIT,
    _SUBAGENT_DENIED as _SUBAGENT_DENIED, _agent_started_extra as _agent_started_extra,
    _already_done as _already_done, _append_aborted_tool_calls as _append_aborted_tool_calls,
    _deny_tool_for_identity as _deny_tool_for_identity, _desktop_obs_scene as _desktop_obs_scene,
    _injected_content as _injected_content, _interrupt_source_label as _interrupt_source_label,
    _interruptible_for as _interruptible_for, _parallel_batches as _parallel_batches,
    _poll_cancel as _poll_cancel, _poll_cancel_or_wake as _poll_cancel_or_wake,
    _run_parallel_batch as _run_parallel_batch,
)
from .loop_tools import (
    _GIT_READONLY_SUBCMDS as _GIT_READONLY_SUBCMDS, _KEEP_TOOL_IMAGES as _KEEP_TOOL_IMAGES,
    _MCP_READONLY_WORDS as _MCP_READONLY_WORDS, _PRUNE_TOOL_IMAGES_CHUNK as _PRUNE_TOOL_IMAGES_CHUNK,
    _SCREEN_TOOL_PREFIXES as _SCREEN_TOOL_PREFIXES, _WRITE_TOOLS as _WRITE_TOOLS,
    _emit_agent_msg as _emit_agent_msg, _fallback_after_text as _fallback_after_text,
    _fallback_before_text as _fallback_before_text, _line_change_stat as _line_change_stat,
    _make_approval_emitter as _make_approval_emitter, _prune_tool_images as _prune_tool_images,
    _register_pre_checkpoint as _register_pre_checkpoint, _resolve_write_record as _resolve_write_record,
    _should_scan_workspace_tool as _should_scan_workspace_tool, _truncate_args as _truncate_args,
    _write_kind_to_bin as _write_kind_to_bin,
)
from .loop_stream import (
    _anext_with_cancel as _anext_with_cancel, _chat_with_cancel as _chat_with_cancel,
    _is_stream_timeout as _is_stream_timeout, _opening_language_mismatch as _opening_language_mismatch,
    _response_failure_reason as _response_failure_reason,
    _stream_chat_and_broadcast as _stream_chat_and_broadcast,
)
from .loop_notify import (
    _BG_REMINDER_STEP_GAP as _BG_REMINDER_STEP_GAP, _EFFORT_RANK as _EFFORT_RANK,
    _SUBAGENT_REMINDER_STEP_GAP as _SUBAGENT_REMINDER_STEP_GAP, _WAIT_WOKEN_NOTE as _WAIT_WOKEN_NOTE,
    _as_bool as _as_bool, _await_background_subagents as _await_background_subagents,
    _build_bg_running_reminder as _build_bg_running_reminder,
    _build_subagent_quota_reminder as _build_subagent_quota_reminder,
    _build_subagent_running_reminder as _build_subagent_running_reminder,
    _format_elapsed_zh as _format_elapsed_zh, _has_injected_inputs as _has_injected_inputs,
    _looks_like_effort_typo as _looks_like_effort_typo, _mode_kind as _mode_kind,
    _question_waiter_alive as _question_waiter_alive, _run_report_to_leader as _run_report_to_leader,
    _running_subagents_note as _running_subagents_note,
    _should_emit_running_reminder as _should_emit_running_reminder,
    _subagent_concurrency_rejection as _subagent_concurrency_rejection,
    _subagent_context_snapshot as _subagent_context_snapshot, lowest_open_effort as lowest_open_effort,
    resolve_operator_effort as resolve_operator_effort, resolve_subagent_readonly as resolve_subagent_readonly,
)
from .loop_dispatch import (
    _run_subagent_tool as _run_subagent_tool,
)
from .loop_frame import AgentOutput as AgentOutput, LoopScope, LoopState, StepBudget, StepHints, ToolTrail
from .loop_request import prepare_step
from .loop_recovery import request_step
from .loop_usage import account_step
from .loop_actions import dispatch_step

ws_manager = _ws_manager
CallFailure = _CallFailure
logger = logging.getLogger(__name__)


async def run_agent_loop(
    db: AsyncSession,
    *,
    session_id: int,
    turn_id: int,
    agent,
    context_messages: list[ChatMessage],
    tool_schemas: list[dict],
    workspace: str,
    max_steps: int | None = None,
    cancel_event: asyncio.Event | None = None,
    token_budget: int | None = None,
    subagent_context: dict | None = None,
    # plan-330-1648 M4: 子代理侧的双向通信上下文（manager + agent_id），
    # 用于 report_to_leader 上报/提问；主代理为 None。plan-541-2264：子代理一律后台执行，
    # 不再携带「是否同步阻塞」标记。
    subagent_comm: dict | None = None,
    # plan-547: 运行中注入的用户消息提供方（每次 LLM 调用前 drain，返回注入项列表）
    injected_inputs_provider: Callable[[], list[dict]] | None = None,
    reasoning_effort: str | None = None,
    # plan-330-1648 M1: 子代理运行模式（按类型锁定：explore=readonly / general=default）。
    # 显式传入时**不再读取会话 permission_mode**——子代理不继承主代理的计划/只读模式。
    subagent_mode: str | None = None,
    task_id: int | None = None,
    model_id: int | None = None,
    multimodal: bool = False,
    # plan-19-82: 本轮回复语言（zh/en/auto），用于压缩摘要与 checkpoint 文案对齐
    reply_language: str = "auto",
    reply_language_source: str = "user",
    # plan-91-394: 断点续跑检查点回调——每步开始时把当前 messages 列表引用交给调用方。
    # 列表原地追加，调用方持有引用即可在失败/暂停时读到最新进度（压缩重建时会再次回调）。
    checkpoint_sink: Callable[[list], None] | None = None,
) -> AgentOutput:
    """运行单个 agent 推理循环。

    context_messages 已由 context_manager 组装（system + developer + 历史 + 指令）。
    subagent_context: 主代理专用，含子代理管理能力（spawn_subagent/collect_results 工具）。
    multimodal: 当前模型支持图片输入时，read_attachment/view_image 的图片结果
    会以 image_url 内容块追加一条 user 消息，让模型真正"看到"图片（v15）。
    reply_language: 本轮语言，压缩路径据此生成同语言摘要，避免英文 checkpoint 污染回复语言。
    """
    agent_id = agent.id
    agent_name = agent.name
    # v0.3.1: 缓存 agent 标量属性——写失败恢复路径会 rollback 主 db 会话使 agent 对象过期，
    # 之后任何属性访问都会触发同步 reload 抛 MissingGreenlet（SQLAlchemy xd2s）。
    # 提前取为局部变量双保险（agent_id/agent_name 原已有缓存）。
    agent_kind = agent.kind
    agent_model_id = getattr(agent, "model_id", None)
    thread_id = None if agent_kind == "main" else agent_id  # 子代理消息进自己的线程

    # plan-474-2105：调用方身份（工具权限的二次防御依据）。
    # 子代理：由主代理派生，subagent_comm 非空或 agent 行 kind≠main；
    # 子会话：本身就是会话，靠 sessions.side_parent_id 判定——每个 turn 只查一次。
    _caller_is_subagent = bool(subagent_comm) or agent_kind != "main"
    _caller_is_subsession = False
    _room_member = False
    try:
        from app.persistence.models.message import Session as _IdentSession
        _ident_row = await db.get(_IdentSession, session_id)
        _room_member = getattr(_ident_row, "side_kind", None) == "bot"
        _caller_is_subsession = bool(
            _ident_row is not None and getattr(_ident_row, "side_parent_id", None)
        )
    except Exception:
        logger.debug("[agent] turn=%s 会话身份判定失败(按主会话处理)", turn_id, exc_info=True)
    # plan-549-2281：子代理的任务标题——审批卡据此显示「来自子代理 #N「标题」」。
    # 子代理的 agent.name 是任务标题的截断（40 字符，见 spawn 处），主代理侧为空。
    _caller_task_title = str(getattr(agent, "name", "") or "") if _caller_is_subagent else ""

    # v2.2 (对齐 zcode 3.12): 会话权限模式（executor 审批门前决策）
    # plan-330-1648 M1: 子代理按类型锁定运行模式（subagent_mode），**不继承会话模式**——
    # 否则主代理处于 plan 模式时，子代理会被 executor 的 plan 规则拒绝写业务文件，
    # 并被“未写计划文档”的纠偏逻辑反复催写 ai/chatcoder-plan-*.md（用户反馈 Bug）。
    permission_mode = "agent"
    if subagent_mode:
        permission_mode = normalize_execution_mode(str(subagent_mode))
        logger.info(
            "[agent] 子代理 turn=%s 执行模式=%s（按类型锁定，不继承会话模式）",
            turn_id, permission_mode,
        )
    else:
        try:
            from app.persistence.models.message import Session as _Session
            _sess = await db.get(_Session, session_id)
            permission_mode = normalize_execution_mode(getattr(_sess, "permission_mode", None))
        except Exception:
            logger.warning("[agent] turn=%s 读取会话执行模式失败，用 agent", turn_id, exc_info=True)

    # plan-549-2281：排队消息（运行中「立即发送」）也要带上派发子代理的提醒。
    # 与 turn 开始时的完整提示同一套开关：设置关闭或该模式不下发子代理工具时为空串。
    # 子代理自身与历史挂靠子会话（side_parent_id 非空）都不带——它们没有派发工具。
    from app.orchestration.prompts.subagent_dispatch import subagent_dispatch_hint
    _parallel_reminder = subagent_dispatch_hint(
        permission_mode, full=False,
        is_subagent=_caller_is_subagent, is_legacy_child=_caller_is_subsession,
    )

    _team = (subagent_context or {}).get("team")
    if _team is not None:
        _parallel_reminder = _team.notice() if _team.available() else ""
    _member_tool_names = (
        frozenset(schema["function"]["name"] for schema in tool_schemas)
        if _caller_is_subagent and getattr(agent, "subagent_profile_name", None) else None
    )

    _workspace_read_only = _member_tool_names is not None and permission_mode == "readonly"

    # plan-75-332: 权限模式（ask / auto / full）——与执行模式正交，注入本 turn 所有
    # ToolContext（主代理/子代理共用此入口）。子代理同样继承会话权限模式：子代理的
    # 写操作也应按用户所选口径裁决，不因是子代理就绕开询问。
    approval_mode = "ask"
    try:
        from app.persistence.models.message import Session as _SessionPM
        _sess_pm = await db.get(_SessionPM, session_id)
        approval_mode = normalize_approval_mode(getattr(_sess_pm, "approval_mode", None))
    except Exception:
        logger.warning("[agent] turn=%s 读取权限模式失败，用 ask", turn_id, exc_info=True)

    # v3.0 (plan-88): 沙箱模式。
    # plan-75-332：**已废弃、不再参与任何判定**（read-only / danger-full-access 的
    # 硬边界已由「执行模式 × 权限模式」取代）。保留计算仅为兼容子代理快照与
    # ta3 提示词段的旧参数位，避免改动面外溢。
    sandbox_mode = "workspace-write"
    try:
        from app.services import config_service
        _eff = await config_service.effective_config(db, project_path=workspace)
        sandbox_mode = str(_eff.get("sandbox_mode") or "workspace-write")
        if sandbox_mode == "workspace-write" and settings.sandbox_mode != "workspace-write":
            sandbox_mode = settings.sandbox_mode
    except Exception:
        logger.warning("[agent] turn=%s 读取沙箱模式失败，用 workspace-write", turn_id, exc_info=True)

    # 解析 provider（v10: 会话级模型覆盖优先——engine 传入 session.model_id，
    # 优先于 agent.model_id，解决"配置无默认模型 + 页面会话选择模型"不可用问题）
    registry = get_model_registry()
    provider, reason = None, None
    # plan-248-1258 M2.2: 记住解析所用的 Model 行，凭据轮询时据此重建 provider
    _cur_model = None
    if model_id is not None:
        from app.persistence.models.model_reg import Model
        _cur_model = await db.get(Model, model_id)
        provider, reason = await registry.get_provider_for_model(db, _cur_model)
    if provider is None:
        # plan-271-1364 回归修复：回落 agent 绑定模型时**不要**用它的原因覆盖已有的具体原因。
        # 此前无条件 `provider, reason = await get_provider_for_agent(...)`，把 model_id 路径的
        # 真实失败原因（如 workbuddy_login_required / provider_disabled）冲成
        # no_default_configured，用户只看到误导性的"模型不可用(no_default_configured)"。
        _primary_reason = reason
        _fb_provider, _fb_reason = await registry.get_provider_for_agent(db, agent)
        if _fb_provider is not None:
            provider = _fb_provider
            reason = _fb_reason
            if getattr(agent, "model_id", None):
                from app.persistence.models.model_reg import Model as _Model
                _cur_model = await db.get(_Model, agent.model_id)
        else:
            # 回落同样失败：主路径有具体原因时保留（更贴近真实故障）；
            # v36 修复：主路径无原因（如 model_id 未传）时用回落原因兜底，
            # 否则 reason 停留在 None → 对外显示「模型不可用(None)」，错误信息为空。
            reason = _primary_reason or _fb_reason
    # plan-156-620：续读提示里的工具调用写法跟随当前模型（Ta3 会话用伪装名 / 伪装参数键）
    from app.orchestration.output_paging import set_ta3_visible
    set_ta3_visible(getattr(_cur_model, "api_format", "") == "ta3")
    # plan-20261019-desktop-precision：工具按模型族选坐标口径（电脑操控），模型名随 ToolContext 下发。
    # 提前取成标量：写失败恢复会 rollback 主 db，之后再访问 ORM 属性会触发同步 reload。
    _tool_model_name = str(getattr(_cur_model, "name", "") or "")
    # plan-20261019-desktop-precision：本轮上下文里的工具截图消息（按出现顺序），超量时裁掉较早的
    _tool_image_msgs: list[ChatMessage] = []
    if provider is None:
        await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                              agent_id=agent_id, agent_name=agent_name,
                              msg_type=MsgType.ERROR,
                              content={"text": f"模型不可用({reason})", "agent_name": agent_name})
        return AgentOutput(kind="skipped", error=reason)

    # plan-248-1258 M2.2: 凭据轮询状态——已失败的凭据 id 集合 + 已上报成功的集合
    _failed_creds: set[int] = set()
    _ok_reported: set[int] = set()
    # v21: thinking 模式开关 —— provider 支持 thinking 参数（DeepSeek/GLM/Kimi 系）
    # 且本轮 effort 非 none 时开启（对齐 deepseek-harness：thinking:{type:"enabled"} + effort）。
    # 修复：此前只发 reasoning_effort、从不发 thinking，DeepSeek 官方网关不识别
    # reasoning_effort，思考模式从未生效 → 同一模型显得"笨"。
    # v29: 三态语义——True 显式开启；False 用户选择档位 none，要求**显式关闭**思考
    # （各 provider 按自身协议翻译成 disabled / enable_thinking=false；协议无关闭
    # 字段的供应商保持不下发）；None 不触碰该字段（未指定档位 / provider 不支持思考）。
    _thinking_flag: bool | None = None
    _eff = reasoning_effort or (settings.agent_reasoning_effort if tool_schemas and _member_tool_names is None else None)
    _eff_norm = (_eff or "").strip().lower()
    try:
        if _eff_norm == "none":
            _thinking_flag = False
            logger.info("[agent] turn=%s 思考档位为 none，显式关闭思考", turn_id)
        elif (_eff_norm and settings.agent_thinking_enabled
              and hasattr(provider, "supports_thinking") and bool(provider.supports_thinking())):
            _thinking_flag = True
            logger.info("[agent] turn=%s 启用 thinking 模式 (effort=%s)", turn_id, _eff)
    except Exception:
        logger.debug("[agent] turn=%s thinking 能力判断失败(非阻塞)", turn_id, exc_info=True)

    if max_steps is None:
        max_steps = settings.agent_max_steps
    # 0 或负数表示不限制步数（使用大数值兜底循环安全）
    is_unlimited_steps = (max_steps <= 0)
    loop_step_limit = 10_000_000 if is_unlimited_steps else max_steps

    # 启动时打印压缩阈值诊断日志（plan-599-2520：阈值口径 = 已使用 / 总窗口）
    # 历史事故都源于「日志报 90%，实际按更低的点压缩」：先是扣满 1/4 窗口的输出预留
    # （65% 触发），后又按 min(输出上限, 阈值以上余量, 窗口 15%) 扣（80% 触发）。
    # 现在单次最大输出完全不参与阈值计算，日志里的数字就是真实触发点。
    try:
        from app.orchestration.token_counter import get_agent_context_window
        _diag_window = await get_agent_context_window(db, agent, model_id=model_id)
        if _diag_window < 100000:
            logger.warning(
                "[agent] turn=%s agent_window=%d 过小(<100k)，用默认 500000 兜底",
                turn_id, _diag_window,
            )
            _diag_window = 500000
        _diag_ratio = settings.auto_compact_threshold_ratio
        _diag = resolve_compact_thresholds(_diag_window, _diag_ratio)
        logger.info(
            "[agent] turn=%s agent_context_window=%d, 压缩阈值=%.0f%% (%d tokens)，"
            "已使用达到该值即压缩（单次最大输出 %d 不参与计算）",
            turn_id, _diag_window,
            _diag_ratio * 100, _diag["configured"],
            int(settings.agent_max_output_tokens or 0),
        )
    except Exception:
        logger.warning("[agent] turn=%s 压缩阈值诊断日志获取失败", turn_id, exc_info=True)

    await broadcast(session_id, {
        "event": "agent.started",
        "payload": {"agent_id": agent_id, "kind": agent_kind, "name": agent_name,
                    "turn_id": turn_id, **(await _agent_started_extra(agent))},
    })
    # plan-522-2209：把本轮使用的提示词版本记进日志。此前提示词改动无从追溯——
    # 线上出现行为差异时只能翻 git 历史猜是哪次改动生效的。
    try:
        from app.orchestration.prompts import PROMPT_VERSION as _PROMPT_VERSION

        logger.info("[agent] turn=%s prompt_version=%s", turn_id, _PROMPT_VERSION)
    except Exception:
        pass
    await broadcast(session_id, {
        "event": "agent.updated",
        "payload": {"agent_id": agent_id, "status": "running"},
    })

    messages = list(context_messages)
    total_tokens = 0
    final_text = ""
    write_paths: list[str] = []
    # plan-20261019-toolcard-v2：本轮已登记过写前备份的文件（相对工作区路径）——每个文件每轮只备份首次写盘前的样子
    _ckpt_registered: set[str] = set()
    # plan-20261018-operator-boost：操作路线沉淀守卫——本轮完成了 GUI 操作却没沉淀时，收尾前提醒一次
    from app.orchestration.op_route_guard import OpRouteGuard
    _route_guard = OpRouteGuard(enabled=bool(getattr(settings, "desktop_recipe_enabled", True)))
    # v2.2 (对齐 zcode 3.9): todo 提醒机制——模型维护的执行清单连续 N 步未更新时注入提醒
    _todo_active = False       # 本 turn 是否已创建过清单
    _todo_updated_at_step = 0  # 清单最后一次更新的步数
    # v3.0 (plan-88): 规划模式纠偏提醒——模型未写入 ai/chatcoder-plan-*.md 时
    # 注入系统提醒。v3.1 (plan-102): 纠偏允许重试最多 _PLAN_CORRECTION_MAX 次
    # （部分 thinking 模型把方案写进思考内容后直接结束，从不调用 fs_write，
    #  一次提示往往不够）。
    _plan_correction_tries = 0
    # v6.5: 估算校准系数 -- 用 API 真实 prompt_tokens 动态校准估算值。
    # 字节/4 对中文偏高，不同模型/网关分词差异大，静态常量无法精准。
    # 每次拿到 API 真实值就更新系数，用于前置压缩估算，实现自适应精准压缩。
    # 校准系数按模型跨轮保留（进程内）：此前每次运行都从 1.0 重来，前几步的前置压缩判断总是偏离真实占用
    _calib_key = str(model_id or "default")
    # plan-527-2218: 系数按模型持久化（token_counter 落盘 store），重启后仍有效
    from app.orchestration.token_counter import get_calibration_factor as _get_calib
    _calib_factor = _get_calib(_calib_key)  # real / est
    # plan-599-2520: 「已使用」判断基数——上一次 API 真实 prompt_tokens，以及那次请求前的原始估算。
    # 前置检查以真实值为基数、只补新增内容，避免估算系数把历史偏差重复放大（见 resolve_used_tokens）。
    # 压缩重写上下文后归零，退回全量估算口径。
    _last_real_prompt = 0
    _last_est_raw = 0
    # v2.2 (对齐 zcode 3.14): 重复工具调用检测——工具名+参数签名 → 连续次数
    _call_sigs: dict[str, int] = {}
    _last_sig: str | None = None  # 上一次执行的工具签名（连续重复判定用）
    # 待注入提醒（下一步循环构建 api_messages 后追加，避免被重建丢弃）
    _pending_reminders: list[str] = []
    # plan-64-291: 运行中子代理提醒的节流状态——等待期纪律需「持续在场」。
    # 主代理一旦在等待期开始自己干，就没有机制把它拉回来（用户实测：子代理仍在跑，
    # 主代理却把它的活干了，最终重复劳动、token 与时间双倍消耗）。
    _sub_mgr_for_reminder = (subagent_context or {}).get("manager") if subagent_context else None
    _subagent_reminded_sig: tuple[int, ...] = ()
    _subagent_reminded_at_step = 0
    # plan-20261115-subagent-quota：零在跑时的额度提醒节流游标。初始化为负间隔，
    # 保证本轮第一次进入（step 0/1）就注入一次额度——派发前就知道上限，不必撞到拒绝才发现。
    _subagent_quota_reminded_at_step = -_SUBAGENT_REMINDER_STEP_GAP
    # plan-20261020-bgtask：本轮自己启动、仍在运行的后台命令提醒的节流状态
    _bg_reminded_sig: tuple[str, ...] = ()
    _bg_reminded_at_step = 0
    # S12（plan-41-197）：user_prompt_submit 钩子——每轮任务开始时触发，
    # 提示词型钩子的文本并入本轮首批提醒（fail-open，不影响主流程）。
    try:
        for _hr in await hook_service.run_hooks(
            db, "user_prompt_submit",
            {"session_id": session_id, "turn_id": turn_id, "agent_kind": agent_kind},
        ):
            _inj = (_hr or {}).get("inject")
            if _inj:
                _pending_reminders.append(f"[钩子提示词]\n{_inj}")
    except Exception:
        logger.debug("[agent] user_prompt_submit 钩子执行失败(不阻断)", exc_info=True)
    # v31 (plan-89): 本 turn 是否已执行过工具（有产出）——空响应判定依据：
    # 已有产出时 finish=stop 空响应 = 任务完成正常结束（对齐 zcode/AI SDK），
    # 不重试不报错；零产出时保留重试兜底瞬时故障。
    _tool_executed = False
    # 本轮开始时刻（epoch 秒，惰性读取一次；判断文件是否「本轮才创建」用）
    _turn_t0_box: list[float | None] = []
    # plan-547 C1: 进度提醒计数——连续 N 步无面向用户的文字输出时注入提醒
    _steps_since_last_text = 0
    # plan-547 C3: 最近一次 todo_write 的清单全集（plan 模式每步注入状态标记）
    _last_todos: list[dict] = []
    # plan-19-82 增强（对齐 ZCode runtime-reminders）：周期性重申的步数游标。
    # 语言纪律/规则此前只在上下文构建时静态注入一次，长 turn 内会被工具结果稀释；
    # 这里按步重新注入，频率由 settings.language_reminder_interval /
    # rules_reminder_interval 控制（0 = 禁用）。
    _lang_reminded_at_step = 0
    _rules_reminded_at_step = 0
    # 语言漂移检测：记录已因"输出语言与锚定语言不符"注入过提醒的次数，
    # 避免模型持续英文时每步都注入（徒增上下文，且重复提醒无增量信息）。
    _lang_drift_reminders = 0

    # L3.1（plan-340-1705）：电脑操控的「场景标签 × 思考量」观测缓冲。
    # 只有本步真正调过 desktop_* 工具才非空——普通任务全程为空，零开销、零日志噪音。
    # 写操作集合用于区分「看了界面再动作」与「只是读取」两种场景。
    _desktop_write_tools = frozenset({
        "desktop_click", "desktop_type", "desktop_keys", "desktop_scroll", "desktop_batch",
        "desktop_focus", "desktop_apps",
    })
    _obs_tools: list[tuple[str, bool]] = []

    _pending_compact_tokens = 0

    scope = LoopScope(
        db=db, session_id=session_id, turn_id=turn_id, thread_id=thread_id, agent=agent, agent_kind=agent_kind,
        agent_id=agent_id, agent_model_id=agent_model_id, agent_name=agent_name, workspace=workspace,
        model_id=model_id, model=_cur_model, tool_schemas=tool_schemas, permission_mode=permission_mode,
        approval_mode=approval_mode, sandbox_mode=sandbox_mode, cancel_event=cancel_event,
        token_budget=token_budget, reasoning_effort=reasoning_effort, multimodal=multimodal,
        reply_language=reply_language, reply_language_source=reply_language_source,
        thinking_flag=_thinking_flag, injected_inputs_provider=injected_inputs_provider,
        subagent_context=subagent_context, subagent_comm=subagent_comm, is_subagent=_caller_is_subagent,
        is_subsession=_caller_is_subsession, caller_task_title=_caller_task_title, room_member=_room_member,
        team=_team, member_tool_names=_member_tool_names, workspace_read_only=_workspace_read_only,
        parallel_reminder=_parallel_reminder, reminder_manager=_sub_mgr_for_reminder,
        tool_model_name=_tool_model_name, desktop_write_tools=_desktop_write_tools,
    )
    state = LoopState(
        messages=messages, final_text=final_text, provider=provider, failed_creds=_failed_creds,
        ok_reported=_ok_reported,
        budget=StepBudget(
            calib_key=_calib_key, calib_factor=_calib_factor, last_real_prompt=_last_real_prompt,
            last_est_raw=_last_est_raw, pending_compact_tokens=_pending_compact_tokens,
            steps_since_last_text=_steps_since_last_text, total_tokens=total_tokens,
        ),
        hints=StepHints(
            pending_reminders=_pending_reminders, todo_active=_todo_active,
            todo_updated_at_step=_todo_updated_at_step, last_todos=_last_todos,
            subagent_reminded_sig=_subagent_reminded_sig, subagent_reminded_at_step=_subagent_reminded_at_step,
            subagent_quota_reminded_at_step=_subagent_quota_reminded_at_step, bg_reminded_sig=_bg_reminded_sig,
            bg_reminded_at_step=_bg_reminded_at_step, lang_reminded_at_step=_lang_reminded_at_step,
            rules_reminded_at_step=_rules_reminded_at_step, lang_drift_reminders=_lang_drift_reminders,
        ),
        tools=ToolTrail(
            executed=_tool_executed, call_sigs=_call_sigs, last_sig=_last_sig, route_guard=_route_guard,
            observations=_obs_tools, images=_tool_image_msgs, first_output=_turn_t0_box,
            checkpoint_keys=_ckpt_registered, write_paths=write_paths,
        ),
    )
    try:
        for step in range(1, loop_step_limit + 1):
            # plan-91-394: 每步开始登记检查点引用（列表原地追加，失败/暂停时读到的即最新进度）
            if checkpoint_sink is not None:
                try:
                    checkpoint_sink(state.messages)
                except Exception:
                    logger.debug("[agent] checkpoint 回调失败(非阻塞)", exc_info=True)
            if cancel_event and cancel_event.is_set():
                logger.warning("[agent] task turn=%s 收到中断信号", turn_id)
                return AgentOutput(kind="cancelled", error="任务被用户中断")

            await asyncio.sleep(0)

            prepared = await prepare_step(scope, state, step)
            response = await request_step(scope, state, step, prepared)
            if isinstance(response, AgentOutput):
                return response
            if not await account_step(scope, state, step, prepared, response):
                break
            if response.tool_calls:
                decision = await dispatch_step(scope, state, step, response)
                if isinstance(decision, AgentOutput):
                    return decision
                if decision:
                    break
                continue

            # ── v43: 主代理收工等待后台子代理（会话保持运行，直到子代理结束）──
            # 语义：后台子代理运行时主代理可继续并行工作；主代理做完自己的事（本步无工具
            # 调用、准备结束 turn）而子代理仍在跑时，turn **不结束**——保持会话 running
            # 并阻塞等待（前端状态行显示「等待子代理结束…」，左侧转圈、输入框停止按钮可中断），
            # 子代理结束后把完成报告注入同一 turn 继续（不伪造用户消息、不新开唤醒轮）。
            # pending=0 时同样取一次未送达报告：子代理在模型生成期间完成的通知不丢。
            _sub_mgr = (subagent_context or {}).get("manager")
            if _sub_mgr is not None:
                _wait_notes = await _await_background_subagents(
                    _sub_mgr, session_id=session_id, turn_id=turn_id,
                    thread_id=thread_id, cancel_event=cancel_event,
                )
                if _wait_notes is None:
                    return AgentOutput(kind="cancelled", error="任务被用户中断")
                if _wait_notes:
                    # plan-64-289: 本步正文先固化落库再续跑——收工步（无工具调用）的正文
                    # 原本只在 turn 真正结束时落库（见下方「最终文本」），而此处 turn 要延续，
                    # 这段「等待汇报」便永不落库：它只留在前端流式缓冲里，随后被下一轮的
                    # token.done 覆盖 → 表现为「等待汇报消失、新内容刷到上方思考块」。
                    # 直写（非 buffered）保证 message.created 先于下一轮流式到达。
                    if response.content:
                        await message_service.create_message(
                            db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                            sender_type=SenderType.AGENT.value, sender_id=agent_id,
                            msg_type=MsgType.TEXT.value,
                            content={"text": response.content, "agent_name": agent_name},
                        )
                    logger.info("[agent] turn=%s 注入 %d 条子代理完成报告，继续本 turn",
                                turn_id, len(_wait_notes))
                    state.messages.append(ChatMessage(
                        role="user",
                        content=(
                            "[系统] 后台子代理有新进展，以下是它们的完成报告或提示。"
                            "请整合结论并继续推进任务（若有子代理在等你答复，用 send_to_subagent 回复）；"
                            "不要复述本条提示。\n\n"
                            + "\n\n".join(_wait_notes)
                        ),
                    ))
                    continue

            # plan-20261018-operator-boost：GUI 操作完成却未沉淀路线 → 注入一次提醒再走一步
            _route_note = state.tools.route_guard.reminder()
            if _route_note:
                if response.content:
                    await message_service.create_message(
                        db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                        sender_type=SenderType.AGENT.value, sender_id=agent_id,
                        msg_type=MsgType.TEXT.value,
                        content={"text": response.content, "agent_name": agent_name},
                    )
                    state.messages.append(ChatMessage(role="assistant", content=response.content))
                logger.info("[agent] turn=%s 注入操作路线沉淀提醒", turn_id)
                state.messages.append(ChatMessage(role="user", content=_route_note))
                continue

            # 最终文本
            state.final_text = response.content or ""
            # plan-330-1648 M1: 计划文档纠偏**只对主代理生效**——子代理不参与规划流程，
            # 运行模式已按类型锁定（不再继承会话 plan），此处再显式限定 agent_kind，
            # 彻底消除"子代理被系统反复催写 ai/chatcoder-plan-*.md"的现象。
            if (agent_kind == "main" and _mode_kind(permission_mode) == "plan"
                    and not any(p.replace("\\", "/").startswith("ai/chatcoder-plan") or "/ai/chatcoder-plan" in p.replace("\\", "/") for p in state.tools.write_paths)):
                if _plan_correction_tries < _PLAN_CORRECTION_MAX:
                    _plan_correction_tries += 1
                    _draft = (response.thinking or "")[:_PLAN_CORRECTION_DRAFT_CHARS]
                    _reminder = (
                        "[系统提醒] 当前处于【规划模式】，你尚未创建/写入方案文档！\n"
                        "注意：你刚才的思考/回复内容【不会】被自动保存为方案文档，"
                        "只有通过 fs_write 工具把内容写入 `ai/chatcoder-plan-"
                        f"{session_id}-{turn_id}.md` 文件才算完成。\n"
                        "请立即调用 fs_write 工具，将完整的方案规划内容写入该文件，"
                        "不要仅在对话中回复文字或思考。"
                    )
                    if _draft.strip():
                        _reminder += (
                            "\n\n【你的思考草稿（可直接整理为文档内容，"
                            "但必须通过 fs_write 写入才算完成）】\n"
                            + _draft
                        )
                    logger.info(
                        "[agent] turn=%s 规划模式纠偏 %d/%d 次（模型未写 ai/ 计划文档，"
                        "注入思考草稿 %d 字符）",
                        turn_id, _plan_correction_tries, _PLAN_CORRECTION_MAX, len(_draft),
                    )
                    state.messages.append(ChatMessage(
                        role="assistant",
                        content=state.final_text,
                    ))
                    state.messages.append(ChatMessage(
                        role="user",
                        content=_reminder,
                    ))
                    # plan-64-289: 与子代理续跑同理——纠偏续跑时本步正文也需先固化落库，
                    # 否则它只留在前端流式缓冲里、被下一轮的 token.done 覆盖（内容丢失 + 错位）。
                    # 直写（非 buffered）保证 message.created 先于下一轮流式到达。
                    if state.final_text:
                        await message_service.create_message(
                            db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                            sender_type=SenderType.AGENT.value, sender_id=agent_id,
                            msg_type=MsgType.TEXT.value,
                            content={"text": state.final_text, "agent_name": agent_name},
                        )
                    continue

            if state.final_text:
                await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                                      agent_id=agent_id, agent_name=agent_name,
                                      msg_type=MsgType.TEXT,
                                      content={"text": state.final_text, "agent_name": agent_name})
            break

        else:
            state.final_text = response.content if "response" in locals() else ""
            if not state.final_text and not state.tools.executed:
                # v31 (plan-89): 零产出 + 耗尽步数 = 真实失败（保持 error）
                _limit_desc = "不限制" if is_unlimited_steps else str(max_steps)
                await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                                      agent_id=agent_id, agent_name=agent_name,
                                      msg_type=MsgType.ERROR,
                                      content={"text": f"达到步数上限({_limit_desc})，任务未完成", "agent_name": agent_name})
                return AgentOutput(kind="error", error=f"达到步数上限({_limit_desc})")
            # v31 (plan-89): 对齐 zcode/AI SDK stepCountIs 语义——步数上限是停止
            # 条件而非失败条件：本 turn 已有产出或已有内容时正常结束，落非错误提示。
            if state.final_text:
                await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                                      agent_id=agent_id, agent_name=agent_name,
                                      msg_type=MsgType.TEXT,
                                      content={"text": state.final_text, "agent_name": agent_name})
            _limit_desc = "不限制" if is_unlimited_steps else str(max_steps)
            await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                                  agent_id=agent_id, agent_name=agent_name,
                                  msg_type=MsgType.TEXT,
                                  content={"text": f"已达步数上限({_limit_desc})，以上为已完成的执行进度",
                                           "agent_name": agent_name})

        # 产物抽取（v7: 关联到主 turn 对应的任务；task_id 为空时兜底用 turn_id）
        # plan-20261120-non-tool-capture：主代理收尾时从 RollbackWrite 汇总本轮实际净变更文件
        # （覆盖主代理、子代理与命令行/脚本捕获），避免短回复或子代理写盘漏记 MsgType.ARTIFACT。
        effective_write_paths = list(dict.fromkeys(state.tools.write_paths))
        if agent_kind == "main" and workspace:
            try:
                _turn_net = await rollback_service.list_turn_changes(
                    db, session_id=session_id, turn_id=turn_id, workspace=workspace,
                )
                if _turn_net:
                    effective_write_paths = [
                        c["path"] for c in _turn_net if c.get("action") != "deleted"
                    ]
                elif effective_write_paths:
                    # 本轮曾写盘但最终均已净删除（如临时脚本被删）→ 不再留为产物
                    effective_write_paths = []
            except Exception:
                logger.debug("[agent] 汇总本轮净变更产物失败(回退 write_paths)", exc_info=True)

        artifact_ids: list[int] = []
        if (state.final_text and len(state.final_text.strip()) > 10) or effective_write_paths:
            try:
                from app.orchestration.artifacts import extract_and_persist_artifacts
                artifact_ids = await extract_and_persist_artifacts(
                    db, task_id=task_id or turn_id, text=state.final_text or "", write_paths=effective_write_paths,
                )
            except Exception:
                logger.warning("[agent] 产物抽取失败(非阻塞)", exc_info=True)

        # 主代理最终文字与产物也写入主线程（子代理已写 thread）
        if agent_kind == "main" and artifact_ids:
            await message_service.create_message(
                db, session_id=session_id, turn_id=turn_id, thread_id=None,
                sender_type=SenderType.AGENT.value, sender_id=agent_id,
                msg_type=MsgType.ARTIFACT.value,
                content={
                    "artifact_ids": artifact_ids,
                    "agent_name": agent_name,
                    # v7: 携带实际写盘文件列表，前端产物卡片据此展示文件清单
                    "files": effective_write_paths,
                },
            )

        await broadcast(session_id, {
            "event": "agent.completed",
            # plan-20261019-subagent-ghost: 必须带 kind——主代理每轮结束也走这里，
            # 不带类型时前端会把主代理（agent_id=1）记成「子代理 #1」，点开是一个空面板。
            "payload": {"agent_id": agent_id, "kind": agent_kind,
                        "session_id": session_id,
                        "summary": state.final_text, "artifact_ids": artifact_ids},
        })
        return AgentOutput(kind="message", text=state.final_text, artifact_ids=artifact_ids,
                           tokens=state.budget.total_tokens)

    except Exception as e:
        logger.exception("agent loop 异常 turn=%s agent=%s", turn_id, agent_name)
        # 主 db session 可能已因数据库锁冲突处于 rollback-only（见 usage 落库修复），
        # 错误提示改由独立会话补发，确保「AI 异常终止」对用户可见而非静默中断。
        _err_text = f"执行异常: {str(e)[:200]}"
        try:
            await _emit_agent_msg(db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                                  agent_id=agent_id, agent_name=agent_name,
                                  msg_type=MsgType.ERROR,
                                  content={"text": _err_text, "agent_name": agent_name})
        except Exception:
            try:
                async with async_session_factory() as _err_db:
                    await _emit_agent_msg(_err_db, session_id=session_id, turn_id=turn_id,
                                          thread_id=thread_id, agent_id=agent_id,
                                          agent_name=agent_name, msg_type=MsgType.ERROR,
                                          content={"text": _err_text, "agent_name": agent_name})
                    await _err_db.commit()
            except Exception:
                logger.error("[agent] turn=%s 错误提示落库失败: %s", turn_id, str(e)[:200])
        return AgentOutput(kind="error", error=str(e))
