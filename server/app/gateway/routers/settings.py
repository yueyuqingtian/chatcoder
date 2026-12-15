"""系统设置：工作目录、全局规则、记忆开关、AI 规则来源等桌面版可配置项。"""
import json
import logging
import os
from functools import partial, wraps
from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.core.config import (
    format_retry_intervals,
    parse_retry_intervals,
    settings,
    update_workspace_root,
)
from app.core.ripgrep_env import locate_ripgrep
from app.core.user_config_io import (
    config_transaction, read_config_snapshot, recent_config, remember_config, run_config_io, write_config,
)
from app.orchestration.context_sanitizer import (
    DEFAULT_CONTEXT_SANITIZE_KEYWORDS,
    normalize_context_sanitize_keywords,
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


# plan-20261019-toolcard-v2：会话工具卡设置的取值夹紧（与前端 store/toolCard.ts 的栏目键一致）
_TOOL_CARD_SECTIONS = ("git", "plan", "process", "subagent", "workflow", "bgtask")


def _tool_card_form(value) -> str:
    """工具卡默认形态：只认 capsule / expanded，其余一律回落 capsule。"""
    return "expanded" if str(value or "").strip().lower() == "expanded" else "capsule"


def _tool_card_sections(value) -> dict[str, bool]:
    """逐栏默认展开：只保留已知栏目的布尔值，未知键与非法值丢弃。"""
    out: dict[str, bool] = {}
    if isinstance(value, dict):
        for key in _TOOL_CARD_SECTIONS:
            if key in value:
                out[key] = bool(value[key])
    return out


# 任务完成系统通知的三档取值（桌面端 Notification）
_NOTIFY_MODES = ("always", "unfocused", "off")


def _notify_mode(value) -> str:
    """任务完成通知档位：只认 always / unfocused / off，其余一律回落 unfocused。"""
    text = str(value or "").strip().lower()
    return text if text in _NOTIFY_MODES else "unfocused"


# plan-20261120-queue-message-mode：任务执行中队列消息的默认行为
_QUEUE_MESSAGE_MODES = ("queue", "immediate")


def _queue_message_mode(value) -> str:
    """队列消息模式：只认 queue（排队入列）/ immediate（直接发送），其余一律回落 queue。"""
    text = str(value or "").strip().lower()
    return text if text in _QUEUE_MESSAGE_MODES else "queue"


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
    _migrate_retry_policy(data)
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
    _upgrade_desktop_defaults(data)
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
    # 复盘修复：三个改名键的迁移统一「写新键 + 删旧键 + 落盘」（与 _migrate_retry_policy 同款，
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
        _save_startup_config(data)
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
        _save_startup_config(data)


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


# ── v1.0: 全局设置(记忆开关 + 全局规则) ──

class GlobalSettingsOut(BaseModel):
    memory_enabled: bool = True
    global_rules: str = ""
    # plan-278-1391: 上下文压缩触发阈值（占模型窗口比例）。默认 0.90，可配置范围 0.50~0.95。
    auto_compact_threshold_ratio: float = 0.90
    # plan-20261124-context-sanitize：上下文脱敏开关、当前生效关键词与只读默认词表
    context_sanitize_enabled: bool = True
    context_sanitize_keywords: list[str] = Field(
        default_factory=lambda: list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS)
    )
    default_context_sanitize_keywords: list[str] = Field(
        default_factory=lambda: list(DEFAULT_CONTEXT_SANITIZE_KEYWORDS)
    )
    language: str = "zh"
    # v1.0: Agent/安全配置
    # plan-75-332：auto_approve_tools / force_approval_tools / sandbox_mode /
    # plan_mode_allow_outside_access / auto_approve_outside_read 均已**废弃**——
    # 是否放行统一由「执行模式 × 权限模式」裁决（见 orchestration/approval_policy.py）。
    # 字段保留仅为兼容旧配置文件回读（不做物理删除），前端不再展示。
    auto_approve_tools: bool = False
    force_approval_tools: str = "terminal_exec,ci_run,browser_navigate,browser_click,browser_type"
    # v2.2 (对齐 zcode 3.15/3.18): 常规面板补项
    terminal_shell: str = "auto"  # auto/pwsh/powershell/cmd/git-bash
    terminal_font: str = ""  # 留空继承系统终端字体
    http_proxy: str = ""
    enhanced_search: bool = True  # ripgrep 增强搜索
    # 只读：增强搜索实际使用的 rg 来源（bundled 随包内置 / path 系统 PATH / none 未找到，回落纯 Python 搜索）
    ripgrep_source: str = "none"
    show_todos: bool = True  # 消息流显示 todos 卡片
    # plan-156-619 S2：消息区搜索入口按钮（左上角）。默认关闭；关闭只隐藏入口，Ctrl+F 仍可唤起
    show_message_search: bool = False
    # 任务完成系统通知（仅桌面版）：always 始终开启 / unfocused 仅窗口未聚焦时（默认）/ off 关闭
    task_notify_mode: str = "unfocused"
    # plan-20261120-queue-message-mode：任务执行中新消息处理方式（queue 排队入列 / immediate 直接发送）
    queue_message_mode: str = "queue"
    # v3.0 (plan-88): 计划模式允许访问工作区外路径
    plan_mode_allow_outside_access: bool = False
    # v32 (plan-89): 沙箱模式（三态：workspace-write / read-only / danger-full-access）
    sandbox_mode: str = "workspace-write"
    # v36 (plan-321-1600 R2): 工作目录外读取自动审批（开启后不再弹审批卡）
    auto_approve_outside_read: bool = False
    # v36 (plan-321-1600 R3): ta3 额度自动透支（报错时查额度，日额度>=100% 自动透支一次）
    auto_overdraft_on_quota_exceeded: bool = False
    # v46: ta3 额度自动重置（报错时查额度，窗口用尽则自动提交重置；日窗走透支）
    auto_reset_on_quota_exceeded: bool = False
    agent_tool_temperature: float = 0.3
    agent_text_temperature: float = 0.7
    agent_max_output_tokens: int = 0
    # v45: 异常自动重试策略（任何报错都按此重试，穷尽后才停止并显示报错）
    # 间隔标签序列：每个间隔即一次重试（个数即次数），逗号分隔，默认 10,20,30 = 3 次；空串 = 不重试
    agent_retry_intervals: str = "10,20,30"
    # 浏览器自动化开关与无头模式
    browser_enabled: bool = True
    browser_headless: bool = True
    # 下一步建议卡开关（默认关闭，见 config.suggestion_enabled）
    suggestion_enabled: bool = False
    # plan-693-2868 §7 P5 第 8 条：社区仓库地址（owner/repo，留空即关闭社区、隐藏入口）。
    # 与 settings 里的其它项一样「修改即保存」；服务端 community_service.repo() 直接读这份配置。
    community_repo: str = ""
    # plan-334-1661: 电脑操控（内核常驻的内置工具集，不作为 MCP 注册）
    # 注意：这些字段必须同时出现在 Out 与 In 两个模型里——只加 In 会导致
    # _global_settings_out 传入的 kwarg 被 pydantic 静默丢弃，前端表现为"改了不保存"。
    desktop_enabled: bool = True
    desktop_plain_ops_enabled: bool = True
    desktop_require_foreground: bool = True
    desktop_screenshot_quality: int = 100
    desktop_screenshot_max_dim: int = 0
    desktop_recipe_enabled: bool = True
    # plan-20261019-desktop-targeting：坐标口径 auto / pixel / norm1000
    desktop_coord_mode: str = "auto"
    # plan-474-2105: 单会话并发上限（设置中心「子代理」面板可配，运行时立即生效）
    # plan-474-2105: 单会话并发上限（子代理，1~30）
    max_concurrent_subagents: int = 4
    # plan-156-619 S4d：子会话默认模型 / 思考深度（0 / 空 = 跟随主代理）。
    # 工具范围与执行模式由主代理在创建时决定，设置里只保留这两项可调项。
    subagent_model_id: int = 0
    subagent_reasoning_effort: str = ""
    # plan-156-619 S4e：子代理开关（plan-20261020-subsession-switch 起只管子代理）
    subagent_explore_enabled: bool = True
    subagent_execute_enabled: bool = True
    subagent_enabled: bool = True
    # plan-549-2281：subsession_enabled / operator_subsession_enabled 已删除——子会话下线，
    # GUI 操作改由子代理承担。
    # plan-549-2281：operator_reasoning_effort 改名 operator_subagent_effort（旧键一次性迁移）。
    operator_subagent_effort: str = "lowest"
    # 「操控子代理」开关（原 operator_subsession_enabled 的等价物）
    operator_subagent_enabled: bool = True
    # plan-156-619 S7：工具卡栏目全局默认展开策略（true = 默认全展开）
    tool_card_sections_expanded: bool = True
    # plan-20261019-toolcard-v2：工具卡默认形态与逐栏默认展开
    tool_card_default_form: str = "capsule"
    tool_card_section_defaults: dict[str, bool] = {}
    # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
    approval_explain_model_id: int = 0
    approval_explain_reasoning_effort: str = ""
    # 工作流运行时（设置 → 工作流）：并发上限 0 = 不限
    workflow_enabled: bool = True
    workflow_max_concurrent_global: int = 3
    workflow_max_concurrent_per_session: int = 2
    workflow_max_parallel_nodes_per_flow: int = 2
    workflow_default_max_rework: int = 2
    workflow_token_budget_per_run: int = 0
    workflow_confirm_before_start: bool = True
    workflow_auto_resume_on_network: bool = False
    workflow_composition_mode: str = "runtime"
    workflow_hot_files: str = ""
    workflow_require_checks: bool = True
    workflow_rework_confirm: bool = True
    workflow_conflict_policy: str = "queue"
    workflow_auto_merge: bool = True
    workflow_isolation_default: str = "shared"
    # plan-20261213-collab-overhaul：协作模式设置
    collab_default_mode: str = "relay"
    collab_handoff_rounds: int = 4
    collab_handoff_max_chars: int = 8000
    collab_handoff_include_tools: bool = True
    collab_system_prompt: str = ""
    collab_codex_sandbox: str = "workspace-write"
    collab_codex_approval: str = "on-request"
    collab_codex_path: str = ""
    collab_agy_mode: str = "auto"
    collab_agy_skip_permissions: bool = False
    collab_agy_sandbox: bool = False
    collab_agy_path: str = ""
    collab_chatcoder_approval: str = "ask"
    collab_member_timeout_sec: int = 900
    collab_auto_expand_tools: bool = False
    collab_auto_expand_thinking: bool = False
    collab_show_context_bar: bool = True


