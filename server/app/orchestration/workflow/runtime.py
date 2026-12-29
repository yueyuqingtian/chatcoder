"""工作流运行时（设计 §5.3–§5.7）：调度、节点生命周期、评估返工、人工闸门、暂停与续跑。

运行时是会话级后台任务：一个调度入口（tick）统一为所有运行中的程序挑选可启动节点；
每个节点在独立协程中由执行器执行，完成后由 _settle 统一落库、释放名额与租约、推进状态。
状态以数据库为准，内存只保存任务句柄、准入元数据与重试计时器。
"""

from __future__ import annotations

import asyncio
import copy
import os
from collections.abc import Awaitable, Callable
from typing import Any

from app.core.config import settings
from app.orchestration.workflow import drift_read, isolation, store
from app.orchestration.workflow.commands import gate_check_command, run_check_command
from app.orchestration.workflow.conflicts import (
    LeaseOwner,
    WriteLeaseTable,
    get_lease_table,
)
from app.orchestration.workflow.drift import (
    fingerprint_record,
    snapshot_contents,
    snapshot_fingerprint,
)
from app.orchestration.workflow.executor import NodeExecutor
from app.orchestration.workflow.graph import (
    INTEGRATION_FLOW_KEY,
    parse_plan,
    validate_plan,
)
from app.orchestration.workflow.probe import probe_session_model
from app.orchestration.workflow.runtime_common import (
    _TERMINAL_FLOW,
    Broadcast,
    CommandGateFn,
    CommandRunner,
    ModelProbe,
    Notify,
    _default_broadcast,
    _default_retry_plan,
    _failed_notice,
    _find_flow,
    _find_node,
    _flow_label,
    _frozen_violation,
    _gate_notice,
    _no_notify,
    _scope_patterns,
    _succeeded_notice,
    _token_budget_exhausted,
    logger,
)
from app.orchestration.workflow.runtime_common import (
    MAX_MERGE_STEPS as MAX_MERGE_STEPS,
)
from app.orchestration.workflow.runtime_common import (
    MAX_PLAN_REVISIONS as MAX_PLAN_REVISIONS,
)
from app.orchestration.workflow.runtime_common import (
    REPAIR_HINT as REPAIR_HINT,
)
from app.orchestration.workflow.runtime_common import (
    WorkflowDriftError as WorkflowDriftError,
)
from app.orchestration.workflow.runtime_common import (
    WorkflowLocalChangesError as WorkflowLocalChangesError,
)
from app.orchestration.workflow.runtime_common import (
    WorkflowModelUnavailableError as WorkflowModelUnavailableError,
)
from app.orchestration.workflow.runtime_common import (
    WorkflowPlanInvalidError as WorkflowPlanInvalidError,
)
from app.orchestration.workflow.runtime_dispatch import DispatchEngine
from app.orchestration.workflow.runtime_gates import GateDecisions
from app.orchestration.workflow.runtime_outcomes import OutcomeHandlers
from app.orchestration.workflow.scheduler import PoolLimits, WorkflowPool
from app.orchestration.workflow.state import derive_flow_status, derive_program_status

# 网络中断后自动续跑前的等待（秒）：给网络恢复留出时间
AUTO_RESUME_DELAY_SEC = 60.0


