"""工作流快照、事件回补、运行列表及节点历史的只读投影。"""
from __future__ import annotations

from contextlib import nullcontext
from datetime import datetime, timezone
from typing import Any
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import case, func, select
from sqlalchemy.orm import aliased, defer
from app.persistence.database import async_session_factory, engine
from app.persistence.models.workflow import WorkflowAttempt, WorkflowEvent, WorkflowNode, WorkflowRun


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# _run_dict 公开完整计划，但不公开暂停时的文件指纹；预算始终由当前配置决定。
_RUN_VIEW_FIELDS = (
    defer(WorkflowRun.fingerprint_json, raiseload=True),
    defer(WorkflowRun.created_at, raiseload=True),
    defer(WorkflowRun.token_budget, raiseload=True),
)


def _run_dict(row: WorkflowRun) -> dict[str, Any]:
    return {
        "id": row.id,
        "session_id": row.session_id,
        "parent_run_id": row.parent_run_id,
        "kind": row.kind,
        "package_key": row.package_key,
        "title": row.title or "",
        "goal": row.goal or "",
        "rationale": row.rationale or "",
        "based_on": row.based_on,
        "status": row.status,
        "pause_kind": row.pause_kind,
        "pause_reason": row.pause_reason,
        "closed_reason": row.closed_reason,
        "paused_at": row.paused_at,
        "resume_count": row.resume_count or 0,
        "rework_total": row.rework_total or 0,
        "token_used": row.token_used or 0,
        "token_budget": _budget_for(row),
        "workspace": row.workspace or "",
        "isolation": row.isolation or "shared",
        "depends_on": list(row.depends_on_json or []),
        "graph": row.graph_json,
        "plan_rev": row.plan_rev or 1,
        "origin_turn_id": row.origin_turn_id,
        "last_turn_id": row.last_turn_id,
        "last_seq": row.last_seq or 0,
        "started_at": row.started_at,
        "updated_at": row.updated_at,
        "finished_at": row.finished_at,
        "error": row.error_json,
    }


def _budget_for(row: WorkflowRun) -> int:
    """程序的 token 预算取当前设置（保存即生效）；子工作流不单独计预算。"""
    if row.parent_run_id is not None:
        return 0
    from app.core.config import settings

    return max(0, int(settings.workflow_token_budget_per_run or 0))


def _node_dict(row: WorkflowNode) -> dict[str, Any]:
    return {
        "id": row.id,
        "run_id": row.run_id,
        "key": row.node_key,
        "title": row.title or row.node_key,
        "kind": row.kind,
        "role": row.role,
        "task": row.task or "",
        "inputs": list(row.inputs_json or []),
        "acceptance": list(row.acceptance_json or []),
        "write_scope": list(row.write_scope_json or []),
        "commands": list(row.commands_json or []),
        "rework_to": row.rework_to,
        "max_rework": row.max_rework,
        "question": row.question,
        "status": row.status,
        "reason": row.reason,
        "attempt_no": row.attempt_no or 0,
        "rework_round": row.rework_round or 0,
        "output": row.output_json,
        "verdict": row.verdict_json,
        "checks": row.checks_json,
        "agent_id": row.agent_id,
        "next_retry_at": row.next_retry_at,
        "started_at": row.started_at,
        "finished_at": row.finished_at,
        "error": row.error_json,
        "pending": row.pending_json,
        "conflict": row.conflict_json,
        "last_heartbeat_at": row.last_heartbeat_at,
        "token_used": row.token_used or 0,
    }


# ── 读取 ─────────────────────────────────────────────


def _step_order(graph: dict[str, Any] | None) -> dict:
    """实际节点可能是调整或运行时追加的，先按计划排，其余再按主键。"""
    return {
        f.get("key"): {n.get("key"): i for i, n in enumerate(f.get("nodes") or [])}
        for f in (graph or {}).get("flows") or []
    }


