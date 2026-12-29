"""记忆、会话摘要、计划、恢复提示和显示语言的读取。"""
import logging
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.config import settings
from app.orchestration.rules_loader import load_session_rules


logger = logging.getLogger("app.orchestration.context_manager")


def _task_keywords(user_message: str) -> list[str]:
    """本轮用户消息的关键词，用于注入侧相关性排序（plan-548-2276 阶段 2）。

    取 `tokenize` 结果的前 12 个：再多会把「碰巧有同名片段」的噪声放大，
    过少则排序退化成纯 usage_count（老记忆长期霸榜）。
    """
    try:
        from app.services.memory_synonyms import tokenize

        return tokenize(user_message or "")[:12]
    except Exception:  # noqa: BLE001
        logger.debug("[context] 任务关键词派生失败(非阻塞)", exc_info=True)
        return []


async def _load_memories(db: AsyncSession, session_id: int, project_id: int | None = None,
                         task_keywords: list[str] | None = None) -> str:
    """注入记忆条目（D8；plan-230-1144 M4.1 三层化渲染）。

    读取顺序 session → project → global；渲染时按作用域加前缀标签，
    让模型知道"这是本会话事实 / 本项目约定 / 全局规范"，据此调整遵循优先级。
    plan-548-2276：`task_keywords` 传本轮用户消息关键词，让注入优先给相关记忆；
    为空时排序与改造前完全一致。
    """
    try:
        from app.services.memory_service import load_memories
        entries = await load_memories(db, session_id, project_id=project_id,
                                      task_keywords=task_keywords)
        if entries:
            _tag = {"global": "[全局]", "project": "[项目]"}
            return "\n".join(
                f"- {_tag.get(e.scope or 'session', '')}{e.text}"
                if _tag.get(e.scope or "session") else f"- {e.text}"
                for e in entries
            )
    except Exception:
        logger.warning("[context] 记忆加载失败 session=%s", session_id, exc_info=True)
    return ""

# 子代理 inherit_context 快照上限（plan-601-2495）。
# 官方 fork 种子是「最后一个完整轮次之前的完整消息前缀」（providers/fork.js:33-44），
# 超预算先由模型摘要成删节版，摘要不可用才退到最近 120 条（manager.js:42,120-125）。
# chatcoder 在构建上下文阶段不发额外摘要请求，因此直接用 120 条兜底 + 总字符上限，
# 字符上限取官方 project-context 同一 32K 口径，防止快照把子代理首轮请求撑爆。
_INHERIT_MAX_MESSAGES = 120
_INHERIT_MAX_CHARS = 32 * 1024
_INHERIT_PER_MESSAGE_CHARS = 2000


async def _load_completed_turns_snapshot(db: AsyncSession, session_id: int | None,
                                         max_turns: int = _INHERIT_MAX_MESSAGES,
                                         per_message_chars: int = _INHERIT_PER_MESSAGE_CHARS,
                                         *, max_messages: int = _INHERIT_MAX_MESSAGES,
                                         max_chars: int = _INHERIT_MAX_CHARS) -> str:
    """已完成轮次快照的文本形态（非 ta3 子代理注入 developer 段用）。"""
    rows = await _load_completed_turns_rows(
        db, session_id, max_turns, per_message_chars,
        max_messages=max_messages, max_chars=max_chars,
    )
    blocks: list[str] = []
    current_turn: int | None = None
    for turn_id, role, text in rows:
        if turn_id != current_turn:
            current_turn = turn_id
            blocks.append(f"\n### Turn {turn_id}")
        blocks.append(f"{role}: {text}")
    return "\n".join(blocks).strip()


