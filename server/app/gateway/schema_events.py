"""WebSocket 事件模型与校验目录。"""
from pydantic import BaseModel


# ─────────────────────────────────────────────────────────────
# WS 事件协议镜像（v2.1，对齐 zcode 方案 3.2：packages/shared/src/events.ts 的 pydantic 侧）
# 规则：新增事件必须同时在 packages/shared/src/events.ts 与本表登记；
# broadcast 前用 payload 模型做宽松校验（失败仅告警不阻断广播，避免影响主流程）。
# ─────────────────────────────────────────────────────────────

class WsEventPayload(BaseModel):
    """宽松基类：事件 payload 允许任意附加字段。"""

    model_config = {"extra": "allow"}


class EvTurnStarted(WsEventPayload):
    turn_id: int | None = None


class EvTurnCompleted(WsEventPayload):
    turn_id: int | None = None
    summary: str | None = None
    artifact_ids: list[int] | None = None


class EvTurnFailed(WsEventPayload):
    """v45 (plan-73-323)：失败单独事件。

    此前 turn.failed 未登记在事件表中，每次广播都会打「未登记的事件名」告警；
    桌面宠物的任务卡还要取其中的 error 作为失败原因展示。
    """

    turn_id: int | None = None
    status: str | None = None
    summary: str | None = None
    error: str | None = None
    artifact_ids: list[int] | None = None


class EvTokenDelta(WsEventPayload):
    agent_id: int | None = None
    turn_id: int | None = None
    delta: str = ""


class EvToolCall(WsEventPayload):
    turn_id: int | None = None
    agent_id: int | None = None
    tool: str = ""
    args_preview: str | None = None
    args_partial: str | None = None


class EvToolResult(WsEventPayload):
    turn_id: int | None = None
    tool: str = ""
    ok: bool = True
    duration_ms: int | None = None
    output_preview: str | None = None
    change_stat: dict | None = None
    # plan-20261015-browser-agent：截图类工具的预览（url / width / height / page / title）
    image: dict | None = None


class EvTodoUpdated(WsEventPayload):
    turn_id: int | None = None
    todos: list | None = None
    persisted: bool = False
    # 续接清单（上一轮未完成的清单，新一轮尚未更新）：前端按「待续接」展示，不当作本轮进度
    carried: bool = False


class EvTaskUpdated(WsEventPayload):
    task_id: int | None = None
    status: str | None = None
    note: str | None = None


class EvUsageUpdate(WsEventPayload):
    agent_id: int | None = None
    turn_id: int | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    context_window: int | None = None
    breakdown: dict | None = None


class EvCompactEvent(WsEventPayload):
    """压缩事件载荷（compact.started / compact.summary / compact.completed）。

    started: used_tokens/context_window/ratio 为触发时的占用信息；
    summary/completed: compaction_id/shadowed_range/shadowed_seqs/saved_tokens/
    summary_message_id 为落库后的压缩结果（阴影定价），供前端渲染压缩卡片。
    """
    agent_id: int | None = None
    turn_id: int | None = None
    used_tokens: int | None = None
    context_window: int | None = None
    ratio: float | None = None
    # v30: 压缩结果字段
    compaction_id: str | None = None
    shadowed_range: list[int] | None = None
    shadowed_seqs: list[int] | None = None
    shadowed_tokens: int | None = None
    saved_tokens: int | None = None
    summary_message_id: int | None = None
    summary: str | None = None
    summary_source: str | None = None
    trigger: str | None = None


class EvApprovalRequest(WsEventPayload):
    approval_id: str = ""
    detail: dict | None = None


class EvApprovalExplain(WsEventPayload):
    """审批卡「解释」的流式增量与终态事件（plan-75-332）。

    三类事件共用一份 payload 模型：delta 只填 delta，done 填 text/model/reasoning_effort，
    error 填 message；字段均给默认值，缺失不报校验错。
    """
    approval_id: str = ""
    delta: str | None = None
    text: str | None = None
    model: str | None = None
    reasoning_effort: str | None = None
    truncated: bool | None = None
    message: str | None = None


class EvAgentEvent(WsEventPayload):
    agent_id: int | None = None
    kind: str | None = None
    status: str | None = None
    summary: str | None = None
    artifact_ids: list[int] | None = None
    subagent_mode: str | None = None
    subagent_role: str | None = None
    # plan-20261030-subagent-resume-status：resume_subagent / continue_subagent 再次广播
    # agent.started 时置 True——前端据此区分「续跑」与「迟到的重放启动」（后者不得把终态改回运行中）
    resumed: bool | None = None


class EvError(WsEventPayload):
    code: str | None = None
    message: str | None = None


