"""会话配对校验与上下文压缩。"""
import logging
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger("app.orchestration.agent_loop")


def _is_memory_pairing_balanced(messages: list, k: int) -> bool:
    """内存 ChatMessage 版的「切点配对平衡」判定（逻辑对齐
    `context_compressor._is_pairing_balanced`）。

    - 压缩区 [0,k) 内每个 assistant(tool_calls) 都必须在压缩区内配对闭合；
    - 保留区 [k:] 内不允许出现孤立 tool 消息（其 assistant(tool_calls) 落在压缩区）。
    """
    open_ids: set[str] = set()
    for m in messages[:k]:
        if m.role == "assistant" and m.tool_calls:
            for tc in m.tool_calls:
                tid = tc.get("id")
                if tid:
                    open_ids.add(str(tid))
        elif m.role == "tool" and m.tool_call_id:
            open_ids.discard(str(m.tool_call_id))
    if open_ids:
        return False

    seen_calls: set[str] = set()
    for m in messages[k:]:
        if m.role == "assistant" and m.tool_calls:
            for tc in m.tool_calls:
                tid = tc.get("id")
                if tid:
                    seen_calls.add(str(tid))
        elif m.role == "tool" and m.tool_call_id:
            if str(m.tool_call_id) not in seen_calls:
                return False
    return True


def _prune_messages_for_compaction(messages: list, retain_tokens: int) -> list:
    """plan-278-1391：压缩成功后按保留预算裁剪「本轮内存消息」。

    根因修复：落库式压缩把被压缩消息记入 shared_context.compacted_ids，只在**下一轮**
    上下文重建时生效；本轮内存 messages 若不裁剪，真实 prompt 占用几乎不下降，
    于是每步都判定「超阈值」而反复触发压缩（可压范围耗尽后收益断崖式衰减）。

    策略（只扩大保留区，绝不拆散工具回合）：
    1. 系统/开发者消息（系统提示、分层上下文）全部保留；
    2. 其余消息从尾部向前累计 token 至 retain_tokens 得初始切点；
    3. 切点向前回退到 tool 配对平衡位置；
    4. 按原顺序重组（保持消息相对次序），返回裁剪后的列表。

    plan-282-0: 累计用「有效口径」——reasoning_content 计入估算后，旧工具回合的
    thinking（出站会被 build_api_copy 剥离）不应再白吃保留预算，否则内存裁剪会把
    真正的对话挤出去、却留下不占真实体积的旧 thinking。

    注意：仅作用于内存，落库消息与 compacted_ids 不变，前端压缩卡片/还原不受影响。
    """
    from app.orchestration.token_counter import (
        estimate_message_tokens, rough_token_estimate,
    )
    from app.orchestration.compaction import _REASONING_KEEP_TOOL_ROUNDS

    if len(messages) <= 1:
        return messages
    body = [m for m in messages if m.role not in ("system", "developer")]
    if not body:
        return messages

    # 旧 reasoning 分界线：索引 < cutoff 的 assistant reasoning 出站时会被剥离，
    # 核算时只计消息结构开销（与 compaction.strip_stale_reasoning 同一语义）。
    cutoff = 0
    seen_rounds = 0
    for i in range(len(body) - 1, -1, -1):
        m = body[i]
        if m.role == "assistant" and m.tool_calls:
            seen_rounds += 1
            if seen_rounds >= _REASONING_KEEP_TOOL_ROUNDS:
                cutoff = i
                break

    def _eff_tokens(idx: int) -> int:
        """单条消息的有效 token（旧工具回合的 reasoning 只计结构开销）。"""
        m = body[idx]
        if idx < cutoff and m.role == "assistant" and m.reasoning_content:
            return estimate_message_tokens(m) - rough_token_estimate(str(m.reasoning_content))
        return estimate_message_tokens(m)

    keep_from = len(body)
    acc = 0
    for i in range(len(body) - 1, -1, -1):
        acc += _eff_tokens(i)
        keep_from = i
        if acc >= retain_tokens:
            break
    if keep_from == 0:
        return messages  # 全部都在保留预算内，无需裁剪

    k = keep_from
    while k > 0 and not _is_memory_pairing_balanced(body, k):
        k -= 1
    if k == 0:
        return messages

    kept_ids = {id(m) for m in body[k:]}
    return [m for m in messages if m.role in ("system", "developer") or id(m) in kept_ids]


