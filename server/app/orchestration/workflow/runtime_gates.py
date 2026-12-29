"""工作流的人工决定、集成与检查动作。"""

from __future__ import annotations

import os
from typing import Any

from app.orchestration.workflow import conflict_events, isolation, store
from app.orchestration.workflow.conflicts import LeaseOwner
from app.orchestration.workflow.executor import NodeRequest, NodeResult
from app.orchestration.workflow.graph import DEFAULT_MAX_REWORK
from app.orchestration.workflow.runtime_common import _find_flow, _find_node


class GateDecisions:
    async def decide_gate(
        self, program_id: int, flow_key: str, node_key: str, decision: str, feedback: str = ""
    ) -> None:
        """人工闸门决定：approve 采纳当前结果；rework 再返工一轮；abort 中止该子工作流。"""
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        flow = _find_flow(snap, flow_key)
        node = _find_node(flow, node_key) if flow else None
        if flow is None or node is None:
            raise ValueError("节点不存在")
        if node["status"] != "waiting_human":
            raise ValueError("该节点不在等待决定状态")
        if (node.get("conflict") or {}).get("kind") == "gate":
            await self._decide_gate_question(program_id, node, decision)
            return
        if (node.get("conflict") or {}).get("kind") == "review":
            await self._decide_review_gate(program_id, flow, node, decision, feedback)
        elif (node.get("conflict") or {}).get("kind") == "integration":
            await self._decide_integration(program_id, flow_key, node_key, node, decision, flow)
        elif (node.get("conflict") or {}).get("kind") == "scope_violation":
            await self._decide_scope_violation(
                program_id, flow_key, node_key, node, decision, feedback
            )
        elif decision == "rework" and node.get("conflict"):
            # 冲突闸门的“再试一次”：同一节点基于最新内容重做，用户说明作为反馈交给模型
            await store.update_node(
                node["id"],
                status="pending",
                finished_at=None,
                reason=None,
                conflict_json=None,
                pending_json={
                    "mode": "rework",
                    "feedback": (
                        f"写入冲突已由用户处理，请基于最新文件内容重做修改。{feedback}".strip()
                    ),
                },
            )
            await self._emit_node(node["id"], status="pending")
            await self._log(program_id, f"冲突闸门：再试一次 {flow_key}/{node_key}")
        elif decision == "approve":
            await store.update_node(
                node["id"],
                status="done",
                finished_at=store.now_iso(),
                reason=None,
                conflict_json=None,
            )
            await self._emit_node(node["id"], status="done", decision="approve")
            await self._log(program_id, f"已采纳当前结果：{flow_key}/{node_key}（风险已记录）")
        elif decision == "rework":
            if not node.get("rework_to"):
                raise ValueError("该评估没有可返工的实现步骤，请选择采纳或中止")
            max_rework = (
                node["max_rework"] if node["max_rework"] is not None else DEFAULT_MAX_REWORK
            ) + 1
            await store.update_node(node["id"], max_rework=max_rework)
            ctx = await store.load_node_context(node["id"])
            if ctx is None:
                raise ValueError("节点上下文缺失")
            await self._schedule_rework(
                ctx, node, node.get("verdict"), reason="用户要求再返工一轮", extra=feedback
            )
        elif decision == "abort":
            await self._cancel_flow(program_id, flow)
        else:
            raise ValueError(f"未知的闸门决定：{decision}")
        if (node.get("conflict") or {}).get("kind") in ("conflict", "integration"):
            await conflict_events.emit(
                program_id,
                conflict_events.RESOLVED,
                node_key,
                {"level": "L4", "decision": decision},
                broadcast=self._broadcast,
            )
        await self._recalc(program_id)
        self._wake_tick()

    async def _integrate(self, request: NodeRequest) -> NodeResult:
        """并入主工作区（独立工作树子工作流的最后一步，确定性执行，不调用模型）。

        冲突以 conflicts 交给合并步骤解决（冲突留在工作树中）；其它失败以 error 交给用户决定。
        """
        snap = await store.load_program(request.run_id)
        main = str(((snap or {}).get("run") or {}).get("workspace") or "")
        if not main or not request.workspace:
            return NodeResult(status="failed", error="缺少主工作区或子工作流的工作区")
        if request.workspace == main:
            # 子工作流并未使用独立工作树（共享执行）：没有需要并入的改动
            return NodeResult(
                status="done", output={"integrated": False, "summary": "共享工作区，无需并入"}
            )
        branch = isolation.branch_name(request.run_id, request.flow_key)
        outcome = await isolation.integrate(
            main,
            request.workspace,
            branch=branch,
            message=f"工作流：{request.goal[:40] or request.flow_key}（{request.flow_key}）",
        )
        if outcome.status == "conflict":
            return NodeResult(
                status="done",
                output={"conflicts": list(outcome.files), "summary": "并入主工作区时有冲突"},
            )
        if outcome.status == "merged":
            await isolation.remove(
                main, worktree=request.workspace, branch=branch, keep_branch=False
            )
            return NodeResult(
                status="done",
                output={
                    "integrated": True,
                    "summary": outcome.message or f"已并入主工作区（{branch}）",
                },
            )
        return NodeResult(status="failed", error=outcome.message or "并入主工作区失败")

    async def _execute_node(self, request: NodeRequest) -> NodeResult:
        """执行节点。独立工作树子工作流的节点开始前，先把主工作区的新改动同步进工作树（§5A）：
        同步不了（与子工作流已有的修改重叠）时节点失败并说明原因，用户处理后重试该节点。"""
        snap = await store.load_program(request.run_id)
        main = str(((snap or {}).get("run") or {}).get("workspace") or "")
        # 合并步骤处理的是并入时的 git 合并冲突（主分支已在工作树的合并里），不能再做差异式的同步
        if main and request.workspace and request.workspace != main and request.kind != "merge":
            synced = await isolation.sync_main_changes(
                main,
                request.workspace,
                branch=isolation.branch_name(request.run_id, request.flow_key),
            )
            if synced.status == "blocked":
                return NodeResult(status="failed", error=synced.message or "同步主工作区的改动失败")
            if synced.files:
                await self._log(
                    request.run_id,
                    "已把主工作区的新改动同步进子工作流：" + "、".join(synced.files[:5]),
                )
        if request.kind == "check":
            return await self._run_check_node(request)
        if request.kind == "gate":
            # 闸门不调用模型：结算时转为“等待你的决定”
            return NodeResult(status="gate", error=request.question or "需要你确认是否继续")
        return await self._executor.run(request)

    async def _run_command(
        self, command: str, cwd: str, *, session_id: int | None, origin: str
    ) -> dict[str, Any]:
        """运行一条检查命令：先过权限门控（plan-20261014-fix4：跟随会话权限模式），再执行。

        门控不放行时不执行，结果带 blocked 与原因，与命令失败区分开。
        """
        gate = await self._command_gate(
            command, session_id=session_id, workspace=cwd, origin=origin
        )
        if not gate.allowed:
            return {
                "cmd": command,
                "ok": False,
                "exit_code": None,
                "blocked": True,
                "output": gate.reason,
            }
        return await self._command_runner(command, cwd)

    async def _run_check_node(self, request: NodeRequest) -> NodeResult:
        """检查节点（设计 §4.5）：不调用模型，按顺序运行命令；全部通过则完成，否则失败。"""
        results: list[dict[str, Any]] = []
        origin = f"工作流步骤『{request.flow_key}/{request.node_key}』"
        for command in request.commands:
            outcome = await self._run_command(
                command, request.workspace, session_id=request.session_id, origin=origin
            )
            results.append(
                {
                    "command": command,
                    "ok": bool(outcome.get("ok")),
                    "output": str(outcome.get("output") or "")[-600:],
                    **({"blocked": True} if outcome.get("blocked") else {}),
                }
            )
            if not outcome.get("ok"):
                break
        failed = [item for item in results if not item["ok"]]
        if failed:
            first = failed[0]
            error = (
                f"检查未执行：{first['command']}（{first['output']}）"
                if first.get("blocked")
                else f"检查未通过：{first['command']}"
            )
            return NodeResult(status="failed", error=error, output={"checks": results})
        return NodeResult(
            status="done",
            text=f"检查通过：{len(results)} 条命令",
            output={"checks": results},
        )

    async def _gate_question(self, node_id: int, meta: dict[str, Any], question: str) -> None:
        """闸门节点（设计 §4.5）：等待你的决定，继续或中止。"""
        payload = {"kind": "gate", "message": question}
        await store.update_node(
            node_id,
            status="waiting_human",
            finished_at=None,
            reason=question,
            conflict_json=payload,
            pending_json=None,
        )
        await self._emit_node(node_id, status="waiting_human")
        await self._emit(
            meta["program"],
            "workflow.gate.opened",
            meta["key"],
            {
                "flow_key": meta["flow_key"],
                "node_id": node_id,
                "reason": question,
                "options": ["approve", "abort"],
            },
        )
        await self._log(
            meta["program"],
            f"需要你的决定：{meta['flow_key']}/{meta['key']}（{question}）",
            level="warn",
        )

    async def _gate_integration(
        self, node_id: int, meta: dict[str, Any], reason: str, *, files: Any = ()
    ) -> None:
        """并入主工作区需要用户决定：再试一次（例如先处理了主工作区的本地改动）或中止该子工作流。"""
        payload = {"kind": "integration", "message": reason, "files": [str(f) for f in files]}
        await store.update_node(
            node_id,
            status="waiting_human",
            finished_at=None,
            reason=reason,
            conflict_json=payload,
            pending_json=None,
        )
        await self._emit_node(node_id, status="waiting_human")
        await self._emit(
            meta["program"],
            "workflow.gate.opened",
            meta["key"],
            {
                "flow_key": meta["flow_key"],
                "reason": reason,
                "options": ["rework", "abort"],
                "issues": [],
                "conflict": True,
            },
        )
        await self._log(
            meta["program"],
            f"并入主工作区需要你的决定：{meta['flow_key']}（{reason}）",
            level="warn",
        )
        await conflict_events.emit(
            meta["program"],
            conflict_events.DETECTED,
            meta["key"],
            {"level": "L4", "paths": [str(f) for f in files], "reason": reason},
            broadcast=self._broadcast,
        )

    async def _decide_gate_question(
        self, program_id: int, node: dict[str, Any], decision: str
    ) -> None:
        """闸门（设计 §4.5）：继续则步骤完成，后续步骤可以开始；中止则步骤失败、子工作流停止。"""
        if decision not in ("approve", "abort"):
            raise ValueError("这一步只能选择继续或中止")
        if decision == "approve":
            await store.update_node(
                node["id"],
                status="done",
                finished_at=store.now_iso(),
                reason=None,
                conflict_json=None,
                output_json={"decision": "approve"},
            )
            await self._log(program_id, f"闸门『{node['key']}』已确认继续")
        else:
            await store.update_node(
                node["id"],
                status="failed",
                finished_at=store.now_iso(),
                reason="你中止了这一步",
                conflict_json=None,
                error_json={"message": "用户中止"},
            )
            await self._log(program_id, f"闸门『{node['key']}』已中止", level="warn")
        await self._emit_run(program_id)
        await self._recalc(program_id)
        self._wake_tick()

    async def _decide_review_gate(
        self,
        program_id: int,
        flow: dict[str, Any],
        node: dict[str, Any],
        decision: str,
        feedback: str,
    ) -> None:
        """评估待确认（plan-workflow-collab）：用户（或主代理转达用户的决定）确认后才返工。

        approve 采纳当前结果（问题记入汇报）；rework 带着评估问题与用户补充返工；
        abort 中止子工作流。
        """
        gate = node.get("conflict") or {}
        note = feedback.strip()
        if decision == "approve":
            await self._set_round_outcome(node["id"], "accepted", note)
            await store.update_node(
                node["id"],
                status="done",
                finished_at=store.now_iso(),
                reason=None,
                conflict_json=None,
            )
            await self._emit_node(node["id"], status="done", decision="approve")
            await self._log(
                program_id, f"已采纳当前结果：{flow['run']['package_key']}/{node['key']}"
            )
        elif decision == "rework":
            if not node.get("rework_to"):
                raise ValueError("这一步没有可返工的实现步骤，请选择采纳或中止")
            if gate.get("stage") in ("exhausted", "escalate"):
                # 返工次数已用尽（或评估者请求人工决定）时由用户追加一轮
                current = (
                    node["max_rework"] if node["max_rework"] is not None else DEFAULT_MAX_REWORK
                )
                await store.update_node(
                    node["id"], max_rework=max(current, int(node["rework_round"] or 0)) + 1
                )
            await self._set_round_outcome(node["id"], "rework", note)
            ctx = await store.load_node_context(node["id"])
            if ctx is None:
                raise ValueError("节点上下文缺失")
            await self._schedule_rework(
                ctx, ctx["node"], node.get("verdict"), reason="已确认返工", extra=note
            )
        elif decision == "abort":
            await self._set_round_outcome(node["id"], "aborted", note)
            await self._cancel_flow(program_id, flow)
        else:
            raise ValueError("评估结论只能选择采纳、返工或中止")

    async def _set_round_outcome(self, node_id: int, outcome: str, note: str = "") -> None:
        """记下最近一轮评估的处理结果（过程报告据此说明“返工 / 采纳 / 中止”及用户说明）。"""
        ctx = await store.load_node_context(node_id)
        if ctx is None:
            return
        output = dict(ctx["node"].get("output") or {})
        rounds = [dict(r) for r in output.get("rounds") or []]
        if rounds:
            rounds[-1]["outcome"] = outcome
            if note:
                rounds[-1]["user_note"] = note[:600]
        output["rounds"] = rounds
        if note:
            output["user_note"] = note[:600]
        await store.update_node(node_id, output_json=output)

    async def _decide_integration(
        self,
        program_id: int,
        flow_key: str,
        node_key: str,
        node: dict[str, Any],
        decision: str,
        flow: dict[str, Any],
    ) -> None:
        if decision == "rework":
            await store.update_node(
                node["id"],
                status="pending",
                finished_at=None,
                reason=None,
                conflict_json=None,
                pending_json={"mode": "rework", "feedback": "用户要求再次并入主工作区"},
            )
            await self._emit_node(node["id"], status="pending")
            await self._log(program_id, f"再次并入主工作区：{flow_key}")
        elif decision == "abort":
            await self._cancel_flow(program_id, flow)
        else:
            raise ValueError("并入主工作区的决定只能是再试一次或中止")

    async def _local_changes_before_worktrees(self, snap: dict[str, Any]) -> list[str]:
        """还需要新建工作树时，主工作区未提交的改动（已有工作树的运行不再提示）。"""
        main = str(snap["run"].get("workspace") or "")
        needs = any(
            flow["run"].get("isolation") == "worktree"
            and not (flow["run"].get("workspace") and os.path.isdir(str(flow["run"]["workspace"])))
            for flow in snap["flows"]
        )
        if not needs or not main:
            return []
        return await isolation.local_changes(main)

    async def _mark_flow_shared(
        self, program_id: int, flow: dict[str, Any], reason: str, *, level: str = "info"
    ) -> None:
        """子工作流改为共享工作区执行：改动直接落在主工作区，并入步骤不再需要。"""
        run = flow["run"]
        if run.get("isolation") != "worktree":
            return
        await store.update_run(run["id"], isolation="shared", workspace="")
        for node in flow["nodes"]:
            if node["kind"] == "integrate" and node["status"] == "pending":
                await store.update_node(
                    node["id"], status="skipped", reason="共享工作区执行，无需并入"
                )
        await self._log(
            program_id,
            f"子工作流『{run.get('package_key')}』改为共享工作区执行（{reason}）",
            level=level,
        )

    async def _ensure_worktrees(self, program_id: int, snap: dict[str, Any]) -> None:
        """独立工作树子工作流：开始 / 续跑前确保工作树存在。

        不是可用的 git 仓库时改为共享工作区执行。
        """
        main = str(snap["run"].get("workspace") or "")
        for flow in snap["flows"]:
            run = flow["run"]
            if run.get("isolation") != "worktree":
                continue
            ws = str(run.get("workspace") or "")
            if ws and ws != main and os.path.isdir(ws):
                continue  # 已准备好的独立工作树（进程重启后复用）
            try:
                wt = await isolation.prepare(
                    main, run_id=program_id, flow_key=str(run.get("package_key") or "")
                )
            except isolation.WorktreeUnavailable as exc:
                await self._mark_flow_shared(program_id, flow, exc.reason, level="warn")
                continue
            await store.update_run(run["id"], workspace=wt.path)
            origin = "以主工作区当前的未提交改动为起点" if wt.baseline else "基于最近一次提交"
            flow_name = run.get("package_key")
            await self._log(
                program_id,
                f"子工作流『{flow_name}』在独立工作树中执行（分支 {wt.branch}，{origin}）",
            )

    async def _decide_scope_violation(
        self,
        program_id: int,
        flow_key: str,
        node_key: str,
        node: dict[str, Any],
        decision: str,
        feedback: str,
    ) -> None:
        """越界改动的闸门：include 把文件纳入本步骤范围（并加写入租约）后让节点核对并继续。

        abort 中止子工作流。
        """
        gate = node.get("conflict") or {}
        if decision == "include":
            paths = [p for p in gate.get("paths") or [] if isinstance(p, str) and p]
            ctx = await store.load_node_context(node["id"])
            if not paths or ctx is None:
                raise ValueError("没有可纳入范围的文件")
            owner = LeaseOwner(
                run_id=int(ctx["flow_run_id"]),
                node_key=node_key,
                session_id=int(ctx["session_id"]),
            )
            granted, holders = self._leases.acquire(ctx["workspace"], owner, tuple(paths))
            if not granted:
                holder = holders[0].holder.node_key if holders else "其它步骤"
                raise ValueError(f"这些文件正被『{holder}』占用，请稍后再决定")
            await store.add_node_scope(node["id"], paths)
            note = (
                f"以下文件已被你的命令修改，现已纳入本步骤写入范围：{'、'.join(paths)}。"
                "请核对这些改动是否符合任务要求，必要时修正后再继续。"
            )
            await store.update_node(
                node["id"],
                status="pending",
                finished_at=None,
                reason=None,
                conflict_json=None,
                pending_json={"mode": "rework", "feedback": f"{note}{feedback}".strip()},
            )
            await self._emit_node(node["id"], status="pending")
            await self._log(program_id, f"越界改动已纳入范围：{flow_key}/{node_key}")
        elif decision == "abort":
            flow = _find_flow(await store.load_program(program_id) or {}, flow_key)
            if flow is None:
                raise ValueError("子工作流不存在")
            await self._cancel_flow(program_id, flow)
        else:
            raise ValueError("越界改动只能选择纳入范围或中止")
