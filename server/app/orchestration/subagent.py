"""子代理管理（v2：主代理按需 spawn，独立上下文 + 结果收集）。

简化实现：spawn 启动后台 agent_loop 任务；结果按 subagent_id 缓存于内存，
主代理通过 collect_results 工具轮询获取。持久化子代理线程消息于 messages(thread_id=agent.id)。
"""
import asyncio
import logging
import time
from contextlib import suppress

from app.orchestration.agent_loop import (
    AgentOutput,
    _retry_plan,
    _retry_wait_seconds,
    _wait_retry_interval,
    run_agent_loop,
)
from app.persistence.database import async_session_factory, run_write_locked

# 旧入口保持稳定。消息和检查点只有每个会话的同一个 manager 持有。
from .subagent_state import (
    SubagentHandle as SubagentHandle,
    _KEEPALIVE_MAX_ROUNDS as _KEEPALIVE_MAX_ROUNDS,
    _STALL_ERROR as _STALL_ERROR,
    _STALL_TIMEOUT_FALLBACK_SEC as _STALL_TIMEOUT_FALLBACK_SEC,
    _build_run_spec as _build_run_spec,
    _checkpoint_payload as _checkpoint_payload,
    _dump_message as _dump_message,
    _keepalive_total_timeout as _keepalive_total_timeout,
    _on_step as _on_step,
    _sanitize_messages as _sanitize_messages,
    _stall_timeout as _stall_timeout,
    _stall_verdict as _stall_verdict,
    _touch_activity as _touch_activity,
)
from .subagent_inbox import (
    SubagentInbox as SubagentInbox,
    _ACCEPT_HEAD as _ACCEPT_HEAD,
    _FILES_HEAD as _FILES_HEAD,
    _FILE_RE as _FILE_RE,
    _OTHER_HEADS as _OTHER_HEADS,
    _RISK_HEAD as _RISK_HEAD,
    _VERIFY_HEAD as _VERIFY_HEAD,
    _first_meaningful_paragraph as _first_meaningful_paragraph,
    _format_completion_note as _format_completion_note,
    _parse_structured_report as _parse_structured_report,
    format_completion_row as format_completion_row,
)
from .subagent_resume import (
    _RESUME_NOTE as _RESUME_NOTE,
    continue_subagent as continue_subagent,
    list_resumable_subagents as list_resumable_subagents,
    resume_subagent as resume_subagent,
)

logger = logging.getLogger(__name__)


async def _turn_alive(turn_id: int | None, *, allow_missing: bool = False) -> bool:
    """只读确认所属 turn 仍有效（未被中断/取消/回滚/失败）。

    注意：子代理是后台异步运行的，主代理所属轮次正常结束（completed）是预期的正常场景，
    后台子代理应照常执行完毕并唤醒主会话；只有当所属 turn 被显式中断（interrupted）、
    取消（cancelled）、回滚（rolled_back）或失败时，子代理才应停止。
    allow_missing：首轮允许“查不到”。spawn 与 turn 落库并发时该行可能尚不可见，
    此时不能把子代理误判为失活。查询本身失败一律按存活处理——读不到状态不能成为误杀子代理的理由。
    """
    if turn_id is None:
        return True
    from sqlalchemy import select

    from app.persistence.models.turn import Turn as _TurnRow

    try:
        async with async_session_factory() as s:
            status = (await s.execute(
                select(_TurnRow.status).where(_TurnRow.id == turn_id)
            )).scalar_one_or_none()
    except Exception:  # noqa: BLE001 — 读失败不影响子代理继续执行
        logger.debug("[subagent] turn 存活检查失败 turn=%s", turn_id, exc_info=True)
        return True
    if status is None:
        if allow_missing:
            logger.debug("[subagent] turn %s 暂未查到，首轮不判定失活", turn_id)
            return True
        return False
    # 中断 / 取消 / 回滚 / 失败等异常终态才判定为失活；running 与 completed（主代理已正常收工）均允许后台子代理继续
    return str(status) not in ("interrupted", "cancelled", "rolled_back", "failed")


