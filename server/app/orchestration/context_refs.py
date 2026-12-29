"""技能、扩展及本轮引用材料。"""
import logging
from sqlalchemy.ext.asyncio import AsyncSession


logger = logging.getLogger("app.orchestration.context_manager")


# 注入 prompt 的技能清单上限（旧值 10 会静默截断更多技能；
# plan-230-1144 M1.2 放宽到 50，配合 skill_view 按需加载正文，列表本身只占少量 token）
_SKILLS_LIST_MAX = 50

# 技能目录的字符总量上限（plan-537-2262 S11）：这是「字符数」不是「条数」——
# 50 条描述各 200 字就是一万多字符，只看条数会在技能变多后悄悄吃掉整段提示词预算。
_SKILLS_CHARS_BUDGET = 8000

# 行为引导段：此前 AI 只看得到技能名、拿不到正文（Skill.content 从未送达模型），
# 也没有任何读取手段（全仓库无 skill_view 类工具），"主动使用技能"无从谈起。
# 现配套 skill_view 工具，显式要求 AI 在任务匹配时先加载正文再动手。
_SKILLS_GUIDANCE = (
    "当任务与下列某个技能的描述或触发条件匹配时，必须先调用 skill_view(name=技能名) "
    "加载该技能的完整指令并遵照执行，不要凭技能名称猜测做法；"
    "不确定该用哪个技能时，先不带参数调用 skill_view 浏览全部技能。"
    # plan-537-2262 S4：目录不再带路径/目录，正文与附带资源的取法要在这里交代清楚。
    "技能正文与它自带的脚本/参考文件，用 skill_view 查看。"
    # plan-537-2262 S6：对齐 ZCode / deepseek-harness 的两条硬约束——
    # ① 摘要不等于做法，没加载正文前不许按名字脑补；
    # ② 用户已用 / 显式引用并注入正文时（见 _load_refs_context），别再重复调工具。
    "清单里只有名称与摘要：在你用 skill_view 加载正文之前，不要按技能名的字面推测它的做法。"
    "如果本轮用户已用 / 引用该技能并注入了正文，直接照正文执行，不要再调用 skill_view。"
)


def _render_skills(skills: list, desc_limit: int) -> tuple[list[str], int]:
    """把技能渲染成目录行，返回 (行列表, 字符总量)。

    plan-537-2262 S4：每行只保留「名称 + 摘要 + 触发条件」——skill_view 会连同
    绝对路径、父目录与同级资源清单一并返回，注入里再写一遍纯属浪费预算。
    """
    lines: list[str] = []
    for s in skills:
        desc = (s.description or "").strip()
        line = f"- {s.name}: {desc[:desc_limit]}" if desc else f"- {s.name}"
        trig = str(s.trigger or "").strip()
        if trig:
            line += f" [触发条件: {trig[:120]}]"
        elif not desc:
            # plan-59-286：名与描述双空时给出读取指引——
            # 此前插件贡献技能 description 为空串，这行对模型等于噪声。
            line += " [无描述，可用 skill_view 查看正文]"
        lines.append(line)
    return lines, len("\n".join(lines))


def _skills_tail_note(total: int, shown: int) -> str:
    """清单被截短时的提示行（plan-59-286）。"""
    return (
        f"（以上为前 {shown} 个技能，另有 {total - shown} 个未列出；"
        "本清单非全量，需要时可不带参数调用 skill_view 浏览全部）"
    )


def _skills_used_chars(total: int, selected: list, chars: int) -> int:
    """清单实际占用的字符数（含截断提示行），用于预算判定。"""
    if len(selected) < total:
        return chars + len(_skills_tail_note(total, len(selected))) + 1
    return chars


