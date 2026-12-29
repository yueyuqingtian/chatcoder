"""子代理上下文及角色预览。"""
import logging
from sqlalchemy.ext.asyncio import AsyncSession
from app.models.schemas import ChatMessage
from app.orchestration.prompts import build_subagent_system_prompt
from app.orchestration.rules_loader import load_session_rules, project_structure_brief
from app.orchestration.tools.shell_env import shell_hint

from .context_bundle import (
    ContextBundle,
    _ta3_system_reminder,
)
from .context_memory_view import (
    _load_completed_turns_rows,
    _load_completed_turns_snapshot,
    _resolve_rule_language,
    _resolve_session_language,
    _symbol_index_hint,
)

logger = logging.getLogger("app.orchestration.context_manager")


# 官方子代理 system 构造（subagent/child-agent.js:18-27,83-103）——plan-601-2495 逐字移植
_TA3_SUBAGENT_ROLE_PROMPTS = {
    "Explore": "你是 Explore 子代理。只做只读研究：理解代码结构、定位文件、总结发现。不要建议直接修改，除非用户明确要求方案。",
    "GeneralPurpose": "你是 GeneralPurpose 子代理。独立分析任务并给出可执行结果，只能使用运行时明确提供的能力。",
}
_TA3_SUBAGENT_DEFAULT_ROLE = "你是主会话派生出的独立子代理。你的输出不会直接展示给用户，主代理会读取你的结果后继续工作。"
# 官方默认工具面说明是「只使用已授权的只读工具」；chatcoder 子代理可以是可写的（agent 模式），
# 照搬会让可写子代理误以为不能改文件，因此改为不区分读写的同义表述。
_TA3_SUBAGENT_TOOL_SCOPE = (
    "当前子代理只使用本次请求中已授权的工具。"
    # plan-20261105-subagent-tools：拓展能力须在 Ta3 独立子代理提示词中可发现。
    "已提供的内置浏览器、电脑操控及 MCP 拓展工具均可用于当前子任务；只读模式仅查看，不点击或输入。"
    "浏览器和桌面可能由其他代理共用，操作前确认目标，不关闭无关标签或窗口，冲突时向主代理协调。"
)
_TA3_SUBAGENT_TAIL = (
    "不要臆测文件内容；需要分析代码时，先列目录、搜索或读取文件。",
    "最终回复必须是可供主代理使用的中文结论，包含关键文件、发现、证据和下一步建议；不要只回复 completed、done、success 这类状态词。",
    "请保持结果紧凑、可操作；如果信息不足，明确说明缺口。",
)
# chatcoder 主代理解析子代理汇报依赖固定小节（subagent._parse_structured_report），功能必需；
# 放在官方 `交接要求：` 槽位（child-agent.js:95）。
_TA3_SUBAGENT_HANDOFF = (
    "交接要求：最终回复保持精炼可读，按以下小节组织（只保留本任务有实际内容的小节，无内容则直接省略，无需凑齐 'None'；小节标题保持原样）："
    "### Result（1–2 句直给结论）、"
    "### Key Findings（主代理必须知道的事实与 file:line 证据，每条 1–2 句，禁止分号串成长段文字墙）、"
    "### Files Touched（仅当新建或修改了文件时列出相对路径清单）、"
    "### Verification（实际运行的检查与结果）、"
    "### Acceptance（有验收标准时逐条标明 met / not met 及证据）、"
    "### Risks / Open Questions（有真实阻塞或待决项时列出）。不要编造未验证的结果。"
)


def _ta3_member_system(member=None) -> str:
    from app.orchestration.prompts.subagent import default_member_prompt, member_runtime_rules

    parts = [_TA3_SUBAGENT_ROLE_PROMPTS["GeneralPurpose"], _TA3_SUBAGENT_DEFAULT_ROLE,
             _TA3_SUBAGENT_TOOL_SCOPE, _TA3_SUBAGENT_HANDOFF, *_TA3_SUBAGENT_TAIL]
    if member is not None:
        parts[0] = member.prompt if member.prompt is not None else default_member_prompt(member.mode)
        parts.append(member_runtime_rules(member.mode))
    return "\n\n".join(parts)


