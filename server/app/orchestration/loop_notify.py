"""后台等待、提醒及团队成员选择。"""
import asyncio
import logging
import time
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.enums import MsgType, SenderType

logger = logging.getLogger("app.orchestration.agent_loop")


# plan-64-291: 运行中子代理提醒的节流间隔（步）——集合不变时至少间隔这么多步才重复注入
_SUBAGENT_REMINDER_STEP_GAP = 3


def _should_emit_running_reminder(*, has_running: bool, sig: tuple, last_sig: tuple,
                                  step: int, last_step: int) -> bool:
    """plan-64-291: 运行中提醒的节流判定。

    集合变化（新派发/完工）立即发；集合不变时每 _SUBAGENT_REMINDER_STEP_GAP 步才发一次
    ——避免每步都注入挤占上下文（对齐 Anthropic 的多智能体成本警示）；无运行中子代理不发。
    """
    if not has_running:
        return False
    if sig != last_sig:
        return True
    return step - last_step >= _SUBAGENT_REMINDER_STEP_GAP


def _format_elapsed_zh(seconds: float) -> str:
    """把已运行秒数格式化为中文时长（运行中提醒展示用）。"""
    if seconds < 60:
        return f"{int(seconds)} 秒"
    minutes = seconds / 60
    if minutes < 60:
        return f"{int(minutes)} 分钟"
    return f"{minutes / 60:.1f} 小时"


def _build_subagent_running_reminder(
    snapshot: list[dict], max_conc: int | None = None, pending: int | None = None,
) -> str:
    """plan-64-291: 构造「子代理运行中」提醒（等待期纪律的持续在场）。

    只陈述事实（谁在跑、跑了多久）+ 纪律三条，不替主代理决定具体做什么；
    子代理全部结束后自然消失（下一步 running_snapshot 为空即复位）。

    plan-549-2281（复盘）：补一句并发额度（上限 / 占用 / 剩余）。
    此前主代理只有「已经派满了被拒」那一刻才知道上限，派发前只能盲派；
    这条提醒每步都在场，能提前看到还剩几个名额，就不会把额度用到报错。
    """
    parts: list[str] = []
    for _r in snapshot:
        _title = str(_r.get("title") or "未命名任务")
        _elapsed = _r.get("elapsed_s")
        _suffix = ""
        if isinstance(_elapsed, (int, float)):
            _suffix = f"（已运行 {_format_elapsed_zh(float(_elapsed))}）"
        parts.append(f"#{_r.get('agent_id')}「{_title}」{_suffix}")
    # 额度行只在调用方给出上限时出现（子代理自身线程不提醒，不传这两个参数）
    quota = ""
    if max_conc is not None and max_conc > 0:
        used = pending if pending is not None else len(snapshot)
        quota = (
            f"并发额度：上限 {max_conc}，当前在跑 {used}，剩余 {max(0, max_conc - used)}。"
            "剩余为 0 时不要再派发，先把已有结果收回来。\n"
        )
    return (
        "[子代理运行中] 仍在运行：" + "、".join(parts) + "。"
        "子代理看起来慢通常只是还在跑，不代表卡死。\n"
        + quota +
        "等待期纪律：① 不要自己执行它们的任务——重复劳动会双倍消耗 token 与时间；"
        "② 只做与它们不重叠的工作；"
        "③ 没有非重叠工作可做时，调用 collect_results(wait=true) 阻塞等待，完成后统一整合其报告。"
    )


def _build_subagent_quota_reminder(max_conc: int, pending: int | None = None) -> str:
    """plan-20261115-subagent-quota：零在跑时的「并发额度」常驻提醒。

    `_build_subagent_running_reminder` 只在有子代理在跑时出现，于是主代理在**派发前**
    拿不到任何额度信息（用户反馈：经常不知道上限，只能一次派满、被动等拒绝）。
    这里单独给一条轻量额度行，按 `_SUBAGENT_REMINDER_STEP_GAP` 节流注入；
    剩余为 0 时明确告诉模型「先收结果、不要再派发」，避免无意义的重试。
    """
    used = max(0, int(pending or 0))
    remaining = max(0, max_conc - used)
    tail = (
        "剩余为 0 时不要再派发，先 collect_results(wait=true) 收取已有结果或自己做不重叠的工作。"
        if remaining == 0
        else "派发前按剩余名额规划一次派几个，避免派满被拒后重试。"
    )
    return (
        f"[子代理并发额度] 上限 {max_conc}｜当前在跑 {used}｜剩余 {remaining}。"
        "每次派发的回执也会带上实时额度。" + tail
    )


