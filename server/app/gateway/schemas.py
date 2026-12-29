"""API 请求/响应 Pydantic schema（v2：项目任务驱动）。"""
from typing import Any

from pydantic import BaseModel, Field, field_validator

# 旧导出路径保持稳定。模型目录和 WS 协议各自维护。
from .schema_providers import (
    ModelCreate as ModelCreate,
    ModelUpdate as ModelUpdate,
    ModelOut as ModelOut,
    ProviderCreate as ProviderCreate,
    ProviderUpdate as ProviderUpdate,
    ProviderReorder as ProviderReorder,
    ProviderCredentialOut as ProviderCredentialOut,
    ProviderCredentialCreate as ProviderCredentialCreate,
    ProviderCredentialUpdate as ProviderCredentialUpdate,
    CredentialRevealOut as CredentialRevealOut,
    ProviderProxyTestOut as ProviderProxyTestOut,
    ProviderOut as ProviderOut,
    Ta3LoginStartOut as Ta3LoginStartOut,
    Ta3LoginStatusOut as Ta3LoginStatusOut,
    Ta3SyncOut as Ta3SyncOut,
    KiroLoginStartOut as KiroLoginStartOut,
    KiroLoginStatusOut as KiroLoginStatusOut,
    KiroSyncOut as KiroSyncOut,
    AntigravityLoginImportOut as AntigravityLoginImportOut,
    AntigravityLoginStartOut as AntigravityLoginStartOut,
    AntigravityLoginStatusOut as AntigravityLoginStatusOut,
    AntigravitySyncOut as AntigravitySyncOut,
    AntigravityQuotaBucketOut as AntigravityQuotaBucketOut,
    AntigravityQuotaGroupOut as AntigravityQuotaGroupOut,
    AntigravityQuotaModelOut as AntigravityQuotaModelOut,
    AntigravityQuotaPoolOut as AntigravityQuotaPoolOut,
    AntigravityQuotaModelWindowOut as AntigravityQuotaModelWindowOut,
    AntigravityQuotaOut as AntigravityQuotaOut,
    WorkBuddyLoginStartOut as WorkBuddyLoginStartOut,
    WorkBuddyLoginStatusOut as WorkBuddyLoginStatusOut,
    WorkBuddySyncOut as WorkBuddySyncOut,
    TraeLoginStartOut as TraeLoginStartOut,
    TraeLoginStatusOut as TraeLoginStatusOut,
    TraeSyncOut as TraeSyncOut,
    ScannedModel as ScannedModel,
    ProviderScanOut as ProviderScanOut,
    ProviderModelItem as ProviderModelItem,
    ProviderModelsBulkIn as ProviderModelsBulkIn,
    ProviderModelsBatchUpdateIn as ProviderModelsBatchUpdateIn,
    ProviderModelsBatchDeleteIn as ProviderModelsBatchDeleteIn,
)
from .schema_events import (
    WsEventPayload as WsEventPayload,
    EvTurnStarted as EvTurnStarted,
    EvTurnCompleted as EvTurnCompleted,
    EvTurnFailed as EvTurnFailed,
    EvTokenDelta as EvTokenDelta,
    EvToolCall as EvToolCall,
    EvToolResult as EvToolResult,
    EvTodoUpdated as EvTodoUpdated,
    EvTaskUpdated as EvTaskUpdated,
    EvUsageUpdate as EvUsageUpdate,
    EvCompactEvent as EvCompactEvent,
    EvApprovalRequest as EvApprovalRequest,
    EvApprovalExplain as EvApprovalExplain,
    EvAgentEvent as EvAgentEvent,
    EvError as EvError,
    EvArthasEvent as EvArthasEvent,
    EvDebugPaused as EvDebugPaused,
    EvMergeProgress as EvMergeProgress,
    EvMicroappHostEvent as EvMicroappHostEvent,
    WS_EVENT_PAYLOAD_MODELS as WS_EVENT_PAYLOAD_MODELS,
)


# ── 通用 ──
class IdResponse(BaseModel):
    id: int


class ApiError(BaseModel):
    code: str
    message: str
    detail: dict[str, Any] | None = None


# ── 项目 ──
class ProjectCreate(BaseModel):
    name: str | None = None  # 默认取路径末段
    path: str
    rules_docs: list[str] | None = None
    auto_scan_rules: bool = True
    # plan-20261009-ui U1：项目图标 key / 色板名称（前端定义取值范围）
    icon: str | None = Field(default=None, max_length=40)
    color: str | None = Field(default=None, max_length=20)


