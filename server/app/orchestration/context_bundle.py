"""上下文结构、消息角色与历史兼容。"""
import logging
from dataclasses import dataclass, field
from pathlib import Path
from app.core.config import settings
from app.models.schemas import ChatMessage
from app.orchestration.subsession_report import SUBSESSION_REPORT_FLAG as _SUBSESSION_REPORT_FLAG


logger = logging.getLogger("app.orchestration.context_manager")


# ── plan-565-2323 G16：历史行归属判定（纯函数，便于回归测试）──────────────────

#: 文本历史行的四种归属
HISTORY_ROLE_USER_INPUT = "user_input"      # 真正的用户输入（带附件处理）
HISTORY_ROLE_SYSTEM_INPUT = "system_input"  # 系统注入，按 user 侧回放
HISTORY_ROLE_DISPLAY_ONLY = "display_only"  # 纯展示行，不进模型上下文
HISTORY_ROLE_AGENT_TEXT = "agent_text"      # agent 自己的话（可被 tool_call 合并）


def resolved_history_role(*, sender_type: str, content: dict, replay_kind: str) -> str:
    """判定一条 TEXT 历史行在装配时应归到哪一类（plan-565-2323 G16）。

    这个判定必须在写 `_pending_agent_text` **之前**完成——那条路径是覆盖写，
    走错分支就会把主代理刚说的一段话整段吞掉（缺陷原貌：子代理完成通知 / 后台命令
    完成行落进 agent_text 分支，模型以为自己说过「子代理已结束」）。

    `replay_kind` 来自 `mailbox.classify_persisted`（display_only / system_event / input / 空）。
    """
    if sender_type == "system":
        if replay_kind == "display_only":
            return HISTORY_ROLE_DISPLAY_ONLY
        if replay_kind in ("system_event", "input"):
            return HISTORY_ROLE_SYSTEM_INPUT
        if (content or {}).get(_SUBSESSION_REPORT_FLAG) is True:
            # plan-156-620：子会话汇报（历史遗留标记）同样按 user 侧回放
            return HISTORY_ROLE_SYSTEM_INPUT
        # 其余 system 文本（模型切换分隔线、目标耗尽提示等）不是主代理的话，
        # 保持改前行为（落到 agent_text 分支）——本改动的范围只收敛缺陷涉及的三类事件。
        return HISTORY_ROLE_AGENT_TEXT
    if sender_type == "user":
        return HISTORY_ROLE_USER_INPUT
    return HISTORY_ROLE_AGENT_TEXT


def _resolve_mode_kind(mode: str | None) -> str:
    """模式名 → 判定档（plan-560-2311 C5）。

    事实源在 `permission_profile_service.resolve_mode_kind`（与审批层、能力矩阵、
    agent_loop 护栏同一份口径）。延迟 import，避免本模块加载期就拉起服务层配置读取。
    配置层异常时退回内置字面量匹配——行为与改造前一致。
    """
    raw = str(mode or "").strip()
    try:
        from app.services.permission_profile_service import resolve_mode_kind

        return resolve_mode_kind(raw)
    except Exception:  # noqa: BLE001 — 配置层异常时按原名判定（旧行为）
        logger.warning("[context] 模式归一失败 mode=%s(按原名判定)", raw, exc_info=True)
        return raw


# v14: 附件类型中文标签（前端上传返回的 type 字段）
_ATT_TYPE_LABEL = {
    "image": "图片",
    "text": "文本",
    "spreadsheet": "表格",
    "document": "文档",
    "unsupported": "附件",
}


def _attachment_abs_path(rel: str) -> str:
    """把附件相对路径（`{file_id}/{filename}`）转换为服务器绝对路径。

    v33: AI 看到附件时直接给出磁盘绝对路径，避免模型对相对路径/上传目录
    的猜测（read_attachment 同时兼容绝对与相对两种入参）。
    """
    if not rel:
        return ""
    try:
        return str((Path(settings.uploads_dir).resolve() / rel).resolve())
    except (OSError, ValueError):
        return rel


