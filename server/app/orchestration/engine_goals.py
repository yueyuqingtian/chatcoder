"""模式选项、上下文工具与目标继续条件。"""
import asyncio
import logging
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.enums import MsgType, SenderType
from app.services import permission_profile_service as _pps_defaults

logger = logging.getLogger("app.orchestration.engine")


# 命令模式：只读审阅（/chat）工具白名单
# v7: 追加 ask_user_question/todo_write 为通用工具——四种模式（只读/计划/完全访问/计划执行）
# 全部可用：结构化提问（需求澄清）与执行清单是通用能力，不因模式受限。
# plan-230-1144 M1.2 起技能加载 / 压缩回看 / 符号检索等纯读能力四种模式全部可用。
# plan-20261016-ux（问题 7）：兜底白名单与 permission_profile_service 的默认集合同源，
# 不再各写一份（此前两边各自增删，兜底路径一走就「缺工具」）。
_READONLY_TOOLS = list(_pps_defaults.READONLY_TOOLS)
# 规划模式（/plan）：只读 + 允许写计划文档 + 命令行
# v3.0 (plan-88): 追加 terminal_exec——计划模式 AI 可执行命令（只读命令免审批，
# 其余走审批卡；cwd 是否可越出工作区由 plan_mode_allow_outside_access 开关控制）。
# todo_write/ask_user_question 已属通用工具（见 _READONLY_TOOLS），此处不再重复。
_PLAN_TOOLS = list(_pps_defaults.PLAN_TOOLS)

_MODE_HINTS = {
    # plan-workflow-collab：工作流模式——用户显式选择以工作流完成任务（多步协同、评估把关、确认后返工）
    "workflow": (
        "【工作流模式】用户选择了工作流模式：本轮的任务默认用工作流完成，而不是你自己直接改代码。\n"
        "1. 先做必要的只读探索，弄清涉及的模块、约束与验收方式（可以派只读探索子代理）。\n"
        "plan-560-2311 C2：本模式的子代理能力与智能体模式完全相同——需要并行实现时，"
        "也可以按「写入范围零交集」派 mode=\"agent\" 的可写子代理；工作流节点自身的写入仍受 write_scope 约束。\n"
        "2. 用 plan_workflow 规划：按“探索 → 实现 → 评估”组织步骤，评估步骤写清可核验的 acceptance 并 rework_to 对应的实现步骤；"
        "能并行的独立部分拆成多个子工作流（写入范围不重叠，否则用 depends_on 串行）；多个子工作流时用 after 做集成验收；"
        "能用命令验证的（测试、类型检查、构建）写进 commands。\n"
        "3. 在回复里用几句话说明拆分思路，等用户确认计划后再 start_workflow（设置为无需确认时会直接开始）。\n"
        "4. 运行中不要自己动手做工作流里的步骤；有步骤待确认时，按通知先核实、再向用户汇报并给出建议，"
        "用户决定后调用 decide_workflow。\n"
        "5. 完成后按过程报告详细汇报：产出、改动、验证、返工原因与整改情况、遗留问题。\n"
        "例外：纯问答、解释代码、查看状态、一两步就能完成的小改动，直接处理即可，并说明为什么没有用工作流。"
    ),
    "readonly": (
        "【审阅模式】当前处于只读审阅模式，你只能查看、检索、分析代码，"
        "严禁执行任何修改操作（禁止写入文件、运行命令、应用补丁）；"
        "可以用 git 工具查看提交历史与差异（log / blame / show / diff），可以打开与读取网页。"
        "请直接给出审阅意见、发现的问题与改进建议。"
    ),
    "plan": (
        "【规划模式】请先规划再执行：不要直接修改业务代码。"
        "执行流程：\n"
        "1. 先用 todo_write 建立调研清单（要改哪些文件、要先查清哪些事实），"
        "再按清单逐项探索；每完成一项立即标记为 completed。\n"
        "1b. 仅当本轮智能体分工允许派发只读成员时，才可为互相独立的代码调查"
        "并行调用 spawn_subagent（mode=readonly）。浏览器、桌面和拓展任务由有权限的主代理处理。\n"
        "1a. 若上下文提供「Plan History」（本会话此前各轮计划与状态），"
        "按 Collect → Merge → Replan 三步产出新方案：Collect——逐轮读取，"
        "找出所有未完结轮中尚未完成的需求（done/cancelled 轮的已完成内容"
        "不重复列入，cancelled 除非用户本轮重提）；Merge——把历史未完成项"
        "与本轮新增需求合并为统一需求全集，同一需求多轮出现时合并去重、"
        "以最新表述为准，仅用户明确移除的才剔除；Replan——以合并后的全集"
        "重新完整规划（目标、步骤、顺序、涉及文件、验收标准），生成全新"
        "文档，不在旧文档上打补丁、不只写新需求增量。计划文档形态多变，"
        "禁止文本匹配比对，按语义继承每个未完成项。\n"
        "2. 探索完成后，在项目根目录创建 ai/ 目录，用 fs_write 编写本计划文档 "
        "ai/chatcoder-plan-{session_id}-{turn_id}.md，"
        "必须严格使用这个文件名，不要自行改名或加序号/时间戳。"
        "文档包含目标、步骤拆解、涉及文件与验收标准。\n"
        "2a. 调整/修订方案时同样只写新文档：不要用编辑工具（editor_apply_diff / "
        "multi_file_edit 等）修改历史方案文档（计划模式下编辑类工具一律被拒绝）；"
        "请基于历史方案与用户最新意见，用 fs_write 重新写出完整的新方案文档，"
        "历史文档保持原样留档。\n"
        "3. 文档写出后本轮即结束，交付用户确认；此时不要执行方案中的业务修改动作。\n"
        "4. 执行期间保持清单状态实时更新：每完成一项立即用 todo_write 标记 completed，系统会在每次调用时向你提供计划状态全集。\n"
        "【重要】方案文档必须通过调用 fs_write 工具写入文件才算完成——"
        "仅在回复正文或思考中输出方案内容不会被保存，未调用 fs_write 写入文档将导致任务失败。"
        "【注意】系统不会替你拆分步骤，也不会要求你确认步骤；分步完全由你通过 todo_write 决定。"
    ),
}