class ProjectUpdate(BaseModel):
    name: str | None = None
    rules_docs: list[str] | None = None
    auto_scan_rules: bool | None = None
    pinned: bool | None = None
    archived: bool | None = None
    icon: str | None = Field(default=None, max_length=40)
    color: str | None = Field(default=None, max_length=20)


class ProjectOut(BaseModel):
    id: int
    name: str
    path: str
    rules_docs: list[str] | None = None
    auto_scan_rules: bool = True
    pinned: bool = False
    archived: bool = False
    # plan-282-1441（#5 工作树）：工作树在左侧面板作为独立工作区展示所需的标识
    is_worktree: bool = False
    parent_project_id: int | None = None
    worktree_branch: str | None = None
    icon: str | None = None
    color: str | None = None
    created_at: str | None = None
    updated_at: str | None = None


# ── 会话 ──
class SessionCreate(BaseModel):
    project_id: int
    title: str | None = None
    model_id: int | None = None
    # plan-547: 首页计划模式发送时随创建一次落准。
    # plan-75-332: 语义已改为执行模式（readonly / plan / agent）。
    permission_mode: str | None = None
    # plan-75-332: 首页所选权限模式随创建一次落准（ask / auto / full）
    approval_mode: str | None = None
    # 首页所选思考深度随创建一次落准——会话级配置，切会话/重启都保持
    reasoning_effort: str | None = None
    # plan-676: 首页目标模式发送时随创建一次落准（非空即 goal_status=active）
    goal_text: str | None = None


class CompactionIndexOut(BaseModel):
    """压缩块索引（v30.1：AI 按索引查看压缩前会话的定位信息）。"""
    index: int | None = None
    compaction_id: str | None = None
    summary_message_id: int | None = None
    shadowed_ids: list[int] = []
    shadowed_tokens: int = 0
    saved_tokens: int = 0
    trigger: str = "pressure"
    created_at: str | None = None
    summary_preview: str = ""


class SessionUpdate(BaseModel):
    title: str | None = None
    model_id: int | None = None
    pinned: bool | None = None
    status: str | None = None  # active / archived
    permission_mode: str | None = None  # plan-75-332: 执行模式 readonly / plan / agent
    approval_mode: str | None = None  # plan-75-332: 权限模式 ask / auto / full
    # 会话级思考深度：按会话隔离持久化（切会话 / 重启 / 换设备都保持）
    reasoning_effort: str | None = None


class ForkRequest(BaseModel):
    request_id: str | None = Field(default=None, max_length=80)


class SessionOut(BaseModel):
    fork_info: dict[str, Any] | None = None
    id: int
    project_id: int | None = None
    title: str | None = None
    model_id: int | None = None
    status: str = "active"
    pinned: bool = False
    # v7: 置顶时间——前端"后置顶在上"排序依据
    pinned_at: str | None = None
    created_at: str | None = None  # plan-20261009-ui U2：首页用量热力图按创建日统计会话数
    permission_mode: str = "agent"  # plan-75-332: 执行模式 readonly / plan / agent
    approval_mode: str = "ask"  # plan-75-332: 权限模式 ask / auto / full
    # 会话级思考深度（null = 该会话尚未设置，前端取模型默认档位）
    reasoning_effort: str | None = None
    fork_parent_id: int | None = None
    # 侧边会话（子会话）所属主会话 id；普通会话为 None
    side_parent_id: int | None = None
    # plan-156-620：挂靠会话种类（side 侧边对话 / sub 执行子会话；主会话为 None）
    side_kind: str | None = None
    worktree_path: str | None = None
    has_running: bool = False
    # 会话有后台执行中的工作流（程序 running）。与 has_running 并列：工作流在跑时本会话可能已没有运行中的 turn
    workflow_running: bool = False
    # 侧栏工作流标记：attention（待你决定）/ paused / running / draft；无进行中的工作流时为 None
    workflow_state: str | None = None
    has_interrupted_turn: bool = False
    # plan-522-2209：该会话有停在「计划待确认」的 turn（awaiting_confirmation 已落库、重启后仍在）。
    # 侧栏要跨会话显示等待图标，前端 turns 只覆盖当前会话，因此必须由后端给出。
    plan_awaiting: bool = False
    # 计划待确认的 turn id（取最早一条），供等待入口定位到具体方案
    plan_awaiting_turn_id: int | None = None
    last_activity_at: str | None = None  # 最近一条消息时间（侧栏相对时间展示）
    # 运行中 turn 的开始时间——侧栏「执行中任务」的稳定排序键（无运行中 turn 时为 None）
    running_started_at: str | None = None
    # 目标模式（plan-671）：会话目标状态（前端恢复目标胶囊）
    goal_text: str | None = None
    goal_status: str = "none"  # none / active / completed / cancelled
    goal_turns_used: int = 0