async def _load_completed_turns_rows(db: AsyncSession, session_id: int | None,
                                     # 官方 fork 种子取「全部已完成轮次」前缀，不按轮数限；
                                     # 这里给一个足够大的轮数上限，真正的收缩由条数/字符上限负责
                                     max_turns: int = _INHERIT_MAX_MESSAGES,
                                     per_message_chars: int = _INHERIT_PER_MESSAGE_CHARS,
                                     *, max_messages: int = _INHERIT_MAX_MESSAGES,
                                     max_chars: int = _INHERIT_MAX_CHARS) -> list[tuple[int, str, str]]:
    """加载本对话**已完成的轮次**快照行 `(turn_id, "User"|"Assistant", text)`。

    plan-598-2482：对齐官方 SubAgent 的 inherit_context 语义——子代理拿到的是
    「创建时刻」的已完成轮次快照，不含正在进行的这一轮，之后主对话再推进它也看不到。
    只取 user/agent 的文本，跳过工具调用往返（工具结果会占掉大量预算）。

    plan-601-2495 修复：
    - 主代理消息落库的 sender_type 是 `agent`（core/enums.py:20 SenderType.AGENT），
      此前过滤 `("user", "assistant")` 导致快照里只剩用户消息、助手结论全丢；
    - 加总量上限（最近 120 条 / 32K 字符，见上方常量），超限从**最早**处丢弃，保留最近轮次，
      并保证起点不落在助手消息上（与官方「起点不能落在工具结果上」同理，避免无头回复）。

    只读查询，任何异常返回空列表（不阻塞派发）。
    """
    if not session_id:
        return []
    try:
        from sqlalchemy import select

        from app.core.enums import MsgType, SenderType
        from app.persistence.models.message import Message
        from app.persistence.models.turn import Turn

        # 轮次只取主键；正文按由新到旧流式读取。旧实现先物化完整轮次和消息，
        # 直到最后才丢弃超过条数或字符预算的前缀。
        completed = (
            select(Turn.id)
            .where(Turn.session_id == session_id, Turn.status == "completed")
            .order_by(Turn.id.desc()).limit(max_turns)
        )
        stmt = (
            select(Message.turn_id, Message.sender_type, Message.content)
            .where(
                Message.session_id == session_id,
                Message.turn_id.in_(completed),
                Message.thread_id.is_(None),
                Message.sender_type.in_((SenderType.USER.value, SenderType.AGENT.value, "assistant")),
                Message.msg_type == MsgType.TEXT.value,
                Message.deleted.is_(False),
            )
            .order_by(Message.id.desc())
            .execution_options(yield_per=64)
        )
        rows: list[tuple[int, str, str]] = []
        total = 0
        stream = await db.stream(stmt)
        try:
            async for turn_id, sender, content in stream:
                if isinstance(content, dict):
                    text = str(content.get("text") or "")
                else:
                    text = content if isinstance(content, str) else ""
                text = text.strip()
                if not text:
                    continue
                if len(text) > per_message_chars:
                    text = text[:per_message_chars] + "…（已截断）"
                role = "User" if sender == SenderType.USER.value else "Assistant"
                total += len(text) + 12
                # 被超预算那一条及其前面的所有消息都会被旧逻辑丢弃，不能跳过中间行补更早内容。
                if max_messages >= 0 and total > max_chars:
                    break
                rows.append((turn_id, role, text))
                if max_messages > 0 and len(rows) >= max_messages:
                    break
        finally:
            await stream.close()
        rows.reverse()
        # 兼容旧内部调用边界：0 等价于完整切片，负值表示丢弃最早的若干条。
        if max_messages < 0:
            rows = rows[-max_messages:]
            total = sum(len(r[2]) + 12 for r in rows)
            start = 0
            while start < len(rows) and total > max_chars:
                total -= len(rows[start][2]) + 12
                start += 1
            rows = rows[start:]
        head = next((i for i, r in enumerate(rows) if r[1] == "User"), len(rows))
        rows = rows[head:]
        return rows
    except Exception:
        logger.debug("[context] 加载已完成轮次快照失败 session=%s", session_id, exc_info=True)
        return []


async def _session_memory_summary(db: AsyncSession, session_id: int) -> str:
    """turn 级分层记忆摘要（最近 N 轮）。

    v21: 条数 5→8、单条 150→300 字符 —— 旧值信息量太少，
    早期上下文被预算截断后模型几乎只剩"最近几行"可依，多轮任务失忆。
    对齐 deepseek-harness 长会话保持策略。
    """
    try:
        from sqlalchemy import select
        from app.persistence.models.turn import Turn
        res = await db.execute(
            select(Turn).where(Turn.session_id == session_id, Turn.status == "completed")
            .order_by(Turn.id.desc()).limit(8)
        )
        turns = list(res.scalars().all())
        lines = [f"- Turn {t.id}: {(t.summary or '')[:300]}" for t in reversed(turns) if t.summary]
        return "\n".join(lines) if lines else ""
    except Exception:
        logger.warning("[context] 会话记忆摘要失败 session=%s", session_id, exc_info=True)
        return ""


