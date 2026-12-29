"""运行消息、身份边界、批次及取消处理。"""
import asyncio
import logging
import time
import uuid
from types import SimpleNamespace
from app.core.enums import MsgType, SenderType
from app.models.schemas import ChatMessage
from app.orchestration.approval_policy import can_run_in_parallel
from app.orchestration.tools import ToolContext, ToolResult
from app.orchestration.workflow.tools import WORKFLOW_TOOL_NAMES

logger = logging.getLogger("app.orchestration.agent_loop")


async def _injected_content(_inj: dict, multimodal: bool):
    """立即注入与初始请求采用同一绝对路径，纯文件消息不能因正文为空而被丢弃。"""
    from .agent_loop import run_attachment_io

    _txt = str(_inj.get("content") or "").strip()
    _atts = _inj.get("attachments") or []
    _blocks = None
    _suffix = ""
    if _atts and isinstance(_atts, list):
        # plan-166-767: 注入路径直注入图片——复用 context_manager 的图片块实现，
        # 否则运行中「立即发送」带图消息图片被静默丢弃（此前只取 content 文本）。
        if multimodal:
            from app.orchestration.context_manager import _load_inline_image_blocks
            _blocks, _notes = await run_attachment_io(_load_inline_image_blocks, _atts)
            if _blocks:
                _suffix = f"\n（注入消息附带的 {len(_blocks)} 张图片已直接附在消息中，请直接查看）"
        # 无论是否多模态都附上附件路径文本（read_attachment 可读），不丢信息
        from app.orchestration.context_manager import _attachment_abs_path
        _paths = [
            f"- {a.get('filename') or '(未命名)'}: path=`{_attachment_abs_path(str(a['path']))}`"
            for a in _atts if isinstance(a, dict) and a.get("path")
        ]
        if _paths:
            _suffix += "\n以下附件路径均可通过 read_attachment 读取：\n" + "\n".join(_paths)
    return _txt, _suffix, _blocks


def _desktop_obs_scene(tools: list, write_tools: frozenset) -> str:
    """推断电脑操控的观测场景（plan-340-1705 L3.1）。

    仅用于「场景标签 × 思考量」的观测埋点，不参与任何行为判定——
    本版刻意不做自动降档（依据不足时降档会伤准确率，需先拿到分布数据）。
    场景取自「紧邻的上一步对电脑做了什么」：刚看完界面只需挑动作，操作失败才需要诊断。
    """
    name, ok = tools[-1]
    if not ok:
        return "after_error"
    return "after_action" if name in write_tools else "after_perceive"


async def _agent_started_extra(agent) -> dict:
    """agent.started 的附加字段：携带模式/角色及工作流节点位置信息。

    节点子代理不经 spawn_subagent 工具调用落库，前端无法按消息序定位其卡片：
    - workflow_program_id：所属程序，卡片挂到同轮该程序的工作流卡附近；
    - spawn_message_id：派发时刻 = 线程首条消息（任务说明）的 id。派发前的主线程消息都已落库（见
      _spawn 的 flush 屏障），其 id 均小于它；卡片据此放在派发前最后一条消息之后。
    - subagent_mode / subagent_role：子代理真实执行模式与角色，保证只读/计划模式与续跑/未落位卡片角色准确。
    两者都由数据库事实推导，实时事件与 REST 回填（子代理列表）结果一致。
    只读查询，失败只记日志，绝不阻塞子代理启动。
    """
    extra: dict = {}
    if getattr(agent, "subagent_mode", None):
        extra["subagent_mode"] = str(agent.subagent_mode)
    if getattr(agent, "subagent_profile_name", None):
        extra["subagent_profile_name"] = agent.subagent_profile_name
    if getattr(agent, "subagent_role", None):
        extra["subagent_role"] = str(agent.subagent_role)
    node_id = getattr(agent, "workflow_node_id", None)
    if not node_id:
        return extra
    try:
        from app.orchestration.workflow import store as workflow_store

        brief = (await workflow_store.node_briefs([int(node_id)])).get(int(node_id))
        program_id = brief.get("program_id") if brief else None
        if program_id is not None:
            extra["workflow_program_id"] = int(program_id)
    except Exception:
        logger.debug("[agent] 工作流节点程序编号解析失败(非阻塞) node=%s", node_id, exc_info=True)
    agent_id = getattr(agent, "id", None)
    if agent_id is not None:
        try:
            from sqlalchemy import func, select

            from app.persistence.database import async_session_factory
            from app.persistence.models.message import Message

            async with async_session_factory() as s:
                spawn_id = (
                    await s.execute(select(func.min(Message.id)).where(Message.thread_id == int(agent_id)))
                ).scalar()
            if spawn_id is not None:
                extra["spawn_message_id"] = int(spawn_id)
        except Exception:
            logger.debug("[agent] 派发时刻解析失败(非阻塞) agent=%s", agent_id, exc_info=True)
    return extra