# ── 目标（plan-671，对齐 zcode goal-continuation）──
class GoalSetBody(BaseModel):
    text: str


class GoalOut(BaseModel):
    text: str | None = None
    status: str = "none"  # none / active / completed / cancelled
    turns_used: int = 0
    max_turns: int = 10
    created_at: str | None = None


# ── 轮次 ──
class TurnCreate(BaseModel):
    session_id: int
    content: str
    attachments: list[dict[str, Any]] | None = None
    scheduled_task_id: int | None = None  # 定时任务触发
    reasoning_effort: str | None = None  # v4: turn 级推理深度覆盖
    mode: str | None = None  # v6: 命令模式: readonly(只读审阅) / plan(先规划后执行)
    # plan-166-767: 请求携带的权威模型 id（切换模型后立即发送时优先），
    # 消除 PATCH/POST 竞态导致后端仍按旧模型处理。
    model_id: int | None = None
    # plan-308-1542 需求2: 输入框引用芯片的**结构化**副本（文件/技能/连接器/插件）。
    # 纯文本引用行仍保留（模型上下文不变），本字段供消息流渲染带图标芯片。
    refs: list[dict[str, Any]] | None = None


class TurnInjectBody(BaseModel):
    # plan-547: 运行中 turn 的用户消息注入（立即发送）
    request_id: str | None = None  # 前端排队项 id，user_input.injected 事件回传用于移除队列
    content: str
    attachments: list[dict[str, Any]] | None = None
    # plan-166-767: 透传当前会话模型（供注入项记录，不改变运行中 turn 的模型）
    model_id: int | None = None
    # plan-308-1542 需求2: 同 TurnCreate.refs
    refs: list[dict[str, Any]] | None = None


class TurnOut(BaseModel):
    inherited: bool = False
    id: int
    session_id: int
    user_message_id: int | None = None
    status: str = "running"
    summary: str | None = None
    token_usage: int = 0
    started_at: str | None = None
    completed_at: str | None = None
    # plan-644: 计划模式字段--本 turn 产出的方案文档路径与生命周期状态
    #（proposed/confirmed/done/cancelled/superseded；None = 与计划流程无关）
    plan_doc_path: str | None = None
    plan_status: str | None = None


# ── 代理 ──
class AgentOut(BaseModel):
    id: int
    kind: str = "main"
    name: str
    model_id: int | None = None
    session_id: int | None = None
    turn_id: int | None = None
    parent_agent_id: int | None = None
    status: str = "idle"


# ── 消息 ──
class MessageOut(BaseModel):
    id: int
    session_id: int
    turn_id: int | None = None
    thread_id: int | None = None
    sender_type: str
    sender_id: int | None = None
    msg_type: str
    content: dict[str, Any]
    token_usage: int = 0
    created_at: str | None = None


# ── 任务与产物 ──
class TaskOut(BaseModel):
    model_config = {"from_attributes": True}

    id: int
    session_id: int
    turn_id: int | None = None
    parent_task_id: int | None = None
    kind: str = "request"
    depends_on: list[int] | None = None
    estimate: int | None = None
    is_hidden: bool = False
    title: str
    description: str | None = None
    acceptance_criteria: str | None = None
    agent_id: int | None = None
    # plan-156-619 S6：该步骤由哪个子会话执行（sessions.id）；None = 主代理自己执行。
    # 前端进程行据此显示「子会话」chip，点击可切换到对应子会话。
    subsession_id: int | None = None
    status: str = "pending"
    priority: int = 0
    artifact_ids: list[int] | None = None
    note: str | None = None


class TaskConfirmBody(BaseModel):
    """v38 (plan-482): 方案文档确认请求体——仅 accepted，不再携带步骤编辑。"""
    accepted: bool