def _build_skills_block(skills: list) -> str:
    """按字符预算渲染技能目录正文（不含引导语）。

    plan-537-2262 S11 两段降级：描述 200 → 描述 120 → 从末尾丢条目，
    只要仍有未列出项就保留「本清单非全量」提示，且只追加一次。
    """
    if not skills:
        return ""
    total = len(skills)
    selected = list(skills[:_SKILLS_LIST_MAX])
    lines, chars = _render_skills(selected, 200)
    if _skills_used_chars(total, selected, chars) > _SKILLS_CHARS_BUDGET:
        lines, chars = _render_skills(selected, 120)
    while (
        len(selected) > 1
        and _skills_used_chars(total, selected, chars) > _SKILLS_CHARS_BUDGET
    ):
        selected = selected[:-1]
        lines, chars = _render_skills(selected, 120)
    if len(selected) < total:
        lines.append(_skills_tail_note(total, len(selected)))
    return "\n".join(lines)


async def _load_skills_and_mcp(db: AsyncSession) -> tuple[str, str]:
    """全局技能/MCP 摘要（尽力而为，失败返回空）。"""
    skills_text = mcp_text = ""
    try:
        from app.services.skill_service import get_global_skills
        skills = await get_global_skills(db)
        if skills:
            # plan-537-2262 S4/S11：目录只留路由所需字段，并按字符预算降级渲染。
            block = _build_skills_block(skills)
            if block:
                skills_text = _SKILLS_GUIDANCE + "\n\n" + block
    except Exception:
        logger.warning("[context] 全局技能加载失败", exc_info=True)
    try:
        from app.services.skill_service import get_global_mcp_servers
        servers = await get_global_mcp_servers(db)
        if servers:
            lines = []
            for s in servers[:10]:
                entry = f"- {s.display_name or s.name}"
                tools = s.tools if isinstance(s.tools, list) else []
                names = [str(t.get("name")) for t in tools
                         if isinstance(t, dict) and t.get("name")]
                # plan-59-286：此前只给显示名，模型不知道这个连接器能做什么、该不该选它。
                # 现在附上工具数与前几个工具名；未就绪/远端服务也如实标注。
                if names:
                    shown = "、".join(names[:3])
                    entry += (f"：{shown}（共 {len(names)} 个工具）"
                              if len(names) > 3 else f"：{shown}")
                elif str(getattr(s, "transport", "") or "") != "stdio":
                    entry += "：远端服务，工具清单在调用时获取"
                else:
                    # plan-537-2262 S8：stdio 连接器工具清单为空时，后端已不再注册
                    # 通用 call 包装器，模型无法"猜名字"调用——这里必须给可执行的指引。
                    entry += "：工具清单未就绪（请在「设置 → 拓展」中刷新该连接器后再使用）"
                lines.append(entry)
            mcp_text = "\n".join(lines)
    except Exception:
        logger.warning("[context] MCP 服务器加载失败", exc_info=True)
    return skills_text, mcp_text


async def _load_plugins(db: AsyncSession) -> str:
    """已启用插件的能力摘要（plan-59-286）。

    此前插件在模型侧**完全不可见**——没有 `## Available Plugins` 之类的注入，
    模型不知道"某个插件带来了哪些技能/连接器"，也就无法按插件族去选能力。
    这里按插件聚合它贡献的技能与连接器（名称都带 `<插件>:` 前缀），
    并给出一句引导：需要某类能力时先看该插件贡献的技能。
    """
    try:
        from sqlalchemy import select

        from app.persistence.models.skill import McpServer, Skill
        from app.services import plugin_service

        installed = [p for p in plugin_service.list_installed() if p.get("enabled")]
        if not installed:
            return ""
        # plan-537-2262 S7：同时取 is_active，用于「已启用但贡献项全停用」的判定——
        # 只列有效项，但保留插件行，避免用户以为插件坏了。
        skill_rows = [
            (str(n), bool(a))
            for n, a in (await db.execute(select(Skill.name, Skill.is_active))).all()
        ]
        mcp_rows = [
            (str(n), bool(a))
            for n, a in (await db.execute(select(McpServer.name, McpServer.is_active))).all()
        ]

        lines: list[str] = []
        for p in installed[:10]:
            name = str(p.get("name") or "")
            if not name:
                continue
            prefix = f"{name}:"
            total_prefixes = [n for n, _ in skill_rows + mcp_rows if n.startswith(prefix)]
            skills = sorted(
                n[len(prefix):] for n, active in skill_rows
                if active and n.startswith(prefix)
            )
            conns = sorted(
                n[len(prefix):] for n, active in mcp_rows
                if active and n.startswith(prefix)
            )
            desc = str(p.get("descriptionZh") or p.get("description") or "").strip()[:160]
            line = f"- {p.get('displayName') or name}"
            if desc:
                line += f": {desc}"
            if total_prefixes and not skills and not conns:
                line += "（其贡献项均已停用）"
            if skills:
                shown = "、".join(skills[:6])
                line += f" [贡献技能: {shown}{'…' if len(skills) > 6 else ''}]"
            if conns:
                shown = "、".join(conns[:4])
                line += f" [贡献连接器: {shown}{'…' if len(conns) > 4 else ''}]"
            lines.append(line)
        if not lines:
            return ""
        head = (
            "以下插件已启用。插件通过它贡献的技能与连接器生效："
            "需要某类能力时，优先查看该插件贡献的技能（用 skill_view 加载正文）；"
            "其连接器需在扩展管理中启用后才可用。"
        )
        return head + "\n" + "\n".join(lines)
    except Exception:
        logger.warning("[context] 插件摘要加载失败", exc_info=True)
        return ""


