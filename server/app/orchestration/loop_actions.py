"""工具组调度、边界检查、单步收束。"""
import asyncio
import json
import logging
import uuid
from app.core.enums import MsgType, SenderType
from app.models.schemas import ChatMessage
from app.orchestration.tools import ToolResult
from app.orchestration.workflow.tools import WORKFLOW_TOOL_NAMES
from .loop_frame import AgentOutput, LoopScope, LoopState
from .loop_action import apply_tool_result

logger = logging.getLogger("app.orchestration.agent_loop")


async def dispatch_step(scope: LoopScope, state: LoopState, step: int,
                        response) -> AgentOutput | bool:
    """按服务端身份与既有策略派发；中断返回最终结果，建议卡已收束时返回 True。"""
    from .agent_loop import (
        _PARALLEL_TOOL_LIMIT, _append_aborted_tool_calls, _deny_tool_for_identity, _emit_agent_msg,
        _parallel_batches, _present_tool_output, _run_parallel_batch, _run_report_to_leader,
        _run_subagent_tool, message_service, read_cache_for, run_workflow_tool,
    )

    # v1.3: 有工具调用且有文本内容时，先提交文本消息再提交工具调用
    # 否则前端 streamingBuffers 被 tool_call 的 message.created 清空后，
    # 文本内容永久丢失（后端没提交，前端也读不到）
    if response.content:
        await _emit_agent_msg(scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                              agent_id=scope.agent_id, agent_name=scope.agent_name,
                              msg_type=MsgType.TEXT,
                              content={"text": response.content, "agent_name": scope.agent_name})
    state.messages.append(ChatMessage(
        role="assistant", content=response.content,
        tool_calls=response.tool_calls,
        # v1.2: thinking 模式网关要求工具调用回合的历史 assistant 回传
        # reasoning_content（模型本步产生的思考），否则下一轮调用 400
        reasoning_content=response.thinking or None,
        thinking_blocks=response.thinking_blocks,
    ))
    # plan-20261019-suggestion-flow：本步的建议工具是否成功（收束判定用，见 for 循环之后）
    _suggestion_ok_this_step = False
    # plan-522-2209：先把本步切成可并行批次——连续「并发安全且确定免审」的调用为一批。
    # 只读工具之间没有共享可变状态，逐个 await 只会白等磁盘 / 网络往返；一旦遇到
    # 写盘、命令、审批、子会话等调用立即形成屏障，副作用调用之间仍严格按序。
    _par_batch_of: dict[int, list[int]] = {}
    # 并行批内每个调用预先分配 call_key：执行与提交两段必须用同一个键，
    # 否则前端会把一次调用拆成两张卡（调用与结果对不上）。
    _par_callkeys: dict[int, str] = {}
    for _b in _parallel_batches(
        response.tool_calls,
        approval_mode=scope.approval_mode,
        permission_mode=scope.permission_mode,
        workspace=scope.workspace,
        is_subagent=scope.is_subagent,
        is_subsession=scope.is_subsession,
    ):
        if scope.member_tool_names is not None and any(
            tc.get("name") not in scope.member_tool_names
            for tc in (response.tool_calls[index] for index in _b)
        ):
            continue
        for _i in _b:
            _par_batch_of[_i] = _b
            _par_callkeys[_i] = "tc_" + uuid.uuid4().hex[:12]
    # 已并行执行的结果（按调用序号）与已启动的批次；提交仍在下面按序进行
    _par_results: dict[int, tuple[ToolResult, int]] = {}
    _par_started: set[int] = set()
    # plan-522-2209：工作流节点的工具调用会读写节点相关状态（台账、
    # 写入基线、读取索引），且 agent 是 ORM 对象——并发访问其关联字段
    # 可能触发懒加载异常。这类场景一律不并行，走原串行路径。
    if getattr(scope.agent, "workflow_node_id", None) is not None:
        _par_batch_of.clear()
        _par_callkeys.clear()
    for _idx, tc in enumerate(response.tool_calls):
        # v6.4: 工具执行前检查中断信号
        if scope.cancel_event and scope.cancel_event.is_set():
            logger.warning("[agent] turn=%s 工具执行前检测到中断信号，退出循环", scope.turn_id)
            # plan-522-2209：本步 assistant 消息已带上全部 tool_calls，直接返回会
            # 留下「有 tool_call 无 tool_result」的孤儿，下一次请求会被网关拒绝——
            # 还没提交的调用必须补结果；已并行跑完的用真实结果，未启动的补「中止」。
            await _append_aborted_tool_calls(
                scope.db, list(response.tool_calls), start_index=_idx,
                session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                agent_id=scope.agent_id, agent_name=scope.agent_name,
                messages=state.messages, done_results=_par_results,
                callkeys=_par_callkeys,
            )
            return AgentOutput(kind="cancelled", error="任务被用户中断")
        tool_name = tc.get("name", "")
        args = tc.get("arguments", {}) or {}
        call_key = _par_callkeys.get(_idx) or ("tc_" + uuid.uuid4().hex[:12])

        # plan-522-2209：本调用属于并行批时，第一次遇到它就把整批一次性并发跑完
        # （上限 4 路），结果按调用序号存表；下面每次提交仍按模型返回顺序串行进行。
        _par_res: tuple[ToolResult, int] | None = _par_results.get(_idx)
        _par_batch = _par_batch_of.get(_idx)
        if _par_batch is not None and _idx not in _par_started:
            _par_started.update(_par_batch)
            _par_done, _par_injected = await _run_parallel_batch(
                [(_j, response.tool_calls[_j], _par_callkeys[_j]) for _j in _par_batch],
                step=step, workspace=scope.workspace, session_id=scope.session_id,
                turn_id=scope.turn_id, agent_id=scope.agent_id, agent_name=scope.agent_name,
                agent=scope.agent, permission_mode=scope.permission_mode,
                approval_mode=scope.approval_mode, sandbox_mode=scope.sandbox_mode, workspace_read_only=scope.workspace_read_only,
                reasoning_effort=scope.reasoning_effort, model_name=scope.tool_model_name,
                cancel_event=scope.cancel_event,
                read_cache=read_cache_for(scope.session_id, lambda: state.messages),
                is_subagent=scope.is_subagent,
                is_subsession=scope.is_subsession,
                subagent_title=scope.caller_task_title,
            )
            _par_results.update(_par_done)
            # 钩子注入文本按批内顺序并入：钩子仍在工具执行前生效，语义与串行一致
            for _inj_text in _par_injected:
                state.hints.pending_reminders.append(f"[钩子提示词]\n{_inj_text}")
            _par_res = _par_results.get(_idx)
            logger.info(
                "[agent] turn=%s step=%s 并行执行 %d 个只读工具调用（上限 %d 路）",
                scope.turn_id, step, len(_par_batch), _PARALLEL_TOOL_LIMIT,
            )

        # plan-474-2105：身份二次防御——命中即拒绝并把错误作为工具结果回给模型，
        # 不进入任何执行分支（子会话问用户 / 子会话再建子会话 / 子代理再派子代理）。
        _identity_err = _deny_tool_for_identity(
            tool_name,
            # plan-20261213-5：协作成员有独立的用户回答入口，仍禁止再派发子代理。
            is_subsession=scope.is_subsession and not (scope.room_member and tool_name == "ask_user_question"),
            is_subagent=scope.is_subagent,
        )
        if scope.member_tool_names is not None and tool_name not in scope.member_tool_names:
            _identity_err = "Error: 当前智能体的执行模式或会话权限未授予此工具。"
        if scope.team is not None and tool_name in (
            "spawn_subagent", "collect_results", "subagent_inspect", "cancel_subagent",
            "send_to_subagent", "resume_subagent",
        ) and tool_name not in scope.subagent_context.get("parent_tools", ()):
            _identity_err = "Error: 本轮未授权此团队工具。"
        if _identity_err:
            logger.warning(
                "[agent] 身份拦截 tool=%s session=%s subsession=%s subagent=%s",
                tool_name, scope.session_id, scope.is_subsession, scope.is_subagent,
            )
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_CALL.value,
                content={"tool": tool_name, "args": args, "call_key": call_key,
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_RESULT.value,
                content={"tool": tool_name, "call_key": call_key,
                         "ok": False, "output": "", "error": _identity_err,
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            state.messages.append(ChatMessage(
                role="tool", content=_identity_err,
                name=tool_name, tool_call_id=tc.get("id", ""),
            ))
            continue

        # plan-474-2105：邮箱打断事件——每步一个，terminal_exec 命中后据此转后台
        _detach_event = asyncio.Event()

        # v2.2 (对齐 zcode 3.14): 重复调用签名检测——连续 ≥2 步同工具同参数
        # 注入提醒（对齐 buildRepeatedToolCallReminderBody），防死循环空转。
        try:
            _sig = tool_name + "|" + json.dumps(args, ensure_ascii=False, sort_keys=True, default=str)
            # 只统计“紧邻”的重复：中间夹了别的调用即重新计数（此前是累计，误伤间隔较远的正常复用）
            if _sig == state.tools.last_sig:
                _sig_count = state.tools.call_sigs.get(_sig, 0) + 1
            else:
                _sig_count = 1
                state.tools.call_sigs = {}
            state.tools.call_sigs[_sig] = _sig_count
            state.tools.last_sig = _sig
            if _sig_count >= 2:
                state.hints.pending_reminders.append(
                    f"[重复调用提醒] 你已连续 {_sig_count} 次调用 {tool_name} "
                    "且参数完全相同，但结果未推动任务进展。"
                    "请停止重复，改用其他方法：检查文件是否存在、换用不同工具或参数、"
                    "或总结当前发现并询问用户。"
                )
                logger.warning(
                    "[agent] turn=%s step=%s 重复调用提醒: %s x%d",
                    scope.turn_id, step, tool_name, _sig_count,
                )
        except Exception:
            pass

        # ── 子代理工具（主代理专用）──
        if scope.subagent_context and tool_name in (
            "spawn_subagent", "collect_results", "subagent_inspect", "cancel_subagent",
            "send_to_subagent", "resume_subagent",
        ):
            # v21: 子代理工具消息持久化 —— 此前子代理交互（spawn/collect）从不落库，
            # 停止任务后重建上下文时找不到任何子代理记录，主代理会重新 spawn 重复执行。
            # plan-330-1648 M5-a（用户反馈问题1：卡片位置错乱）：TOOL_CALL 必须在
            # **工具执行前**落库并排空（write-behind 屏障）——保证 message.created
            # 广播先于子代理启动的 agent.started 事件。否则前端先拿到启动事件、却还没
            # 对应调用消息，卡片只能走“未落位兑底槽位”渲染（固定挂在折叠容器末尾），
            # 表现为“子代理卡片显示在 AI 文本上方”。
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_CALL.value,
                content={"tool": tool_name, "args": args, "call_key": tc.get("id", ""),
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            try:
                from app.persistence.write_behind import write_behind as _wb
                await _wb.get(scope.session_id, scope.turn_id).flush()
            except Exception:
                logger.debug("[agent] 子代理调用消息落库屏障失败(非阻塞)", exc_info=True)
            dispatch = _run_subagent_tool(
                scope.db, tool_name=tool_name, args=args,
                session_id=scope.session_id, turn_id=scope.turn_id,
                agent=scope.agent, workspace=scope.workspace,
                subagent_context=scope.subagent_context,
                # v0.3.1: 传入缓存值——主 db 会话 rollback 后 agent 对象过期，
                # 直接读 agent.model_id/agent.id 会抛 MissingGreenlet
                agent_model_id=scope.agent_model_id,
                parent_agent_id=scope.agent_id,
            )
            if tool_name == "spawn_subagent" and scope.team is not None:
                async with scope.subagent_context["manager"].dispatch_lock:
                    tool_output = await dispatch
            else:
                tool_output = await dispatch
            tool_output = _present_tool_output(tool_output, tool_name=tool_name, session_id=scope.session_id, call_key=tc.get("id", ""))
            state.messages.append(ChatMessage(
                role="tool", content=tool_output,
                name=tool_name, tool_call_id=tc.get("id", ""),
            ))
            # plan-20261022-subagent-dispatch-fail：ok 记录真实成败——并发闸门拒绝、
            # 校验不过等错误输出此前一律标成 ok=True，前端卡片因此无法区分
            # 「子代理真在跑」与「派发已被拒绝」，被拒的调用会永远显示「执行中」。
            _sub_ok = not str(tool_output or "").lstrip().startswith("Error")
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_RESULT.value,
                content={"tool": tool_name, "call_key": tc.get("id", ""),
                         "ok": _sub_ok, "output": tool_output,
                         "error": "" if _sub_ok else str(tool_output or "")[:300],
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            state.tools.executed = True
            continue

        # ── 工作流工具（主代理专用，设计 §5.8）：与子代理工具同一特判通道 ──
        if scope.subagent_context and tool_name in WORKFLOW_TOOL_NAMES:
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_CALL.value,
                content={"tool": tool_name, "args": args, "call_key": tc.get("id", ""),
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            tool_output = await run_workflow_tool(
                tool_name, args,
                session_id=scope.session_id, turn_id=scope.turn_id, workspace=scope.workspace,
                readonly_only=scope.permission_mode in ("readonly", "plan"),
            )
            tool_output = _present_tool_output(tool_output, tool_name=tool_name, session_id=scope.session_id, call_key=tc.get("id", ""))
            state.messages.append(ChatMessage(
                role="tool", content=tool_output,
                name=tool_name, tool_call_id=tc.get("id", ""),
            ))
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_RESULT.value,
                content={"tool": tool_name, "call_key": tc.get("id", ""),
                         "ok": True, "output": tool_output,
                         "error": "", "agent_name": scope.agent_name},
                buffered=True,
            )
            state.tools.executed = True
            continue

        # ── plan-330-1648 M4: 子代理 → 主代理上报/提问（不走 executor）──
        if scope.subagent_comm and tool_name == "report_to_leader":
            tool_output = await _run_report_to_leader(
                scope.subagent_comm, args,
                session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                agent_id=scope.agent_id, agent_name=scope.agent_name, db=scope.db,
            )
            tool_output = _present_tool_output(tool_output, tool_name=tool_name, session_id=scope.session_id, call_key=tc.get("id", ""))
            state.messages.append(ChatMessage(
                role="tool", content=tool_output,
                name=tool_name, tool_call_id=tc.get("id", ""),
            ))
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_CALL.value,
                content={"tool": tool_name, "args": args, "call_key": tc.get("id", ""),
                         "agent_name": scope.agent_name},
                buffered=True,
            )
            await message_service.create_message(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
                sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
                msg_type=MsgType.TOOL_RESULT.value,
                content={"tool": tool_name, "call_key": tc.get("id", ""),
                         "ok": True, "output": tool_output,
                         "error": "", "agent_name": scope.agent_name},
                buffered=True,
            )
            state.tools.executed = True
            continue

        _suggestion_ok_this_step = await apply_tool_result(
            scope, state, step, tc=tc, tool_name=tool_name, args=args, call_key=call_key,
            _par_res=_par_res, _detach_event=_detach_event,
            _suggestion_ok_this_step=_suggestion_ok_this_step,
        )
    # plan-20261019-suggestion-flow：汇报与建议卡连续展示——本步正文（汇报）已随本步落库，
    # 且本步只调用了建议工具并成功时直接收束 turn：不再让模型多走一步
    # （否则会多出「已调用工具 + 思考 + 一段重复收尾语」，还把前面的汇报当成过程折叠）。
    # 后台子代理仍在跑时不收束（需继续等待它们）；正文为空时也不收束，留给下一步补汇报。
    # 只对主代理生效，且不绕过收尾前的两道纠偏：规划模式必须写 ai/ 计划文档、
    # GUI 操作路线沉淀提醒——这两道只在「无工具调用的收工步」才会触发，提前 break 会整个跳过。
    if (_suggestion_ok_this_step and scope.agent_kind == "main" and scope.permission_mode != "plan"
            and not state.tools.route_guard.has_pending_reminder()
            and (response.content or "").strip()
            and all(tc.get("name", "") in ("suggest_next_task", "SuggestNextTask")
                    for tc in response.tool_calls)):
        _mgr_now = (scope.subagent_context or {}).get("manager")
        try:
            _bg_pending = int(_mgr_now.pending_count()) if _mgr_now is not None else 0
        except Exception:
            _bg_pending = 0
        if _bg_pending == 0:
            logger.info("[agent] turn=%s 建议卡已生成，收束本轮（汇报已落库）", scope.turn_id)
            state.final_text = response.content or ""
            return True
    return False