class SubagentManager(SubagentInbox):
    """会话级子代理管理器。"""

    def spawn(self, db, *, agent, turn_id: int, task, handoff_summary: str,
              context_bundle, tool_schemas: list[dict], workspace: str,
              cancel_event: asyncio.Event | None = None, token_budget: int | None = None,
              task_title: str = "", task_description: str = "",
              context_snapshot: dict | None = None,
              reasoning_effort: str | None = None,
              subagent_mode: str | None = None,
              write_scope: tuple[str, ...] = (),
              validation_resources: tuple[str, ...] = ()) -> int:
        """后台启动子代理 agent_loop，返回 subagent id（派发即返回，不阻塞调用方）。

        plan-541-2264：同步派发能力已彻底删除，这里是唯一的派发入口。
        """
        handle = SubagentHandle(
            agent_id=agent.id,
            turn_id=turn_id,
            task_title=task_title or getattr(task, "title", "") or "",
            task_description=task_description,
            handoff_summary=handoff_summary,
            context_snapshot=context_snapshot or {},
            started_at=time.monotonic(),
            # plan-565-2323 G10：心跳起点与派发时刻一致（首轮判定不会立刻超时）
            last_activity_at=time.monotonic(),
            # plan-330-1648 M2: 记录生效的模型/深度（设置覆盖 → 会话 → 主代理已在上游解析完）
            model_id=getattr(agent, "model_id", None),
            reasoning_effort=reasoning_effort,
        )
        self._handles[agent.id] = handle

        # plan-91-394: 运行参数与消息检查点随 handle 保存——中断后可从断点续跑（resume_subagent）
        handle.tool_schemas = list(tool_schemas or [])
        handle.run_spec = _build_run_spec(
            agent=agent, task_id=getattr(task, "id", None), turn_id=turn_id,
            task_title=handle.task_title, workspace=workspace, tool_schemas=tool_schemas,
            subagent_mode=subagent_mode, reasoning_effort=reasoning_effort, token_budget=token_budget,
            reply_language=getattr(context_bundle, "reply_language", "auto"),
            reply_language_source=getattr(context_bundle, "reply_language_source", "user"),
            subagent_role=getattr(agent, "subagent_role", None),
        )
        handle.run_spec["dispatch_scope"] = list(write_scope)
        handle.run_spec["validation_resources"] = list(validation_resources)
        handle.live_messages = list(context_bundle.to_messages())
        handle.task = asyncio.create_task(self._drive(
            handle, agent_id=agent.id, task_id=getattr(task, "id", None), turn_id=turn_id,
            messages=handle.live_messages, cancel_event=cancel_event,
        ))
        return agent.id

    # ── plan-91-394: 驱动循环 / 检查点 / 暂停 ──────────

    async def _drive(self, handle: "SubagentHandle", *, agent_id: int, task_id: int | None,
                     turn_id: int, messages: list, cancel_event: asyncio.Event | None) -> None:
        """子代理驱动循环：执行 → 瞬时故障保活重试 → 终态或暂停。

        - 成功：status=done，清空检查点；
        - plan-20261112-retry-policy-1：模型层已处理重试的瞬时故障直接暂停，保存进度供手动继续；
        - 瞬时故障（网关/超时/空响应/流丢帧）且设置中的重试次数>0：按最后一个重试间隔等待，
          从检查点原地续跑（已完成步骤不重做），直到恢复 / 达到保活上限 / 主代理中断；
        - 主代理中断（取消信号 / CancelledError）：status=paused，保存检查点（可续跑）；
        - 用户显式取消（cancel_subagent）：status=cancelled，清空检查点；
        - 长时间无活动（停滞看门狗）：status=failed，文案「子代理长时间无活动，已停止」；
        - 其余失败：status=failed，保留检查点（可由“重试”或 resume_subagent 续跑）。

        plan-565-2323 G6/G7/G10：出口收紧——保活有上限、turn 失活即收尾、
        任何出口（正常/异常/取消）都必定落一个终态并写库，绝不把 handle 留在 running。
        """
        sid = self.session_id
        spec = dict(handle.run_spec or {})
        handle.live_messages = messages
        attempt_messages = messages
        # plan-565-2323 G6：保活计数——连续轮次 + 累计时长（时长复用 subagent_wait_timeout_s）
        keepalive_rounds = 0
        keepalive_since = time.monotonic()
        round_index = 0
        _touch_activity(handle)

        # plan-565-2323 G10：停滞看门狗。run_agent_loop 单次调用内部可能长时间不返回，
        # 只在循环入口检查发现不了“卡住”，因此另起一个轮询任务，随本驱动一起结束。
        watchdog = asyncio.create_task(self._stall_watchdog(handle))

        def _injected_inputs(_aid: int = agent_id) -> list[dict]:
            # plan-565-2323 G10：run_agent_loop 每次模型调用前都会取注入指令，顺带刷新心跳
            _touch_activity(handle)
            return self.drain_agent_inputs(_aid)

        try:
            while True:
                # plan-565-2323 G6：每轮先确认所属 turn 仍存活。owner_active 只是进程内标志，
                # turn 收尾异常或进程重启后它仍可能为 True，只看它会让保活循环无人看管地空转。
                # 工作流节点子代理的生命周期由工作流运行时掌控（可跨 turn 继续），跳过该判定。
                if not handle.internal and not await _turn_alive(
                    turn_id, allow_missing=round_index == 0
                ):
                    # 所属轮次已被用户中断或回滚：暂停可续跑，不把子代理单独留在运行中
                    handle.pause_reason = "所属轮次已中断"
                    await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec)
                    return
                round_index += 1
                if task_id is not None:
                    await _sync_task(sid, task_id, "in_progress", None)
                try:
                    from app.persistence.models.agent import Agent as _AgentRow
                    async with async_session_factory() as s:
                        agent_row = await s.get(_AgentRow, agent_id)
                        out = await run_agent_loop(
                            s, session_id=sid, turn_id=turn_id,
                            agent=agent_row, context_messages=attempt_messages,
                            tool_schemas=handle.tool_schemas, workspace=spec.get("workspace") or "",
                            cancel_event=cancel_event, token_budget=spec.get("token_budget"),
                            task_id=task_id, model_id=spec.get("model_id"),
                            reasoning_effort=spec.get("reasoning_effort"),
                            subagent_mode=spec.get("subagent_mode"),
                            injected_inputs_provider=_injected_inputs,
                            # plan-541-2264：不再携带 sync 标记——所有子代理都是后台执行，
                            # report_to_leader(wait=true) 对所有子代理都合法，无需死锁防护。
                            subagent_comm={
                                "manager": self, "agent_id": agent_id,
                                # plan-549-2281：提问正文带上任务标题——主代理据此判断上下文，
                                # 答复方也不用再反查 handle。
                                "task_title": str(spec.get("task_title") or ""),
                            },
                            reply_language=spec.get("reply_language", "auto"),
                            reply_language_source=spec.get("reply_language_source", "user"),
                            checkpoint_sink=lambda msgs, _h=handle: _on_step(_h, msgs),
                        )
                except asyncio.CancelledError:
                    raise
                except Exception as e:  # noqa: BLE001
                    logger.exception("[subagent] %s 异常", agent_id)
                    out = AgentOutput(kind="error", error=f"执行异常: {str(e)[:300]}")

                handle.tokens_used += int(getattr(out, "tokens", 0) or 0)
                handle.retry_handled = out.retry_handled
                if out.kind == "message":
                    handle.status = "done"
                    handle.summary = out.text or ""
                    handle.error = out.error or ""
                    handle.artifact_ids = list(out.artifact_ids or [])
                    # v20: 探索子代理最终输出即结论文本（供主代理 wait 后直接整合）
                    handle.findings = out.text or ""
                    # plan-248-1258 M6: 解析结构化汇报（结果/变更文件/关键发现/风险）
                    _parse_structured_report(handle, out.text or "")
                    handle.resumable = False
                    handle.waiting = False
                    # plan-workflow-collab：工作流节点子代理完成后仍保留上下文——返工 / 复审要在同一子代理里
                    # 继续（进程重启后从这里还原），普通子代理完成即清空
                    await asyncio.shield(self._finish_done(handle, agent_id=agent_id, task_id=task_id,
                                                           spec=spec, out=out))
                    logger.info("[subagent] %s 完成 status=done", agent_id)
                    return

                if handle.cancel_requested:
                    await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec)
                    return
                interrupted = out.kind == "cancelled" or bool(cancel_event and cancel_event.is_set())
                if interrupted:
                    handle.pause_reason = handle.pause_reason or "主代理已中断"
                    await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec)
                    return
                if out.transient:
                    waits = _retry_plan()
                    if waits and self.owner_active and not out.retry_handled:
                        # plan-565-2323 G6：保活必须有上限。旧实现「瞬时故障 → 无限 continue」，
                        # 且每轮把任务重写回 in_progress，上游凭据错误时永不判死。
                        keepalive_rounds += 1
                        alive_s = time.monotonic() - keepalive_since
                        limit_s = _keepalive_total_timeout()
                        hit_rounds = keepalive_rounds >= _KEEPALIVE_MAX_ROUNDS
                        hit_time = limit_s > 0 and alive_s >= limit_s
                        if hit_rounds or hit_time:
                            if hit_rounds:
                                reason = (f"连续 {keepalive_rounds} 次因同一错误失败，已停止"
                                          f"（最近错误：{(out.error or '瞬时故障')[:200]}）")
                            else:
                                reason = (f"连续保活 {int(alive_s)} 秒仍未恢复，已停止"
                                          f"（共失败 {keepalive_rounds} 次，最近错误："
                                          f"{(out.error or '瞬时故障')[:200]}）")
                            await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id,
                                                            spec=spec, error=reason)
                            return
                        # 保活：重试耗尽仍是瞬时故障——在上限内按最后一个间隔继续尝试恢复
                        handle.waiting = True
                        # 保活等待属正常等待，不计停滞（与工作流节点子代理同口径）
                        _touch_activity(handle)
                        await _sync_task(sid, task_id, "in_progress",
                                         "网络或网关异常，等待恢复后自动续跑（进度已保留）")
                        logger.warning("[subagent] %s 瞬时故障保活等待恢复(第 %d 轮/已 %.0fs): %s",
                                       agent_id, keepalive_rounds, alive_s, (out.error or "")[:200])
                        alive = await _wait_retry_interval(cancel_event, _retry_wait_seconds(len(waits)))
                        handle.waiting = False
                        if not alive:
                            handle.pause_reason = handle.pause_reason or "主代理已中断"
                            await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id,
                                                            spec=spec)
                            return
                        _touch_activity(handle)
                        attempt_messages = _sanitize_messages(list(handle.live_messages or attempt_messages))
                        continue
                    # 未配置重试：瞬时故障也不判死，保存检查点等待主代理/用户续跑
                    handle.pause_reason = handle.pause_reason or (out.error or "网络或网关故障")
                    await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec)
                    return
                await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec,
                                                error=out.error or "未知原因")
                return
        except asyncio.CancelledError:
            # 任务被取消：停滞看门狗（failed）/ 用户显式取消（cancelled）/ 主代理中断或结束（暂停）
            handle.waiting = False
            if handle.stall_detected and not handle.cancel_requested:
                # plan-565-2323 G10：停滞不是「可续跑的暂停」——清掉残留暂停原因，走 failed 终态
                handle.pause_reason = ""
                await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id,
                                                spec=spec, error=_STALL_ERROR)
            else:
                if not handle.cancel_requested:
                    handle.pause_reason = handle.pause_reason or "主代理已中断"
                await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec)
        finally:
            # plan-565-2323 G10：看门狗随驱动结束一起收掉（它只在 running 期间有意义）
            watchdog.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await watchdog
            # plan-565-2323 G7：兜底——正常 return / 未预期异常 / 取消这三种出口都不能把 handle
            # 留在 running，否则内存与库里会永远显示“运行中”（面板没有终止入口、重启后依旧在跑）。
            # 终态判据顺序由 _finalize_unfinished 固定：显式取消 → 暂停 → 失败。
            await self._finalize_unfinished(handle, agent_id=agent_id, task_id=task_id, spec=spec,
                                            error=handle.error or "子代理驱动意外结束，已停止")

    async def _stall_watchdog(self, handle: "SubagentHandle") -> None:
        """plan-565-2323 G10：停滞看门狗——超过阈值无任何活动即停掉驱动任务（终态落 failed）。

        阈值与工作流节点子代理（workflow/executor_subagent.STALL_TIMEOUT_SEC）同源同口径；
        保活等待（handle.waiting）属正常等待，不计停滞，同样与工作流节点保持一致。

        plan-565-2323 G16：`waiting` 现在覆盖**两种**正常等待——瞬时故障保活恢复，以及
        「子代理提问后等主代理/用户答复」（`agent_loop._run_report_to_leader` 在等答复前置真）。
        后者按用户口径**不设时间上限**：主代理可能正在问用户，用户可能很久才回。等答复期间
        看门狗只续命、不判死，终止靠取消信号（用户「终止」/ turn 收尾 / 管理器销毁）。
        只负责“停任务”，终态由驱动循环的取消分支落库（看门狗自己写库会与收尾路径抢状态）。
        """
        timeout = _stall_timeout()
        interval = max(5.0, min(30.0, timeout / 4))
        while True:
            await asyncio.sleep(interval)
            if handle.status != "running":
                return
            # plan-565-2323 G16：判定抽到 `_stall_verdict`（纯函数、可单测），这里只做动作。
            verdict = _stall_verdict(handle, timeout)
            if verdict == "waiting":
                _touch_activity(handle)
                continue
            if verdict == "idle":
                continue
            idle = time.monotonic() - (handle.last_activity_at or time.monotonic())
            logger.warning("[subagent] %s 停滞 %.0f 秒无活动，停止子代理并按失败终态收尾",
                           handle.agent_id, idle)
            handle.stall_detected = True
            task = handle.task
            if isinstance(task, asyncio.Task) and not task.done():
                task.cancel()
            return

    async def _finalize_unfinished(self, handle: "SubagentHandle", *, agent_id: int,
                                   task_id: int | None, spec: dict, error: str = "") -> None:
        """plan-565-2323 G7：给仍处于 running 的句柄补一个终态并落库（幂等）。

        判据顺序固定，不可颠倒：显式取消 → cancelled；暂停原因 → paused；其余 → failed。
        先看 pause_reason 会把用户显式取消记成「暂停可续跑」，界面与模型都会以为还能恢复
        ——事故里的残留状态正是这种「看起来还在跑」。
        终态写库用 asyncio.shield 包裹：stop 连点、turn 收尾与 stop 并发时的二次取消
        不能打断写库（旧实现被打断后库里仍是 running，重启后依旧显示运行中）。
        """
        if handle.status != "running":
            return
        if handle.cancel_requested:
            coro = self._finish_cancelled(handle, agent_id=agent_id, task_id=task_id)
        elif handle.pause_reason:
            coro = self._finish_paused(handle, agent_id=agent_id, task_id=task_id, spec=spec,
                                       reason=handle.pause_reason)
        else:
            coro = self._finish_failed(handle, agent_id=agent_id, task_id=task_id, spec=spec,
                                       error=error or handle.error or "子代理驱动意外结束，已停止")
        try:
            await asyncio.shield(coro)
        except asyncio.CancelledError:
            # 二次取消：shield 内的收尾任务仍在后台继续写库，这里不再向上抛
            logger.warning("[subagent] %s 终态收尾被再次取消，写库已由 shield 保护", agent_id)

    async def _finish_done(self, handle: "SubagentHandle", *, agent_id: int, task_id: int | None,
                           spec: dict, out) -> None:
        """plan-565-2323 G7：成功终态的落库与收尾（状态 / 任务 / 通知三件事一并完成）。

        单独抽成协程是为了能被 asyncio.shield 整体包住：stop 恰好落在成功收尾期间时，
        二次取消不会把“已完成但没写库”的子代理留在 running。正常无取消时行为与改前一致。
        """
        await _persist_agent_state(
            agent_id, "done",
            _checkpoint_payload(handle, spec, "done") if handle.internal else None,
        )
        await _sync_task(self.session_id, task_id, "done", (out.text or "")[:300] or None,
                         agent_id=agent_id, token_usage=getattr(out, "tokens", 0) or 0)
        await self._after_terminal(handle, notify=True)

    async def _finish_paused(self, handle: "SubagentHandle", *, agent_id: int, task_id: int | None,
                             spec: dict, reason: str) -> None:
        """暂停：保存检查点（可续跑）。不通知唤醒——由主代理在用户“继续”时决定续跑。

        plan-20261030-subagent-resume-status：状态词统一为 paused。此前这里把事件状态写成
        failed（tasks 表没有 paused，只能落 failed），前端据此把「暂停可续跑」渲染成红色失败。
        """
        handle.status = "paused"
        handle.waiting = False
        handle.resumable = True
        handle.error = f"已暂停（{reason}），进度已保存，可续跑"
        await _persist_agent_state(agent_id, "paused", _checkpoint_payload(handle, spec, reason))
        await _sync_task(self.session_id, task_id, "failed", handle.error[:300], agent_id=agent_id)
        await _broadcast_subagent_failed(self.session_id, agent_id, handle.error, "paused")
        await self._after_terminal(handle, notify=False)
        logger.warning("[subagent] %s 已暂停（%s），检查点已保存", agent_id, reason)

    async def _finish_failed(self, handle: "SubagentHandle", *, agent_id: int, task_id: int | None,
                             spec: dict, error: str) -> None:
        """非瞬时失败（鉴权/模型不可用/确定性截断等）：终态失败，保留检查点供重试续跑。"""
        handle.status = "failed"
        handle.waiting = False
        handle.error = error
        handle.resumable = True
        await _persist_agent_state(agent_id, "failed", _checkpoint_payload(handle, spec, error))
        await _sync_task(self.session_id, task_id, "failed", f"{error[:200]}（进度已保存，可续跑）",
                         agent_id=agent_id)
        await _broadcast_subagent_failed(self.session_id, agent_id, error, "failed")
        await self._after_terminal(handle, notify=True)
        logger.info("[subagent] %s 完成 status=failed", agent_id)

    async def _finish_cancelled(self, handle: "SubagentHandle", *, agent_id: int, task_id: int | None) -> None:
        """用户显式取消：终态，清空检查点（不可续跑）。"""
        handle.status = "cancelled"
        handle.waiting = False
        handle.resumable = False
        handle.error = handle.error or "用户中断"
        await _persist_agent_state(agent_id, "cancelled", None)
        await _sync_task(self.session_id, task_id, "cancelled", "用户中断", agent_id=agent_id)
        await _broadcast_subagent_failed(self.session_id, agent_id, "用户中断", "cancelled")
        await self._after_terminal(handle, notify=False)

    async def _after_terminal(self, handle: "SubagentHandle", *, notify: bool) -> None:
        """子代理收尾：flush 本 turn 消息缓冲；notify=True 时入完成通知并唤醒主代理。"""
        try:
            from app.persistence.write_behind import write_behind
            await write_behind.get(self.session_id, handle.turn_id).flush()
        except Exception:
            logger.debug("[subagent] flush turn buffer failed agent=%s", handle.agent_id, exc_info=True)
        # plan-560-2311 B4：终态即清掉该子代理的待答复提问。四个终态（done/paused/failed/
        # cancelled）都走本函数。不清的话主代理还会在 send_to_subagent 里 resolve_question
        # 成功并得到「it resumes immediately」——实际已无等待方，指令静默丢失。
        try:
            from app.orchestration import subagent_comm

            subagent_comm.clear_agent(self.session_id, handle.agent_id)
        except Exception:  # noqa: BLE001 — 清理失败不能阻断收尾
            logger.debug("[subagent] 提问登记清理失败 agent=%s", handle.agent_id, exc_info=True)
        if notify and not handle.internal:
            self._enqueue_completion(handle)
            self.notify_finished(handle)

    async def _write_terminal_state(self, handle: "SubagentHandle", status: str, note: str) -> None:
        """plan-565-2323 G7：把已定的终态补写进库（幂等，不重复广播、不重复通知）。

        供两条自愈路径使用：cancel_all 取消之后、cancel 发现内存已是终态时。
        取消是终态且不可续跑（清掉检查点）；其它终态只补状态，避免把可续跑的进度清掉。
        """
        task_id = (handle.run_spec or {}).get("task_id")
        try:
            if status == "cancelled":
                await _persist_agent_state(handle.agent_id, "cancelled", None)
            else:
                await _persist_agent_status_only(handle.agent_id, status)
            # tasks 表没有 paused 状态：与 _finish_paused 同口径落 failed
            task_status = "failed" if status == "paused" else status
            await _sync_task(self.session_id, task_id, task_status, note, agent_id=handle.agent_id)
        except Exception:  # noqa: BLE001 — 自愈写库失败不能影响取消流程
            logger.warning("[subagent] 终态补写失败 agent=%s status=%s", handle.agent_id, status,
                           exc_info=True)

    async def cancel(self, agent_id: int) -> str:
        """取消单个仍在运行的子代理（v36 plan-321-1600 M3，对齐 ZCode 的 TaskCancel）。

        返回结果状态字符串（cancelled / not_running / not_found），供工具层转述给模型。
        """
        h = self._handles.get(agent_id)
        if h is None:
            return "not_found"
        if h.status != "running" or h.task is None or h.task.done():
            # plan-565-2323 G7：内存已是终态也补写一次库里的终态（幂等）——
            # 模型侧 cancel_subagent 因此能自愈“库里残留 running”的脏数据（重启后仍然转圈）。
            if h.status in ("done", "failed", "paused", "cancelled"):
                await self._write_terminal_state(h, h.status, (h.summary or h.error or "终态补写")[:300])
            return "not_running"
        # plan-91-394: 显式取消为终态（区别于主代理中断的暂停）
        h.cancel_requested = True
        h.task.cancel()
        await asyncio.gather(h.task, return_exceptions=True)
        h.status = "cancelled"
        h.error = h.error or "已取消"
        # plan-565-2323 G7：再补写一次（幂等）——驱动收尾若被二次取消打断，这里兜住库里的终态
        await self._write_terminal_state(h, "cancelled", "用户中断")
        return "cancelled"

    async def cancel_all(self) -> None:
        """取消并等待该会话所有尚未结束的子代理任务，并把终态写进库。

        plan-565-2323 G7：旧实现只改内存 status、从不落库——重启后 agents/tasks 仍是 running，
        会话永远显示「子任务运行中」且没有终止入口（事故主因之一）。
        """
        pending = [h.task for h in self._handles.values() if h.task is not None and not h.task.done()]
        for handle in self._handles.values():
            if handle.status == "running":
                # 显式取消（区别于 turn 收尾的暂停）：驱动循环据此落 cancelled 而不是 paused
                handle.cancel_requested = True
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for handle in self._handles.values():
            if handle.status != "running":
                continue
            # 僵尸 handle（task 早已 done 但状态停在 running）或收尾没写成：没人会再为它收尾，
            # 这里直接定终态并补写库，保证任何路径都不留下 running。
            handle.status = "cancelled"
            handle.waiting = False
            handle.resumable = False
            await self._write_terminal_state(handle, "cancelled", "用户中断")
            await _broadcast_subagent_failed(self.session_id, handle.agent_id, "用户中断", "cancelled")


