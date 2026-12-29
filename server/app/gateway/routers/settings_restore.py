"""应用启动时恢复配置。旧版迁移和持久化由入口传入，避免引入路由循环依赖。"""
from collections.abc import Callable
from pathlib import Path

from app.core.config import format_retry_intervals, parse_retry_intervals, settings, update_workspace_root
from app.orchestration.context_sanitizer import normalize_context_sanitize_keywords

from .settings_values import (
    _COLLAB_INT_BOUNDS,
    _COLLAB_AGY_MODES, _COLLAB_CC_APPROVALS, _COLLAB_CODEX_APPROVALS,
    _COLLAB_CODEX_SANDBOXES, _COLLAB_MODES, _WORKFLOW_INT_BOUNDS,
    _collab_enum, _composition_mode, _conflict_policy, _isolation_default,
    _notify_mode, _queue_message_mode, _tool_card_form, _tool_card_sections,
)

_Migrate = Callable[[dict], None]


def restore_settings(
    data: dict, *, save_migration: _Migrate, migrate_retry: _Migrate,
    upgrade_desktop: _Migrate,
) -> None:
    path = data.get("workspace_root")
    if path and Path(path).exists():
        update_workspace_root(path)
    # v4.2: 启动时恢复自动审批等持久化设置到运行时 settings
    if "auto_approve_tools" in data:
        settings.auto_approve_tools = bool(data["auto_approve_tools"])
    if "force_approval_tools" in data:
        settings.force_approval_tools = str(data["force_approval_tools"])
    # 审批解释模型：PUT 会写运行时，这里补上启动还原，否则重启后回落为默认（不使用专用模型）
    if "approval_explain_model_id" in data:
        try:
            settings.approval_explain_model_id = int(data["approval_explain_model_id"] or 0) or None
        except (TypeError, ValueError):
            pass
    if "approval_explain_reasoning_effort" in data:
        settings.approval_explain_reasoning_effort = str(data["approval_explain_reasoning_effort"] or "")[:20]
    if "enhanced_search" in data:
        settings.enhanced_search = bool(data["enhanced_search"])
    if "show_todos" in data:
        settings.show_todos = bool(data["show_todos"])
    # plan-156-619 S2：消息搜索入口开关（默认关闭，关闭时只隐藏入口按钮，Ctrl+F 仍可用）
    if "show_message_search" in data:
        settings.show_message_search = bool(data["show_message_search"])
    # 任务完成系统通知档位：与 PUT 同口径夹紧，否则重启后回落为默认档
    if "task_notify_mode" in data:
        settings.task_notify_mode = _notify_mode(data["task_notify_mode"])
    # plan-20261120-queue-message-mode：启动恢复队列消息默认模式
    if "queue_message_mode" in data:
        settings.queue_message_mode = _queue_message_mode(data["queue_message_mode"])
    if "memory_enabled" in data:
        settings.auto_memory_enabled = bool(data["memory_enabled"])
    # plan-20261124-context-sanitize：启动时恢复上下文脱敏开关与自定义关键词清单
    if "context_sanitize_enabled" in data:
        settings.context_sanitize_enabled = bool(data["context_sanitize_enabled"])
    if "context_sanitize_keywords" in data:
        raw_kws = data["context_sanitize_keywords"]
        settings.context_sanitize_keywords = (
            None if raw_kws is None else normalize_context_sanitize_keywords(raw_kws)
        )
    # 采样温度与最大输出：与 PUT 同口径夹紧，启动即生效（否则重启后回落到环境变量或默认值）
    for _fkey in ("agent_tool_temperature", "agent_text_temperature"):
        if _fkey in data:
            try:
                setattr(settings, _fkey, min(2.0, max(0.0, float(data[_fkey]))))
            except (TypeError, ValueError):
                pass
    if "agent_max_output_tokens" in data:
        try:
            settings.agent_max_output_tokens = min(128_000, max(0, int(data["agent_max_output_tokens"])))
        except (TypeError, ValueError):
            pass
    # v45: 启动时恢复异常自动重试策略（旧版「次数 + 间隔」先迁移为间隔序列）
    migrate_retry(data)
    settings.agent_retry_intervals = format_retry_intervals(
        parse_retry_intervals(data.get("agent_retry_intervals", settings.agent_retry_intervals))
    )
    if "browser_enabled" in data:
        settings.browser_enabled = bool(data["browser_enabled"])
    if "browser_headless" in data:
        settings.browser_headless = bool(data["browser_headless"])
    if "suggestion_enabled" in data:
        settings.suggestion_enabled = bool(data["suggestion_enabled"])
    # plan-20261018-operator-boost：电脑操控默认值升级（只升级「仍等于旧默认值」的项，用户改过的不动）
    upgrade_desktop(data)
    # plan-334-1661: 电脑操控相关开关
    # plan-20261019-desktop-precision：截图元素编号 / 点击前校验 / 破坏性词表已移除，旧配置里的键直接忽略
    _DESKTOP_BOOL_KEYS = (
        "desktop_enabled", "desktop_plain_ops_enabled",
        "desktop_require_foreground", "desktop_recipe_enabled",
        # plan-20261019-desktop-targeting：截图附带元素清单（隐藏配置，只读 config.json）
        "desktop_auto_elements",
    )
    for _k in _DESKTOP_BOOL_KEYS:
        if _k in data:
            setattr(settings, _k, bool(data[_k]))
    # 坐标口径（设置页「坐标口径」）：auto 以外的取值才覆盖按模型族自动选择
    if "desktop_coord_mode" in data:
        _mode = str(data["desktop_coord_mode"] or "auto").strip().lower()
        settings.desktop_coord_mode = _mode if _mode in ("auto", "pixel", "norm1000") else "auto"
    if "desktop_screenshot_quality" in data:
        try:
            settings.desktop_screenshot_quality = max(10, min(100, int(data["desktop_screenshot_quality"])))
        except (TypeError, ValueError):
            pass
    if "desktop_screenshot_max_dim" in data:
        try:
            settings.desktop_screenshot_max_dim = max(0, int(data["desktop_screenshot_max_dim"]))
        except (TypeError, ValueError):
            pass
    # v31.2: 启动时恢复代理设置（运行时字段 + 环境变量，供 web 工具走代理）
    if "http_proxy" in data:
        _proxy = str(data["http_proxy"] or "")
        settings.http_proxy = _proxy
        if _proxy:
            os.environ["HTTP_PROXY"] = _proxy
            os.environ["HTTPS_PROXY"] = _proxy
    if "plan_mode_allow_outside_access" in data:
        settings.plan_mode_allow_outside_access = bool(data["plan_mode_allow_outside_access"])
    if "sandbox_mode" in data:
        _sm = str(data["sandbox_mode"])
        if _sm in ("workspace-write", "read-only", "danger-full-access"):
            settings.sandbox_mode = _sm
    # v36 (plan-321-1600 R2): 启动时恢复「工作目录外读取自动审批」开关
    if "auto_approve_outside_read" in data:
        settings.auto_approve_outside_read = bool(data["auto_approve_outside_read"])
    # v36 (plan-321-1600 R3): 启动时恢复「额度自动透支」开关
    if "auto_overdraft_on_quota_exceeded" in data:
        settings.auto_overdraft_on_quota_exceeded = bool(data["auto_overdraft_on_quota_exceeded"])
    # v46: 启动时恢复「额度自动重置」开关
    if "auto_reset_on_quota_exceeded" in data:
        settings.auto_reset_on_quota_exceeded = bool(data["auto_reset_on_quota_exceeded"])
    # plan-278-1391: 启动时恢复压缩触发阈值（默认 0.90，范围 0.50~0.95）
    if "auto_compact_threshold_ratio" in data:
        try:
            _ratio = float(data["auto_compact_threshold_ratio"])
        except (TypeError, ValueError):
            _ratio = None
        if _ratio is not None and 0.50 <= _ratio <= 0.95:
            settings.auto_compact_threshold_ratio = round(_ratio, 2)
    # plan-474-2105: 启动时恢复单会话并发上限（子代理 / 子会话，均为 1~30）
    if "max_concurrent_subagents" in data:
        try:
            settings.max_concurrent_subagents = max(1, min(30, int(data["max_concurrent_subagents"])))
        except (TypeError, ValueError):
            pass
    # plan-549-2281：max_subsessions_per_parent 已删除（子会话创建下线），旧配置里的值不再读取。
    # 复盘修复：三个改名键的迁移统一「写新键 + 删旧键 + 落盘」（与 migrate_retry 同款，
    # 幂等）——此前只把旧值写进运行时、不落新键，配置文件里旧键永存，每次启动都重复迁移。
    _RENAMED_SETTINGS_KEYS = {
        "approval_timeout_sec_subsession": "approval_timeout_sec_child",
        "operator_reasoning_effort": "operator_subagent_effort",
        "operator_subsession_enabled": "operator_subagent_enabled",
    }
    _renamed_dirty = False
    for _old_key, _new_key in _RENAMED_SETTINGS_KEYS.items():
        if _old_key in data:
            data.setdefault(_new_key, data[_old_key])
            data.pop(_old_key, None)
            _renamed_dirty = True
    if _renamed_dirty:
        save_migration(data)
    if "approval_timeout_sec_child" in data:
        try:
            settings.approval_timeout_sec_child = int(data["approval_timeout_sec_child"])
        except (TypeError, ValueError):
            pass
    # plan-156-619 S4d：子会话默认模型与思考深度（设置中心「子代理」面板只留这两项）
    if "subagent_model_id" in data:
        try:
            settings.subagent_model_id = max(0, int(data["subagent_model_id"]))
        except (TypeError, ValueError):
            pass
    if "subagent_reasoning_effort" in data:
        settings.subagent_reasoning_effort = str(data["subagent_reasoning_effort"] or "")[:20]
    if "subagent_explore_enabled" in data:
        settings.subagent_explore_enabled = bool(data["subagent_explore_enabled"])
    if "subagent_execute_enabled" in data:
        settings.subagent_execute_enabled = bool(data["subagent_execute_enabled"])
    if "subagent_enabled" in data:
        settings.subagent_enabled = bool(data["subagent_enabled"])
    # plan-549-2281：subsession_enabled / operator_subsession_enabled 已删除；
    # operator_reasoning_effort 改名 operator_subagent_effort——旧键已在上方统一迁移落盘，这里只认新键。
    if "operator_subagent_effort" in data:
        settings.operator_subagent_effort = str(data["operator_subagent_effort"] or "lowest")[:20]
    # plan-549-2281：「操控子代理」开关（原 operator_subsession_enabled 的等价物）
    if "operator_subagent_enabled" in data:
        settings.operator_subagent_enabled = bool(data["operator_subagent_enabled"])
    # plan-156-619 S7：工具卡栏目的全局默认展开策略
    if "tool_card_sections_expanded" in data:
        settings.tool_card_sections_expanded = bool(data["tool_card_sections_expanded"])
    # plan-20261019-toolcard-v2：工具卡默认形态 / 逐栏默认展开
    if "tool_card_default_form" in data:
        settings.tool_card_default_form = _tool_card_form(data["tool_card_default_form"])
    if "tool_card_section_defaults" in data:
        settings.tool_card_section_defaults = _tool_card_sections(data["tool_card_section_defaults"])
    # 工作流运行时：恢复并发上限 / 返工 / 预算；取值与 PUT 共用同一夹紧口径
    if "workflow_enabled" in data:
        settings.workflow_enabled = bool(data["workflow_enabled"])
    for _flag in (
        "workflow_confirm_before_start",
        "workflow_auto_resume_on_network",
        "workflow_require_checks",
        "workflow_rework_confirm",
        "workflow_auto_merge",
    ):
        if _flag in data:
            setattr(settings, _flag, bool(data[_flag]))
    if "workflow_composition_mode" in data:
        settings.workflow_composition_mode = _composition_mode(data["workflow_composition_mode"])
    if "workflow_conflict_policy" in data:
        settings.workflow_conflict_policy = _conflict_policy(data["workflow_conflict_policy"])
    if "workflow_isolation_default" in data:
        settings.workflow_isolation_default = _isolation_default(data["workflow_isolation_default"])
    for _key, (_lo, _hi) in _WORKFLOW_INT_BOUNDS.items():
        if _key in data:
            try:
                setattr(settings, _key, max(_lo, min(_hi, int(data[_key]))))
            except (TypeError, ValueError):
                pass
    # plan-20261213-collab-overhaul：启动时恢复协作模式配置到运行时 settings。
    if "collab_default_mode" in data:
        settings.collab_default_mode = _collab_enum(data["collab_default_mode"], _COLLAB_MODES, "relay")
    if "collab_codex_sandbox" in data:
        settings.collab_codex_sandbox = _collab_enum(
            data["collab_codex_sandbox"], _COLLAB_CODEX_SANDBOXES, "workspace-write"
        )
    if "collab_codex_approval" in data:
        settings.collab_codex_approval = _collab_enum(
            data["collab_codex_approval"], _COLLAB_CODEX_APPROVALS, "on-request"
        )
    if "collab_agy_mode" in data:
        settings.collab_agy_mode = _collab_enum(data["collab_agy_mode"], _COLLAB_AGY_MODES, "auto")
    if "collab_chatcoder_approval" in data:
        settings.collab_chatcoder_approval = _collab_enum(
            data["collab_chatcoder_approval"], _COLLAB_CC_APPROVALS, "ask"
        )
    for _cflag in (
        "collab_handoff_include_tools",
        "collab_agy_skip_permissions",
        "collab_agy_sandbox",
        "collab_auto_expand_tools",
        "collab_auto_expand_thinking",
        "collab_show_context_bar",
    ):
        if _cflag in data:
            setattr(settings, _cflag, bool(data[_cflag]))
    for _ckey, (_clo, _chi) in _COLLAB_INT_BOUNDS.items():
        if _ckey in data:
            try:
                setattr(settings, _ckey, max(_clo, min(_chi, int(data[_ckey]))))
            except (TypeError, ValueError):
                pass
    for _cstr, _climit in (
        ("collab_system_prompt", 4000),
        ("collab_codex_path", 400),
        ("collab_agy_path", 400),
    ):
        if _cstr in data:
            setattr(settings, _cstr, str(data[_cstr] or "").strip()[:_climit])
    # 已显式保存的子代理开关必须还原到运行时：此前只做“缺失补写”，
    # 用户保存的 false 重启后运行时回落为默认 true，而设置页读文件仍显示关闭。
    # plan-549-2281：subsession_enabled 已删除，这里只剩子代理开关。
    for _key in ("subagent_enabled",):
        if isinstance(data.get(_key), bool):
            setattr(settings, _key, data[_key])
    # plan-156-624：升级默认值——旧版本没有该键时补写为开启并落盘，用户升级后
    # 无需手动去「设置 → 子代理」打开并行分派。只补缺失键：
    # 已存在的 false 是用户显式关闭，不覆盖。
    # plan-549-2281：subsession_enabled 的补写已删除（该键下线）。
    _defaults_added = False
    for _key, _default in (("subagent_enabled", True),):
        if _key not in data:
            data[_key] = _default
            setattr(settings, _key, _default)
            _defaults_added = True
    if _defaults_added:
        save_migration(data)