# plan-20261020-bgtask：后台命令运行中提醒的节流间隔（步）——集合不变时至少间隔这么多步才重复注入
_BG_REMINDER_STEP_GAP = 8


def _build_bg_running_reminder(rows: list[dict]) -> str:
    """plan-20261020-bgtask：本轮启动、仍在运行的后台命令提醒。

    只陈述事实 + 两条纪律：会自己结束的不必管（跑完会主动回报）；长驻服务用完必须主动停，
    确需保留给用户时要在最终回复里说明。集合清空后自然不再注入。
    """
    parts: list[str] = []
    for _r in rows[:5]:
        _cmd = " ".join(str(_r.get("command") or "").split())[:80]
        parts.append(
            f"`{_cmd}`（{_r.get('shell_id')}，已运行 {_format_elapsed_zh(float(_r.get('elapsed') or 0))}）"
        )
    more = f"（另有 {len(rows) - 5} 个未列出）" if len(rows) > 5 else ""
    return (
        "[后台命令运行中] 你在本轮启动的后台命令仍在运行：" + "；".join(parts) + more + "。\n"
        "· 会自己结束的（构建、测试）：跑完后系统会主动把结果送回来，无需轮询，继续做别的即可；\n"
        "· 长驻服务（dev server / watch / 后端）：不再需要时立刻用 terminal_bg_kill（BashKill）停止，"
        "不要留在后台占着端口；确需保留给用户使用时，在最终回复里说明它在运行以及如何访问。"
    )


def _subagent_context_snapshot(subagent_context: dict, original_request: str = "") -> dict:
    """plan-248-1258 M6: 汇总主代理的当前上下文快照，传给子代理并留档供 inspect。

    让子代理继承任务关键上下文（原始请求、当前清单、沙箱/工作区），
    同时主代理事后可经 subagent_inspect 回看当时交接了什么。
    """
    snap: dict = {}
    try:
        if original_request:
            snap["original_request"] = original_request[:2000]
        for key in ("main_task_id", "model_id", "permission_mode", "approval_mode"):
            v = subagent_context.get(key)
            if v not in (None, ""):
                snap[key] = v
        todos = subagent_context.get("todos")
        if isinstance(todos, list) and todos:
            snap["todos"] = [
                {"content": str(t.get("content"))[:200], "status": t.get("status")}
                for t in todos[:20] if isinstance(t, dict)
            ]
        summary = subagent_context.get("context_summary")
        if summary:
            snap["context_summary"] = str(summary)[:1500]
    except Exception:  # noqa: BLE001
        logger.debug("[agent] 子代理上下文快照构建失败(非阻塞)", exc_info=True)
    return snap


# 等待被新消息打断时交给调用方的提示（消息本身留在注入队列里，下一步由注入通道交给模型）
_WAIT_WOKEN_NOTE = "等待期间收到了新的消息（见紧随其后的消息），请先处理它。"


def _has_injected_inputs(turn_id: int, *, urgent_only: bool = False) -> bool:
    try:
        from app.orchestration.engine import has_injected_inputs

        return has_injected_inputs(turn_id, urgent_only=urgent_only)
    except Exception:  # noqa: BLE001 — 取不到队列状态按「没有」处理，退回原有的等待行为
        return False