# plan-644: 计划轮状态 -> 注入文本语义标注（直接写进 Plan History，模型据此
# 累积未完成项、剔除已完成项；数据库 plan_status 为真值源）
_PLAN_STATUS_LABELS = {
    "proposed": "待确认（未执行，其中未完成需求必须完整纳入新方案）",
    "confirmed": "已确认执行（未完成部分仍需纳入新方案）",
    "done": "已执行完成（已完成项禁止重复列入新方案；未竟事项仍需继承）",
    "cancelled": "已取消（除非用户明确重提，不再列入新方案）",
    "superseded": "已被更新方案取代（若含未被后续方案继承的条目，需并入新方案）",
}

# plan-1075: 未完结状态集合——正文全文优先注入的轮次
_PLAN_OPEN_STATUSES = ("proposed", "confirmed", "superseded")

# plan-1075: 注入头部继承规则行——继承与合并交给 AI 语义理解完成，
# 系统不做任何计划文档内容识别/文本匹配
_PLAN_HISTORY_RULE_HEADER = (
    "【继承规则】新方案必须完整覆盖以下所有未完结轮的未完成内容，"
    "并与本轮新增需求合并重新完整规划；已完结轮仅作背景参考，"
    "其已完成条目禁止重复列入新方案。条目表述可改写，语义必须在。"
)


