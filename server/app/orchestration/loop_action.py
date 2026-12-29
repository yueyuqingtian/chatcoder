"""单次调用的操作上下文、执行和变更回执。"""
import asyncio
import logging
import time
from app.core.enums import MsgType, SenderType
from app.models.schemas import ChatMessage
from app.orchestration.tools import ToolContext
from .loop_frame import LoopScope, LoopState

logger = logging.getLogger("app.orchestration.agent_loop")


async def apply_tool_result(scope: LoopScope, state: LoopState, step: int,
                            *, tc: dict, tool_name: str, args: dict, call_key: str,
                            _par_res: tuple | None, _detach_event: asyncio.Event,
                            _suggestion_ok_this_step: bool) -> bool:
    """执行或领取单次工具结果；顺序持久化调用、变更和回执。返回建议卡状态。"""
    from .agent_loop import (
        _SCREEN_TOOL_PREFIXES, _WRITE_TOOLS, _already_done, _fallback_after_text, _fallback_before_text,
        _interrupt_source_label, _interruptible_for, _line_change_stat, _make_approval_emitter,
        _poll_cancel_or_wake, _present_tool_output, _prune_tool_images, _register_pre_checkpoint,
        _resolve_write_record, _should_scan_workspace_tool, _truncate_args, _write_kind_to_bin,
        async_session_factory, broadcast, hook_service, log_tool_error, message_service, read_cache_for,
        rollback_service, settings, summarize_args, tool_executor,
    )

    await broadcast(scope.session_id, {
        "event": "tool.call",
        "payload": {"turn_id": scope.turn_id, "agent_id": scope.agent_id,
                    "call_key": call_key, "tool": tool_name, "args_preview": _truncate_args(args, 200)},
    })
    await message_service.create_message(
        scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
        sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
        msg_type=MsgType.TOOL_CALL.value,
        content={"tool": tool_name, "args": args, "call_key": call_key,
                 "agent_name": scope.agent_name},
        buffered=True,
    )

    # plan-865: 工具执行使用独立 AsyncSession——不再与主循环共享 db，
    # 消除同 session 并发 IO 触发 greenlet_spawn（SQLAlchemy xd2s）；
    # 工具内写库 commit 经 LockedAsyncSession 全局写锁串行化
    async with async_session_factory() as tdb:
        # v7(B): 注入运行时输出回调——工具每帧上报增量，广播 tool.output 前端实时展示。
        # 累积上限钳制在 tool_output_chars_terminal，超量后停止转发（后续仍随最终结果返回）。
        _out_sent = {"len": 0}
        _out_limit = int(getattr(settings, "tool_output_bytes_terminal", 30_720))

        async def _emit_tool_output(chunk: str) -> None:
            if not chunk:
                return
            _out_sent["len"] += len(chunk)
            if _out_sent["len"] > _out_limit:
                return
            try:
                await broadcast(scope.session_id, {
                    "event": "tool.output",
                    "payload": {"turn_id": scope.turn_id, "call_key": call_key,
                                "tool": tool_name, "chunk": chunk},
                })
            except Exception:
                logger.debug("[agent] tool.output 广播失败(非阻塞)", exc_info=True)

        ctx = ToolContext(
            workspace_root=scope.workspace, session_id=scope.session_id,
            task_id=scope.turn_id, agent_id=scope.agent_id, agent_name=scope.agent_name,
            cancel_event=scope.cancel_event,
            db=tdb,
            permission_mode=scope.permission_mode,
            approval_mode=scope.approval_mode,
            sandbox_mode=scope.sandbox_mode,
            workspace_read_only=scope.workspace_read_only,
            reasoning_effort=scope.reasoning_effort,
            on_tool_output=_emit_tool_output,
            model_name=scope.tool_model_name,
            # plan-474-2105：邮箱打断通道——终端命令据此把运行中的进程转后台
            detach_event=_detach_event,
            turn_id=scope.turn_id,
            # fs_read 未变化短路：缓存按会话保存，消息列表用 getter 取本轮最新值（压缩会替换列表）
            read_cache=read_cache_for(scope.session_id, lambda: state.messages),
            # plan-522-2209：把身份带进工具上下文，审批等待策略据此豁免静默超时
            is_subagent=scope.is_subagent,
            is_subsession=scope.is_subsession,
            # plan-549-2281：审批卡显示「来自子代理 #N「标题」」
            subagent_title=scope.caller_task_title,
        )
        # S12（plan-41-197）：pre_tool_use 钩子——工具调用前触发（可按工具名匹配）；
        # 提示词型钩子文本注入下一步上下文，命令型钩子在此执行（fail-open）。
        # plan-522-2209：并行批内的调用已在执行体内各自跑过这个钩子，这里不重复。
        if _par_res is None:
            try:
                for _hr in await hook_service.run_hooks(
                    scope.db, "pre_tool_use",
                    {"tool": tool_name, "args": args,
                     "session_id": scope.session_id, "turn_id": scope.turn_id},
                    matcher_key=tool_name,
                ):
                    _inj = (_hr or {}).get("inject")
                    if _inj:
                        state.hints.pending_reminders.append(f"[钩子提示词]\n{_inj}")
            except Exception:
                logger.debug("[agent] pre_tool_use 钩子执行失败(不阻断)", exc_info=True)
        _ts0 = time.monotonic()
        # v9: 写盘工具执行前读取原文件内容（精确回滚依据：只撤销 AI 改动部分）
        _pre_paths = rollback_service.resolve_write_paths(tool_name, args) if tool_name in _WRITE_TOOLS else []
        _pre_before = {p: rollback_service._read_file_text(scope.workspace, p) for p in _pre_paths}
        # v2.2 (plan-88): 写盘前二进制/超限判定——此类文件回滚走 checkpoint 恢复，
        # 不存文本前后内容（防乱码损坏文件 / DB 膨胀）
        # plan-20261019-diff: 区分 text/oversize/binary/unknown，超限文本仍可展示 diff
        _pre_kind = {p: rollback_service.inspect_write_target(
            scope.workspace, p, settings.rollback_record_max_bytes)[0] for p in _pre_paths}
        _pre_bin = {p: _write_kind_to_bin(_pre_kind[p]) for p in _pre_paths}
        # v25: 工具伪装兜底——非白名单写盘工具（terminal_exec 等）从命令解析候选写盘路径
        # （重定向 / Set-Content / Out-File / python open 等），执行前后对比内容识别真实变更，
        # 使"改文件"在工具卡展开/输入框贴条中可见，且回滚记录完整。
        _guess_paths = (rollback_service.resolve_command_write_paths(tool_name, args, scope.workspace)
                        if tool_name not in _WRITE_TOOLS else [])
        # plan-20261019-toolcard-v2：删除目标是目录时，在执行前展开成其中的文件
        # （执行之后目录已经不存在，没法再列出里面有哪些文件被删了）。
        if _guess_paths:
            _guess_paths = rollback_service.expand_directory_targets(scope.workspace, _guess_paths)
        _guess_before = {p: rollback_service._read_file_text(scope.workspace, p) for p in _guess_paths}
        _guess_kind = {p: rollback_service.inspect_write_target(
            scope.workspace, p, settings.rollback_record_max_bytes)[0] for p in _guess_paths}
        _guess_bin = {p: _write_kind_to_bin(_guess_kind[p]) for p in _guess_paths}
        # plan-20261019-toolcard-v2：写前是否存在 + 字节指纹。写后据此判定新建 / 修改 / 删除，
        # 并按指纹（而不是有损的文本解码结果）判断命令有没有真的改动文件。
        _guess_existed = {p: rollback_service.path_exists(scope.workspace, p) for p in _guess_paths}
        _guess_digest = {p: rollback_service.file_digest(scope.workspace, p) for p in _guess_paths}
        # plan-20261020-born-in-turn：本轮才创建的文件（截图 / 构建产物等未登记途径新建）——
        # 之后被命令删掉时对本轮零净变更，不能当成「删除了本来就有的文件」记录（否则撤销会把它们还原出来）
        if _guess_paths and not state.tools.first_output:
            state.tools.first_output.append(await rollback_service.turn_started_epoch(scope.db, scope.turn_id))
        _guess_born = {
            p: rollback_service.file_born_after(
                rollback_service._fs_path(scope.workspace, p), state.tools.first_output[0] if state.tools.first_output else None)
            for p in _guess_paths if _guess_existed.get(p)
        }
        _pre_existed = {p: rollback_service.path_exists(scope.workspace, p) for p in _pre_paths}
        _pre_digest = {
            p: rollback_service.file_digest(scope.workspace, p)
            for p in _pre_paths if _pre_existed.get(p)
        }
        # plan-20261120-non-tool-capture：对可能写盘的非写盘工具（terminal_exec / ci_run / git / mcp_*）
        # 取轻量工作区 stat 快照，并从脚本文件补全写前备份候选（小工作区另缓存写前字节 / Git 记 dirty 集）
        _scan_active = _should_scan_workspace_tool(tool_name, args, scope.workspace)
        _scan_pre: dict[str, tuple[int, int]] = {}
        _scan_pre_bytes: dict[str, bytes] = {}
        _scan_git_dirty: set[str] | None = None
        if _scan_active:
            if tool_name == "terminal_exec":
                _cmd_str = str((args or {}).get("command") or "")
                _cwd_str = str((args or {}).get("cwd") or "").strip()
                _script_cands = rollback_service.extract_script_candidate_paths(
                    _cmd_str, scope.workspace, _cwd_str,
                )
                for _sc in _script_cands:
                    if _sc not in _guess_paths:
                        _guess_paths.append(_sc)
                        _guess_existed[_sc] = rollback_service.path_exists(scope.workspace, _sc)
                        _guess_digest[_sc] = rollback_service.file_digest(scope.workspace, _sc)
                        _guess_before[_sc] = rollback_service._read_file_text(scope.workspace, _sc)
                        _guess_kind[_sc] = rollback_service.inspect_write_target(
                            scope.workspace, _sc, settings.rollback_record_max_bytes)[0]
                        _guess_bin[_sc] = _write_kind_to_bin(_guess_kind[_sc])
                        if _guess_existed[_sc]:
                            if not state.tools.first_output:
                                state.tools.first_output.append(
                                    await rollback_service.turn_started_epoch(scope.db, scope.turn_id)
                                )
                            _guess_born[_sc] = rollback_service.file_born_after(
                                rollback_service._fs_path(scope.workspace, _sc),
                                state.tools.first_output[0] if state.tools.first_output else None,
                            )
            _scan_pre, _scan_bytes_total, _scan_trunc = rollback_service.scan_workspace_stat(scope.workspace)
            if not _scan_trunc:
                _skip_pre = {
                    rollback_service.write_path_key(p)
                    for p in [*state.tools.checkpoint_keys, *_guess_paths]
                }
                _scan_pre_bytes = rollback_service.capture_pre_bytes(
                    scope.workspace, _scan_pre, skip_paths=_skip_pre,
                )
                if not _scan_pre_bytes:
                    _scan_git_dirty = await rollback_service.capture_git_dirty_set(scope.workspace)
            if not state.tools.first_output:
                state.tools.first_output.append(await rollback_service.turn_started_epoch(scope.db, scope.turn_id))
        # plan-20261019-toolcard-v2：写前备份必须在工具执行**之前**取。此前在执行之后才复制，
        # 备份里装的是写后内容，二进制文件被改写 / 删除后无从恢复。
        # 同一文件每轮只备份一次（登记的是首次写盘前的样子）；没有被登记的备份在下面清理。
        _pre_ckpt: dict[str, str | None] = {}
        _ckpt_consumed: set[str] = set()
        for _cp in [*_pre_paths, *_guess_paths]:
            if _cp in _pre_ckpt:
                continue
            _pre_ckpt[_cp] = None
            _cp_key = rollback_service.normalize_workspace_path(scope.workspace, _cp) or _cp
            if _cp_key in state.tools.checkpoint_keys:
                continue
            if _pre_existed.get(_cp) or _guess_existed.get(_cp):
                _pre_ckpt[_cp] = rollback_service.checkpoint_file(
                    scope.workspace, _cp, session_id=scope.session_id, turn_id=scope.turn_id)
        # v10: 对已存在的目标文件额外建立磁盘 checkpoint（.chatcoder/checkpoints 兜底备份），
        # 与精确回滚的 before/after 记录双保险，防数据库记录异常时无法恢复。
        # v1.1: 取消穿透——长工具执行期间轮询 cancel_event，命中即取消底层任务
        # plan-522-2209：并行批已执行完的调用不再重跑，只把结果包成「已完成任务」
        # 送回同一条等待 / 异常 / 运行态清理路径。
        if _par_res is not None:
            _exec_task = asyncio.ensure_future(_already_done(_par_res[0]))
        else:
            _exec_task = asyncio.ensure_future(tool_executor.execute(
                tool_name=tool_name, args=args, call_key=call_key,
                agent=scope.agent, ctx=ctx,
                on_approval_request=_make_approval_emitter(scope.session_id, state.hints.pending_reminders),
                llm_call_id=tc.get("id"),
            ))
        # plan-474-2105：登记工具运行态，等待期间邮箱消息据此决定
        # 「能否打断 / 以什么方式让出」（写文件与等用户回答一律不打断）。
        from app.orchestration.engine import (
            claim_pending_interrupt as _claim_pending_interrupt,
            clear_tool_state as _clear_tool_state,
            interrupt_source as _interrupt_source,
            set_tool_state as _set_tool_state,
            wake_event_for as _wake_event_for,
        )

        _wake_event = _wake_event_for(scope.turn_id)
        _interruptible = _interruptible_for(tool_name, args)
        # plan-20261020-bgtask：先清掉残留信号，再登记运行态——消息本身已在注入队列里，
        # 不能让一个过期信号把刚启动的工具当场取消。清理与登记之间没有 await，不会漏掉真正的打断。
        if _wake_event.is_set():
            _wake_event.clear()
        _set_tool_state(scope.turn_id, tool=tool_name, interruptible=_interruptible)
        # 模型思考期间到达的打断请求（子会话提问 / 主会话答复）在这里兑现：
        # 会等待的工具（前台命令 / wait 轮询）立刻让出，让模型马上看到那条消息；
        # 瞬间完成的工具（todo_write 等）直接丢弃，消息在下一次 LLM 调用前注入。
        _deferred_source = _claim_pending_interrupt(scope.turn_id)
        if _deferred_source and _interruptible in ("abort", "detach"):
            from app.orchestration.engine import tool_state as _tool_state

            _st_now = _tool_state(scope.turn_id)
            if _st_now is not None:
                _st_now["interrupt_source"] = _deferred_source
            _wake_event.set()
        try:
            if tool_name == "ask_user_question":
                # plan-238-1188: 结构化提问彻底不设执行超时——
                # 等待用户回答的时长不可预估（approval.py 已对 question
                # 取消审批超时，但本层 tool_exec_timeout_sec 仍会杀掉
                # 等待中的工具，表现为"提问工具还是会超时"）。
                # 结束方式：用户回答，或取消 turn（_poll_cancel_or_wake 命中
                # cancel_event 取消底层任务 → CancelledError 分支）。
                result, _wake_reason = await _poll_cancel_or_wake(
                    _exec_task, scope.cancel_event, _wake_event
                )
            else:
                result, _wake_reason = await asyncio.wait_for(
                    _poll_cancel_or_wake(_exec_task, scope.cancel_event, _wake_event),
                    timeout=settings.tool_exec_timeout_sec,  # v21: 120s → 可配置(默认600s)，长编译/测试不再被误杀
                )
            # plan-474-2105：邮箱打断 → 按档位让出控制权
            if _wake_reason == "mailbox":
                from app.orchestration.tools.base import ToolResult as _TR
                if _interruptible == "detach":
                    # 前台命令：进程不终止，交后台继续跑，等它返回 shell_id
                    _detach_event.set()
                    result = await _exec_task
                elif _interruptible == "abort":
                    _exec_task.cancel()
                    result = _TR(
                        ok=False, output="",
                        error=f"[已让出等待] {_interrupt_source_label(_interrupt_source(scope.turn_id))}，"
                              "先处理消息。本次等待已中断，需要时可重新调用该工具。",
                    )
                else:  # never：登记时不会置位，兜底按原样等完
                    result = await _exec_task
        except asyncio.TimeoutError:
            _exec_task.cancel()
            from app.orchestration.tools.base import ToolResult
            logger.error(
                "[tool.error] phase=timeout turn=%s step=%s tool=%s call_key=%s 超时(%ss) args=%s",
                scope.turn_id, step, tool_name, call_key,
                settings.tool_exec_timeout_sec, summarize_args(args),
            )
            result = ToolResult(ok=False, output="", error=f"[工具执行超时({settings.tool_exec_timeout_sec}s)] {tool_name}")
        except asyncio.CancelledError:
            # A wake-detached tool may still be awaited here.
            # Do not swallow a wrapper cancellation and start another model call.
            parent_cancelling = getattr(asyncio.current_task(), "cancelling", lambda: 0)
            if scope.cancel_event is not None and parent_cancelling():
                scope.cancel_event.set()
            from app.orchestration.tools.base import ToolResult
            result = ToolResult(ok=False, output="", error="[已被用户中断]")
        except Exception as exc:
            from app.orchestration.tools.base import ToolResult
            # v36: 此前 f"[工具执行异常] {exc}" 丢弃 traceback，
            # 事后只剩一行消息，无法定位抛错代码行。这里记录完整堆栈、
            # 异常类型与调用参数，并把类型前缀保留给用户可见的 error。
            log_tool_error(
                turn_id=scope.turn_id, step=step, tool_name=tool_name,
                call_key=call_key, exc=exc, args=args, phase="execute",
            )
            result = ToolResult(
                ok=False, output="",
                error=f"[工具执行异常] {type(exc).__name__}: {exc}",
            )
        finally:
            # plan-474-2105：无论成功、超时、取消还是让出，都要清掉运行态，
            # 否则下一轮的邮箱消息会被误判成「上一个工具还不可打断」；
            # 同时复位打断信号——Event 一旦保持 set，后续每个工具都会在启动
            # 瞬间被判定为「收到子会话消息」而立刻让出，表现为空转。
            _clear_tool_state(scope.turn_id)
            try:
                if _wake_event.is_set():
                    _wake_event.clear()
            except Exception:  # noqa: BLE001 — 复位失败不影响工具结果
                logger.debug("[agent] 打断信号复位失败 turn=%s", scope.turn_id, exc_info=True)
    _dur = _par_res[1] if _par_res is not None else int((time.monotonic() - _ts0) * 1000)
    # v31 (plan-89): 工具已执行（无论成败）即视为有产出——后续空响应
    # 判定据此豁免 stop 空响应的 fatal，避免"任务完成后误报异常"。
    state.tools.executed = True
    # S12（plan-41-197）：post_tool_use 钩子——工具执行完成后触发；
    # 提示词型钩子文本注入下一步上下文（fail-open，不阻断）。
    try:
        for _hr in await hook_service.run_hooks(
            scope.db, "post_tool_use",
            {"tool": tool_name, "ok": bool(result.ok),
             "error": (result.error or "")[:500],
             "session_id": scope.session_id, "turn_id": scope.turn_id},
            matcher_key=tool_name,
        ):
            _inj = (_hr or {}).get("inject")
            if _inj:
                state.hints.pending_reminders.append(f"[钩子提示词]\n{_inj}")
    except Exception:
        logger.debug("[agent] post_tool_use 钩子执行失败(不阻断)", exc_info=True)

    # 写盘工具：登记路径 + 记录 before/after（v9 精确回滚依据）
    _change_stat = None
    # v36: 写盘结果留痕——写盘记录只在 result.ok 时生成，
    # 失败即无记录，前端展开便报「该 turn 无此文件的写盘记录」。
    if tool_name in _WRITE_TOOLS:
        logger.info(
            "[write.result] turn=%s step=%s tool=%s call_key=%s ok=%s "
            "paths=%s error=%s dur_ms=%s",
            scope.turn_id, step, tool_name, call_key, result.ok,
            _pre_paths, (result.error or "")[:300],
            int((time.monotonic() - _ts0) * 1000),
        )
    if tool_name in _WRITE_TOOLS and result.ok:
        _total_add = 0
        _total_del = 0
        for target in _pre_paths:
            state.tools.write_paths.append(str(target))
            # v10: 文件级 checkpoint 兜底（写盘前快照备份）
            # v26: 登记 {ckpt, path} 到 turn 快照——非 git 仓库回滚也可恢复
            _target_rel = rollback_service.normalize_workspace_path(scope.workspace, target)
            # v2.2 (plan-88): 二进制/超限文件只做 checkpoint 备份，不存文本前后内容
            # plan-1085 三态：pre/post 任一 True→二进制；post False→文本；
            # post None(读取失败)时磁盘内容+工具兜底均不可得才降级二进制并 warning
            # plan-20261019-diff: 用 kind 区分超限文本，后者仍生成展示窗口
            _kind_post, _ = rollback_service.inspect_write_target(
                scope.workspace, target, settings.rollback_record_max_bytes)
            _bin_post = _write_kind_to_bin(_kind_post)
            _is_bin, _after_text = _resolve_write_record(
                bin_pre=_pre_bin.get(target), bin_post=_bin_post,
                disk_after=rollback_service._read_file_text(scope.workspace, target),
                result=result, target=target,
                turn_id=scope.turn_id, tool_name=tool_name,
            )
            # 写前内容：磁盘读取失败时用工具返回的旧内容兜底（新建文件为 None）
            _before_text = _pre_before.get(target)
            if _before_text is None:
                _before_text = _fallback_before_text(result, target)
            # 超限文本：存一份变更窗口供 UI 展示（回滚仍按 checkpoint）
            _diff_before = _diff_after = None
            _textual = (_pre_kind.get(target) in (
                            rollback_service.FILE_KIND_TEXT,
                            rollback_service.FILE_KIND_OVERSIZE)
                        or _kind_post in (
                            rollback_service.FILE_KIND_TEXT,
                            rollback_service.FILE_KIND_OVERSIZE))
            if _is_bin and _textual:
                _diff_after_text = rollback_service.read_diff_text(scope.workspace, target)
                if _diff_after_text is None:
                    _diff_after_text = _fallback_after_text(result, target)
                # 写后内容不可得时宁可不展示：否则 before 有值、after 为空
                # 会被 diff 统计误算成「整篇删除」。
                if _diff_after_text is not None:
                    _diff_before, _diff_after = rollback_service.build_diff_window(
                        _before_text, _diff_after_text)
            # plan-20261019-toolcard-v2：写前存在性来自执行前的探测；备份是执行前取的
            _existed_pre = bool(_pre_existed.get(target)) or _pre_before.get(target) is not None
            await _register_pre_checkpoint(
                scope.db, turn_id=scope.turn_id, target=target, target_rel=_target_rel,
                existed_before=_existed_pre, ckpt=_pre_ckpt.get(target),
                registered=state.tools.checkpoint_keys, consumed=_ckpt_consumed,
            )
            _exists_post = rollback_service.path_exists(scope.workspace, target)
            await rollback_service.record_turn_write(
                scope.db, session_id=scope.session_id, turn_id=scope.turn_id, tool=tool_name,
                path=target,
                before=None if _is_bin else _before_text,
                after=None if _is_bin else _after_text,
                binary=_is_bin,
                # plan-89-387: 关联工具调用——同轮同文件多次编辑各自独立取 diff
                call_key=call_key,
                # plan-20261019-diff: 超限文本的展示窗口
                diff_before=_diff_before,
                diff_after=_diff_after,
                # plan-20261019-toolcard-v2：操作类型 + 写后字节指纹（撤销前校验「本轮之后有没有被改过」）
                op=rollback_service.write_op(_existed_pre, _exists_post),
                before_hash=_pre_digest.get(target),
                after_hash=rollback_service.file_digest(scope.workspace, target) if _exists_post else None,
            )
            # v2.2 (对齐 zcode 3.7): 行级变更统计（+N -M），工具卡摘要展示
            if not _is_bin:
                _add, _del = _line_change_stat(_before_text, _after_text)
            elif _diff_before is not None or _diff_after is not None:
                # 超限文本：窗口内统计（不再固定 +0 -0）
                _add, _del = rollback_service.diff_stats(_diff_before, _diff_after)
            else:
                _add = _del = 0
            _total_add += _add
            _total_del += _del
        if _total_add or _total_del:
            _change_stat = {
                "path": str(_pre_paths[0]),
                "additions": _total_add,
                "deletions": _total_del,
            }
        # v24: 写盘实时广播——任务执行期间输入框贴条"文件变更"即时刷新，
        # 前端收到后拉取该 turn 最新变更清单（原仅在 turn 完成后拉取）。
        if _pre_paths:
            await broadcast(scope.session_id, {
                "event": "file.change",
                # 携带 session_id（串会话修复）：前端据此丢弃迟到/串通道的旧会话事件
                "payload": {"turn_id": scope.turn_id, "path": str(_pre_paths[0]),
                            "session_id": scope.session_id},
            })
    _handed_to_bg = False
    if tool_name not in _WRITE_TOOLS:
        _rdata = result.data if isinstance(result.data, dict) else {}
        _was_blocked = bool(_rdata.get("denied") or _rdata.get("approved") is False)
        # plan-20261121-build-artifact-filter：打包 / 编译命令的产出整批不计入变更。
        # 前台走下面的 elif 短路，后台把命令文本随基线交给退出回填去判断。
        _cmd_text = str((args or {}).get("command") or "") if tool_name == "terminal_exec" else ""
        _is_build_cmd = not _was_blocked and rollback_service.is_build_command(_cmd_text)
        if not _was_blocked and _rdata.get("background") and _rdata.get("shell_id"):
            # 后台命令：把写前快照基线交由 bg_process_registry，进程退出时补记变更
            from app.orchestration.tools.bg_process import bg_process_registry
            bg_process_registry.attach_write_baseline(
                str(_rdata["shell_id"]),
                {
                    "workspace": scope.workspace,
                    "call_key": call_key,
                    # plan-20261121-build-artifact-filter：退出回填靠它判断这是不是打包 / 编译命令
                    "command": _cmd_text,
                    "candidates": list(_guess_paths),
                    "pre_scan": _scan_pre,
                    "pre_bytes": _scan_pre_bytes,
                    "pre_ckpts": dict(_pre_ckpt),
                    "pre_texts": _guess_before,
                    "pre_kinds": _guess_kind,
                    "pre_digests": _guess_digest,
                    "pre_existed": _guess_existed,
                    "pre_born": _guess_born,
                    "git_dirty": _scan_git_dirty,
                    "turn_started_at": state.tools.first_output[0] if state.tools.first_output else None,
                },
            )
            _handed_to_bg = True
        elif not _was_blocked and not _is_build_cmd and (_guess_paths or _scan_active):
            # v25 + plan-20261120-non-tool-capture：合并静态候选路径与工作区 stat 增量，
            # 即使命令失败退出（如脚本先写盘后异常），只要真实写了文件也一并捕获并可撤销。
            _scan_diff: list[str] = []
            if _scan_active:
                _scan_post, _, _ = rollback_service.scan_workspace_stat(scope.workspace)
                _scan_diff = rollback_service.diff_workspace_scans(_scan_pre, _scan_post)
            _candidates = list(dict.fromkeys([*_guess_paths, *_scan_diff]))
            if _candidates:
                _detected, _total_add, _total_del = await rollback_service.record_detected_file_changes(
                    scope.db,
                    session_id=scope.session_id,
                    turn_id=scope.turn_id,
                    workspace=scope.workspace,
                    tool_name=tool_name,
                    call_key=call_key,
                    candidates=_candidates,
                    explicit_candidates=set(_guess_paths),
                    pre_scan=_scan_pre,
                    pre_bytes=_scan_pre_bytes,
                    pre_ckpts=_pre_ckpt,
                    pre_texts=_guess_before,
                    pre_kinds=_guess_kind,
                    pre_digests=_guess_digest,
                    pre_existed=_guess_existed,
                    pre_born=_guess_born,
                    git_dirty=_scan_git_dirty,
                    ckpt_registered=state.tools.checkpoint_keys,
                    ckpt_consumed=_ckpt_consumed,
                    turn_started_at=state.tools.first_output[0] if state.tools.first_output else None,
                )
                if _detected:
                    state.tools.write_paths.extend(_detected)
                    if _total_add or _total_del:
                        _change_stat = {
                            "path": str(_detected[0]),
                            "additions": _total_add,
                            "deletions": _total_del,
                        }
                    await broadcast(scope.session_id, {
                        "event": "file.change",
                        # 携带 session_id（串会话修复）：与精确写盘分支同口径
                        "payload": {"turn_id": scope.turn_id, "path": str(_detected[0]),
                                    "session_id": scope.session_id},
                    })

    # plan-20261019-toolcard-v2：命令并没有真的改动这些文件（或工具失败）时，
    # 执行前取的备份没有被登记，清掉——避免备份目录里堆满孤儿文件。
    if not _handed_to_bg:
        for _cp, _ck in _pre_ckpt.items():
            if _ck and (rollback_service.normalize_workspace_path(scope.workspace, _cp) or _cp) not in _ckpt_consumed:
                rollback_service.discard_checkpoint(_ck)

    # plan-20261015-browser-agent：截图类结果落盘，消息流在该调用的时间线位置展示预览
    from app.orchestration.tool_images import persist_tool_image
    _tool_image = persist_tool_image(tool_name, result)
    _exit_note = result.data.get("exit_note") if isinstance(result.data, dict) else None
    _returncode = result.data.get("returncode") if isinstance(result.data, dict) else None
    _ui_payload = result.data.get("ui_payload") if isinstance(result.data, dict) else None
    await broadcast(scope.session_id, {
        "event": "tool.result",
        # v7(H): 补 call_key——前端据此精确关联写操作/命令行，运行中即可展示 +N-M/diff
        "payload": {"turn_id": scope.turn_id, "tool": tool_name, "call_key": call_key,
                    "ok": result.ok, "duration_ms": _dur,
                    "output_preview": (result.output or result.error)[:300],
                    **({"change_stat": _change_stat} if _change_stat else {}),
                    **({"image": _tool_image} if _tool_image else {}),
                    **({"ui_payload": _ui_payload} if _ui_payload else {}),
                    **({"exit_note": _exit_note} if _exit_note else {}),
                    **({"returncode": _returncode} if _returncode is not None else {})},
    })

    # plan-156-620：落库与上下文使用同一份呈现文本（超长时完整输出落盘并给出续读方式）
    _presented_output = _present_tool_output(
        result.output, tool_name=tool_name, session_id=scope.session_id, call_key=call_key,
    )
    # plan-20261015-browser-agent：原 browser.mirror 镜像广播已移除——浏览器工具现在直接
    # 驱动右侧面板里的真实网页（桌面端宿主自带可视化），不再需要“镜像一个 URL”。
    # 失败时把错误类别与恢复指引附在文本末尾，模型据此选择修正动作（落库的 error 字段保持原样）
    _model_content = _presented_output if result.output else (result.error or "")
    if not result.ok:
        result.classify_if_missing()
        _model_content = f"{_model_content}\n{result.failure_hint_line()}".strip()
    # plan-548-2277：写盘后跑最小检查，把语法/格式错误立刻回灌给模型。
    # 只覆盖 .py/.json/.cjs/.js（单文件级、秒级、零副作用）；.ts/.tsx 的类型
    # 检查留给交付前的项目级 typecheck，避免每次编辑都等一次编译。
    if (result.ok and tool_name in ("fs_write", "editor_apply_diff", "multi_file_edit")
            and getattr(settings, "post_edit_check_enabled", True)):
        try:
            from app.services import post_edit_check

            _check_note = await post_edit_check.check_after_tool(
                tool_name, result.data, scope.workspace,
                fail_counts=post_edit_check.fail_counts_for(scope.session_id),
            )
        except Exception:  # noqa: BLE001 — 检查失败不影响主流程
            _check_note = ""
            logger.debug("[agent] 写后检查异常 tool=%s", tool_name, exc_info=True)
        if _check_note:
            _model_content = f"{_model_content}\n\n{_check_note}".strip()
    await message_service.create_message(
        scope.db, session_id=scope.session_id, turn_id=scope.turn_id, thread_id=scope.thread_id,
        sender_type=SenderType.AGENT.value, sender_id=scope.agent_id,
        msg_type=MsgType.TOOL_RESULT.value,
        content={"tool": tool_name, "call_key": call_key,
                 "ok": result.ok, "output": _presented_output,
                 "error": result.error, "error_code": result.error_code, "duration_ms": _dur,
                 **({"model_content": _model_content} if _model_content != _presented_output else {}),
                 "agent_name": scope.agent_name,
                 **({"change_stat": _change_stat} if _change_stat else {}),
                 **({"image": _tool_image} if _tool_image else {}),
                 **({"attachments": result.data["attachments"]}
                    if tool_name == "ask_user_question" and result.data.get("attachments") else {}),
                 **({"ui_payload": _ui_payload} if _ui_payload else {}),
                 **({"exit_note": _exit_note} if _exit_note else {}),
                 **({"returncode": _returncode} if _returncode is not None else {})},
        buffered=True,
    )
    state.messages.append(ChatMessage(
        role="tool", content=_model_content,
        name=tool_name, tool_call_id=tc.get("id", ""),
        answer_attachments=result.data.get("attachments") if tool_name == "ask_user_question" else None,
    ))
    # fs_read 成功读取后登记：之后同文件同范围未变化时，可凭此结果回存根（见 tools/read_cache.py）
    if tool_name == "fs_read" and result.ok:
        _rc = read_cache_for(scope.session_id, lambda: state.messages)
        _rk = result.data.get("read_key")
        _fp = result.data.get("fingerprint")
        if _rk and _fp:
            _rc.record(tuple(_rk), tuple(_fp), tc.get("id", ""))
        # plan-548-2277：「先读后改」闸门要的是实际行区间——shown_lines 形如
        # "120-419"，即本次真正返回给模型的行范围。未变化存根不带该字段，
        # 但它指向的更早那次读取已经登记过，无需重复。
        _shown = str(result.data.get("shown_lines") or "")
        if _rk and _shown:
            try:
                _a, _, _b = _shown.partition("-")
                _rc.record_range(_rk[0], int(_a), int(_b))
            except (TypeError, ValueError):
                pass
    # L3.1（plan-340-1705）：登记本步的电脑操控调用，供下一步的观测埋点使用
    if tool_name.startswith("desktop_"):
        state.tools.observations.append((tool_name, bool(result.ok)))
    try:
        state.tools.route_guard.observe(tool_name, args, bool(result.ok), result.data)
    except Exception:  # noqa: BLE001 — 守卫只做登记，失败不影响主流程
        logger.debug("[agent] 路线守卫登记失败 tool=%s", tool_name, exc_info=True)
    # plan-537-2251：沉淀提醒提前到「还在执行」的阶段。
    # 收尾分支里的 reminder() 发出时，本步的最终汇报正文已经落库（见下方「最终文本」前
    # 的注入顺序），沉淀因此必然晚于汇报。这里在每步工具结果登记后补一次中途提醒，
    # 让模型在任务没结束时就顺手把路线存下来；收尾那次仍保留作为兜底。
    try:
        _mid_note = state.tools.route_guard.mid_reminder()
        if _mid_note:
            state.hints.pending_reminders.append(_mid_note)
    except Exception:  # noqa: BLE001 — 同为辅助提醒，失败不影响主流程
        logger.debug("[agent] 路线中途提醒失败 tool=%s", tool_name, exc_info=True)
    # 步级提交：结束主 db 零星写（checkpoint/任务态）形成短事务边界，
    # 避免消息缓冲化后主 db 长事务悬挂（违背短事务原则）。
    try:
        await scope.db.commit()
    except Exception:
        await scope.db.rollback()
        logger.debug("[agent] 步级提交失败 turn=%s tool=%s", scope.turn_id, tool_name, exc_info=True)
    # 记录本步建议卡是否生成成功（真实名 / ta3 伪装名都认），供下方「汇报 + 建议卡」收束判定
    if tool_name in ("suggest_next_task", "SuggestNextTask"):
        _suggestion_ok_this_step = bool(result.ok)
    # v2.2: todo_write 成功 → 重置 todo 提醒计数
    if tool_name == "todo_write" and result.ok:
        state.hints.todo_active = True
        state.hints.todo_updated_at_step = step
        # plan-547 C3: 保存清单全集，供 plan 模式每步注入状态标记
        _raw_todos = args.get("todos") if isinstance(args, dict) else None
        state.hints.last_todos = [t for t in _raw_todos if isinstance(t, dict)] if isinstance(_raw_todos, list) else []
    # v15: 图片类工具结果 → 多模态模型追加 image_url 消息，让模型真正看到图片。
    # （此前 base64 只放在 ToolResult.data，从未进入对话，模型只能看到
    #   "Base64 length: N" 文本，被迫转向 OCR/命令行猜图）
    # plan-365-1757：判据由「工具名白名单」改为「结果里是否带图片」——
    # 电脑操控的「动作后附带截图」（then_shot）也会带 base64，白名单写法会让
    # 点击后返回的新画面根本看不到，等于白截一张。
    if scope.multimodal and result.ok:
        _b64 = (result.data or {}).get("base64")
        if _b64:
            import mimetypes as _mt
            _fname = str((result.data or {}).get("filename") or (result.data or {}).get("path") or "")
            _mime = _mt.guess_type(_fname)[0] or "image/png"
            _img_msg = ChatMessage(
                role="user",
                content=f"[系统] 上面工具 {tool_name} 读取的图片内容如下，请直接查看：",
                content_blocks=[{"type": "image_url", "image_url": {"url": f"data:{_mime};base64,{_b64}"}}],
            )
            state.messages.append(_img_msg)
            if tool_name.startswith(_SCREEN_TOOL_PREFIXES):
                state.tools.images.append(_img_msg)
                _prune_tool_images(state.tools.images)
    return _suggestion_ok_this_step
