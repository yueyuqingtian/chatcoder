"""子代理状态、活动时间与检查点格式。无运行时管理器或工具注册依赖。"""
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

from app.models.schemas import ChatMessage

logger = logging.getLogger("app.orchestration.subagent")


# plan-565-2323 G6：瞬时故障保活的上限之一——连续保活轮次上限。
# 没有上限时「瞬时故障 → 继续重试 → 把任务重写回 in_progress」会无限空转，
# 上游凭据错误也永不判死（事故：重试三次后仍在跑，面板与消息流一直显示执行中）。
# 另一个上限是累计保活时长，复用 settings.subagent_wait_timeout_s（同口径，不另造配置）。
_KEEPALIVE_MAX_ROUNDS = 10
# plan-565-2323 G10：停滞阈值兜底值——与工作流节点子代理同源
# （workflow/executor_subagent.STALL_TIMEOUT_SEC = 600）。
_STALL_TIMEOUT_FALLBACK_SEC = 600.0
# plan-565-2323 G10：停滞终态的固定文案（前端卡片、任务备注与主代理通知都直接展示）
_STALL_ERROR = "子代理长时间无活动，已停止"


def _keepalive_total_timeout() -> float:
    """plan-565-2323 G6：累计保活时长上限（秒），0 = 不限制。

    口径与「主代理等待后台子代理收工」同源：两者都在容忍“子代理多久不产出”，
    各造一个配置只会让两处口径漂移，所以直接复用 subagent_wait_timeout_s。
    """
    try:
        from app.core.config import settings

        return max(0.0, float(getattr(settings, "subagent_wait_timeout_s", 0.0) or 0.0))
    except Exception:  # noqa: BLE001 — 配置读取失败不能影响子代理运行
        return 0.0


def _stall_timeout() -> float:
    """plan-565-2323 G10：停滞看门狗阈值（秒）——与工作流节点子代理同口径（默认 600）。"""
    try:
        from app.core.config import settings

        val = float(getattr(settings, "subagent_stall_timeout_s", 0.0) or 0.0)
    except Exception:  # noqa: BLE001 — 配置读取失败回落到固定兜底值
        return _STALL_TIMEOUT_FALLBACK_SEC
    return val if val > 0 else _STALL_TIMEOUT_FALLBACK_SEC


def _touch_activity(handle: "SubagentHandle") -> None:
    """plan-565-2323 G10：刷新子代理最后一次活动时间（步骤回调 / 每次模型调用前）。"""
    handle.last_activity_at = time.monotonic()


def _stall_verdict(handle: "SubagentHandle", timeout: float) -> str:
    """plan-565-2323 G16：停滞看门狗的**单次判定**——抽成纯函数便于回归测试。

    返回 `"waiting"` / `"idle"` / `"stall"`：
      · `"waiting"`：句柄处于正常等待（瞬时故障保活恢复，或提问后等主代理/用户答复）。
        此时**无论 idle 多久都不判停滞**——等答复按用户口径没有时间上限，主代理可能正在
        问用户。旧实现只豁免这一条通道却仍被 `wait_reply` 的 600s 超时卡住，两者阈值相同，
        看门狗必然先杀掉子代理，这是本缺陷的直接成因。终止不靠时间，靠取消信号。
      · `"idle"`：仍在阈值内，继续观察。
      · `"stall"`：确实停滞，由调用方 cancel 驱动任务并按失败终态收尾。
    """
    if handle.waiting:
        return "waiting"
    idle = time.monotonic() - (handle.last_activity_at or time.monotonic())
    return "stall" if idle >= timeout else "idle"