async def _collect_plan_history(
    db: AsyncSession, session, workspace: str, *,
    summary_only: bool = False, exclude_turn_id: int | None = None,
) -> str:
    """plan-644: 收集本会话此前各轮计划需求全集（仅 plan 模式注入）。

    plan-1075 重构——"AI 语义继承"策略：系统不解析、不校验计划文档内容，
    只负责把历史材料完整喂进上下文；找未完成项、并入新需求、合并重规划
    全部由模型在生成新文档时完成。注入策略：

    - 未完结轮（proposed/confirmed/superseded）：状态行 + 用户需求 + 文档正文
      全文，仅受单轮上限 settings.plan_history_open_doc_chars（尾部截断并
      标注 fs_read 补齐）；预算不足时突破 settings.plan_history_inject_chars
      整体注入（上限提高为未完结轮全集 + 1000）——未完成内容零丢失优先于
      token 预算。
    - 已完结轮（done/cancelled）：状态行 + 用户需求 + 首个 # 标题（现状保留）；
      预算放不下时从最早的已完结轮开始整块丢弃。
    - summary_only=True（确认执行阶段复用）：所有轮仅状态行+用户需求行，
      不含文档正文，防止执行上下文被历史正文撑爆。

    每轮输出：turn id / plan_status 语义 / 文档路径 / 用户需求 / 正文。
    失败返回空串（非阻塞）。
    """
    if not workspace or session is None:
        return ""
    try:
        from pathlib import Path as _Path

        from sqlalchemy import select

        from app.persistence.models.task import Task
        from app.persistence.models.turn import Turn as _Turn
        res = await db.execute(
            select(_Turn).where(
                _Turn.session_id == session.id,
                _Turn.plan_doc_path.is_not(None),
            ).order_by(_Turn.id.asc())
        )
        plan_turns = [
            t for t in res.scalars().all()
            if exclude_turn_id is None or t.id != exclude_turn_id
        ]
        if not plan_turns:
            return ""

        # 各轮用户原始需求：request task（title+description），缺则 turn 内首条用户消息
        req_map: dict[int, str] = {}
        task_res = await db.execute(
            select(Task).where(
                Task.session_id == session.id,
                Task.kind == "request",
                Task.turn_id.in_([t.id for t in plan_turns]),
            ).order_by(Task.id.asc())
        )
        for tk in task_res.scalars().all():
            if tk.turn_id is not None and tk.turn_id not in req_map:
                req_map[tk.turn_id] = f"{tk.title or ''}\n{tk.description or ''}".strip()[:1500]
        for t in plan_turns:
            if t.id in req_map:
                continue
            req_map[t.id] = ""
            try:
                from app.persistence.models.message import Message
                m_res = await db.execute(
                    select(Message).where(
                        Message.session_id == session.id,
                        Message.turn_id == t.id,
                        Message.sender_type == "user",
                        Message.deleted == False,  # noqa: E712 问题14: 排除已回滚软删
                    ).order_by(Message.id.asc()).limit(1)
                )
                m = m_res.scalars().first()
                if m is not None and isinstance(m.content, dict):
                    req_map[t.id] = str(m.content.get("text") or "")[:1500]
            except Exception:
                logger.debug("[context] Plan History 用户需求兜底失败 turn=%s", t.id, exc_info=True)

        root = _Path(workspace).resolve()
        open_doc_chars = max(
            2000, int(getattr(settings, "plan_history_open_doc_chars", 12000) or 12000)
        )

        def _read_doc(t) -> str | None:
            """读文档全文；不可读返回 None。"""
            try:
                target = (root / str(t.plan_doc_path)).resolve()
                if target.is_file() and root in target.parents:
                    return target.read_text(encoding="utf-8", errors="replace")
            except OSError:
                pass
            return None

        # 组块（按 turn id 升序保持时间线）：未完结轮全文，其余摘要
        blocks: dict[int, str] = {}
        for t in plan_turns:
            status = t.plan_status or "unknown"
            label = _PLAN_STATUS_LABELS.get(status, status)
            header = f"### Turn {t.id} [{status}] {t.plan_doc_path}（{label}）"
            req = req_map.get(t.id, "")
            req_part = f"用户需求：{req}" if req else "用户需求：（未能恢复）"
            is_open = status in _PLAN_OPEN_STATUSES
            if summary_only or not is_open:
                # 摘要块：已完结轮附首个 # 标题；summary_only 一律只给状态行+需求行
                first = ""
                if not summary_only:
                    doc = _read_doc(t)
                    if doc is not None:
                        found = next((ln for ln in doc.splitlines() if ln.startswith("#")), "")
                        first = found[:200] if found else "(无标题)"
                blocks[t.id] = f"{header}\n{req_part}" + (f"\n文档：{first}" if first else "")
            else:
                # plan-1075: 未完结轮全文（单轮上限内），超限尾部截断并标注
                doc = _read_doc(t)
                if doc is None:
                    body = "(文档不存在或读取失败，可 fs_read 该路径确认)"
                elif len(doc) > open_doc_chars:
                    body = doc[:open_doc_chars] + "\n（正文因超限截断，可 fs_read 原文档补齐）"
                else:
                    body = doc
                blocks[t.id] = f"{header}\n{req_part}\n文档：\n{body}"

        if summary_only:
            parts = [_PLAN_HISTORY_RULE_HEADER] + [blocks[t.id] for t in plan_turns]
            return "\n\n".join(parts)

        # 预算分配（plan-1075 降级顺序反转）：未完结轮全文无条件保留；
        # 剩余空间给已完结轮摘要（最新优先保留），放不下的从最早的开始整块丢弃；
        # 未完结轮全集本身超出预算时，注入上限直接提高为"未完结轮全集 + 1000"
        open_set = {t.id for t in plan_turns if (t.plan_status or "") in _PLAN_OPEN_STATUSES}
        closed_turns = [t for t in plan_turns if t.id not in open_set]
        open_total = sum(len(blocks[t.id]) for t in plan_turns if t.id in open_set)
        budget = max(1000, int(getattr(settings, "plan_history_inject_chars", 8000) or 8000))
        if open_total + 1000 > budget:
            # plan-1075: 未完结轮全文优先于 token 预算——注入上限直接提高为
            # "未完结轮全集 + 1000"，剩余空间仍尽量给已完结轮摘要
            logger.info(
                "[context] Plan History 未完结轮全文 %d 字符超出预算 %d，突破预算整体注入",
                open_total, budget,
            )
            effective_budget = open_total + 1000
        else:
            effective_budget = budget
        remaining = effective_budget - open_total
        kept_closed: set[int] = set()
        for t in reversed(closed_turns):
            blk = blocks[t.id]
            if len(blk) <= remaining:
                kept_closed.add(t.id)
                remaining -= len(blk)
        parts = [_PLAN_HISTORY_RULE_HEADER]
        for t in plan_turns:
            if t.id in open_set or t.id in kept_closed:
                parts.append(blocks[t.id])
        return "\n\n".join(parts)
    except Exception:
        logger.warning("[context] Plan History 收集失败(非阻塞)", exc_info=True)
        return ""

