"""节点详情、工具调用和执行尝试记录。"""
from __future__ import annotations

from contextlib import nullcontext
from itertools import islice
from typing import Any
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from app.persistence.database import async_session_factory, run_write_locked
from app.persistence.models.workflow import WorkflowAttempt, WorkflowNode, WorkflowRun, WorkflowToolCall

from .store_view import now_iso


async def add_tokens(program_id: int, node_id: int, tokens: int) -> None:
    """累计节点与程序的 token 用量（预算判定依据）。"""
    if tokens <= 0:
        return

    def _op(s):
        root = s.get(WorkflowRun, program_id)
        node = s.get(WorkflowNode, node_id)
        if root is not None:
            root.token_used = (root.token_used or 0) + tokens
        if node is not None:
            node.token_used = (node.token_used or 0) + tokens
        s.commit()

    await run_write_locked(_op, label="workflow.add_tokens")


async def touch_heartbeat(node_id: int) -> None:
    """记录节点最近一次有进展的时间（停滞判定与界面“最近活动”共用）。"""

    def _op(s):
        row = s.get(WorkflowNode, node_id)
        if row is not None:
            row.last_heartbeat_at = now_iso()
            s.commit()

    await run_write_locked(_op, label="workflow.heartbeat")

_MODE_LABEL = {
    "fresh": "新建",
    "checkpoint": "续跑",
    "rework": "返工",
    "repair": "格式修复",
    "manual": "手动重试",
}


def _text_list(items: Any) -> list[str]:
    """产出里的条目转为短文本（最多 20 条，每条 200 字）。"""
    if not isinstance(items, list):
        return []
    return [str(item)[:200] for item in items[:20]]


def _node_detail(kind: str, output: dict[str, Any], verdict: dict[str, Any]) -> dict[str, Any]:
    """按节点类型整理产出：探索 → plan，实现 → verification，评估 → issues（最多 20 条）。"""
    if kind == "explore":
        return {"plan": _text_list(output.get("plan"))}
    if kind == "execute":
        return {"verification": _text_list(output.get("verification"))}
    if kind == "review":
        issues = verdict.get("issues") or []
        cleaned = [
            {
                "severity": str(item.get("severity") or "minor"),
                "file": str(item.get("file") or ""),
                "line": item.get("line") if isinstance(item.get("line"), int) else None,
                "problem": str(item.get("problem") or "")[:300],
                "fix_hint": str(item.get("fix_hint") or "")[:300],
            }
            for item in islice((item for item in issues if isinstance(item, dict)), 20)
        ]
        return {"issues": cleaned}
    return {}


async def node_briefs(node_ids: list[int], *, session: AsyncSession | None = None) -> dict[int, dict[str, Any]]:
    """子代理面板的工作流节点头：节点、所属子工作流与程序、最近一次尝试的模式、评估结论与产出摘要。"""
    ids = list(dict.fromkeys(int(i) for i in node_ids if i))
    if not ids:
        return {}
    # 卡片接口在同一个只读会话中顺序查询，避免再开一个数据库连接。
    # 调用方借入的会话不在此关闭；后台任务仍创建并释放独立会话。
    async with (nullcontext(session) if session is not None else async_session_factory()) as s:
        # 节点的最后一次尝试按主键确定，非 attempt_no；旧版人工重试可能复用序号。
        # node_id 单列索引允许按节点反向取一条记录，无需加载全部工具执行轨迹。
        flow = aliased(WorkflowRun, name="flow")
        program = aliased(WorkflowRun, name="program")
        latest_mode = (
            select(WorkflowAttempt.mode)
            .where(WorkflowAttempt.node_id == WorkflowNode.id)
            .order_by(WorkflowAttempt.id.desc())
            .limit(1)
            .correlate(WorkflowNode)
            .scalar_subquery()
        )
        statement = (
            select(
                WorkflowNode.id, WorkflowNode.node_key, WorkflowNode.title, WorkflowNode.kind,
                WorkflowNode.status, WorkflowNode.attempt_no, WorkflowNode.rework_round,
                WorkflowNode.output_json, WorkflowNode.verdict_json,
                flow.package_key.label("flow_key"), flow.title.label("flow_title"),
                program.id.label("program_id"), program.title.label("program_title"),
                latest_mode.label("mode"),
            )
            .select_from(WorkflowNode)
            .outerjoin(flow, flow.id == WorkflowNode.run_id)
            .outerjoin(program, (program.id == flow.parent_run_id) & (flow.parent_run_id != 0))
            .where(WorkflowNode.id.in_(ids))
        )
        nodes = (await s.execute(statement)).all()
    out: dict[int, dict[str, Any]] = {}
    for node in nodes:
        verdict = node.verdict_json or {}
        output = node.output_json or {}
        out[node.id] = {
            "node_id": node.id,
            "node_key": node.node_key,
            "node_title": node.title or node.node_key,
            "kind": node.kind,
            "status": node.status,
            "attempt_no": int(node.attempt_no or 0),
            "rework_round": int(node.rework_round or 0),
            "mode": _MODE_LABEL.get(node.mode or "", ""),
            "verdict": str(verdict.get("decision") or ""),
            "summary": str(output.get("summary") or output.get("text") or "")[:400],
            "flow_key": node.flow_key or "",
            "flow_title": node.flow_title or node.flow_key or "",
            "program_id": node.program_id,
            "program_title": node.program_title or "",
            # 节点的产出（设计 §7.6）：探索给出计划，实现给出验证结果，评估给出问题清单
            "detail": _node_detail(node.kind, output, verdict),
        }
    return out


