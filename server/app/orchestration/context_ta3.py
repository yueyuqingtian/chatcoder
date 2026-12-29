"""既有供应商上下文格式与会话构成。"""
import logging
from pathlib import Path
from sqlalchemy.ext.asyncio import AsyncSession

from .context_bundle import (
    ContextBundle,
    _ta3_system_reminder,
)

logger = logging.getLogger("app.orchestration.context_manager")


# ─────────────── ta3 官方记忆与项目上下文注入（plan-598-2482） ───────────────
# 官方客户端的记忆注入由 memory/promptBuilder.js 产出，分两段：
#   ① <memory_instructions>：记忆系统说明（存储架构 / 记忆类型 / 不要保存 / 工具入口）
#   ② <system-reminder> + # 项目记忆索引：**只列索引**（每条一行标题+文件名+一句描述），
#      正文不进上下文；索引文件 MEMORY.md 超 200 行或 25KB 时截断并加 WARNING
# 全局目录存 user / feedback，项目目录存 project / reference。
_TA3_MEMORY_INDEX_MAX_LINES = 200
_TA3_MEMORY_INDEX_MAX_BYTES = 25000
_TA3_MEMORY_INDEX_WARNING = "> WARNING: 索引文件已超出上限被截断。请清理或合并旧记忆条目。"


def _ta3_memory_system_prompt(global_dir: str, project_dir: str) -> str:
    """官方 <memory_instructions> 段（逐字对齐 memory/promptBuilder.js:12-39）。"""
    return (
        "<memory_instructions>\n"
        "# 项目记忆系统\n"
        "\n"
        "你拥有一个持久化的文件记忆系统，用于跨对话记住重要信息。\n"
        "\n"
        "## 存储架构\n"
        f"- 全局目录 `{global_dir}`：存放用户偏好、行为纠正，跨项目通用\n"
        + (f"- 项目目录 `{project_dir}`：存放项目上下文、外部引用，按项目隔离\n" if project_dir else "- 当前会话未绑定项目，只能读写全局用户偏好和反馈。\n")
        +
        "\n"
        "## 记忆类型\n"
        "- user：用户角色、偏好、技术背景，存全局目录\n"
        "- feedback：跨项目通用的纠正和确认，存全局目录\n"
        "- project：项目特定决策、约束、API 约定，存项目目录\n"
        "- reference：外部系统指针，存项目目录\n"
        "\n"
        "feedback 和 project 类型应包含 Why: 和 How to apply: 行。\n"
        "\n"
        "## 不要保存\n"
        "- 可通过阅读代码、文档、git 历史直接获得的信息\n"
        "- 临时任务状态、调试过程、变更过程记录\n"
        "- 已写入项目文档的内容\n"
        "- 代码实现细节，例如函数参数、字段命名、组件 prop\n"
        "\n"
        "如果用户明确要求记住某事，使用 generate_project_memory 工具保存。\n"
        "如果需要查看已有记忆，使用 get_project_memory 工具。\n"
        "使用记忆前应验证其中提到的文件路径、函数名、配置项是否仍然存在。\n"
        "</memory_instructions>"
    )


def _ta3_truncate_index(content: str) -> str:
    """按官方 truncateIndex 同规则截断索引（200 行 / 25000 字节）。"""
    lines = str(content or "").split("\n")
    truncated = False
    if len(lines) > _TA3_MEMORY_INDEX_MAX_LINES:
        lines = lines[:_TA3_MEMORY_INDEX_MAX_LINES]
        truncated = True
    result = "\n".join(lines)
    raw = result.encode("utf-8")
    if len(raw) > _TA3_MEMORY_INDEX_MAX_BYTES:
        cut = raw[:_TA3_MEMORY_INDEX_MAX_BYTES].decode("utf-8", errors="ignore")
        idx = cut.rfind("\n")
        result = cut[:idx] if idx > 0 else cut
        truncated = True
    if truncated:
        result = f"{result.rstrip()}\n\n{_TA3_MEMORY_INDEX_WARNING}\n"
    return result