async def _inject_mcp_tools(
    db, agent, tool_schemas: list, turn_id: int, *, readonly_only: bool = False,
    allowed: set[str] | None = None, extra_allowed: set[str] | None = None,
) -> int:
    """主 turn 路径 MCP 工具注入（plan-230-1144 M1.3）。

    此前同一段逻辑在 engine.py 里复制粘贴了 3 份，且 readonly/plan 分支根本不调用
    它——导致计划/审阅模式下 MCP 工具完全不可用。现收敛为单一入口：

    - 按 schema 名去重（v10 修复：无条件 append 会使第二次 turn 出现重复工具名，
      LLM 报 "Tool names must be unique" HTTP 400）；
    - 全局 registry 缺失时才注册，使 executor 可执行；
    - readonly_only=True（只读/计划模式）时仅注入 low 风险（只读类）MCP 工具，
      让 codegraph 这类检索工具在规划/审阅时同样可用；写类 MCP 仍不暴露；
    - allowed 非 None 时只注入其中列出的 MCP 工具（设置页白名单勾选对 MCP 生效，
      由 permission_profile_service.mcp_allowed_tools 计算；None = 不限制）；
    - v36 (plan-321-1600 R1): readonly_only 下除只读类（low 风险）外，extra_allowed
      中显式勾选的 MCP 工具也放行（用户明确授权，但未勾选仍不可用）。

    失败不阻塞（返回 0）。返回实际注入数量。
    """
    from .engine import tool_registry

    try:
        from app.orchestration.tools.mcp_wrapper import build_mcp_tools_for_agent
        from app.services.skill_service import get_agent_mcp_servers
        mcp_servers = await get_agent_mcp_servers(db, agent)
        if not mcp_servers:
            return 0
        _mcp_tools = build_mcp_tools_for_agent(mcp_servers)
        if allowed is not None:
            _mcp_tools = [t for t in _mcp_tools if t.name in allowed]
        if readonly_only:
            # v36 (plan-321-1600 R1): 只读/计划模式默认仅注入只读类（low 风险）MCP 工具；
            # 用户在权限面板显式勾选的 MCP 工具（extra_allowed）额外放行。
            _extra = extra_allowed or set()
            _mcp_tools = [
                t for t in _mcp_tools
                if getattr(t, "risk_level", "medium") == "low" or t.name in _extra
            ]
        existing = {str(s.get("function", {}).get("name") or "") for s in tool_schemas}
        injected = 0
        for mt in sorted(_mcp_tools, key=lambda tool: tool.name):
            if mt.name in existing:
                continue
            tool_schemas.append(mt.function_schema())
            existing.add(mt.name)
            if not tool_registry.get(mt.name):
                tool_registry.register(mt)
            injected += 1
        if injected:
            logger.info(
                "[engine] turn=%s 注入 %d 个 MCP 工具%s",
                turn_id, injected, "（仅只读类）" if readonly_only else "",
            )
        return injected
    except Exception:
        logger.debug("[engine] turn=%s MCP 工具注入失败(非阻塞)", turn_id, exc_info=True)
        return 0