async def load_program(program_id: int, *, session: AsyncSession | None = None) -> dict[str, Any] | None:
    """程序快照：根运行 + 子工作流（含节点）。不存在或不是程序返回 None。"""
    async with (nullcontext(session) if session is not None else async_session_factory()) as s:
        root = await s.get(WorkflowRun, program_id, options=_RUN_VIEW_FIELDS)
        if root is None or root.kind != "program":
            return None
        flows = (
            (
                await s.execute(
                    select(WorkflowRun)
                    .options(*_RUN_VIEW_FIELDS)
                    .where(WorkflowRun.parent_run_id == program_id)
                    .order_by(WorkflowRun.id)
                )
            )
            .scalars()
            .all()
        )
        flow_ids = [f.id for f in flows]
        nodes_by_flow: dict[int, list[dict[str, Any]]] = {fid: [] for fid in flow_ids}
        if flow_ids:
            node_rows = (
                (
                    await s.execute(
                        # 每个流程下方已有 (计划次序, 节点主键) 全序；不再把跨流程节点按主键排第二遍。
                        select(WorkflowNode).where(WorkflowNode.run_id.in_(flow_ids))
                    )
                )
                .scalars()
                .all()
            )
            for row in node_rows:
                nodes_by_flow[row.run_id].append(_node_dict(row))
        # 步骤按计划中的顺序排列（改模板、修订后行的创建顺序不代表计划顺序）；
        # 运行时追加的步骤（并入、合并）排在最后
        plan_order = _step_order(root.graph_json)
        for f in flows:
            order = plan_order.get(f.package_key or "", {})
            nodes_by_flow[f.id].sort(key=lambda n: (order.get(n["key"], len(order) + 1), n["id"]))
        return {
            "run": _run_dict(root),
            "flows": [{"run": _run_dict(f), "nodes": nodes_by_flow.get(f.id, [])} for f in flows],
        }


async def load_fingerprint(program_id: int) -> dict[str, str] | None:
    """仅投影程序暂停时记录的工作区指纹，不读取或解析运行图。"""
    async with async_session_factory() as s:
        record = await s.scalar(select(WorkflowRun.fingerprint_json).where(WorkflowRun.id == program_id))
        return dict(record) if record else None


async def program_counts() -> dict[str, int]:
    """程序级计数（跨会话）：运行中（含等待决定）与已暂停，设置页概览使用。"""
    async with async_session_factory(bind=engine) as s:
        rows = (
            await s.execute(
                select(WorkflowRun.status, func.count())
                .where(
                    WorkflowRun.kind == "program",
                    WorkflowRun.status.in_(["running", "waiting_human", "paused"]),
                )
                .group_by(WorkflowRun.status)
            )
        ).all()
    counts = {str(status): int(n) for status, n in rows}
    return {
        "running": counts.get("running", 0) + counts.get("waiting_human", 0),
        "paused": counts.get("paused", 0),
    }


async def running_program_ids(
    session_id: int | None = None, statuses: tuple[str, ...] = ("running", "waiting_human")
) -> list[int]:
    """需要调度的程序：运行中，或等待决定但其它子工作流仍可推进；可按会话与状态筛选。"""
    async with async_session_factory() as s:
        stmt = select(WorkflowRun.id).where(
            WorkflowRun.kind == "program", WorkflowRun.status.in_(list(statuses))
        )
        if session_id is not None:
            stmt = stmt.where(WorkflowRun.session_id == session_id)
        rows = (await s.execute(stmt)).scalars().all()
        return list(rows)


async def find_node(flow_run_id: int, node_key: str) -> dict[str, Any] | None:
    async with async_session_factory() as s:
        row = (
            (
                await s.execute(
                    select(WorkflowNode).where(
                        WorkflowNode.run_id == flow_run_id, WorkflowNode.node_key == node_key
                    )
                )
            )
            .scalars()
            .first()
        )
        return _node_dict(row) if row is not None else None


async def has_program(program_id: int) -> bool:
    """仅做旧快照入口的根程序存在性检查，不载入计划、输出或子工作流。"""
    async with async_session_factory() as db:
        return await db.scalar(select(WorkflowRun.id).where(
            WorkflowRun.id == program_id, WorkflowRun.kind == "program"
        )) is not None


async def program_plan(program_id: int) -> dict[str, Any] | None:
    """None 表示没有程序，空字典表示程序尚无可保存的计划。"""
    async with async_session_factory() as db:
        row = (await db.execute(select(WorkflowRun.graph_json).where(
            WorkflowRun.id == program_id, WorkflowRun.kind == "program"
        ))).one_or_none()
        return None if row is None else row.graph_json or {}


