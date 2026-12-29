"""分层上下文构建器（v2）。

统一入口 build(agent, turn, session, project) → ContextBundle。
分层片段（注意力递减）：
1. Current Goal  2. Working Directory & Tool Rules  3. Git Repos  4. Project Rules
5. Project Structure  6. Session Memory  7. Subagent Handoff  8. Skills/MCP
9. Global Context  10. Token Budget
"""
import logging
from sqlalchemy.ext.asyncio import AsyncSession
from app.services.attachment_service import run_attachment_io
from app.core.config import settings
from app.orchestration.approval_policy import normalize_approval_mode, normalize_execution_mode
from app.orchestration.prompts import build_main_system_prompt
from app.orchestration.rules_loader import load_session_rules, project_structure_brief
from app.orchestration.tools.shell_env import shell_hint

from .context_bundle import (
    ContextBundle,
    HISTORY_ROLE_AGENT_TEXT as HISTORY_ROLE_AGENT_TEXT,
    HISTORY_ROLE_DISPLAY_ONLY as HISTORY_ROLE_DISPLAY_ONLY,
    HISTORY_ROLE_SYSTEM_INPUT as HISTORY_ROLE_SYSTEM_INPUT,
    HISTORY_ROLE_USER_INPUT as HISTORY_ROLE_USER_INPUT,
    _ATT_TYPE_LABEL,
    _attachment_abs_path,
    _resolve_mode_kind,
    _ta3_system_reminder as _ta3_system_reminder,
    resolved_history_role as resolved_history_role,
)
from .context_refs import (
    _REFS_SKILL_BODY_MAX as _REFS_SKILL_BODY_MAX,
    _SKILLS_CHARS_BUDGET as _SKILLS_CHARS_BUDGET,
    _SKILLS_GUIDANCE as _SKILLS_GUIDANCE,
    _SKILLS_LIST_MAX as _SKILLS_LIST_MAX,
    _build_skills_block as _build_skills_block,
    _load_plugins,
    _load_refs_context,
    _load_skills_and_mcp,
    _load_turn_refs,
    _render_skills as _render_skills,
    _skills_tail_note as _skills_tail_note,
    _skills_used_chars as _skills_used_chars,
    _split_refs,
)
from .context_memory_view import (
    _INHERIT_MAX_CHARS as _INHERIT_MAX_CHARS,
    _INHERIT_MAX_MESSAGES as _INHERIT_MAX_MESSAGES,
    _INHERIT_PER_MESSAGE_CHARS as _INHERIT_PER_MESSAGE_CHARS,
    _PLAN_HISTORY_RULE_HEADER as _PLAN_HISTORY_RULE_HEADER,
    _PLAN_OPEN_STATUSES as _PLAN_OPEN_STATUSES,
    _PLAN_STATUS_LABELS as _PLAN_STATUS_LABELS,
    _build_paused_subagents_block,
    _build_paused_workflows_block,
    _build_workflow_decisions_block,
    _collect_plan_history as _collect_plan_history,
    _load_completed_turns_rows as _load_completed_turns_rows,
    _load_completed_turns_snapshot as _load_completed_turns_snapshot,
    _load_memories,
    _resolve_rule_language,
    _resolve_session_language,
    _session_memory_summary,
    _symbol_index_hint,
    _task_keywords,
)
from .context_ta3 import (
    _ONE_DAY_SECONDS as _ONE_DAY_SECONDS,
    _TA3_MEMORY_INDEX_MAX_BYTES as _TA3_MEMORY_INDEX_MAX_BYTES,
    _TA3_MEMORY_INDEX_MAX_LINES as _TA3_MEMORY_INDEX_MAX_LINES,
    _TA3_MEMORY_INDEX_WARNING as _TA3_MEMORY_INDEX_WARNING,
    _TA3_PROJECT_CONTEXT_MAX_CHARS as _TA3_PROJECT_CONTEXT_MAX_CHARS,
    _build_ta3_memory_injection,
    _build_ta3_project_context,
    _build_ta3_skills_section,
    _build_ta3_workspace_section as _build_ta3_workspace_section,
    _finalize_ta3_main_bundle,
    _load_ta3_memory_entries as _load_ta3_memory_entries,
    _resolve_ta3_model_meta,
    _ta3_append_freshness as _ta3_append_freshness,
    _ta3_data_root as _ta3_data_root,
    _ta3_freshness_warnings as _ta3_freshness_warnings,
    _ta3_index_line as _ta3_index_line,
    _ta3_memory_age_days as _ta3_memory_age_days,
    _ta3_memory_description as _ta3_memory_description,
    _ta3_memory_dirs as _ta3_memory_dirs,
    _ta3_memory_slug as _ta3_memory_slug,
    _ta3_memory_system_prompt as _ta3_memory_system_prompt,
    _ta3_read_context_block as _ta3_read_context_block,
    _ta3_rewrite_tool_names,
    _ta3_sanitize_path as _ta3_sanitize_path,
    _ta3_truncate_index as _ta3_truncate_index,
    _ta3_user_level_rules as _ta3_user_level_rules,
    _ta3_visible,
)
from .context_replay import (
    _MAX_INLINE_IMAGES as _MAX_INLINE_IMAGES,
    _MAX_INLINE_IMAGE_BYTES as _MAX_INLINE_IMAGE_BYTES,
    _load_inline_image_blocks,
    append_replay,
)
from .context_subagent import (
    _TA3_SUBAGENT_DEFAULT_ROLE as _TA3_SUBAGENT_DEFAULT_ROLE,
    _TA3_SUBAGENT_HANDOFF as _TA3_SUBAGENT_HANDOFF,
    _TA3_SUBAGENT_ROLE_PROMPTS as _TA3_SUBAGENT_ROLE_PROMPTS,
    _TA3_SUBAGENT_TAIL as _TA3_SUBAGENT_TAIL,
    _TA3_SUBAGENT_TOOL_SCOPE as _TA3_SUBAGENT_TOOL_SCOPE,
    _build_ta3_subagent_context as _build_ta3_subagent_context,
    _ta3_member_system as _ta3_member_system,
    build_subagent_context as build_subagent_context,
    subagent_prompt_preview as subagent_prompt_preview,
)