async def begin_tool_call(
    attempt_id: int,
    node_id: int,
    llm_call_id: str,
    tool: str,
    args_preview: str,
    effect_json: str | None = None,
) -> int:
    """记录一次工具调用开始（台账）；返回台账编号。"""
    ts = now_iso()

    def _op(s):
        row = WorkflowToolCall(
            attempt_id=attempt_id,
            node_id=node_id,
            llm_call_id=llm_call_id[:128],
            tool=tool[:64],
            args_preview=args_preview[:300],
            effect_json=effect_json,
            status="started",
            started_at=ts,
        )
        s.add(row)
        s.flush()
        call_id = int(row.id)
        s.commit()
        return call_id

    return await run_write_locked(_op, label="workflow.toolcall.begin")


async def end_tool_call(call_id: int, status: str) -> None:
    """补写工具调用的结果（done / failed）。"""

    def _op(s):
        row = s.get(WorkflowToolCall, call_id)
        if row is None:
            return
        row.status = status
        row.finished_at = now_iso()
        s.commit()

    await run_write_locked(_op, label="workflow.toolcall.end")


async def node_tool_calls(node_id: int) -> list[dict[str, Any]]:
    """节点在所有尝试中的工具调用台账（按发生顺序）。"""
    async with async_session_factory() as s:
        rows = (
            (
                await s.execute(
                    select(WorkflowToolCall)
                    .where(WorkflowToolCall.node_id == node_id)
                    .order_by(WorkflowToolCall.id.asc())
                )
            )
            .scalars()
            .all()
        )
    return [
        {
            "id": int(r.id),
            "llm_call_id": r.llm_call_id or "",
            "tool": r.tool,
            "args_preview": r.args_preview or "",
            "effect_json": r.effect_json,
            "status": r.status,
        }
        for r in rows
    ]


async def mark_tool_calls_reconciled(call_ids: list[int]) -> None:
    """续跑对账已经告知过模型的台账记录标记为已对账，避免之后的续跑重复提示。"""
    if not call_ids:
        return

    def _op(s):
        for row in s.query(WorkflowToolCall).filter(WorkflowToolCall.id.in_(call_ids)).all():
            row.status = "reconciled"
        s.commit()

    await run_write_locked(_op, label="workflow.toolcall.reconciled")


async def count_merge_steps(flow_run_id: int, prefix: str) -> int:
    """子工作流内以 prefix 开头的合并步骤数（用于限制同一节点的合并次数）。"""
    async with async_session_factory() as s:
        result = await s.execute(
            select(func.count())
            .select_from(WorkflowNode)
            .where(
                WorkflowNode.run_id == flow_run_id,
                WorkflowNode.kind == "merge",
                WorkflowNode.node_key.startswith(prefix),
            )
        )
        return int(result.scalar_one())


async def create_runtime_node(
    flow_run_id: int,
    *,
    node_key: str,
    title: str,
    kind: str,
    task: str,
    acceptance: list[str],
    write_scope: list[str],
) -> int:
    """运行时在子工作流内追加一个节点（L3 合并步骤），从待启动开始；返回节点编号。"""

    def _op(s):
        row = WorkflowNode(
            run_id=flow_run_id,
            node_key=node_key,
            title=title,
            kind=kind,
            role=None,
            task=task,
            inputs_json=[],
            acceptance_json=list(acceptance),
            write_scope_json=list(write_scope),
            commands_json=[],
            rework_to=None,
            max_rework=None,
            status="pending",
            attempt_no=0,
            rework_round=0,
        )
        s.add(row)
        s.flush()
        node_id = int(row.id)
        s.commit()
        return node_id

    return await run_write_locked(_op, label="workflow.node.insert")


async def add_node_scope(node_id: int, patterns: list[str]) -> list[str]:
    """把节点的写入范围扩展为并集（申请扩展写入范围被授予时使用），返回扩展后的范围。"""

    def _op(s):
        row = s.get(WorkflowNode, node_id)
        if row is None:
            return []
        merged = list(dict.fromkeys([*(row.write_scope_json or []), *patterns]))
        row.write_scope_json = merged
        s.commit()
        return merged

    return await run_write_locked(_op, label="workflow.node.scope")

async def add_attempt(node_id: int, attempt_no: int, mode: str, agent_id: int | None = None) -> int:
    def _op(s):
        row = WorkflowAttempt(
            node_id=node_id,
            attempt_no=attempt_no,
            mode=mode,
            agent_id=agent_id,
            status="running",
            started_at=now_iso(),
        )
        s.add(row)
        s.flush()
        attempt_id = row.id
        s.commit()
        return attempt_id

    return await run_write_locked(_op, label="workflow.add_attempt")


async def finish_attempt(
    attempt_id: int,
    *,
    status: str,
    reason: str = "",
    tool_trace: list[dict[str, Any]] | None = None,
) -> None:
    def _op(s):
        row = s.get(WorkflowAttempt, attempt_id)
        if row is None:
            return
        row.status = status
        row.reason = (reason or "")[:300] or None
        row.ended_at = now_iso()
        row.tool_trace_json = tool_trace or None
        s.commit()

    await run_write_locked(_op, label="workflow.finish_attempt")
