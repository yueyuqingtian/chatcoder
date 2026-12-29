"""工作流运行时共用的纯辅助函数、通知、异常和类型。"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from app.core.config import settings
from app.orchestration.workflow import report, store
from app.orchestration.workflow.commands import CommandGate
from app.orchestration.workflow.scheduler import (
    REASON_FLOW_FULL,
    REASON_GLOBAL_FULL,
    REASON_SESSION_FULL,
)
from app.orchestration.workflow.verdict import ReviewDecision

REPAIR_HINT = (
    "上一条输出不符合评估契约。请只输出一个 JSON 对象"
    "（decision / summary / criteria / issues），不要附加其它文字。"
)

logger = logging.getLogger("app.orchestration.workflow.runtime")

_POOL_REASON_TEXT = {
    # plan-workflow-collab：排队原因用通俗说法，不暴露“并发名额 / 上限”等调度术语
    REASON_GLOBAL_FULL: "排队中：同时进行的步骤较多，空出后自动开始",
    REASON_SESSION_FULL: "排队中：本会话同时进行的步骤较多，空出后自动开始",
    REASON_FLOW_FULL: "排队中：等这个子工作流里正在进行的步骤先完成",
}

_QUEUED_TEXT = "排队中，即将开始"
_TERMINAL_FLOW = frozenset({"succeeded", "failed", "cancelled"})
# 同一节点在一次运行中最多追加的合并步骤数（L3）；超过后直接转入用户决定（L4）
MAX_MERGE_STEPS = 2

Broadcast = Callable[[int, dict[str, Any]], Awaitable[None]]
CommandRunner = Callable[[str, str], Awaitable[dict[str, Any]]]
# 检查命令的权限门控：(命令, session_id=, workspace=, origin=) → 放行 / 不运行及原因
CommandGateFn = Callable[..., Awaitable[CommandGate]]
# 程序关键状态变化时通知主代理（会话、文本）：空闲则唤醒一轮，忙则注入当前轮
Notify = Callable[[int, str], Awaitable[None]]
# 续跑 / 重试前的模型可达性预检：(可达, 不可达原因)，参数为会话编号
ModelProbe = Callable[[int | None], Awaitable[tuple[bool, str]]]


async def _no_notify(session_id: int, text: str) -> None:
    return None


def _token_budget_exhausted(snap: dict[str, Any]) -> bool:
    budget = int(snap["run"]["token_budget"] or 0)
    return budget > 0 and int(snap["run"]["token_used"] or 0) >= budget


def _budget_reason(snap: dict[str, Any]) -> str:
    used = int(snap["run"]["token_used"] or 0)
    budget = int(snap["run"]["token_budget"] or 0)
    return f"token 预算已用完（已用 {used:,} / 预算 {budget:,}），已保留进度，调高预算后可继续"


def _budget_notice(snap: dict[str, Any]) -> str:
    return (
        f"[系统通知] 工作流『{snap['run']['title']}』的 token 预算已用完，已暂停并保留进度。"
        "请告知用户：可在设置 → 工作流中调高预算后继续，或放弃该工作流。"
    )


def _nodes_of(snap: dict[str, Any]) -> list[dict[str, Any]]:
    return [node for flow in snap["flows"] for node in flow["nodes"]]


def _succeeded_notice(snap: dict[str, Any]) -> str:
    nodes = _nodes_of(snap)
    done = sum(1 for n in nodes if n["status"] in ("done", "skipped"))
    remaining = report.remaining_issue_count(snap)
    tail = (
        f"评估留下 {remaining} 个未返工的问题（见报告中的“遗留问题”）：请先自行核实哪些是真问题，"
        "再向用户说明并询问是否需要整改；用户确认整改时可直接修改，或规划一个新的工作流。"
        if remaining
        else "询问用户是否需要后续调整。"
    )
    return (
        f"[系统通知] 工作流『{snap['run']['title']}』已全部完成（{done}/{len(nodes)} 步）。"
        "以下是过程报告。请向用户汇报：各子工作流的产出与关键改动、验证结果、"
        "是否返工及原因、每轮评估发现的问题与整改情况、剩余风险。"
        + tail
        + "\n\n"
        + report.program_report(snap)
    )


def _failed_notice(snap: dict[str, Any]) -> str:
    failed = next((n for n in _nodes_of(snap) if n["status"] == "failed"), None)
    detail = ""
    if failed is not None:
        message = (failed.get("error") or {}).get("message") or "执行失败"
        detail = f"（节点『{failed['key']}』：{message}）"
    return (
        f"[系统通知] 工作流『{snap['run']['title']}』执行失败{detail}。"
        "请向用户说明原因与已完成的进展，并询问是重试该节点、从断点继续，还是调整计划。"
        "\n\n" + report.program_report(snap)
    )


_GATE_GUIDE = (
    "请这样处理：1. 先核实——评估问题是否成立（读相关代码、必要时运行命令，"
    "或用 subagent_inspect 查看评估子代理的过程）；"
    "2. 向用户汇报：哪些是真问题、哪些可能是误判或次要问题，"
    "给出你的建议（返工 / 采纳 / 中止）；3. 等用户确认后，调用 decide_workflow 提交决定，"
    "用户的补充要求写进 feedback（用户附了图片或文件时，把要点与附件编号一并写进去）。"
    "不要替用户做决定；用户已在工作流卡片上直接决定时无需再调用。"
)


def _gate_notice(snap: dict[str, Any], node_id: int | None = None) -> str:
    gates = report.pending_gates(snap)
    if node_id is not None:
        keys = {
            (f["run"]["package_key"], n["key"])
            for f in snap["flows"]
            for n in f["nodes"]
            if n["id"] == node_id
        }
        gates = [g for g in gates if (g["flow_key"], g["node_key"]) in keys] or gates
    if not gates:
        return f"[系统通知] 工作流『{snap['run']['title']}』需要用户决定，请向用户说明情况。"
    blocks = "\n".join(report.gate_block(g) for g in gates)
    return (
        f"[系统通知] 工作流『{snap['run']['title']}』有步骤在等待确认，相关子工作流已暂停推进"
        "（其它子工作流照常运行）：\n" + blocks + "\n" + _GATE_GUIDE
    )


def _default_retry_plan() -> list[float]:
    from app.orchestration.agent_loop import (
        _retry_plan,  # 延迟导入：避免加载整条代理循环
    )

    return _retry_plan()


class WorkflowLocalChangesError(ValueError):
    """开始独立工作树子工作流时，主工作区有未提交的改动：需用户确认（工作树基于最近一次提交）。"""

    def __init__(self, files: list[str]) -> None:
        self.files = files
        super().__init__("主工作区有未提交的改动，独立工作树看不到这些改动")


class WorkflowDriftError(ValueError):
    """暂停期间写入范围内的文件被外部改动：续跑前需用户确认（§6.6）。"""

    def __init__(self, files: list[str]) -> None:
        self.files = files
        shown = "、".join(files[:3])
        more = f" 等 {len(files)} 个文件" if len(files) > 3 else ""
        super().__init__(
            f"工作区在暂停期间有改动（{shown}{more}），继续可能覆盖这些改动，请确认后再继续"
        )


class WorkflowPlanInvalidError(ValueError):
    """替换模板后计划未通过校验（如成环、写入范围重叠）：附带诊断，界面逐条展示。"""

    def __init__(self, errors: list[dict[str, Any]]) -> None:
        self.errors = errors
        self.message = errors[0]["message"] if errors else "计划未通过校验"
        super().__init__(self.message)


class WorkflowModelUnavailableError(ValueError):
    """续跑或重试前模型不可达：保持暂停、不改动节点，也不消耗重试次数（§6.3 第 2 步）。"""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(f"模型暂时不可用（{reason}），已保留进度，稍后再试")


# 运行中修订计划的次数上限（设计 §4.5：最多 3 次修订，版本号从 1 开始）
MAX_PLAN_REVISIONS = 3
_NODE_SPEC_FIELDS = (
    "kind",
    "role",
    "task",
    "inputs",
    "acceptance",
    "write_scope",
    "commands",
    "rework_to",
    "max_rework",
    "question",
)


def _node_spec(node: dict[str, Any]) -> dict[str, Any]:
    """节点的规格部分：用于判断已开始的节点是否被修订改动。"""
    key = node.get("key") or node.get("node_key")
    spec: dict[str, Any] = {"title": node.get("title") or key}
    for name in _NODE_SPEC_FIELDS:
        value = node.get(name)
        spec[name] = list(value) if isinstance(value, list) else (value if value != "" else None)
    return spec


def _frozen_violation(snap: dict[str, Any], new_plan: dict[str, Any]) -> str | None:
    """已开始（非 pending）的子工作流与节点必须保持原样；返回首个违规说明，没有则 None。"""
    new_flows = {f["key"]: f for f in new_plan["flows"]}
    for flow in snap["flows"]:
        key = flow["run"]["package_key"]
        started = [n for n in flow["nodes"] if n["status"] != "pending"]
        if not started:
            continue
        if key not in new_flows:
            return f"子工作流『{key}』已有节点开始执行，不能删除"
        new_flow = new_flows[key]
        if sorted(new_flow.get("depends_on") or []) != sorted(flow["run"].get("depends_on") or []):
            return f"子工作流『{key}』已有节点开始执行，不能修改依赖"
        new_nodes = {n["key"]: n for n in new_flow["nodes"]}
        for node in started:
            new_node = new_nodes.get(node["key"])
            if new_node is None:
                return f"节点『{key}/{node['key']}』已开始执行，不能删除"
            if _node_spec(new_node) != _node_spec(node):
                return f"节点『{key}/{node['key']}』已开始执行，不能修改；只能调整尚未开始的步骤"
    return None


def _scope_patterns(snap: dict[str, Any]) -> list[str]:
    """程序的写入范围并集：只有 execute 节点会写文件，其余节点只读。"""
    return sorted(
        {
            pattern
            for flow in snap["flows"]
            for node in flow["nodes"]
            if node["kind"] == "execute"
            for pattern in (node["write_scope"] or [])
        }
    )


async def _default_broadcast(session_id: int, event: dict[str, Any]) -> None:
    from app.orchestration.agent_events import broadcast

    await broadcast(session_id, event)


def _round_entry(
    round_no: int,
    decision: ReviewDecision,
    verdict: dict[str, Any] | None,
    checks: list[dict[str, Any]],
    checks_ok: bool,
) -> dict[str, Any]:
    """一轮评估的记录：结论、问题与处理结果（过程报告与面板“评估记录”共用）。"""
    outcome = {"pass": "passed", "record": "recorded"}.get(decision.action, "pending")
    if decision.action == "rework" and not settings.workflow_rework_confirm:
        outcome = "rework"
    issues = [
        {
            "severity": i.get("severity"),
            "file": i.get("file"),
            "line": i.get("line"),
            "problem": str(i.get("problem") or "")[:300],
        }
        for i in (verdict or {}).get("issues", [])
    ][:12]
    return {
        "round": round_no,
        "action": decision.action,
        "reason": decision.reason,
        "summary": str((verdict or {}).get("summary") or "")[:400],
        "issues": issues,
        "checks_ok": checks_ok and all(bool(c.get("ok")) for c in checks),
        "outcome": outcome,
        "at": store.now_iso(),
    }


def _merge_allowed(gate: dict[str, Any]) -> bool:
    """L3 合并步骤只处理同文件真冲突：要求冲突策略为 queue 且允许自动合并，否则直接问用户。"""
    return (
        gate.get("kind") == "conflict"
        and settings.workflow_conflict_policy == "queue"
        and settings.workflow_auto_merge
    )


def _merge_task(paths: list[str], gate: dict[str, Any]) -> str:
    """合并步骤的任务说明：并入冲突（文件含冲突标记）或同文件三版内容（基线 / 当前 / 待写入）。"""
    names = "、".join(paths)
    if gate.get("integration"):
        return (
            f"把子工作流的改动并入主工作区时，以下文件出现了 git 冲突：{names}。"
            "文件中冲突标记（<<<<<<< / ======= / >>>>>>>）之间是两侧各自的内容。"
            "请逐个解决：保留双方各自的意图，删除全部冲突标记，用 fs_write 写入解决后的完整内容"
            "（只能写这些文件）。最终结论中简要说明解决了哪些冲突。"
        )
    path = paths[0] if paths else ""
    return (
        f"两个步骤同时修改了『{path}』，自动合并没有成功。请把两侧的改动合并为一版，"
        "保留双方各自的意图，然后用 fs_write 写入这个文件（只能写它）。"
        "最终结论中简要说明合并了哪些改动。\n\n"
        f"【基线（修改前读取到的版本）】\n{gate.get('base') or ''}\n\n"
        f"【当前磁盘版本（其它步骤已写入）】\n{gate.get('current') or ''}\n\n"
        f"【本次待写入版本（本步骤想写入的内容）】\n{gate.get('pending') or ''}"
    )


def _gate_options(gate: dict[str, Any]) -> list[str]:
    """冲突类闸门的决定选项：越界改动只能纳入范围或中止；写入冲突可保留、再试或中止。"""
    if gate.get("kind") == "scope_violation":
        return ["include", "abort"]
    return ["approve", "rework", "abort"]


def _find_flow(snap: dict[str, Any], flow_key: str) -> dict[str, Any] | None:
    for flow in snap["flows"]:
        if flow["run"]["package_key"] == flow_key:
            return flow
    return None


def _find_node(flow: dict[str, Any], node_key: str) -> dict[str, Any] | None:
    for node in flow["nodes"]:
        if node["key"] == node_key:
            return node
    return None


def _flow_label(status: str) -> str:
    return {
        "running": "开始运行",
        "waiting_human": "等待你的决定",
        "failed": "失败",
        "succeeded": "已完成",
        "paused": "已暂停",
        "cancelled": "已取消",
    }.get(status, status)
