"""系统设置：工作目录、全局规则、记忆开关、AI 规则来源等桌面版可配置项。"""
import json
import logging
import os
from functools import partial, wraps
from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel

from app.core.config import (
    format_retry_intervals,
    parse_retry_intervals,
    settings,
    update_workspace_root,
)
from app.core.user_config_io import (
    config_transaction, read_config_snapshot, recent_config, remember_config, run_config_io, write_config,
)
from app.orchestration.context_sanitizer import normalize_context_sanitize_keywords

from .settings_models import GlobalSettingsIn, GlobalSettingsOut
from .settings_projection import _global_settings_out
from .settings_restore import restore_settings
from .settings_values import (
    _COLLAB_INT_BOUNDS,
    _COLLAB_AGY_MODES, _COLLAB_CC_APPROVALS, _COLLAB_CODEX_APPROVALS,
    _COLLAB_CODEX_SANDBOXES, _COLLAB_MODES, _WORKFLOW_INT_BOUNDS,
    _collab_enum, _composition_mode, _conflict_policy, _isolation_default,
    _notify_mode, _queue_message_mode, _tool_card_form, _tool_card_sections,
    _COMPOSITION_MODES as _COMPOSITION_MODES, _CONFLICT_POLICIES as _CONFLICT_POLICIES,
    _ISOLATION_MODES as _ISOLATION_MODES, _NOTIFY_MODES as _NOTIFY_MODES,
    _QUEUE_MESSAGE_MODES as _QUEUE_MESSAGE_MODES, _TOOL_CARD_SECTIONS as _TOOL_CARD_SECTIONS,
)

router = APIRouter()
logger = logging.getLogger(__name__)

_USER_CONFIG_PATH = Path(
    os.environ.get("CHATCODER_USER_CONFIG", str(Path.home() / ".chatcoder" / "config.json"))
)

# ── AI 规则来源识别 ──
# plan-114-450：来源表统一由 app.orchestration.rules_loader（RULE_SOURCE_LABELS / source_of）提供，
# 路由不再自带一份（此前两份不一致：界面能开关的来源 ≠ 注入时过滤的来源）。


def _is_dir_candidate(path: Path) -> bool:
    """规则候选可能是文件或目录（如 .trae/rules 目录）。"""
    return path.exists()


# ── 通用配置读写 ──