# ── plan-474-2105：身份二次防御 ──────────────────────────────
# 工具 schema 在组装时已按身份剥离（subagent_tools.strip_for_subagent），
# 但「类型工具白名单」「历史 profile 配置」
# 「自定义权限模式」都可能把工具名重新塞回来。这里按调用方身份再拦一次：
# 剥离解决「模型看不到」，本守卫解决「看到了也执行不了」。
# plan-549-2281：子会话的创建与控制已下线，旧 _SUBSESSION_DENIED 随之删除——
# 不再有任何创建 / 操作子会话的工具可被重新塞回。
_SUBAGENT_DENIED: frozenset[str] = frozenset({
    # 子代理只能通过 report_to_leader 向主代理求助，不得直接打扰用户
    "ask_user_question",
    # 不得派生下级执行体，也不得碰子会话（历史名保留：旧会话回放仍可能出现）
    "create_subsession", "send_to_subsession", "get_subsession_progress", "interrupt_subsession",
    "message_main", "message_peer",
    "spawn_subagent", "collect_results", "subagent_inspect", "cancel_subagent",
    "send_to_subagent", "resume_subagent",
})


def _interruptible_for(tool_name: str, args: dict) -> str:
    """邮箱打断档位（plan-474-2105）。

    返回值与 engine.request_interrupt / 本模块的让出分派一致：
      · never  —— 默认：不打断，消息留在注入队列，动作结束后、下一次 LLM 调用前立刻生效；
      · detach —— 前台同步命令（含 sleep）：进程转后台，控制权让回主代理；
      · abort  —— 明确在「等待」的工具（terminal_bg_status 的 wait_until_done）：直接结束等待。

    plan-20261020-bgtask：此前除写工具外一律 abort，连 todo_write / fs_read / 浏览器与电脑操控这类
    瞬间完成、且带副作用的工具也会被取消——动作已经发生、结果却被丢掉，模型还会据此重复操作。
    现在只有白名单里真正在等的工具才允许让出，其余一律不打断。
    """
    if tool_name == "terminal_exec":
        raw = args.get("waitForCompletion")
        if isinstance(raw, str):
            is_bg = raw.strip().lower() in ("false", "0", "no")
        else:
            is_bg = raw is False
        # 后台启动瞬间返回 shell_id：取消它会让进程已启动、模型却拿不到 shell_id
        return "never" if is_bg else "detach"
    if tool_name == "terminal_bg_status":
        raw = args.get("wait_until_done")
        waiting = raw.strip().lower() not in ("false", "0", "no", "") if isinstance(raw, str) else bool(raw)
        return "abort" if waiting else "never"
    return "never"


# plan-20261020-bgtask：邮箱消息类型 → 让出等待时给模型看的来源说明
# plan-549-2281：子代理成为唯一执行体，它的提问也走 P0 打断（替代原子会话提问）。
_INTERRUPT_SOURCE_LABEL: dict[str, str] = {
    "subagent_question": "收到子代理提问",
    "subagent_completion": "有子代理已结束",
    "main_reply": "收到主会话答复",
    "bg_command_done": "有后台命令已结束",
    "bg_command_stopped": "有后台命令已被停止",
}


def _interrupt_source_label(source: str) -> str:
    return _INTERRUPT_SOURCE_LABEL.get(source, "收到新的系统消息")