_COLLAB_MODES = ("relay", "parallel", "orchestrated")
_COLLAB_CODEX_SANDBOXES = ("read-only", "workspace-write", "danger-full-access")
_COLLAB_CODEX_APPROVALS = ("on-request", "untrusted", "never")
_COLLAB_AGY_MODES = ("auto", "accept-edits", "plan")
_COLLAB_CC_APPROVALS = ("ask", "auto", "plan")
_COLLAB_INT_BOUNDS: dict[str, tuple[int, int]] = {
    "collab_handoff_rounds": (0, 10),
    "collab_handoff_max_chars": (1000, 32000),
    "collab_member_timeout_sec": (0, 7200),
}


def _collab_enum(value: object, allowed: tuple[str, ...], default: str) -> str:
    text = str(value or "").strip()
    return text if text in allowed else default


# 工作流数值设置的取值范围（0 = 不限，仅并发上限支持）；PUT 与启动恢复共用同一口径
_WORKFLOW_INT_BOUNDS: dict[str, tuple[int, int]] = {
    "workflow_max_concurrent_global": (0, 16),
    "workflow_max_concurrent_per_session": (0, 16),
    "workflow_max_parallel_nodes_per_flow": (1, 4),
    "workflow_default_max_rework": (0, 3),
    "workflow_token_budget_per_run": (0, 100_000_000),
}


