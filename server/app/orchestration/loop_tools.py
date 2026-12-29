"""工作区快照、变更回执及工具卡呈现。"""
import json
import logging
import re
from app.core.enums import SenderType
from app.models.schemas import ChatMessage

logger = logging.getLogger("app.orchestration.agent_loop")


_WRITE_TOOLS = ("fs_write", "editor_apply_diff", "multi_file_edit")
_GIT_READONLY_SUBCMDS = frozenset({"diff", "status", "log", "blame", "show", "branch"})
# plan-20261120-non-tool-capture：MCP 工具默认仍按「可能写盘」处理——未知/导出类工具不能漏捕获；
# 只有名字明确是查询/读取类的才跳过全工作区扫描，否则读一次远程资源也要 walk 全仓
# （上限 5 万文件），MCP 密集会话的每一步工具调用都被拖慢。
_MCP_READONLY_WORDS = frozenset({
    "read", "get", "list", "search", "query", "find", "fetch", "lookup", "inspect",
    "describe", "view", "show", "stat", "count", "history", "outline", "preview",
    "diff", "status", "resolve", "schema", "health",
})


def _should_scan_workspace_tool(tool_name: str, args: dict | None, workspace: str) -> bool:
    """非写盘工具是否可能改动工作区文件（plan-20261120-non-tool-capture）。

    只读 shell 命令、只读 Git 子命令与只读 MCP 工具直接跳过，保持零扫描开销。
    """
    if not workspace or tool_name in _WRITE_TOOLS:
        return False
    if tool_name == "terminal_exec":
        cmd = str((args or {}).get("command") or "").strip()
        if not cmd:
            return False
        from app.orchestration.tools.shell_policy import is_readonly_command
        return not is_readonly_command(cmd)
    if tool_name == "ci_run":
        return True
    if tool_name == "git":
        sub = str((args or {}).get("command") or "").strip().lower()
        return sub not in _GIT_READONLY_SUBCMDS
    if tool_name.startswith("mcp_"):
        tokens = [t for t in re.split(r"[^a-z0-9]+", tool_name.casefold()) if t]
        return not any(tok in _MCP_READONLY_WORDS for tok in tokens)
    return False

# v34: 只读路径类工具——退化调用过滤范围（误执行无副作用，丢弃安全）


def _truncate_args(args: dict, limit: int = 800) -> str:
    try:
        s = json.dumps(args, ensure_ascii=False, indent=2, default=str)
    except (TypeError, ValueError):
        s = str(args)
    return s if len(s) <= limit else s[:limit] + "\n...(已截断)"


def _line_change_stat(before: str | None, after: str | None) -> tuple[int, int]:
    """行级变更统计（v2.2，对齐 ZCode computeLineChangeStat 简化版）。

    plan-20261019-diff: 直接复用 rollback_service.diff_stats——工具卡摘要 +N -M
    与展开区的行级 diff 必须同一套 SequenceMatcher 口径，否则会出现「摘要 +0 -0、
    展开却有一行新增」这类对不上的情况。
    """
    from .agent_loop import rollback_service

    return rollback_service.diff_stats(before, after)


def _fallback_after_text(result, target) -> str | None:
    """plan-1085: 磁盘读取失败时从工具结果 data 取兜底新内容。

    Windows 杀软/EDR 可能对刚写盘文件瞬时加锁，导致 agent_loop 写后读盘
    失败；写工具（editor_apply_diff/fs_write/multi_file_edit）在
    ToolResult.data 带回其写入的新内容（new_content / new_contents），
    此处用作 change_stat 与 rollback 记录的兜底数据源。data 不进模型上下文。
    """
    data = getattr(result, "data", None)
    if not isinstance(data, dict):
        return None
    nc = data.get("new_content")
    if isinstance(nc, str):
        return nc
    ncs = data.get("new_contents")
    if isinstance(ncs, dict):
        tn = str(target).replace("\\", "/")
        for k, v in ncs.items():
            if isinstance(k, str) and isinstance(v, str) and k.replace("\\", "/") == tn:
                return v
    return None


def _fallback_before_text(result, target) -> str | None:
    """plan-20261019-diff: 写前读盘失败时从工具结果 data 取写前内容。

    写工具在读取原文件时本来就知道旧内容，把它带回 data（不进模型上下文），
    可避免「写前读取失败 → before=None → 整篇被当成新增」的统计失真。
    """
    data = getattr(result, "data", None)
    if not isinstance(data, dict):
        return None
    oc = data.get("old_content")
    if isinstance(oc, str):
        return oc
    ocs = data.get("old_contents")
    if isinstance(ocs, dict):
        tn = str(target).replace("\\", "/")
        for k, v in ocs.items():
            if isinstance(k, str) and isinstance(v, str) and k.replace("\\", "/") == tn:
                return v
    return None


def _write_kind_to_bin(kind: str) -> bool | None:
    """文件类型 → _resolve_write_record 的三态入参（True=不可存文本全文）。

    oversize 也算 True：全文不落库、回滚走 checkpoint；区别只在于展示层会用
    diff 窗口补出 +N -M，见 build_diff_window。
    """
    from .agent_loop import rollback_service

    if kind == rollback_service.FILE_KIND_UNKNOWN:
        return None
    return kind != rollback_service.FILE_KIND_TEXT


