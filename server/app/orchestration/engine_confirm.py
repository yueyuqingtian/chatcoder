"""已确认计划的执行和单步重试。"""
import asyncio
import logging
from sqlalchemy.ext.asyncio import AsyncSession
from app.orchestration.approval_policy import normalize_approval_mode
from app.core.enums import MsgType, SenderType
from app.orchestration.subagent_tools import apply_team_tools
from app.services import permission_profile_service as _pps_defaults

logger = logging.getLogger("app.orchestration.engine")


async def execute_confirmed_plan(db: AsyncSession, *, turn_id: int) -> dict:
    """v38 (plan-482): 用户确认方案文档后执行——清理分析阶段清单，按文档重建执行清单。

        docstring 注明）。核心改动：
   1. 不再读取任何 group/steps 记录——系统已不生成它们；
   2. 确认瞬间广播空 todo.updated，清掉规划阶段遗留的调研清单（目标流程第 4 步）；
   3. 把方案文档正文注入 instruction，要求主代理自行重建执行清单后逐步执行
      （目标流程第 5 步），每完成一步用 todo_write 标记。
   plan-1075: 注入 Plan History 历史未完结轮摘要（状态行+用户需求行，不含正文）
   ——多轮迭代中确认执行的方案应已由 AI 合并历史未完成项，执行阶段让模型
   仍能看到全集，发现遗漏时显式指出差异而非静默丢弃。
    """
    from .engine import (
        _cancel_events, _cleanup_manager_if_idle, _collect_plan_history, _flush_turn_buffer, _history_cutoff,
        _mailbox_pending, _maybe_run_checkpoint_gc, _not_replayed, _on_agent_report, _on_subagent_finished,
        _patch_task, _patch_turn, _pending_interrupts, _pending_wakeup_turns, _read_plan_document,
        _read_plan_document_exact, _resolve_workspace, _running_turn_session, _running_turns,
        _session_turn_enter, _session_turn_leave, _spawn_memory_extract, _stamp_plan_doc, _tool_states,
        _turn_managers, _wake_events, broadcast, broadcast_session_completed, broadcast_turn_updated,
        discard_injected_inputs, drain_injected_inputs, list_paused_workflows, list_pending_gates,
        list_resumable_subagents, load_team, message_service, project_service, rollback_service,
        run_agent_loop, session_service, task_service, turn_service, wake_event_for,
    )

    if turn_id in _running_turns:
        return {"ok": False, "error": "turn already running"}
    _running_turns.add(turn_id)
    cancel_event = _cancel_events.setdefault(turn_id, asyncio.Event())
    wake_event_for(turn_id)  # plan-474-2105：与 start_turn 同口径（邮箱打断信号）
    _session_id: int | None = None
    try:
        from sqlalchemy import select
        from app.persistence.models.agent import Agent
        from app.persistence.models.task import Task
        from app.orchestration.context_manager import build_main_context
        from app.orchestration.prompts import build_plan_exit_reminder
        from app.orchestration.subagent import get_subagent_manager
        from app.orchestration.tools.registry import tool_registry
        turn = await turn_service.get_turn(db, turn_id)
        if turn is None:
            return {"ok": False, "error": "turn not found"}
        _running_turn_session[turn_id] = turn.session_id
        session = await session_service.get_session(db, turn.session_id)
        _session_id = session.id if session else turn.session_id
        # v39: 会话运行计数（同 start_turn）——后台子代理终态据此判断是否空闲唤醒。
        # 紧跟 _session_id 赋值，保证 finally 的 leave 严格配对。
        _session_turn_enter(_session_id)
        _session_model_id = getattr(session, "model_id", None) if session else None
        project = await project_service.get_project(db, session.project_id) if session and session.project_id else None
        if session is None or project is None:
            return {"ok": False, "error": "session/project not found"}
        # plan-75-332 R5 修复：确认执行路径的权限模式必须**就地**计算——此前这里直接
        # 引用了 start_turn 的局部变量 `_approval_mode`，点击计划卡「确认执行」必抛
        # NameError: name '_approval_mode' is not defined（用户实测）。
        # 子代理按同一会话权限模式裁决，与 start_turn 口径保持一致。
        _approval_mode = normalize_approval_mode(getattr(session, "approval_mode", None))
        request_task = (await db.execute(
            select(Task).where(Task.turn_id == turn_id, Task.kind == "request").order_by(Task.id.asc()).limit(1)
        )).scalars().first()
        main_agent = (await db.execute(select(Agent).where(Agent.kind == "main").limit(1))).scalars().first()
        if main_agent is None:
            return {"ok": False, "error": "主代理未初始化"}
        workspace = _resolve_workspace(session, project)
        manager = get_subagent_manager(_session_id)
        # plan-330-1648 M4: 注册子代理 → 主代理的上报通道（report_to_leader）
        manager.set_leader_notify(
            lambda aid, msg, kind, _m=manager, _sid=_session_id, _tid=turn_id:
                _on_agent_report(_m, _sid, _tid, aid, msg, kind)
        )
        # v39: 后台子代理终态通道（同 start_turn）——turn 已结束时自动唤醒主代理
        manager.set_finish_notify(
            lambda _h, _m=manager, _sid=_session_id: _on_subagent_finished(_m, _sid, _h)
        )
        _turn_managers[turn_id] = manager
        manager.owner_active = True  # plan-91-394: 同上（wakeup 路径）
        # plan-166-767: confirm 执行路径与 start_turn 对齐——按有效模型解析多模态/窗口。
        effective_model_id = _session_model_id or main_agent.model_id
        _model_source = "session" if _session_model_id else "agent"
        logger.info(
            "[engine:confirm] turn=%s effective_model_id=%s source=%s",
            turn_id, effective_model_id, _model_source,
        )
        from app.persistence.models.model_reg import Model as _Model
        _sel_model = await db.get(_Model, effective_model_id) if effective_model_id else None
        _is_multimodal = bool(getattr(_sel_model, "is_multimodal", False)) if _sel_model else False
        await broadcast(_session_id, {"event": "turn.started", "payload": {"turn_id": turn_id, "session_id": _session_id}})
        if request_task:
            await _patch_task(request_task.id, status="running")

        # 目标流程第 4 步：确认执行即清空分析阶段的调研清单，
        # 主代理随后按方案文档重建执行清单（避免旧清单与新执行清单混杂）。
        await broadcast(session.id, {"event": "todo.updated", "payload": {
            "turn_id": turn_id, "todos": [], "persisted": False,
        }})

        # 用户原始请求（主代理上下文继承）——优先主请求任务，缺则最近 user 消息
        original_request = ""
        if request_task:
            original_request = f"{request_task.title or ''}\n{request_task.description or ''}".strip()
        if not original_request:
            try:
                from app.persistence.models.message import Message
                _ures = await db.execute(
                    select(Message).where(
                        Message.session_id == session.id,
                        Message.sender_type == "user",
                        Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
                    ).order_by(Message.id.desc()).limit(1)
                )
                _um = _ures.scalars().first()
                if _um and isinstance(_um.content, dict):
                    original_request = str(_um.content.get("text") or "")
            except Exception:
                original_request = ""

        # —— 主代理按文档自主执行 ——
        # plan-644: 优先按 turn 持久化路径精确读取（用户确认哪份就执行哪份，
        # 消除"确认旧方案却执行了 mtime 更新的新文档"竞态）；旧数据无路径时
        # 回退 mtime 最新逻辑。上限 12000 -> 16000（与 MAX_TOOL_OUTPUT_CHARS 对齐）。
        plan_doc = _read_plan_document_exact(workspace, getattr(turn, "plan_doc_path", None))
        if not plan_doc:
            plan_doc = _read_plan_document(workspace, session.id)[:16000]
        # plan-1075: 历史未完结轮摘要（状态行+用户需求行，不含正文；排除本 turn
        # ——其文档已全文注入）。失败非阻塞：拿不到就不注入，行为同旧版。
        _open_summary = ""
        try:
            _open_summary = await _collect_plan_history(
                db, session, workspace, summary_only=True, exclude_turn_id=turn_id,
            )
        except Exception:
            logger.debug("[engine:confirm] Plan History 摘要注入失败(非阻塞)", exc_info=True)
        _open_section = (
            "\n\n【历史未完结计划轮（Plan History 摘要）】\n" + _open_summary
            + "\n若发现上方方案文档未覆盖其中的历史未完成需求，在总结中明确指出差异，不要静默丢弃。"
            if _open_summary.strip() else ""
        )
        # 确认执行阶段按智能体模式运行，建议卡口径与 start_turn 一致
        from app.orchestration.tools.suggestion import suggestion_allowed as _sugg_allowed
        _suggestion_on_confirm = _sugg_allowed("agent", session)
        _legacy_child = getattr(session, "side_kind", None) == "sub"
        _team = await load_team(db, "agent", parent_models=(effective_model_id,),
                                allow_spawn=not _legacy_child)
        _replayed_upto = await _history_cutoff(db, session.id)
        bundle = await build_main_context(
            db, agent=main_agent, session=session, project=project, turn=turn,
            user_message=original_request,
            multimodal=_is_multimodal,
            suggestion_enabled=_suggestion_on_confirm,
            enable_subagents=False,
            team_notice=_team.notice(),
            effective_model_id=effective_model_id,
            # plan-91-394: 中断可续跑的子代理清单（用户说“继续”时主代理据此续跑，而非重新派发）
            paused_subagents=await list_resumable_subagents(session.id),
            paused_workflows=await list_paused_workflows(session.id),
            workflow_decisions=await list_pending_gates(session.id),
        )
        # plan-19-82 增强（对齐 ZCode PLAN_MODE_EXIT_REMINDER）：确认执行是本会话中
        # 上下文形态切换最剧烈的一刻——规划阶段的对话被整篇方案文档替换，叠加 16000
        # 字符方案文档与全英文系统提示，模型最容易在此处沿用英文惯性。因此在边界处
        # 显式声明"已退出规划、进入执行"并重申语言，而非仅依赖构建时的一次性锚。
        _exit_reminder = build_plan_exit_reminder(
            bundle.reply_language,
            source=bundle.reply_language_source,
        )
        if bundle.merge_developer_into_system:
            # plan-601-2495：ta3 下官方只有开头一条 system，中途提醒一律以
            # <system-reminder> 放进当轮 user 消息；并入 rules_anchor 后随下方
            # instruction 重写一起前置，避免落进 system 尾部偏离官方结构。
            if _exit_reminder:
                _wrapped = f"<system-reminder>\n{_exit_reminder}\n</system-reminder>"
                bundle.rules_anchor = (
                    f"{bundle.rules_anchor}\n\n{_wrapped}" if bundle.rules_anchor else _wrapped
                )
        else:
            bundle.developer_parts.append(_exit_reminder)
        # plan-549-2281：确认执行阶段也注入派发要求——方案文档里的「可并行」分组
        # 只有在这里被读到，执行指令若仍写死「串行推进」等于让计划白拆。
        # 复盘修复：注入前必须过「子代理开关 + 会话身份」两道门——开关关闭时工具已
        # 不下发，提示词必须同口径停止注入（旧 execute_parallel_subsession_hint 的
        # 开关判断在迁移时丢了）；历史挂靠子会话没有派发工具，同样不注入。
        bundle.instruction = (
            (bundle.rules_anchor + "\n\n" if bundle.rules_anchor else "")
            + "用户已确认以下方案文档，现在按它执行：\n\n"
            f"【方案文档】\n{plan_doc or '（文档读取失败，请依据用户原始请求执行）'}\n\n"
            "【执行要求】\n"
            "1. 先用 todo_write 按文档重建执行清单——分几步、每步粒度由你决定，"
            "以完整可交付的改动为界（一组相关改动一起完成；是否中途验证由你按风险与改动量判断，交付前再整体验证一次）；之前的调研清单已清空。\n"
            f"2. 按文档推进。{_team.notice()}\n"
            "3. 每完成一步立即用 todo_write 把该项标记为 completed、下一项标记为"
            " in_progress，不要事后批量补标。\n"
            "4. 执行中发现划分不合理时，先更新清单再继续。\n"
            "5. 完成后用一段话总结改动与验证结果。"
            + _open_section
        )
        main_tools = tool_registry.all_schemas(include_suggestion=_suggestion_on_confirm)
        try:
            from app.services.skill_service import get_agent_mcp_servers
            from app.orchestration.tools.mcp_wrapper import build_mcp_tools_for_agent
            mcp_servers = await get_agent_mcp_servers(db, main_agent)
            if mcp_servers:
                _mcp_tools = build_mcp_tools_for_agent(mcp_servers)
                for mt in _mcp_tools:
                    if not tool_registry.get(mt.name):
                        main_tools.append(mt.function_schema())
                        tool_registry.register(mt)
        except Exception:
            logger.warning("[engine] 确认执行路径 MCP 工具加载失败(非阻塞)", exc_info=True)
        main_tools = apply_team_tools(main_tools, _team, manage_existing=not _legacy_child)
        # 确认执行的是计划文档（计划模式产出），不属于工作流执行模式，因此不下发工作流工具
        mgr = get_subagent_manager(session.id)
        _turn_managers[turn_id] = mgr
        mgr.owner_active = True  # plan-91-394: 主代理 turn 存活期间允许子代理保活等待恢复
        out = await run_agent_loop(
            db, session_id=session.id, turn_id=turn_id,
            agent=main_agent, context_messages=bundle.to_messages(),
            tool_schemas=main_tools, workspace=workspace,
            cancel_event=cancel_event,
            task_id=request_task.id if request_task else None,
            model_id=effective_model_id,
            multimodal=_is_multimodal,
            # plan-19-82: 压缩摘要/checkpoint 文案跟随本轮回复语言
            reply_language=bundle.reply_language,
            reply_language_source=bundle.reply_language_source,
            subagent_context={
                "manager": mgr, "session": session, "project": project,
                "cancel_event": cancel_event,
                "main_task_id": request_task.id if request_task else None,
                "model_id": effective_model_id,
                # plan-330-1648: 确认执行阶段主代理已是执行语义（非 plan/readonly），
                # 子代理按类型锁定模式；无 turn 级思考档位 → 回落全局默认。
                # plan-75-332: 旧值 default 改名 agent（确认执行阶段就是智能体模式）。
                "permission_mode": "agent",
                "approval_mode": _approval_mode,
                "team": _team,
                "parent_tools": frozenset(item["function"]["name"] for item in main_tools),
                "reasoning_effort": None,
            },
            # 与 start_turn 同口径：确认执行期间同样要把注入消息（用户追加 / 子会话提问与汇报）和子代理完成通知
            # 交给主代理。此前这里没有注入通道，这些消息在本轮里永远读不到；等待类工具也依赖它来让出等待。
            injected_inputs_provider=lambda: (
                _not_replayed(drain_injected_inputs(turn_id), _replayed_upto)
                + _mailbox_pending(session.id, _replayed_upto)
                + [{"content": _note, "source": "subagent"} for _note in mgr.drain_completions()]
            ),
        )

        # —— 收尾：状态与产物 ——
        summary = out.text or ""
        _is_cancel2 = cancel_event.is_set() or out.kind in ("cancelled", "interrupted")
        if _is_cancel2:
            # plan-365-1790: 与主路径同口径留痕（方案确认后的执行分支）。
            logger.warning(
                "[turn.finalize] turn=%s 判为中断(confirm 分支) cancel_event=%s out.kind=%s out.error=%s",
                turn_id, cancel_event.is_set(), out.kind, (out.error or "")[:200],
            )
        final_status = (
            "interrupted" if _is_cancel2
            else "completed" if out.kind == "message" else "failed"
        )
        # v45: 失败原因必须可见（与主路径同口径）
        _fail_reason2 = ((out.error or "").strip() or summary.strip()
                         or "任务执行失败，未返回具体原因")[:500]
        # plan-20261019-toolcard-v2：收尾对账（同主路径）
        await rollback_service.reconcile_turn_writes(
            db, session_id=_session_id, turn_id=turn_id, workspace=workspace)
        await turn_service.update_turn_status(
            db, turn_id, final_status,
            summary=(summary[:500] or _fail_reason2) if final_status != "interrupted" else (summary[:500] or "用户中断"),
            completed=True,
        )
        # plan-644: 执行成功 -> 计划生命周期收口 done；失败/中断保持 confirmed
        # （已确认但未完成，其中未完成需求由后续轮次的 Plan History 继承）。
        if out.kind == "message":
            await _patch_turn(turn_id, plan_status="done")
            _stamp_plan_doc(workspace, getattr(turn, "plan_doc_path", None), "done")
        if request_task is not None:
            await _patch_task(request_task.id, status=(
                "cancelled" if final_status == "interrupted" else (
                    "done" if out.kind == "message" else "failed")))
            if out.kind == "message" and out.artifact_ids:
                await task_service.attach_artifacts(db, request_task.id, out.artifact_ids)
        await _flush_turn_buffer(_session_id, turn_id)
        await db.commit()
        # v0.3.1: 使用提前缓存的标量 _session_id/_session_model_id，禁止在 commit 之后点 session.id
        await broadcast_turn_updated(_session_id, turn_id, final_status)
        # v45: 失败单独事件 turn.failed 并携带原因（此前与中断共用 turn.interrupted，
        # 前端按"用户停止"静默处理 → 用户看不到报错）。
        await broadcast(_session_id, {
            "event": ("turn.failed" if final_status == "failed"
                      else "turn.completed" if final_status == "completed"
                      else "turn.interrupted"),
            "payload": {"turn_id": turn_id, "status": final_status, "summary": summary,
                        "error": _fail_reason2 if final_status == "failed" else None,
                        "artifact_ids": out.artifact_ids, "session_id": _session_id},
        })
        # plan-549-2281：子会话能力已下线，不再「子会话按计划执行完毕 → 回报主代理」
        if request_task is not None:
            await broadcast(_session_id, {"event": "task.updated", "payload": {
                "task_id": request_task.id, "status": request_task.status}})
        if out.kind == "message" and (summary or (request_task.title if request_task else "")):
            await _spawn_memory_extract(
                db,
                session_id=_session_id,
                turn_id=turn_id,
                prompt=(request_task.title if request_task else "") or "",
                summary=summary or "",
                model_id=_session_model_id,
            )
        # plan_restore_after_turn 粘性机制已移除：确认执行后的权限模式保持到手动切换
        return {"ok": True, "kind": out.kind, "summary": summary}
    except Exception as exc:
        final_status = "failed"  # plan-91-394: 异常结束视为出错，收尾时子代理暂停保存检查点
        logger.exception("确认后执行失败 turn=%s", turn_id)
        try:
            await db.rollback()
            await _flush_turn_buffer(_session_id, turn_id)
            await turn_service.update_turn_status(db, turn_id, "failed", summary=str(exc)[:500], completed=True)
            # v45: 异常路径同样要可见——补错误消息 + turn.failed 事件，杜绝静默终止。
            try:
                await message_service.create_message(
                    db, session_id=_session_id or 0, turn_id=turn_id, thread_id=None,
                    sender_type=SenderType.AGENT.value, sender_id=main_agent.id,
                    msg_type=MsgType.ERROR.value,
                    content={"text": f"执行异常: {str(exc)[:200]}", "agent_name": main_agent.name},
                    buffered=True,
                )
                await _flush_turn_buffer(_session_id, turn_id)
            except Exception:
                logger.debug("[engine] 确认执行异常提示写入失败(非阻塞)", exc_info=True)
            await db.commit()
            await broadcast_turn_updated(_session_id or 0, turn_id, "failed")
            await broadcast(_session_id or 0, {
                "event": "turn.failed",
                "payload": {"turn_id": turn_id, "status": "failed", "summary": "",
                            "error": f"执行异常: {str(exc)[:200]}", "artifact_ids": [],
                            "session_id": _session_id or 0},
            })
        except Exception:
            pass
        return {"ok": False, "error": str(exc)}
    finally:
        # plan-562-2318 H1：同上——待启动登记必须随轮次收尾摘除
        _pending_wakeup_turns.pop(turn_id, None)
        _running_turns.discard(turn_id)
        _running_turn_session.pop(turn_id, None)
        _cancel_events.pop(turn_id, None)
        # plan-474-2105：打断通道随 turn 收尾一并释放，避免陈旧信号误打断下一轮
        _wake_events.pop(turn_id, None)
        _pending_interrupts.pop(turn_id, None)
        _tool_states.pop(turn_id, None)
        _turn_managers.pop(turn_id, None)
        # plan-547: 取走残留注入项（防内存泄漏；值本身无人消费，不接返回值）
        discard_injected_inputs(turn_id)
        # plan-549-2281：persist_dropped_inputs 兜底随子会话下线一并移除（已无写入点，见上方收尾路径注释）
        _session_turn_leave(_session_id)
        # plan-330-1648 M7: 同上——有后台子代理时保活 manager
        from app.orchestration.subagent import peek_subagent_manager
        _mgr_final = peek_subagent_manager(_session_id or 0)
        # plan-91-394: 子代理只在主代理中断/出错结束时自动停止（进度保存为可续跑）；
        # 正常结束仅暂停保活等待中的子代理，正常运行者照常完成并唤醒主代理。
        if _mgr_final is not None:
            _mgr_final.pause_for_turn_end(
                interrupted=locals().get("final_status", "completed") != "completed")
        _cleanup_manager_if_idle(_session_id or 0, _mgr_final)
        if _session_id:
            # v39: 同 start_turn——携带 subagent_pending 供前端保持等待子代理态
            _pending_sub = 0
            if _mgr_final is not None:
                try:
                    _pending_sub = int(_mgr_final.pending_count())
                except Exception:
                    _pending_sub = 0
            try:
                await broadcast_session_completed(_session_id, db, subagent_pending=_pending_sub)
            except Exception:
                pass
        try:
            await _maybe_run_checkpoint_gc(db, locals().get("workspace"))
        except Exception:
            pass