def subagent_prompt_preview(member) -> dict:
    from app.orchestration.prompts.subagent import default_member_prompt, member_runtime_rules

    return {
        "system_prompt": member.prompt,
        "default_prompt": default_member_prompt(member.mode),
        "runtime_rules": member_runtime_rules(member.mode),
        "preview": {
            "standard": build_subagent_system_prompt("【子任务标题】", "【验收标准】",
                                                     language="zh", member=member)
                        + "\n\n【原始请求】【项目规则】【任务交接】",
            "ta3": _ta3_member_system(member) + "\n\n【工作区】【子任务标题】【验收标准】【任务交接】",
        },
    }


async def _build_ta3_subagent_context(
    db: AsyncSession, *, agent, session, project, task, workspace: str,
    handoff_summary: str, original_request: str, inherit_context: bool, member=None,
) -> ContextBundle:
    """ta3 子代理上下文（plan-601-2495，对齐官方 child-agent.buildMessages）。

    官方结构 = 一条 system（角色段 + 默认角色 + 工具面 + 交接要求 + 固定尾句）
             + 继承历史（inherit_context=true 时的 fork 种子，providers/fork.js）
             + 一条 user（task.prompt，即委派时写的任务说明）。
    官方子代理 system 不含项目规则、记忆、技能清单（普通 SubAgent 无 skillContexts、
    includeProjectMemory 默认 false），这里同样不注入。chatcoder 功能必需的补充
    （工作目录、原始请求、任务标题、验收标准）以 <system-reminder> 放在 user 消息正文之前。
    """
    from app.orchestration.prompts.language import LANG_ZH

    _lang_text = original_request or f"{task.title or ''}\n{task.description or ''}"
    _user_lang = await _resolve_session_language(db, getattr(session, "id", None), _lang_text)
    _reply_lang, _lang_source = await _resolve_rule_language(workspace, project, _user_lang)

    system = _ta3_member_system(member)

    reminder_lines: list[str] = []
    if workspace:
        reminder_lines.append(f"工作目录：{workspace}（文件工具的相对路径以它为根）")
    if task.title:
        reminder_lines.append(f"子任务标题：{task.title}")
    _ac = str(getattr(task, "acceptance_criteria", "") or "").strip()
    if _ac:
        reminder_lines.append(f"验收标准：\n{_ac}")
    if original_request and not inherit_context:
        # 继承上下文时原始请求已在历史里，不再重复
        reminder_lines.append(f"用户原始请求：\n{original_request[:2000]}")
    prompt = (handoff_summary or task.description or task.title or "").strip()
    if not prompt:
        prompt = (f"开始执行分配给你的子任务：{task.title}" if _reply_lang == LANG_ZH
                  else f"Start working on the assigned task: {task.title}")
    reminder = _ta3_system_reminder("\n\n".join(reminder_lines))
    instruction = f"{reminder}\n\n{prompt}" if reminder else prompt

    bundle = ContextBundle(
        system=system,
        instruction=instruction,
        reply_language=_reply_lang,
        reply_language_source=_lang_source,
        rules_anchor=reminder,
        merge_developer_into_system=True,
    )
    if inherit_context:
        # 官方 fork：创建时一次性截取已完成轮次前缀作为种子历史（快照，不随主对话更新）
        try:
            rows = await _load_completed_turns_rows(db, getattr(session, "id", None))
            for _tid, role, text in rows:
                bundle.history.append(ChatMessage(
                    role="user" if role == "User" else "assistant", content=text,
                ))
        except Exception:
            logger.debug("[context] ta3 子代理继承上下文加载失败(非阻塞)", exc_info=True)
    return bundle


