"""历史窗口与嵌入式附件。"""
import logging
import base64
from pathlib import Path
from sqlalchemy.ext.asyncio import AsyncSession
from app.services.attachment_service import run_attachment_io

from .context_bundle import (
    HISTORY_ROLE_AGENT_TEXT,
    HISTORY_ROLE_DISPLAY_ONLY,
    HISTORY_ROLE_SYSTEM_INPUT,
    _attachment_abs_path,
    resolved_history_role,
)
from .context_ta3 import (
    _ta3_rewrite_tool_names,
)

logger = logging.getLogger("app.orchestration.context_manager")


# v15: 多模态图片注入上限（防单次请求过大）
_MAX_INLINE_IMAGES = 4
_MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024  # 4MB/张


def _load_inline_image_blocks(attachments: list[dict]) -> tuple[list[dict], list[str]]:
    """把图片附件读成 image_url 内容块（供多模态模型直接看图）。

    返回 (blocks, notes)：notes 记录被跳过图片的原因，注入上下文让 AI 知情。
    """
    from app.core.config import settings
    from app.services.attachment_service import guess_upload_mime
    from app.services.doc_parser import is_image, is_raster_image

    try:
        root = Path(settings.uploads_dir).resolve()
    except (OSError, ValueError):
        return [], []
    blocks: list[dict] = []
    notes: list[str] = []
    for a in attachments:
        if not isinstance(a, dict):
            continue
        rel = str(a.get("path") or "")
        filename = str(a.get("filename") or "")
        if not rel or not is_image(filename or rel):
            continue
        # plan-20261213-collab-queue-attachments：SVG 为矢量文本，直接作为 image_url 发送会被视觉 API 拒收。
        if not is_raster_image(filename or rel):
            notes.append(f"- {filename}: 矢量图（SVG），请通过读取工具按文本查看源码")
            continue
        if len(blocks) >= _MAX_INLINE_IMAGES:
            notes.append(f"- {filename}: 超出单次注入图片上限({_MAX_INLINE_IMAGES}张)，未直接附带")
            continue
        try:
            target = (root / rel).resolve()
            target.relative_to(root)
        except (OSError, ValueError):
            notes.append(f"- {filename}: 路径非法({rel})，未直接附带")
            continue
        if not target.is_file():
            notes.append(f"- {filename}: 文件不存在({rel})，未直接附带")
            continue
        size = target.stat().st_size
        if size > _MAX_INLINE_IMAGE_BYTES:
            notes.append(f"- {filename}: 图片过大({size // 1024 // 1024}MB)，未直接附带")
            continue
        try:
            b64 = base64.b64encode(target.read_bytes()).decode("ascii")
        except OSError:
            notes.append(f"- {filename}: 读取失败，未直接附带")
            continue
        mime = str(a.get("mime_type") or "") or guess_upload_mime(target.name)
        if mime == "application/octet-stream":
            mime = "image/png"
        blocks.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}})
    return blocks, notes