@dataclass
class SubagentHandle:
    agent_id: int
    task: object = None
    # v36: 归属 turn——每轮派发总量上限按此统计（含已完成/失败）
    turn_id: int | None = None
    # running / done / failed / paused（中断可续跑）/ cancelled（用户显式取消）
    status: str = "running"
    summary: str = ""
    error: str = ""
    artifact_ids: list[int] = field(default_factory=list)
    # v20: 探索子代理的"结论"文本（只读探索任务的最终输出，主代理据此整合，不落线程消息）
    findings: str = ""
    # plan-248-1258 M6: 主代理可检视子代理上下文与轨迹（subagent_inspect）
    task_title: str = ""
    task_description: str = ""
    handoff_summary: str = ""
    # 执行轨迹：工具调用序列（tool name + 参数摘要 + 输出摘要），由 _run 回填
    trajectory: list[dict] = field(default_factory=list)
    # 结构化汇报字段（由子代理最终输出解析）
    files_touched: list[str] = field(default_factory=list)
    risks: list[str] = field(default_factory=list)
    # v36 (plan-321-1600 M1): 汇报闭环字段——验证动作/结果与验收标准逐条结论。
    # 此前主代理只能看到“做了什么”，看不到“验证过没有、验收标准满足没有”，
    # 无法判断子任务结果是否可信（需求：汇报要详细、信息要完整）。
    verification: list[str] = field(default_factory=list)
    acceptance: list[str] = field(default_factory=list)
    # 主代理可见的上下文快照（关键事实/约束，spawn 时传入）
    context_snapshot: dict = field(default_factory=dict)
    # plan-64-291: 派发时刻（单调时钟）——供运行期提醒展示「已运行多久」，
    # 让主代理知道子代理仍在正常推进、而不是卡住（避免因此自己动手重复劳动）。
    started_at: float | None = None
    # plan-330-1648 M2: 实际生效的模型/思考深度（供汇报与诊断——核对“设置是否生效”）
    model_id: int | None = None
    reasoning_effort: str | None = None
    # plan-91-394: 断点续跑——检查点与续跑参数
    # live_messages：run_agent_loop 的 messages 列表引用（每步登记），失败/暂停时即最新进度
    live_messages: list | None = None
    # run_spec：续跑所需的可落库运行参数（workspace / 工具名 / 模式 / 档位 …）
    run_spec: dict = field(default_factory=dict)
    # tool_schemas：进程内工具 schema（续跑优先复用，落库时按工具名重建）
    tool_schemas: list = field(default_factory=list)
    resumable: bool = False
    # waiting：瞬时故障后保活等待恢复中
    waiting: bool = False
    # plan-565-2323 G10：最后一次活动时间（单调时钟）。普通子代理此前没有心跳，
    # 上游卡住时无从判定“停滞”；由 _on_step 与每次模型调用前刷新。
    last_activity_at: float | None = None
    # plan-565-2323 G10：停滞看门狗是否已判定停滞——驱动循环据此落 failed 终态
    # （而不是“可续跑的 paused”，停滞是异常终止）
    stall_detected: bool = False
    # cancel_requested：用户显式取消（cancel_subagent）→ 终态取消；否则中断一律视为暂停
    cancel_requested: bool = False
    # pause_reason：暂停原因文案（主代理中断 / 主代理已结束），写入检查点与卡片备注
    pause_reason: str = ""
    # 工作流节点子代理：结果由工作流运行时收取，不推送主代理、不计入每轮派发总量
    internal: bool = False
    workflow_node_id: int | None = None
    # 所属的工作流尝试（工具调用台账按尝试归属）
    workflow_attempt_id: int | None = None
    # 累计 token 用量（每个驱动段结束时累加）：工作流按节点差值计入程序预算
    tokens_used: int = 0
    # 每个执行步骤的监听回调（参数为当前消息列表）：工作流据此写入增量检查点日志
    on_step: object | None = None
    # plan-20261112-retry-policy-1：将模型层已经处理重试的事实交给子代理与工作流收尾。
    retry_handled: bool = False


def _sanitize_messages(messages: list) -> list:
    """修复检查点中的工具调用配对（悬空 tool_calls / 孤立 tool 消息），保证续跑请求合法。"""
    from app.orchestration.compaction import (
        ensure_tool_pairing,
        normalize_tool_sequence,
        repair_tool_call_ids,
    )
    out = repair_tool_call_ids(list(messages))
    out = ensure_tool_pairing(out)
    return normalize_tool_sequence(out)


def _build_run_spec(*, agent, task_id, turn_id, task_title, workspace, tool_schemas, subagent_mode,
                    reasoning_effort, token_budget, reply_language, reply_language_source,
                    subagent_role=None) -> dict:
    """运行参数（可落库的 JSON 子集）。工具 schema 按名保存，续跑时重建。"""
    names = [s.get("function", {}).get("name") for s in (tool_schemas or [])]
    return {
        "task_id": task_id,
        "turn_id": turn_id,
        "task_title": task_title or "",
        "workspace": workspace or "",
        "tool_names": [n for n in names if n],
        "subagent_mode": subagent_mode,
        "subagent_role": subagent_role or getattr(agent, "subagent_role", None),
        "subagent_profile_name": getattr(agent, "subagent_profile_name", None),
        "reasoning_effort": reasoning_effort,
        "token_budget": token_budget,
        "reply_language": reply_language,
        "reply_language_source": reply_language_source,
        "model_id": getattr(agent, "model_id", None),
    }


def _dump_message(m) -> dict | None:
    if isinstance(m, ChatMessage):
        payload = m.model_dump(exclude_none=True)
        if m.skill_load_snapshots:
            payload["skill_load_snapshots"] = m.skill_load_snapshots
        # plan-20261109-compact-structure：断点恢复仍需来源与原始思考签名，不能只保存协议字段。
        for field_name in ("source_message_ids", "context_kind", "checkpoint_id", "thinking_blocks"):
            value = getattr(m, field_name)
            if value:
                payload[field_name] = value
        return payload
    if isinstance(m, dict):
        return {k: v for k, v in m.items() if v is not None}
    return None


def _on_step(handle: "SubagentHandle", msgs: list) -> None:
    """每个执行步骤开始时的回调：登记最新消息引用，并通知可选的监听者（工作流增量检查点）。

    plan-565-2323 G10：顺便刷新活动时间——步骤回调是“子代理确实在推进”的最可靠信号，
    停滞看门狗据此判定是否长时间无活动。
    """
    handle.live_messages = msgs
    _touch_activity(handle)
    listener = handle.on_step
    if listener is not None:
        try:
            listener(msgs)
        except Exception:  # 监听者失败不影响子代理运行
            logger.debug("[subagent] 步骤监听回调失败(非阻塞)", exc_info=True)


def _checkpoint_payload(handle: "SubagentHandle", spec: dict, reason: str) -> dict:
    """检查点：完整 messages（含系统/上下文/已完成的工具往返）+ 运行参数。"""
    msgs = [d for d in (_dump_message(m) for m in (handle.live_messages or [])) if d]
    return {
        "messages": msgs,
        "spec": dict(spec or {}),
        "reason": (reason or "")[:300],
        "saved_at": datetime.now(timezone.utc).isoformat(),
    }