_COMPOSITION_MODES = ("runtime", "presets_only")


def _composition_mode(value: object) -> str:
    """工作流组装方式只接受两种取值，其它输入回落为默认的 runtime。"""
    text = str(value or "").strip()
    return text if text in _COMPOSITION_MODES else "runtime"


_CONFLICT_POLICIES = ("queue", "ask")
_ISOLATION_MODES = ("shared", "worktree")


def _conflict_policy(value: object) -> str:
    """同文件冲突策略只接受 queue / ask，其它输入回落为默认的 queue。"""
    text = str(value or "").strip()
    return text if text in _CONFLICT_POLICIES else "queue"


def _isolation_default(value: object) -> str:
    """默认隔离方式只接受 shared / worktree，其它输入回落为默认的 shared。"""
    text = str(value or "").strip()
    return text if text in _ISOLATION_MODES else "shared"


class GlobalSettingsIn(BaseModel):
    memory_enabled: bool | None = None
    global_rules: str | None = None
    # plan-278-1391: 压缩触发阈值比例（0.50~0.95）
    auto_compact_threshold_ratio: float | None = None
    # plan-20261124-context-sanitize：上下文脱敏开关与自定义关键词列表（传 null 恢复默认）
    context_sanitize_enabled: bool | None = None
    context_sanitize_keywords: list[str] | None = None
    language: str | None = None
    # v1.0: Agent/安全配置
    auto_approve_tools: bool | None = None
    force_approval_tools: str | None = None
    # v2.2 (对齐 zcode 3.15/3.18): 常规面板补项
    terminal_shell: str | None = None
    terminal_font: str | None = None
    http_proxy: str | None = None
    enhanced_search: bool | None = None
    show_todos: bool | None = None
    show_message_search: bool | None = None
    # 任务完成系统通知档位（always / unfocused / off）
    task_notify_mode: str | None = None
    # plan-20261120-queue-message-mode：队列消息处理方式（queue / immediate）
    queue_message_mode: str | None = None
    plan_mode_allow_outside_access: bool | None = None
    sandbox_mode: str | None = None
    # v36 (plan-321-1600 R2): 工作目录外读取自动审批
    auto_approve_outside_read: bool | None = None
    # v36 (plan-321-1600 R3): ta3 额度自动透支
    auto_overdraft_on_quota_exceeded: bool | None = None
    # v46: ta3 额度自动重置
    auto_reset_on_quota_exceeded: bool | None = None
    agent_tool_temperature: float | None = None
    agent_text_temperature: float | None = None
    agent_max_output_tokens: int | None = None
    # v45: 异常自动重试策略（间隔标签序列）
    agent_retry_intervals: str | None = None
    browser_enabled: bool | None = None
    browser_headless: bool | None = None
    suggestion_enabled: bool | None = None
    # plan-693-2868 §7 P5 第 8 条：社区仓库地址（owner/repo；空串 = 关闭社区）
    community_repo: str | None = None
    # plan-334-1661: 电脑操控（集中一处，_global_settings_out 与 PUT 都读这里）
    desktop_enabled: bool | None = None
    desktop_plain_ops_enabled: bool | None = None
    desktop_require_foreground: bool | None = None
    desktop_screenshot_quality: int | None = None
    desktop_screenshot_max_dim: int | None = None
    desktop_recipe_enabled: bool | None = None
    desktop_coord_mode: str | None = None
    # plan-474-2105: 单会话并发上限
    max_concurrent_subagents: int | None = None
    # plan-549-2281：max_subsessions_per_parent 已删除
    # plan-156-619 S4d：子会话默认模型 / 思考深度
    subagent_model_id: int | None = None
    subagent_reasoning_effort: str | None = None
    # plan-156-619 S4e：子代理开关（plan-20261020-subsession-switch 起只管子代理）
    subagent_explore_enabled: bool | None = None
    subagent_execute_enabled: bool | None = None
    subagent_enabled: bool | None = None
    # plan-549-2281：subsession_enabled / operator_subsession_enabled 已删除；
    # 操控思考深度改名 operator_subagent_effort。
    operator_subagent_effort: str | None = None
    # 「操控子代理」开关（原 operator_subsession_enabled 的等价物）
    operator_subagent_enabled: bool | None = None
    # plan-156-619 S7：工具卡栏目全局默认展开策略
    tool_card_sections_expanded: bool | None = None
    # plan-20261019-toolcard-v2：工具卡默认形态与逐栏默认展开
    tool_card_default_form: str | None = None
    tool_card_section_defaults: dict[str, bool] | None = None
    # plan-75-332: 审批卡「解释」专用模型 / 思考深度（0/空 = 跟随会话）
    approval_explain_model_id: int | None = None
    approval_explain_reasoning_effort: str | None = None
    # 工作流运行时
    workflow_enabled: bool | None = None
    workflow_max_concurrent_global: int | None = None
    workflow_max_concurrent_per_session: int | None = None
    workflow_max_parallel_nodes_per_flow: int | None = None
    workflow_default_max_rework: int | None = None
    workflow_token_budget_per_run: int | None = None
    workflow_confirm_before_start: bool | None = None
    workflow_auto_resume_on_network: bool | None = None
    workflow_composition_mode: str | None = None
    workflow_hot_files: str | None = None
    workflow_require_checks: bool | None = None
    workflow_rework_confirm: bool | None = None
    workflow_conflict_policy: str | None = None
    workflow_auto_merge: bool | None = None
    workflow_isolation_default: str | None = None
    # plan-20261213-collab-overhaul：协作模式设置
    collab_default_mode: str | None = None
    collab_handoff_rounds: int | None = None
    collab_handoff_max_chars: int | None = None
    collab_handoff_include_tools: bool | None = None
    collab_system_prompt: str | None = None
    collab_codex_sandbox: str | None = None
    collab_codex_approval: str | None = None
    collab_codex_path: str | None = None
    collab_agy_mode: str | None = None
    collab_agy_skip_permissions: bool | None = None
    collab_agy_sandbox: bool | None = None
    collab_agy_path: str | None = None
    collab_chatcoder_approval: str | None = None
    collab_member_timeout_sec: int | None = None
    collab_auto_expand_tools: bool | None = None
    collab_auto_expand_thinking: bool | None = None
    collab_show_context_bar: bool | None = None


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