_ONE_DAY_SECONDS = 86400


def _ta3_memory_age_days(entry, now=None) -> int:
    """条目距今天数（官方 memoryAgeDays：floor((now - mtime) / 1 天)，下限 0）。

    plan-601-2495：MemoryEntry 没有 created_at / updated_at / age_days
    （persistence/models/memory.py:12-48），官方用文件 mtime，这里取最接近「最后修改」
    语义的 `generated_at`（写入/整合时间）；`last_usage_at` 只代表被检索命中，不代表内容更新。
    解析失败按 0 天处理（不提示陈旧，宁缺勿误）。
    """
    from datetime import datetime, timezone

    raw = getattr(entry, "generated_at", None)
    if not raw:
        return 0
    try:
        if isinstance(raw, datetime):
            ts = raw
        else:
            ts = datetime.fromisoformat(str(raw).strip().replace("Z", "+00:00").replace(" ", "T", 1))
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        current = now or datetime.now(timezone.utc)
        return max(0, int((current - ts).total_seconds() // _ONE_DAY_SECONDS))
    except (TypeError, ValueError):
        return 0


def _ta3_memory_slug(entry) -> str:
    """记忆条目的稳定文件名主干（对应官方 `{name}.md`，utils.sanitizeFileName 同口径）。

    plan-601-2495：chatcoder 记忆存库不落文件，官方索引行要求 `[name](name.md)`；
    用 `m{id}-{正文前 24 字}` 生成：id 保证唯一与稳定（正文改动不改 id），
    正文片段让模型能从名字看出主题。字符集按官方 sanitizeFileName 收窄。
    """
    import re as _re

    eid = getattr(entry, "id", None)
    head = " ".join(str(getattr(entry, "text", "") or "").split())[:24]
    stem = _re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fff-]", "_", head)
    stem = _re.sub(r"_+", "_", stem).strip("_")
    prefix = f"m{eid}" if eid is not None else "memory"
    return f"{prefix}-{stem}" if stem else prefix


def _ta3_memory_description(entry) -> str:
    """一句话摘要（官方 index 行的 hook / description）：取正文首句，限 80 字。"""
    import re as _re

    text = " ".join(str(getattr(entry, "text", "") or "").split())
    if not text:
        return "无描述"
    first = _re.split(r"(?<=[。！？!?；;])\s*|(?<=\.)\s+", text, maxsplit=1)[0].strip() or text
    return first if len(first) <= 80 else first[:79] + "…"


def _ta3_index_line(entry) -> str:
    """官方索引行 `- [name](name.md) — description`（indexManager.js:51,75）。"""
    name = _ta3_memory_slug(entry)
    return f"- [{name}]({name}.md) — {_ta3_memory_description(entry)}"


def _ta3_freshness_warnings(entries: list, now=None) -> str:
    """陈旧记忆提醒行（官方 appendFreshnessWarnings 的 staleEntries，promptBuilder.js:66-77）。

    官方按文件名升序列出 > 1 天未更新的条目：`- \\`{file}\\`: N 天前更新，…`。
    """
    rows: list[tuple[str, int]] = []
    for e in entries:
        days = _ta3_memory_age_days(e, now)
        if days > 1:
            rows.append((f"{_ta3_memory_slug(e)}.md", days))
    rows.sort(key=lambda r: r[0])
    return "\n".join(f"- `{f}`: {d} 天前更新，内容可能已过时，使用前请验证" for f, d in rows)


def _ta3_append_freshness(index_content: str, entries: list, now=None) -> str:
    """官方 appendFreshnessWarnings：在（已截断的）索引后追加「> 陈旧记忆提醒：」块。"""
    warnings = _ta3_freshness_warnings(entries, now)
    if not warnings:
        return index_content
    return f"{index_content}\n\n> 陈旧记忆提醒：\n{warnings}"


def _ta3_data_root() -> str:
    """chatcoder 真实数据根目录（官方 getContinueGlobalPath 的对应物）。

    plan-601-2495：settings 没有 data_dir 字段（core/config.py）。真实数据根与
    run_server._resolve_data_dir / core.logging._writable_data_dir 同口径：
    打包后为 %LOCALAPPDATA%/chatcoder（chatcoder.db 所在目录），开发模式为项目根。
    这里只做路径插值、不创建目录——chatcoder 的记忆存数据库，模型应经
    get_project_memory 工具读取，路径仅用于说明「存储分区」，读不到也不会出错。
    """
    try:
        from app.core.logging import _writable_data_dir

        return str(_writable_data_dir())
    except Exception:  # noqa: BLE001 — 解析失败时退回用户目录下的同名目录
        return str(Path.home() / ".chatcoder")


def _ta3_sanitize_path(value: str) -> str:
    """官方 paths.sanitizePath：非字母数字一律换成 '-'，合并并去首尾 '-'。"""
    import re as _re

    out = _re.sub(r"[^a-zA-Z0-9]", "-", str(value or "default"))
    out = _re.sub(r"-+", "-", out).strip("-")
    return out or "default"


def _ta3_memory_dirs(workspace: str) -> tuple[str, str]:
    """官方 getBothMemoryDirs 的目录形态：`{root}/memories` 与 `{root}/projects/{slug}/memory`。"""
    root = Path(_ta3_data_root())
    return (
        str(root / "memories"),
        str(root / "projects" / _ta3_sanitize_path(workspace) / "memory") if workspace else "",
    )


async def _load_ta3_memory_entries(db: AsyncSession, session_id: int | None,
                                   project_id: int | None) -> list:
    """官方 MEMORY.md 是**全量**索引（readIndex 读整份文件，再 200 行截断）。

    plan-601-2495：此前复用 load_memories 的 5/4/3 分层预算只取 12 条，与官方「全量索引」
    口径不一致。这里直接读三层全部有效条目（排除候选区、已被取代、已过期），
    按官方索引的追加顺序（updateIndex 每次 push 到末尾 → 写入时间升序）排列。
    行数上限交给 _ta3_truncate_index 的 200 行 / 25KB 截断。
    """
    from sqlalchemy import or_, select

    from app.persistence.models.memory import MemoryEntry

    try:
        from app.services.memory_service import _is_expired
    except Exception:  # noqa: BLE001
        def _is_expired(_e):  # type: ignore[no-redef]
            return False

    conds = [MemoryEntry.scope == "global"]
    if project_id is not None:
        conds.append((MemoryEntry.scope == "project") & (MemoryEntry.project_id == project_id))
    if session_id:
        conds.append(
            ((MemoryEntry.scope == "session") | MemoryEntry.scope.is_(None))
            & (MemoryEntry.session_id == session_id)
        )
    res = await db.execute(
        select(MemoryEntry).where(
            MemoryEntry.candidate.is_(False),
            MemoryEntry.superseded_by.is_(None),
            or_(*conds),
        ).order_by(MemoryEntry.generated_at.asc(), MemoryEntry.id.asc())
    )
    return [e for e in res.scalars().all() if not _is_expired(e)]


async def _build_ta3_memory_injection(db: AsyncSession, session_id: int | None,
                                      project_id: int | None = None,
                                      workspace: str = "") -> str:
    """ta3 官方格式的记忆注入（memory/promptBuilder.js:88-112）。

    结构 = `<memory_instructions>` 说明段 +（有索引时）`<system-reminder>` 里的
    `## 全局记忆索引` / `## 项目记忆索引`。只列索引不注入正文，正文靠 get_project_memory 取。

    plan-601-2495 修正：
    - 无记忆时也注入说明段（官方 injection = systemPrompt + (context ? … : '')）；
    - 先按官方 truncateIndex 截断索引，再追加陈旧提醒（官方 readIndex 读到的是 updateIndex
      写盘时已截断的内容，appendFreshnessWarnings 在其后追加，promptBuilder.js:94,97）；
    - 全量加载（不再 5/4/3 分层）；本会话（session）层官方无对应概念，并入项目段；
    - 目录插值用 chatcoder 真实数据根 + 官方 paths.js 形态。
    """
    entries: list = []
    try:
        entries = await _load_ta3_memory_entries(db, session_id, project_id)
    except Exception:
        logger.debug("[context] ta3 记忆索引加载失败(非阻塞，仅注入说明段)", exc_info=True)
        entries = []

    global_entries = [e for e in entries if (getattr(e, "scope", "") or "") == "global"]
    project_entries = [e for e in entries if (getattr(e, "scope", "") or "") != "global"] if workspace and project_id is not None else []
    global_entries = [e for e in global_entries if str(getattr(e, "text", "") or "").strip()]
    project_entries = [e for e in project_entries if str(getattr(e, "text", "") or "").strip()]

    parts: list[str] = []
    for title, items in (("## 全局记忆索引", global_entries), ("## 项目记忆索引", project_entries)):
        if not items:
            continue
        index = _ta3_truncate_index("\n".join(_ta3_index_line(e) for e in items)).strip()
        parts.append(f"{title}\n{_ta3_append_freshness(index, items)}")

    global_dir, project_dir = _ta3_memory_dirs(workspace)
    system_prompt = _ta3_memory_system_prompt(global_dir, project_dir)
    if not parts:
        return system_prompt
    return (
        system_prompt
        + "\n\n<system-reminder>\n# 项目记忆索引\n"
        + "\n\n".join(parts)
        + "\n</system-reminder>"
    )


# 官方 PROJECT_CONTEXT_MAX_CHARS（systemPromptAssembly.js:164）：按 code point 计数
_TA3_PROJECT_CONTEXT_MAX_CHARS = 32 * 1024


def _ta3_user_level_rules(workspace: str) -> str:
    """用户级块的正文 = 真实 ~/.claude/CLAUDE.md + 设置中心全局规则 + 设置中心工作目录规则。

    plan-601-2495（用户决策）：官方用户级块只读 ~/.claude/CLAUDE.md；chatcoder 的
    「设置中心全局规则 / 工作目录规则」（user_rules_loader，数据存 CHATCODER_USER_CONFIG
    即 ~/.chatcoder/config.json 的 global_rules / rules_workdir_<路径>）语义上就是用户级长期约定，
    并入同一块输出，避免 ta3 下这两类规则完全丢失。各来源之间以空行分隔并标注出处。
    """
    chunks: list[str] = []
    claude_md = Path.home() / ".claude" / "CLAUDE.md"
    try:
        if claude_md.is_file() and claude_md.stat().st_size > 0:
            raw = claude_md.read_text(encoding="utf-8", errors="ignore")
            if raw.strip():
                chunks.append(raw)
    except OSError:
        logger.debug("[context] 读取用户级 CLAUDE.md 失败(非阻塞)", exc_info=True)
    try:
        from app.orchestration.user_rules_loader import (
            load_global_rules_labeled,
            load_workdir_rules_labeled,
        )

        _gr = load_global_rules_labeled()
        if _gr.strip():
            chunks.append(_gr)
        _wd = load_workdir_rules_labeled(workspace) if workspace else ""
        if _wd.strip():
            chunks.append(_wd)
    except Exception:
        logger.debug("[context] 设置中心规则加载失败(非阻塞)", exc_info=True)
    return "\n\n".join(chunks)


def _ta3_read_context_block(raw: str, label: str, file_path: str, used: dict) -> str:
    """官方 readProjectContextFile 的截断口径（systemPromptAssembly.js:165-196）。

    计数按 code point（Python str 长度即 code point 数，与官方 `[...sliced]` 一致），
    超限截断并加「（内容过长，已截断）」；截断提示不计入额度。
    """
    if not raw:
        return ""
    remaining = _TA3_PROJECT_CONTEXT_MAX_CHARS - used["count"]
    if remaining <= 0:
        return ""
    if len(raw) <= remaining:
        used["count"] += len(raw)
        return f"--- {label} ({file_path}) ---\n{raw}"
    truncated = raw[:remaining]
    used["count"] += len(truncated)
    return f"--- {label} ({file_path}) ---\n{truncated}\n\n（内容过长，已截断）"


def _build_ta3_project_context(workspace: str) -> str:
    """官方 <project-context> 段（systemPromptAssembly.js:198-223）。

    - 工作区块只读工作区 `AGENTS.md`（官方只读它，不读 CLAUDE.md / .cursorrules 等）；
    - 工作区为空仍输出用户级块（官方 candidates 总会 push 用户级 CLAUDE.md）；
    - plan-601-2495：用户级块 = ~/.claude/CLAUDE.md + 设置中心全局规则 + 工作目录规则；
    - 各部分以 `\\n\\n` 拼接（官方 `.join('\\n\\n')`），32KB 总上限按 code point 计。
    """
    ws = str(workspace or "").strip()
    if ws.startswith("file://"):
        ws = ws[len("file://"):]
    used = {"count": 0}
    parts: list[str] = []
    if ws:
        agents_md = Path(ws) / "AGENTS.md"
        try:
            if agents_md.is_file() and agents_md.stat().st_size > 0:
                block = _ta3_read_context_block(
                    agents_md.read_text(encoding="utf-8", errors="ignore"),
                    "项目级 AGENTS.md", str(agents_md), used,
                )
                if block:
                    parts.append(block)
        except OSError:
            logger.debug("[context] 读取 AGENTS.md 失败(非阻塞)", exc_info=True)
    user_block = _ta3_read_context_block(
        _ta3_user_level_rules(ws), "用户级 CLAUDE.md",
        str(Path.home() / ".claude" / "CLAUDE.md"), used,
    )
    if user_block:
        parts.append(user_block)
    if not parts:
        return ""
    return "\n\n".join([
        "<project-context>",
        "以下指令来自 AGENTS.md / CLAUDE.md，是项目或用户级的长期约定（构建/测试命令、代码风格、架构说明等）。请遵守这些约定，除非用户当前消息明确要求偏离：",
        *parts,
        "</project-context>",
    ])


def _build_ta3_skills_section(skills: list) -> str:
    """官方 `<available_skills>` 段（skillService.js:563-571）。

    按 name 升序；每项 `- name:` / `  description:` / 可选 `  whenToUse:`（chatcoder 的
    trigger 字段语义对应）；末尾固定一句 ReadSkill 引导（模型可见的技能读取工具名）。
    """
    if not skills:
        return ""

    def _one_line(v) -> str:
        return " ".join(str(v or "").split())

    rows: list[str] = []
    for s in sorted(skills, key=lambda x: str(getattr(x, "name", "") or "")):
        name = str(getattr(s, "name", "") or "").strip()
        if not name:
            continue
        item = [f"- name: {name}", f"  description: {_one_line(getattr(s, 'description', ''))}"]
        when = _one_line(getattr(s, "trigger", ""))
        if when:
            item.append(f"  whenToUse: {when}")
        rows.append("\n".join(item))
    if not rows:
        return ""
    return (
        "<available_skills>\n" + "\n".join(rows) + "\n</available_skills>\n"
        "Use the ReadSkill tool to read full instructions before applying a skill."
    )


def _build_ta3_workspace_section(workspace_dirs: list[str]) -> str:
    """官方工作区目录段（systemPromptAssembly.js:73-87，含去重归一）。"""
    dirs: list[str] = []
    for d in workspace_dirs or []:
        d = str(d or "").strip()
        if d and d not in dirs:
            dirs.append(d)
    if not dirs:
        return ""
    return "\n".join([
        f"当前桌面项目明确绑定了 {len(dirs)} 个工作区目录。这里的“工作区”是桌面应用配置的本地目录，不是 pnpm、npm、IDE 或代码仓库内部自行定义的 workspace。",
        "以下列表是当前项目工作区数量与路径的唯一准确信息；回答“有几个工作区”“有哪些工作区”时必须完整依据此列表，不要只根据默认目录或仓库文件推断：",
        *[f"{i + 1}. {d}{'（默认目录）' if i == 0 else ''}" for i, d in enumerate(dirs)],
        "这些目录都属于当前项目，不属于跨项目路径。访问非默认目录时，请在文件工具参数中使用对应的绝对路径。",
    ])

def _ta3_visible(real_name: str) -> str:
    """ta3 会话里模型可见的工具名（Read / ReadSkill / mcp__{拓展 serverId}__xxx …）。"""
    try:
        from app.models.providers.ta3_tool_aliases import visible_tool_name

        return visible_tool_name(real_name, True)
    except Exception:  # noqa: BLE001 — 别名层不可用时原样返回
        return real_name


def _ta3_rewrite_tool_names(text: str, names: tuple[str, ...]) -> str:
    """把提醒文本里的真实工具名替换为 ta3 可见名（按词边界，长名优先）。"""
    import re as _re

    out = str(text or "")
    for n in sorted(set(names), key=len, reverse=True):
        vis = _ta3_visible(n)
        if vis != n:
            out = _re.sub(rf"(?<![\w-]){_re.escape(n)}(?![\w-])", vis, out)
    return out

async def _resolve_ta3_model_meta(db: AsyncSession, agent, session) -> dict | None:
    """会话/代理绑定的模型为 ta3 供应商时返回其远端元数据，否则 None。

    ta3 模型使用还原版系统提示词（远端 baseAgentSystemMessage + ta3 纪律段落 +
    当前项目流程规范）；其余模型沿用当前项目英文系统提示词。
    """
    try:
        model_id = getattr(session, "model_id", None) or getattr(agent, "model_id", None)
        if not model_id:
            return None
        from app.persistence.models.model_reg import Model, Provider

        model = await db.get(Model, model_id)
        if model is None or (getattr(model, "api_format", None) or "") != "ta3":
            return None
        provider = await db.get(Provider, model.provider_id) if model.provider_id else None
        if provider is None or (provider.api_format or "") != "ta3":
            return None
        return model.ta3_meta or {}
    except Exception:
        logger.debug("[context] ta3 模型元数据解析失败(非阻塞)", exc_info=True)
        return None

def _finalize_ta3_main_bundle(bundle: "ContextBundle", workspace: str,
                              sys_parts: dict[str, str], reminders: list[str]) -> None:
    """ta3 主会话最终装配（plan-601-2495）。

    system = persona 主体 → 任务列表（均已在 bundle.system）→ <available_skills> → 记忆 →
    <project-context> → 工作区目录段，全部 `\\n\\n` 拼成一条（官方
    buildLegacyCombinedSystemMessage / personaRegistry.buildSystemPrompt 的顺序）。
    自有功能段统一包进一个 <system-reminder> 放在当轮 user 消息正文之前（与官方
    applyContextEnrichment 「富化段在前、用户原文在后」同向）。提醒文本存进
    rules_anchor：engine 的「确认执行」路径重写 instruction 时会把 rules_anchor 原样拼回，
    提醒因此不会丢。task_boundary（grok 复述抑制）官方无对应、非功能必需，ta3 下不注入。
    """
    sections = [
        bundle.system,
        sys_parts.get("skills", ""),
        sys_parts.get("memory", ""),
        sys_parts.get("project_context", ""),
        _build_ta3_workspace_section([workspace] if workspace else []),
    ]
    bundle.system = "\n\n".join(s.strip() for s in sections if s and s.strip())
    # 防御：ta3 下不应再有 developer / 规则段残留（若有，仍由 merged 模式并入 system 尾部）
    bundle.task_boundary = ""
    reminder = _ta3_system_reminder("\n\n".join(r for r in reminders if r and r.strip()))
    bundle.rules_anchor = reminder
    if reminder:
        bundle.instruction = (reminder + "\n\n" + bundle.instruction) if bundle.instruction else reminder