class ArtifactOut(BaseModel):
    model_config = {"from_attributes": True}

    id: int
    task_id: int | None = None
    type: str | None = None
    title: str | None = None
    storage_ref: str | None = None
    summary: str | None = None
    files: list[str] | None = None


# ── 定时任务 ──
class ScheduledTaskCreate(BaseModel):
    session_id: int
    name: str
    cron: str
    prompt: str
    missed_policy: str = "skip"  # skip（错过即跳过）/ run_once（重启后补跑一次）


class ScheduledTaskUpdate(BaseModel):
    name: str | None = None
    cron: str | None = None
    prompt: str | None = None
    enabled: bool | None = None
    missed_policy: str | None = None


class ScheduledTaskOut(BaseModel):
    id: int
    session_id: int
    name: str
    cron: str
    prompt: str
    enabled: bool = True
    last_run_at: str | None = None
    next_run_at: str | None = None
    # plan-230-1144 M1.1：调度器落地后的执行状态
    last_status: str | None = None   # triggered / ok / failed / skipped / orphaned
    last_error: str | None = None
    missed_policy: str = "skip"


# ── 配置 profile ──
class ConfigProfileOut(BaseModel):
    id: int
    name: str
    scope: str = "global"
    project_id: int | None = None
    data: dict[str, Any]
    is_active: bool = False


class ConfigProfileCreate(BaseModel):
    name: str
    scope: str = "global"
    project_id: int | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class ConfigProfileUpdate(BaseModel):
    data: dict[str, Any] | None = None
    is_active: bool | None = None


# ── 执行策略 ──
class ExecPolicyRuleOut(BaseModel):
    id: int
    session_id: int | None = None
    command_pattern: str
    decision: str
    justification: str | None = None
    # v2.2/v3.0: 工具级规则（非空 = 该规则作用于工具本身，command_pattern 存 "(tool)xxx"）
    tool_name: str | None = None


class ExecPolicyRuleCreate(BaseModel):
    session_id: int | None = None
    command_pattern: str
    decision: str
    justification: str | None = None
    tool_name: str | None = None


# ── 钩子 ──
class HookConfigOut(BaseModel):
    id: int
    event: str
    command: str
    matcher: str | None = None
    enabled: bool = True
    # S12（plan-41-197）：动作类型（command / prompt）与注入提示词
    hook_type: str = "command"
    prompt: str | None = None


class HookConfigCreate(BaseModel):
    event: str
    command: str = ""
    matcher: str | None = None
    hook_type: str = "command"
    prompt: str | None = None
    enabled: bool = True


# ── 记忆 ──
class MemoryEntryOut(BaseModel):
    id: int
    # plan-537-2256：来源会话删除后 session_id 被外键置空（SET NULL），
    # 项目/全局记忆会继续保留；此处必须允许 None，否则列表接口整体 500。
    session_id: int | None = None
    turn_id: int | None = None
    text: str
    kind: str = "fact"
    usage_count: int = 0
    last_usage_at: str | None = None
    generated_at: str | None = None
    # plan-230-1144 M4.1: 三层化字段
    scope: str = "session"          # session / project / global
    project_id: int | None = None
    candidate: bool = False         # True=候选区（低置信，未注入 prompt，可检索）
    expires_at: str | None = None
    superseded_by: int | None = None


# ── 回滚 ──
class TurnSnapshotOut(BaseModel):
    """公开文件名而非内部检查点映射，兼容 v26 前后的同一个响应模型。"""

    id: int
    session_id: int
    turn_id: int
    user_message_id: int | None = None
    git_head: str | None = None
    file_list: list[str] | None = None
    new_files: list[str] | None = None
    rolled_back: bool = False
    created_at: str | None = None

    @field_validator("file_list", mode="before")
    @classmethod
    def _public_files(cls, value):
        if not isinstance(value, list):
            return value
        result = []
        for entry in value:
            if isinstance(entry, str):
                result.append(entry)
            elif isinstance(entry, dict):
                path = entry.get("path")
                if isinstance(path, str) and path:
                    result.append(path)
        return result


class RollbackResult(BaseModel):
    ok: bool
    turn_id: int
    rolled_back_msgs: int
    file_recovery: dict[str, Any]
    user_message: str | None = None  # restore_to_composer=True 时回填
    user_attachments: list[dict[str, Any]] | None = None  # restore_to_composer=True 时回填附件（图片等）
    user_refs: list[dict[str, Any]] | None = None  # plan-20261104-session-mentions：优先回填结构化引用