async def _await_background_subagents(manager, *, session_id: int, turn_id: int,
                                      thread_id: int | None,
                                      cancel_event: asyncio.Event | None) -> list[str] | None:
    """v43: 主代理收工后等待后台子代理结束（turn 保持运行，前端显示「等待子代理结束…」）。

    语义（对齐用户需求）：后台子代理运行时主代理可继续并行工作；主代理做完自己的事
    （本步无工具调用、准备结束 turn）而子代理仍在跑时，turn **不结束**——阻塞等待，
    期间会话保持 running（左侧转圈、输入框显示停止按钮），子代理结束后由调用方把
    完成报告注入同一 turn 继续，不伪造用户消息、不新开唤醒轮。

    返回：
        - list[str]：等待结束后待注入的完成报告（可能为空，表示无报告可取）；
        - None：等待期间收到用户中断信号（调用方应结束 turn；子代理已由 cancel_turn 统一取消）。

    每个采样周期（0.5s）检查一次中断信号，保证停止按钮响应及时；
    超过 settings.subagent_wait_timeout_s 仍未结束则停止等待（剩余结果走完成唤醒兜底）。
    """
    from .agent_loop import _broadcast_turn_status, settings

    def _pending() -> int:
        try:
            return int(manager.pending_count())
        except Exception:
            return 0

    async def _show(pending: int) -> None:
        label = (f"等待子代理结束…（{pending} 个运行中）" if pending > 1 else "等待子代理结束…")
        try:
            await _broadcast_turn_status(session_id, turn_id, thread_id, label)
        except Exception:
            logger.debug("[agent] 等待子代理状态广播失败(非阻塞)", exc_info=True)

    async def _clear() -> None:
        try:
            await _broadcast_turn_status(session_id, turn_id, thread_id, "")
        except Exception:
            logger.debug("[agent] 等待子代理状态清除失败(非阻塞)", exc_info=True)

    timeout_s = float(getattr(settings, "subagent_wait_timeout_s", 1800.0) or 0.0)
    started = time.monotonic()
    pending = _pending()
    if pending > 0:
        logger.info("[agent] turn=%s 主代理已收工，等待 %d 个后台子代理结束（上限 %.0fs）",
                    turn_id, pending, timeout_s)
        await _show(pending)
        while pending > 0:
            if cancel_event is not None and cancel_event.is_set():
                logger.warning("[agent] turn=%s 等待子代理期间收到中断信号", turn_id)
                await _clear()
                return None
            if timeout_s > 0 and (time.monotonic() - started) >= timeout_s:
                logger.warning("[agent] turn=%s 等待子代理超时(%.0fs)，剩余 %d 个转由完成唤醒兜底",
                               turn_id, timeout_s, pending)
                break
            # 等待期间到达的消息（用户追加 / 子代理提问 / 子会话汇报）不能被晾到子代理结束：
            # 提问方（后台子代理）正阻塞等答复，主代理却在这里等它——互相等到超时。
            # 让出等待，调用方带着提示继续下一步，由注入通道把消息交给模型。
            if _has_injected_inputs(turn_id, urgent_only=True):
                await _clear()
                return [_WAIT_WOKEN_NOTE]
            try:
                # 单次最多等 0.5s：既避免忙轮询，又保证停止按钮响应时延可接受
                await manager.wait_one(timeout=0.5)
            except Exception:
                await asyncio.sleep(0.5)
            _now_pending = _pending()
            if _now_pending != pending:
                pending = _now_pending
                if pending > 0:
                    await _show(pending)
        await _clear()
    # 收尾瞬间才到的消息同样要处理（否则 turn 一结束，这些注入项就被丢弃）
    if _has_injected_inputs(turn_id):
        return [_WAIT_WOKEN_NOTE]
    try:
        return list(manager.drain_completions())
    except Exception:
        logger.debug("[agent] 子代理完成报告取出失败(非阻塞)", exc_info=True)
        return []


def _running_subagents_note(manager) -> str:
    """并发闸门拒绝时的「现在谁在跑」摘要（plan-20261022-subagent-reject-fast）。

    主模型只有知道占用名额的是哪些任务，才能判断该 collect_results 收谁的结果、
    哪些活可以自己做，而不是盲目重试一次派发。异常一律降级为空串，不影响拒绝本身。
    """
    try:
        snap = manager.running_snapshot()
    except Exception:
        return ""
    parts: list[str] = []
    for s in snap[:5]:
        title = str(s.get("title") or "未命名任务")
        elapsed = s.get("elapsed_s")
        suffix = f"（已运行 {int(elapsed)} 秒）" if isinstance(elapsed, (int, float)) else ""
        parts.append(f"#{s.get('agent_id')} {title}{suffix}")
    if len(snap) > 5:
        parts.append(f"等共 {len(snap)} 个")
    return "、".join(parts)