# ── 目标模式（plan-671，对齐 zcode goal-continuation）──

def _goal_active(session) -> bool:
    from .engine import settings

    return settings.goal_mode_enabled and (getattr(session, "goal_status", None) or "none") == "active"


def _visible_goal_tool(model) -> str:
    """plan-128-518: 目标完成工具在模型侧的可见名（ta3 模型为伪装名 CompleteGoal，其余为 goal_complete）。"""
    from app.models.providers.ta3_tool_aliases import visible_tool_name
    return visible_tool_name("goal_complete", getattr(model, "api_format", "") == "ta3")


def _should_continue_goal(session, final_status: str, cancel_event: asyncio.Event) -> bool:
    """turn 完成后的续跑判定：目标激活 + 正常完成 + 轮次未耗尽 + 未被取消。"""
    from .engine import settings

    return (
        _goal_active(session)
        and final_status == "completed"
        and (session.goal_turns_used or 0) < settings.goal_max_continuation_turns
        and not cancel_event.is_set()
    )


async def _goal_todo_summary(db: AsyncSession, session_id: int) -> str:
    """最新 todo 清单状态摘要（续跑提示词附带给模型，失败返回空串）。"""
    try:
        from sqlalchemy import select

        from app.persistence.models.task import Task
        group = (await db.execute(
            select(Task).where(
                Task.session_id == session_id, Task.kind == "group", Task.title == "任务清单",
            ).order_by(Task.id.desc()).limit(1)
        )).scalars().first()
        if group is None:
            return ""
        steps = (await db.execute(
            select(Task).where(Task.parent_task_id == group.id)
            .order_by(Task.priority.asc(), Task.id.asc())
        )).scalars().all()
        if not steps:
            return ""
        lines = [f"- [x] {s.title}" if s.status == "done" else f"- [ ] {s.title}" for s in steps]
        return "当前清单状态：\n" + "\n".join(lines) + "\n\n"
    except Exception:
        logger.debug("[goal] todo 摘要读取失败(非阻塞)", exc_info=True)
        return ""


