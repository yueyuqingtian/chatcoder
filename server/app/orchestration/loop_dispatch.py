"""团队工具和协作任务调度。"""
import logging
import re
import time
from sqlalchemy import select
from app.core.enums import MsgType, SenderType
from app.orchestration.workflow.tools import WORKFLOW_TOOL_NAMES

logger = logging.getLogger("app.orchestration.agent_loop")


async def _run_subagent_tool(db, *, tool_name, args, session_id, turn_id, agent, workspace,
                             subagent_context, agent_model_id: int | None = None,
                             parent_agent_id: int | None = None) -> str:
    """spawn_subagent / collect_results / subagent_inspect 工具实现。

    返回给模型的文本结果。
    """
    from .agent_loop import (
        _INSPECT_PAYLOAD_CHARS, _as_bool, _has_injected_inputs, _mode_kind, _running_subagents_note,
        _subagent_concurrency_rejection, _subagent_context_snapshot, message_service,
        resolve_operator_effort, settings, task_service,
    )

    import json as _json

    if tool_name == "collect_results":
        manager = subagent_context.get("manager")
        if manager is None:
            return "No subagents were spawned in this turn."
        # v36 (plan-321-1600 M3): agent_id 精确查询单个子代理（对齐 ZCode TaskQuery）
        _only: int | None = None
        if args.get("agent_id") is not None:
            try:
                _only = int(args.get("agent_id"))
            except (TypeError, ValueError):
                return "Error: agent_id must be an integer."
        try:
            _report_offset = max(0, int(args.get("report_offset") or 0))
        except (TypeError, ValueError):
            _report_offset = 0
        # plan-248-1258 M6: wait=true 时阻塞等待子代理完成（替代反复轮询空转）。
        # plan-20261027-panel-tab 同批修正：等待对象必须与返回对象一致——
        # 旧判据一律看全局 pending_count()，带 agent_id 时若该 agent 仍在跑而全局 pending 为 0
        # （其它 handle 已收尾/被清理），就不会进入阻塞分支，紧接着 :4525 又返回「still running」，
        # 表现正是用户反馈的「说要阻塞等待、却立刻返回」。带 agent_id 时按该 agent 判断，
        # 无 agent_id 时保持「等全部」的旧语义。

        def _still_pending() -> bool:
            if _only is not None:
                target = manager.get(_only)
                # 与 pending_count 同口径：状态停在 running 但 task 已经结束（收尾异常）不算在跑，
                # 否则会为一个没有人在推进的 handle 空等到总时长上限。
                return target is not None and target.status == "running" and (
                    target.task is None or not target.task.done()
                )
            return manager.pending_count() > 0

        _wait_note = ""
        if _as_bool(args.get("wait")) and _still_pending():
            # 分段等待而不是 wait_all 一等到底：期间有新消息（子代理提问 / 用户追加 / 子会话汇报）就让出，
            # 否则正在等答复的后台子代理与这里互相等，直到各自超时。
            #
            # plan-560-2311 B5：这是一次真正的「等待」，必须登记工具运行态——子代理 P0 提问
            # 触发的 `engine.request_interrupt` 在无运行态时会落进 `_pending_interrupts`，
            # 随后同一 step 的下一个 `terminal_exec` 经 `claim_pending_interrupt` 把打断兑现到
            # 自己头上（前台命令被莫名转后台）；同时循环内要能感知用户停止，否则取消后
            # 还要空转到 `subagent_wait` 超时。
            from app.orchestration.engine import (
                claim_pending_interrupt as _claim_pending_interrupt,
                clear_tool_state as _clear_tool_state,
                set_tool_state as _set_tool_state,
                wake_event_for as _wake_event_for,
            )

            _wait_event = _wake_event_for(turn_id)
            _wait_cancel = subagent_context.get("cancel_event")
            # 与主执行分支同口径：先清残留信号再登记运行态，否则上一个工具留下的 set 状态
            # 会让本次等待刚进入就判定为「收到新消息」直接让出（消息本身仍在注入队列里）。
            if _wait_event.is_set():
                _wait_event.clear()
            _set_tool_state(turn_id, tool="collect_results", interruptible="abort",
                            detail="等待后台子代理结束")
            try:
                # plan-565-2323 G16：这里等的是「子代理跑完」，不是「人回答」——必须遵守总时长
                # 上限（`subagent_wait_timeout_s`），与 `_await_background_subagents` 同口径。
                # 旧实现只有「用户停止 / 收到新消息」两个出口，子代理因外部原因长期不结束时
                # 主代理会无限阻塞在同一次工具调用里（turn 永不结束、停止按钮之外无法脱身）。
                # 0/负数 = 不限制，与配置注释保持一致。
                _wait_deadline = float(getattr(settings, "subagent_wait_timeout_s", 0.0) or 0.0)
                _wait_started = time.monotonic()
                while _still_pending():
                    # 用户点了停止：立即结束等待（子代理已由 cancel_turn / cancel_all 取消）
                    if _wait_cancel is not None and _wait_cancel.is_set():
                        _wait_note = (
                            "[已停止等待] 本轮已收到停止信号，不再阻塞等后台子代理。\n\n"
                        )
                        break
                    # 邮箱打断：这条消息已在注入队列里，让出后下一次 LLM 调用前就能读到
                    if _wait_event.is_set():
                        _wait_event.clear()
                        _wait_note = (
                            "[已让出等待] 等待期间收到新的消息，先处理它；仍在运行的子代理不受影响，"
                            "需要时再调用本工具并带上 wait=true。\n\n"
                        )
                        break
                    if _has_injected_inputs(turn_id, urgent_only=True):
                        _wait_note = (
                            "[已让出等待] 等待期间收到新的消息，先处理它；仍在运行的子代理不受影响，"
                            "需要时再调用本工具并带上 wait=true。\n\n"
                        )
                        break
                    if _wait_deadline > 0 and (time.monotonic() - _wait_started) >= _wait_deadline:
                        # 到上限不是失败：已在跑的继续跑，完成时走唤醒通道送达
                        _wait_note = (
                            f"[已停止等待] 已等待 {int(_wait_deadline)} 秒仍未结束，"
                            "剩余子代理完成时会自动通知你；需要时可再调用本工具。\n\n"
                        )
                        break
                    await manager.wait_one(timeout=0.5)
            finally:
                _clear_tool_state(turn_id)
                # 本次等待自己吸收掉的延后打断请求要一并清掉：留着会让下一个工具误以为自己该让出
                _claim_pending_interrupt(turn_id)
        if _only is not None:
            h = manager.get(_only)
            if h is None:
                known = ", ".join(f"#{i}" for i in manager.agent_ids()) or "(none)"
                return f"No subagent with id {_only}. Known subagents: {known}."
            if h.status == "running":
                return f"subagent#{_only} is still running — {h.task_title or '(untitled)'}."
            # v36 (plan-321-1600 M3): 主代理已读到该结果 → claim，避免随后又收到重复推送
            manager.claim_notification(_only)
            results = [r for r in manager.results() if r["agent_id"] == _only]
        else:
            results = manager.results()
            # v36: 全量读取同样视为已读（对齐 ZCode claim 语义）
            for _r in results:
                manager.claim_notification(int(_r["agent_id"]))
        if not results:
            pending = manager.pending_count()
            return f"{_wait_note}No subagents have finished yet ({pending} still running)."
        blocks: list[str] = []
        for r in results:
            status = "completed" if r["status"] == "done" else "failed"
            head = f"### subagent#{r['agent_id']} [{status}]"
            if r.get("title"):
                head += f" — {r['title']}"
            body_lines = [head]
            detail = (r.get("findings") or r.get("summary") or r.get("error") or "").strip()
            if detail:
                # plan-156-620：结论不再静默截到 4000 字——单个子代理按 report_offset 分段给全文，
                # 汇总多个时先给开头，并写明总字数与续读方式（与子会话同一口径）
                from app.orchestration.subsession_report import (
                    REPORT_PAGE_CHARS, REPORT_PREVIEW_CHARS, page_of, paging_hint, tool_ref,
                )
                _offset = _report_offset if _only is not None else 0
                _page = page_of(detail, _offset, REPORT_PAGE_CHARS if _only is not None else REPORT_PREVIEW_CHARS)
                body_lines.append(_page.text + paging_hint(
                    _page, tool_ref("collect_results", agent_id=r["agent_id"], report_offset="{offset}"),
                ))
            if r.get("error") and r.get("summary"):
                body_lines.append(f"Error: {r['error'][:300]}")
            if r.get("files_touched"):
                body_lines.append("Files touched: " + ", ".join(r["files_touched"][:30]))
            # v36 (plan-321-1600 M1): 汇报闭环信息（验证/验收）透传给主代理
            if r.get("verification"):
                body_lines.append("Verification:\n" + "\n".join(f"- {x}" for x in r["verification"][:10]))
            if r.get("acceptance"):
                body_lines.append("Acceptance:\n" + "\n".join(f"- {x}" for x in r["acceptance"][:10]))
            if r.get("risks"):
                body_lines.append("Risks/blockers:\n" + "\n".join(f"- {x}" for x in r["risks"][:10]))
            blocks.append("\n".join(body_lines))
        tail = ""
        if manager.pending_count():
            # 提示里的工具名与参数键必须跟随当前供应商：ta3 会话里这个工具叫 TaskQuery、按 taskId 定位，
            # 写死 collect_results(agent_id=…) 会让模型去调一个它从未见过的名字。
            from app.orchestration.output_paging import tool_ref as _tool_ref

            _query_name = _tool_ref("collect_results").split("(", 1)[0]
            _id_key = "taskId" if _query_name == "TaskQuery" else "agent_id"
            tail = (
                f"\n\n({manager.pending_count()} subagents still running — "
                f"call {_query_name}({_id_key}=N, wait=true) to block until they finish)"
            )
        return _wait_note + "Subagent results:\n\n" + "\n\n".join(blocks) + tail

    if tool_name == "subagent_inspect":
        # plan-248-1258 M6: 主代理按需查看子代理上下文/轨迹/结果
        manager = subagent_context.get("manager")
        if manager is None:
            return "No subagents were spawned in this turn."
        try:
            aid = int(args.get("agent_id"))
        except (TypeError, ValueError):
            return "Error: agent_id is required (integer)."
        section = str(args.get("section") or "all").lower()
        if section not in ("all", "context", "transcript", "result"):
            section = "all"
        data = manager.inspect(aid, section)
        if data is None:
            known = ", ".join(f"#{i}" for i in manager.agent_ids()) or "(none)"
            return f"No subagent with id {aid}. Known subagents: {known}."
        _full_payload = _json.dumps(data, ensure_ascii=False, indent=2)
        _payload = _full_payload[:_INSPECT_PAYLOAD_CHARS]
        if len(_full_payload) > _INSPECT_PAYLOAD_CHARS:
            from app.orchestration.output_paging import tool_ref as _tool_ref
            # plan-156-620：不再静默截断——写明截断与取全文的方式（结论走 collect_results 分段读取）
            _payload += (
                f"\n…（诊断信息共 {len(_full_payload)} 字，以上为前 {_INSPECT_PAYLOAD_CHARS} 字；"
                f"子代理结论全文请用 {_tool_ref('collect_results', agent_id=aid, report_offset=0)} 分段读取）"
            )
        # plan-64-291: running 状态追加等待期纪律尾注——上一轮实测正是在此触点失守
        # （inspect 看到 running 后转而自己动手做子代理的任务，最终重复劳动、双倍消耗）。
        if str(data.get("status")) == "running":
            _payload += (
                "\n\n[等待期纪律] 该子代理仍在运行——不要自己动手做它的任务（重复劳动会双倍"
                "消耗 token 与时间）；需要它的结论请调用 collect_results(wait=true) 阻塞等待；"
                "subagent_inspect 只用于查看上下文/轨迹，不要用它反复轮询。"
            )
        return "Subagent inspection:\n" + _payload

    if tool_name == "cancel_subagent":
        # v36 (plan-321-1600 M3): 取消单个仍在运行的子代理（对齐 ZCode TaskCancel）。
        manager = subagent_context.get("manager")
        if manager is None:
            return "No subagents were spawned in this turn."
        try:
            _cid = int(args.get("agent_id"))
        except (TypeError, ValueError):
            return "Error: agent_id is required (integer)."
        state = await manager.cancel(_cid)
        if state == "not_found":
            known = ", ".join(f"#{i}" for i in manager.agent_ids()) or "(none)"
            return f"No subagent with id {_cid}. Known subagents: {known}."
        if state == "not_running":
            return f"subagent#{_cid} is not running (already finished or cancelled) — nothing to cancel."
        return f"subagent#{_cid} cancelled."

    if tool_name == "send_to_subagent":
        # plan-330-1648 M4: 主代理 → 运行中子代理的指令通道（改写任务，不打断执行）
        manager = subagent_context.get("manager")
        if manager is None:
            return "No subagents were spawned in this turn."
        try:
            _said = int(args.get("agent_id"))
        except (TypeError, ValueError):
            return "Error: agent_id is required (integer)."
        _smsg = str(args.get("message") or "").strip()
        if not _smsg:
            return "Error: message is required."
        # plan-549-2281：若该子代理正在等一条提问答复，先直接唤醒它——旧实现先 push 再
        # 靠子代理侧自取 inbox，答复与「普通指令」语义混在一起，容易错配或多等一轮。
        from app.orchestration import subagent_comm

        # plan-560-2311 B4：答复前先核验子代理**仍在运行**。旧实现只看登记表就 resolve，
        # 子代理已结束（或登记已过期）时会给模型回一句「it resumes immediately」的假成功，
        # 指令与答复双双丢失。终态清理已在 subagent._after_terminal 补上，这里是数据面兜底。
        _target = manager.get(_said)
        _target_alive = (
            _target is not None and _target.status == "running"
            and _target.task is not None and not _target.task.done()
        )
        _qid = subagent_comm.pending_question_of(session_id, _said)
        if _qid and not _target_alive:
            # 残留登记：丢弃它，下面走 push_agent_input 给出明确的「不在运行」失败
            subagent_comm.discard_question(_qid)
            _qid = None
        if _qid and subagent_comm.resolve_question(_qid, _smsg):
            return (
                f"Reply delivered to subagent#{_said} (question_id={_qid}); it resumes immediately "
                "with this answer and continues its work."
            )
        if not manager.push_agent_input(_said, _smsg):
            _known = ", ".join(f"#{i}" for i in manager.agent_ids()) or "(none)"
            return (
                f"subagent#{_said} is not running (finished or cancelled) — cannot deliver the "
                f"instruction. Known subagents: {_known}."
            )
        return (
            f"Instruction delivered to subagent#{_said}; it is injected into its context before "
            "its next model call."
        )

    if tool_name == "resume_subagent":
        # plan-91-394: 续跑中断/暂停的子代理——保留已完成进度，不新建子代理从头来
        try:
            _rid = int(args.get("agent_id"))
        except (TypeError, ValueError):
            return "Error: agent_id is required (integer)."
        from app.orchestration.subagent import resume_subagent as _resume_subagent
        # 只读/计划模式下不得借续跑恢复可写子代理（沿用原运行模式）
        # plan-560-2311 C1：改走判定档——原实现连 normalize_execution_mode 都没调，
        # 自定义 kind=readonly/plan 模式因此可直接续跑恢复出可写子代理。
        _rstate, _rdetail = await _resume_subagent(
            session_id, _rid, turn_id=turn_id,
            cancel_event=subagent_context.get("cancel_event"),
            readonly_only=_mode_kind(subagent_context.get("permission_mode")) in ("readonly", "plan"),
        )
        if _rstate == "resumed":
            return (
                f"subagent#{_rid} resumed from its checkpoint ({_rdetail}). Completed steps are kept — "
                "do NOT re-dispatch it. Its completion report is pushed back to you automatically; "
                "use collect_results(wait=true) if you need to block for it."
            )
        if _rstate == "already_running":
            return f"subagent#{_rid} is already running — nothing to resume."
        if _rstate == "not_found":
            return f"No resumable subagent with id {_rid} in this session."
        return f"subagent#{_rid} cannot be resumed: {_rdetail}"

    if tool_name == "spawn_subagent":
        manager = subagent_context.get("manager")
        project = subagent_context.get("project")
        session = subagent_context.get("session")
        cancel_event = subagent_context.get("cancel_event")
        main_task_id = subagent_context.get("main_task_id")
        # v12: 兜底解析主任务（步骤载体）——context 缺失时按 turn 查最早的任务记录，
        # 保证子代理任务 parent_task_id 始终指向真实的主任务（而非退化用 turn_id）。
        if not main_task_id:
            from app.persistence.models.task import Task
            mt_res = await db.execute(
                select(Task).where(
                    Task.session_id == session_id,
                    Task.turn_id == turn_id,
                ).order_by(Task.id.asc()).limit(1)
            )
            mt = mt_res.scalars().first()
            main_task_id = mt.id if mt else None
        if manager is None or project is None:
            return "Error: subagent manager unavailable"

        task_title = str(args.get("task_title", ""))[:200]
        task_desc = str(args.get("task_description", ""))[:4000]
        acceptance = str(args.get("acceptance_criteria", ""))[:500]
        # plan-549-2281：执行模式显式化。子代理只有两种模式——readonly（只读调研/审阅）
        # 与 agent（可写可执行）。`mode` 是正式入口，`explore` 保留为兼容别名
        # （旧会话历史与 ta3 侧 subagent_type 还原都还产它）。
        # 目标：让「实现」也能被合法委派，消除旧提示词「implementation is never delegated」
        # 与实际工具面（explore=false 可写）的自相矛盾。
        # 解析抽到 resolve_subagent_readonly（守护测试直接测它，不再手工复刻等价实现）。
        # plan-560-2311 C1：`_pm` 取**判定档**（按 kind 归一）而非原始模式名——此前拿原始名
        # 与 ("readonly","plan") 做等值比较，自定义 kind=readonly/plan 模式两者都不等，
        # 护栏被整体跳过。会话里存的模式名不变，只在判定处归一。
        _pm = _mode_kind(subagent_context.get("permission_mode"))
        _is_operator = str(args.get("purpose") or "").strip().lower() == "operator"
        team = subagent_context.get("team")
        legacy_operator = _is_operator and team is None
        if team is None:
            from app.orchestration.agent_team import load_team

            team = await load_team(db, _pm, parent_models=(subagent_context.get("model_id") or agent_model_id,))
        requested_mode = args.get("mode")
        if requested_mode is None and "explore" in args:
            requested_mode = "readonly" if _as_bool(args["explore"]) else "agent"
        if requested_mode not in (None, "readonly", "agent"):
            return "Error: 执行模式必须是 readonly 或 agent。"
        if _is_operator and (requested_mode == "readonly"
                             or legacy_operator and not settings.operator_subagent_enabled):
            return "Error: 当前设置不允许委派界面操作，请由主代理完成。"
        profile_id = args.get("profile_id")
        # plan-20261126-subagent-profile-id：模型有时会把编号加引号，仍应按同一编号校验成员与权限。
        if isinstance(profile_id, str):
            profile_id = profile_id.strip()
            # 档案主键是 BIGINT，限制位数可避免解析超长无效参数。
            if re.fullmatch(r"[0-9]{1,19}", profile_id):
                profile_id = int(profile_id)
        if profile_id is not None and (type(profile_id) is not int or profile_id <= 0):
            return "Error: profile_id 请填写工具列表中可用成员的正整数编号，使用内置成员时可省略。"
        if _is_operator:
            requested_mode = "agent"
        member = team.select(profile_id, requested_mode)
        if member is None:
            return "Error: 当前分工、成员状态或会话权限不允许此派发，请由主代理完成对应工作。"
        _sub_mode = member.mode
        explore = _sub_mode == "readonly"
        _sub_role = "operator" if legacy_operator else ("explore" if explore else "coder")
        write_scope: tuple[str, ...] = ()
        validation_resources: tuple[str, ...] = ()
        if not explore:
            from app.orchestration.subagent import SubagentManager
            from app.orchestration.workflow.conflicts import normalize_scope

            raw_scope = args.get("write_scope") or []
            raw_resources = args.get("validation_resources") or []
            if (not isinstance(raw_scope, list) or len(raw_scope) > 40
                    or any(not isinstance(item, str) or not normalize_scope(item) for item in raw_scope)):
                return "Error: 写入范围应为工作区内的相对路径。"
            if (not isinstance(raw_resources, list) or len(raw_resources) > 20
                    or any(not isinstance(item, str) or not item.strip() for item in raw_resources)):
                return "Error: 验证资源应为非空名称。"
            write_scope = tuple(normalize_scope(item) for item in raw_scope)
            validation_resources = tuple(item.strip().casefold()[:200] for item in raw_resources)
            if isinstance(manager, SubagentManager):
                conflict = manager.dispatch_conflict(write_scope, validation_resources)
                if conflict:
                    return f"Error: {conflict}"
        if not task_title:
            return "Error: task_title is required"

        # v36 (plan-321-1600 M1): 防无用功——同一会话内同名子任务已存在时提示拦截。
        # 语义为“提醒”而非硬失败：不抛异常、不终结 turn，主代理可据提醒改为
        # collect_results 取结果，或换一个更具体的 task_title（合法并行拆分场景不受影响）。
        _dup = manager.duplicate_of(task_title)
        if _dup is not None:
            return (
                f"Error: a subagent for this exact subtask is already dispatched "
                f"(#{_dup.agent_id} [{_dup.status}] — {task_title}). "
                "Do NOT dispatch duplicates: call collect_results (wait=true) to gather its result, "
                "or use a more specific task_title if this is genuinely a different subtask."
            )

        # plan-474-2105 / plan-20261022-subagent-reject-fast：只保留「单会话并发」一道闸门——
        # 本轮不限累计总量（每轮派发总量上限已废弃）。并发已满时**立即拒绝**：
        # 原实现先排队等 60 秒再拒绝，主代理在等待期拿不到任何进度，用户只看到一张卡住的
        # 卡片，最终仍然是失败——等待没有收益，只是把「并发满」延后一分钟才告诉主代理。
        # 拒绝路径不创建 Agent / Task，也不占用任何名额。
        _max_conc = max(1, min(30, int(getattr(settings, "max_concurrent_subagents", 4) or 4)))
        _running = manager.pending_count()
        if _running >= _max_conc:
            logger.info(
                "[subagent.gate] session=%s running=%s/%s result=rejected tool=%s",
                session_id, _running, _max_conc, tool_name,
            )
            return _subagent_concurrency_rejection(
                _running, _max_conc, _running_subagents_note(manager),
            )
        logger.info(
            "[subagent.gate] session=%s running=%s/%s result=pass tool=%s",
            session_id, _running, _max_conc, tool_name,
        )

        # 创建子代理 Agent + Task（写引擎单写线程一次事务：Agent 创建 → Task 创建 →
        # 立即提交；返回 agent_id/task_id 供后续 thread_id=sub_agent.id 等 id 链使用）。
        from app.core.enums import AgentKind
        from app.persistence.database import run_write_locked

        _spawn_model_id, _spawn_effort, model_fallback = team.model_for(
            member, subagent_context.get("model_id") or agent_model_id,
            subagent_context.get("reasoning_effort"),
        )
        if legacy_operator:
            levels = team.models.get(_spawn_model_id, (True, ()))[1]
            desired = resolve_operator_effort(settings.operator_subagent_effort, list(levels))
            if desired in levels:
                _spawn_effort = desired
        # plan-330-1648 M7: 子代理 token 预算（0/负数 = 不限）
        _sub_budget = int(getattr(settings, "subagent_token_budget", 0) or 0) or None

        # plan-568-2333：子代理工具面必须在**写库之前**定稿并校验。排在 Agent/Task 创建之后
        # 就只能在事后告警——agent 行、task 行、并发名额都已占用，用户看到的是「跑着但永远没结果」。
        # plan-20261107-subagent-mode-tools：解析不出只读工具集时直接拒绝派发。
        from app.orchestration.subagent_tools import (
            SUBAGENT_OWN_TOOLS, available_subagent_tools, restrict_member_tools,
        )
        sub_tools = restrict_member_tools(await available_subagent_tools(db, readonly=explore),
                                          readonly=explore,
                                          parent_tools=subagent_context.get("parent_tools"))
        if explore and not sub_tools:
            return "Error: 当前会话没有可分配的代码读取工具，请由主代理完成调查。"
        own_names = {item["function"]["name"] for item in sub_tools}
        sub_tools.extend(item for item in SUBAGENT_OWN_TOOLS if item["function"]["name"] not in own_names)

        def _persist_spawn(s):
            from app.persistence.models.agent import Agent as _Agent
            from app.persistence.models.task import Task as _Task
            # plan-565-2323 G9：派发即写 status="running"。此前不赋值、落到模型默认 "idle"，
            # agents 行的状态对「子代理是否还在跑」失去意义，启动 reconcile 也无从按 agent 维度收尾。
            sa = _Agent(kind=AgentKind.SUB.value, name=task_title[:40],
                        model_id=_spawn_model_id,
                        session_id=session_id,
                        turn_id=turn_id, parent_agent_id=parent_agent_id,
                        subagent_mode=_sub_mode, subagent_role=_sub_role,
                        subagent_profile_id=member.id, subagent_profile_name=member.name, status="running")
            s.add(sa)
            s.flush()
            aid = sa.id
            task_row = _Task(
                session_id=session_id, turn_id=turn_id,
                title=task_title, description=task_desc,
                acceptance_criteria=acceptance, agent_id=aid,
                parent_task_id=main_task_id or turn_id, priority=1,
                kind="step", status="pending",
            )
            s.add(task_row)
            s.flush()
            tid = task_row.id
            s.commit()
            return aid, tid

        _agent_id, task_id = await run_write_locked(_persist_spawn, label="subagent.spawn")
        from app.persistence.models.agent import Agent
        # v36 修复：展示对象补上 model_id（与落库行一致）——此前漏设，
        # subagent.spawn 里的 getattr(agent, "model_id") 恒为 None，
        # 子代理固定报「模型不可用(None)」无法执行（用户反馈：子代理调用必失败）。
        sub_agent = Agent(kind=AgentKind.SUB.value, id=_agent_id,
                          name=task_title[:40], model_id=_spawn_model_id,
                          subagent_mode=_sub_mode, subagent_role=_sub_role,
                          subagent_profile_id=member.id, subagent_profile_name=member.name)  # 展示对象（id 已定，供 thread_id 链）
        task = await task_service.get_task(db, task_id)  # async 只读对象（后续仅读属性）
        # v10: 子任务创建后立即提交（写引擎内已提交）并广播
        from app.orchestration.agent_events import broadcast
        try:
            await broadcast(session_id, {
                "event": "task.updated",
                "payload": {"task_id": task_id, "status": "pending", "note": (task_desc or "")[:200]},
            })
        except Exception:
            logger.warning("[agent] 子任务创建提交/广播失败(非阻塞)", exc_info=True)

        # v23: 主 AI 下发的任务消息落库到子代理线程（thread_id=sub_agent.id）并广播，
        # 右侧子代理面板首条即"任务从哪来"（此前 handoff 仅注入上下文 developer 消息，
        # 不落库，子代理预览看不到主 AI 下发的任务内容）。
        try:
            await message_service.create_message(
                db, session_id=session_id, turn_id=turn_id, thread_id=sub_agent.id,
                sender_type=SenderType.USER.value, msg_type=MsgType.TEXT.value,
                content={"text": (f"{task_title}\n\n{task_desc}" + (
                    "\n\n成员模型不可用，已跟随会话。" if model_fallback else ""
                )).strip()},
            )
        except Exception:
            logger.warning("[agent] 子代理任务消息落库失败(非阻塞)", exc_info=True)

        # 构建子代理上下文（v19: 注入用户原始请求 + 主会话摘要，修复继承断裂）
        from app.orchestration.context_manager import build_subagent_context
        _orig_req = ""
        try:
            from app.persistence.models.message import Message
            _ures = await db.execute(
                select(Message).where(
                    Message.session_id == session_id,
                    Message.sender_type == "user",
                    Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
                ).order_by(Message.id.desc()).limit(1)
            )
            _um = _ures.scalars().first()
            if _um and isinstance(_um.content, dict):
                _orig_req = str(_um.content.get("text") or "")
        except Exception:
            _orig_req = ""
        bundle = await build_subagent_context(
            db, agent=sub_agent, session=session, project=project, task=task,
            handoff_summary=task_desc,
            original_request=_orig_req,
            member=member,
            # plan-598-2482：对齐官方 SubAgent 的 inherit_context 参数
            inherit_context=bool(args.get("inherit_context", False)),
        )
        # plan-568-2333：工具面已在派发前（写库之前）定稿并校验，此处不再重复计算。
        # plan-549-2281 双保险：工作流工具不在 tool_registry 里，子代理原本就拿不到；
        # 自定义权限模式可能包含工作流工具，这里再按名字维持子代理边界。
        _wf_names = set(WORKFLOW_TOOL_NAMES)
        sub_tools = [
            s for s in sub_tools
            if (s.get("function") or {}).get("name") not in _wf_names
        ]

        from app.orchestration.subagent import get_subagent_manager
        mgr = manager or get_subagent_manager(session_id)
        # v20: explore 子代理旧版在这里同步等待拿结论；plan-541-2264 删除该分支后，
        # 只读与可写子代理走**同一条**后台派发路径（派发即返回，结论由完成报告推回），
        # 因此 agent.started 广播、pending 计数等公共动作只在下面这一处执行。
        sub_agent_id = mgr.spawn(
            db, agent=sub_agent, turn_id=turn_id, task=task,
            handoff_summary=task_desc, context_bundle=bundle,
            tool_schemas=sub_tools, workspace=workspace,
            cancel_event=cancel_event,
            token_budget=_sub_budget,
            task_title=task_title, task_description=task_desc,
            context_snapshot=_subagent_context_snapshot(subagent_context, _orig_req),
            reasoning_effort=_spawn_effort,
            subagent_mode=_sub_mode,
            write_scope=write_scope,
            validation_resources=validation_resources,
        )
        await broadcast(session.id, {
            "event": "agent.started",
            "payload": {"agent_id": sub_agent_id, "kind": "sub",
                        "name": sub_agent.name, "turn_id": turn_id,
                        "subagent_mode": _sub_mode, "subagent_role": _sub_role,
                        "subagent_profile_name": member.name},
        })
        # v43: 派发即同步前端子代理计数——此前 subagent.pending 只在完成时广播，
        # 运行期前端计数为 0（会话卡不转圈、兜底等待行不出现）。
        try:
            await broadcast(session.id, {
                "event": "subagent.pending",
                "payload": {"session_id": session.id, "pending": int(mgr.pending_count())},
            })
        except Exception:
            logger.debug("[agent] 子代理 pending 广播失败(非阻塞)", exc_info=True)
        return (
            f"Subagent #{sub_agent_id} dispatched in the background for task: {task_title}. "
            f"[运行参数] mode={_sub_mode} model=#{_spawn_model_id} "
            f"effort={_spawn_effort or 'default'}. "
            + ("成员模型不可用，已跟随会话。 " if model_fallback else "")
            +
            # plan-549-2281（复盘）：并发额度必须**每次派发都回报**——
            # 此前上限与占用只在「已满被拒」时第一次出现，模型派发前毫无信息，
            # 只能按「一次发多条」的建议一路派到撞墙为止。这里的数字是刚派完的实时值。
            f"[并发额度] 上限 {_max_conc}｜当前在跑 {_running + 1}｜剩余 {max(0, _max_conc - _running - 1)}。"
            "剩余为 0 时不要再派发，先 collect_results(wait=true) 收取结果或自己接着做。"
            "It runs in an isolated context; its completion report is pushed back to you automatically. "
            "## Waiting discipline — while it runs: do NOT do its task yourself (duplicating a running "
            "subagent's work costs tokens and time twice over); take only NON-overlapping work; if none "
            "is left, call collect_results(wait=true) to block until it finishes, or end your turn."
        )

    return "Error: unknown subagent tool"