# plan-549-2281 复盘修复：操控子代理的档位解析抽成纯函数——此前逻辑内联在 spawn 分支里，
# 测试只剩一条近乎永真的断言，真实解析（lowest=最低非关闭档 / follow / 指定档）零覆盖。
_EFFORT_RANK: dict[str, int] = {"minimal": 0, "low": 1, "medium": 2, "high": 3}


# plan-549-2281 复盘修复：spawn 的执行模式解析抽成纯函数——此前逻辑内联在 spawn 分支，
# 守护测试只能手工复刻一份等价实现（实现漂移时测试照样绿）。测试现在直接测本函数。
def _mode_kind(mode: object) -> str:
    """模式名 → 判定档（plan-560-2311 C1）。

    本模块的模式护栏统一走这里，事实源在 `permission_profile_service.resolve_mode_kind`
    （审批层、能力矩阵、提示词层共用同一份口径，避免各写一份而漂移）。
    配置层不可用时退回内置四档匹配——行为与改造前一致，不放大拒绝面。
    """
    raw = str(mode or "").strip()
    try:
        from app.services.permission_profile_service import resolve_mode_kind

        return resolve_mode_kind(raw)
    except Exception:  # noqa: BLE001 — 配置层异常时按原名判定（旧行为）
        logger.warning("[agent] 模式归一失败 mode=%s(按原名判定)", raw, exc_info=True)
        return raw


def resolve_subagent_readonly(mode: object, explore: bool, master_mode: str | None) -> bool:
    """spawn_subagent 的执行模式解析：显式 mode（readonly/agent）压过兼容别名 explore；
    主代理处于只读 / 计划模式时强制只读（模式语义护栏）。

    操控子代理（purpose=operator）不在此函数职责内：只读会话里它被直接拒绝、
    其余会话强制可写，见 spawn 分支。

    plan-560-2311 C1：`master_mode` 按 kind 归一后再比较——此前拿原始模式名与
    ("readonly", "plan") 做等值比较，自定义 kind=readonly/plan 模式两者都不等，
    护栏被整体跳过（自定义只读模式可派可写子代理）。归一事实源在
    `permission_profile_service.resolve_mode_kind`，不改写会话里存的模式名。
    """
    want = str(mode or "").strip().lower()
    if want not in ("readonly", "agent"):
        want = ""
    readonly = (want == "readonly") if want else bool(explore)
    if _mode_kind(master_mode) in ("readonly", "plan"):
        readonly = True
    return readonly


def lowest_open_effort(levels: list[str]) -> str:
    """模型声明的档位里取最低的「非关闭」档；读不到或全关闭时用 low。

    不能直接取列表首元素——reasoning_efforts 的顺序由用户配置决定，未排序时取错档。
    """
    open_levels = [
        str(x or "").lower() for x in (levels or [])
        if str(x or "").strip() and str(x).lower() != "none"
    ]
    if not open_levels:
        return "low"
    open_levels.sort(key=lambda x: (_EFFORT_RANK.get(x, 50), x))
    return open_levels[0]


def _looks_like_effort_typo(word: str) -> bool:
    """判断该值是否像是对已知档位名的拼写错误（lowestt / hihg …）。

    只在「几乎拼错」的窄范围内判定，避免把供应商自定义档位名误伤成错值。
    """
    from difflib import get_close_matches

    return bool(get_close_matches(
        word, ["lowest", "follow", *sorted(_EFFORT_RANK)], n=1, cutoff=0.85,
    ))