def _event_dict(row) -> dict[str, Any]:
    return {
        "seq": row.seq,
        "type": row.type,
        "node_key": row.node_key,
        "payload": row.payload_json or {},
        "created_at": str(row.created_at),
    }


def _event_columns():
    return (
        WorkflowEvent.seq, WorkflowEvent.type, WorkflowEvent.node_key,
        WorkflowEvent.payload_json, WorkflowEvent.created_at,
    )


async def program_events(
    program_id: int, after_seq: int = 0, *, session: AsyncSession | None = None
) -> list[dict[str, Any]] | None:
    """断线重连：一条查询区分非根程序、无新事件和实际有更新。

    游标条件必须留在 JOIN 内；放到 WHERE 会导致合法的空页变成 404。
    仍按 (run_id, seq) 唯一索引顺序返回至多 200 条，避免预先物化完整图。
    """
    stmt = (
        select(*_event_columns()).select_from(WorkflowRun)
        .outerjoin(WorkflowEvent, (WorkflowEvent.run_id == WorkflowRun.id) & (WorkflowEvent.seq > after_seq))
        .where(WorkflowRun.id == program_id, WorkflowRun.kind == "program")
        .order_by(WorkflowEvent.seq)
        .limit(200)
    )
    async with (nullcontext(session) if session is not None else async_session_factory()) as db:
        rows = (await db.execute(stmt)).all()
    if not rows:
        return None
    return [_event_dict(row) for row in rows if row.seq is not None]


async def list_events(
    program_id: int, after_seq: int = 0, limit: int = 200
) -> list[dict[str, Any]]:
    """内部读取沿用旧调用语义；HTTP 根程序判断由 program_events 负责。"""
    async with async_session_factory() as db:
        rows = await db.execute(
            select(*_event_columns())
            .where(WorkflowEvent.run_id == program_id, WorkflowEvent.seq > after_seq)
            .order_by(WorkflowEvent.seq).limit(limit)
        )
        return [_event_dict(row) for row in rows]


_SESSION_STATE_PRIORITY = ("attention", "paused", "running", "draft")
_SESSION_STATE_OF = {
    "waiting_human": "attention",
    "paused": "paused",
    "running": "running",
    "draft": "draft",
}


async def session_workflow_states(session_ids: list[int]) -> dict[int, str]:
    """各会话在侧栏展示的工作流状态（同一会话取最需要关注的一个）。

    优先级：待你决定 > 已暂停 > 进行中 > 待确认。
    """
    if not session_ids:
        return {}
    async with async_session_factory() as s:
        rows = (
            await s.execute(
                select(WorkflowRun.session_id, WorkflowRun.status).where(
                    WorkflowRun.session_id.in_(session_ids),
                    WorkflowRun.parent_run_id.is_(None),
                    WorkflowRun.status.in_(tuple(_SESSION_STATE_OF)),
                )
            )
        ).all()
    out: dict[int, str] = {}
    for sid, status in rows:
        state = _SESSION_STATE_OF[status]
        current = out.get(int(sid))
        if current is None or _SESSION_STATE_PRIORITY.index(state) < _SESSION_STATE_PRIORITY.index(
            current
        ):
            out[int(sid)] = state
    return out


async def list_paused_workflows(session_id: int, limit: int = 5) -> list[dict[str, Any]]:
    """本会话中已暂停、可续跑的程序（供新一轮的上下文注入）。"""
    async with async_session_factory() as s:
        rows = (await s.execute(
            select(
                WorkflowRun.id, WorkflowRun.title, WorkflowRun.pause_kind,
                WorkflowRun.pause_reason, WorkflowRun.paused_at,
            )
            .where(
                WorkflowRun.session_id == session_id,
                WorkflowRun.kind == "program",
                WorkflowRun.status == "paused",
            )
            .order_by(WorkflowRun.id.desc())
            .limit(limit)
        )).all()
        progress = await _progress_by_program(s, [row.id for row in rows])
    return [
        {
            "program_id": row.id,
            "title": row.title or "",
            "progress": progress.get(row.id, {"done": 0, "total": 0}),
            "pause_kind": row.pause_kind or "",
            "pause_reason": row.pause_reason or "",
            "paused_at": row.paused_at or "",
        }
        for row in rows
    ]


