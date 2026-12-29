"""工作流计划修订与程序、节点状态写入。"""
from __future__ import annotations

from typing import Any
from app.core.config import settings
from app.orchestration.workflow.graph import INTEGRATE_NODE_KEY
from app.persistence.database import run_write_locked
from app.persistence.models.workflow import WorkflowEvent, WorkflowNode, WorkflowPlanRevision, WorkflowRun

from .store_view import now_iso


def _flow_status_for(program_status: str) -> str:
    if program_status in ("running", "waiting_human"):
        return "running"
    if program_status == "paused":
        return "paused"
    return "draft"


def _write_flows(s, root: WorkflowRun, plan: dict[str, Any], ts: str) -> None:
    """按计划重写子工作流与节点：只改动尚未开始的部分（调用方保证已开始的节点未变）。"""
    flow_rows = s.query(WorkflowRun).filter(WorkflowRun.parent_run_id == root.id).all()
    by_key = {f.package_key: f for f in flow_rows}
    wanted = {f["key"] for f in plan["flows"]}
    for key, frow in by_key.items():
        if key not in wanted:
            for nrow in s.query(WorkflowNode).filter(WorkflowNode.run_id == frow.id).all():
                s.delete(nrow)
            s.delete(frow)
    for flow in plan["flows"]:
        frow = by_key.get(flow["key"])
        if frow is None:
            frow = WorkflowRun(
                session_id=root.session_id,
                parent_run_id=root.id,
                kind="flow",
                package_key=flow["key"],
                title=flow.get("title") or flow["key"],
                status=_flow_status_for(root.status),
                workspace="",
                isolation=flow.get("isolation") or settings.workflow_isolation_default,
                depends_on_json=list(flow.get("depends_on", [])),
                updated_at=ts,
            )
            s.add(frow)
            s.flush()
        else:
            frow.title = flow.get("title") or flow["key"]
            frow.depends_on_json = list(flow.get("depends_on", []))
            frow.updated_at = ts
        existing = {
            n.node_key: n
            for n in s.query(WorkflowNode).filter(WorkflowNode.run_id == frow.id).all()
        }
        wanted_nodes = {n["key"] for n in flow["nodes"]}
        for key, nrow in existing.items():
            if (
                key not in wanted_nodes
                and nrow.status == "pending"
                and nrow.kind not in RUNTIME_NODE_KINDS
            ):
                s.delete(nrow)
        for node in flow["nodes"]:
            fields = {
                "title": node.get("title") or node["key"],
                "kind": node["kind"],
                "role": node.get("role"),
                "task": node.get("task", ""),
                "inputs_json": list(node.get("inputs", [])),
                "acceptance_json": list(node.get("acceptance", [])),
                "write_scope_json": list(node.get("write_scope", [])),
                "commands_json": list(node.get("commands", [])),
                "rework_to": node.get("rework_to"),
                "max_rework": node.get("max_rework"),
                "question": node.get("question"),
            }
            nrow = existing.get(node["key"])
            if nrow is None:
                s.add(
                    WorkflowNode(
                        run_id=frow.id,
                        node_key=node["key"],
                        status="pending",
                        attempt_no=0,
                        rework_round=0,
                        **fields,
                    )
                )
            elif nrow.status == "pending":
                for name, value in fields.items():
                    setattr(nrow, name, value)
        if frow.isolation == "worktree":
            # 独立工作树：并入节点等待本子工作流的全部步骤，修订后步骤变了就同步依赖
            upstream = [n["key"] for n in flow["nodes"]]
            integrate = existing.get(INTEGRATE_NODE_KEY)
            if integrate is None:
                s.add(_integrate_node(frow.id, upstream))
            elif integrate.status == "pending":
                integrate.inputs_json = upstream


async def apply_plan_revision(program_id: int, plan: dict[str, Any], rev: int, reason: str) -> None:
    """运行中修订计划（设计 §4.5 第 5 点）：只改动尚未开始的子工作流与节点，已校验后一次落库。

    调用方负责校验：已开始的节点必须与原规格一致、已开始的子工作流不得删除或改依赖。
    """
    ts = now_iso()

    def _op(s):
        root = s.get(WorkflowRun, program_id)
        if root is None:
            return
        root.graph_json = plan
        root.plan_rev = rev
        root.title = plan["title"]
        root.goal = plan["goal"]
        root.rationale = plan.get("rationale", "")
        root.updated_at = ts
        s.add(
            WorkflowPlanRevision(run_id=program_id, rev=rev, graph_json=plan, reason=reason[:300])
        )
        _write_flows(s, root, plan, ts)
        s.commit()

    await run_write_locked(_op, label="workflow.amend")


