/**
 * chatcoder v2 前后端共享协议与类型定义（项目任务驱动架构）。
 * 与服务端 app/core/enums.py 保持一致，修改时需同步。
 */

// v2.1: WS 事件协议契约（seq / 断线补偿 / 穷举事件名）
export * from "./events";

// ── 枚举 ──

export enum MsgType {
  Text = "text",
  Thinking = "thinking",
  ToolCall = "tool_call",
  ToolResult = "tool_result",
  ToolGroup = "tool_group",
  Plan = "plan",
  Summary = "summary",
  Artifact = "artifact",
  Error = "error",
  System = "system",
}

export enum SenderType {
  User = "user",
  Agent = "agent",
  System = "system",
}

export enum TurnStatus {
  Running = "running",
  Completed = "completed",
  Failed = "failed",
  Cancelled = "cancelled",
  Interrupted = "interrupted",
  RolledBack = "rolled_back",
}

export enum TaskStatus {
  Pending = "pending",
  Running = "running",
  Done = "done",
  Failed = "failed",
  Cancelled = "cancelled",
}

export enum ModelSource {
  SystemDefault = "system_default",
  Byok = "byok",
}

export enum AgentKind {
  Main = "main",
  Sub = "sub",
}

export enum ApprovalPolicy {
  OnRequest = "on-request",
  Auto = "auto",
  Never = "never",
  Reject = "reject",
}

export enum SandboxMode {
  ReadOnly = "read-only",
  WorkspaceWrite = "workspace-write",
  DangerFullAccess = "danger-full-access",
}

export enum ExecPolicyDecision {
  Allow = "allow",
  Deny = "deny",
  Ask = "ask",
}

export enum HookEvent {
  PreToolUse = "pre_tool_use",
  PostToolUse = "post_tool_use",
  UserPromptSubmit = "user_prompt_submit",
  PermissionRequest = "permission_request",
  SessionStart = "session_start",
  SessionEnd = "session_end",
  TurnEnd = "turn_end",
  Compact = "compact",
}

export enum MemoryKind {
  Fact = "fact",
  Convention = "convention",
  Pitfall = "pitfall",
  Decision = "decision",
}

// ── 实体类型 ──

export interface ProjectOut {
  id: number;
  name: string;
  path: string;
  rules_docs: string[] | null;
  auto_scan_rules: boolean;
  pinned: boolean;
  archived: boolean;
  /** plan-282-1441（#5 工作树）：工作树作为独立工作区展示所需的标识 */
  is_worktree?: boolean;
  parent_project_id?: number | null;
  worktree_branch?: string | null;
  /** plan-20261009-ui U1：项目图标 key / 色板名称（空值 = 默认外观） */
  icon?: string | null;
  color?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** plan-282-1441（#5）：工作树（含 git 状态摘要）——GET /projects/{id}/worktrees */
export interface WorktreeOut {
  id: number;
  name: string;
  path: string;
  branch: string | null;
  parent_project_id: number | null;
  parent_path: string | null;
  /** 有未提交变更 */
  dirty: boolean;
  /** 相对主分支的领先/落后提交数 */
  ahead: number;
  behind: number;
  /** plan-20261019-git-multirepo：成员仓库（工作树组含多个；rel 为相对工作树目录的路径，根成员为空串） */
  repos?: WorktreeRepoOut[];
}

/** plan-20261019-git-multirepo：工作树里的一个成员仓库 */
export interface WorktreeRepoOut {
  rel: string;
  name: string;
  branch: string | null;
  dirty: boolean;
  ahead?: number;
  behind?: number;
  /** 源仓库目录（GET /projects/worktrees/{id}/repos 返回） */
  source?: string;
}

/** plan-282-1441（#5）：可用于创建工作树的仓库候选（项目根 + 子仓库）。
 *  典型用途：根目录是空仓库、真实代码在 clinic / clinicFrontEnd 两个子仓库。 */
export interface RepoCandidate {
  path: string;
  name: string;
  /** plan-20261019-git-multirepo：相对项目根的路径（根仓库为空串） */
  rel?: string;
  /** 是否为项目根仓库 */
  is_root: boolean;
  /** 是否已有提交（空仓库不能作为工作树起点） */
  has_commits: boolean;
  branch: string;
  dirty: boolean;
}

/** 合并差异文件 */
export interface WorktreeMergeFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  conflict: boolean;
  /** 自动三方合并后的内容（Git 真冲突时为 git diff3 标记内容） */
  merged?: string | null;
  /** 是否可自动合并（无需人工/AI 介入） */
  has_auto_merge?: boolean;
  /** plan-308-1542：相对 base 的改动侧，供 UI 精确提示"仅一侧改动，已自动采用" */
  change_side?: "ours" | "theirs" | "both" | "none";
  /** 判定/降级原因（如"git 无法处理，已采用来源侧"） */
  reason?: string;
  /** 是否为二进制文件（git 无法自动合并，需人工选侧） */
  binary?: boolean;
  /** 是否必须人工处理（二进制冲突等） */
  needs_manual?: boolean;
}