async def _symbol_index_hint(workspace: str) -> str:
    """plan-248-1258 M3.3: 生成符号索引状态提示（注入 developer 段）。

    - 已开启：报告文件数/符号数与更新时间，指示主动使用 symbol_search/outline；
    - 未开启：说明未索引，建议用户在设置-索引库开启（不自动建库）。
    """
    if not workspace:
        return ""
    import asyncio

    from app.services import symbol_index_manager as sim

    state = await asyncio.to_thread(sim.get_state, workspace)
    if not state.get("enabled"):
        return (
            "## Code Symbol Index\n"
            "Status: NOT ENABLED for this working directory.\n"
            "symbol_search / outline are unavailable until the user enables indexing "
            "(Settings → Index Library / 索引库). If the user asks for fast symbol lookup, "
            "tell them to enable it there."
        )
    status = state.get("status")
    if status == "indexing":
        return (
            "## Code Symbol Index\n"
            f"Status: INDEXING (workspace: {state.get('workspace')}). "
            "Prefer symbol_search/outline once ready; meanwhile use fs_grep/fs_read."
        )
    return (
        "## Code Symbol Index\n"
        f"Status: READY — {state.get('files', 0)} files / {state.get('symbols', 0)} symbols indexed.\n"
        "When locating functions, classes, or exploring a file's structure, PREFER "
        "symbol_search (by symbol name) and outline (file skeleton) before fs_grep/fs_read; "
        "they return file:line ranges you can feed directly into fs_read."
    )


async def _resolve_rule_language(workspace: str, project, user_lang: str) -> tuple[str, str]:
    """全局规则 > 项目规则 > 用户消息。规则读取失败时退回用户消息语言。"""
    from app.orchestration.prompts.language import resolve_reply_language
    from app.orchestration.user_rules_loader import load_global_rules, load_workdir_rules

    global_rules = ""
    workdir_rules = ""
    project_rules = ""
    try:
        global_rules = load_global_rules()
        workdir_rules = load_workdir_rules(workspace)
    except Exception:
        logger.debug("[context] 设置规则读取失败，语言退回用户消息", exc_info=True)
    try:
        project_rules = await load_session_rules(workspace, project.rules_docs if project else None)
    except Exception:
        logger.debug("[context] 项目规则文档读取失败，语言不采用该层", exc_info=True)
    return resolve_reply_language(
        user_lang,
        global_rules=global_rules,
        project_rules=project_rules,
        workdir_rules=workdir_rules,
    )


async def _resolve_session_language(db: AsyncSession, session_id: int | None,
                                    primary_text: str) -> str:
    """解析本轮回复语言（plan-19-82 步骤 7 边界处理）。

    规则：以本轮最新用户消息为准；本轮消息为空/纯附件（无文字）时，
    回退检索会话内**最近一条含文本的 user 消息**判定，避免误判为英文。
    """
    from app.orchestration.prompts.language import LANG_AUTO, detect_reply_language

    lang = detect_reply_language(primary_text)
    if lang != LANG_AUTO or not session_id:
        return lang
    try:
        from sqlalchemy import select

        from app.core.enums import MsgType
        from app.persistence.models.message import Message

        res = await db.execute(
            select(Message)
            .where(
                Message.session_id == session_id,
                Message.thread_id.is_(None),
                Message.sender_type == "user",
                Message.msg_type == MsgType.TEXT.value,
                Message.deleted == False,  # noqa: E712 —— 排除已回滚软删
            )
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(10)
        )
        for m in res.scalars().all():
            c = m.content if isinstance(m.content, dict) else {}
            text = str(c.get("text") or "")
            # 跳过目标续跑轮的系统提醒（其语言不代表用户语言）
            if c.get("goal_continuation"):
                continue
            lang = detect_reply_language(text)
            if lang != LANG_AUTO:
                return lang
    except Exception:
        logger.debug("[context] 语言回退检索失败(非阻塞)", exc_info=True)
    return LANG_AUTO