# 引用技能正文的注入上限（用户已点名，正文越长越值钱；但仍要有上限防止爆预算）
_REFS_SKILL_BODY_MAX = 8000


async def _load_turn_refs(db: AsyncSession, turn) -> list[dict]:
    """取本轮用户消息里的结构化引用（refs）。

    plan-59-286：refs 此前只落库给前端渲染芯片，后端**没有任何消费**——
    用户在输入框里用 / 引用了技能或连接器，模型侧只是多了一行中文文本，
    显式意图没有被兑现。这里把它读出来，供生成"本轮引用"段。
    """
    mid = getattr(turn, "user_message_id", None)
    if not mid:
        return []
    try:
        from app.services import message_service

        msg = await message_service.get_message(db, int(mid))
        content = getattr(msg, "content", None) if msg is not None else None
        refs = (content or {}).get("refs") if isinstance(content, dict) else None
        return [r for r in refs if isinstance(r, dict)] if isinstance(refs, list) else []
    except Exception:  # noqa: BLE001
        logger.debug("[context] 读取本轮引用失败", exc_info=True)
        return []


def _split_refs(refs: list[dict]) -> tuple[list[str], list[str], list[str]]:
    """按类别拆出技能 / 连接器 / 插件的引用值（文件引用由附件链路承担，这里忽略）。"""
    skills: list[str] = []
    connectors: list[str] = []
    plugins: list[str] = []
    for r in refs:
        kind = str(r.get("kind") or "")
        val = str(r.get("value") or "").strip()
        if not val:
            continue
        if kind == "skill":
            skills.append(val)
        elif kind == "mcp":
            connectors.append(val)
        elif kind == "plugin":
            plugins.append(val)
    return skills, connectors, plugins