/** plan-308-1542 需求3-A：AI 自动合并的汇总报告（merge.progress 的 done 载荷） */
export interface MergeReportOut {
  total: number;
  /** 由 git 干净合入（含单侧改动） */
  git: number;
  /** AI 介入并解决 */
  ai: number;
  /** 待人工处理 */
  conflicted: number;
  failed: number;
  skipped: number;
  elapsed_ms: number;
  engine?: string;
  files: Array<{
    path: string;
    result: "git" | "ai" | "manual" | "failed" | "skipped";
    reason?: string;
    ms?: number;
  }>;
}

/** 合并方向：to_main=工作树→主工作区；from_main=主工作区→工作树 */
export type WorktreeMergeDirection = "to_main" | "from_main";

export interface WorktreeMergePreview {
  ok: boolean;
  direction?: WorktreeMergeDirection;
  base_branch: string;
  branch: string;
  files: WorktreeMergeFile[];
  has_conflict: boolean;
  /** 来源侧是否存在未提交改动 */
  source_dirty?: boolean;
  /** 目标侧是否存在未提交改动 */
  target_dirty?: boolean;
  /** plan-308-1542：实际使用的合并引擎（git=git 原生；fallback=旧版 git 降级） */
  engine?: "git" | "fallback" | string;
}

/** plan-282-1441（#7）：数据库连接（密码不回传，只有 has_password） */
export interface DbConnectionOut {
  id: number;
  project_id: number;
  name: string;
  kind: "mysql" | "postgresql" | "sqlserver" | string;
  host: string;
  port: number;
  database: string | null;
  username: string | null;
  has_password: boolean;
  params: Record<string, unknown>;
  is_active: boolean;
}

/** plan-282-1441（#7）：数据库权限策略（服务端强制门控的真值源） */
export interface DbPolicyOut {
  project_id: number;
  allow_read: boolean;
  allow_write: boolean;
  allow_ddl: boolean;
  require_approval: boolean;
  row_limit: number;
  timeout_s: number;
}

/** plan-282-1441（#6）：插件市场条目（内置目录 + 已安装标注） */export interface PluginMarketItem {
  name: string;
  displayName: string;
  description: string;
  descriptionZh: string;
  category: string;
  tags: string[];
  author: string;
  version: string;
  /** 安装来源：本地目录 / git 地址（内置目录条目可能有值，供"从该来源安装"） */
  source?: string;
  featured?: boolean;
  installed?: boolean;
  enabled?: boolean;
  /** 已安装条目附带的信息 */
  keywords?: string[];
  marketplaceName?: string;
  logo?: string;
  skillsDir?: string;
  path?: string;
  installedAt?: string | null;
  /** plan-282-1441：真实扫描到的插件——贡献技能数与技能名（市场卡片展示用） */
  skillCount?: number;
  skills?: string[];
  /** 是否提供 MCP 连接器（插件的 .mcp.json） */
  hasMcp?: boolean;
}