async def retry_failed_step(db: AsyncSession, *, turn_id: int, task_id: int) -> dict:
    """重试单个失败/已取消的步骤：重新 spawn 子代理执行该步（路由在后台任务中调用）。"""
    from .engine import (
        _patch_task, _resolve_workspace, broadcast, build_subagent_context, get_subagent_manager, load_team,
        project_service, resume_subagent, session_service, settings, task_service, tool_registry,
        turn_service,
    )

    from sqlalchemy import select
    from app.persistence.models.agent import Agent
    from app.persistence.models.task import Task
    step = await db.get(Task, task_id)
    if step is None or step.turn_id != turn_id or step.kind != "step":
        return {"ok": False, "error": "step not found"}
    if step.status not in ("failed", "cancelled"):
        return {"ok": False, "error": "step not retryable"}
    turn = await turn_service.get_turn(db, turn_id)
    if turn is None:
        return {"ok": False, "error": "turn not found"}
    session = await session_service.get_session(db, turn.session_id)
    project = await project_service.get_project(db, session.project_id) if session and session.project_id else None
    if session is None or project is None:
        return {"ok": False, "error": "session/project not found"}
    main_agent = (await db.execute(select(Agent).where(Agent.kind == "main").limit(1))).scalars().first()
    if main_agent is None:
        return {"ok": False, "error": "主代理未初始化"}
    workspace = _resolve_workspace(session, project)
    manager = get_subagent_manager(session.id)
    # plan-91-394: 该步骤子代理保有检查点（中断/暂停）→ 原地续跑，保留已完成进度；不新建子代理
    source = await db.get(Agent, step.agent_id) if step.agent_id else None
    parent_mode = getattr(session, "permission_mode", None) or "agent"
    readonly_only = _pps_defaults.is_readonly_like(parent_mode)
    if step.agent_id:
        _rstate, _rdetail = await resume_subagent(
            session.id, int(step.agent_id), turn_id=turn_id, cancel_event=asyncio.Event(), readonly_only=readonly_only,
        )
        if _rstate == "already_running":
            return {"ok": False, "error": "此步骤正在运行"}
        if _rstate == "resumed":
            _rhandle = manager.get(int(step.agent_id))
            await broadcast(session.id, {"event": "task.updated", "payload": {"task_id": step.id, "status": "running"}})
            if _rhandle and _rhandle.task:
                await _rhandle.task
            _rok = bool(_rhandle and _rhandle.status == "done")
            if _rok and _rhandle.artifact_ids:
                await task_service.attach_artifacts(db, step.id, _rhandle.artifact_ids)
            step = await task_service.get_task(db, task_id)
            await broadcast(session.id, {"event": "task.updated", "payload": {
                "task_id": step.id, "status": step.status, "note": step.note or ""}})
            return {"ok": _rok, "status": step.status}
    effective_model_id = session.model_id or main_agent.model_id
    # plan-20261123-agent-team：重试是新派发时仍需遵循会话权限和团队分工。
    from app.orchestration.subagent_tools import (
        SUBAGENT_OWN_TOOLS, available_subagent_tools, restrict_member_tools,
    )

    team = await load_team(db, parent_mode, parent_models=(effective_model_id,),
                           allow_spawn=getattr(session, "side_kind", None) != "sub")
    member_mode = "readonly" if getattr(source, "subagent_mode", None) == "readonly" else "agent"
    profile_id = getattr(source, "subagent_profile_id", None)
    member = team.select(profile_id, member_mode)
    if member is None:
        return {"ok": False, "error": "当前团队分工或会话权限不允许重新派发此步骤"}
    if manager.pending_count() >= settings.max_concurrent_subagents:
        return {"ok": False, "error": "团队并发已满，请等待已有成员完成"}
    effective_model_id, effort, model_fallback = team.model_for(member, effective_model_id, None)
    readonly = member.mode == "readonly"
    role = "explore" if readonly else "coder"
    permitted = _pps_defaults.resolve_tools(parent_mode, {tool.name for tool in tool_registry.all()})
    tool_schemas = restrict_member_tools(await available_subagent_tools(db, readonly=readonly),
                                         readonly=readonly, parent_tools=permitted)
    if readonly and not tool_schemas:
        return {"ok": False, "error": "当前会话没有可分配的代码读取工具"}
    tool_schemas.extend(SUBAGENT_OWN_TOOLS)
    cancel_event = asyncio.Event()
    sub_agent = Agent(
        kind="sub", name=step.title[:40], model_id=effective_model_id,
        session_id=session.id, turn_id=turn_id, parent_agent_id=main_agent.id,
        subagent_mode=member.mode, subagent_role=role,
        subagent_profile_name=member.name, subagent_profile_id=member.id, status="running",
    )
    # 子代理创建 + step 状态（写引擎单写线程，一次事务返回创建后的 Agent id）
    from app.persistence.database import run_write_locked

    def _persist_agent(s):
        from app.persistence.models.agent import Agent as _Agent
        from app.persistence.models.task import Task as _Task
        st = s.get(_Task, task_id)
        if st is None or st.status not in ("failed", "cancelled"):
            return None
        sa = _Agent(
            kind="sub", name=step.title[:40], model_id=effective_model_id,
            session_id=session.id, turn_id=turn_id, parent_agent_id=main_agent.id,
            subagent_mode=member.mode, subagent_role=role,
            subagent_profile_name=member.name, subagent_profile_id=member.id, status="running",
        )
        s.add(sa)
        s.flush()
        aid = sa.id
        st.agent_id = aid
        st.status = "running"
        st.note = None
        s.commit()
        return aid

    agent_id = await run_write_locked(_persist_agent, label="subagent.retry.create")
    if agent_id is None:
        return {"ok": False, "error": "该步骤已由另一请求接手"}
    step = await task_service.get_task(db, task_id)  # async 只读对象（保持后续 step 属性读取）
    sub_agent.id = agent_id
    await broadcast(session.id, {"event": "task.updated", "payload": {"task_id": step.id, "status": "running"}})
    handoff = step.description or step.title
    if model_fallback:
        handoff += "\n成员模型不可用，已跟随会话。"
    # v19: 重试步骤同样继承用户原始请求
    original_request = ""
    try:
        from app.persistence.models.message import Message
        _ures = await db.execute(
            select(Message).where(
                Message.session_id == session.id,
                Message.sender_type == "user",
                Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
            ).order_by(Message.id.desc()).limit(1)
        )
        _um = _ures.scalars().first()
        if _um and isinstance(_um.content, dict):
            original_request = str(_um.content.get("text") or "")
    except Exception:
        original_request = ""
    context = await build_subagent_context(
        db, agent=sub_agent, session=session, project=project, task=step,
        handoff_summary=handoff,
        original_request=original_request,
        member=member,
    )
    handle_id = manager.spawn(
        db, agent=sub_agent, turn_id=turn_id, task=step,
        handoff_summary=handoff,
        context_bundle=context, tool_schemas=tool_schemas,
        workspace=workspace, cancel_event=cancel_event,
        # plan-330-1648 M1: 计划步骤子代理 = 可写执行（按自身语义锁定，不继承主代理当时的模式）
        subagent_mode=member.mode,
        reasoning_effort=effort,
    )
    # v19: 重试也广播子代理启动事件
    await broadcast(session.id, {
        "event": "agent.started",
        "payload": {"agent_id": sub_agent.id, "kind": "sub",
                    "name": sub_agent.name, "turn_id": turn_id,
                    "task_id": step.id,
                    "subagent_mode": member.mode, "subagent_role": role,
                    "subagent_profile_name": member.name},
    })
    handle = manager.get(handle_id)
    if handle and handle.task:
        await handle.task
    ok = bool(handle and handle.status == "done")
    if ok:
        if handle.artifact_ids:
            await task_service.attach_artifacts(db, step.id, handle.artifact_ids)
        await _patch_task(step.id, status="done",
                          note=(handle.summary or "")[:300] or None)
    else:
        await _patch_task(step.id, status="failed",
                          note=(handle.error if handle else "子代理未返回结果")[:500])
    step = await task_service.get_task(db, task_id)
    await broadcast(session.id, {"event": "task.updated", "payload": {
        "task_id": step.id, "status": step.status, "note": step.note or ""}})
    return {"ok": ok, "status": step.status}