def _build_paused_subagents_block(items: list[dict]) -> str:
    """plan-91-394: 可续跑子代理清单（developer 段）。

    告知模型：哪些子代理中断后保留了进度；用户的续做意图应直接续跑它们，而不是重新派发。
    """
    lines = [
        "## Paused Subagents — resumable",
        "以下子代理在上一轮因网络/网关故障或主代理被中断而暂停，已保存完整进度（已完成的步骤与上下文都在）。",
    ]
    for it in items[:8]:
        head = f"- agent_id={it.get('agent_id')}「{it.get('title') or '未命名子任务'}」— 已完成 {it.get('steps', 0)} 步"
        if it.get("reason"):
            head += f"；暂停原因：{str(it['reason'])[:120]}"
        if it.get("saved_at"):
            head += f"；保存于 {str(it['saved_at'])[:19].replace('T', ' ')}"
        lines.append(head)
    lines.append(
        "【续跑规则】用户本条消息若表达续做意图（如“继续 / 接着 / 恢复 / 刚才断了 / 重试 / continue / resume / go on”），"
        "请对上述每个子代理调用 resume_subagent(agent_id=…) 续跑；严禁用 spawn_subagent 重新派发同一任务。"
    )
    lines.append(
        "若本条消息是全新的、与之无关的任务，则不要续跑它们，并在回复中简要告知用户它们仍可续跑。"
    )
    return "\n".join(lines)


def _build_paused_workflows_block(items: list[dict]) -> str:
    """工作流运行时（设计 §6.7）：可续跑的工作流清单（developer 段）。

    用户说“继续”时应先调用 resume_workflow 续跑对应程序，而不是重新规划。
    """
    lines = [
        "## Paused Workflows — resumable",
        "以下工作流已暂停（网络中断、应用重启或用户暂停），已完成的节点与进度都已保留。",
    ]
    for it in items[:5]:
        progress = it.get("progress") or {}
        head = f"- program_id={it.get('program_id')}「{it.get('title') or '未命名工作流'}」— 已完成 {progress.get('done', 0)}/{progress.get('total', 0)} 个节点"
        if it.get("pause_reason"):
            head += f"；暂停原因：{str(it['pause_reason'])[:120]}"
        lines.append(head)
    lines.append(
        "【续跑规则】用户本条消息若表达续做意图（如“继续 / 接着 / 恢复 / 刚才断了 / continue / resume”），"
        "请对上述工作流调用 resume_workflow(program_id=…) 续跑；不要重新 plan_workflow，也不要重新派发其中的节点。"
    )
    lines.append("若本条消息是全新的、与之无关的任务，则不要续跑它们，并在回复中简要告知用户它们仍可续跑或放弃。")
    return "\n".join(lines)


def _build_workflow_decisions_block(items: list[dict]) -> str:
    """待确认的工作流步骤（plan-workflow-collab）：用户在输入框里的回复多半就是对它们的决定。"""
    from app.orchestration.workflow.report import gate_block

    lines = [
        "## Workflow Decisions — waiting for the user",
        "以下工作流步骤正在等待确认（评估发现的问题、返工次数用尽、写入冲突等），对应子工作流暂停推进：",
        *[gate_block(it) for it in items[:6]],
        "【决定规则】用户本条消息若是在回应这些步骤（如“返工吧 / 按你说的改 / 第二条不用改 / 采纳 / 不改了 / 停掉”），"
        "据此调用 decide_workflow 提交决定，用户的补充要求（含附件要点）写进 feedback；"
        "意图不明确时先向用户确认。用户还没表态时，先核实问题并给出建议，不要替用户决定。"
        "本条消息与这些步骤无关时正常处理，并顺带提醒用户还有待确认的步骤。",
    ]
    return "\n".join(lines)