def resolve_compact_thresholds(agent_window: int, ratio: float) -> dict:
    """压缩阈值解析（纯函数，诊断日志与前置/后置检查共用）。

    返回：{configured, pre_threshold, post_threshold}

    阈值口径只有一条：**总窗口 × 设置里的百分比**（plan-599-2520）。
    「单次最大输出」不参与计算——它只决定请求里的 max_tokens，不会占用
    输入预算；把它从阈值里预扣会让用户在远低于设置比例时就被压缩。

    真实事故：本机 450K 窗口 + 128K 输出上限 + 设置 90%，旧公式把
    `min(128000, 阈值以上余量 45000, 窗口 15% 67500)` 当输出预留扣掉，
    前置触发点变成 360000（80%），而界面显示的「已使用」才 34xK（76%）——
    用户看到的就是「设 90%，70 多就压缩」。更早一版用 `min(max_out, 窗口//4)`
    时，512K 窗口的触发点被压到 65%。

    真正超窗的兜底不靠预留，而是模型报 context overflow 时的紧急压缩。
    """
    window = max(0, int(agent_window))
    configured = max(0, int(window * max(0.0, float(ratio))))
    return {
        "configured": configured,
        # 前置与后置同口径：都按「已使用 / 总窗口 >= 设置百分比」触发
        "pre_threshold": configured,
        "post_threshold": configured,
    }


def resolve_used_tokens(*, est_raw: int, calib: float,
                        last_est_raw: int = 0, last_real_prompt: int = 0) -> int:
    """前置检查用的「已使用」token 口径（纯函数）。

    有上一次 API 返回的真实 prompt_tokens 时，以它为基数，只把「本次新增
    内容」按估算补上；没有真实值时才退回「全量估算 × 校准系数」。

    为什么不能只用全量估算：估算系数的偏差会随历史长度被重复放大
    （实测 calib=1.246 时，296K 的历史被估成 369K，而真实占用只有 344K），
    于是「界面显示 76%」与「前置判断 82%」对不上，用户看到的就是提前压缩。
    """
    raw = max(0, int(est_raw))
    factor = float(calib or 1.0)
    if last_real_prompt > 0 and last_est_raw > 0:
        # 增量部分仍需校准：raw 估算对中文/工具结果系统性偏低或偏高
        delta = max(0, raw - int(last_est_raw))
        return max(0, int(last_real_prompt) + int(delta * factor))
    return max(0, int(raw * factor))