def resolve_operator_effort(want: str, levels: list[str]) -> str | None:
    """操控子代理思考档位：follow=跟随主档位（None）；lowest=最低非关闭档；其余按字面。

    plan-549-2281 修复：旧实现把任意字符串原样透传（`return w[:20]`），
    用户把 `operator_subagent_effort` 配成 "none" 或拼错成 "lowestt" 时，这个值会直接进
    模型请求——网关要么拒绝要么静默降级，用户完全看不出是配置错了。现在按四档判定：
      ① 命中模型本轮声明的档位（大小写不敏感）→ 返回声明里的原始字面量（部分模型区分大小写）；
      ② 命中通用档位语义（minimal/low/medium/high）→ 按字面传，各供应商自行解释；
      ③ 关闭语义（none）或明显拼错（lowestt）→ 记为无效配置，回落最低非关闭档；
      ④ 其余未知值：模型已声明档位就按声明校验（无效即回落），读不到档位则保持旧的宽松透传
         （供应商可能只在请求期才确定档位，硬拒会把可用配置变成不可用）。
    """
    w = str(want or "lowest").strip().lower() or "lowest"
    if w == "follow":
        return None
    if w == "lowest":
        return lowest_open_effort(levels)
    declared = [str(x) for x in (levels or []) if str(x or "").strip()]
    for level in declared:
        if level.strip().lower() == w:
            return level[:20]
    if w in _EFFORT_RANK:
        return w[:20]
    if w == "none" or _looks_like_effort_typo(w):
        # none = 关闭思考，不是可用档位；拼错值必然被网关拒绝或静默降级
        logger.warning(
            "[agent] 操控子代理档位配置无效(%r)，回落最低非关闭档", want,
        )
        return lowest_open_effort(declared)
    if declared:
        logger.warning(
            "[agent] 操控子代理档位 %r 不在模型支持档位 %s 中，回落最低非关闭档", want, declared,
        )
        return lowest_open_effort(declared)
    return w[:20]


def _subagent_concurrency_rejection(running: int, max_conc: int, running_note: str = "") -> str:
    """并发已满时回给主模型的说明——**立即拒绝**，不再排队等空位。

    plan-20261022-subagent-reject-fast：原实现先等 60 秒再拒绝。等待期主模型拿不到
    任何进度、用户只看到一张卡住的卡片，最后结果仍是失败——等待不产生收益，
    只把「并发满」这件事延后一分钟才告诉主模型。这里一次性说清原因、占用者与下一步。
    """
    detail = f"\n当前在运行：{running_note}" if running_note else ""
    return (
        f"Error: 会话内子代理并发已满（{running}/{max_conc} 个在运行），"
        "本次未创建子代理，派发已取消。"
        f"{detail}\n"
        "不要重复调用 spawn_subagent 重试。请先 collect_results(wait=true) 收取已有结果，"
        "或直接自己完成剩余工作；确需更多并行时，由用户到 设置 →「子代理」调高"
        f"「单会话同时运行上限」（当前 {max_conc}），等有子代理结束后再派发。"
    )


def _as_bool(value: object) -> bool:
    """宽松解析布尔参数（缺失、None 一律按假）。

    跨供应商的布尔形态不一致：ta3 等网关会把 true/false 写成字符串，`bool("false")`
    得到的是 True——旧判据直接 bool() 会让「明确说了不等待」的调用误阻塞到总时长上限。
    这里只认明确的真值，其余（含无法识别的写错值）都按假处理，宁可立即返回也不卡住。
    """
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("", "false", "0", "no", "off", "none", "null"):
        return False
    try:
        # 数字字符串（"2" / "1.0"）按非 0 为真；识别不了的一律按假
        return float(text) != 0
    except ValueError:
        return False


