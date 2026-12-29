"""工作流的节点验收、评审、返工与失败处理。"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

from app.core.config import settings
from app.orchestration.workflow import report, store
from app.orchestration.workflow.executor import NodeRequest, NodeResult
from app.orchestration.workflow.graph import DEFAULT_MAX_REWORK
from app.orchestration.workflow.runtime_common import (
    REPAIR_HINT,
    _gate_notice,
    _round_entry,
)
from app.orchestration.workflow.verdict import (
    ReviewDecision,
    decide_review,
    issues_as_feedback,
    parse_verdict,
    rereview_note,
    validate_verdict,
)


class OutcomeHandlers:
    async def _on_done(self, node_id: int, request: NodeRequest, result: NodeResult) -> None:
        meta = self._meta[node_id]
        if request.kind == "review":
            await self._handle_review(node_id, result)
            return
        output = dict(result.output or {"text": result.text})  # plan-156-620：产出原样落库，不截断
        if request.kind == "execute":
            # 返工记录（plan-workflow-collab）：每轮要处理什么、整改说明是什么，随过程报告交给主代理
            ctx = await store.load_node_context(node_id)
            previous = list(((ctx or {}).get("node", {}).get("output") or {}).get("reworks") or [])
            if request.rework_source == "review" and request.feedback:
                previous.append(
                    {
                        "round": len(previous) + 1,
                        "feedback": request.feedback[:800],
                        "summary": str(output.get("summary") or output.get("text") or "")[:800],
                    }
                )
            if previous:
                output["reworks"] = previous[-6:]
        await store.update_node(
            node_id,
            status="done",
            finished_at=store.now_iso(),
            error_json=None,
            output_json=output,
        )
        await self._emit_node(node_id, status="done")
        await self._log(meta["program"], f"节点『{meta['flow_key']}/{meta['key']}』已完成")
        if request.kind == "merge":
            summary = str((result.output or {}).get("summary") or result.text or "")[:80]
            await self._resolve_awaiting(
                meta["program"], meta["flow_run"], meta["key"], ok=True, detail=summary
            )

    async def _handle_review(self, node_id: int, result: NodeResult) -> None:
        ctx = await store.load_node_context(node_id)
        if ctx is None:
            return
        node = ctx["node"]
        program_id = ctx["program_id"]
        verdict = validate_verdict(result.output) if result.output else None
        if verdict is None:
            verdict = parse_verdict(result.text)
        if verdict is None and node_id not in self._repaired:
            self._repaired.add(node_id)
            await store.update_node(
                node_id,
                status="pending",
                pending_json={"mode": "repair", "feedback": REPAIR_HINT},
                reason="评估输出不合规，追问一次格式修复",
            )
            await self._emit_node(node_id, status="pending")
            await self._log(program_id, f"评估输出不合规，已追问一次格式修复：{node['key']}")
            return
        self._repaired.discard(node_id)  # 每一轮评估都可以追问一次格式修复
        origin = f"工作流评估『{ctx['flow_key']}/{node['key']}』"
        checks = [
            await self._run_command(
                cmd, ctx["workspace"], session_id=ctx.get("session_id"), origin=origin
            )
            for cmd in node["commands"]
        ]
        checks_passed = all(bool(c.get("ok")) for c in checks)
        # 检查结果始终记录；关闭“必须通过检查”后，检查失败不再阻止判定为通过
        checks_ok = checks_passed or not settings.workflow_require_checks
        max_rework = node["max_rework"] if node["max_rework"] is not None else DEFAULT_MAX_REWORK
        decision = decide_review(
            verdict,
            checks_passed=checks_ok,
            rework_round=node["rework_round"],
            max_rework=max_rework,
        )
        if not node.get("rework_to") and decision.action != "pass":
            # 没有返工目标的评估（如集成验收、汇总）无事可返：结论记入汇报，
            # 由主代理与用户决定是否整改
            # （plan-workflow-collab：不再卡在“采纳 / 中止”的闸门上）
            base = decision.reason.split("；返工次数已用尽")[0]
            decision = ReviewDecision("record", f"{base}，已记入汇报")
        output = dict(result.output or {"text": result.text})  # plan-156-620：产出原样落库，不截断
        rounds = list(((node.get("output") or {}).get("rounds")) or [])
        rounds.append(_round_entry(len(rounds) + 1, decision, verdict, checks, checks_ok))
        output["rounds"] = rounds[-8:]
        await store.update_node(
            node_id, verdict_json=verdict, checks_json=checks, output_json=output
        )
        flow_node = f"{ctx['flow_key']}/{node['key']}"
        if decision.action == "pass":
            await store.update_node(
                node_id, status="done", finished_at=store.now_iso(), reason=None
            )
            await self._emit_node(node_id, status="done", verdict="pass")
            await self._log(program_id, f"评估通过：{flow_node}")
        elif decision.action == "record":
            await store.update_node(
                node_id, status="done", finished_at=store.now_iso(), reason=decision.reason
            )
            await self._emit_node(node_id, status="done", verdict="record")
            await self._log(program_id, f"评估完成，遗留问题已记入汇报：{flow_node}", level="warn")
        elif decision.action == "rework" and not settings.workflow_rework_confirm:
            await self._schedule_rework(
                ctx, node, verdict, reason=decision.reason, extra="", checks=checks
            )
        elif decision.action == "rework":
            await self._open_review_gate(
                ctx, node, verdict, f"评估发现需要修改的问题：{decision.reason}", stage="confirm"
            )
        else:
            stage = "escalate" if verdict and verdict.get("decision") == "escalate" else "exhausted"
            await self._open_review_gate(ctx, node, verdict, decision.reason, stage=stage)

    async def _open_review_gate(
        self,
        ctx: dict[str, Any],
        node: dict[str, Any],
        verdict: dict[str, Any] | None,
        reason: str,
        *,
        stage: str = "confirm",
    ) -> None:
        """评估结论待确认：节点等待决定，结论交给主代理核实并向用户汇报（plan-workflow-collab）。

        stage：confirm 返工前确认；exhausted 返工次数已用尽；escalate 评估者请求人工决定。
        闸门只提供实际可用的选项（有返工目标才有“返工”）。
        """
        program_id = ctx["program_id"]
        options = ["approve", "abort"]
        if node.get("rework_to"):
            options.insert(1, "rework")
        before = await store.load_program(program_id)
        await store.update_node(
            node["id"],
            status="waiting_human",
            finished_at=None,
            reason=reason,
            conflict_json={"kind": "review", "stage": stage, "message": reason},
            pending_json=None,
        )
        await self._emit_node(node["id"], status="waiting_human")
        await self._emit(
            program_id,
            "workflow.gate.opened",
            node["key"],
            {
                "flow_key": ctx["flow_key"],
                "reason": reason,
                "options": options,
                "issues": (verdict or {}).get("issues", []),
            },
        )
        await self._log(
            program_id,
            f"等待确认：{ctx['flow_key']}/{node['key']}（{reason}）",
            level="warn",
        )
        # 程序已在等待确认（另一处闸门）时不会再有状态转换，这里单独把本步骤交给主代理
        if before is not None and before["run"]["status"] == "waiting_human":
            await self._notify_program(
                program_id, lambda snap, _nid=node["id"]: _gate_notice(snap, _nid)
            )

    async def _schedule_rework(
        self,
        ctx: dict[str, Any],
        review: dict[str, Any],
        verdict: dict[str, Any] | None,
        *,
        reason: str,
        extra: str,
        checks: list[dict[str, Any]] | None = None,
    ) -> None:
        """把评估问题交回实现节点（同一子代理线程续做）；评估节点记一轮返工，
        待实现完成后在同一个评估子代理中复审（plan-workflow-collab：同一把尺子，避免标准漂移）。"""
        target_key = review.get("rework_to")
        target = await store.find_node(ctx["flow_run_id"], target_key) if target_key else None
        if target is None:
            await self._open_review_gate(
                ctx,
                review,
                verdict,
                "评估要求返工，但没有可返工的实现步骤，需要你决定",
                stage="escalate",
            )
            return
        feedback = issues_as_feedback(verdict)
        failed_checks = [c for c in (checks or review.get("checks") or []) if not c.get("ok")]
        if failed_checks:
            feedback += "\n未通过的检查：\n" + "\n".join(
                f"- {c.get('cmd') or c.get('command')}：{str(c.get('output') or '')[-400:]}"
                for c in failed_checks[:3]
            )
        if extra:
            feedback = f"{feedback}\n{report.USER_NOTE_MARK}{extra}"
        round_no = (review["rework_round"] or 0) + 1
        await store.update_node(
            target["id"],
            status="pending",
            reason=None,
            pending_json={"mode": "rework", "feedback": feedback, "source": "review"},
        )
        await store.update_node(
            review["id"],
            status="pending",
            rework_round=round_no,
            reason=f"等待『{target_key}』返工完成后复审",
            conflict_json=None,
            pending_json={
                "mode": "rework",
                "feedback": rereview_note(verdict, round_no=round_no, extra=extra),
            },
        )
        await store.bump_rework_total(ctx["program_id"])
        await self._emit_node(target["id"], status="pending")
        await self._emit_node(review["id"], status="pending")
        await self._log(
            ctx["program_id"],
            f"{reason}：第 {round_no} 轮返工，已交回『{target_key}』",
            level="warn",
        )

    async def _on_transient(self, node_id: int, request: NodeRequest, result: NodeResult) -> None:
        meta = self._meta[node_id]
        plan = list(self._retry_plan())
        count = self._retries.get(node_id, 0)
        if not result.retry_handled and count < len(plan):
            delay = float(plan[count])
            self._retries[node_id] = count + 1
            next_at = (datetime.now(timezone.utc) + timedelta(seconds=delay)).isoformat()
            await store.update_node(
                node_id,
                status="recovering",
                next_retry_at=next_at,
                reason=f"网络重试 {count + 1}/{len(plan)}",
                error_json={"message": result.error, "transient": True},
                pending_json={"mode": "checkpoint", "feedback": ""},
            )
            self._timers[node_id] = asyncio.create_task(self._retry_later(node_id, delay))
            await self._emit_node(node_id, status="recovering", next_retry_at=next_at)
            await self._log(
                meta["program"],
                f"网络中断，节点『{meta['key']}』第 {count + 1}/{len(plan)} 次重试",
                level="warn",
            )
            return
        await store.update_node(
            node_id,
            status="interrupted",
            finished_at=store.now_iso(),
            error_json={"message": result.error, "transient": True},
            pending_json={"mode": "checkpoint", "feedback": ""},
        )
        await self._pause_program(
            meta["program"], "network", f"网络中断，已保留进度（节点『{meta['key']}』）"
        )

    async def _retry_later(self, node_id: int, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
            await store.update_node(node_id, status="pending", next_retry_at=None)
        except asyncio.CancelledError:
            return
        finally:
            self._timers.pop(node_id, None)

    async def _on_failed(self, node_id: int, request: NodeRequest, result: NodeResult) -> None:
        meta = self._meta[node_id]
        if request.kind == "integrate":
            await self._gate_integration(node_id, meta, result.error[:300] or "并入主工作区失败")
            return
        if request.kind == "merge":
            await self._fail_merge(node_id, meta, result.error[:300] or "合并步骤失败")
            return
        await store.update_node(
            node_id,
            status="failed",
            finished_at=store.now_iso(),
            reason=result.error[:300],
            error_json={"message": result.error[:300]},
            # 检查节点失败时保留逐条命令结果（哪条未通过 / 未执行及原因），面板据此展示
            **({"output_json": result.output} if result.output else {}),
        )
        await self._emit_node(node_id, status="failed")
        await self._log(
            meta["program"],
            f"节点『{meta['flow_key']}/{meta['key']}』失败：{result.error[:120]}",
            level="error",
        )