def _deny_tool_for_identity(tool_name: str, *, is_subsession: bool, is_subagent: bool) -> str:
    """按调用方身份返回拒绝文案；允许时返回空串。"""
    if is_subagent and tool_name in _SUBAGENT_DENIED:
        return (
            f"Error: 子代理无权调用工具 {tool_name}。"
            "需要主代理决策时用 report_to_leader(kind=\"question\")，"
            "需要用户决策时把问题写进最终结论，由主代理转达。不要重试本工具。"
        )
    # plan-549-2281：子会话的创建与控制已下线，_SUBSESSION_DENIED 随之删除——
    # 历史挂靠会话仍在跑，但它们拿不到任何子会话工具，无需再按身份二次拦截。
    # 仍按「旧口径 + report_to_leader」拦：挂靠会话没有 subagent_comm，调用它只会拿到未知工具。
    if is_subsession and (tool_name in _SUBAGENT_DENIED or tool_name == "report_to_leader"):
        return (
            f"Error: 该会话无权调用工具 {tool_name}。"
            "需要主代理决策时把问题写进最终结论，由主代理决定自己回答还是转问用户。不要重试本工具。"
        )
    return ""


async def _poll_cancel(task: asyncio.Task, cancel_event: asyncio.Event | None):
    """等待工具任务完成；期间监听取消信号，命中则取消底层任务（停止按钮对长工具即时生效）。

    plan-20261019-desktop-precision：改为同时等待「任务完成 / 取消信号」两个事件。此前每 0.2 s 轮询一次，
    任何工具（包括 1 ms 级的读窗口、读文件）都要等到下一个轮询点才返回，每次调用白白多出最多 0.2 s。
    """
    if cancel_event is None:
        return await task
    if cancel_event.is_set():
        task.cancel()
        raise asyncio.CancelledError("cancelled by user")
    waiter = asyncio.ensure_future(cancel_event.wait())
    try:
        done, _ = await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        if not waiter.done():
            waiter.cancel()
    if task not in done:
        task.cancel()
        raise asyncio.CancelledError("cancelled by user")
    return await task


async def _poll_cancel_or_wake(
    task: asyncio.Task,
    cancel_event: asyncio.Event | None,
    wake_event: asyncio.Event | None = None,
):
    """等待工具任务；同时监听「用户取消」与「邮箱打断」两个信号。

    返回值 `(结果, wake_reason)`：
      · 正常完成 → (result, None)
      · 用户取消 → 取消底层任务并抛 CancelledError（与原 `_poll_cancel` 一致）
      · 邮箱打断 → (None, "mailbox")，底层任务保持运行，由调用方按档位决定
        转后台（detach）还是取消放弃（abort）——见 `_interruptible_for`。
    """
    if cancel_event is None and wake_event is None:
        return await task, None
    waiters: dict[str, asyncio.Future] = {}
    if cancel_event is not None:
        waiters["cancel"] = asyncio.ensure_future(cancel_event.wait())
    if wake_event is not None:
        waiters["wake"] = asyncio.ensure_future(wake_event.wait())
    try:
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("cancelled by user")
        done, _ = await asyncio.wait({task, *waiters.values()}, return_when=asyncio.FIRST_COMPLETED)
        if "cancel" in waiters and waiters["cancel"] in done:
            raise asyncio.CancelledError("cancelled by user")
        if task in done:
            return await task, None
        return None, "mailbox"
    except asyncio.CancelledError:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        raise
    finally:
        for w in waiters.values():
            if not w.done():
                w.cancel()


# ── plan-522-2209：工具并行执行 ──────────────────────────────
# 并发上限硬编码 4：只读工具的实际瓶颈是磁盘 / 网络 / SQLite 读，4 路足以把
# 「一条消息里 3 个 fs_read」的串行等待压掉，再多只会让单次工具的输出洪峰挤占上下文，
# 并不会更快。不引入新配置项，避免多一个需要用户理解的旋钮。
_PARALLEL_TOOL_LIMIT = 4

# 取消时给「未启动的调用」补的合成结果。历史里不能出现「有 tool_call 无 tool_result」
# 的孤儿，否则下一次请求会被网关以「消息序列不合法」拒绝。
ABORTED_BEFORE_DISPATCH = "Error: tool call aborted before dispatch"