class EvMergeProgress(WsEventPayload):
    """plan-308-1542 需求3-A：AI 自动合并的实时进度事件。

    用户要求"像消息流那样展示 AI 进度、工具调用、消息，并汇报结果"：
    后端边执行边广播 prepare/detect/file_start/tool/file_done/done，
    done 时携带完整 summary（MergeReport）供前端渲染汇总报告卡。
    """
    merge_id: str | None = None
    session_id: int | None = None
    direction: str | None = None
    phase: str | None = None
    path: str | None = None
    index: int | None = None
    total: int | None = None
    tool: str | None = None
    detail: str | None = None
    ok: bool | None = None
    elapsed_ms: int | None = None
    summary: dict | None = None


class EvMicroappHostEvent(WsEventPayload):
    """微应用宿主桥（plan-693-2868 · docs/app1/11-host-bridge-protocol.md §4/§5）。

    `microapp.host.response`：按 reqId 与上行请求配对（ok + result / reason + message）。
    `microapp.host.push`：流式下行（stream.log 带 lines / stream.state 带 state[+code]），
    两者都自带 uid 与 streamId，渲染层再转给主进程投递到对应 guest。
    """
    reqId: str | None = None
    uid: str | None = None
    ok: bool | None = None
    result: dict | None = None
    reason: str | None = None
    message: str | None = None
    streamId: str | None = None
    seq: int | None = None
    lines: list | None = None
    stream: str | None = None
    state: str | None = None
    code: int | None = None


# 事件名 → payload 模型（broadcast 校验用；未登记的兜底 WsEventPayload）
WS_EVENT_PAYLOAD_MODELS: dict[str, type[WsEventPayload]] = {
    "message.created": WsEventPayload,
    "turn.started": EvTurnStarted,
    "turn.updated": EvTurnStarted,
    "turn.completed": EvTurnCompleted,
    "turn.failed": EvTurnFailed,
    "turn.interrupted": EvTurnStarted,
    "turn.rolled_back": WsEventPayload,
    "agent.started": EvAgentEvent,
    "agent.updated": EvAgentEvent,
    "agent.completed": EvAgentEvent,
    "thinking.delta": EvTokenDelta,
    "thinking.done": WsEventPayload,
    "token.delta": EvTokenDelta,
    "token.done": WsEventPayload,
    # v35: turn 级瞬态状态（重试/恢复提示），前端流式状态行展示，不落库
    "turn.status": WsEventPayload,
    "tool.call": EvToolCall,
    "tool.result": EvToolResult,
    "file.change": WsEventPayload,
    "todo.updated": EvTodoUpdated,
    "task.proposed": WsEventPayload,
    "task.planned": WsEventPayload,
    "task.updated": EvTaskUpdated,
    "usage.update": EvUsageUpdate,
    "compact.started": EvCompactEvent,
    "compact.summary": EvCompactEvent,
    "compact.completed": EvCompactEvent,
    "approval.request": EvApprovalRequest,
    "approval.response": WsEventPayload,
    # plan-75-332: 审批卡「解释」（请求方向 approval.explain 不经广播，无需登记）
    "approval.explain.delta": EvApprovalExplain,
    "approval.explain.done": EvApprovalExplain,
    "approval.explain.error": EvApprovalExplain,
    "api.retry": WsEventPayload,
    "config.changed": WsEventPayload,
    "scheduled.triggered": WsEventPayload,
    "session.updated": WsEventPayload,
    "session.completed": WsEventPayload,
    # v44: 子代理运行态事件（运行数变化 / 完成唤醒）——侧栏运行标记与等待行的数据源
    "subagent.pending": WsEventPayload,
    "subagent.wakeup": WsEventPayload,
    "subagent.failed": WsEventPayload,
    # plan-20261020-bgtask：后台命令启动 / 退出（右上角「后台任务」栏据此增删行；payload 带 session_id）
    "bg.process.started": WsEventPayload,
    "bg.process.exited": WsEventPayload,
    # 工作流运行时（设计 §5.7）：运行 / 节点 / 闸门 / 日志；payload.run_seq 为程序内序号
    "workflow.run.updated": WsEventPayload,
    "workflow.node.updated": WsEventPayload,
    "workflow.gate.opened": WsEventPayload,
    "workflow.log.appended": WsEventPayload,
    "workflow.conflict.detected": WsEventPayload,
    "workflow.conflict.resolved": WsEventPayload,
    # 工作流结束 → 主代理被唤醒之间的状态（pending / 接管的 turn_id / 放弃），前端据此接上忙碌指示的空档
    "workflow.wakeup": WsEventPayload,
    "error": EvError,
    "ack": WsEventPayload,
    "sync.response": WsEventPayload,
    # 客户端事件转发（terminal/browser 面板协作预留通道）
    "terminal.input": WsEventPayload,
    "browser.command": WsEventPayload,
    "cancel": WsEventPayload,
    "merge.progress": EvMergeProgress,
    # plan-693-2868 宿主桥 v2：后端 → 渲染层（上行 microapp.host.request 不经广播，无需登记）
    "microapp.host.response": EvMicroappHostEvent,
    "microapp.host.push": EvMicroappHostEvent,
}