@dataclass
class ContextBundle:
    system: str
    developer_parts: list[str] = field(default_factory=list)
    turn_parts: list[str] = field(default_factory=list)
    history: list[ChatMessage] = field(default_factory=list)
    checkpoints: list[ChatMessage] = field(default_factory=list)
    instruction: str = ""
    # v15: 多模态指令内容块（图片附件直接以 image_url 注入当前用户消息）
    instruction_blocks: list[dict] | None = None
    instruction_skill_snapshots: list[dict] | None = None
    # plan-248-1258 M7: 任务边界提示（历史与新指令之间的 system 分隔，防旧任务复述）
    task_boundary: str = ""
    # plan-19-82: 本轮回复语言（zh/en/auto），由 build_*_context 按用户消息检测后填充；
    # engine 透传给 run_agent_loop，使压缩摘要 / checkpoint 文案与回复语言一致。
    reply_language: str = "auto"
    # 语言来源：global / project / user。提醒与系统提示必须用同一份裁决。
    reply_language_source: str = "user"
    # plan-19-82 增强（对齐 ZCode ContextBuilder 的通道化注入）：规则段独立成通道。
    # 此前规则与工具说明/结构摘要/记忆全部拼进同一条 developer 消息，规则被噪声稀释；
    # ZCode 把 userInstructions（AGENTS.md 等）放进独立的 meta_user 通道并加 OVERRIDE 裁决。
    # 这里把 Global/Project Rules 单独承载，避免与其它上下文挤在同一段落里。
    rules_parts: list[str] = field(default_factory=list)
    # 本轮规则锚点（紧贴用户消息）。单独保留一份：engine 的「确认执行」路径会整体
    # 重写 instruction（换成方案文档指令），需要把锚点原样拼回去而不是重新构造。
    rules_anchor: str = ""
    # plan-598-2482: ta3 对齐官方客户端——官方最终只下发**一条** system 消息
    # （systemPromptAssembly.js:273-279），而本地额外产出的 developer 规则消息出站后会被
    # 降级成 system，导致同一请求出现多条 system。此开关只在 ta3 分支置 True：
    # 规则段与 developer 段全部并入首条 system，其余供应商保持原分流不变。
    merge_developer_into_system: bool = False

    def to_messages(self) -> list[ChatMessage]:
        """组装 system + developer 段 + 历史 + user 指令。

        plan-19-82 增强：规则段独立为一条 developer 消息（紧随首条 developer 之后），
        避免与工具说明/结构/记忆平铺在同一条消息里被稀释——对齐 ZCode 把
        userInstructions 放进独立 meta_user 通道的做法。

        plan-598-2482: merge_developer_into_system=True（仅 ta3）时改为把规则段与
        developer 段依次并入首条 system 尾部，本次请求只产出一条 system 消息。
        """
        if self.merge_developer_into_system:
            return self._to_messages_merged()
        messages = [ChatMessage(role="system", content=self.system)]
        # 规则通道优先落位：模型对"紧邻 system 的独立段落"注意力高于长段落中段。
        if self.rules_parts:
            messages.append(ChatMessage(
                role="developer",
                content="\n\n".join(self.rules_parts),
            ))
        if self.developer_parts:
            messages.append(ChatMessage(role="developer", content="\n\n".join(self.developer_parts)))
        messages.extend(self.history)
        # plan-248-1258 M7: 任务边界标记——历史与本轮新指令之间插入轻量 system 分隔。
        # 修复 grok 类模型"新任务时复述上一任务执行结果"：旧的长执行记录紧贴新短指令，
        # 模型倾向续写旧内容。显式声明"上一任务已结束、以下是新指令"可显著降低该倾向。
        if self.task_boundary and self.history:
            messages.append(ChatMessage(role="system", content=self.task_boundary))
        if self.instruction or self.instruction_blocks or self.turn_parts:
            reminder = _ta3_system_reminder("\n\n".join(self.turn_parts))
            instruction = "\n\n".join(part for part in (reminder, self.instruction) if part)
            messages.append(ChatMessage(
                role="user", content=instruction, context_kind="current_task",
                content_blocks=self.instruction_blocks,
                skill_load_snapshots=self.instruction_skill_snapshots,
            ))
        from app.orchestration.checkpoint_projection import project_checkpoints
        return project_checkpoints(messages, self.checkpoints) if self.checkpoints else messages

    def _to_messages_merged(self) -> list[ChatMessage]:
        """ta3 专用：规则段与 developer 段全部并入首条 system（plan-598-2482）。

        官方装配把 persona 主体与各内容段合成一条 system；本地若继续把它们拆成
        独立 developer 消息，出站会变成多条 system，与官方请求结构不一致。
        内容顺序保持「规则 → developer 段」，与官方内容段追加顺序同向。
        任务边界标记（仅当有历史时存在）同样并入 system 尾部——它不能保留独立
        system 消息，否则本次请求又变成两条 system。
        """
        merged = [*self.rules_parts, *self.developer_parts]
        if self.task_boundary and self.history:
            merged.append(self.task_boundary)
        system = "\n\n".join([self.system, *merged]).strip() if merged else self.system
        messages = [ChatMessage(role="system", content=system)]
        messages.extend(self.history)
        if self.instruction or self.instruction_blocks:
            messages.append(ChatMessage(
                role="user", content=self.instruction, context_kind="current_task",
                content_blocks=self.instruction_blocks,
                skill_load_snapshots=self.instruction_skill_snapshots,
            ))
        from app.orchestration.checkpoint_projection import project_checkpoints
        return project_checkpoints(messages, self.checkpoints) if self.checkpoints else messages

def _ta3_system_reminder(body: str) -> str:
    """把 chatcoder 自有的功能性上下文包成 `<system-reminder>`，放进当轮 user 消息（plan-601-2495）。"""
    body = str(body or "").strip()
    return f"<system-reminder>\n{body}\n</system-reminder>" if body else ""