# 无论是否标记并发安全都不得并行的工具：特判通道（子代理 / 工作流 / 上报）
# 与互斥交互（结构化提问）。这些调用在原循环里走独立分支且带 user-visible 副作用，
# 并行只会打乱它们的时序。
_NEVER_PARALLEL_TOOLS: frozenset[str] = frozenset({
    "ask_user_question",
    "report_to_leader",
    "spawn_subagent", "collect_results", "subagent_inspect", "cancel_subagent",
    "send_to_subagent", "resume_subagent",
}) | frozenset(WORKFLOW_TOOL_NAMES)


def _parallel_batches(
    tool_calls: list[dict],
    *,
    approval_mode: str,
    permission_mode: str,
    workspace: str,
    is_subagent: bool,
    is_subsession: bool,
) -> list[list[int]]:
    """把本步的工具调用切成可并行的批次（返回下标组）。

    规则：连续的「并发安全且确定免审」调用成一批；遇到不满足的调用即断开（形成屏障），
    该调用自己不参与并行。只有长度 ≥ 2 的组才值得并行——单个调用并行了也没有收益，
    反而多套一层任务。

    plan-522-2209：只看静态标记与策略矩阵，不查 exec_policy 规则（要 db 会话）——
    规则只会让判定更宽松，这里保守处理，最多少并行几个调用。
    """
    from .agent_loop import tool_registry

    # 判定上下文：只需裁决用到的字段，不构造真实 ToolContext（它要 db 会话，此处不该开）
    stub = SimpleNamespace(
        approval_mode=approval_mode,
        permission_mode=permission_mode,
        workspace_root=workspace,
        is_subagent=is_subagent,
        is_subsession=is_subsession,
    )
    batches: list[list[int]] = []
    current: list[int] = []
    for idx, tc in enumerate(tool_calls):
        name = str(tc.get("name") or "")
        args = tc.get("arguments", {}) or {}
        safe = name not in _NEVER_PARALLEL_TOOLS and not _deny_tool_for_identity(
            name, is_subsession=is_subsession, is_subagent=is_subagent,
        )
        tool = tool_registry.get(name) if safe else None
        safe = bool(safe and tool is not None and getattr(tool, "concurrency_safe", False))
        if safe and isinstance(args, dict):
            try:
                # 审批是互斥交互（一张卡对应一次决定）：询问档下的只读外部读取
                # 也会弹卡，这类调用必须独占，不能与批内其它调用同时等用户。
                safe = can_run_in_parallel(name, args, stub, risk_level=tool.risk_level)
            except Exception:  # noqa: BLE001 — 判定异常时按独占处理（保守）
                logger.debug("[agent] 并行判定失败 tool=%s", name, exc_info=True)
                safe = False
        if safe:
            current.append(idx)
            continue
        if len(current) >= 2:
            batches.append(current)
        current = []
    if len(current) >= 2:
        batches.append(current)
    return batches