async def _restore_tool_schemas(spec: dict, session_id: int | None = None) -> list[dict]:
    """plan-20261107-subagent-mode-tools：按执行模式重建，旧工具快照不再充当隐藏白名单。"""
    from app.orchestration.subagent_tools import available_subagent_tools, SUBAGENT_OWN_TOOLS

    async with async_session_factory() as db:
        schemas = await available_subagent_tools(db, readonly=spec.get("subagent_mode") == "readonly")
        if session_id is not None and spec.get("subagent_profile_name"):
            from app.persistence.models.message import Session
            from app.services.permission_profile_service import mcp_allowed_tools, resolve_tools

            session = await db.get(Session, session_id)
            mode = getattr(session, "permission_mode", None) or "agent"
            allowed = resolve_tools(mode, {schema["function"]["name"] for schema in schemas})
            mcp_allowed = mcp_allowed_tools(mode)
            schemas = [schema for schema in schemas
                       if ((mcp_allowed is None or name in mcp_allowed) if
                           (name := schema["function"]["name"]).startswith("mcp_")
                           else (allowed is None or name in allowed))]
    if spec.get("subagent_profile_name"):
        from app.orchestration.subagent_tools import restrict_member_tools

        schemas = restrict_member_tools(schemas, readonly=spec.get("subagent_mode") == "readonly",
                                        parent_tools=frozenset(spec.get("tool_names") or ()))
        if "request_write_scope" in (spec.get("tool_names") or ()):
            from app.orchestration.workflow.guard import REQUEST_SCOPE_SCHEMA

            schemas.append(REQUEST_SCOPE_SCHEMA)
    return [*schemas, *SUBAGENT_OWN_TOOLS]


