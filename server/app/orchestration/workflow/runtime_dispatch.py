"""工作流的槽位调度、任务派发与合并处理。"""

from __future__ import annotations

import asyncio
from typing import Any

from app.orchestration.workflow import conflict_events, store
from app.orchestration.workflow.conflicts import LeaseOwner
from app.orchestration.workflow.executor import NodeRequest, NodeResult
from app.orchestration.workflow.guard import forget_agent, pop_gate
from app.orchestration.workflow.runtime_common import (
    _POOL_REASON_TEXT,
    _QUEUED_TEXT,
    MAX_MERGE_STEPS,
    _budget_notice,
    _budget_reason,
    _gate_options,
    _merge_allowed,
    _merge_task,
    _token_budget_exhausted,
    logger,
)
from app.orchestration.workflow.scheduler import REASON_GRANTED, Slot
from app.orchestration.workflow.state import NodeView, ready_node_keys


class DispatchEngine:
    async def tick(self) -> None:
        """一次调度：为运行中（含等待决定但其它子工作流仍在跑）的程序挑选可启动节点并启动。"""
        for program_id in await store.running_program_ids():
            snap = await store.load_program(program_id)
            if snap is None:
                continue
            if _token_budget_exhausted(snap):
                # 预算用完：不再启动新节点；在途节点结束后整体暂停，已花费的 token 不被浪费
                if not self._in_flight(program_id):
                    await self._pause_program(program_id, "budget", _budget_reason(snap))
                    await self._notify_program(program_id, _budget_notice)
                continue
            flow_status = {f["run"]["package_key"]: f["run"]["status"] for f in snap["flows"]}
            for flow in snap["flows"]:
                run = flow["run"]
                if run["status"] not in ("running", "waiting_human"):
                    continue
                flow_ready = all(flow_status.get(dep) == "succeeded" for dep in run["depends_on"])
                views = [NodeView(n["key"], n["status"], tuple(n["inputs"])) for n in flow["nodes"]]
                by_key = {n["key"]: n for n in flow["nodes"]}
                for key in ready_node_keys(views, flow_ready=flow_ready):
                    await self._enqueue(snap["run"], run, by_key[key])
        team_loading = None

        async def load_batch_team():
            nonlocal team_loading
            if team_loading is None:
                from app.orchestration.agent_team import load_team
                from app.persistence.database import async_session_factory

                async def read():
                    async with async_session_factory() as db:
                        return await load_team(db, "workflow", all_models=True)

                team_loading = asyncio.create_task(read())
            return await asyncio.shield(team_loading)

        for slot in self._pool.pop_admissible(accept=self._accept):
            await self._start(int(slot.node_id), load_team=load_batch_team)
        await self._refresh_reasons()

    async def run_until_idle(self, timeout: float = 60.0) -> None:
        """驱动直到没有在跑的节点与待触发的重试（测试与后台循环共用）。"""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            started_before = self._started
            await self.tick()
            waiting = [t for t in (*self._tasks.values(), *self._timers.values()) if not t.done()]
            if waiting:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise TimeoutError("工作流运行超时")
                await asyncio.wait(waiting, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
                continue
            # 本轮虽已无在跑任务，但若刚启动过节点（可能已在 tick 内完成），仍需再调度一轮
            if self._started != started_before:
                continue
            return

    # ── 调度与准入 ───────────────────────────────────────

    def _wake_tick(self) -> None:
        """后台循环模式下唤醒调度；测试模式由 run_until_idle 驱动，此处无副作用。"""

    async def _enqueue(
        self, program: dict[str, Any], flow: dict[str, Any], node: dict[str, Any]
    ) -> None:
        node_id = node["id"]
        self._meta[node_id] = {
            "program": program["id"],
            "session": program["session_id"],
            "flow_run": flow["id"],
            "flow_key": flow["package_key"] or "",
            "key": node["key"],
            "kind": node["kind"],
            "scope": tuple(node["write_scope"]),
            "workspace": flow.get("workspace") or program["workspace"],
        }
        self._pool.enqueue(
            Slot(
                node_id=str(node_id),
                session_id=program["session_id"],
                flow_key=f"{program['id']}:{flow['package_key']}",
            )
        )
        await store.update_node(node_id, status="queued", reason=_QUEUED_TEXT)
        self._reason_cache[node_id] = _QUEUED_TEXT
        await self._emit_node(node_id, status="queued")

    def _accept(self, slot: Slot) -> bool:
        """写入范围准入：全部或无地申请租约；冲突则保持排队并记录阻塞者。"""
        node_id = int(slot.node_id)
        meta = self._meta.get(node_id)
        if meta is None:
            return False
        scope = meta["scope"]
        if not scope:
            return True
        owner = LeaseOwner(
            run_id=meta["flow_run"], node_key=meta["key"], session_id=meta["session"]
        )
        granted, conflicts = self._leases.acquire(meta["workspace"], owner, scope)
        if not granted:
            first = conflicts[0]
            self._lease_block[node_id] = (
                f"排队中：等『{first.holder.node_key}』改完 {first.requested} 再开始，"
                "避免同时改同一处"
            )
            return False
        self._lease_block.pop(node_id, None)
        self._owners[node_id] = owner
        return True

    async def _refresh_reasons(self) -> None:
        for node_id in list(self._meta):
            if node_id in self._tasks:
                continue
            pool_reason = self._pool.block_reason(str(node_id))
            if pool_reason is None:
                continue
            if pool_reason == REASON_GRANTED:
                text = self._lease_block.get(node_id, "排队中：等其它步骤改完相关文件再开始")
            else:
                text = _POOL_REASON_TEXT.get(pool_reason, _QUEUED_TEXT)
            if self._reason_cache.get(node_id) != text:
                self._reason_cache[node_id] = text
                await store.update_node(node_id, reason=text)

    async def _start(self, node_id: int, *, load_team=None) -> None:
        ctx = await store.load_node_context(node_id)
        if ctx is None:
            self._release(node_id)
            return
        self._started += 1
        node = ctx["node"]
        pending = node.get("pending") or {}
        mode = pending.get("mode", "fresh")
        attempt_no = node["attempt_no"] + 1
        attempt_id = await store.add_attempt(node_id, attempt_no, mode)
        await store.update_node(
            node_id,
            status="running",
            attempt_no=attempt_no,
            started_at=store.now_iso(),
            reason=None,
            pending_json=None,
        )
        self._reason_cache.pop(node_id, None)
        request = NodeRequest(
            run_id=ctx["program_id"],
            session_id=ctx["session_id"],
            flow_key=ctx["flow_key"],
            node_key=node["key"],
            node_id=node_id,
            attempt_id=attempt_id,
            attempt_no=attempt_no,
            kind=node["kind"],
            role=node["role"],
            task=node["task"],
            acceptance=tuple(node["acceptance"]),
            write_scope=tuple(node["write_scope"]),
            mode=mode,
            feedback=str(pending.get("feedback") or ""),
            upstream=ctx["upstream"],
            workspace=ctx["workspace"],
            goal=ctx["goal"],
            agent_id=node["agent_id"],
            turn_id=ctx["turn_id"],
            commands=tuple(node.get("commands") or ()),
            question=str(node.get("question") or ""),
            rework_source=str(pending.get("source") or ""),
            load_team=load_team,
            on_agent=lambda agent_id, _nid=node_id: self._bind_agent(_nid, agent_id),
        )
        self._tasks[node_id] = asyncio.create_task(self._run(node_id, request))
        await self._emit_node(node_id, status="running", attempt_no=attempt_no, mode=mode)

    async def _bind_agent(self, node_id: int, agent_id: int) -> None:
        """新建的节点子代理立即写回节点（plan-workflow-collab）：运行中点开节点就是当前子代理。"""
        await store.update_node(node_id, agent_id=agent_id)
        await self._emit_node(node_id, status="running", agent_id=agent_id)

    def _release(self, node_id: int) -> None:
        self._pool.release(str(node_id))
        owner = self._owners.pop(node_id, None)
        meta = self._meta.get(node_id)
        if owner is not None and meta is not None:
            self._leases.release(meta["workspace"], owner)

    # ── 节点执行与结算 ───────────────────────────────────

    async def _run(self, node_id: int, request: NodeRequest) -> None:
        try:
            try:
                if request.kind == "integrate":
                    result = await self._integrate(request)
                else:
                    result = await self._execute_node(request)
            except asyncio.CancelledError:
                result = NodeResult(status="interrupted", error="已暂停")
            except Exception as exc:  # 执行器内部异常按确定性失败处理，不让调度循环崩溃
                result = NodeResult(status="failed", error=f"{type(exc).__name__}: {exc}"[:300])
            try:
                await self._settle(node_id, request, result)
            except Exception:
                # 结算失败不能静默丢失：记录日志并把节点标为失败，避免永远停留在 running
                logger.exception("[workflow] 节点结算失败 node=%s", node_id)
                await store.update_node(
                    node_id,
                    status="failed",
                    finished_at=store.now_iso(),
                    error_json={"message": "节点结算失败，详见服务端日志"},
                )
        finally:
            # 结算（含落库与重算状态）完成后才移除句柄，驱动循环据此判断是否仍有在途工作
            self._tasks.pop(node_id, None)

    async def _settle(self, node_id: int, request: NodeRequest, result: NodeResult) -> None:
        meta = self._meta.get(node_id)
        attempt_status = {"done": "done", "interrupted": "interrupted", "gate": "done"}.get(
            result.status, "failed"
        )
        snap = await store.load_program(request.run_id)
        cancelled = snap is not None and snap["run"]["status"] == "cancelled"
        if cancelled:
            attempt_status = "cancelled"
        await store.finish_attempt(
            request.attempt_id,
            status=attempt_status,
            reason=result.error,
            tool_trace=result.tool_trace,
        )
        await store.add_tokens(request.run_id, node_id, int(result.tokens or 0))
        self._release(node_id)
        # 程序已取消：取消时节点已统一落定，在途结果只记录尝试，不再改写节点状态
        if meta is None or cancelled:
            return
        program_id = meta["program"]
        if result.agent_id is not None:
            await store.update_node(node_id, agent_id=result.agent_id)
        if result.status == "gate":
            await self._gate_question(node_id, meta, result.error)
            await self._recalc(program_id)
            return
        # 约束层判定需要用户决定（写入冲突多次未能合并）：节点转入冲突闸门，不按结果收尾
        gate = pop_gate(node_id)
        if gate is not None:
            if request.kind == "merge":
                # 合并步骤自身又遇到冲突：不再递归合并，把等待它的节点交回用户决定
                await self._fail_merge(node_id, meta, "合并时又遇到写入冲突，已转交你决定")
            elif _merge_allowed(gate) and await self._merge_budget_left(node_id):
                await self._start_merge(node_id, meta, gate)
            else:
                await self._gate_on_conflict(node_id, meta, gate)
            if result.agent_id is not None:
                forget_agent(result.agent_id)
            await self._recalc(program_id)
            return
        if request.kind == "integrate" and (result.output or {}).get("conflicts"):
            files = [str(f) for f in result.output["conflicts"]]
            gate = {
                "kind": "conflict",
                "integration": True,
                "paths": files,
                "path": files[0],
                "reason": f"并入主工作区时『{'、'.join(files[:3])}』有 git 冲突",
            }
            if _merge_allowed(gate) and await self._merge_budget_left(node_id):
                await self._start_merge(node_id, meta, gate)
            else:
                await self._gate_integration(node_id, meta, gate["reason"], files=files)
            await self._recalc(program_id)
            return
        if result.status in ("done", "failed") and result.agent_id is not None:
            forget_agent(result.agent_id)  # 节点进入终态：释放读账本与读集索引
        if result.status == "done":
            self._retries.pop(node_id, None)
            await self._on_done(node_id, request, result)
        elif result.status == "interrupted":
            await store.update_node(
                node_id,
                status="interrupted",
                finished_at=store.now_iso(),
                error_json={"message": result.error or "已中断"},
                pending_json={"mode": "checkpoint", "feedback": ""},
            )
            await self._emit_node(node_id, status="interrupted")
            # 执行器报告的中断（非本运行主动暂停造成）：整体暂停，保留进度等待用户“继续”
            snap = await store.load_program(program_id)
            if snap is not None and snap["run"]["status"] in ("running", "waiting_human"):
                kind = "network" if result.transient else "error"
                await self._pause_program(
                    program_id, kind, result.error or "节点已中断，进度已保留"
                )
        elif result.transient:
            await self._on_transient(node_id, request, result)
        else:
            await self._on_failed(node_id, request, result)
        await self._recalc(program_id)

    async def _merge_budget_left(self, node_id: int) -> bool:
        """同一节点最多追加 MAX_MERGE_STEPS 个合并步骤。

        仍然冲突时交给用户，避免“合并→返工→再冲突”无止境。
        """
        ctx = await store.load_node_context(node_id)
        if ctx is None:
            return False
        prefix = f"merge-{ctx['node']['key']}-"
        return await store.count_merge_steps(ctx["flow_run_id"], prefix) < MAX_MERGE_STEPS

    async def _start_merge(self, node_id: int, meta: dict[str, Any], gate: dict[str, Any]) -> None:
        """L3 合并步骤：同文件真冲突（或并入的 git 冲突）经重做仍失败时追加一个合并节点。

        合并节点独占这些文件，三版内容交给它；原节点进入“等待合并”，合并完成后带着说明继续。
        """
        ctx = await store.load_node_context(node_id)
        if ctx is None:
            return
        node = ctx["node"]
        paths = [str(p) for p in (gate.get("paths") or [gate.get("path") or ""]) if p]
        merge_key = f"merge-{node['key']}-{int(node['attempt_no'])}"[:60]
        title = f"合并『{paths[0]}』" if len(paths) == 1 else f"合并 {len(paths)} 个文件"
        await store.create_runtime_node(
            ctx["flow_run_id"],
            node_key=merge_key,
            title=title[:40],
            kind="merge",
            task=_merge_task(paths, gate),
            acceptance=[
                "两侧各自的改动意图都保留",
                "合并结果中，两侧都未改动的部分保持不变",
            ],
            write_scope=paths,
        )
        await store.update_node(
            node_id,
            status="awaiting_merge",
            finished_at=None,
            reason=f"等待合并步骤『{merge_key}』完成",
            conflict_json=None,
            pending_json={
                "mode": "rework",
                "feedback": "",
                "awaiting_merge": merge_key,
                "path": paths[0],
                "gate": gate,
            },
        )
        await self._emit_node(node_id, status="awaiting_merge")
        # L3：并入冲突转交合并步骤
        await conflict_events.emit(
            meta["program"],
            conflict_events.DETECTED,
            meta["key"],
            {"level": "L3", "paths": paths, "merge_step": merge_key},
            broadcast=self._broadcast,
        )
        await self._log(
            meta["program"],
            f"写入冲突转交合并步骤：{meta['flow_key']}/{meta['key']}（{'、'.join(paths[:3])}）",
        )

    async def _fail_merge(self, node_id: int, meta: dict[str, Any], message: str) -> None:
        """合并步骤未能完成：自身记为已跳过（由用户的决定接管，不让子工作流判为失败），并把等待它的节点转为用户决定。"""
        await store.update_node(
            node_id,
            status="skipped",
            finished_at=store.now_iso(),
            reason=message,
            error_json={"message": message},
        )
        await self._emit_node(node_id, status="skipped")
        await self._log(
            meta["program"], f"合并步骤未完成：{meta['key']}（{message}）", level="warn"
        )
        await self._resolve_awaiting(meta["program"], meta["flow_run"], meta["key"], ok=False)

    async def _resolve_awaiting(
        self, program_id: int, flow_run_id: int, merge_key: str, *, ok: bool, detail: str = ""
    ) -> None:
        """合并步骤结束后解除等待它的节点：成功则带上合并说明继续；失败则沿用原冲突，交给用户决定。"""
        snap = await store.load_program(program_id)
        flow = next(
            (f for f in (snap or {}).get("flows", []) if f["run"]["id"] == flow_run_id), None
        )
        if flow is None:
            return
        flow_key = flow["run"]["package_key"] or ""
        for node in flow["nodes"]:
            pending = node.get("pending") or {}
            if node["status"] != "awaiting_merge" or pending.get("awaiting_merge") != merge_key:
                continue
            if ok:
                path = str(pending.get("path") or "")
                tail = f"（{detail}）" if detail else ""
                note = (
                    f"『{path}』已由合并步骤合并为一版{tail}。"
                    "请基于最新内容核对你剩余的修改，并完成本步骤。"
                )
                await store.update_node(
                    node["id"],
                    status="pending",
                    finished_at=None,
                    reason=None,
                    pending_json={"mode": "rework", "feedback": note},
                )
                await self._emit_node(node["id"], status="pending")
                await self._log(program_id, f"合并完成，继续原步骤：{flow_key}/{node['key']}")
                await conflict_events.emit(
                    program_id,
                    conflict_events.RESOLVED,
                    node["key"],
                    {"level": "L3", "paths": [path] if path else [], "result": "merged"},
                    broadcast=self._broadcast,
                )
                continue
            meta = {"program": program_id, "flow_key": flow_key, "key": node["key"]}
            gate = pending.get("gate") or {
                "kind": "conflict",
                "path": pending.get("path"),
                "reason": "合并未能完成，需要你决定",
            }
            if gate.get("integration"):
                await self._gate_integration(
                    node["id"],
                    meta,
                    str(gate.get("reason") or "并入主工作区未能完成，需要你决定"),
                    files=gate.get("paths") or [],
                )
            else:
                await self._gate_on_conflict(node["id"], meta, gate)

    async def _gate_on_conflict(
        self, node_id: int, meta: dict[str, Any], gate: dict[str, Any]
    ) -> None:
        """冲突闸门（L4）：节点等待用户决定，闸门携带基线 / 当前 / 待写入三栏数据。"""
        reason = str(gate.get("reason") or "写入冲突，需要你决定")
        await store.update_node(
            node_id,
            status="waiting_human",
            finished_at=None,
            reason=reason,
            conflict_json=gate,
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
                "options": _gate_options(gate),
                "issues": [],
                "conflict": True,
            },
        )
        await self._log(
            meta["program"],
            f"写入冲突需要你的决定：{meta['flow_key']}/{meta['key']}（{reason}）",
            level="warn",
        )
        # L4：重做与合并都未能化解，闸门三栏对照交给用户
        await conflict_events.emit(
            meta["program"],
            conflict_events.DETECTED,
            meta["key"],
            {"level": "L4", "path": gate.get("path"), "reason": reason},
            broadcast=self._broadcast,
        )