async def _run_parallel_batch(
    batch: list[tuple[int, dict, str]],
    *,
    step: int,
    workspace: str,
    session_id: int,
    turn_id: int,
    agent_id: int,
    agent_name: str,
    agent,
    permission_mode: str,
    approval_mode: str,
    sandbox_mode: str,
    reasoning_effort: str | None,
    model_name: str,
    cancel_event: asyncio.Event | None,
    read_cache,
    is_subagent: bool,
    is_subsession: bool,
    subagent_title: str = "",
    workspace_read_only: bool = False,
) -> tuple[dict[int, tuple["ToolResult", int]], list[str]]:
    """并行执行一批调用，返回 ({下标: (结果, 耗时毫秒)}, 批内按序排列的钩子注入文本)。

    plan-522-2209：这里只做**执行**——落库、messages 追加、post 钩子、回滚记账、呈现
    全部留在原循环的提交段按模型返回顺序串行完成（历史必须可复现）。因此每路
    执行体只读共享状态：文件系统、索引、网络；写库经由独立的 async_session_factory
    会话，不碰主 db。
    """
    from .agent_loop import (
        async_session_factory, hook_service, log_tool_error, settings, summarize_args, tool_executor,
    )

    from app.orchestration.tools.base import ToolResult as _TR

    results: dict[int, tuple[_TR, int]] = {}
    # pre_tool_use 的注入文本按批内下标回填（并行收集、事后保序），与串行路径同一语义
    injected: list[tuple[int, str]] = []
    sem = asyncio.Semaphore(min(_PARALLEL_TOOL_LIMIT, len(batch)))

    async def _one(idx: int, tc: dict, call_key: str) -> tuple[int, _TR, int]:
        name = str(tc.get("name") or "")
        args = tc.get("arguments", {}) or {}
        aborted = _TR(ok=False, output="", error=ABORTED_BEFORE_DISPATCH, error_code="INTERNAL")
        if cancel_event is not None and cancel_event.is_set():
            return idx, aborted, 0
        async with sem:
            # 排队期间可能被取消：未启动的调用直接补合成结果，不再占资源
            if cancel_event is not None and cancel_event.is_set():
                return idx, aborted, 0
            t0 = time.monotonic()
            task: asyncio.Task | None = None
            try:
                async with async_session_factory() as tdb:
                    # pre_tool_use 钩子仍在执行前跑，每路用自己的会话（不碰主 db）。
                    # 注入文本只收集不追加，由提交段按模型返回顺序并入 _pending_reminders。
                    try:
                        for _hr in await hook_service.run_hooks(
                            tdb, "pre_tool_use",
                            {"tool": name, "args": args,
                             "session_id": session_id, "turn_id": turn_id},
                            matcher_key=name,
                        ):
                            _inj = (_hr or {}).get("inject")
                            if _inj:
                                injected.append((idx, _inj))
                    except Exception:
                        logger.debug("[agent] pre_tool_use 钩子执行失败(不阻断)", exc_info=True)
                    ctx = ToolContext(
                        workspace_root=workspace, session_id=session_id,
                        task_id=turn_id, agent_id=agent_id, agent_name=agent_name,
                        cancel_event=cancel_event,
                        db=tdb,
                        permission_mode=permission_mode,
                        approval_mode=approval_mode,
                        sandbox_mode=sandbox_mode,
                        workspace_read_only=workspace_read_only,
                        reasoning_effort=reasoning_effort,
                        # 只读工具不产生增量输出（on_tool_output 只有 terminal_exec 消费）
                        on_tool_output=None,
                        model_name=model_name,
                        turn_id=turn_id,
                        read_cache=read_cache,
                        is_subagent=is_subagent,
                        is_subsession=is_subsession,
                        # plan-549-2281 修复：并行批路径同样要带子代理任务标题——
                        # 此前只给串行路径传了 subagent_title，只读工具走并行批时审批卡
                        # 就退回「子代理 #N」而没有标题（两边渲染不一致）。
                        subagent_title=subagent_title,
                    )
                    task = asyncio.ensure_future(tool_executor.execute(
                        tool_name=name, args=args, call_key=call_key,
                        agent=agent, ctx=ctx,
                        on_approval_request=None,
                        llm_call_id=tc.get("id"),
                    ))
                    result, _ = await asyncio.wait_for(
                        _poll_cancel_or_wake(task, cancel_event, None),
                        timeout=settings.tool_exec_timeout_sec,
                    )
            except asyncio.TimeoutError:
                if task is not None:
                    task.cancel()
                logger.error(
                    "[tool.error] phase=timeout turn=%s step=%s tool=%s call_key=%s 超时(%ss) args=%s",
                    turn_id, step, name, call_key,
                    settings.tool_exec_timeout_sec, summarize_args(args),
                )
                result = _TR(
                    ok=False, output="",
                    error=f"[工具执行超时({settings.tool_exec_timeout_sec}s)] {name}",
                    error_code="TIMEOUT",
                )
            except asyncio.CancelledError:
                if task is not None:
                    task.cancel()
                result = _TR(ok=False, output="", error="[已被用户中断]", error_code="INTERNAL")
            except Exception as exc:  # noqa: BLE001 — 单个调用异常不能炸掉整批
                if task is not None:
                    task.cancel()
                log_tool_error(
                    turn_id=turn_id, step=step, tool_name=name,
                    call_key=call_key, exc=exc, args=args, phase="execute.parallel",
                )
                result = _TR(
                    ok=False, output="",
                    error=f"[工具执行异常] {type(exc).__name__}: {exc}",
                    error_code="INTERNAL",
                )
            return idx, result, int((time.monotonic() - t0) * 1000)

    gathered = await asyncio.gather(*(_one(i, tc, ck) for i, tc, ck in batch), return_exceptions=True)
    for item in gathered:
        if isinstance(item, BaseException):
            continue
        idx, result, dur = item
        results[idx] = (result, dur)
    # 兜底：任何没拿到结果的调用补合成结果——宁可报「已中止」，也不能留下孤儿调用
    for i, _tc, _ck in batch:
        results.setdefault(i, (
            _TR(ok=False, output="", error=ABORTED_BEFORE_DISPATCH, error_code="INTERNAL"), 0,
        ))
    return results, [text for _i, text in sorted(injected, key=lambda x: x[0])]