async def _persist_agent_state(agent_id: int, status: str, checkpoint: dict | None) -> None:
    """落库子代理状态与检查点（写引擎单写线程）。失败仅记日志，不影响收尾。"""
    from app.persistence.models.agent import Agent as _AgentRow

    def _patch(s):
        row = s.get(_AgentRow, agent_id)
        if row is None:
            return
        row.status = status
        row.checkpoint_json = checkpoint
        s.commit()

    try:
        await run_write_locked(_patch, label=f"subagent.state.{agent_id}")
    except Exception:
        logger.warning("[subagent] 子代理状态落库失败 agent=%s status=%s", agent_id, status, exc_info=True)


async def _persist_agent_status_only(agent_id: int, status: str) -> None:
    """plan-565-2323 G7：只改 agents.status，不动检查点。

    补写已终态（done/failed/paused）时必须用它：_persist_agent_state 会把 checkpoint_json
    一并覆盖，而 paused/failed 的检查点是可续跑的唯一凭据，不能因一次幂等补写被清掉。
    """
    from app.persistence.models.agent import Agent as _AgentRow

    def _patch(s):
        row = s.get(_AgentRow, agent_id)
        if row is None:
            return
        row.status = status
        s.commit()

    try:
        await run_write_locked(_patch, label=f"subagent.status.{agent_id}")
    except Exception:
        logger.warning("[subagent] 子代理状态补写失败 agent=%s status=%s", agent_id, status,
                       exc_info=True)


