"""子代理输入与完成队列、结果查看和汇报解析。"""
import asyncio
import logging
import re
import time

from .subagent_state import SubagentHandle

logger = logging.getLogger("app.orchestration.subagent")


class SubagentInbox:
    """每个会话单独持有收件、通知和运行态；执行与终态落库由管理器负责。"""

    def __init__(self, session_id: int) -> None:
        self.session_id = session_id
        self._handles: dict[int, SubagentHandle] = {}
        self.dispatch_lock = asyncio.Lock()
        # v36 (plan-321-1600 M3): 子代理终态“完成通知”队列 + 已读集合。
        # 对齐 ZCode（background-task-notifications）的 claim 语义：终态入队一次；
        # 主代理若已通过 collect_results 读到该结果，则不再重复推送，
        # 避免“同时收到工具结果与重复通知”。
        self._completion_queue: list[dict] = []
        self._notified: set[int] = set()
        # plan-330-1648 M4: 双向通信——主代理 → 子代理的待注入指令 inbox
        # （agent_id → 待投递指令列表）。提问的「等待答复」由 subagent_comm 承担
        # （plan-549-2281：旧 _reply_waiters 机制已随 wait_for_reply 一并删除）。
        self._inboxes: dict[int, list[str]] = {}
        # 子代理 → 主代理的上报回调（engine 启动 turn 时注册：写入主代理注入队列）
        self._leader_notify = None
        # 后台子代理终态回调（engine 启动 turn 时注册：turn 已结束时据此自动唤醒主代理）
        self._finish_notify = None
        # plan-91-394: 主代理 turn 是否存活。仅存活期间允许瞬时故障子代理保活等待恢复；
        # turn 收尾后不再保活（改为暂停保存检查点），避免后台无限重试。
        self.owner_active = False

    def pause_for_turn_end(self, *, interrupted: bool) -> int:
        """plan-91-394: 主代理 turn 收尾时决定子代理去留（子代理只在主代理停止/中断时自动停止）。

        - interrupted=True（主代理被中断或出错结束）：运行中的子代理全部暂停（保存检查点）；
        - interrupted=False（主代理正常结束）：仅暂停处于保活等待中的子代理（避免无限后台重试），
          正常运行中的子代理照常完成并唤醒主代理。
        返回被暂停的子代理数量。
        """
        self.owner_active = False
        paused = 0
        for h in self._handles.values():
            if h.status != "running" or h.task is None or h.task.done():
                continue
            if interrupted or h.waiting:
                h.pause_reason = "主代理已中断" if interrupted else "主代理已结束"
                h.task.cancel()
                paused += 1
        if paused:
            logger.warning("[subagent] 主代理 turn 结束(interrupted=%s)，暂停子代理 %d 个", interrupted, paused)
        return paused

    # ── plan-330-1648 M4: 双向通信 ──────────────────────

    def push_agent_input(self, agent_id: int, message: str) -> bool:
        """主代理向运行中的子代理追加指令（send_to_subagent）。

        返回 False 表示子代理不存在或已结束——指令无法投递（调用方转述给模型）。
        plan-549-2281：提问的答复由 subagent_comm.resolve_question 精确唤醒等待方，
        这里只承担「普通指令」的注入（旧 wait_for_reply/_reply_waiters 机制已删除）。
        """
        h = self._handles.get(agent_id)
        if h is None or h.status != "running" or h.task is None or h.task.done():
            return False
        self._inboxes.setdefault(agent_id, []).append(message)
        return True

    def drain_agent_inputs(self, agent_id: int) -> list[dict]:
        """取走该子代理的待注入指令（子代理 loop 每步 LLM 调用前调用）。"""
        items = self._inboxes.pop(agent_id, [])
        return [{"content": f"[Instruction from main agent]\n{m}"} for m in items]

    def set_leader_notify(self, callback) -> None:
        """注册子代理 → 主代理的上报回调（engine 在启动 turn 时注册）。"""
        self._leader_notify = callback

    def set_finish_notify(self, callback) -> None:
        """注册后台子代理终态回调（engine 在启动 turn 时注册）。

        后台子代理完成时主代理 turn 可能已结束——engine 据此决定是否自动创建
        续跑 turn 把完成通知送达主代理（对齐 zcode background-task-notifications，
        不再依赖用户下一条消息触发送达）。
        """
        self._finish_notify = callback

    def notify_finished(self, handle: SubagentHandle) -> None:
        """子代理进入终态 → 通知 engine 判断是否需要唤醒主代理（失败仅记日志）。"""
        cb = self._finish_notify
        if cb is None:
            return
        try:
            cb(handle)
        except Exception:
            logger.debug("[subagent] 终态回调失败 agent=%s", handle.agent_id, exc_info=True)

    def notify_leader(self, agent_id: int, message: str, kind: str) -> None:
        """子代理上报/提问 → 主代理注入队列（失败仅记日志，不影响子代理）。"""
        cb = self._leader_notify
        if cb is None:
            return
        try:
            cb(agent_id, message, kind)
        except Exception:
            logger.debug("[subagent] 上报主代理失败 agent=%s", agent_id, exc_info=True)

    def get(self, agent_id: int) -> SubagentHandle | None:
        return self._handles.get(agent_id)

    def results(self) -> list[dict]:
        """已完成的子代理结构化结果列表（plan-248-1258 M6 加强汇报）。"""
        out = []
        for aid, h in self._handles.items():
            if h.status in ("done", "failed", "paused"):
                out.append({
                    "agent_id": aid, "status": h.status,
                    "title": h.task_title,
                    "summary": h.summary, "error": h.error,
                    "findings": h.findings,
                    "files_touched": list(h.files_touched),
                    "risks": list(h.risks),
                    # v36 (plan-321-1600 M1): 主代理侧可获得验证/验收结论
                    "verification": list(h.verification),
                    "acceptance": list(h.acceptance),
                })
        return out

    def duplicate_of(self, task_title: str) -> SubagentHandle | None:
        """同标题子任务已存在时返回其 handle（v36 plan-321-1600 M1 防无用功用）。"""
        if not task_title:
            return None
        for h in self._handles.values():
            if h.task_title == task_title:
                return h
        return None

    def spawned_count(self, turn_id: int | None) -> int:
        """本 turn 已派发的子代理总数（含已完成/失败）。

        v36 优化：每轮总量上限必须统计“已派发”而非“运行中”——旧实现用
        pending_count 兼职判总量，快速完成的子代理不占额度，一轮内实际可派发
        数量远超上限（语义错位）。并发闸门仍用 pending_count。
        """
        if turn_id is None:
            return 0
        return sum(1 for h in self._handles.values() if h.turn_id == turn_id and not h.internal)

    def _enqueue_completion(self, handle: SubagentHandle) -> None:
        """子代理进入终态时入队一条完成通知（v36 plan-321-1600 M3）。"""
        if handle.agent_id in self._notified:
            return
        self._completion_queue.append({
            "agent_id": handle.agent_id,
            "text": _format_completion_note(handle),
        })

    def claim_notification(self, agent_id: int) -> None:
        """标记某子代理结果已被主代理读取——不再推送它的完成通知。

        v36：对齐 ZCode 的 claim 语义，避免“主代理既拿到 collect_results 结果，
        又收到一条重复的完成推送”。
        """
        self._notified.add(agent_id)
        self._completion_queue = [n for n in self._completion_queue if n["agent_id"] != agent_id]

    def drain_completions(self) -> list[str]:
        """取出待推送的完成通知文本（取出即视为已读）。"""
        if not self._completion_queue:
            return []
        notes = [str(n["text"]) for n in self._completion_queue]
        for n in self._completion_queue:
            self._notified.add(int(n.get("agent_id") or 0))
        self._completion_queue = []
        return notes

    def has_unclaimed_notes(self) -> bool:
        """plan-330-1648 M7: 是否存在尚未送达主代理的完成通知/上报。

        turn 收尾时据此决定是否保活 manager——有未送达通知就保留，
        下一轮 turn 启动时 drain_completions() 会把它注入主代理上下文。
        """
        return bool(self._completion_queue)

    def dispatch_conflict(self, write_scope: tuple[str, ...],
                          validation_resources: tuple[str, ...]) -> str | None:
        from app.orchestration.workflow.conflicts import scopes_overlap

        for handle in self._handles.values():
            if handle.status != "running" or (handle.task and handle.task.done()):
                continue
            spec = handle.run_spec or {}
            if spec.get("subagent_mode") == "readonly":
                continue
            occupied = spec.get("dispatch_scope") or ()
            if not occupied or not write_scope or any(
                scopes_overlap(a.casefold(), b.casefold()) for a in write_scope for b in occupied
            ) or set(validation_resources).intersection(spec.get("validation_resources") or ()):
                return f"成员 #{handle.agent_id} 的写入范围或验证资源可能冲突，请等它完成后再派发。"
        return None

    def pending_count(self) -> int:
        # 任务已结束而状态仍停在 running（驱动循环收尾时抛异常）的 handle 已经没有人在跑：
        # 不能再算运行中，否则主代理的「等待子代理结束」会空等到总超时，并发名额也被永久占着
        return sum(
            1 for h in self._handles.values()
            if h.status == "running" and (h.task is None or not h.task.done())
        )

    def running_snapshot(self) -> list[dict]:
        """plan-64-291: 运行中子代理清单（agent_id / 标题 / 已运行秒数）。

        运行期提醒的唯一数据源——主循环据此告诉主代理「还有谁在跑、跑了多久」，
        避免它在等待期重复劳动、或因误判卡死而自己动手。已完成的子代理不在内。
        """
        now = time.monotonic()
        snap: list[dict] = []
        for h in self._handles.values():
            if h.status != "running":
                continue
            elapsed = max(0.0, now - h.started_at) if h.started_at is not None else None
            snap.append({
                "agent_id": h.agent_id,
                "title": h.task_title or "",
                "elapsed_s": elapsed,
            })
        return snap

    async def wait_all(self) -> None:
        """等待所有仍在运行的子代理结束（collect_results(wait=true) 用）。"""
        pending = [h.task for h in self._handles.values() if h.task is not None and not h.task.done()]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    async def wait_one(self, timeout: float | None = None) -> bool:
        """等待任意一个运行中的子代理结束（v36 plan-321-1600 M3 并发排队用）。

        返回是否等到（False = 超时）。无运行中子代理时视为已就绪（True）。
        """
        pending = [h.task for h in self._handles.values() if h.task is not None and not h.task.done()]
        if not pending:
            # 没有可等的任务也要让出事件循环：调用方常在 while pending_count() > 0 里循环调用，
            # 若某个 handle 状态停在 running 而任务早已结束（收尾异常），这里不 await 就会把循环空转卡死
            await asyncio.sleep(min(0.5, timeout) if timeout else 0.05)
            return True
        done, _ = await asyncio.wait(pending, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        return bool(done)

    def inspect(self, agent_id: int, section: str = "all") -> dict | None:
        """返回某子代理的上下文/轨迹/结果（subagent_inspect 用）。"""
        h = self._handles.get(agent_id)
        if h is None:
            return None
        data: dict = {"agent_id": agent_id, "status": h.status}
        if section in ("all", "context"):
            data["context"] = {
                "title": h.task_title,
                "task_description": h.task_description,
                "handoff_summary": h.handoff_summary,
                "inherited_context": h.context_snapshot,
            }
        if section in ("all", "transcript"):
            data["transcript"] = h.trajectory
        if section in ("all", "result"):
            data["result"] = {
                "summary": h.summary,
                "findings": h.findings,
                "files_touched": h.files_touched,
                "risks": h.risks,
                # v36: 闭环字段同样可经 subagent_inspect 查看
                "verification": h.verification,
                "acceptance": h.acceptance,
                "error": h.error,
            }
        return data

    def agent_ids(self) -> list[int]:
        return list(self._handles.keys())


# ── plan-248-1258 M6: 结构化汇报解析 ──

# 标题行识别：去 # 后为短行（<=72 字符）且命中关键词即视为分节标题。
# 用宽松匹配（而非整行精确）以兼容 "### Risks / Open Questions"、"## 变更文件：" 等变体。
_FILES_HEAD = re.compile(r"(变更文件|改动文件|files?\s*(?:touched|changed|modified)|files\s*[:：])", re.IGNORECASE)
_RISK_HEAD = re.compile(r"(风险|未决|待确认|risks?|blockers?|open\s+questions?)", re.IGNORECASE)
_OTHER_HEADS = re.compile(
    r"(result|summary|results|结论|关键发现|findings|key\s+findings|后续建议|next\s+steps)",
    re.IGNORECASE,
)
# v36 (plan-321-1600 M1): 汇报闭环分节识别（验证动作/结果、验收标准逐条结论）。
# 与上面几组同口径：宽容匹配 "### Verification" / "## 验证：" 等变体。
_VERIFY_HEAD = re.compile(r"(验证|校验|verification|verified|how\s+verified|tests?\s+run)", re.IGNORECASE)
_ACCEPT_HEAD = re.compile(r"(验收|acceptance|definition\s+of\s+done)", re.IGNORECASE)
# v36 修复：交替项按长度递减（tsx 先于 ts、json 先于 js），并加词边界断言 (?!\w)，
# 避免「.json 被截成 .js」「.tsx 被截成 .ts」（此前短项优先，主代理拿到的变更文件
# 路径扩展名错误）；字符类补 ":" 以保留 Windows 盘符（此前 D:\...\file.json 丢盘符）。
_FILE_RE = re.compile(
    r"[\w./\\:-]+\.(?:tsx|ts|json|jsx|js|py|go|rs|java|cs|cpp|c|h|rb|php|sql|md|yaml|yml|toml"
    r"|svelte|scss|less|css|html|htm|vue|xml|txt|ini|cfg|sh|bat|ps1)(?![\w])"
)


def _parse_structured_report(handle: "SubagentHandle", text: str) -> None:
    """从子代理最终输出解析结构化字段（变更文件 / 风险 / 验证 / 验收）。

    子代理被引导输出分节汇报（结果/变更文件/关键发现/验证/验收/风险）；此处做宽容解析：
    识别到「变更文件」节时收集其中的文件路径，其余分节按条目收集。
    v36 (plan-321-1600 M1) 新增 verification / acceptance 两节，补齐验收闭环。
    解析失败不影响主流程（summary/findings 已保留全文）。
    """
    if not text:
        return
    try:
        section = ""
        # v36 (plan-321-1600 M1): 验证/验收节里的文件是**命令参数**（如 pytest xxx.py），
        # 不是变更产物——兜底提取时需排除，避免污染 Files Touched。
        _skip_lines: set[str] = set()
        for raw in text.splitlines():
            line = raw.strip()
            if not line:
                continue
            # 标题行：以 # 开头，或短行且以冒号结尾
            _is_head = line.startswith("#") or (len(line) <= 72 and line.endswith((":", "：")))
            _head_text = line.lstrip("#").strip()
            if _is_head and len(_head_text) <= 72:
                if _FILES_HEAD.search(_head_text):
                    section = "files"
                    continue
                if _RISK_HEAD.search(_head_text):
                    section = "risks"
                    continue
                if _VERIFY_HEAD.search(_head_text):
                    section = "verification"
                    continue
                if _ACCEPT_HEAD.search(_head_text):
                    section = "acceptance"
                    continue
                if _OTHER_HEADS.search(_head_text):
                    section = "other"
                    continue
            if section in ("verification", "acceptance"):
                _skip_lines.add(line)
            if section == "files":
                for f in _FILE_RE.findall(line):
                    if f not in handle.files_touched:
                        handle.files_touched.append(f)
            elif section == "risks":
                item = line.lstrip("-*·0123456789.) ").strip()
                if item and len(item) > 3 and item != "None":
                    handle.risks.append(item[:200])
            elif section in ("verification", "acceptance"):
                # v36: 同上宽容化——去项目符号后收集条目（None / n/a 视为空）
                item = line.lstrip("-*·0123456789.) ").strip()
                if item and len(item) > 3 and item.lower() not in ("none", "n/a"):
                    target = handle.verification if section == "verification" else handle.acceptance
                    target.append(item[:300])
        # 未识别到「变更文件」节时，兜底从全文提取文件路径（限量，避免噪声）。
        # v36: 排除验证/验收节的行（其中的文件多为命令参数，非变更产物）。
        if not handle.files_touched:
            _fallback = "\n".join(
                ln for ln in text.splitlines() if ln.strip() not in _skip_lines
            )
            for f in _FILE_RE.findall(_fallback)[:20]:
                if f not in handle.files_touched:
                    handle.files_touched.append(f)
    except Exception:  # noqa: BLE001
        logger.debug("[subagent] 结构化汇报解析失败(非阻塞)", exc_info=True)


def _first_meaningful_paragraph(text: str, limit: int = 300) -> str:
    """取汇报里第一段正文（跳过 ### 分节标题），用于完成通知的一句话摘要。"""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        return line[:limit]
    return ""


def format_completion_row(handle: "SubagentHandle") -> str:
    """plan-549-2281：完成通知的**用户可见**行文案（mailbox 落库成行，前端渲染「子代理已结束」）。

    与 `_format_completion_note`（模型注入，带 collect_results 引导）分开：
    面向用户的行不写工具调用话术；头部格式与提问 / 进度上报一致
    （`【子代理已完成 subagent#N「标题」】`），前端 parseSubagentNotice 据此解析来源与标题。

    plan-560-2311 B2：本函数只供**消息流展示**（`engine._on_subagent_finished` 调 mailbox.publish）。
    该 mailbox 落库项已不再参与历史回放、也不再注入模型——模型侧通道唯一是
    `_format_completion_note` / `_completion_queue`，两个函数不要互换用途。
    """
    title = handle.task_title or "(未命名子任务)"
    if handle.status == "done":
        body = _first_meaningful_paragraph(handle.findings or handle.summary or "")
        head = f"【子代理已完成 subagent#{handle.agent_id}「{title}」】"
        return f"{head}{body}" if body else head
    if handle.status == "cancelled":
        return f"【子代理已取消 subagent#{handle.agent_id}「{title}」】"
    head = f"【子代理失败 subagent#{handle.agent_id}「{title}」】"
    return f"{head}{(handle.error or '未知原因')[:200]}"


def _format_completion_note(handle: "SubagentHandle") -> str:
    """子代理完成通知文案（v36 plan-321-1600 M3）。

    形如：[子代理 #140 已完成] 任务标题：结论首段（files: 2，risks: 0）。
    该文本经 injected_inputs_provider 注入主代理上下文，使其不必轮询 collect_results。

    plan-560-2311 B2：本函数是子代理完成通知的**唯一模型通道**（`_enqueue_completion` →
    `drain_completions`）。mailbox 的 `SUBAGENT_COMPLETION` 已改为纯展示、不进模型上下文，
    不要再把本函数的文本发给 mailbox，否则模型会收到两份。
    """
    title = handle.task_title or "(未命名子任务)"
    if handle.status == "done":
        note = f"[子代理 #{handle.agent_id} 已完成] {title}"
        body = _first_meaningful_paragraph(handle.findings or handle.summary or "")
        if body:
            note += f"：{body}"
        note += f"（files: {len(handle.files_touched)}，risks: {len(handle.risks)}）"
        note += "。结果已就绪，可直接整合；需要完整结构化汇报时用 collect_results。"
        return note
    if handle.status == "cancelled":
        return f"[子代理 #{handle.agent_id} 已取消] {title}。"
    _resume_hint = "进度已保存，可用 resume_subagent 从中断处续跑。" if handle.resumable else ""
    return (
        f"[子代理 #{handle.agent_id} 失败] {title}：{(handle.error or '未知原因')[:200]}。"
        f"{_resume_hint}如需细节可用 subagent_inspect 查看其上下文与轨迹。"
    )