class WorkflowRuntime(GateDecisions, DispatchEngine, OutcomeHandlers):
    def __init__(
        self,
        executor: NodeExecutor,
        *,
        limits: PoolLimits | None = None,
        leases: WriteLeaseTable | None = None,
        command_runner: CommandRunner | None = None,
        command_gate: CommandGateFn | None = None,
        retry_plan: Callable[[], list[float]] | None = None,
        broadcast: Broadcast | None = None,
        notify: Notify | None = None,
        probe: ModelProbe | None = None,
    ) -> None:
        self._executor = executor
        self._probe: ModelProbe = probe or probe_session_model
        self._pool = WorkflowPool(limits or PoolLimits())
        self._leases = leases if leases is not None else get_lease_table()
        self._command_runner: CommandRunner = command_runner or run_check_command
        self._command_gate: CommandGateFn = command_gate or gate_check_command
        self._retry_plan = retry_plan or _default_retry_plan
        self._broadcast: Broadcast = broadcast or _default_broadcast
        self._notify: Notify = notify or _no_notify
        self._tasks: dict[int, asyncio.Task[None]] = {}
        self._timers: dict[int, asyncio.Task[None]] = {}
        # 节点准入元数据：程序 / 会话 / 子工作流 / 工作区 / 写入范围（内存缓存，可由数据库重建）
        self._meta: dict[int, dict[str, Any]] = {}
        self._owners: dict[int, LeaseOwner] = {}
        self._lease_block: dict[int, str] = {}
        self._reason_cache: dict[int, str] = {}
        self._retries: dict[int, int] = {}
        self._repaired: set[int] = set()
        self._started = 0  # 已启动的节点尝试次数（驱动 run_until_idle 判断是否还需调度）
        # 网络中断后已自动续跑过一次的程序（手动续跑后清除，保证自动续跑只尝试一次）
        self._auto_resume_tried: set[int] = set()

    @property
    def pool(self) -> WorkflowPool:
        return self._pool

    @property
    def busy(self) -> bool:
        """是否有节点正在执行（回收数据库空间前判断，避免长事务阻塞进行中的节点写入）。"""
        return bool(self._tasks)

    def pool_snapshot(self) -> dict[str, object]:
        """并发池占用快照（界面展示用）：全局 / 会话占用、排队数与上限。"""
        return self._pool.snapshot()

    def _in_flight(self, program_id: int) -> bool:
        return any(
            meta["program"] == program_id and node_id in self._tasks
            for node_id, meta in self._meta.items()
        )

    async def _notify_program(
        self, program_id: int, build: Callable[[dict[str, Any]], str]
    ) -> None:
        """把程序的关键状态变化交给主代理（经 notify 回调）；通知失败不影响运行时。"""
        snap = await store.load_program(program_id)
        if snap is None:
            return
        try:
            await self._notify(snap["run"]["session_id"], build(snap))
        except Exception:
            logger.debug("[workflow] 主代理通知失败（非阻塞）", exc_info=True)

    async def pause_session_turn(self, session_id: int) -> int:
        """用户停止当前轮：该会话内运行中的程序暂停（pause_kind=turn_stop），进度保留。返回暂停的程序数。"""
        paused = 0
        for program_id in await store.running_program_ids(session_id, statuses=("running",)):
            await self._pause_program(program_id, "turn_stop", "已停止当前轮，已保留进度，可继续")
            paused += 1
        return paused

    async def pause_session_programs(self, session_id: int, *, kind: str, reason: str) -> int:
        """会话归档：该会话内运行中的程序统一暂停，进度保留，恢复会话后可继续（设计 §5.3）。"""
        paused = 0
        for program_id in await store.running_program_ids(session_id, statuses=("running",)):
            await self._pause_program(program_id, kind, reason)
            paused += 1
        return paused

    async def cancel_session_programs(self, session_id: int) -> int:
        """会话被永久删除：其中未结束的程序取消（设计 §5.3）。"""
        cancelled = 0
        for program_id in await store.running_program_ids(
            session_id, statuses=("draft", "running", "waiting_human", "paused")
        ):
            await self.cancel(program_id, reason="session_deleted")
            cancelled += 1
        return cancelled

    # ── 公共入口 ─────────────────────────────────────────

    async def create_program(
        self,
        *,
        session_id: int,
        plan: dict[str, Any],
        workspace: str,
        origin_turn_id: int | None = None,
    ) -> int:
        """校验并落库一个程序（draft）。校验失败抛出 ValueError，错误信息即模型可读的诊断。"""
        spec, diags = parse_plan(plan)
        if spec is None:
            raise ValueError("；".join(d.message for d in diags))
        result = validate_plan(spec)
        if not result.ok or result.normalized is None:
            raise ValueError("；".join(d.message for d in result.errors))
        return await store.create_program(
            session_id=session_id,
            plan=result.normalized.model_dump(),
            workspace=workspace,
            origin_turn_id=origin_turn_id,
        )

    async def start(
        self,
        program_id: int,
        *,
        accept_local_changes: bool = False,
        shared_workspace: bool = False,
        turn_id: int | None = None,
    ) -> None:
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        if snap["run"]["status"] != "draft":
            raise ValueError("只有待确认的工作流可以开始执行")
        if shared_workspace:
            # 用户选择共享工作区：子工作流直接在主工作区执行，能看到未提交的改动
            for flow in snap["flows"]:
                await self._mark_flow_shared(program_id, flow, "你选择了共享工作区")
            snap = await store.load_program(program_id)
        elif not accept_local_changes:
            files = await self._local_changes_before_worktrees(snap)
            if files:
                raise WorkflowLocalChangesError(files)
        await self._ensure_worktrees(program_id, snap)
        for flow in snap["flows"]:
            await store.update_run(flow["run"]["id"], status="running")
        # 节点子代理归属本次启动所在的轮次（节点轮次取 last_turn_id，见 store.load_node_context）
        await store.update_run(
            program_id,
            status="running",
            started_at=store.now_iso(),
            **({"last_turn_id": turn_id} if turn_id is not None else {}),
        )
        await self._log(program_id, "工作流开始执行")
        await self._recalc(program_id)
        self._wake_tick()

    async def pause(self, program_id: int, reason: str = "用户已暂停") -> None:
        await self._pause_program(program_id, "user", reason)

    async def recover_after_restart(self) -> int:
        """启动恢复扫描（§6.8）：进程重启后不存在在途任务，运行中的节点全部转为可续跑的中断，程序暂停等待用户。"""
        recovered = 0
        for program_id in await store.running_program_ids():
            snap = await store.load_program(program_id)
            if snap is None:
                continue
            for flow in snap["flows"]:
                for node in flow["nodes"]:
                    if node["status"] in ("running", "recovering", "queued"):
                        await store.update_node(
                            node["id"],
                            status="interrupted",
                            next_retry_at=None,
                            reason=None,
                            finished_at=store.now_iso(),
                            error_json={"message": "应用退出或重启，进度已保留"},
                            pending_json={"mode": "checkpoint", "feedback": ""},
                        )
            await self._pause_program(program_id, "restart", "应用退出或重启，已保留进度，可继续")
            recovered += 1
        return recovered

    async def resume(
        self,
        program_id: int,
        note: str = "",
        *,
        accept_drift: bool = False,
        automatic: bool = False,
        turn_id: int | None = None,
    ) -> None:
        """从断点续跑：中断的节点改为 checkpoint 模式重新入队，已完成节点不重跑。

        暂停期间写入范围内的文件被外部改动时，未经 accept_drift 确认不得续跑（§6.6）。
        automatic 表示网络恢复后的自动续跑：不重新开放自动续跑次数，手动续跑则重新开放。
        turn_id 为发起续跑的轮次（工作流工具调用）；无轮次的入口不改变节点的归属轮次。
        """
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        if snap["run"]["status"] != "paused":
            raise ValueError("只有已暂停的工作流可以继续")
        if not automatic:
            self._auto_resume_tried.discard(program_id)
        if _token_budget_exhausted(snap):
            used = int(snap["run"]["token_used"] or 0)
            budget = int(snap["run"]["token_budget"] or 0)
            raise ValueError(
                f"token 预算仍已用完（已用 {used:,} / 预算 {budget:,}），"
                "请先在设置 → 工作流中调高预算后再继续"
            )
        ok, why = await self._probe(snap["run"]["session_id"])
        if not ok:
            if automatic:
                logger.info("[workflow] 自动续跑未执行：模型暂不可用（%s）", why)
                return
            raise WorkflowModelUnavailableError(why)
        if not accept_drift:
            drift = await self.drift_of(program_id)
            if drift:
                raise WorkflowDriftError(drift)
        await self._ensure_worktrees(program_id, snap)
        for flow in snap["flows"]:
            for node in flow["nodes"]:
                if node["status"] in ("interrupted", "recovering"):
                    await store.update_node(
                        node["id"],
                        status="pending",
                        next_retry_at=None,
                        reason=None,
                        pending_json={"mode": "checkpoint", "feedback": note or ""},
                    )
            if flow["run"]["status"] == "paused":
                await store.update_run(flow["run"]["id"], status="running")
        await store.update_run(
            program_id,
            status="running",
            pause_kind=None,
            pause_reason=None,
            paused_at=None,
            resume_count=(snap["run"]["resume_count"] or 0) + 1,
            fingerprint_json=None,
            **({"last_turn_id": turn_id} if turn_id is not None else {}),
        )
        suffix = f"：{note}" if note else ""
        confirmed = "；已确认暂停期间的工作区改动" if accept_drift else ""
        await self._log(program_id, f"从断点继续，保留已完成的进度{confirmed}{suffix}")
        await self._emit_run(program_id)
        self._wake_tick()

    async def add_node_note(self, program_id: int, flow_key: str, node_key: str, text: str) -> None:
        """运行中的步骤补充说明（设计 §7.6）：经子代理的指令通道下一步生效；未在运行则拒绝。"""
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        flow = _find_flow(snap, flow_key)
        node = _find_node(flow, node_key) if flow else None
        if node is None:
            raise ValueError("节点不存在")
        if node["status"] not in ("running", "recovering") or not node.get("agent_id"):
            raise ValueError("这个步骤现在不在运行，补充说明无法送达")
        from app.orchestration.subagent import get_subagent_manager

        delivered = get_subagent_manager(snap["run"]["session_id"]).push_agent_input(
            int(node["agent_id"]), text.strip()
        )
        if not delivered:
            raise ValueError("这个步骤现在不在运行，补充说明无法送达")
        await self._log(program_id, f"已向『{flow_key}/{node_key}』补充说明，下一步生效")

    async def retry_node(self, program_id: int, flow_key: str, node_key: str, mode: str) -> None:
        """重试失败的节点（设计 §6.4）：checkpoint 从断点继续，fresh 从头重做该步骤。

        只接受已失败的节点，其它已完成的步骤保持不动。
        checkpoint 没有可用检查点时，由执行器回落为新建子代理。
        """
        if mode not in ("checkpoint", "fresh"):
            raise ValueError("重试方式只能是从断点继续或从头重做")
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        if snap["run"]["status"] != "failed":
            raise ValueError("只有失败的工作流可以重试节点")
        flow = _find_flow(snap, flow_key)
        node = _find_node(flow, node_key) if flow else None
        if flow is None or node is None:
            raise ValueError("节点不存在")
        if node["status"] != "failed":
            raise ValueError("只能重试已失败的节点")
        if _token_budget_exhausted(snap):
            used = int(snap["run"]["token_used"] or 0)
            budget = int(snap["run"]["token_budget"] or 0)
            raise ValueError(
                f"token 预算仍已用完（已用 {used:,} / 预算 {budget:,}），"
                "请先在设置 → 工作流中调高预算后再重试"
            )
        ok, why = await self._probe(snap["run"]["session_id"])
        if not ok:
            raise WorkflowModelUnavailableError(why)
        await self._ensure_worktrees(program_id, snap)
        await store.update_node(
            node["id"],
            status="pending",
            reason=None,
            error_json=None,
            finished_at=None,
            next_retry_at=None,
            pending_json={"mode": mode, "feedback": ""},
        )
        await store.update_run(flow["run"]["id"], status="running", finished_at=None)
        await store.update_run(program_id, status="running", finished_at=None)
        label = "从断点继续" if mode == "checkpoint" else "从头重做"
        await self._log(
            program_id, f"节点『{flow_key}/{node_key}』{label}，其它已完成的步骤保持不变"
        )
        await self._emit_node(node["id"], status="pending")
        await self._emit_run(program_id)
        self._wake_tick()

    async def replace_draft_flow(
        self,
        program_id: int,
        flow_key: str,
        source_nodes: list[dict[str, Any]],
        source_label: str,
        *,
        validate: Callable[
            [dict[str, Any]], Awaitable[tuple[dict[str, Any] | None, list[dict[str, Any]]]]
        ],
    ) -> None:
        """草稿计划中替换某个子工作流的模板（设计 §7.7）：保留子工作流的标识、标题与依赖，只换步骤。

        仅草稿可用；改写后经与 plan_workflow 相同的校验，未通过则不落库。
        """
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        if snap["run"]["status"] != "draft":
            raise ValueError("只有待确认的计划可以替换子工作流的模板")
        plan = copy.deepcopy(snap["run"]["graph"] or {})
        target = next((f for f in plan.get("flows", []) if f.get("key") == flow_key), None)
        if target is None:
            raise ValueError("子工作流不存在")
        if flow_key == INTEGRATION_FLOW_KEY:
            raise ValueError("集成验收由程序级验收生成，不能替换模板")
        target["nodes"] = copy.deepcopy(source_nodes)
        new_plan, errors = await validate(plan)
        if new_plan is None:
            raise WorkflowPlanInvalidError(errors)
        await store.apply_draft_plan(program_id, new_plan)
        await self._log(
            program_id, f"子工作流『{target.get('title') or flow_key}』改用模板『{source_label}』"
        )
        await self._emit_run(program_id)

    async def cancel(self, program_id: int, reason: str = "user") -> None:
        """取消运行。reason 为 adjusted 时表示已由新的计划替代（草稿的“调整”）。"""
        snap = await store.load_program(program_id)
        if snap is None:
            return
        # 先落定程序状态：在途节点的结算据此识别“已取消”并跳过改写，避免被当作暂停
        await store.update_run(
            program_id, status="cancelled", finished_at=store.now_iso(), closed_reason=reason
        )
        self._stop_program_tasks(program_id)
        self._pool.drop_waiting(lambda s: s.flow_key.startswith(f"{program_id}:"))
        for flow in snap["flows"]:
            for node in flow["nodes"]:
                if node["status"] not in ("done", "skipped", "failed", "cancelled"):
                    await store.update_node(
                        node["id"], status="cancelled", reason=None, finished_at=store.now_iso()
                    )
            await store.update_run(
                flow["run"]["id"], status="cancelled", finished_at=store.now_iso()
            )
        await store.update_run(
            program_id, status="cancelled", finished_at=store.now_iso(), closed_reason=reason
        )
        await self._log(program_id, "工作流已取消")
        await self._emit_run(program_id)

    async def amend(self, program_id: int, plan: dict[str, Any], *, reason: str = "") -> int:
        """运行中修订尚未开始的部分（设计 §4.5 第 5 点）。

        经同一套校验，已开始的节点保持原样，版本 +1。
        """
        snap = await store.load_program(program_id)
        if snap is None:
            raise ValueError("工作流不存在")
        if snap["run"]["status"] in _TERMINAL_FLOW:
            raise ValueError("已结束的工作流不能修订")
        rev = int(snap["run"]["plan_rev"] or 1)
        if rev >= 1 + MAX_PLAN_REVISIONS:
            raise ValueError(
                f"修订次数已达上限（{MAX_PLAN_REVISIONS} 次），请基于当前计划新建工作流"
            )
        spec, diags = parse_plan(plan)
        if spec is None:
            raise ValueError("；".join(d.message for d in diags))
        result = validate_plan(spec)
        if not result.ok or result.normalized is None:
            raise ValueError("；".join(d.message for d in result.errors))
        new_plan = result.normalized.model_dump()
        violation = _frozen_violation(snap, new_plan)
        if violation:
            raise ValueError(violation)
        await store.apply_plan_revision(program_id, new_plan, rev + 1, reason)
        await self._log(
            program_id, f"计划已修订（第 {rev + 1} 版）：{reason or '调整尚未开始的步骤'}"
        )
        await self._emit_run(program_id)
        await self._recalc(program_id)
        self._wake_tick()
        return rev + 1

    # ── 暂停、取消、程序状态 ─────────────────────────────

    def _stop_program_tasks(self, program_id: int) -> None:
        current = asyncio.current_task()
        for node_id, meta in self._meta.items():
            if meta["program"] != program_id:
                continue
            task = self._tasks.get(node_id)
            # 当前任务若正是本节点的结算过程（如网络重试耗尽后暂停），不能自我取消，否则落库中断
            if task is not None and task is not current:
                task.cancel()
            timer = self._timers.pop(node_id, None)
            if timer is not None:
                timer.cancel()

    async def _pause_program(self, program_id: int, kind: str, reason: str) -> None:
        self._stop_program_tasks(program_id)
        self._pool.drop_waiting(lambda s: s.flow_key.startswith(f"{program_id}:"))
        snap = await store.load_program(program_id)
        if snap is None:
            return
        for flow in snap["flows"]:
            for node in flow["nodes"]:
                if node["status"] == "queued":
                    await store.update_node(node["id"], status="pending", reason=None)
            if flow["run"]["status"] in ("running", "waiting_human"):
                await store.update_run(flow["run"]["id"], status="paused")
        await store.update_run(
            program_id,
            status="paused",
            pause_kind=kind,
            pause_reason=reason[:300],
            paused_at=store.now_iso(),
        )
        # 暂停时记录写入范围的指纹：续跑前据此发现外部改动（§6.6）
        await self._capture_fingerprint(program_id)
        await self._emit_run(program_id)
        await self._log(program_id, f"已暂停：{reason}", level="warn")
        if kind == "network":
            self._schedule_auto_resume(program_id)

    def _schedule_auto_resume(self, program_id: int) -> None:
        """网络中断暂停后，按设置在稍后自动续跑一次（设置关闭或已尝试过则不调度）。"""

        if not settings.workflow_auto_resume_on_network or program_id in self._auto_resume_tried:
            return
        self._auto_resume_tried.add(program_id)
        asyncio.get_running_loop().create_task(self._auto_resume_later(program_id))

    async def _auto_resume_later(self, program_id: int) -> None:
        await asyncio.sleep(AUTO_RESUME_DELAY_SEC)
        snap = await store.load_program(program_id)
        if (
            snap is None
            or snap["run"]["status"] != "paused"
            or snap["run"]["pause_kind"] != "network"
        ):
            return
        try:
            await self.resume(program_id, note="网络恢复后自动续跑", automatic=True)
        except ValueError as exc:  # 例如工作区有改动需要确认、预算已用完：保持暂停，交给用户
            logger.info("[workflow] 自动续跑未执行：%s", exc)

    async def _capture_fingerprint(self, program_id: int) -> None:
        """暂停时记录工作区：写入范围内文件的指纹与小型文本内容，以及 Git 的 HEAD（§6.6）。"""
        snap = await store.load_program(program_id)
        if snap is None or not snap["run"]["workspace"]:
            return
        workspace = snap["run"]["workspace"]
        patterns = _scope_patterns(snap)
        files: dict[str, str] = {}
        contents: dict[str, str] = {}
        if patterns:
            files = await asyncio.to_thread(snapshot_fingerprint, workspace, patterns)
            contents = await asyncio.to_thread(snapshot_contents, workspace, list(files))
        head = await isolation.head_of(workspace)
        await store.update_run(
            program_id, fingerprint_json=fingerprint_record(files, contents, head)
        )

    async def drift_report(self, program_id: int) -> dict[str, Any]:
        """续跑前的改动清单和 HEAD 提示。"""
        return await drift_read.report(await drift_read.load_scope(program_id))

    async def drift_of(self, program_id: int) -> list[str]:
        """续跑本身只使用改动路径，不启动提示用的 Git 进程。"""
        return await drift_read.changed(await drift_read.load_scope(program_id))

    async def drift_diff(self, program_id: int, rel: str) -> dict[str, Any]:
        """只比较本次改动清单中的单个文件。"""
        return await drift_read.compare(await drift_read.load_scope(program_id), rel)

    async def _cancel_flow(self, program_id: int, flow: dict[str, Any]) -> None:
        current = asyncio.current_task()
        for node_id, meta in list(self._meta.items()):
            if meta["program"] == program_id and meta["flow_run"] == flow["run"]["id"]:
                task = self._tasks.get(node_id)
                if task is not None and task is not current:
                    task.cancel()
                timer = self._timers.pop(node_id, None)
                if timer is not None:
                    timer.cancel()
        self._pool.drop_waiting(
            lambda s: s.flow_key == f"{program_id}:{flow['run']['package_key']}"
        )
        for node in flow["nodes"]:
            if node["status"] not in ("done", "skipped", "failed", "cancelled"):
                await store.update_node(
                    node["id"], status="cancelled", reason=None, finished_at=store.now_iso()
                )
        await store.update_run(flow["run"]["id"], status="cancelled", finished_at=store.now_iso())
        await self._log(program_id, f"已中止子工作流『{flow['run']['package_key']}』", level="warn")
        ws = str(flow["run"].get("workspace") or "")
        if flow["run"].get("isolation") == "worktree" and ws and os.path.isdir(ws):
            snap = await store.load_program(program_id)
            main = str(((snap or {}).get("run") or {}).get("workspace") or "")
            if main:
                await isolation.remove(
                    main,
                    worktree=ws,
                    branch=isolation.branch_name(program_id, flow["run"]["package_key"] or ""),
                    keep_branch=True,
                )

    async def _recalc(self, program_id: int) -> None:
        """由节点状态派生子工作流与程序状态；暂停与取消为人工状态，不被覆盖。"""
        snap = await store.load_program(program_id)
        if snap is None:
            return
        flow_status: dict[str, str] = {}
        for flow in snap["flows"]:
            run = flow["run"]
            if run["status"] == "paused":
                flow_status[run["package_key"]] = "paused"
                continue
            status = derive_flow_status(
                [n["status"] for n in flow["nodes"]],
                cancelled=run["status"] == "cancelled",
            )
            if status != run["status"]:
                await store.update_run(
                    run["id"],
                    status=status,
                    finished_at=store.now_iso() if status in _TERMINAL_FLOW else None,
                )
                await self._log(
                    program_id, f"子工作流『{run['package_key']}』{_flow_label(status)}"
                )
            flow_status[run["package_key"]] = status
        root = snap["run"]
        if root["status"] in ("paused", "cancelled"):
            return
        program_status = derive_program_status(flow_status.values())
        if program_status == root["status"]:
            return
        await store.update_run(
            program_id,
            status=program_status,
            finished_at=store.now_iso() if program_status in _TERMINAL_FLOW else None,
        )
        await self._emit_run(program_id)
        # 状态转换时各通知一次主代理（完成 / 失败 / 等待用户决定）
        if program_status == "succeeded":
            await self._log(program_id, "工作流已完成")
            await self._notify_program(program_id, _succeeded_notice)
        elif program_status == "failed":
            await self._log(program_id, "工作流失败，可在节点上重试或调整计划", level="error")
            await self._notify_program(program_id, _failed_notice)
        elif program_status == "waiting_human":
            await self._notify_program(program_id, _gate_notice)

    # ── 事件 ─────────────────────────────────────────────

    async def _emit(
        self, program_id: int, event_type: str, node_key: str | None, payload: dict[str, Any]
    ) -> None:
        emitted = await store.emit_event(program_id, event_type, node_key, payload)
        await self._broadcast(emitted["session_id"], emitted["envelope"])

    async def _log(self, program_id: int, text: str, *, level: str = "info") -> None:
        await self._emit(program_id, "workflow.log.appended", None, {"text": text, "level": level})

    async def _emit_node(self, node_id: int, **fields: Any) -> None:
        meta = self._meta.get(node_id)
        if meta is None:
            return
        await self._emit(
            meta["program"],
            "workflow.node.updated",
            meta["key"],
            {"flow_key": meta["flow_key"], "node_id": node_id, **fields},
        )

    async def _emit_run(self, program_id: int) -> None:
        snap = await store.load_program(program_id)
        if snap is None:
            return
        nodes = [n for f in snap["flows"] for n in f["nodes"]]
        done = sum(1 for n in nodes if n["status"] in ("done", "skipped"))
        await self._emit(
            program_id,
            "workflow.run.updated",
            None,
            {
                "status": snap["run"]["status"],
                "pause_kind": snap["run"]["pause_kind"],
                "progress": {"done": done, "total": len(nodes)},
                "session_id": snap["run"]["session_id"],
            },
        )

    async def _command(self, command: str, cwd: str) -> dict[str, Any]:
        return await self._command_runner(command, cwd)