async def _sync_task(session_id: int, task_id: int | None, status: str, note: str | None,
                     agent_id: int | None = None, token_usage: int | None = None) -> None:
    """独立会话同步子任务状态（子代理各自独立会话，避免与主代理交错提交）。"""
    if task_id is None:
        return
    async with async_session_factory() as s:
        await _sync_task_status(s, session_id, task_id, status, note,
                                agent_id=agent_id, token_usage=token_usage)


# 会话级 manager 注册表
_managers: dict[int, SubagentManager] = {}


def get_subagent_manager(session_id: int) -> SubagentManager:
    if session_id not in _managers:
        _managers[session_id] = SubagentManager(session_id)
    return _managers[session_id]


def peek_subagent_manager(session_id: int) -> SubagentManager | None:
    """只读获取（不创建）会话子代理管理器——REST 展示用（避免读接口凭空建条目）。"""
    return _managers.get(session_id)


def peek_all_managers() -> dict[int, SubagentManager]:
    """只读快照全部会话级管理器（plan-560-2311 B1）。

    返回浅拷贝：调用方可能需要在遍历中清理，直接暴露 `_managers` 会在遍历时撞上 RuntimeError。
    不创建任何条目——engine 的存活性判定用它，判定不能有副作用。
    """
    return dict(_managers)