def _question_waiter_alive(manager, agent_id: int):
    """构造「子代理仍在正常等待」的存活判定（plan-565-2323 G16）。

    提问等待不设总时长上限，靠这条判定兜底：会话执行已结束、管理器已销毁、或该子代理已进入
    终态时必须立刻停等，否则子代理会挂成僵尸（进程还在、永远不产出）。

    为什么逐项看这几条：
      · manager 仍在 `_managers` 注册表里 → 会话级管理器没被销毁（`subagent.cleanup` 会摘除并
        同时 `clear_session`，两道防线互不依赖）；
      · `owner_active` → 主代理 turn 仍存活（turn 收尾时 `pause_for_turn_end` 置 False 并取消
        处于等待态的子代理任务）；
      · handle 仍是 running 且任务未 done → 自己没被终止（用户「终止」→ `cancel()` →
        `task.cancel()`，取消会直接穿透 `wait_reply`，这里只是数据面兜底）。

    任何一步读不到状态都返回 True（按存活处理）：读不到状态不能成为误杀子代理的理由。

    【等待靠什么结束】三条确定性信号，任一成立即立刻停等（绝不靠时间）：
      1. 子代理被终止（用户「终止」/ turn 收尾）→ `task.cancel()` → `CancelledError` 从
         `wait_reply` 直接穿透，本判定根本没机会参与；
      2. 会话执行已结束 / 管理器已销毁 → `peek_subagent_manager` 取不到、或 `owner_active`
         为假 → 本判定返回 False，`wait_reply` 清场后返回 None（子代理按最佳判断继续）；
      3. 该子代理已不在 running（被别的路径落了终态）→ 同上返回 False。
    **不要**在此基础上再加时间上限：用户口径是「等用户回答不设上限」，加了就退回到
    「看门狗先杀子代理」的老缺陷（plan-565-2323 G16 的成因）。
    """
    from app.orchestration.subagent import peek_subagent_manager

    try:
        session_id = int(getattr(manager, "session_id", 0) or 0)
    except (TypeError, ValueError):
        return lambda: True
    if session_id <= 0:
        # 拿不到会话 id（manager 缺失 / 测试桩）：不做存活判定，靠取消传播兜底。
        # 不能在这里返回 False——那等于把「读不到状态」当成「会话已死」，会误杀等待。
        return lambda: True
    aid = int(agent_id)

    def _alive() -> bool:
        try:
            mgr = peek_subagent_manager(session_id)
            if mgr is None:
                return False
            if not bool(getattr(mgr, "owner_active", True)):
                return False
            handle = mgr.get(aid)
            if handle is None:
                return False
            if str(getattr(handle, "status", "running")) != "running":
                return False
            task = getattr(handle, "task", None)
            if isinstance(task, asyncio.Task) and task.done():
                return False
            return True
        except Exception:  # noqa: BLE001 — 判定失败按存活处理，不能误杀
            return True

    return _alive