async def _load_refs_context(db: AsyncSession, turn, *, include_skills=True) -> str:
    """把本轮引用兑现为上下文：技能正文、连接器启用校验、插件说明。

    plan-59-286 的三条兑现规则：
      · 技能引用 → 直接注入正文，省掉模型"猜要不要 skill_view"的一步；
      · 连接器引用 → 先校验是否启用（未启用就明确告知，而不是静默当没看见），
        已启用则在提示里点名"本轮优先"；
      · 插件引用 → 注入插件说明与其贡献清单。
    边界：引用只影响**上下文提示**，工具调用仍受权限白名单与审批约束（引用不越权）。
    """
    # 从原公开入口延迟解析，保持外部上下文适配器对引用来源的替换能力。
    from . import context_manager

    refs = await context_manager._load_turn_refs(db, turn)
    if not refs:
        return ""
    skills, connectors, plugins = _split_refs(refs)
    parts: list[str] = []

    if skills and include_skills:
        from app.services import skill_service

        blocks: list[str] = []
        for name in skills[:3]:
            row = await skill_service.get_skill_by_name(db, name)
            if row is None:
                blocks.append(f"- 技能「{name}」：不在本机技能库中（可能已删除或未安装）")
                continue
            if not row.is_active:
                blocks.append(f"- 技能「{name}」：当前已停用（可在「设置 → 扩展管理」中启用）")
                continue
            body = str(row.content or "").strip()
            if not body:
                # link 模式的行只存路径，正文按需从磁盘读
                try:
                    from pathlib import Path as _P

                    p = str(row.path or "").strip()
                    body = _P(p).read_text(encoding="utf-8", errors="replace").strip() if p else ""
                except OSError:
                    body = ""
            if len(body) > _REFS_SKILL_BODY_MAX:
                body = body[:_REFS_SKILL_BODY_MAX] + "\n…（正文过长，已截断）"
            blocks.append(f"### 技能：{row.display_name or row.name}\n{body or '（技能正文为空）'}")
        parts.append(
            "用户在输入框中显式引用了以下技能，请直接按该技能的工作流执行，"
            "无需再判断是否要用它：\n\n" + "\n\n".join(blocks)
        )

    if connectors:
        from sqlalchemy import select

        from app.persistence.models.skill import McpServer

        lines: list[str] = []
        for name in connectors[:4]:
            rows = (await db.execute(
                select(McpServer).where(McpServer.name == name))).scalars().all()
            if not rows:
                # 前端 chip 里存的是展示名，回退按 display_name 匹配
                rows = (await db.execute(
                    select(McpServer).where(McpServer.display_name == name))).scalars().all()
            row = rows[0] if rows else None
            if row is None:
                lines.append(f"- 连接器「{name}」：未在本机登记")
                continue
            label = row.display_name or row.name
            tools = row.tools if isinstance(row.tools, list) else []
            tool_names = [str(t.get("name")) for t in tools
                          if isinstance(t, dict) and t.get("name")]
            if not row.is_active:
                lines.append(
                    f"- 连接器「{label}」：**当前未启用**，其工具本轮不可用；"
                    "如确需使用，请先提示用户在「设置 → 扩展管理」中开启。"
                )
            elif tool_names:
                lines.append(
                    f"- 连接器「{label}」：已启用，本轮优先使用其工具"
                    f"（{'、'.join(tool_names[:5])}）。"
                )
            else:
                lines.append(
                    f"- 连接器「{label}」：已启用但工具清单未就绪，"
                    "可提示用户在扩展管理中刷新工具清单。"
                )
        parts.append("用户在输入框中引用了以下连接器：\n" + "\n".join(lines))

    if plugins:
        try:
            from app.services import plugin_service

            installed = {str(p.get("name")): p for p in plugin_service.list_installed()}
            lines = []
            for name in plugins[:3]:
                p = installed.get(name)
                if p is None:
                    lines.append(f"- 插件「{name}」：本机未安装")
                    continue
                desc = str(p.get("descriptionZh") or p.get("description") or "").strip()[:200]
                line = f"- 插件「{p.get('displayName') or name}」"
                if desc:
                    line += f"：{desc}"
                if not p.get("enabled"):
                    line += "（当前已停用，其技能与连接器不生效）"
                lines.append(line)
            parts.append(
                "用户引用了以下插件（插件通过其贡献的技能与连接器生效，"
                "需要能力时先看它贡献的技能）：\n" + "\n".join(lines)
            )
        except Exception:  # noqa: BLE001
            logger.debug("[context] 插件引用渲染失败", exc_info=True)

    ui_selections = [
        r for r in refs
        if str(r.get("kind") or "") == "ui-selection"
        and (str(r.get("detail") or "").strip() or str(r.get("value") or "").strip())
    ]
    if ui_selections:
        sel_lines: list[str] = []
        for r in ui_selections[:4]:
            label = str(r.get("label") or r.get("value") or "已选方案").strip()
            detail = str(r.get("detail") or r.get("value") or "").strip()
            if len(detail) > 12000:
                detail = detail[:12000] + "\n…（源码片段过长已截断）"
            sel_lines.append(f"### 已选版式：{label}\n{detail}")
        parts.append(
            "用户在消息流交互卡片中勾选了以下方案（请严格基于用户选中的版式及其源码继续实现或调整）：\n\n"
            + "\n\n".join(sel_lines)
        )

    return "\n\n".join(parts)