def cleanup(session_id: int) -> None:
    _managers.pop(session_id, None)
    # plan-560-2311 B4：管理器销毁时清掉该会话残留的待答复提问——
    # 否则主代理后续的 send_to_subagent 会对一个已不存在的子代理“成功答复”（假唤醒）。
    try:
        from app.orchestration import subagent_comm

        subagent_comm.clear_session(session_id)
    except Exception:  # noqa: BLE001 — 清理失败不能阻断管理器销毁
        logger.debug("[subagent] 提问登记清理失败 session=%s", session_id, exc_info=True)


async def _broadcast_subagent_failed(session_id: int, agent_id: int, error: str, status: str) -> None:
    """plan-330-1648 M7: 子代理失败/取消事件广播。

    此前失败只写内存 handle 与任务表 note，主消息流卡片与右面板只剩一个红叉、看不到原因
    （用户反馈“子代理异常中断”）。现在显式广播，前端写入 subagentMeta[].error 并展示。
    """
    try:
        from app.orchestration.agent_events import broadcast
        await broadcast(session_id, {
            "event": "subagent.failed",
            "payload": {"agent_id": agent_id, "status": status, "error": (error or "")[:500]},
        })
    except Exception:
        logger.debug("[subagent] 失败事件广播失败(非阻塞)", exc_info=True)