async def list_pending_gates(session_id: int, limit: int = 3) -> list[dict[str, Any]]:
    """本会话中等待确认的步骤（plan-workflow-collab）：新一轮注入上下文，用户在输入框回复即可决定。"""
    from app.orchestration.workflow import report

    # 先按程序截断，再查询对应节点；不能按节点截断或把不同程序的同名流程合并。
    async with async_session_factory() as s:
        programs = (await s.execute(
            select(WorkflowRun.id, WorkflowRun.title, WorkflowRun.graph_json)
            .where(
                WorkflowRun.session_id == session_id,
                WorkflowRun.kind == "program",
                WorkflowRun.status == "waiting_human",
            )
            .order_by(WorkflowRun.id.desc())
            .limit(limit)
        )).all()
        if not programs:
            return []
        rows = (await s.execute(
            select(
                WorkflowRun.parent_run_id, WorkflowRun.id.label("flow_id"),
                WorkflowRun.package_key, WorkflowRun.title.label("flow_title"),
                WorkflowNode.id, WorkflowNode.node_key, WorkflowNode.title, WorkflowNode.status,
                WorkflowNode.reason, WorkflowNode.rework_to,
                WorkflowNode.conflict_json, WorkflowNode.verdict_json,
            )
            .join(WorkflowNode, WorkflowNode.run_id == WorkflowRun.id)
            .where(
                WorkflowRun.parent_run_id.in_([p.id for p in programs]),
                WorkflowNode.status == "waiting_human",
            )
            .order_by(WorkflowRun.id, WorkflowNode.id)
        )).all()
    by_program: dict[int, dict[int, dict[str, Any]]] = {}
    for row in rows:
        flows = by_program.setdefault(row.parent_run_id, {})
        flow = flows.setdefault(row.flow_id, {
            "run": {"package_key": row.package_key, "title": row.flow_title}, "nodes": [],
        })
        flow["nodes"].append({
            "id": row.id, "key": row.node_key, "title": row.title, "status": row.status,
            "reason": row.reason, "rework_to": row.rework_to,
            "conflict": row.conflict_json, "verdict": row.verdict_json,
        })
    items: list[dict[str, Any]] = []
    for program in programs:
        groups = list(by_program.get(program.id, {}).values())
        order_map = _step_order(program.graph_json)
        for group in groups:
            order = order_map.get(group["run"]["package_key"] or "", {})
            group["nodes"].sort(key=lambda n: (order.get(n["key"], len(order) + 1), n["id"]))
        # 和完整快照共用同一套展示及决定选项规则。
        items.extend(report.pending_gates({
            "run": {"id": program.id, "title": program.title}, "flows": groups,
        }))
    return items


async def _progress_by_program(s, program_ids: list[int]) -> dict[int, dict[str, int]]:
    """各程序的步骤完成情况（done 含 skipped）；一次分组查询，避免逐个程序访问数据库。"""
    if not program_ids:
        return {}
    done = case((WorkflowNode.status.in_(("done", "skipped")), 1), else_=0)
    rows = (await s.execute(
        select(WorkflowRun.parent_run_id, func.count(), func.sum(done))
        .join(WorkflowNode, WorkflowNode.run_id == WorkflowRun.id)
        .where(WorkflowRun.parent_run_id.in_(program_ids))
        .group_by(WorkflowRun.parent_run_id)
    )).all()
    return {
        int(parent_id): {"done": int(finished), "total": int(total)}
        for parent_id, total, finished in rows
    }


async def list_programs(session_id: int, *, session: AsyncSession | None = None) -> list[dict[str, Any]]:
    """会话内的程序列表（不含节点明细；每行附带 progress 摘要，供侧栏与面板列表使用）。"""
    async with (nullcontext(session) if session is not None else async_session_factory()) as s:
        rows = (
            (
                await s.execute(
                    select(WorkflowRun)
                    .options(*_RUN_VIEW_FIELDS)
                    .where(WorkflowRun.session_id == session_id, WorkflowRun.kind == "program")
                    .order_by(WorkflowRun.id.desc())
                )
            )
            .scalars()
            .all()
        )
        progress = await _progress_by_program(s, [r.id for r in rows])
        return [
            {**_run_dict(r), "progress": progress.get(r.id, {"done": 0, "total": 0})} for r in rows
        ]