async def apply_draft_plan(program_id: int, plan: dict[str, Any]) -> None:
    """草稿计划的局部改写（如替换某个子工作流的模板）：不产生修订记录，也不占用修订次数。"""
    ts = now_iso()

    def _op(s):
        root = s.get(WorkflowRun, program_id)
        if root is None:
            return
        root.graph_json = plan
        root.updated_at = ts
        _write_flows(s, root, plan, ts)
        s.commit()

    await run_write_locked(_op, label="workflow.draft_plan")


# 由运行时追加、不属于计划的节点类型（修订计划时不得删除）
RUNTIME_NODE_KINDS = frozenset({"integrate", "merge"})


def _integrate_node(flow_run_id: int, upstream_keys: list[str]) -> WorkflowNode:
    """独立工作树子工作流的并入节点：在全部步骤完成后把改动并入主工作区，不调用模型。"""
    return WorkflowNode(
        run_id=flow_run_id,
        node_key=INTEGRATE_NODE_KEY,
        title="并入主工作区",
        kind="integrate",
        role=None,
        task="",
        inputs_json=list(upstream_keys),
        acceptance_json=[],
        write_scope_json=[],
        commands_json=[],
        rework_to=None,
        max_rework=None,
        status="pending",
        attempt_no=0,
        rework_round=0,
    )

# ── 写入 ─────────────────────────────────────────────


async def create_program(
    *, session_id: int, plan: dict[str, Any], workspace: str, origin_turn_id: int | None
) -> int:
    """落库程序、子工作流与节点（初始为 draft），并写入第一版计划与创建事件。"""

    def _op(s):
        ts = now_iso()
        root = WorkflowRun(
            session_id=session_id,
            kind="program",
            title=plan["title"],
            goal=plan["goal"],
            rationale=plan.get("rationale", ""),
            based_on=plan.get("based_on"),
            status="draft",
            workspace=workspace,
            graph_json=plan,
            plan_rev=1,
            origin_turn_id=origin_turn_id,
            last_turn_id=origin_turn_id,
            updated_at=ts,
        )
        s.add(root)
        s.flush()
        for flow in plan["flows"]:
            flow_row = WorkflowRun(
                session_id=session_id,
                parent_run_id=root.id,
                kind="flow",
                package_key=flow["key"],
                title=flow.get("title") or flow["key"],
                status="draft",
                workspace="",
                isolation=flow.get("isolation") or settings.workflow_isolation_default,
                depends_on_json=list(flow.get("depends_on", [])),
                updated_at=ts,
            )
            s.add(flow_row)
            s.flush()
            for node in flow["nodes"]:
                s.add(
                    WorkflowNode(
                        run_id=flow_row.id,
                        node_key=node["key"],
                        title=node.get("title") or node["key"],
                        kind=node["kind"],
                        role=node.get("role"),
                        task=node.get("task", ""),
                        inputs_json=list(node.get("inputs", [])),
                        acceptance_json=list(node.get("acceptance", [])),
                        write_scope_json=list(node.get("write_scope", [])),
                        commands_json=list(node.get("commands", [])),
                        rework_to=node.get("rework_to"),
                        max_rework=node.get("max_rework"),
                        question=node.get("question"),
                        status="pending",
                        attempt_no=0,
                        rework_round=0,
                    )
                )
            if flow_row.isolation == "worktree":
                s.add(_integrate_node(flow_row.id, [n["key"] for n in flow["nodes"]]))
        s.add(WorkflowPlanRevision(run_id=root.id, rev=1, graph_json=plan, reason="初始计划"))
        s.add(
            WorkflowEvent(
                run_id=root.id,
                seq=1,
                type="workflow.log.appended",
                node_key=None,
                payload_json={"text": f"已创建工作流计划：{plan['title']}", "level": "info"},
            )
        )
        root.last_seq = 1
        s.commit()
        return root.id

    return await run_write_locked(_op, label="workflow.create_program")


async def update_run(run_id: int, **fields: Any) -> None:
    def _op(s):
        row = s.get(WorkflowRun, run_id)
        if row is None:
            return
        for key, value in fields.items():
            setattr(row, key, value)
        row.updated_at = now_iso()
        s.commit()

    await run_write_locked(_op, label="workflow.update_run")


async def update_node(node_id: int, **fields: Any) -> None:
    def _op(s):
        row = s.get(WorkflowNode, node_id)
        if row is None:
            return
        for key, value in fields.items():
            setattr(row, key, value)
        s.commit()

    await run_write_locked(_op, label="workflow.update_node")


async def bump_rework_total(program_id: int) -> None:
    def _op(s):
        row = s.get(WorkflowRun, program_id)
        if row is not None:
            row.rework_total = (row.rework_total or 0) + 1
            s.commit()

    await run_write_locked(_op, label="workflow.bump_rework")