def _resolve_write_record(*, bin_pre: bool | None, bin_post: bool | None,
                          disk_after: str | None, result, target,
                          turn_id: int, tool_name: str) -> tuple[bool, str | None]:
    """plan-1085: 写盘记录 binary 归属与 after 内容的三态归并。

    bin_pre/bin_post 为写前/写后 _is_binary_path 三态结果（True 二进制 /
    False 文本 / None 读取失败）；任一为 True 即按二进制记录（checkpoint 兜底）。
    文本归属时 after 优先磁盘内容；磁盘读取失败（杀软/EDR 瞬时锁）时回退工具
    返回的 new_content；仍不可得且写后读取失败未知时降级二进制记录并 warning。
    """
    is_bin = bin_pre is True or bin_post is True
    after = None if is_bin else disk_after
    if not is_bin and after is None:
        fb = _fallback_after_text(result, target)
        if isinstance(fb, str):
            after = fb
            logger.warning(
                "[write.result] turn=%s tool=%s path=%s 磁盘读取失败，"
                "用工具返回 new_content 兜底统计与记录",
                turn_id, tool_name, target,
            )
        elif bin_post is None:
            logger.warning(
                "[write.result] turn=%s tool=%s path=%s before/after 均不可得，"
                "按二进制记录",
                turn_id, tool_name, target,
            )
            is_bin = True
    return is_bin, after


async def _register_pre_checkpoint(db, *, turn_id: int, target: str, target_rel: str | None,
                                   existed_before: bool, ckpt: str | None,
                                   registered: set[str], consumed: set[str]) -> None:
    """登记一次写盘的备份信息（plan-20261019-toolcard-v2）。

    备份是工具执行**之前**取的（见调用处的 _pre_ckpt）：
      · 文件原本存在 → 把备份登记到本轮快照（同一文件每轮只登记首次写盘前的样子）；
        该文件本轮已有备份而登记被去重时，这份多取的立即删除，不留孤儿文件；
      · 文件原本不存在 → 登记为「本轮新建」，回滚时删除。
    """
    from .agent_loop import rollback_service

    key = target_rel or target
    if existed_before:
        reg = await rollback_service.record_checkpoint_for_turn(db, turn_id, ckpt or "", key)
        if reg:
            registered.add(key)
        elif ckpt:
            rollback_service.discard_checkpoint(ckpt)
        consumed.add(key)
    else:
        await rollback_service.record_checkpoint_for_turn(db, turn_id, "", key, new_file=key)


_SCREEN_TOOL_PREFIXES = ("desktop_", "browser_")
# 本轮上下文保留最近几张工具截图；超过「保留数 + 块大小」时一次裁到保留数
_KEEP_TOOL_IMAGES = 3
_PRUNE_TOOL_IMAGES_CHUNK = 3


def _prune_tool_images(image_msgs: list[ChatMessage]) -> int:
    """把较早的工具截图替换为文字占位，返回本次裁掉的张数（plan-20261019-desktop-precision）。

    为什么：截图会在本轮每次请求里重复发送。实测一轮二十多张截图后 prompt 从 34K 涨到 68K，
    单步耗时从 2 s 涨到 7–22 s；而旧截图对决策几乎没有价值。按块裁剪（攒满 3 张再一起裁）
    是 Anthropic 参考实现的做法：减少前缀变化次数，让供应商侧的提示缓存尽量多命中。
    """
    live = [m for m in image_msgs if m.content_blocks]
    if len(live) <= _KEEP_TOOL_IMAGES + _PRUNE_TOOL_IMAGES_CHUNK:
        return 0
    drop = live[: len(live) - _KEEP_TOOL_IMAGES]
    for m in drop:
        m.content_blocks = None
        m.content = "[系统] 这里原有一张较早的截图，已省略以控制上下文；请以最新截图为准。"
    return len(drop)


async def _emit_agent_msg(db, *, session_id, turn_id, thread_id, agent_id, agent_name,
                          msg_type, content) -> None:
    from .agent_loop import message_service

    await message_service.create_message(
        db, session_id=session_id, turn_id=turn_id, thread_id=thread_id,
        sender_type=SenderType.AGENT.value, sender_id=agent_id,
        msg_type=msg_type.value, content=content,
        buffered=True,  # 热路径消息走 write-behind 批量落库
    )


def _make_approval_emitter(session_id: int, pending_reminders: list[str] | None = None):
    """审批请求回调：广播 WS 事件，并触发 permission_request 钩子。

    S12（plan-41-197）：提示词型钩子的文本追加到 pending_reminders，
    在下一步构建 api_messages 时注入；命令型钩子在此执行。全部 fail-open，
    钩子失败不影响审批广播（用户仍能看到审批卡）。
    """
    from .agent_loop import hook_service, ws_manager


    async def _emit(approval_id: str, detail: dict) -> None:
        try:
            # 独立短会话：审批回调不在主循环 db 上下文里，避免干扰主连接
            from app.persistence.database import async_session_factory
            async with async_session_factory() as _hdb:
                _matcher = str(detail.get("tool") or "") or None
                for _hr in await hook_service.run_hooks(
                    _hdb, "permission_request",
                    {"approval_id": approval_id, "detail": detail, "session_id": session_id},
                    matcher_key=_matcher,
                ):
                    _inj = (_hr or {}).get("inject")
                    if _inj and pending_reminders is not None:
                        pending_reminders.append(f"[钩子提示词]\n{_inj}")
        except Exception:
            logger.debug("[agent] permission_request 钩子执行失败(不阻断)", exc_info=True)
        await ws_manager.broadcast(
            session_id,
            {"event": "approval.request", "payload": {"approval_id": approval_id, "detail": detail}},
        )

    return _emit


# ── 子代理工具处理 ──