async def load_node_context(node_id: int) -> dict[str, Any] | None:
    """节点执行所需的上下文：节点本身、所属子工作流、程序、会话、工作区与上游产出。"""
    async with async_session_factory() as s:
        node = await s.get(WorkflowNode, node_id)
        if node is None:
            return None
        flow = await s.get(WorkflowRun, node.run_id)
        root = await s.get(WorkflowRun, flow.parent_run_id) if flow and flow.parent_run_id else None
        if flow is None or root is None:
            return None
        upstream_keys = list(node.inputs_json or [])
        upstream: dict[str, dict[str, Any]] = {}
        if upstream_keys:
            rows = (
                (
                    await s.execute(
                        select(WorkflowNode).where(
                            WorkflowNode.run_id == flow.id, WorkflowNode.node_key.in_(upstream_keys)
                        )
                    )
                )
                .scalars()
                .all()
            )
            for row in rows:
                upstream[row.node_key] = {"kind": row.kind, "output": row.output_json or {}}
        return {
            "node": _node_dict(node),
            "flow_run_id": flow.id,
            "flow_key": flow.package_key or "",
            "program_id": root.id,
            "session_id": root.session_id,
            "workspace": (flow.workspace or root.workspace or "")
            if flow
            else (root.workspace or ""),
            "goal": root.goal or "",
            "turn_id": root.last_turn_id or root.origin_turn_id,
            "upstream": upstream,
        }


async def _attempt_rows(s, node_id: int) -> list[dict[str, Any]]:
    rows = (await s.execute(
        select(
            WorkflowAttempt.attempt_no, WorkflowAttempt.mode, WorkflowAttempt.status,
            WorkflowAttempt.reason, WorkflowAttempt.started_at, WorkflowAttempt.ended_at,
        )
        .where(WorkflowAttempt.node_id == node_id)
        .order_by(WorkflowAttempt.id.asc())
    )).all()
    return [
        {
            "attempt_no": r.attempt_no,
            "mode": r.mode,
            "status": r.status,
            "reason": r.reason,
            "started_at": r.started_at,
            "ended_at": r.ended_at,
        }
        for r in rows
    ]


async def program_node_attempts(
    program_id: int, flow_key: str, node_key: str
) -> tuple[bool, list[dict[str, Any]] | None]:
    """HTTP 只读入口：分别保留程序不存在、节点不存在和已有节点但无尝试三种情况。"""
    program = aliased(WorkflowRun, name="program")
    flow = aliased(WorkflowRun, name="flow")
    # 同一程序若含重复的流程键，仍让 one_or_none 拒绝歧义，不能误取任意一条。
    statement = (
        select(WorkflowNode.id)
        .select_from(program)
        .outerjoin(flow, (flow.parent_run_id == program.id) & (flow.package_key == flow_key))
        .outerjoin(WorkflowNode, (WorkflowNode.run_id == flow.id) & (WorkflowNode.node_key == node_key))
        .where(program.id == program_id, program.kind == "program")
    )
    async with async_session_factory(bind=engine) as s:
        row = (await s.execute(statement)).one_or_none()
        if row is None:
            return False, None
        if row.id is None:
            return True, None
        return True, await _attempt_rows(s, row.id)


async def list_node_attempts(
    program_id: int, flow_key: str, node_key: str
) -> list[dict[str, Any]] | None:
    """节点的尝试历史（按尝试序号）；节点不存在返回 None。"""
    async with async_session_factory() as s:
        flow = (
            await s.execute(
                select(WorkflowRun.id).where(
                    WorkflowRun.parent_run_id == program_id,
                    WorkflowRun.package_key == flow_key,
                )
            )
        ).scalar_one_or_none()
        if flow is None:
            return None
        node_id = (
            await s.execute(
                select(WorkflowNode.id).where(
                    WorkflowNode.run_id == flow, WorkflowNode.node_key == node_key
                )
            )
        ).scalar_one_or_none()
        if node_id is None:
            return None
        return await _attempt_rows(s, node_id)