async def _sync_task_status(db, session_id: int, task_id: int, status: str, note: str | None,
                            agent_id: int | None = None,
                            token_usage: int | None = None) -> None:
    """更新子任务状态并广播，前端任务面板据此实时刷新步骤与执行情况。

    先提交（子任务与主代理共享 session，创建任务的 flush 需随 commit 落库，
    否则前端 refreshTasks 通过 HTTP 查询时看不到新任务），再广播 task.updated。
    agent_id 传入时在终态（done/failed）附带 agent.completed 事件，
    前端消息流子代理卡片据此摘除转圈（此前仅靠 task.updated，探索期任务被置 running
    导致已完成卡片被 REST 回退成转圈）。
    """
    try:
        from app.orchestration.agent_events import broadcast
        from app.services import task_service
        # update_task_status 已经 WriteEngine 单写线程提交（无锁单写者），
        # 此处不再需要 async commit_with_retry（db 无未决写）。
        await task_service.update_task_status(db, task_id, status, note=note,
                                              token_usage=token_usage)
        await broadcast(session_id, {
            "event": "task.updated",
            "payload": {"task_id": task_id, "status": status, "note": note or ""},
        })
        if agent_id is not None and status in ("done", "failed", "cancelled"):
            await broadcast(session_id, {
                "event": "agent.completed",
                # plan-20261019-subagent-ghost: 显式标注这是子代理（主代理完成事件同样走
                # agent.completed），并带上会话 id 供前端做串会话防护。
                "payload": {"agent_id": agent_id, "kind": "sub",
                            "session_id": session_id, "status": status},
            })
    except Exception:
        logger.debug("[subagent] 子任务状态同步失败(非阻塞)", exc_info=True)
