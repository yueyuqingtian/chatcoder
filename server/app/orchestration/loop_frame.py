"""一轮运行的显式输入、消息快照和跨步状态。"""


import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.models.schemas import ChatMessage, ChatRequest


@dataclass
class AgentOutput:
    kind: str  # message | done | error | cancelled | skipped
    text: str = ""
    error: str = ""
    artifact_ids: list[int] = field(default_factory=list)
    # v36 (plan-321-1600 M1): 本 loop 累计 token 用量——子代理据此累加到 Task.token_usage，
    # 使子代理消耗对用户可见（此前子任务用量恒为 0）。
    tokens: int = 0
    # plan-91-394: 失败是否属于网络/网关类瞬时故障（子代理据此保活等待恢复，而非判死）。
    # 确定性失败（鉴权、模型不可用、输出达到上限）为 False。
    transient: bool = False
    # plan-20261112-retry-policy-1：外层不得在模型恢复结束后重新启动一整套自动重试。
    retry_handled: bool = False


@dataclass(slots=True, kw_only=True, repr=False, frozen=True)
class LoopScope:
    """运行的固定依赖，含已解析的会话、模型与工具范围。"""

    db: AsyncSession
    session_id: int
    turn_id: int
    thread_id: int | None
    agent: Any
    agent_kind: str
    agent_id: int
    agent_model_id: int | None
    agent_name: str
    workspace: str
    model_id: int | None
    model: Any
    tool_schemas: list[dict]
    permission_mode: str
    approval_mode: str
    sandbox_mode: str
    cancel_event: asyncio.Event | None
    token_budget: int | None
    reasoning_effort: str | None
    multimodal: bool
    reply_language: str
    reply_language_source: str
    thinking_flag: bool | None
    injected_inputs_provider: Callable[[], list[dict]] | None
    subagent_context: dict | None
    subagent_comm: dict | None
    is_subagent: bool
    is_subsession: bool
    caller_task_title: str
    room_member: bool
    team: Any
    member_tool_names: frozenset[str] | None
    workspace_read_only: bool
    parallel_reminder: str
    reminder_manager: Any
    tool_model_name: str
    desktop_write_tools: frozenset[str]


@dataclass(slots=True, kw_only=True, repr=False)
class StepBudget:
    """跨步用量估算、校正及预算。"""

    calib_key: str
    calib_factor: float
    last_real_prompt: int
    last_est_raw: int
    pending_compact_tokens: int
    steps_since_last_text: int
    total_tokens: int


@dataclass(slots=True, kw_only=True, repr=False)
class StepHints:
    """待追加提示与提醒节流状态。"""

    pending_reminders: list[str]
    todo_active: bool
    todo_updated_at_step: int
    last_todos: list[dict]
    subagent_reminded_sig: tuple[int, ...]
    subagent_reminded_at_step: int
    subagent_quota_reminded_at_step: int
    bg_reminded_sig: tuple[str, ...]
    bg_reminded_at_step: int
    lang_reminded_at_step: int
    rules_reminded_at_step: int
    lang_drift_reminders: int


@dataclass(slots=True, kw_only=True, repr=False)
class ToolTrail:
    """工具调用记账、写入回执和图像保留窗口。"""

    executed: bool
    call_sigs: dict[str, int]
    last_sig: str | None
    route_guard: Any
    observations: list[tuple[str, bool]]
    images: list[ChatMessage]
    first_output: list[float | None]
    checkpoint_keys: set[str]
    write_paths: list[str]


@dataclass(slots=True, kw_only=True, repr=False)
class LoopState:
    """单次推理循环的可变状态。不得跨任务共享。"""

    messages: list[ChatMessage]
    final_text: str
    provider: Any
    failed_creds: set[int]
    ok_reported: set[int]
    budget: StepBudget
    hints: StepHints
    tools: ToolTrail


@dataclass(slots=True, kw_only=True, repr=False)
class StepRequest:
    """当前步实际请求；重试收缩上下文后沿用更新后的窗口和消息。"""

    request: ChatRequest
    api_messages: list[ChatMessage]
    agent_window: int