def _load_config() -> dict:
    """读取持久化用户配置。"""
    try:
        if _USER_CONFIG_PATH.exists():
            data = json.loads(_USER_CONFIG_PATH.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def _save_config(data: dict) -> None:
    """写入持久化用户配置。"""
    write_config(_USER_CONFIG_PATH, data)


def _save_startup_config(data: dict) -> None:
    """旧设置迁移写入失败时，已有配置仍可用于启动。"""
    try:
        _save_config(data)
    except OSError:
        logger.debug("启动时无法写入用户配置迁移", exc_info=True)


def _config_route(*, write: bool = False):
    def decorate(handler):
        @wraps(handler)
        async def run(*args, **kwargs):
            call = partial(handler, *args, **kwargs)
            if write:
                def update():
                    with config_transaction(_USER_CONFIG_PATH):
                        return call()
                return await run_config_io(update)
            return await run_config_io(call)
        return run
    return decorate


# ── 工作目录 ──

class WorkspaceOut(BaseModel):
    workspace_root: str
    exists: bool


class WorkspaceIn(BaseModel):
    workspace_root: str


def _persist_workspace(path: str) -> None:
    """持久化工作目录到用户配置文件,下次启动自动恢复。"""
    data = _load_config()
    data["workspace_root"] = path
    _save_config(data)


# plan-20261018-operator-boost：电脑操控默认值修订。键 → (旧默认, 新默认)。
# 设置页「修改即保存」会把整页字段一并落盘，因此「已落盘」不代表用户改过；
# 仍等于旧默认值的项视为未定制，一次性升级为新默认；用户改成其它值的保持不动。
_DESKTOP_DEFAULTS_REV = 2
_DESKTOP_DEFAULT_UPGRADES: dict[str, tuple[object, object]] = {
    "desktop_enabled": (False, True),
    "desktop_screenshot_quality": (75, 100),
    "desktop_screenshot_max_dim": (1600, 0),
}


def _upgrade_desktop_defaults(data: dict) -> None:
    """把仍等于旧默认值的电脑操控配置升级为新默认（幂等，只执行一次）。"""
    try:
        rev = int(data.get("desktop_defaults_rev") or 0)
    except (TypeError, ValueError):
        rev = 0
    if rev >= _DESKTOP_DEFAULTS_REV:
        return
    for key, (old, new) in _DESKTOP_DEFAULT_UPGRADES.items():
        if key in data and data[key] == old:
            data[key] = new
    data["desktop_defaults_rev"] = _DESKTOP_DEFAULTS_REV
    _save_startup_config(data)


def _migrate_retry_policy(data: dict) -> None:
    """异常重试由「次数 + 间隔」改为「间隔标签」：个数即次数，旧次数键迁移后删除（幂等）。

    旧口径：次数少于间隔序列则截断，多于序列则用最后一项补齐，次数为 0 即不重试。
    这里按旧口径展开一次，保证升级前后的重试行为一致。
    """
    if "agent_retry_count" not in data:
        return
    try:
        count = min(20, max(0, int(data.get("agent_retry_count") or 0)))
    except (TypeError, ValueError):
        count = 3
    parsed = parse_retry_intervals(data.get("agent_retry_intervals", "10,20,30"))
    if count == 0:
        expanded: list[float] = []
    else:
        base = parsed or [10.0]
        expanded = (base + [base[-1]] * count)[:count]
    data["agent_retry_intervals"] = format_retry_intervals(expanded)
    data.pop("agent_retry_count", None)
    _save_startup_config(data)


def load_persisted_workspace() -> None:
    """启动时从用户配置恢复工作目录及全局设置。"""
    data = _load_config()
    remember_config(_USER_CONFIG_PATH, data)
    restore_settings(
        data, save_migration=_save_startup_config,
        migrate_retry=_migrate_retry_policy, upgrade_desktop=_upgrade_desktop_defaults,
    )


@router.get("/settings/workspace", response_model=WorkspaceOut)
@_config_route()
def get_workspace() -> WorkspaceOut:
    path = settings.workspace_root
    return WorkspaceOut(workspace_root=os.path.abspath(path), exists=Path(path).exists())


@router.put("/settings/workspace", response_model=WorkspaceOut)
@_config_route(write=True)
def set_workspace(body: WorkspaceIn) -> WorkspaceOut:
    target = Path(body.workspace_root).expanduser()
    target.mkdir(parents=True, exist_ok=True)
    _persist_workspace(str(target))
    update_workspace_root(str(target))
    return WorkspaceOut(workspace_root=str(target.resolve()), exists=True)


@router.get("/settings/global", response_model=GlobalSettingsOut)
async def get_global_settings() -> GlobalSettingsOut:
    """读取全局设置(记忆开关、全局规则、Agent/安全配置、终端/显示选项等)。"""
    # plan-20261118-runtime-question-cache：连续切页走快照，配置写入立即发布，外部编辑在短窗口后重读。
    data = recent_config(_USER_CONFIG_PATH)
    if data is not None:
        return _global_settings_out(data)
    return await run_config_io(_refresh_global_settings)


def _refresh_global_settings() -> GlobalSettingsOut:
    return _global_settings_out(read_config_snapshot(_USER_CONFIG_PATH, _load_config))


class TerminalShellOption(BaseModel):
    value: str
    label: str
    available: bool


class TerminalOptionsOut(BaseModel):
    shells: list[TerminalShellOption]


# 设置项值 → 展示名（auto 恒可用，其余按本机是否装了该 Shell 标注可用性）
_TERMINAL_SHELL_LABELS: tuple[tuple[str, str], ...] = (
    ("pwsh", "PowerShell 7 (pwsh)"),
    ("powershell", "Windows PowerShell"),
    ("cmd", "命令提示符 (cmd)"),
    ("git-bash", "Git Bash"),
)
_TERMINAL_SHELL_VALUES = ("auto",) + tuple(v for v, _ in _TERMINAL_SHELL_LABELS)


def _detect_shells() -> list[TerminalShellOption]:
    """列出全部 Shell 并标注本机是否安装；未安装的照常返回（available=false），由设置页置灰并标注「未安装」。"""
    from app.orchestration.tools.shell_env import shell_available

    return [TerminalShellOption(value="auto", label="自动（按平台默认）", available=True)] + [
        TerminalShellOption(value=value, label=label, available=shell_available(value))
        for value, label in _TERMINAL_SHELL_LABELS
    ]


@router.get("/settings/terminal/options", response_model=TerminalOptionsOut)
@_config_route()
def get_terminal_options() -> TerminalOptionsOut:
    """返回 Shell 列表及本机可用性。终端字体的安装情况由前端探测（渲染端才是字体的最终消费者）。"""
    return TerminalOptionsOut(shells=_detect_shells())


@router.put("/settings/global", response_model=GlobalSettingsOut)
@_config_route(write=True)
def set_global_settings(body: GlobalSettingsIn) -> GlobalSettingsOut:
    """更新全局设置。"""
    data = _load_config()
    updates: dict = {}
    if body.global_rules is not None:
        data["global_rules"] = body.global_rules
    # plan-278-1391: 压缩触发阈值（夹紧到 0.50~0.95，非法值忽略），运行时立即生效
    if body.auto_compact_threshold_ratio is not None:
        try:
            _ratio = float(body.auto_compact_threshold_ratio)
        except (TypeError, ValueError):
            _ratio = None
        if _ratio is not None and 0.50 <= _ratio <= 0.95:
            data["auto_compact_threshold_ratio"] = round(_ratio, 2)
            updates["auto_compact_threshold_ratio"] = round(_ratio, 2)
    # plan-20261124-context-sanitize：上下文脱敏开关与关键词列表（落盘 + 运行时立即生效）
    if body.context_sanitize_enabled is not None:
        _cse = bool(body.context_sanitize_enabled)
        data["context_sanitize_enabled"] = _cse
        updates["context_sanitize_enabled"] = _cse
    if "context_sanitize_keywords" in body.model_fields_set:
        if body.context_sanitize_keywords is None:
            data.pop("context_sanitize_keywords", None)
            updates["context_sanitize_keywords"] = None
        else:
            _kws = normalize_context_sanitize_keywords(body.context_sanitize_keywords)
            data["context_sanitize_keywords"] = _kws
            updates["context_sanitize_keywords"] = _kws
    if body.language is not None:
        data["language"] = body.language
    # v1.0: Agent/安全配置
    if body.auto_approve_tools is not None:
        data["auto_approve_tools"] = body.auto_approve_tools
        updates["auto_approve_tools"] = body.auto_approve_tools
    if body.force_approval_tools is not None:
        data["force_approval_tools"] = body.force_approval_tools
        updates["force_approval_tools"] = body.force_approval_tools
    # v2.2: 常规面板补项
    # 终端 Shell 只认已知取值（非法值回落 auto）；字体名去掉首尾空白并限制长度
    if body.terminal_shell is not None:
        _shell = str(body.terminal_shell or "").strip().lower()
        data["terminal_shell"] = _shell if _shell in _TERMINAL_SHELL_VALUES else "auto"
    if body.terminal_font is not None:
        data["terminal_font"] = str(body.terminal_font or "").strip()[:80]
    if body.http_proxy is not None:
        data["http_proxy"] = body.http_proxy
        # v31.2: 同步运行时 settings（http_client 显式读取，不依赖 trust_env）
        updates["http_proxy"] = body.http_proxy
    if body.enhanced_search is not None:
        data["enhanced_search"] = body.enhanced_search
        updates["enhanced_search"] = body.enhanced_search
    if body.show_todos is not None:
        data["show_todos"] = body.show_todos
        updates["show_todos"] = body.show_todos
    if body.show_message_search is not None:
        data["show_message_search"] = body.show_message_search
        updates["show_message_search"] = body.show_message_search
    # 任务完成系统通知档位（三档，非法值回落 unfocused；前端据此决定是否弹系统通知）
    if body.task_notify_mode is not None:
        _nm = _notify_mode(body.task_notify_mode)
        data["task_notify_mode"] = _nm
        updates["task_notify_mode"] = _nm
    if body.queue_message_mode is not None:
        _qm = _queue_message_mode(body.queue_message_mode)
        data["queue_message_mode"] = _qm
        updates["queue_message_mode"] = _qm
    if body.plan_mode_allow_outside_access is not None:
        data["plan_mode_allow_outside_access"] = body.plan_mode_allow_outside_access
        updates["plan_mode_allow_outside_access"] = body.plan_mode_allow_outside_access
    if body.sandbox_mode is not None:
        if body.sandbox_mode in ("workspace-write", "read-only", "danger-full-access"):
            data["sandbox_mode"] = body.sandbox_mode
            updates["sandbox_mode"] = body.sandbox_mode
    if body.auto_approve_outside_read is not None:
        data["auto_approve_outside_read"] = body.auto_approve_outside_read
        updates["auto_approve_outside_read"] = body.auto_approve_outside_read
    if body.auto_overdraft_on_quota_exceeded is not None:
        data["auto_overdraft_on_quota_exceeded"] = body.auto_overdraft_on_quota_exceeded
        updates["auto_overdraft_on_quota_exceeded"] = body.auto_overdraft_on_quota_exceeded
    # v46: 额度自动重置开关（与自动透支并列的额度恢复手段）
    if body.auto_reset_on_quota_exceeded is not None:
        data["auto_reset_on_quota_exceeded"] = body.auto_reset_on_quota_exceeded
        updates["auto_reset_on_quota_exceeded"] = body.auto_reset_on_quota_exceeded
    if body.memory_enabled is not None:
        # plan-549-2281 复盘修复：memory_enabled 原先在本函数里写两遍（函数开头一遍、
        # 这里一遍），开头那份不同步运行时——两处分支必须收成一处理，否则日后改一处、
        # 落盘值与运行时值就会静默不一致。保留带 settings.auto_memory_enabled 同步的这份。
        data["memory_enabled"] = body.memory_enabled
        updates["auto_memory_enabled"] = body.memory_enabled
    # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
    # 改回「跟随会话」时前端显式传 null，必须用 model_fields_set 区分「未提供」与
    # 「显式清空」：否则 `is not None` 会把清空当成未修改，设置不生效。
    if "approval_explain_model_id" in body.model_fields_set:
        _emid = int(body.approval_explain_model_id or 0)
        data["approval_explain_model_id"] = _emid
        updates["approval_explain_model_id"] = _emid or None
    if "approval_explain_reasoning_effort" in body.model_fields_set:
        _meff = str(body.approval_explain_reasoning_effort or "").strip()
        data["approval_explain_reasoning_effort"] = _meff
        updates["approval_explain_reasoning_effort"] = _meff
    # 采样温度 / 最大输出（设置中心高级项）：夹紧后立即生效；0 输出上限 = 由模型或官方兜底决定
    if body.agent_tool_temperature is not None:
        _tt = min(2.0, max(0.0, float(body.agent_tool_temperature)))
        data["agent_tool_temperature"] = _tt
        updates["agent_tool_temperature"] = _tt
    if body.agent_text_temperature is not None:
        _xt = min(2.0, max(0.0, float(body.agent_text_temperature)))
        data["agent_text_temperature"] = _xt
        updates["agent_text_temperature"] = _xt
    if body.agent_max_output_tokens is not None:
        _mo = min(128_000, max(0, int(body.agent_max_output_tokens)))
        data["agent_max_output_tokens"] = _mo
        updates["agent_max_output_tokens"] = _mo
    # v45: 异常自动重试间隔（标签序列，个数即次数）：非法项丢弃、夹到 0–3600 秒、最多 20 项，运行时立即生效
    if body.agent_retry_intervals is not None:
        _ri = format_retry_intervals(parse_retry_intervals(body.agent_retry_intervals))
        data["agent_retry_intervals"] = _ri
        updates["agent_retry_intervals"] = _ri
    if body.browser_enabled is not None:
        data["browser_enabled"] = bool(body.browser_enabled)
        updates["browser_enabled"] = bool(body.browser_enabled)
    if body.browser_headless is not None:
        data["browser_headless"] = bool(body.browser_headless)
        updates["browser_headless"] = bool(body.browser_headless)
    if body.suggestion_enabled is not None:
        data["suggestion_enabled"] = bool(body.suggestion_enabled)
        updates["suggestion_enabled"] = bool(body.suggestion_enabled)
    # plan-693-2868 §7 P5 第 8 条：社区仓库地址。存原样（归一化在 community_service.repo()），
    # 这样用户改成非法值时不会静默清空，而是下次读取时按「未配置」处理并在日志里留痕。
    if "community_repo" in body.model_fields_set:
        data["community_repo"] = str(body.community_repo or "").strip()[:120]
    # plan-334-1661: 电脑操控开关（落盘 + 运行时立即生效，工具门禁每次调用都读 settings）
    for _field in (
        "desktop_enabled", "desktop_plain_ops_enabled",
        "desktop_require_foreground", "desktop_recipe_enabled",
    ):
        _val = getattr(body, _field, None)
        if _val is not None:
            data[_field] = bool(_val)
            updates[_field] = bool(_val)
    if body.desktop_screenshot_quality is not None:
        _q = max(10, min(100, int(body.desktop_screenshot_quality)))
        data["desktop_screenshot_quality"] = _q
        updates["desktop_screenshot_quality"] = _q
    if body.desktop_screenshot_max_dim is not None:
        _d = max(0, int(body.desktop_screenshot_max_dim))
        data["desktop_screenshot_max_dim"] = _d
        updates["desktop_screenshot_max_dim"] = _d
    if body.desktop_coord_mode is not None:
        _cm = str(body.desktop_coord_mode or "auto").strip().lower()
        _cm = _cm if _cm in ("auto", "pixel", "norm1000") else "auto"
        data["desktop_coord_mode"] = _cm
        updates["desktop_coord_mode"] = _cm
    # plan-474-2105: 单会话并发上限（夹紧到 1~30，运行时立即生效——派发 / 创建前读取）
    if body.max_concurrent_subagents is not None:
        _mc = max(1, min(30, int(body.max_concurrent_subagents)))
        data["max_concurrent_subagents"] = _mc
        updates["max_concurrent_subagents"] = _mc
    # plan-549-2281：max_subsessions_per_parent / subsession_enabled /
    # operator_subsession_enabled 三处写入已删除（配置项下线）。
    # plan-156-619 S4d：子会话默认模型 / 思考深度（子代理设置面板仅保留这两项可调项）
    if body.subagent_model_id is not None:
        _sm = max(0, int(body.subagent_model_id))
        data["subagent_model_id"] = _sm
        updates["subagent_model_id"] = _sm
    if body.subagent_reasoning_effort is not None:
        _se = str(body.subagent_reasoning_effort or "")[:20]
        data["subagent_reasoning_effort"] = _se
        updates["subagent_reasoning_effort"] = _se
    # plan-549-2281：子代理开关保存；子会话开关已删除。
    if body.subagent_explore_enabled is not None:
        data["subagent_explore_enabled"] = updates["subagent_explore_enabled"] = body.subagent_explore_enabled
    if body.subagent_execute_enabled is not None:
        data["subagent_execute_enabled"] = updates["subagent_execute_enabled"] = body.subagent_execute_enabled
    if body.subagent_enabled is not None:
        data["subagent_enabled"] = bool(body.subagent_enabled)
        updates["subagent_enabled"] = bool(body.subagent_enabled)
    # plan-549-2281：操控思考深度改名 operator_subagent_effort（写新键，旧键不再回写）
    if body.operator_subagent_effort is not None:
        _oe = str(body.operator_subagent_effort or "lowest")[:20]
        data["operator_subagent_effort"] = _oe
        updates["operator_subagent_effort"] = _oe
    # plan-549-2281：「操控子代理」开关（写新键，旧键不再回写）
    if body.operator_subagent_enabled is not None:
        data["operator_subagent_enabled"] = bool(body.operator_subagent_enabled)
        updates["operator_subagent_enabled"] = bool(body.operator_subagent_enabled)
    if body.tool_card_sections_expanded is not None:
        data["tool_card_sections_expanded"] = bool(body.tool_card_sections_expanded)
        updates["tool_card_sections_expanded"] = bool(body.tool_card_sections_expanded)
    # plan-20261019-toolcard-v2：默认形态 / 逐栏默认展开（取值夹紧，未知栏目丢弃）
    if body.tool_card_default_form is not None:
        _form = _tool_card_form(body.tool_card_default_form)
        data["tool_card_default_form"] = _form
        updates["tool_card_default_form"] = _form
    if body.tool_card_section_defaults is not None:
        _secs = _tool_card_sections(body.tool_card_section_defaults)
        data["tool_card_section_defaults"] = _secs
        updates["tool_card_section_defaults"] = _secs
    # 工作流运行时：夹紧后写入配置；并发上限由服务每拍读取，保存即生效
    if body.workflow_enabled is not None:
        data["workflow_enabled"] = bool(body.workflow_enabled)
        updates["workflow_enabled"] = bool(body.workflow_enabled)
    for _flag in (
        "workflow_confirm_before_start",
        "workflow_auto_resume_on_network",
        "workflow_require_checks",
        "workflow_rework_confirm",
        "workflow_auto_merge",
    ):
        _flag_value = getattr(body, _flag)
        if _flag_value is not None:
            data[_flag] = bool(_flag_value)
            updates[_flag] = bool(_flag_value)
    if body.workflow_composition_mode is not None:
        _mode = _composition_mode(body.workflow_composition_mode)
        data["workflow_composition_mode"] = _mode
        updates["workflow_composition_mode"] = _mode
    if body.workflow_conflict_policy is not None:
        _policy = _conflict_policy(body.workflow_conflict_policy)
        data["workflow_conflict_policy"] = _policy
        updates["workflow_conflict_policy"] = _policy
    if body.workflow_isolation_default is not None:
        _isolation = _isolation_default(body.workflow_isolation_default)
        data["workflow_isolation_default"] = _isolation
        updates["workflow_isolation_default"] = _isolation
    if body.workflow_hot_files is not None:
        _hot = str(body.workflow_hot_files)[:2000]
        data["workflow_hot_files"] = _hot
        updates["workflow_hot_files"] = _hot
    for _key, (_lo, _hi) in _WORKFLOW_INT_BOUNDS.items():
        _val = getattr(body, _key)
        if _val is not None:
            _clamped = max(_lo, min(_hi, int(_val)))
            data[_key] = _clamped
            updates[_key] = _clamped
    # plan-20261213-collab-overhaul：协作模式设置落盘并即时同步运行时。
    for _efield, _allowed, _default in (
        ("collab_default_mode", _COLLAB_MODES, "relay"),
        ("collab_codex_sandbox", _COLLAB_CODEX_SANDBOXES, "workspace-write"),
        ("collab_codex_approval", _COLLAB_CODEX_APPROVALS, "on-request"),
        ("collab_agy_mode", _COLLAB_AGY_MODES, "auto"),
        ("collab_chatcoder_approval", _COLLAB_CC_APPROVALS, "ask"),
    ):
        _eval = getattr(body, _efield)
        if _eval is not None:
            _clean = _collab_enum(_eval, _allowed, _default)
            data[_efield] = _clean
            updates[_efield] = _clean
    for _cflag in (
        "collab_handoff_include_tools",
        "collab_agy_skip_permissions",
        "collab_agy_sandbox",
        "collab_auto_expand_tools",
        "collab_auto_expand_thinking",
        "collab_show_context_bar",
    ):
        _cval = getattr(body, _cflag)
        if _cval is not None:
            data[_cflag] = bool(_cval)
            updates[_cflag] = bool(_cval)
    for _ckey, (_clo, _chi) in _COLLAB_INT_BOUNDS.items():
        _ival = getattr(body, _ckey)
        if _ival is not None:
            _iclamped = max(_clo, min(_chi, int(_ival)))
            data[_ckey] = _iclamped
            updates[_ckey] = _iclamped
    for _cstr, _climit in (
        ("collab_system_prompt", 4000),
        ("collab_codex_path", 400),
        ("collab_agy_path", 400),
    ):
        if _cstr in body.model_fields_set:
            _sval = str(getattr(body, _cstr) or "").strip()[:_climit]
            data[_cstr] = _sval
            updates[_cstr] = _sval
    _save_config(data)
    for key, value in updates.items():
        setattr(settings, key, value)
    if body.http_proxy is not None:
        if body.http_proxy:
            os.environ["HTTP_PROXY"] = body.http_proxy
            os.environ["HTTPS_PROXY"] = body.http_proxy
        else:
            os.environ.pop("HTTP_PROXY", None)
            os.environ.pop("HTTPS_PROXY", None)
    return _global_settings_out(data)


# ── 作用域规则(工作目录 / 群聊) ──

class ScopeRulesOut(BaseModel):
    scope: str
    key: str
    rules: str


class ScopeRulesIn(BaseModel):
    rules: str = ""


def _get_scope_rules_key(scope: str, key: str) -> str:
    """生成作用域规则的存储键。"""
    return f"rules_{scope}_{key}"


def _resolve_project_scope_key(project_path: str | None) -> str:
    """把项目路径解析为作用域规则的存储键（仓库绝对路径）。

    plan-234-1171 R7: 项目规则必须按"具体项目"存储，且写入键要与注入时的读取键
    **严格同源**——注入侧 user_rules_loader.load_workdir_rules(workspace) 用的是
    `Path(workspace).resolve()`（会话实际项目路径）。此前面板读写一律用服务端
    settings.workspace_root，与注入侧的项目路径不一致，导致用户写的规则永远读不到。
    未传 project_path 时保持原行为（settings.workspace_root）。
    """
    raw = project_path or settings.workspace_root
    try:
        return str(Path(raw).resolve())
    except (OSError, ValueError):
        return str(raw)


@router.get("/settings/rules/{scope}/{key:path}", response_model=ScopeRulesOut)
@_config_route()
def get_scope_rules(scope: str, key: str) -> ScopeRulesOut:
    """读取指定作用域的规则(scope: workdir / group, key: 路径或会话ID)。"""
    data = _load_config()
    storage_key = _get_scope_rules_key(scope, key)
    rules_data = data.get(storage_key, {})
    return ScopeRulesOut(
        scope=scope,
        key=key,
        rules=rules_data.get("rules", "") if isinstance(rules_data, dict) else str(rules_data),
    )


@router.put("/settings/rules/{scope}/{key:path}", response_model=ScopeRulesOut)
@_config_route(write=True)
def set_scope_rules(scope: str, key: str, body: ScopeRulesIn) -> ScopeRulesOut:
    """更新指定作用域的规则。"""
    data = _load_config()
    storage_key = _get_scope_rules_key(scope, key)
    data[storage_key] = {"rules": body.rules, "scope": scope, "key": key}
    _save_config(data)
    return ScopeRulesOut(scope=scope, key=key, rules=body.rules)


@router.get("/settings/rules/workdir", response_model=ScopeRulesOut)
@_config_route()
def get_workdir_rules(project_path: str = "") -> ScopeRulesOut:
    """读取当前工作目录的规则。

    plan-234-1171 R7: `project_path` 指定规则归属项目；未传时保持原行为
    （settings.workspace_root），不破坏既有数据。
    """
    ws_key = _resolve_project_scope_key(project_path)
    data = _load_config()
    storage_key = _get_scope_rules_key("workdir", ws_key)
    rules_data = data.get(storage_key, {})
    return ScopeRulesOut(
        scope="workdir",
        key=ws_key,
        rules=rules_data.get("rules", "") if isinstance(rules_data, dict) else str(rules_data),
    )


@router.put("/settings/rules/workdir", response_model=ScopeRulesOut)
@_config_route(write=True)
def set_workdir_rules(body: ScopeRulesIn, project_path: str = "") -> ScopeRulesOut:
    """更新当前工作目录的规则（plan-234-1171 R7: 支持按项目写入）。"""
    ws_key = _resolve_project_scope_key(project_path)
    data = _load_config()
    storage_key = _get_scope_rules_key("workdir", ws_key)
    data[storage_key] = {"rules": body.rules, "scope": "workdir", "key": ws_key}
    _save_config(data)
    return ScopeRulesOut(scope="workdir", key=ws_key, rules=body.rules)


# ── AI 规则来源（第8点：扫描常见 AI 软件规则文档并按来源启停）──

class AiRuleScanItem(BaseModel):
    source: str
    label: str
    path: str
    exists: bool
    kind: str  # file | dir


class AiRulesOut(BaseModel):
    sources: list[dict]  # [{source,label,enabled}]
    global_rules: str = ""
    workdir_rules: str = ""
    # plan-234-1171 R7: 回传项目规则实际归属的路径，供前端显式展示"配的是哪个项目"
    project_path: str = ""


class AiRulesIn(BaseModel):
    enabled_sources: list[str] | None = None
    global_rules: str | None = None
    workdir_rules: str | None = None
    # plan-234-1171 R7: 指定项目规则归属项目（仓库路径）；未传时回退 workspace_root
    project_path: str | None = None


@router.get("/settings/ai-rules/scan", response_model=list[dict])
async def scan_ai_rules(path: str = ""):
    """扫描项目下的 AI 规则文档，按来源识别。"""
    root = Path(path) if path else Path(settings.workspace_root)
    if not await run_config_io(root.is_dir):
        return []
    # plan-114-450：与注入侧同一个扫描器（根 + 一级子目录 + 目录形态规则），
    # 界面看到的文件 = 实际会被加载的文件，每个文件都归属到可开关的来源。
    from app.orchestration.rules_loader import RULE_SOURCE_LABELS, scan_rules_docs, source_of
    out: list[dict] = []
    for rel in await scan_rules_docs(str(root)):
        source = source_of(rel)
        if source is None:
            continue
        out.append({
            "source": source,
            "label": RULE_SOURCE_LABELS.get(source, source),
            "path": rel,
            "exists": True,
            "kind": "file",
        })
    return out


@router.get("/settings/ai-rules", response_model=AiRulesOut)
@_config_route()
def get_ai_rules(project_path: str = "") -> AiRulesOut:
    """读取 AI 规则配置（来源启停 + 全局/项目规则）。

    plan-234-1171 R7: `project_path` 指定项目规则的归属项目。此前一律用服务端
    settings.workspace_root 作键，与注入侧按会话项目路径读取的键不一致，
    用户在面板里写的项目规则永远注入不进去。
    """
    data = _load_config()
    ws_key = _resolve_project_scope_key(project_path)
    workdir_data = data.get(_get_scope_rules_key("workdir", ws_key), {})
    workdir_rules = workdir_data.get("rules", "") if isinstance(workdir_data, dict) else str(workdir_data)
    # S11（plan-41-197）：用“键是否存在”判定，不再用 `or` 回落——
    # 用户把来源全部停用时保存的是空数组 []，`[] or 默认全集` 会复活成“全部启用”，
    # 导致重进页面看到“停用未保存成功”（读写两侧同源问题，一起修正）。
    return AiRulesOut(
        sources=_rule_sources_out(data),
        global_rules=data.get("global_rules", ""),
        workdir_rules=workdir_rules,
        project_path=ws_key,
    )


def _rule_sources_out(data: dict) -> list[dict]:
    """plan-114-450：来源列表取自注入侧 RULE_SOURCE_LABELS（此前路由自有一份 6 项的表，
    gemini / windsurf / github 等来源注入时生效却在界面上没有开关）。
    S11：用「键是否存在」判定，空数组是合法值（全部停用）。"""
    from app.orchestration.rules_loader import RULE_SOURCE_LABELS
    enabled = set(data["ai_rules_enabled"]) if "ai_rules_enabled" in data else set(RULE_SOURCE_LABELS.keys())
    return [{"source": s, "label": label, "enabled": s in enabled} for s, label in RULE_SOURCE_LABELS.items()]


@router.put("/settings/ai-rules", response_model=AiRulesOut)
@_config_route(write=True)
def set_ai_rules(body: AiRulesIn) -> AiRulesOut:
    """保存 AI 规则配置。

    plan-234-1171 R7: 写入键与 get_ai_rules / user_rules_loader 严格同源，
    保证"在这里写"与"注入时读"指向同一个项目。
    """
    data = _load_config()
    if body.enabled_sources is not None:
        data["ai_rules_enabled"] = list(dict.fromkeys(body.enabled_sources))
    if body.global_rules is not None:
        data["global_rules"] = body.global_rules
    ws_key = _resolve_project_scope_key(body.project_path)
    if body.workdir_rules is not None:
        data[_get_scope_rules_key("workdir", ws_key)] = {
            "rules": body.workdir_rules, "scope": "workdir", "key": ws_key,
        }
    _save_config(data)
    workdir_data = data.get(_get_scope_rules_key("workdir", ws_key), {})
    workdir_rules = workdir_data.get("rules", "") if isinstance(workdir_data, dict) else str(workdir_data)
    return AiRulesOut(
        sources=_rule_sources_out(data),
        global_rules=data.get("global_rules", ""),
        workdir_rules=workdir_rules,
        project_path=ws_key,
    )