class RollbackPreviewFile(BaseModel):
    """回滚预览单文件：展示回滚前/后内容供用户审核。"""
    path: str
    action: str  # "restore"（恢复）/ "delete"（删除新建文件）
    conflict: bool = False  # True=存在用户手动改动冲突，回滚将跳过该文件
    reason: str | None = None
    before: str | None = None  # 回滚前（当前）文件内容
    after: str | None = None   # 回滚后文件内容


class RollbackAffected(BaseModel):
    """回滚连带影响统计（v12）：随回滚一并撤销的任务/消息数。"""
    tasks: int = 0
    messages: int = 0


class RollbackConflict(BaseModel):
    """回滚冲突（plan-20261017-goal12 项 3）：该文件与用户手动改动重叠，默认整体拒绝回滚。"""
    path: str
    reason: str


class RollbackPreviewOut(BaseModel):
    ok: bool
    turn_id: int
    files: list[RollbackPreviewFile]
    conflicts: list[RollbackConflict] = []
    affected: RollbackAffected = RollbackAffected()


class RevertFilesResult(BaseModel):
    """仅撤销单轮文件改动（plan-20261018-turn-changes）。

    成功时返回恢复/删除/跳过数量与涉及文件；失败路径实际以 HTTP 4xx 返回，
    code/reason 字段保留用于直接透传 service 结果，便于前端统一处理。
    """
    ok: bool
    turn_id: int | None = None
    # plan-20261026-round-changes：整轮撤销实际覆盖的轮次（基底轮 + 并入的续跑轮）
    turn_ids: list[int] = []
    restored: int = 0
    deleted: int = 0
    skipped: int = 0
    conflicts: list[RollbackConflict] = []
    files: list[str] = []
    code: str | None = None
    reason: str | None = None
    later_turn_ids: list[int] = []


class RevertLockOut(BaseModel):
    """撤销顺序锁：latest_turn_id 为当前唯一可撤销的轮次。"""
    latest_turn_id: int | None = None
    pending_turn_ids: list[int] = []


# ── 变更审核 ──
class FileChangeOut(BaseModel):
    """变更审核清单单文件：仅元数据（不含文件全文），reviewed 为后端持久化状态。"""
    path: str
    action: str  # "modified"（修改）/ "added"（新增）/ "deleted"（删除，文件已不在磁盘上）
    additions: int = 0  # 新增行数
    deletions: int = 0  # 删除行数
    reviewed: bool = False  # 后端持久化审核状态


class DiffLineOut(BaseModel):
    """行级 diff（服务端 SequenceMatcher 预计算，与 +N -M 徽标同源一致）。"""
    type: str  # "add" / "del" / "ctx"
    text: str
    old_no: int | None = None  # 变更前行号（1-based；add 行为 None）
    new_no: int | None = None  # 变更后行号（1-based；del 行为 None）


class FileDiffOut(BaseModel):
    """单文件变更 diff（按需拉取，大文件截断）。"""
    path: str
    before: str | None = None  # 写盘前内容（新建文件为 None）
    after: str | None = None   # 写盘后内容（single_edit）/ 当前磁盘内容（累积口径）
    truncated: bool = False    # 变更行数超限已截断
    reason: str | None = None  # 二进制/大文件说明（不展示文本 diff）
    lines: list[DiffLineOut] | None = None  # 行级 diff（优先于 before/after 本地 LCS）
    # plan-89-387: 行数统计与 lines 同源——卡片 +N -M 与展开内容据此对齐
    additions: int = 0
    deletions: int = 0
    # True = 按 call_key 命中的本次编辑口径；False = 整轮累积（老数据回退）
    single_edit: bool = False
    # plan-20261019-toolcard-v2：added / modified / deleted——前端据此区分「文件已被删除」
    # （删除后没有「当前内容」可看，审查面板不再提供它）
    action: str | None = None


class ReviewBatchBody(BaseModel):
    paths: list[str]
    reviewed: bool = True


# ── 审计 ──
class AuditLogOut(BaseModel):
    id: int
    session_id: int | None = None
    turn_id: int | None = None
    action: str
    detail: dict[str, Any] | None = None
    created_at: str | None = None