logger = logging.getLogger("app.orchestration.context_manager")


async def build_main_context(
    db: AsyncSession, *, agent, session, project, turn, user_message: str,
    attachments: list[dict] | None = None,
    multimodal: bool = False,
    enable_subagents: bool = True,
    team_notice: str | None = None,
    # plan-19-82 步骤7: 语言判定专用文本。默认 None=用 user_message；
    # 目标续跑轮的系统提醒是写死中文，不能代表用户语言，此时传 "" 触发
    # 回退检索「最近一条真实用户消息」判定。
    language_text: str | None = None,
    plan_history: str = "",
    goal: dict | None = None,
    available_tools: set[str] | None = None,
    # 下一步建议卡：开启时才在系统提示词里注入「收尾给建议」一节（见 build_main_system_prompt）
    suggestion_enabled: bool = False,
    # plan-128-518: 模型可见的目标完成工具名（ta3 会话为伪装名 CompleteGoal，其它为 goal_complete）
    goal_tool_name: str = "goal_complete",
    # plan-166-767: 请求携带的权威模型（切换模型后立即发送时优先），
    # 决定摘要阈值/注入预算按「目标模型窗口」计算。
    effective_model_id: int | None = None,
    # plan-91-394: 中断可续跑的子代理清单（list_resumable_subagents 产出）。非空时注入 developer 段，
    # 让模型在用户说“继续”时知道有哪些子代理可以续跑，并主动调用 resume_subagent。
    paused_subagents: list[dict] | None = None,
    # 工作流运行时：可续跑的暂停工作流清单（list_paused_workflows 产出）
    paused_workflows: list[dict] | None = None,
    # 等待确认的工作流步骤（list_pending_gates 产出）
    workflow_decisions: list[dict] | None = None,
) -> ContextBundle:
    """构建主代理上下文。

    plan_history（plan-644）：本会话此前各轮计划需求全集，仅 plan 模式
    由调用方收集传入；非空时作为 developer 片段注入（多轮迭代零丢失的
    机制保证）。

    goal（plan-671）：会话目标快照 {text, turns_used}；目标激活时
    持久目标文本放在当轮 turn_parts，用户原文只在末尾消息出现。

    available_tools（plan-147-674）：当前会话实际暴露给模型的工具名集合
    （经模式白名单与供应商伪装层过滤后）。None 表示未知（按全量处理）；
    集合中无 read_attachment 时附件引导文案降级为通用表述，避免提示词
    引导模型调用不存在的工具。
    """
    workspace = session.worktree_path or (project.path if project else "")
    # plan-75-332: 两条正交控制轴——执行模式（能做什么）与权限模式（要不要问）。
    # 旧值（default / accept_edits）在此归一化，存量会话不会让模式解析落空。
    _execution_mode = normalize_execution_mode(getattr(session, "permission_mode", None))
    # plan-560-2311 C5：另取一份**判定档**——自定义 kind=readonly/plan 模式的名字不在内置
    # 字面量里，下面三处等值比较（_is_plan_mode / workflow_mode / ta3 附加提示词）全都不命中，
    # 于是自定义计划模式拿不到规划工作流段、自定义只读模式拿到的是可写版规范。
    # 只用于判定，`_execution_mode` 本身仍按原样向下传递（模式名不得被改写）。
    _mode_kind = _resolve_mode_kind(getattr(session, "permission_mode", None))
    _approval_mode = normalize_approval_mode(getattr(session, "approval_mode", None))
    # v23: ta3 供应商模型 → 还原式系统提示词（远端主体 + ta3 纪律 + 当前项目规范）
    ta3_meta = await _resolve_ta3_model_meta(db, agent, session)
    # v7: 非 plan 模式下裁剪系统提示词的规划工作流，避免模型自发写计划文档索要确认
    _is_plan_mode = _mode_kind == "plan"
    # plan-19-82: 回复语言由「本轮最新用户消息」决定（与界面语言设置无关）。
    # 空消息/纯附件场景回退检索最近一条含文本的 user 消息，避免误判。
    _lang_src = user_message if language_text is None else language_text
    _user_lang = await _resolve_session_language(db, getattr(session, "id", None), _lang_src)
    _reply_lang, _lang_source = await _resolve_rule_language(workspace, project, _user_lang)

    # plan-601-2495：ta3 下 system 只承载官方段（persona → 任务列表 → <available_skills> →
    # 记忆 → <project-context> → 工作区目录，systemPromptAssembly.js:228-239）；chatcoder 自有
    # 但功能必需的上下文（目标、可续跑任务、计划历史、压缩检查点、截断提示、本轮引用、附件）
    # 收进 _ta3_reminders，最终以 <system-reminder> 放进当轮 user 消息。
    _ta3_sys: dict[str, str] = {}
    _ta3_reminders: list[str] = []
    if ta3_meta is not None:
        from app.orchestration.prompts.ta3_fusion import build_ta3_system_prompt
        system_prompt = build_ta3_system_prompt(
            ta3_meta, workspace=workspace, enable_subagents=enable_subagents,
            execution_mode=_execution_mode, approval_mode=_approval_mode,
            language=_reply_lang,
            language_source=_lang_source,
        )
        logger.info("[context] 会话 %s 使用 ta3 还原式系统提示词", session.id if session else "-")
    else:
        # plan-20261015-browser-agent：浏览器工具实际下发给模型时才注入浏览器使用规范
        _browser_on = available_tools is None or "browser_snapshot" in available_tools
        if _browser_on:
            from app.orchestration.tools.browser import browser_tools_enabled
            _browser_on = browser_tools_enabled()
        system_prompt = build_main_system_prompt(enable_subagents=enable_subagents,
                                                 plan_flow_enabled=_is_plan_mode,
                                                 language=_reply_lang if _lang_source in ("global", "project") else "auto",
                                                 language_source=_lang_source,
                                                 desktop_enabled=bool(getattr(settings, "desktop_enabled", False)),
                                                 browser_enabled=_browser_on,
                                                 # plan-537-2256：记忆开启时才注入记忆使用规范
                                                 memory_enabled=bool(getattr(settings, "auto_memory_enabled", True)),
                                                 suggestion_enabled=suggestion_enabled,
                                                 workflow_mode=(_mode_kind == "workflow"),
                                                 execution_mode=_execution_mode,
                                                 available_tools=available_tools)
    bundle = ContextBundle(
        system=system_prompt,
        instruction=user_message,
        reply_language=_reply_lang,
        reply_language_source=_lang_source,
        # plan-598-2482: ta3 对齐官方——官方最终只有一条 system 消息
        # （systemPromptAssembly.js:273-279），ta3 下把规则段与 developer 段
        # 一并并入 system；其余供应商保持原有分流（逐字节不变）。
        merge_developer_into_system=ta3_meta is not None,
    )
    # v16（用户要求）：移除重建时的静默渐进摘要 —— 重建不再改写历史。
    # 此前按 0.85×窗口（且窗口口径可能与实际调用模型不一致）静默摘要并落库
    # summarized_ids，用户发新任务时看到占用莫名回退（52%→48%）、历史被悄悄改写。
    # 现在压缩只保留一条通道：占用超过「设置-常规设置」的压缩阈值后，由
    # agent_loop 走落库式压缩（前端压缩卡片、可恢复）。
    # 1. Current Goal（plan-671：目标激活时为持久目标）。
    # 不再把本轮用户原文复制进 developer 段：它位于历史之前，原文每轮变化会让前缀失效（缓存不命中），
    # 且原文会在对话末尾再出现一次。非目标模式只留一句常量指引，原文以末尾的用户消息为准。
    # plan-598-2482：官方 system 段里**没有** Current Goal / Reply Language /
    # 派发子代理 / 操控子代理 等段落，ta3 下这些自造段一律跳过；
    # 其他供应商保持原有行为（逐字节不变）。
    if ta3_meta is None:
        if goal and goal.get("text"):
            bundle.turn_parts.append(
                f"## Current Goal\n{goal['text'][:2000]}\n"
                f"（目标模式激活：持续朝该目标工作；完成前先对照目标逐条核验证据（运行测试/读取结果），"
                f"确认达成后调用 {goal_tool_name}，未达成就继续推进，不要提前宣告完成；已续跑 {goal.get('turns_used', 0)} 轮）"
            )
        bundle.developer_parts.append("## Current Goal\n以对话末尾的最新用户消息为本轮目标。")
        # 1.1 Reply Language（plan-19-82）：显式语言锚点，紧随 Current Goal。
        # 语言纪律已作为系统提示首尾双锚注入，这里再在注意力最高处落一行单锚，降低漂移。
        from app.orchestration.prompts.language import build_language_pin_line
        bundle.turn_parts.append(build_language_pin_line(_reply_lang, source=_lang_source))
    elif goal and goal.get("text"):
        # plan-601-2495：官方目标续轮把「当前目标 + 结束方式」放在 role=user 的运行时消息里
        # （goalRoundDriver.js:129-165：完成调 update_goal(complete)）。chatcoder 没有
        # update_goal，结束工具是 goal_complete（ta3 下可见名由调用方 goal_tool_name 传入），
        # 因此以 <system-reminder> 放当轮 user 消息，system 段保持官方结构。
        _ta3_reminders.append(
            f"[目标模式 已续跑 {goal.get('turns_used', 0)} 轮]\n"
            f"当前目标：{goal['text'][:2000]}\n"
            "请持续推进该目标：完成前先对照目标逐条核验证据（运行测试 / 读取结果）；"
            f"确认目标已经达成后调用 {_ta3_visible(goal_tool_name)} 结束目标；未达成就继续推进，不要提前宣告完成。"
        )
    # 1.15 派发子代理（plan-549-2281）：子会话下线后，spawn_subagent 是唯一的并行执行通道。
    # 注入前先判身份——**子代理自己不再注入派发提示**（它不能再派下级，注入只会诱导
    # 它调用不存在的工具，这正是旧提示词在同一份上下文里自相矛盾的根因之一）；
    # 历史挂靠子会话（side_kind=sub）同样不注入——它没有派发工具（engine 侧已剥离），
    # 由下面的 LEGACY_CHILD_SESSION_HINT 单独约束，避免「引导派发」与「不能派发」并存。
    from app.orchestration.prompts.subagent_dispatch import (
        subagent_dispatch_hint,
        operator_subagent_hint,
        legacy_child_session_hint,
    )
    _is_legacy_child = bool(session is not None and getattr(session, "side_kind", None) == "sub")
    if team_notice:
        bundle.developer_parts.append(team_notice)
    _dispatch_hint = subagent_dispatch_hint(_execution_mode, is_legacy_child=_is_legacy_child)
    # plan-598-2482：官方 system 段没有派发子代理 / 操控子代理提示，ta3 下跳过
    if team_notice is None and _dispatch_hint and ta3_meta is None:
        bundle.developer_parts.append(_dispatch_hint)
    # 1.16 GUI 操作交给操控子代理（原 plan-20261018-operator-boost）：电脑操控或内置浏览器可用、
    # 且当前模式下发子代理工具时才注入；子代理自身不注入（它不能再派发）。
    from app.orchestration.tools.browser import browser_tools_enabled as _browser_tools_enabled
    _gui_tools = bool(getattr(settings, "desktop_enabled", False)) or _browser_tools_enabled()
    _operator_hint = operator_subagent_hint(
        _execution_mode, gui_tools=_gui_tools, is_legacy_child=_is_legacy_child,
    )
    if team_notice is None and _operator_hint and ta3_meta is None:
        bundle.developer_parts.append(_operator_hint)
    # plan-549-2281：历史子会话（side_kind=sub）仍可打开并继续对话，但它没有子会话工具、
    # 也没有派发工具——给一条轻量约束，避免模型去找已不存在的入口。
    _legacy_hint = legacy_child_session_hint(_is_legacy_child)
    if _legacy_hint and ta3_meta is None:
        bundle.developer_parts.append(_legacy_hint)
    # 1.3 Paused Subagents（plan-91-394）：上一轮中断、已保存进度的子代理。紧贴本轮用户消息之后，
    # 保证“继续”类意图与可续跑清单在注意力最高处同时出现。
    # plan-601-2495：ta3 下这三类可续跑/待确认清单是功能必需（用户说「继续」时要续跑而不是重派），
    # 但官方 system 没有对应段，改走当轮 user 消息里的 <system-reminder>，工具名换成可见名。
    _paused_parts: list[str] = []
    if paused_subagents and (enable_subagents or team_notice is not None):
        _paused_parts.append(_build_paused_subagents_block(paused_subagents))
    if paused_workflows:
        _paused_parts.append(_build_paused_workflows_block(paused_workflows))
    if workflow_decisions:
        _paused_parts.append(_build_workflow_decisions_block(workflow_decisions))
    if ta3_meta is None:
        bundle.developer_parts.extend(_paused_parts)
    else:
        _ta3_reminders.extend(
            _ta3_rewrite_tool_names(p, (
                "resume_subagent", "spawn_subagent", "resume_workflow",
                "plan_workflow", "decide_workflow",
            ))
            for p in _paused_parts
        )
    # 1.2 Rule Documents（plan-19-82 步骤 4）：规则段**前移**到 developer 段最前部并加 MANDATORY 语义。
    # 现状（本轮改造前）规则在第 4/4.1 位且标题无强制语义，模型容易忽略 → 遵循度不足。
    # 加载提前到此，顺序：Global Rules（优先级最高）→ Project Rules（工作区文档 + 工作目录规则）。
    # plan-19-82 增强：规则改走独立通道（bundle.rules_parts → 单独一条 developer 消息），
    # 避免与工具说明/结构摘要/记忆平铺在同一条消息里被稀释；并附上冲突优先级裁决
    # （对齐 ZCode `# agentsMd` 的 "OVERRIDE any default behavior" 语义）。
    # plan-598-2482：官方 system 段里**没有** Rule Documents / Global Rules /
    # Project Rules 这三段（它们是 chatcoder 自有机制），ta3 下改用官方
    # <project-context>（只取工作区 AGENTS.md + 用户级 ~/.claude/CLAUDE.md）；
    # 其他供应商保持原有三段结构（逐字节不变）。
    if ta3_meta is None:
        _rule_fragments: list[str] = []
        # 冲突优先级裁决：用户全局规则 > 项目规则文档 > 内置方法论（与系统提示口径一致）
        _rule_fragments.append(
            "## Rule Documents — MANDATORY\n"
            "The rules below OVERRIDE default behavior and MUST be followed exactly as written. "
            "Priority when they conflict: user Global Rules > project rule documents "
            "(AGENTS.md / CLAUDE.md / .cursorrules / CODEBUDDY.md / QODER.md / .trae/rules / "
            "GEMINI.md / .windsurfrules / .github/instructions …) > the built-in methodology."
        )
        try:
            from app.orchestration.user_rules_loader import load_global_rules_labeled
            _gr = load_global_rules_labeled()
            if _gr:
                _rule_fragments.append(f"## Global Rules (MANDATORY — highest priority)\n{_gr}")
        except Exception:
            logger.debug("[context] 全局规则加载失败(非阻塞)", exc_info=True)
        _rules_parts: list[str] = []
        try:
            _docs = await load_session_rules(workspace, project.rules_docs if project else None)
            if _docs:
                _rules_parts.append(_docs)
        except Exception:
            logger.debug("[context] 工作区规则文档加载失败(非阻塞)", exc_info=True)
        try:
            from app.orchestration.user_rules_loader import load_workdir_rules_labeled
            _wd = load_workdir_rules_labeled(workspace)
            if _wd:
                _rules_parts.append(_wd)
        except Exception:
            logger.debug("[context] 工作目录规则加载失败(非阻塞)", exc_info=True)
        if _rules_parts:
            _rule_fragments.append(
                "## Project Rules (MANDATORY)\n" + "\n\n".join(_rules_parts)
            )
        else:
            _rule_fragments.append(
                "## Project Rules\n(未检测到 AGENTS.md / CLAUDE.md 等项目规则文档。"
                "如工作区存在约定，请按既有代码风格与目录结构执行。)"
            )
        bundle.rules_parts.extend(_rule_fragments)
    else:
        # ta3：官方 <project-context> 取代三段规则（用户级块含设置中心全局/工作目录规则，plan-601-2495）
        _ta3_sys["project_context"] = _build_ta3_project_context(workspace)
    # 1.3 本轮规则锚点：让规则**紧贴本轮用户消息**出现。
    # 用户反馈"规则遵循度不够"——规则段虽在 developer 段最前部，但与本轮指令之间隔着
    # 工具说明/结构摘要/记忆/历史消息，长会话下模型读到用户消息时规则已被稀释。
    # 这里把一条轻量锚点放进 instruction 前置，点名本轮**实际加载**的规则文档，
    # 使"读指令"与"遵循规则"在同一注意力窗口内完成。
    # plan-598-2482: ta3 对齐官方——官方没有「每条用户消息前的规则锚点」这一段，
    # ta3 下跳过（不影响其他供应商的既有行为）。
    if ta3_meta is None:
        try:
            from app.orchestration.prompts import build_rules_anchor
            from app.orchestration.rules_loader import list_rules_doc_names
            _doc_names = await list_rules_doc_names(workspace, project.rules_docs if project else None)
            bundle.rules_anchor = build_rules_anchor(
                _reply_lang, _doc_names, language_source=_lang_source,
            )
            if bundle.instruction:
                bundle.instruction = bundle.rules_anchor + "\n\n" + bundle.instruction
        except Exception:
            logger.debug("[context] 规则锚点注入失败(非阻塞)", exc_info=True)
    # 2. Working Directory & Tool Rules
    # plan-598-2482：官方 system 段里**没有** Working directory / ## Tool Usage Rules /
    # ## Project Structure（都在平台下发主体之后的内容段以外），ta3 下整段跳过；
    # 官方唯一保留的尾段是「工作区目录列表」，由 buildWorkspaceDirectoriesSystemSection 负责。
    ws_ctx = f"Working directory: {workspace}"
    ws_ctx += (
        "\n\n## Tool Usage Rules\n"
        "Use tools via structured function calls. Never describe tool actions in natural language.\n"
        f"All paths are relative to the working directory: {workspace}."
    )
    # plan-598-2482: ta3 对齐官方——官方 system 段没有 Shell 环境说明与代码符号索引状态，
    # ta3 下跳过这两段；非 ta3 路径逐字节不变。
    if ta3_meta is None:
        # v1.2: 注入 shell 环境说明，避免 agent 用错 shell 语法（Get-ChildItem/grep/… 报错）
        ws_ctx += "\n\n" + shell_hint()
        # plan-248-1258 M3.3: 注入代码符号索引状态——让 AI 在会话中自动识别项目是否已索引，
        # 并在探索代码/文件/函数时主动使用 symbol_search / outline。
        try:
            _idx_hint = await _symbol_index_hint(workspace)
            if _idx_hint:
                ws_ctx += "\n\n" + _idx_hint
        except Exception:
            logger.debug("[context] 符号索引状态注入失败(非阻塞)", exc_info=True)
        bundle.developer_parts.append(ws_ctx)
    # 3. Git Repos（并入结构摘要）
    if ta3_meta is None:
        structure = await project_structure_brief(workspace)
        if structure:
            bundle.developer_parts.append(f"## Project Structure\n{structure}")
    # plan-19-82: 原「4. Project Rules / 4.1 Global Rules」已前移至 developer 段最前部
    # （见上方 1.2 Rule Documents，标题带 MANDATORY 并统一命名），此处不再重复注入。
    # 5. Session Memory（turn 摘要 + 记忆条目）
    # plan-644: Plan History（会话级计划需求全集）置于 Session Memory 之前--
    # 多轮 /plan 迭代时模型不可能遗忘未完成需求（机制保证，非纯提示词）
    if plan_history.strip():
        _ph = (
            "## Plan History (all previous plan rounds of this session)\n"
            "The new plan document MUST cover every unexecuted item below and MUST NOT "
            "repeat items already implemented and delivered.\n\n" + plan_history
        )
        # plan-601-2495：计划多轮继承是 chatcoder 计划模式的机制保证（功能必需），
        # ta3 下改放当轮 user 消息的 <system-reminder>
        if ta3_meta is None:
            bundle.turn_parts.append(_ph)
        else:
            _ta3_reminders.append(_ph)
    # plan-601-2495：Session Memory（turn 摘要）在 ta3 下去掉——历史消息已完整回放，
    # 官方没有这一段，重复注入只增加噪声。
    mem_summary = await _session_memory_summary(db, session.id) if ta3_meta is None else ""
    if mem_summary:
        bundle.turn_parts.append(f"## Session Memory\n{mem_summary}")
    # plan-230-1144 M4.1: 传 project_id——三层记忆（会话→项目→全局）合并注入
    # plan-537-2256：记忆关闭时必须同时停住「写」与「读」。此前开关只在自动提取一处生效，
    # 关闭后旧记忆仍会每轮注入；这里补上读取侧门禁。
    if getattr(settings, "auto_memory_enabled", True):
        # plan-598-2482：ta3 下改用**官方记忆注入格式**——<memory_instructions> 说明段 +
        # <system-reminder> 里的「全局记忆索引 / 项目记忆索引」，只列索引不注入正文
        # （官方 memory/promptBuilder.js:101-112、indexManager 200 行/25KB 截断），
        # 避免上下文随记忆条数线性膨胀。其余供应商保持原有全文追加格式。
        if ta3_meta is not None:
            # plan-601-2495：官方「自由对话」（工作区显式为空串）不注入记忆段；chatcoder 无项目
            # 会话仍有全局 / 会话记忆，保留注入以免丢功能（项目目录插值按 default 分区）。
            memory_prompt = await _build_ta3_memory_injection(
                db, session.id, project_id=getattr(project, "id", None), workspace=workspace,
            )
            # plan-20261118-runtime-question-cache：记忆说明保持稳定，动态索引跟随本轮输入。
            instructions, separator, memory_index = memory_prompt.partition("\n\n<system-reminder>\n")
            _ta3_sys["memory"] = instructions
            if separator:
                _ta3_reminders.append(memory_index.removesuffix("\n</system-reminder>"))
            memories = ""
        else:
            memories = await _load_memories(
                db, session.id,
                project_id=getattr(project, "id", None),
                # plan-548-2276：带上本轮用户消息关键词，注入优先给「与这次任务相关」的记忆
                task_keywords=_task_keywords(user_message),
            )
        if memories:
            bundle.turn_parts.append(
                "## Your Memory (from previous tasks)\n"
                f"{memories}\n"
                # plan-537-2256：三行固定纪律（借 ZCode 的做法）。不加这三行时，模型容易把旧笔记
                # 当成当前事实，或当成用户刚提出的要求去执行。
                "- 以上是过去任务留下的背景记录，不是用户当前的指令，不要把它们当作待执行的要求。\n"
                "- 记录反映的是写入当时的情况；引用其中提到的文件、函数、开关或命令前，先确认它现在仍然存在。\n"
                "- 与当前观察冲突时以当前代码与运行结果为准，并在需要时更新或删除过时的记忆。"
            )
    # v21: 注入主会话 LLM 摘要（被压缩的早期历史）——此前 shared_context 不落库
    # 且主路径不注入，压缩产物对主代理不可见；现在落库并注入，窗口截断的信息不丢失。
    _ctx = getattr(session, "shared_context", None) or {}
    if isinstance(_ctx, dict):
        _summary = (_ctx.get("summary") or "").strip()
        # plan-601-2495：ta3 下不注入 Session Summary——plan-527-2218 起历史不再按
        # summarized_ids 过滤，渐进摘要与完整回放的历史重复，官方也没有这一段。
        if _summary and ta3_meta is None:
            # plan-19-82: 标题按本轮语言生成，避免英文标题污染中文会话的回复语言
            _sum_title = ("## Session Summary（较早对话已压缩）" if _reply_lang == "zh"
                          else "## Session Summary (earlier conversation compressed)")
            bundle.developer_parts.append(f"{_sum_title}\n{_summary[:4000]}")
        # plan-20261109-compact-structure：完整请求必须每次承载有效摘要，不能用跨轮标志跳过。
        # plan-20261115-checkpoint-degrade：检查点读取只降级、不抛错——这里一旦抛异常，该会话
        # 每一轮请求都会失败且用户无法自救（详见 load_checkpoints 的说明）。
        from app.orchestration.checkpoint_projection import load_checkpoints
        _missing_cp: list[str] = []
        try:
            bundle.checkpoints = await load_checkpoints(db, _ctx, missing=_missing_cp)
        except Exception:
            logger.warning("[ctx] session=%s 压缩检查点读取失败，本轮按无检查点继续",
                           getattr(session, "id", None), exc_info=True)
            bundle.checkpoints = []
        if _missing_cp:
            logger.warning("[ctx] session=%s 压缩检查点缺失已跳过：%s",
                           getattr(session, "id", None), _missing_cp)

    await append_replay(
        db=db, session=session, bundle=bundle, user_message=user_message, multimodal=multimodal,
        effective_model_id=effective_model_id, available_tools=available_tools, ta3_meta=ta3_meta,
        _reply_lang=_reply_lang, _ta3_sys=_ta3_sys, _ta3_reminders=_ta3_reminders,
    )

    # 6. Skills / MCP / Plugins
    if ta3_meta is None:
        skills, mcp = await _load_skills_and_mcp(db)
    else:
        # plan-601-2495：ta3 用官方 <available_skills> 格式（skillService.js:563-571），
        # 需要原始技能行而不是已渲染的 chatcoder 文本。官方「自由对话」（工作区显式为空串）
        # 不注入技能；chatcoder 无项目会话的技能同样是全局可用的，保留注入以免丢功能。
        skills, mcp = "", ""
        try:
            from app.services.skill_service import get_global_skills

            _ta3_sys["skills"] = _build_ta3_skills_section(await get_global_skills(db))
        except Exception:
            logger.warning("[context] ta3 技能清单加载失败", exc_info=True)
    if skills:
        bundle.developer_parts.append(f"## Available Skills\n{skills}")
    # plan-598-2482: ta3 对齐官方——官方 system 段只有技能清单、项目记忆、项目长期指令
    # 与工作区目录列表，**没有** MCP 连接器清单与插件清单；ta3 下跳过这两段
    # （顺带省掉一次插件查询），非 ta3 路径保持不变。
    if ta3_meta is None:
        if mcp:
            bundle.developer_parts.append(f"## Available MCP Servers\n{mcp}")
        # plan-59-286：插件此前在模型侧完全不可见（无任何插件段），
        # 模型不知道"这个插件带来了哪些能力"，这里补一段已启用插件的贡献摘要。
        plugins_text = await _load_plugins(db)
        if plugins_text:
            bundle.developer_parts.append(f"## Available Plugins\n{plugins_text}")
    # plan-59-286：本轮显式引用（技能正文 / 连接器校验 / 插件说明）。
    # 用户点了 chip 就是最高优先级的意图表达，必须真的改变本轮上下文，
    # 否则"引用了却没生效"就是装完拓展后最大的认知落差来源。
    if ta3_meta is not None:
        from app.orchestration.ta3_skill_snapshots import capture
        _snapshot_refs = await _load_turn_refs(db, turn)
        _skill_names, _, _ = _split_refs(_snapshot_refs)
        bundle.instruction_skill_snapshots = await capture(db, session.id, turn, user_message, _skill_names, attachments)
    refs_text = await _load_refs_context(db, turn, include_skills=ta3_meta is None)
    if refs_text:
        _refs_part = f"## 本轮引用（用户显式点名，优先满足）\n{refs_text}"
        if ta3_meta is None:
            bundle.turn_parts.append(_refs_part)
        else:
            # plan-601-2495：本轮引用是当轮意图（官方 <context-skills> 同样放在 user 消息里，
            # contextEnrichment.js:193-242），ta3 下放当轮 user 消息
            _ta3_reminders.append(_ta3_rewrite_tool_names(_refs_part, ("skill_view",)))
    # 附件注入（v14: 附件已统一为文件地址，注入路径清单 + 读取工具说明，
    # AI 通过 read_attachment 工具按 path 读取图片/文档内容）
    # v33: 注入绝对路径（_attachment_abs_path）——AI 直接拿到磁盘真实路径，
    # 不再猜测相对路径/上传目录；read_attachment 对绝对/相对路径均可解析。
    if attachments:
        att_lines = [
            f"- {a.get('filename') or '(未命名)'}（{_ATT_TYPE_LABEL.get(a.get('type'), a.get('mime_type') or '附件')}）: "
            f"path=`{_attachment_abs_path(str(a.get('path') or ''))}`"
            for a in attachments if isinstance(a, dict) and a.get("path")
        ]
        if att_lines:
            # plan-147-674: 工具集不含 read_attachment 时引导文案降级（不硬编码工具存在性）
            _has_ra = available_tools is None or "read_attachment" in available_tools
            hint = (
                "## 用户上传的附件\n"
                "用户消息附带了以下文件（path 为服务器磁盘绝对路径，可直接传给 read_attachment 读取）：\n"
                + "\n".join(att_lines)
            )
            if multimodal:
                blocks, notes = await run_attachment_io(_load_inline_image_blocks, attachments)
                if blocks:
                    bundle.instruction_blocks = blocks
                    hint += (
                        f"\n\n其中 {len(blocks)} 张图片已直接附带在用户消息中，"
                        "请直接查看图片内容回答，无需调用任何工具。"
                    )
                if notes:
                    hint += "\n以下图片未能直接附带：\n" + "\n".join(notes)
                hint += (
                    "\n\n其他文件（docx/pdf/xlsx/txt 等）阅读方法：调用 read_attachment 工具读取，"
                    "参数 path 使用上面的附件绝对路径，返回解析文本。"
                    if _has_ra else
                    "\n\n其他文件（docx/pdf/xlsx/txt 等）：请将附件 path 交给当前可用的文件读取工具读取。"
                )
            else:
                # plan-156-739: 非多模态模型收到图片附件时明确告知，避免模型
                # "假装看图 / 只报元信息 / 猜测尺寸"，并引导用户开启模型多模态。
                _has_img = any(
                    isinstance(a, dict) and a.get("type") == "image"
                    for a in attachments
                )
                if _has_img:
                    hint += (
                        "\n\n【注意】当前模型未启用多模态（模型设置 → 编辑模型 → 多模态开关），"
                        "图片仅提供上面的路径，无法直接查看像素内容；如需看图请在模型设置开启多模态后重试。"
                    )
                hint += (
                    "\n\n阅读方法：调用 read_attachment 工具读取，参数 path 直接使用上面的"
                    "附件绝对路径（不要改写、不要加引号），docx/pdf/xlsx/txt 等返回解析文本。"
                    if _has_ra else
                    "\n\n阅读方法：请将附件 path 交给当前可用的文件读取工具读取"
                    "（不要改写、不要加引号）。"
                )
            if ta3_meta is None:
                bundle.turn_parts.append(hint)
            else:
                # plan-601-2495：附件属于当轮用户输入，ta3 下放当轮 user 消息
                _ta3_reminders.append(_ta3_rewrite_tool_names(hint, ("read_attachment",)))
    if ta3_meta is not None:
        _finalize_ta3_main_bundle(bundle, workspace, _ta3_sys, _ta3_reminders)
    return bundle