export interface SessionOut {
  fork_info?: { version: number; source_session_id: number; source_created_at?: string; source_turn_id: number | null; copied_turns: number; created_at: string; excluded_incomplete: boolean; warnings: string[]; last_message_id: number } | null;
  id: number;
  project_id: number | null;
  title: string | null;
  model_id: number | null;
  status: string; // active / archived
  pinned: boolean;
  /** v7: 置顶时间——前端"后置顶在上"排序依据 */
  pinned_at?: string | null;
  /** plan-20261009-ui U2：创建时间（首页用量热力图按创建日统计会话数） */
  created_at?: string | null;
  // plan-230-1144 M2: 模式外置为可配置数据，自定义模式名是任意字符串。
  // plan-75-332: 语义改为**执行模式**——内置 3 值（agent/plan/readonly）；
  // 旧值 default / accept_edits 由后端归一化为 agent。
  permission_mode?: string;
  // plan-75-332: 权限模式（与执行模式正交）——ask 询问审批 / auto 自动审批 / full 完全访问
  approval_mode?: string;
  /** 会话级思考深度（null/缺省 = 该会话尚未设置，前端按回退链取默认档位）。
   *  按会话隔离持久化：切会话、重启、换设备都保持各会话自己的档位。 */
  reasoning_effort?: string | null;
  fork_parent_id: number | null;
  /** 侧边会话（子会话）所属主会话 id；普通会话为 null。子会话不进入会话列表。 */
  side_parent_id?: number | null;
  /** plan-156-620：挂靠会话种类——side 右侧侧边对话 / sub 左栏执行子会话；主会话为 null。 */
  side_kind?: "side" | "sub" | null;
  worktree_path: string | null;
  has_running?: boolean;
  /** 会话有后台执行中的工作流（程序 running）：与 has_running 并列，工作流在跑时本会话可能已没有运行中的 turn */
  workflow_running?: boolean;
  has_interrupted_turn?: boolean;
  /** plan-522-2209：该会话有停在「计划待确认」的 turn（awaiting_confirmation 已落库，重启后仍在）。
   *  侧栏等待图标要跨会话展示，前端 turns 只覆盖当前会话，因此由后端提供。 */
  plan_awaiting?: boolean;
  /** plan-522-2209：计划待确认的 turn id（最早一条），供等待态定位到具体方案 */
  plan_awaiting_turn_id?: number | null;
  /** 侧栏工作流标记：attention（待你决定）/ paused / running / draft；无进行中的工作流时为空 */
  workflow_state?: "attention" | "paused" | "running" | "draft" | null;
  last_activity_at?: string | null;
  /** 运行中 turn 的开始时间——侧栏「执行中任务」稳定排序键（运行期间不变，避免上下跳动） */
  running_started_at?: string | null;
  /** plan-671: 目标模式状态（前端恢复目标胶囊） */
  goal_text?: string | null;
  goal_status?: "none" | "active" | "completed" | "cancelled";
  goal_turns_used?: number;
}

/** plan-671: 目标模式（对齐 zcode goal-continuation）。 */
export interface GoalOut {
  text: string | null;
  status: "none" | "active" | "completed" | "cancelled";
  turns_used: number;
  max_turns: number;
  created_at: string | null;
}

/** v30.1: 压缩块索引（AI/前端定位压缩前会话的索引条目）。 */
export interface CompactionIndexOut {
  index: number | null;
  compaction_id: string | null;
  summary_message_id: number | null;
  shadowed_ids: number[];
  shadowed_tokens: number;
  saved_tokens: number;
  trigger: string;
  created_at: string | null;
  summary_preview: string;
}

