"""设置的范围、枚举、默认值与归一化；纯函数，不读写配置。"""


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