async def _run_report_to_leader(comm: dict, args: dict, *, session_id: int, turn_id: int,
                                thread_id: int | None, agent_id: int, agent_name: str,
                                db: AsyncSession) -> str:
    """report_to_leader 工具实现（plan-330-1648 M4）：子代理 → 主代理上报/提问。

    - 落子代理线程（面板可见）+ 进主代理注入队列（下一次 LLM 调用前可见）；
    - wait=true（提问并等答复）对所有子代理可用：plan-541-2264 起子代理一律后台执行，
      主代理不会阻塞在派发上，因此不存在“同步子代理等待会死锁”的情况；
    - 等待答复**没有总时长上限**（plan-565-2323 G16），未收到答复才返回“按最佳判断继续”。

    plan-549-2281：`kind=question` 改走 mailbox P0（`subagent_comm.publish_question`）——
    子会话下线后，它是唯一的「能打断主代理次要等待」的求助通道。旧实现只写
    `_pending_inputs`，主代理正在跑前台命令或卡在 wait 轮询时读不到，子代理白等到超时。

    plan-565-2323 G16：等待前把 `handle.waiting` 置真，让停滞看门狗把这段时间当作**正常等待**
    （与瞬时故障保活同口径）。旧实现只靠 `wait_reply` 的 600s 超时，而看门狗阈值也是 600s，
    于是看门狗必然先 cancel 掉驱动任务，子代理落 failed「长时间无活动」——「没等到答复就按
    最佳判断继续」的分支永远走不到。现在的兜底不是时间，是 `alive` 判定 + 取消传播：
    子代理被终止、turn 收尾、管理器销毁都会让等待立刻结束（见 `subagent_comm.wait_reply`）。
    """
    from .agent_loop import message_service

    manager = comm.get("manager")
    message = str(args.get("message") or "").strip()
    if not message:
        return "Error: message is required."
    kind = str(args.get("kind") or "progress").lower()
    if kind not in ("progress", "question"):
        kind = "progress"
    wait = bool(args.get("wait", False)) and kind == "question"
    label = "子代理提问" if kind == "question" else "子代理进度上报"
    # 1) 落子代理线程（面板可见，与普通文本同渲染路径）
    try:
        await message_service.create_message(
            db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
            sender_type=SenderType.AGENT.value, sender_id=agent_id,
            msg_type=MsgType.TEXT.value,
            content={"text": f"【{label}】{message}", "agent_name": agent_name,
                     "subagent_report": kind},
        )
    except Exception:
        logger.debug("[agent] 子代理上报落库失败(非阻塞)", exc_info=True)

    if kind == "question":
        # 2a) 提问：P0 投递（能打断主代理等待）+ 阻塞等答复
        from app.orchestration import subagent_comm

        task_title = str(comm.get("task_title") or "")
        qid = await subagent_comm.publish_question(
            session_id=session_id, agent_id=agent_id,
            task_title=task_title, message=message,
            # plan-20261026-notice-turn：提问行归属主代理轮次，撤回该轮时一并软删
            turn_id=turn_id,
        )
        reply = None
        if wait:
            # plan-565-2323 G16：等待前置真 handle.waiting——停滞看门狗据此走「正常等待」
            # 豁免分支（与瞬时故障保活同口径）。`finally` 复位覆盖全部出口：
            # 收到答复、取消（CancelledError 穿透）、会话结束（alive 判定返回 None）、异常。
            # 不复位的后果：子代理此后每次模型调用之间都会被看门狗当成「等待中」无条件
            # touch，真正的停滞再也检测不到（等于把看门狗关掉）。
            #
            # 【为什么缺省没有上限】用户口径：主代理也可能不确定而去问用户，用户可能很久才回答，
            # 此时应当继续等。只有**模型自己显式传了 timeout_s** 才作为上限生效（那是它的主动
            # 选择，也保住既有「限时提问」语义）；不传 = 一直等到收到答复或被兜底条件打断
            # （终止 / turn 收尾 / 管理器销毁 / 被新提问取代），见 `subagent_comm.wait_reply`。
            _limit = float(args.get("timeout_s") or 0) or None
            handle = manager.get(agent_id) if manager is not None else None
            if handle is not None:
                handle.waiting = True
            try:
                reply = await subagent_comm.wait_reply(
                    qid, _limit, alive=_question_waiter_alive(manager, agent_id),
                )
            finally:
                if handle is not None:
                    handle.waiting = False
        if not wait:
            # plan-549-2281 修复：不等答复的提问不能留在登记表里——主代理答复时
            # resolve_question 会 set 一个没有等待者的 event，答复凭空丢失。
            # 旧 subsession_tool_runner 在此显式 discard_question，迁移时丢了这道防线；
            # 立刻作废后，主代理的 send_to_subagent 会走 push_agent_input 注入子代理上下文。
            subagent_comm.discard_question(qid)
            return (
                f"Question delivered to the main agent (question_id={qid}). "
                "Keep working on anything that does not depend on the answer; do NOT resend it. "
                "If the main agent replies, the reply is injected into your context before your next model call."
            )
        if reply is None:
            # 走到这里只有两种可能：模型自己限了时并到点，或等待被兜底条件打断
            # （子代理被终止 / turn 收尾 / 管理器销毁 / 提问被新提问取代）。
            _why = (f"within {int(_limit)}s " if _limit else "(the question was withdrawn or the wait was interrupted) ")
            return (
                f"No reply from the main agent {_why}. Continue with your best "
                "judgment and record the open question in your final report."
            )
        return f"Reply from the main agent:\n{reply}"

    # 2b) 进度上报：异步，不打断主代理
    if manager is not None:
        manager.notify_leader(agent_id, message, kind)
    return "Reported to the main agent. Continue working — do NOT wait for an acknowledgement."
