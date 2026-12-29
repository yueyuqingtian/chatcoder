"""把已读取的全局设置映射为公开响应，在 GET 和 PUT 后共用。"""
from app.core.config import format_retry_intervals, parse_retry_intervals, settings
from app.core.ripgrep_env import locate_ripgrep
from app.orchestration.context_sanitizer import (
    DEFAULT_CONTEXT_SANITIZE_KEYWORDS, normalize_context_sanitize_keywords,
)

from .settings_models import GlobalSettingsOut
from .settings_values import (
    _COLLAB_AGY_MODES, _COLLAB_CC_APPROVALS, _COLLAB_CODEX_APPROVALS,
    _COLLAB_CODEX_SANDBOXES, _COLLAB_MODES, _WORKFLOW_INT_BOUNDS,
    _collab_enum, _composition_mode, _conflict_policy, _isolation_default,
    _notify_mode, _queue_message_mode, _tool_card_form, _tool_card_sections,
)


def _global_settings_out(data: dict) -> GlobalSettingsOut:
    """按持久化数据组装全局设置响应。

    v46 修复：此前 GET / PUT 各自手写一遍字段列表，v36 新增的
    auto_approve_outside_read 与 auto_overdraft_on_quota_exceeded 只加进了
    请求模型与持久化分支，却漏在这两处回填 —— 用户勾选后值确实已落盘，
    但重新进入面板读到的是类默认值，表现为"没保存成功"。
    现两条路径统一走本函数，新增字段只需改一处，不会再漏。
    """
    return GlobalSettingsOut(
        memory_enabled=data.get("memory_enabled", True),
        global_rules=data.get("global_rules", ""),
        # plan-278-1391: 压缩触发阈值（默认取运行时 settings，即 0.90）
        auto_compact_threshold_ratio=float(
            data.get("auto_compact_threshold_ratio", settings.auto_compact_threshold_ratio)
        ),
        # plan-20261124-context-sanitize：上下文脱敏开关、当前词表（未自定义时回落默认）与内置默认词表
        context_sanitize_enabled=bool(
            data.get("context_sanitize_enabled", settings.context_sanitize_enabled)
        ),
        context_sanitize_keywords=(
            normalize_context_sanitize_keywords(data["context_sanitize_keywords"])
            if "context_sanitize_keywords" in data and data["context_sanitize_keywords"] is not None
            else (
                normalize_context_sanitize_keywords(settings.context_sanitize_keywords)
                if settings.context_sanitize_keywords is not None
                else list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS)
            )
        ),
        default_context_sanitize_keywords=list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS),
        language=data.get("language", "zh"),
        auto_approve_tools=data.get("auto_approve_tools", settings.auto_approve_tools),
        force_approval_tools=data.get("force_approval_tools", settings.force_approval_tools),
        # v2.2: 常规面板补项
        terminal_shell=data.get("terminal_shell", "auto"),
        terminal_font=data.get("terminal_font", ""),
        http_proxy=data.get("http_proxy", ""),
        enhanced_search=data.get("enhanced_search", True),
        ripgrep_source=(_rg.source if (_rg := locate_ripgrep()) else "none"),
        show_todos=data.get("show_todos", True),
        show_message_search=data.get("show_message_search", False),
        # 任务完成系统通知档位（夹紧，缺省回落运行时值；默认 unfocused）
        task_notify_mode=_notify_mode(data.get("task_notify_mode", settings.task_notify_mode)),
        # plan-20261120-queue-message-mode：队列消息模式（夹紧，缺省回落 queue）
        queue_message_mode=_queue_message_mode(data.get("queue_message_mode", settings.queue_message_mode)),
        plan_mode_allow_outside_access=data.get("plan_mode_allow_outside_access", False),
        sandbox_mode=data.get("sandbox_mode", settings.sandbox_mode),
        # v36 (plan-321-1600 R2/R3): 两项自动审批/自动额度开关（回填持久化值）
        auto_approve_outside_read=bool(
            data.get("auto_approve_outside_read", settings.auto_approve_outside_read)
        ),
        auto_overdraft_on_quota_exceeded=bool(
            data.get("auto_overdraft_on_quota_exceeded", settings.auto_overdraft_on_quota_exceeded)
        ),
        # v46: 额度自动重置（与自动透支同为额度恢复开关）
        auto_reset_on_quota_exceeded=bool(
            data.get("auto_reset_on_quota_exceeded", settings.auto_reset_on_quota_exceeded)
        ),
        agent_tool_temperature=data.get("agent_tool_temperature", settings.agent_tool_temperature),
        agent_text_temperature=data.get("agent_text_temperature", settings.agent_text_temperature),
        agent_max_output_tokens=data.get("agent_max_output_tokens", settings.agent_max_output_tokens),
        agent_retry_intervals=format_retry_intervals(
            parse_retry_intervals(data.get("agent_retry_intervals", settings.agent_retry_intervals))
        ),
        browser_enabled=data.get("browser_enabled", settings.browser_enabled),
        browser_headless=data.get("browser_headless", settings.browser_headless),
        suggestion_enabled=bool(data.get("suggestion_enabled", settings.suggestion_enabled)),
        # plan-693-2868：社区仓库地址（空串 = 关闭社区；非法值由 community_service 归一化）
        community_repo=str(data.get("community_repo") or ""),
        # plan-334-1661: 电脑操控（新增字段只需改这里，不会再漏——见本函数 docstring）
        desktop_enabled=data.get("desktop_enabled", getattr(settings, "desktop_enabled", True)),
        desktop_plain_ops_enabled=data.get(
            "desktop_plain_ops_enabled", getattr(settings, "desktop_plain_ops_enabled", True)),
        desktop_require_foreground=data.get(
            "desktop_require_foreground", getattr(settings, "desktop_require_foreground", True)),
        desktop_screenshot_quality=int(data.get(
            "desktop_screenshot_quality", getattr(settings, "desktop_screenshot_quality", 100))),
        desktop_screenshot_max_dim=int(data.get(
            "desktop_screenshot_max_dim", getattr(settings, "desktop_screenshot_max_dim", 0))),
        desktop_recipe_enabled=data.get(
            "desktop_recipe_enabled", getattr(settings, "desktop_recipe_enabled", True)),
        desktop_coord_mode=str(
            data.get("desktop_coord_mode", getattr(settings, "desktop_coord_mode", "auto")) or "auto"),
        # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
        approval_explain_model_id=int(data.get("approval_explain_model_id", 0) or 0),
        approval_explain_reasoning_effort=str(
            data.get("approval_explain_reasoning_effort", "")
            or getattr(settings, "approval_explain_reasoning_effort", "")
            or ""
        ),
        # plan-474-2105: 单会话并发上限
        max_concurrent_subagents=data.get("max_concurrent_subagents", settings.max_concurrent_subagents),
        # plan-156-619 S4d：子会话默认模型 / 思考深度
        subagent_model_id=data.get("subagent_model_id", settings.subagent_model_id),
        subagent_reasoning_effort=data.get("subagent_reasoning_effort", settings.subagent_reasoning_effort),
        subagent_explore_enabled=bool(data.get("subagent_explore_enabled", settings.subagent_explore_enabled)),
        subagent_execute_enabled=bool(data.get("subagent_execute_enabled", settings.subagent_execute_enabled)),
        subagent_enabled=bool(data.get("subagent_enabled", settings.subagent_enabled)),
        # plan-549-2281：subsession_enabled / operator_subsession_enabled 已从响应体移除；
        # 操控思考深度按「新键优先、旧键回落」读取，保证升级用户的旧设置不丢。
        operator_subagent_effort=str(data.get(
            "operator_subagent_effort",
            data.get("operator_reasoning_effort", settings.operator_subagent_effort)) or "lowest"),
        # plan-549-2281：「操控子代理」开关（旧键 operator_subsession_enabled 兼容读一次）
        operator_subagent_enabled=bool(data.get(
            "operator_subagent_enabled",
            data.get("operator_subsession_enabled", settings.operator_subagent_enabled))),
        tool_card_sections_expanded=bool(data.get(
            "tool_card_sections_expanded", settings.tool_card_sections_expanded,
        )),
        tool_card_default_form=_tool_card_form(data.get(
            "tool_card_default_form", settings.tool_card_default_form)),
        tool_card_section_defaults=_tool_card_sections(data.get(
            "tool_card_section_defaults", settings.tool_card_section_defaults)),
        # 工作流运行时：取值在 PUT 与启动恢复时已夹紧，此处只读
        **{k: int(data.get(k, getattr(settings, k))) for k in _WORKFLOW_INT_BOUNDS},
        workflow_enabled=bool(data.get("workflow_enabled", settings.workflow_enabled)),
        workflow_confirm_before_start=bool(
            data.get("workflow_confirm_before_start", settings.workflow_confirm_before_start)
        ),
        workflow_auto_resume_on_network=bool(
            data.get("workflow_auto_resume_on_network", settings.workflow_auto_resume_on_network)
        ),
        workflow_composition_mode=_composition_mode(
            data.get("workflow_composition_mode", settings.workflow_composition_mode)
        ),
        workflow_hot_files=str(data.get("workflow_hot_files", settings.workflow_hot_files) or ""),
        workflow_require_checks=bool(
            data.get("workflow_require_checks", settings.workflow_require_checks)
        ),
        workflow_rework_confirm=bool(
            data.get("workflow_rework_confirm", settings.workflow_rework_confirm)
        ),
        workflow_conflict_policy=_conflict_policy(
            data.get("workflow_conflict_policy", settings.workflow_conflict_policy)
        ),
        workflow_auto_merge=bool(data.get("workflow_auto_merge", settings.workflow_auto_merge)),
        workflow_isolation_default=_isolation_default(
            data.get("workflow_isolation_default", settings.workflow_isolation_default)
        ),
        collab_default_mode=_collab_enum(
            data.get("collab_default_mode", settings.collab_default_mode), _COLLAB_MODES, "relay"
        ),
        collab_handoff_rounds=max(
            0, min(10, int(data.get("collab_handoff_rounds", settings.collab_handoff_rounds)))
        ),
        collab_handoff_max_chars=max(
            1000,
            min(32000, int(data.get("collab_handoff_max_chars", settings.collab_handoff_max_chars))),
        ),
        collab_handoff_include_tools=bool(
            data.get("collab_handoff_include_tools", settings.collab_handoff_include_tools)
        ),
        collab_system_prompt=str(
            data.get("collab_system_prompt", settings.collab_system_prompt) or ""
        )[:4000],
        collab_codex_sandbox=_collab_enum(
            data.get("collab_codex_sandbox", settings.collab_codex_sandbox),
            _COLLAB_CODEX_SANDBOXES,
            "workspace-write",
        ),
        collab_codex_approval=_collab_enum(
            data.get("collab_codex_approval", settings.collab_codex_approval),
            _COLLAB_CODEX_APPROVALS,
            "on-request",
        ),
        collab_codex_path=str(data.get("collab_codex_path", settings.collab_codex_path) or "")[:400],
        collab_agy_mode=_collab_enum(
            data.get("collab_agy_mode", settings.collab_agy_mode), _COLLAB_AGY_MODES, "auto"
        ),
        collab_agy_skip_permissions=bool(
            data.get("collab_agy_skip_permissions", settings.collab_agy_skip_permissions)
        ),
        collab_agy_sandbox=bool(data.get("collab_agy_sandbox", settings.collab_agy_sandbox)),
        collab_agy_path=str(data.get("collab_agy_path", settings.collab_agy_path) or "")[:400],
        collab_chatcoder_approval=_collab_enum(
            data.get("collab_chatcoder_approval", settings.collab_chatcoder_approval),
            _COLLAB_CC_APPROVALS,
            "ask",
        ),
        collab_member_timeout_sec=max(
            0,
            min(7200, int(data.get("collab_member_timeout_sec", settings.collab_member_timeout_sec))),
        ),
        collab_auto_expand_tools=bool(
            data.get("collab_auto_expand_tools", settings.collab_auto_expand_tools)
        ),
        collab_auto_expand_thinking=bool(
            data.get("collab_auto_expand_thinking", settings.collab_auto_expand_thinking)
        ),
        collab_show_context_bar=bool(
            data.get("collab_show_context_bar", settings.collab_show_context_bar)
        ),
    )