async def _compact_persistent_or_fallback(
    db: AsyncSession, *, session_id: int, provider, agent_window: int,
    used_tokens: int | None, agent_id: int, agent_name: str,
    turn_id: int, messages: list, trigger: str = "pressure",
    reply_language: str = "auto",
    thread_id: int | None = None, agent_kind: str = "main",
    tool_schemas: list | None = None,
) -> tuple[dict | None, list]:
    """优先落库式压缩（v30，参照 deepseek-harness compaction）。

    成功时：落库 SUMMARY 消息 + 更新 shared_context.compacted_ids（下轮上下文
    重建自动跳过被压缩消息并注入 checkpoint），并把 checkpoint 摘要注入当前
    内存 messages（本轮剩余 step 立即可见），广播 compact.summary。
    失败时：回退旧内存式 auto_compact / emergency_compact（不落库）。

    plan-560-2311 A2：子代理（thread_id 非空或 agent_kind != "main"）**不做落库式压缩**。
    compact_session / emergency_compact_session 取的是 `_fetch_main_messages`（主线程
    `thread_id IS NULL` 的消息），会把主会话历史遮蔽、把 SUMMARY 卡片写回主线程并
    改写主会话 shared_context——子代理自己的线程却完全没被压缩。因此子代理直接返回
    (None, messages)，由下方内存式回退只裁剪自己的上下文。

    Returns:
        (result, messages)：result 非 None 表示落库式压缩成功。
    """
    from .agent_loop import broadcast

    # plan-19-82: checkpoint 前言按本轮语言选择（中文会话用中文前言，避免英文污染回复语言）
    _result: dict | None = None
    _current_tasks = [m.model_copy(deep=True) for m in messages if m.context_kind == "current_task"]
    # plan-560-2311 A2：非主线程不能落库式压缩（原因见 docstring），交由内存式回退
    _persistent_allowed = thread_id is None and agent_kind == "main"
    # plan-19-82 步骤5: 固定开销（system/developer + 工具规则）实测值——压缩不会动它们，
    # 必须先扣除再判定目标可达性，否则会「压不动却反复压」。
    from app.orchestration.token_counter import (
        estimate_fixed_overhead_tokens as _fixed_of, estimate_tools_tokens as _est_tools,
    )
    # plan-20261115-compact-tools：tools schema 随请求独立传给 provider、不属于 messages，
    # 但确实占窗口（实测 57 个工具占掉近半 prompt）。压缩的验收与预算扣除必须与触发侧
    # （本文件 `_est_raw = _est_tokens(api_messages) + _tools_tokens`）同口径，否则
    # post_compact_ratio / target_reached 系统性偏低——「自报已达标、实际仍高位」。
    _tools_overhead = _est_tools(tool_schemas or [])
    _fixed_overhead = _fixed_of(
        [m for m in messages if m.context_kind != "checkpoint"]) + _tools_overhead
    try:
        from app.persistence.models.message import Session as _SessRow
        from app.orchestration.context_compressor import compact_session, emergency_compact_session
        _sess = await db.get(_SessRow, session_id) if _persistent_allowed else None
        if _sess is not None:
            # plan-20261109-compact-structure：先提交已执行结果，再按稳定来源绑定同一快照。
            from app.persistence.write_behind import write_behind as _wb
            await _wb.get(session_id, turn_id).flush()
            from app.orchestration.context_memory import _fetch_main_messages
            from app.orchestration.checkpoint_projection import bind_runtime_sources
            _source_ctx = _sess.shared_context or {}
            _rows = await _fetch_main_messages(db, session_id, limit=None,
                                               min_id=int(_source_ctx.get("compacted_floor") or 0),
                                               include_ids=_source_ctx.get("compacted_exceptions") or [])
            messages = bind_runtime_sources(messages, _rows)
            if trigger == "context-overflow":
                _result = await emergency_compact_session(
                    db, session=_sess, provider=provider, context_window=agent_window,
                    used_tokens=used_tokens, agent_id=agent_id, agent_name=agent_name,
                    turn_id=turn_id, language=reply_language,
                    # plan-560-2311 A4：与 pressure 路径同源传固定开销，口径一致
                    fixed_overhead_tokens=_fixed_overhead, source_messages=_rows,
                )
            else:
                _result = await compact_session(
                    db, session=_sess, provider=provider, context_window=agent_window,
                    used_tokens=used_tokens, agent_id=agent_id, agent_name=agent_name,
                    turn_id=turn_id, trigger=trigger, language=reply_language,
                    fixed_overhead_tokens=_fixed_overhead, source_messages=_rows,
                )
    except Exception:
        logger.warning("[agent] turn=%s %s 落库式压缩失败，回退内存式", turn_id, trigger, exc_info=True)
        _result = None

    if _result is not None:
        # plan-20261109-compact-structure：只按同一次持久化遮蔽范围投影，不再独立估算裁剪。
        from app.orchestration.checkpoint_projection import load_checkpoints, project_checkpoints
        from app.orchestration.token_counter import estimate_messages_tokens
        await db.refresh(_sess)
        _checkpoints = await load_checkpoints(db, _sess.shared_context or {})
        messages = project_checkpoints(messages, _checkpoints, _result["shadowed_ids"])
        # plan-20261115-compact-tools：对外广播的 post_compact_ratio 也必须计入 tools schema
        # （与触发侧 `_est_tokens(api_messages) + _tools_tokens` 同口径），否则压缩卡
        # 显示的比例会比其他地方的占用率低一截，看起来「压完就很空」。
        _after_tokens = estimate_messages_tokens(messages) + _tools_overhead
        _post_ratio = round(_after_tokens / agent_window * 100, 1) if agent_window else None
        logger.info("[agent] stage=context_projection turn=%s compaction=%s messages=%d tokens=%d",
                    turn_id, _result["compaction_id"], len(messages), _after_tokens)
        await broadcast(session_id, {
            "event": "compact.summary",
            "payload": {
                "agent_id": agent_id, "agent_name": agent_name, "turn_id": turn_id,
                "compaction_id": _result.get("compaction_id"),
                "index": _result.get("index"),
                "shadowed_range": ([min(_result["shadowed_ids"]), max(_result["shadowed_ids"])]
                                   if _result.get("shadowed_ids") else None),
                "shadowed_seqs": _result.get("shadowed_ids"),
                "shadowed_tokens": _result.get("shadowed_tokens"),
                "saved_tokens": _result.get("saved_tokens"),
                "summary_message_id": _result.get("summary_message_id"),
                "summary": (_result.get("summary") or "")[:300],
                "summary_source": _result.get("summary_source"),
                "trigger": _result.get("trigger"),
                "used_tokens": used_tokens,
                "context_window": agent_window,
                "ratio": round((used_tokens or 0) / agent_window * 100, 1) if agent_window else None,
                # plan-19-82: 压缩后占用率（验收口径：应落入 10%-15% 目标区间）
                "post_compact_ratio": _post_ratio,
                "rounds": _result.get("rounds"),
            },
        })
    else:
        if trigger == "context-overflow":
            from app.orchestration.compaction import emergency_compact
            messages = emergency_compact(messages, agent_window, reply_language)
        else:
            from app.orchestration.compaction import auto_compact
            messages = await auto_compact(messages, agent_window, provider,
                                          language=reply_language)
        # plan-20261109-compact-structure：内存回退也不能只用泛化的“继续”替代本轮真实约束。
        if _current_tasks and not any(m.context_kind == "current_task" for m in messages):
            _prefix = [m for m in messages if m.role in ("system", "developer")]
            _body = [m for m in messages if m.role not in ("system", "developer")]
            messages = _prefix + _current_tasks + _body
        from app.orchestration.compaction import finalize_compacted_messages
        _memory_checkpoints = [m for m in messages if m.context_kind == "checkpoint"]
        if len(_memory_checkpoints) > 1:
            from app.orchestration.checkpoint_projection import project_checkpoints
            _combined = _memory_checkpoints[-1].model_copy(update={
                "content": "\n\n".join(dict.fromkeys(m.content or "" for m in _memory_checkpoints))})
            messages = project_checkpoints(messages, [_combined])
        messages = finalize_compacted_messages(messages, reply_language)
    return _result, messages