export interface TurnOut {
  /** 只有显式请求且服务端能证明没有写盘记录时为 false；未知不可视为没有变更。 */
  has_write_records?: boolean | null;
  inherited?: boolean;
  id: number;
  session_id: number;
  user_message_id: number | null;
  status: string;
  summary: string | null;
  token_usage: number;
  started_at: string | null;
  completed_at: string | null;
  /** plan-644: 本 turn 产出的方案文档路径（相对工作区；null = 与计划流程无关） */
  plan_doc_path?: string | null;
  /** plan-644: 计划生命周期（proposed/confirmed/done/cancelled/superseded） */
  plan_status?: string | null;
}

export interface AgentOut {
  id: number;
  kind: string; // main / sub
  name: string;
  model_id: number | null;
  session_id: number | null;
  turn_id: number | null;
  parent_agent_id: number | null;
  status: string;
}

export interface MessageOut {
  id: number;
  session_id: number;
  turn_id: number | null;
  thread_id: number | null;
  sender_type: string;
  sender_id: number | null;
  msg_type: string;
  content: Record<string, unknown>;
  token_usage?: number;
  created_at: string | null;
}

export interface TaskOut {
  id: number;
  session_id: number;
  turn_id: number | null;
  parent_task_id: number | null;
  kind?: string;
  depends_on?: number[] | null;
  estimate?: number | null;
  is_hidden?: boolean;
  title: string;
  description: string | null;
  acceptance_criteria: string | null;
  agent_id: number | null;
  /** plan-156-619 S6：该步骤由哪个子会话执行（sessions.id）；null/undefined = 主代理自己执行。
   *  进程行据此显示「子会话」chip，点击可跳转到对应子会话。 */
  subsession_id?: number | null;
  status: string;
  priority: number;
  artifact_ids: number[] | null;
  note?: string;
}

export interface ArtifactOut {
  id: number;
  task_id: number | null;
  type: string | null;
  title: string | null;
  storage_ref: string | null;
  summary: string | null;
  files: string[] | null;
}

/** 错过策略：skip=错过即跳过只等下一次；run_once=重启后补跑一次 */
export type ScheduledMissedPolicy = "skip" | "run_once";
/** 最近一次执行结果（由 scheduler_loop 回写） */
export type ScheduledRunStatus = "triggered" | "ok" | "failed" | "skipped" | "cancelled" | "orphaned";

export interface ScheduledTaskOut {
  id: number;
  session_id: number;
  name: string;
  cron: string;
  prompt: string;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  // plan-230-1144 M1.1：调度器落地后的执行状态
  last_status: ScheduledRunStatus | null;
  last_error: string | null;
  missed_policy: ScheduledMissedPolicy;
}

/** cron 实时校验结果（GET /scheduled-tasks/meta/validate） */
export interface CronValidateOut {
  valid: boolean;
  error?: string;
  next_run_at?: string | null;
  never_fires?: boolean;
  fields?: {
    minutes: number[];
    hours: number[];
    days_of_month: number[];
    months: number[];
    days_of_week: number[];
  };
}

export interface ConfigProfileOut {
  id: number;
  name: string;
  scope: string;
  project_id: number | null;
  data: Record<string, unknown>;
  is_active: boolean;
}

export interface ExecPolicyRuleOut {
  id: number;
  session_id: number | null;
  command_pattern: string;
  decision: string;
  justification: string | null;
  /** 工具级规则：非空 = 作用于工具本身（command_pattern 存 "(tool)xxx"） */
  tool_name: string | null;
}

export interface HookConfigOut {
  id: number;
  event: string;
  command: string;
  matcher: string | null;
  enabled: boolean;
  /** S12（plan-41-197）：动作类型——command=执行脚本 / prompt=向 AI 注入提示词 */
  hook_type?: "command" | "prompt";
  /** 提示词型钩子的注入文本 */
  prompt?: string | null;
}

