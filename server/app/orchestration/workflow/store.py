"""统一入口和事件写入。保持旧调用路径、单写线程与可配置的事件保留上限。"""
from __future__ import annotations

from typing import Any
from app.persistence.database import run_write_locked
from app.persistence.models.workflow import WorkflowEvent, WorkflowRun

from .store_view import (
    _SESSION_STATE_OF as _SESSION_STATE_OF,
    _SESSION_STATE_PRIORITY as _SESSION_STATE_PRIORITY,
    _budget_for as _budget_for,
    _node_dict as _node_dict,
    _progress_by_program as _progress_by_program,
    _run_dict as _run_dict,
    find_node as find_node,
    has_program as has_program,
    list_events as list_events,
    list_node_attempts as list_node_attempts,
    list_paused_workflows as list_paused_workflows,
    list_pending_gates as list_pending_gates,
    list_programs as list_programs,
    load_fingerprint as load_fingerprint,
    load_node_context as load_node_context,
    load_program as load_program,
    now_iso as now_iso,
    program_counts as program_counts,
    program_events as program_events,
    program_node_attempts as program_node_attempts,
    program_plan as program_plan,
    running_program_ids as running_program_ids,
    session_workflow_states as session_workflow_states,
)
from .store_graph import (
    RUNTIME_NODE_KINDS as RUNTIME_NODE_KINDS,
    _flow_status_for as _flow_status_for,
    _integrate_node as _integrate_node,
    _write_flows as _write_flows,
    apply_draft_plan as apply_draft_plan,
    apply_plan_revision as apply_plan_revision,
    bump_rework_total as bump_rework_total,
    create_program as create_program,
    update_node as update_node,
    update_run as update_run,
)
from .store_nodes import (
    _MODE_LABEL as _MODE_LABEL,
    _node_detail as _node_detail,
    _text_list as _text_list,
    add_attempt as add_attempt,
    add_node_scope as add_node_scope,
    add_tokens as add_tokens,
    begin_tool_call as begin_tool_call,
    count_merge_steps as count_merge_steps,
    create_runtime_node as create_runtime_node,
    end_tool_call as end_tool_call,
    finish_attempt as finish_attempt,
    mark_tool_calls_reconciled as mark_tool_calls_reconciled,
    node_briefs as node_briefs,
    node_tool_calls as node_tool_calls,
    touch_heartbeat as touch_heartbeat,
)
from .store_templates import (
    _slug as _slug,
    _template_dict as _template_dict,
    delete_user_template as delete_user_template,
    get_user_template as get_user_template,
    list_user_templates as list_user_templates,
    save_template as save_template,
    update_user_template as update_user_template,
)


# 每个程序保留的最近事件条数（设计 §5.2）；更早的事件由回补接口不再提供
EVENT_RETENTION = 1000


async def emit_event(
    program_id: int, event_type: str, node_key: str | None, payload: dict[str, Any]
) -> dict[str, Any]:
    """追加一条程序级事件（分配 run 内单调 seq），返回可广播的信封。"""

    def _op(s):
        root = s.get(WorkflowRun, program_id)
        seq = (root.last_seq or 0) + 1
        root.last_seq = seq
        s.add(
            WorkflowEvent(
                run_id=program_id,
                seq=seq,
                type=event_type,
                node_key=node_key,
                payload_json=payload,
            )
        )
        if seq > EVENT_RETENTION:
            s.query(WorkflowEvent).filter(
                WorkflowEvent.run_id == program_id,
                WorkflowEvent.seq <= seq - EVENT_RETENTION,
            ).delete(synchronize_session=False)
        s.commit()
        return {"session_id": root.session_id, "seq": seq}

    meta = await run_write_locked(_op, label="workflow.emit")
    # 不带顶层 seq：顶层 seq 归会话级序号（ws 层分配并入补偿缓冲）。程序内序号放在 run_seq，
    # 否则会把会话的 lastSeq 错误地推高，断线补发时漏掉中间的会话事件。
    return {
        "session_id": meta["session_id"],
        "envelope": {
            "event": event_type,
            "payload": {
                "run_id": program_id,
                "node_key": node_key,
                "run_seq": meta["seq"],
                **payload,
            },
        },
    }