async def build_subagent_context(
    db: AsyncSession, *, agent, session, project, task,
    handoff_summary: str,
    original_request: str = "",
    inherit_context: bool = False,
    member=None,
) -> ContextBundle:
    """构建子代理上下文（plan-330-1648 M3：子代理 = 受限的新会话）。

    与主会话上下文（build_main_context）**逐项对齐**：同一规则通道（Global / Project
    MANDATORY）、同一语言锚点与语言纪律、同一工作目录/工具规则/shell 提示/符号索引提示、
    同一项目结构摘要。隔离边界仅体现在替代项：
      - 「原始用户请求」替代主代理的 Current Goal；
      - 「交接摘要」说明子任务来源与范围；
      - 「主会话摘要」替代历史消息窗口（子代理默认不加载完整对话历史）。

    plan-598-2482：新增 `inherit_context`（对齐官方 SubAgent 的同名参数语义）——
    默认 False 时只看 handoff 与主会话摘要；True 时额外加载本对话**已完成的轮次**
    （截至最近一次完整回复，不含正在进行的这一轮），用于「接着这个结论继续分析」
    这类离不开上下文的委派。继承的是创建时的快照，之后主对话再推进它也看不到。

    v19: 修复上下文继承断裂——子代理此前仅能看到 handoff 摘要，不知道用户
    原始诉求与主会话进展；现注入 original_request 与主会话 shared_context 摘要。
    plan-19-82: ①语言跟随用户消息（子代理汇报不得被英文任务描述带偏）；
                ②规则段前移并与主代理统一为 MANDATORY 命名。
    """
    workspace = session.worktree_path or (project.path if project else "")
    # plan-601-2495：三处调用方（子代理派发 / 工作流节点 / 计划步骤重试）都不传 ta3 信息，
    # 这里按与主会话相同的方式（子代理 agent 绑定模型 → 会话模型）在函数内部解析。
    # 子代理 agent 的 model_id 是派发时解析出的真实模型（可能来自设置中心子代理模型），
    # 因此优先看 agent，再看会话。
    # 主、子代理共享同一模型解析入口，且避免模块初始化阶段循环导入。
    from . import context_manager

    if getattr(agent, "model_id", None):
        # _resolve_ta3_model_meta 优先取第三参（session 位）的 model_id，这里传 agent 使其只看子代理模型
        _sub_ta3_meta = await context_manager._resolve_ta3_model_meta(db, None, agent)
    else:
        _sub_ta3_meta = await context_manager._resolve_ta3_model_meta(db, agent, session)
    if _sub_ta3_meta is not None:
        return await _build_ta3_subagent_context(
            db, agent=agent, session=session, project=project, task=task,
            workspace=workspace, handoff_summary=handoff_summary,
            original_request=original_request, inherit_context=inherit_context, member=member,
        )
    # plan-19-82: 语言以用户原始请求为准（缺则回退任务标题/描述）
    _lang_text = original_request or f"{task.title or ''}\n{task.description or ''}"
    _user_lang = await _resolve_session_language(db, getattr(session, "id", None), _lang_text)
    _reply_lang, _lang_source = await _resolve_rule_language(workspace, project, _user_lang)
    # plan-19-82 修复（子代理首句语言）：instruction 是子代理上下文里最后一条、最贴近输出点的
    # 指令，写死英文会让它成为英文语言示范——子代理首条输出（尤其工具调用前的说明文字）被
    # 带向英文，用户看到“第一句话不是我说的语言，后续才切回来”。这里按锚定语言生成指令句。
    from app.orchestration.prompts.language import LANG_ZH, build_language_pin_line
    _instruction = (
        f"开始执行分配给你的子任务：{task.title}"
        if _reply_lang == LANG_ZH else
        f"Start working on the assigned task: {task.title}"
    )
    bundle = ContextBundle(
        system=build_subagent_system_prompt(task.title or "", task.acceptance_criteria or "",
                                            language=_reply_lang, language_source=_lang_source, member=member),
        instruction=_instruction,
        reply_language=_reply_lang,
        reply_language_source=_lang_source,
    )
    # plan-330-1648 M3: 与主代理同口径——本轮规则锚点前置到 instruction，让“读指令”
    # 与“遵循规则”落在同一注意力窗口（锚点会点名本轮实际加载的规则文档）。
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
        logger.debug("[context] 子代理规则锚点注入失败(非阻塞)", exc_info=True)
    # plan-330-1648 M3: 语言锚点行（与主代理同一行文与位置语义——紧贴任务指令之前）
    bundle.developer_parts.append(build_language_pin_line(_reply_lang, source=_lang_source))
    if original_request:
        bundle.developer_parts.append(f"## Original User Request\n{original_request[:2000]}")
    bundle.developer_parts.append(f"## Current Task\nTitle: {task.title}")
    if task.description:
        bundle.developer_parts.append(f"Description: {task.description}")
    if handoff_summary:
        bundle.developer_parts.append(f"## Handoff Summary (from main agent)\n{handoff_summary}")
    # plan-19-82: 规则段前移并统一命名（与主代理同口径：Global → Project）
    # plan-19-82 增强：改走独立规则通道（与主代理一致），避免与工具说明平铺稀释。
    _rule_fragments: list[str] = [
        "## Rule Documents — MANDATORY\n"
        "The rules below OVERRIDE default behavior and MUST be followed exactly as written. "
        "Priority when they conflict: user Global Rules > project rule documents "
        "(AGENTS.md / CLAUDE.md / .cursorrules / CODEBUDDY.md / QODER.md / .trae/rules / "
        "GEMINI.md / .windsurfrules / .github/instructions …) > the built-in methodology."
    ]
    try:
        from app.orchestration.user_rules_loader import load_global_rules_labeled, load_workdir_rules_labeled
        _gr = load_global_rules_labeled()
        if _gr:
            _rule_fragments.append(f"## Global Rules (MANDATORY — highest priority)\n{_gr}")
        _rules_parts: list[str] = []
        _docs = await load_session_rules(workspace, project.rules_docs if project else None)
        if _docs:
            _rules_parts.append(_docs)
        _wd = load_workdir_rules_labeled(workspace)
        if _wd:
            _rules_parts.append(_wd)
        if _rules_parts:
            _rule_fragments.append(
                "## Project Rules (MANDATORY)\n" + "\n\n".join(_rules_parts)
            )
        else:
            # plan-330-1648 M3: 与主代理同口径的兑底文案（无规则文档时明确告知）
            _rule_fragments.append(
                "## Project Rules\n(未检测到 AGENTS.md / CLAUDE.md 等项目规则文档。"
                "如工作区存在约定，请按既有代码风格与目录结构执行。)"
            )
    except Exception:
        logger.debug("[context] 子代理规则加载失败(非阻塞)", exc_info=True)
    bundle.rules_parts.extend(_rule_fragments)
    # v19: 主会话摘要（历史对话压缩产物），让子代理了解整体进展
    try:
        _ctx = getattr(session, "shared_context", None) or {}
        if isinstance(_ctx, dict):
            _summary = (_ctx.get("summary") or "").strip()
            if _summary:
                bundle.developer_parts.append(f"## Main Session Summary\n{_summary[:2000]}")
    except Exception:
        logger.debug("[context] 读取主会话摘要失败(非阻塞)", exc_info=True)
    # plan-598-2482：inherit_context=true 时加载本对话已完成的轮次。
    # 对齐官方 SubAgent 的同名语义：继承的是**创建时快照**，不含正在进行的这一轮，
    # 之后主对话再推进它也看不到（快照深拷贝进 bundle，不随主会话变化）。
    if inherit_context:
        try:
            _inherited = await _load_completed_turns_snapshot(db, getattr(session, "id", None))
            if _inherited:
                bundle.developer_parts.append(
                    "## Inherited Conversation (completed rounds before this dispatch)\n"
                    "以下内容是本对话在你被派发之前已完成的轮次快照，"
                    "用于承接既有结论；它不是新指令，不要重复执行其中已完成的工作。\n\n"
                    + _inherited
                )
        except Exception:
            logger.debug("[context] 子代理继承上下文加载失败(非阻塞)", exc_info=True)
    ws_ctx = f"Working directory: {workspace}"
    ws_ctx += (
        "\n\n## Tool Usage Rules\n"
        "Use tools via structured function calls. Never describe tool actions in natural language.\n"
        f"All paths are relative to the working directory: {workspace}."
    )
    # v1.2: 注入 shell 环境说明（与主代理一致，防止用错 shell 语法）
    ws_ctx += "\n\n" + shell_hint()
    # plan-330-1648 M3: 符号索引状态提示（与主代理一致，鼓励用 symbol_search / outline 探索）
    try:
        _idx_hint = await _symbol_index_hint(workspace)
        if _idx_hint:
            ws_ctx += "\n\n" + _idx_hint
    except Exception:
        logger.debug("[context] 子代理符号索引提示注入失败(非阻塞)", exc_info=True)
    bundle.developer_parts.append(ws_ctx)
    # plan-330-1648 M3: 项目结构摘要（与主代理一致，子代理不必自行摸索目录布局）
    try:
        structure = await project_structure_brief(workspace)
        if structure:
            bundle.developer_parts.append(f"## Project Structure\n{structure}")
    except Exception:
        logger.debug("[context] 子代理项目结构注入失败(非阻塞)", exc_info=True)
    # plan-19-82: 原「子代理规则块尾部重复注入（Project Rules (workdir) / Global Rules）」
    # 已统一到上方前移的 MANDATORY 规则段，此处不再重复注入。
    # plan-248-1258 M6: 结构化汇报要求——主代理据此精准整合（此前 free-form 汇报信息量不足）。
    # v36 (plan-321-1600 M1): 契约统一为六节——新增 Verification（验证动作与结果）与
    # Acceptance（逐条对照验收标准），补上此前“缺验收闭环/缺验证证据”的缺口；
    # 原文案不得再引用子代理工具集里不存在的工具（plan-562-2318 L7：这里原先点名的
    # `report_to_leader` 恰恰是**存在**的——见 subagent_tools.SUBAGENT_OWN_TOOLS，
    # 留着这条过期说明会让后来者误删真实工具；改为不点名的通用约束）。
    # plan-248-1258 M6: 结构化汇报要求——主代理据此精准整合（此前 free-form 汇报信息量不足）。
    bundle.developer_parts.append(
        "## Report Back (required)\n"
        "When you finish, reply with a clean, scannable report for the main agent. "
        "Use the section headings below in order, and **omit any optional section that has nothing to report** "
        "(do not pad empty sections with 'None'):\n"
        "### Result (required)\n1–2 crisp sentences stating the outcome directly.\n"
        "### Key Findings (required when facts/evidence matter)\nConcise bullets of concrete facts and "
        "`file:line` evidence (1–2 sentences per bullet; never chain 3+ points with semicolons).\n"
        "### Files Touched (include only if files were created or modified)\nBullet list of full relative paths.\n"
        "### Verification (include only if checks/tests were run)\nCommands/checks run and exact outcome.\n"
        "### Acceptance (include only if acceptance criteria were given)\nOne bullet per criterion: `met` / `not met` + evidence.\n"
        "### Risks / Open Questions (include only if blockers or open questions remain)\nConcise bullet list.\n"
        "Keep every bullet brief and factual — no filler, no walls of text, and never invent unverified results."
    )
    return bundle