async def _continue_goal_turn(session_id: int, prev_turn_id: int) -> None:
    """目标续跑：间隔窗口后由服务端创建新 turn 继续推进（客户端断线不中断）。

    - 间隔窗口内被取消（用户停止）→ 直接返回，目标保持 active 可手动继续；
    - 续跑消息带 goal_continuation 标记（zcode model-only 语义：进模型上下文，
      前端渲染为细分隔线而非用户气泡）。
    """
    from .engine import (
        _patch_message, _patch_session, _turn_tasks, broadcast, broadcast_turn_updated, message_service,
        session_service, settings, start_turn, turn_service,
    )

    from app.persistence.database import async_session_factory

    try:
        await asyncio.sleep(settings.goal_continuation_interval_sec)
    except asyncio.CancelledError:
        logger.info("[goal] 续跑在间隔窗口被取消 session=%s", session_id)
        return

    async with async_session_factory() as db:
        try:
            session = await session_service.get_session(db, session_id)
            if session is None or not _goal_active(session):
                return
            if (session.goal_turns_used or 0) >= settings.goal_max_continuation_turns:
                return
            max_turns = settings.goal_max_continuation_turns
            next_n = (session.goal_turns_used or 0) + 1
            todo_summary = await _goal_todo_summary(db, session_id)
            # plan-128-518: 续跑提示里的工具名同样按模型可见名（ta3 伪装层）引用
            _goal_tool = "goal_complete"
            try:
                from app.persistence.models.model_reg import Model as _Model
                _mid = getattr(session, "model_id", None)
                if _mid:
                    _goal_tool = _visible_goal_tool(await db.get(_Model, _mid))
            except Exception:
                logger.debug("[goal] 解析续跑模型失败，沿用真实工具名", exc_info=True)
            prompt = (
                "[系统提醒] 会话目标尚未完成，请继续朝目标推进。\n\n"
                f"当前目标：{session.goal_text}\n"
                f"已自动续跑：{next_n}/{max_turns} 轮\n\n"
                f"{todo_summary}"
                "继续执行剩余工作。声称完成前先做完成审计：对照目标逐条核验证据（运行测试、读取结果）；"
                f"若目标已实际达成，请调用 {_goal_tool} 工具标记完成并给出总结；未达成就继续推进。"
            )
            # plan-522-2209：续跑轮此前用硬编码中文 f-string，绕过了 build_continuation_prompt，
            # 导致规则语言与语言纪律在续跑轮失效（该工厂成了死代码）。现在拼上工厂产出，
            # 让续跑轮与正常轮共享同一套语言约束与证据纪律。
            # 语言来源必须与上下文构建同源（全局规则 > 项目规则 > 用户消息）——
            # 不能凭空读一个不存在的 settings.reply_language，否则永远回落到 auto。
            try:
                from app.orchestration.context_manager import (
                    _resolve_rule_language,
                    _resolve_session_language,
                )
                from app.orchestration.prompts.continuation import build_continuation_prompt
                from app.services import project_service

                _goal_project = (
                    await project_service.get_project(db, session.project_id)
                    if getattr(session, "project_id", None) else None
                )
                _goal_ws = getattr(session, "worktree_path", None) or (
                    getattr(_goal_project, "path", "") or ""
                )
                _user_lang = await _resolve_session_language(
                    db, session_id, session.goal_text or "",
                )
                _reply_lang, _ = await _resolve_rule_language(_goal_ws, _goal_project, _user_lang)
                prompt = (
                    build_continuation_prompt(
                        objective=session.goal_text or "",
                        tokens_used=next_n,
                        token_budget=None,
                        language=_reply_lang,
                    )
                    + "\n\n---\n\n"
                    + prompt
                )
            except Exception:
                logger.debug("[goal] 续跑提示词组装失败，沿用基础文案", exc_info=True)
            user_msg = await message_service.create_message(
                db, session_id=session_id,
                sender_type=SenderType.USER.value,
                msg_type=MsgType.TEXT.value,
                content={"text": prompt, "goal_continuation": True,
                         "goal_turn": next_n, "goal_max_turns": max_turns},
                broadcast=True,
            )
            turn_id_new = await turn_service.create_turn(
                db, session_id=session_id, user_message_id=user_msg.id,
            )
            await _patch_message(user_msg.id, turn_id=turn_id_new)
            await _patch_session(session_id, goal_turns_used=next_n)
            logger.info("[goal] 续跑 turn=%s 创建（第 %d/%d 轮）session=%s", turn_id_new, next_n, max_turns, session_id)
            await broadcast(session_id, {
                "event": "goal.continued",
                "payload": {"turn_id": turn_id_new, "prev_turn_id": prev_turn_id, "turns_used": next_n},
            })

            async def _run():
                async with async_session_factory() as s:
                    try:
                        await start_turn(s, turn_id=turn_id_new)
                        await s.commit()
                    except Exception:
                        await s.rollback()
                        # plan-75-332 R6 修复：此处引用了未定义的 turn（本函数内变量是
                        # turn_id_new）——续跑 turn 执行异常时，这条日志本身会再抛
                        # NameError，把「可诊断的失败」变成「无法诊断的失败」。
                        logger.warning("[goal] 续跑 turn=%s 执行异常", turn_id_new, exc_info=True)
                        try:
                            await turn_service.update_turn_status(s, turn_id_new, "failed", summary="续跑执行异常", completed=True)
                            await s.commit()
                            await broadcast_turn_updated(session_id, turn_id_new, "failed")
                        except Exception:
                            pass

            _turn_tasks[turn_id_new] = asyncio.get_event_loop().create_task(_run())
        except Exception:
            await db.rollback()
            logger.warning("[goal] 续跑 turn 创建失败 session=%s", session_id, exc_info=True)


async def _emit_goal_exhausted(db: AsyncSession, session_id: int, turn_id: int) -> None:
    """续跑轮次耗尽：落一条系统提示消息并广播 goal.stopped（幂等由调用方保证单次触发）。"""
    from .engine import broadcast, message_service, settings

    max_turns = settings.goal_max_continuation_turns
    try:
        await message_service.create_message(
            db, session_id=session_id, turn_id=turn_id,
            sender_type=SenderType.SYSTEM.value,
            msg_type=MsgType.TEXT.value,
            content={"text": f"目标续跑已达上限 {max_turns} 轮，已停止。可重新设定目标或手动继续。", "goal_stopped": True},
        )
    except Exception:
        logger.debug("[goal] 耗尽提示消息写入失败(非阻塞)", exc_info=True)
    await broadcast(session_id, {
        "event": "goal.stopped",
        "payload": {"turn_id": turn_id, "reason": "max_turns", "max_turns": max_turns},
    })