async def append_replay(
    *, db: AsyncSession, session, bundle, user_message: str, multimodal: bool,
    effective_model_id: int | None, available_tools: set[str] | None,
    ta3_meta, _reply_lang: str, _ta3_sys: dict[str, str], _ta3_reminders: list[str],
) -> None:
    """填充本轮历史窗口，保留原有失败隔离及附件、工具配对语义。"""
    # v6.4: 注入历史消息窗口 —— 修复上下文丢失问题
    # 根因：build_main_context 原本只注入 turn 摘要，不注入历史消息，
    # 导致 AI 每个 turn 都看不到之前的完整对话，只能看到摘要片段。
    # 现在直接取未摘要的历史消息，用 token 预算贪心选取，转成 ChatMessage 注入。
    try:
        from app.orchestration.context_memory import (
            _fetch_main_messages, _resolve_leader_context_window,
        )
        from app.orchestration.token_counter import (
            select_messages_by_token_budget, get_main_window_budget, MIN_MESSAGES_KEEP,
        )
        from app.models.schemas import ChatMessage as _CM

        context_window = await _resolve_leader_context_window(db, session, model_id=effective_model_id)
        window_budget = get_main_window_budget(context_window)

        # v6.4: shared_context 是动态属性，可能不存在，用 getattr 安全访问
        ctx = getattr(session, "shared_context", None) or {}
        if not isinstance(ctx, dict):
            ctx = {}
        summarized_ids = set(ctx.get("summarized_ids") or [])
        # v30: 压缩遮蔽消息（context_compressor 落库的 compacted_ids）不注入历史——
        # 其内容已被 checkpoint 摘要承载，重复注入等于未压缩。
        compacted_ids = set(ctx.get("compacted_ids") or [])
        # plan-527-2218: 压缩水位——水位以下的消息已全部被 checkpoint 承载，
        # 在 SQL 层直接跳过；水位以下未被遮蔽的少量例外（图片消息不参与压缩）单独带回。
        compacted_floor = int(ctx.get("compacted_floor") or 0)
        compacted_exceptions = [
            i for i in (ctx.get("compacted_exceptions") or []) if isinstance(i, int)
        ]

        # plan-527-2218: 全量取回未压缩历史，**不设条数上限**。上下文裁剪只由压缩负责：
        # 旧实现 limit=2000 会让最早的文档消息在会话变长后永久滑出窗口，且不留任何提示
        # （实测会话 464 有 856 条历史因此永远进不了上下文）。
        all_msgs = await _fetch_main_messages(
            db, session.id, limit=None,
            min_id=compacted_floor, include_ids=compacted_exceptions)
        # plan-527-2218: 只排除压缩遮蔽的消息。v16 起重建不再注入渐进摘要文本，
        # summarized_ids 已没有任何替代物——继续按它过滤会让消息静默消失，
        # 而压缩通道有 checkpoint（含附件清单）兜底。summarized_ids 仅保留在日志里。
        unsummarized = [m for m in all_msgs if m.id not in compacted_ids]

        # v6.5: 保留 text + tool_call + tool_result（过滤 thinking/plan 等非对话类型）。
        # 旧版只保留 text，导致 AI 看不到工具调用历史，上下文严重偏低且无法复用工具结果。
        # v1.2: thinking 也保留——thinking 模式网关要求工具调用回合把历史
        # reasoning_content 回传，历史重建时用 thinking 消息补回该字段。
        from app.core.enums import MsgType as _MsgType
        _keep_types = {_MsgType.TEXT.value, _MsgType.TOOL_CALL.value,
                       _MsgType.TOOL_RESULT.value, _MsgType.THINKING.value}
        unsummarized = [m for m in unsummarized if m.msg_type in _keep_types]

        # plan-527-2218: 未压缩历史全量注入，只在「真的会撑爆请求」时兜底。
        # 正常的裁剪交给压缩：出站估算超过压缩阈值(90%)后由 agent_loop 前置压缩处理，
        # 压缩完成后水位更新，下一轮重建只查水位之后的未压缩消息，形成闭环。
        # 旧实现按 window_budget 静默丢弃早期对话，模型既看不到内容也得不到任何提示。
        #
        # 估算与裁剪单独包一层 try：失败时降级为「全量注入」而不是让整段历史注入失败——
        # 外层 try 会把异常吞成一条 warning，若估算抛错，bundle.history 会整个变空，
        # 表现为「AI 突然完全不记得之前聊过什么」，比不裁剪严重得多。
        recent = unsummarized
        try:
            from app.orchestration.token_counter import (
                estimate_outbound_tokens_db, rough_token_estimate,
            )
            # 固定开销（系统提示 + developer 段）同样占真实窗口，必须从上限里扣掉，
            # 否则「历史估算没超限、整包请求却超窗」。工具 schema 在重建阶段拿不到，
            # 用 95% 上限预留 5% 给它。
            _est_fixed = rough_token_estimate(bundle.system) + sum(
                rough_token_estimate(p) for p in (*bundle.developer_parts, *bundle.turn_parts))
            _est_fixed += sum(rough_token_estimate(m.content or "") for m in bundle.checkpoints)
            if ta3_meta is not None:
                # plan-601-2495：ta3 的官方段与 user 侧提醒不在 developer_parts 里，同样占窗口
                _est_fixed += sum(rough_token_estimate(p) for p in _ta3_sys.values() if p)
                _est_fixed += sum(rough_token_estimate(p) for p in _ta3_reminders if p)
            _hard_limit = max(4000, int(context_window * 0.95) - _est_fixed)
            _est_all = estimate_outbound_tokens_db(unsummarized)
            if _est_all > _hard_limit:
                recent, _ = select_messages_by_token_budget(
                    unsummarized, _hard_limit, min_keep=MIN_MESSAGES_KEEP,
                )
                from app.orchestration.history_sequence import trim_complete_tool_batches
                recent = trim_complete_tool_batches(unsummarized, recent)
                _dropped = len(unsummarized) - len(recent)
                _dropped_tokens = max(0, _est_all - estimate_outbound_tokens_db(recent))
                logger.warning(
                    "[context] session=%s 未压缩历史出站估算 %d tokens 超硬上限 %d，"
                    "保留最近 %d 条并显式告知省略 %d 条（约 %d tokens）",
                    session.id, _est_all, _hard_limit, len(recent), _dropped, _dropped_tokens,
                )
                if _reply_lang == "zh":
                    _trunc = (
                        f"## 历史截断提示\n"
                        f"本轮上下文超过窗口硬上限，更早的 {_dropped} 条历史消息"
                        f"（约 {_dropped_tokens} tokens）未注入。这些消息尚未被压缩，"
                        f"下一轮上下文重建会重新纳入；若当前任务需要，可用 memory_search 检索。"
                    )
                else:
                    _trunc = (
                        f"## History truncated\n"
                        f"{_dropped} earlier messages (~{_dropped_tokens} tokens) were omitted because "
                        f"the context exceeded the hard window limit. They are not compacted and will be "
                        f"restored on the next rebuild; use memory_search if needed."
                    )
                if ta3_meta is None:
                    bundle.developer_parts.append(_trunc)
                else:
                    # plan-601-2495：截断提示功能必需，ta3 下放当轮 user 消息
                    _ta3_reminders.append(_ta3_rewrite_tool_names(_trunc, ("memory_search",)))
        except Exception:  # noqa: BLE001 — 估算失败必须退化为全量注入，不能连累历史
            logger.warning(
                "[context] session=%s 历史预算估算失败，降级为全量注入（%d 条）",
                session.id, len(unsummarized), exc_info=True,
            )
            recent = unsummarized

        # v21: 移除 v6.5 注入的假历史标记消息（user "## Conversation History" +
        # assistant "Understood..."）——它们浪费 token 且干扰模型对消息角色的理解，
        # 对齐 deepseek-harness：历史直接以真实 user/assistant/tool 消息回放。

        # v6.5: 转成 ChatMessage，正确处理 text/tool_call/tool_result 三种类型。
        # tool_call -> assistant 带 tool_calls；tool_result -> tool 角色消息。
        # 保证 OpenAI tool_calls/tool 结果配对，避免网关 400 报错。
        #
        # v8: agent_loop 把"同一轮 assistant(文本+tool_calls)"落库为 text + tool_call 两条消息。
        # 若照旧各转成独立消息，会出现 assistant(tool_calls) 与 tool 结果之间夹着
        # assistant(文本) 的顺序，违反 OpenAI 协议（assistant(tool_calls) 后必须紧跟 tool），
        # 网关报 "An assistant message with 'tool_calls' must be followed by tool messages"。
        # 因此将紧随 tool_call 之前的 agent 文本合并进同一条 assistant(tool_calls) 消息。
        _pending_agent_text = ""
        _pending_source_ids: list[int] = []
        _pending_signed_thinking: list[dict] = []
        # v1.2: 暂存紧随 tool_call 之前的思考内容，回传为 assistant 的 reasoning_content
        # （thinking 模式网关要求，缺失会 400）
        _pending_thinking = ""

        # plan-565-2323 G16：系统消息的回放类别由 `mailbox.classify_persisted` 统一判定，
        # 归属类别由 `resolved_history_role` 统一解释——两处都有单测钉住，不再散落字面量。
        # import 提到循环外：历史可达上千条，逐行 import 是不必要的开销。
        try:
            from app.orchestration import mailbox as _mailbox
        except Exception:  # noqa: BLE001 — 判定层不可用时降级为原有分支行为
            _mailbox = None

        def _classify_history_row(_content: dict, _sender: str) -> str:
            """单行归属判定；任何异常都降级为 agent_text（保持改前行为）。"""
            if _mailbox is None:
                return HISTORY_ROLE_AGENT_TEXT
            try:
                return resolved_history_role(
                    sender_type=_sender, content=_content or {},
                    replay_kind=_mailbox.classify_persisted(_content),
                )
            except Exception:  # noqa: BLE001 — 判定失败不能让整段历史注入失败
                logger.debug("[context] 历史行归属判定失败", exc_info=True)
                return HISTORY_ROLE_AGENT_TEXT

        def _flush_agent_text() -> None:
            """把暂存的 agent 文本（及其思考内容）落为 assistant 消息并清空暂存。"""
            nonlocal _pending_agent_text, _pending_thinking, _pending_source_ids, _pending_signed_thinking
            if _pending_agent_text:
                _cm = _CM(role="assistant", content=_pending_agent_text, source_message_ids=list(_pending_source_ids),
                          thinking_blocks=list(_pending_signed_thinking) or None)
                if _pending_thinking:
                    _cm.reasoning_content = _pending_thinking
                bundle.history.append(_cm)
            _pending_agent_text = ""
            _pending_thinking = ""
            _pending_source_ids = []
            _pending_signed_thinking = []

        if getattr(session, "fork_info", None):
            _fork_note = "继承历史来自会话分支快照，其中的任务、子代理、后台进程和工作流均为只读记录，不代表当前仍可操作的执行实例；需要继续时请根据当前指令创建新的执行。"
            if ta3_meta is None:
                bundle.developer_parts.append(_fork_note)
            else:
                _ta3_reminders.append(_fork_note)
        _history_turn = object()
        for m in recent:
            # plan-20261103-fork：思考与正文只在所属轮次内合并，兼容子线程旧思考格式。
            if m.turn_id != _history_turn:
                _flush_agent_text()
                _history_turn = m.turn_id
            if m.msg_type == _MsgType.THINKING.value or (m.msg_type == _MsgType.TEXT.value and m.content.get("thinking") is True):
                # v1.2: 思考块不直接转成消息，暂存到紧随的 assistant 消息
                # plan-20261023-thinking-blank：纯空白思考（旧版落库残留）不得覆盖已暂存的真实思考
                _th_text = m.content.get("text")
                if isinstance(_th_text, str) and _th_text.strip():
                    _pending_thinking = "\n\n".join(x for x in (_pending_thinking, _th_text) if x)
                _pending_source_ids.append(m.id)
                _pending_signed_thinking.extend(m.content.get("thinking_blocks") or [])
                continue
            if m.msg_type == _MsgType.TEXT.value:
                text = m.content.get("text") or m.content.get("note") or ""
                # plan-565-2323 G16：归属判定必须在写 `_pending_agent_text` 之前完成——
                # 那条路径是覆盖写，走错分支就会把主代理刚说的一段话整段吞掉。
                _role = _classify_history_row(m.content or {}, m.sender_type)
                atts = m.content.get("attachments") or []
                att_note = ""
                if atts and isinstance(atts, list):
                    # v33: 历史附件同样注入绝对路径（read_attachment 对绝对/相对路径均可解析）
                    att_note = "\n".join(
                        f"- {a.get('filename') or '(未命名)'}: path=`{_attachment_abs_path(str(a.get('path') or ''))}`"
                        for a in atts if isinstance(a, dict) and a.get("path")
                    )
                    if att_note:
                        # plan-147-674: 工具集不含 read_attachment 时降级为通用表述
                        _read_hint = (
                            "如需内容请将附件 path 交给当前可用的文件读取工具读取"
                            if available_tools is not None and "read_attachment" not in available_tools
                            else "如需内容请调用 read_attachment 读取 path"
                        )
                        att_note = "（该消息附带附件：\n" + att_note + f"\n{_read_hint}）"
                if _role == HISTORY_ROLE_SYSTEM_INPUT:
                    # plan-565-2323 G16：系统注入的消息（子会话汇报、后台命令完成 / 被停止、
                    # 子代理提问与进度上报）一律按 **user 侧注入**回放：模型必须知道这些外部
                    # 事件，但它们都不是主代理说过的话，绝不能复用 `_pending_agent_text`（覆盖写）。
                    # 旧实现里只有带 SUBSESSION_REPORT_FLAG 的一类走这里，其余（后台命令完成、
                    # 子代理完成通知）落进 agent_text 分支，把主代理刚说的一段话整段吞掉。
                    # 先 flush 暂存的 agent 文本，避免它与紧随其后的 tool_call 错位合并。
                    _flush_agent_text()
                    if text:
                        bundle.history.append(_CM(role="user", content=text, source_message_ids=[m.id]))
                    continue
                if _role == HISTORY_ROLE_DISPLAY_ONLY:
                    # plan-565-2323 G16：纯展示行（子代理完成通知）不进模型上下文。
                    # 若落进 agent_text 分支（覆盖写），模型会以为自己说过「子代理已结束」。
                    # 模型侧的完成信息由 `subagent._completion_queue` 承担（plan-560-2311 B2）。
                    continue
                if m.sender_type == "user":
                    # v14: 历史用户消息若带附件（文件地址），把路径一并注入，
                    # AI 可随时通过 read_attachment 回读附件内容；仅附件无文字的消息也注入
                    if not text and not att_note:
                        continue
                    # plan-156-739: 多模态模型历史消息重建时恢复图片 image_url 块——
                    # 否则首轮图片可见、第二轮起历史只剩路径文本，图片"消失"，
                    # 模型被迫再次走工具读图却只拿到元信息。限制复用注入常量。
                    _img_blocks = None
                    if multimodal and atts and isinstance(atts, list):
                        _img_blocks, _ = await run_attachment_io(_load_inline_image_blocks, atts)
                        if not _img_blocks:
                            _img_blocks = None
                    text = f"{text}\n{att_note}" if att_note else text
                    _flush_agent_text()
                    _cm = _CM(role="user", content=text, source_message_ids=[m.id])
                    if ta3_meta is not None:
                        from app.orchestration.ta3_skill_snapshots import normalize
                        _cm.skill_load_snapshots = normalize(m.content.get("skill_load_snapshots"))
                    if _img_blocks:
                        _cm.content_blocks = _img_blocks
                    bundle.history.append(_cm)
                else:
                    # 暂存 agent 文本，等待下一个 tool_call 合并
                    _pending_agent_text = "\n\n".join(x for x in (_pending_agent_text, text) if x)
                    _pending_source_ids.append(m.id)
            elif m.msg_type == _MsgType.TOOL_CALL.value:
                # 工具调用作为 assistant 消息（带 tool_calls），合并暂存的 agent 文本
                tool_name = m.content.get("tool", "")
                args = m.content.get("args", {}) or {}
                call_key = m.content.get("call_key", "") or f"call_{m.id}"
                if isinstance(args, str):
                    try:
                        import json as _json
                        args = _json.loads(args)
                    except Exception:
                        args = {"_raw": args}
                _tool_message = _CM(
                    source_message_ids=[*_pending_source_ids, m.id],
                    thinking_blocks=list(_pending_signed_thinking) or None,
                    role="assistant",
                    content=_pending_agent_text or None,
                    tool_calls=[{
                        "id": call_key,
                        "name": tool_name,
                        "arguments": args,
                    }],
                    # v1.2: 回传思考内容（thinking 模式网关要求）
                    reasoning_content=_pending_thinking or None,
                )
                # plan-20261103-fork：连续落库的调用属于同批次，先合并再接受乱序结果。
                _prev = bundle.history[-1] if bundle.history else None
                if _prev and _prev.role == "assistant" and _prev.tool_calls:
                    _prev.tool_calls.extend(_tool_message.tool_calls)
                    _prev.source_message_ids.extend(_tool_message.source_message_ids)
                    _prev.thinking_blocks = (_prev.thinking_blocks or []) + (_tool_message.thinking_blocks or []) or None
                    _prev.content = "\n\n".join(x for x in (_prev.content, _tool_message.content) if x) or None
                    _prev.reasoning_content = "\n\n".join(x for x in (_prev.reasoning_content, _tool_message.reasoning_content) if x) or None
                else:
                    bundle.history.append(_tool_message)
                _pending_agent_text = ""
                _pending_thinking = ""
                _pending_source_ids = []
                _pending_signed_thinking = []
            elif m.msg_type == _MsgType.TOOL_RESULT.value:
                # 工具结果作为 tool 角色消息
                _flush_agent_text()
                tool_name = m.content.get("tool", "")
                call_key = m.content.get("call_key", "") or f"call_{m.id}"
                output = m.content.get("output", "") or ""
                error = m.content.get("error", "") or ""
                result_text = m.content.get("model_content") or output or error or "(无输出)"
                # plan-522-2209：历史重建与实时路径共用同一份呈现口径（output_paging.present_for_model）。
                # 此前这里写死 16000 字符硬截断，压缩/重建后模型看到的输出比刚跑完时更短、且无法续读——
                # 与 agent_loop 那段「两处用同一份文本」的承诺直接冲突。
                from app.orchestration.output_paging import present_for_model

                result_text = present_for_model(
                    result_text, tool_name=tool_name,
                    session_id=getattr(session, "id", None),
                    tag=f"{tool_name}-{call_key or 'call'}",
                )
                bundle.history.append(_CM(
                    role="tool",
                    source_message_ids=[m.id],
                    content=result_text,
                    name=tool_name,
                    tool_call_id=call_key,
                    answer_attachments=m.content.get("attachments") if tool_name == "ask_user_question" else None,
                ))
        # 循环结束：暂存的 agent 文本（无后续 tool_call）作为独立 assistant 消息
        _flush_agent_text()

        # plan-248-1258 M7: 任务边界判定——上一任务留下大段执行记录且本轮指令较短时，
        # 插入分隔提示，抑制 grok 类模型"复述上一任务结果"的倾向。
        try:
            _last_asst = next((m for m in reversed(bundle.history) if m.role == "assistant"), None)
            _prev_len = len(_last_asst.content or "") if _last_asst is not None else 0
            _cur_len = len((user_message or "").strip())
            if _prev_len > 1200 and 0 < _cur_len < 600:
                bundle.task_boundary = (
                    "The previous task has ENDED. The user message below starts a NEW task. "
                    "Do NOT restate, summarize, or continue the previous task's results — "
                    "act only on the new instruction."
                )
        except Exception:  # noqa: BLE001
            logger.debug("[context] 任务边界判定失败(非阻塞)", exc_info=True)

        logger.info(
            "[context] session=%s 注入历史消息 %d 条 (window=%dK, budget=%d tokens, summarized=%d, compacted=%d, recent=%d)",
            session.id, len(bundle.history),
            context_window // 1000, window_budget, len(summarized_ids), len(compacted_ids), len(recent),
        )
        # v6.4 诊断：打印前3条和后3条历史消息的摘要
        for _i, _m in enumerate(recent[:3] + recent[-3:]):
            _text = (_m.content.get("text") or _m.content.get("note") or "")[:80]
            logger.info("[context] recent[%d] sender=%s text=%s", _i, _m.sender_type, _text)
    except Exception:
        logger.warning("[context] 注入历史消息失败(非阻塞)", exc_info=True)