export interface MemoryEntryOut {
  id: number;
  /** 来源会话；project/global 记忆在来源会话删除后为 null（plan-537-2256） */
  session_id: number | null;
  turn_id: number | null;
  text: string;
  kind: string;
  usage_count: number;
  last_usage_at: string | null;
  generated_at: string | null;
  // plan-230-1144 M4.1: 三层化字段
  scope?: "session" | "project" | "global" | string;
  project_id?: number | null;
  /** 候选区（低置信，未注入 prompt，可被检索） */
  candidate?: boolean;
  expires_at?: string | null;
  superseded_by?: number | null;
}

export interface ModelOut {
  id: number;
  name: string;
  provider: string | null;
  provider_id: number | null;
  provider_name: string | null;
  base_url: string | null;
  api_format: string;
  context_window: number | null;
  is_multimodal: boolean;
  is_active: boolean;
  source_type: string;
  has_api_key: boolean;
  reasoning_efforts: string[];
  /** plan-248-1258 M2.4: 所属供应商启用状态（false 时输入框选择器过滤该模型） */
  provider_active?: boolean;
  /** plan-89-386: 所属供应商排序位（全局模型选择器按设置页供应商顺序展示） */
  provider_sort_order?: number;
  // trae 供应商扩展（源自 trae_meta）
  trae_max_context?: number | null;        // max 档上下文（如 1000000 = 1M）
  trae_consumption_rate?: number | null;   // 积分消耗倍率（max 档更快）
  trae_available?: boolean;                // TRAE 客户端实际可用
  trae_thinking?: boolean;                 // 支持思考档位
}

export interface ProviderOut {
  ta3_alt_base_urls?: string[];
  ta3_resolved_base_url?: string | null;
  id: number;
  name: string;
  base_url: string | null;
  api_format: string;
  is_active: boolean;
  has_api_key: boolean;
  model_count: number;
  // v23: ta3 供应商登录态
  auth_status?: string | null;
  account_label?: string | null;
  created_at: string | null;
  /** plan-248-1258 M2.3: 供应商级代理（inherit/global/custom/direct） */
  proxy_mode?: string;
  proxy_url?: string | null;
  /** plan-248-1258 M2.2: 凭据统计（多 Key/多账号） */
  credential_count?: number;
  active_credential_count?: number;
  /** plan-271-1364: 凭据取用策略（sticky=粘性优先 | round_robin=按优先级轮转） */
  credential_strategy?: string;
  /** plan-41-225: 供应商排序位（模型页左列拖拽排序依据） */
  sort_order?: number;
}

/** plan-248-1258 M2.2: 供应商凭据（多 API Key / 多登录账号） */
export interface ProviderCredentialOut {
  id: number;
  provider_id: number;
  label: string | null;
  has_api_key: boolean;
  api_key_preview: string | null;
  token_ref: string | null;
  priority: number;
  is_active: boolean;
  /** ok | cooldown | error | disabled */
  status: string;
  last_error: string | null;
  cooldown_until: string | null;
  last_ok_at: string | null;
  /** workbuddy 等账号积分余额缓存 */
  credits: number | null;
  extra: Record<string, unknown> | null;
  /** plan-20261020-retry-cred-perf：当前会被优先取用的凭据（「当前使用」徽标） */
  preferred?: boolean;
  /** 处于失败暂缓窗口内（「暂缓使用」，窗口到期自动恢复） */
  demoted?: boolean;
}

export interface ScannedModel {
  id: string;
  context_window: number | null;
  owned_by: string | null;
}

export * from "./history";

// ── WebSocket 事件 ──

/* ServerWsEvent 以 events.ts 为唯一定义（经 export * 导出），此处不再重复声明 */

/** 客户端 → 服务端 */
export type ClientWsEvent =
  | { event: "approval.response"; payload: { approval_id: string; approved: boolean } }
  | { event: "terminal.input"; payload: { id: string; data: string } }
  | { event: "browser.command"; payload: { id: string; cmd: string; payload: Record<string, unknown> } }
  | { event: "cancel"; payload: { turn_id: number } };