async def _already_done(value):
    """plan-522-2209：把已算好的结果包成「立刻完成的任务」。

    并行批已执行完的调用走这里回到原来的等待 / 异常 / 运行态清理路径——不复制一套
    提交流程，提交只有一条代码路径可言，避免并行与串行两处行为漂移。
    """
    return value


async def _append_aborted_tool_calls(
    db, tool_calls: list[dict], *, start_index: int,
    session_id: int, turn_id: int, thread_id: int | None,
    agent_id: int, agent_name: str,
    messages: list | None = None,
    done_results: dict[int, "tuple[ToolResult, int]"] | None = None,
    callkeys: dict[int, str] | None = None,
) -> None:
    """plan-522-2209：中断时给「还没提交的调用」补结果，保证历史里没有孤儿。

    为什么必须补：中断时本步的 assistant 消息已经带着全部 tool_calls 追加进上下文，
    若只 return 而不补 tool 消息，历史里就会留下「有 tool_call 无 tool_result」的孤儿，
    下一次请求会被网关以消息序列不合法拒绝，用户看到的是任务莫名中断且无法继续。

    已经并行执行完的调用不能一律报「已中止」——它的真实结果仍有效，只是没轮到提交；
    这类调用按真实结果补记，只有确实未启动的才补 ABORTED_BEFORE_DISPATCH。
    """
    from .agent_loop import _present_tool_output, message_service

    done_results = done_results or {}
    callkeys = callkeys or {}
    for _idx in range(start_index, len(tool_calls)):
        tc = tool_calls[_idx]
        name = str(tc.get("name") or "")
        _done = done_results.get(_idx)
        if _done is not None:
            result, dur = _done
            ok, output, error = bool(result.ok), str(result.output or ""), str(result.error or "")
            # 与正常提交路径同一份呈现文本（plan-156-620）：否则同一次调用在
            # 「已提交」与「中断补记」两条路径下落库的形态不同，重建历史时会不一致。
            output = _present_tool_output(
                output, tool_name=name, session_id=session_id, call_key=callkeys.get(_idx) or "",
            ) if output else output
        else:
            ok, output, error, dur = False, "", ABORTED_BEFORE_DISPATCH, 0
        call_key = callkeys.get(_idx) or ("tc_" + uuid.uuid4().hex[:12])
        # 上下文与落库用同一份文本：只追加到 messages 而不落库会让两侧不一致
        _model_content = output if ok and output else (error or "")
        if messages is not None:
            messages.append(ChatMessage(
                role="tool", content=_model_content,
                name=name, tool_call_id=tc.get("id", ""),
            ))
        try:
            await message_service.create_message(
                db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                sender_type=SenderType.AGENT.value, sender_id=agent_id,
                msg_type=MsgType.TOOL_CALL.value,
                content={"tool": name, "args": tc.get("arguments") or {}, "call_key": call_key,
                         "agent_name": agent_name},
                buffered=True,
            )
            await message_service.create_message(
                db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
                sender_type=SenderType.AGENT.value, sender_id=agent_id,
                msg_type=MsgType.TOOL_RESULT.value,
                content={"tool": name, "call_key": call_key, "ok": ok,
                         "output": output, "error": error, "duration_ms": dur,
                         "agent_name": agent_name},
                buffered=True,
            )
        except Exception:  # noqa: BLE001 — 补记录失败不影响中断本身
            logger.debug("[agent] 中断补记工具结果失败 tool=%s", name, exc_info=True)


# 产出屏幕截图的工具前缀：电脑操控与内置浏览器（用户附件、view_image 读的图不在此列）
