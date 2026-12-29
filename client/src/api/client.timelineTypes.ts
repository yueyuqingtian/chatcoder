import type { MessageOut } from "@chatcoder/shared";
import { type ComposerRefOut } from "./client.workspaceTypes";

/** plan-152-704: 全软件 token 用量统计（/api/usage/stats） */
export interface UsageStatsOut {
  total: {
    prompt: number; completion: number; reasoning: number; cached: number;
    total: number; calls: number;
  };
  /** plan-308-1542 需求6：区间内出现过的供应商（下拉框选项） */
  providers?: string[];
  /** 当前筛选的供应商（null = 全部） */
  provider?: string | null;
  by_model: Array<{
    key: string; model: string; provider_name: string; display_name: string;
    prompt: number; completion: number; reasoning: number; cached: number;
    calls: number; total: number;
  }>;
  daily: Array<{ date: string; tokens: number; calls: number }>;
  daily_by_model: Array<{ date: string; key: string; display_name: string; tokens: number }>;
  /** plan-20261022-release-ci：区间起止（本地日期，闭区间；旧后端无此字段） */
  range?: { start: string; end: string };
  /** 单日区间的 24 小时汇总（多日区间为空数组；旧后端无此字段） */
  hourly?: Array<{ hour: number; tokens: number; calls: number }>;
  hourly_by_model?: Array<{ hour: number; key: string; display_name: string; tokens: number }>;
  daily_all: Array<{ date: string; tokens: number }>;
  peak_tokens: number;
  streak_current: number;
  streak_longest: number;
  /** plan-20261021-usage-update：区间内平均首字 / 平均速度（旧后端无此字段） */
  perf?: UsagePerfSummary;
}

export interface UsagePerfSummary {
  avg_first_token_ms: number | null;
  avg_speed: number | null;
  /** 参与平均速度的实测调用数（输出 ≥ 100 token） */
  speed_calls: number;
}

/** plan-20261021-usage-update：/api/usage/records 的一行（一次模型调用） */
export interface UsageRecordItem {
  id: number;
  /** UTC 时间，带 Z；前端按本地时区格式化 */
  time: string | null;
  provider: string;
  model: string;
  /** 账号 / Key 备注名（OAuth 账号名、自定义备注；可能为空） */
  account: string;
  /** 掩码后的 Key（如 sk-a••••9f2a；OAuth 账号为空） */
  account_hint: string;
  prompt: number;
  cached: number;
  completion: number;
  reasoning: number;
  /** 请求发起 → 首个输出帧（毫秒）；历史记录为 null */
  first_token_ms: number | null;
  /** 首个输出帧 → 结束（毫秒）；历史记录为 null */
  gen_ms: number | null;
  /** 估算行：按会话时间戳估算的整次请求耗时（毫秒，含等首字） */
  est_ms: number | null;
  /** 输出速度 token/s；不满足口径（输出太少 / 无耗时）为 null */
  speed: number | null;
  /** true = 按会话时间戳估算（前端以 ≈ 标注） */
  estimated: boolean;
  session_id: number | null;
}

export interface UsageRecordsOut {
  total: number;
  page: number;
  page_size: number;
  pages: number;
  provider: string | null;
  /** 整个筛选结果（不止当前页）的平均首字 / 平均速度 */
  summary: UsagePerfSummary;
  items: UsageRecordItem[];
}

/* ── 工作流（设计 §5.9）：程序快照与操作 ── */
/** 并发池占用（服务端 scheduler.snapshot）：limit 为 0 表示不限 */
export interface WorkflowPoolOut {
  global: { in_use: number; limit: number };
  session: { limit: number; in_use: Record<string, number> };
  queued: number;
  /** 跨会话的工作流计数（设置页概览）：运行中（含等待决定）与已暂停 */
  programs?: { running: number; paused: number };
}

/** 工作流模板：内置预设（只读）与用户模板（可改名、停用、删除） */
export interface WorkflowTemplateOut {
  key: string;
  name: string;
  description: string;
  source: "preset" | "user";
  enabled: boolean;
  plan: Record<string, unknown>;
  updated_at?: string | null;
}

/** 续跑前的工作区报告（设计 §6.6） */
export interface WorkflowDriftOut {
  files: string[];
  head: { from: string | null; to: string | null } | null;
}

/** 单个改动文件的差异：diff 为空时 reason 说明原因 */
export interface WorkflowDriftDiffOut {
  path: string;
  status: "added" | "modified" | "deleted";
  diff: string | null;
  reason: string | null;
}

/** 节点的一次尝试（设计 §7.6 尝试历史） */
export interface WorkflowAttemptOut {
  attempt_no: number;
  mode: "fresh" | "checkpoint" | "rework" | "repair" | string;
  status: string;
  reason: string | null;
  started_at: string | null;
  ended_at: string | null;
}

/* 字段与服务端 store._run_dict / _node_dict 一一对应：服务端新增字段时这里同步补齐 */
export type WorkflowRunStatus =
  | "draft" | "running" | "waiting_human" | "paused" | "succeeded" | "failed" | "cancelled";

export interface WorkflowRunOut {
  id: number;
  session_id: number;
  parent_run_id: number | null;
  kind: string;
  package_key: string | null;
  title: string;
  goal: string;
  rationale: string;
  based_on: string | null;
  status: WorkflowRunStatus | string;
  pause_kind: string | null;
  pause_reason: string | null;
  /** 结束原因：user（用户取消）/ adjusted（已按新的要求调整，由新计划替代） */
  closed_reason?: string | null;
  paused_at: string | null;
  resume_count: number;
  rework_total: number;
  token_used: number;
  token_budget: number;
  workspace: string;
  isolation: string;
  /** 计划图（plan_workflow 规范化结果）：flows[].key / title / depends_on / nodes */
  graph: Record<string, unknown> | null;
  plan_rev: number;
  origin_turn_id: number | null;
  last_turn_id: number | null;
  /** 程序内事件序号（非会话级 seq） */
  last_seq: number;
  /** 步骤完成情况：仅列表摘要携带（快照接口由节点直接推导） */
  progress?: { done: number; total: number };
  started_at: string | null;
  updated_at: string | null;
  finished_at: string | null;
  error: Record<string, unknown> | null;
}

/** Native review result for readback only. Never a Gate ticket or workflow prompt input. */
export interface WorkflowReviewObservation {
  disposition: "observation_only";
  decision: "pass" | "rework" | "escalate" | "unparsed";
  summary: string;
  issues: Array<{severity:"blocker"|"major"|"minor"; file:string; line:number|null; problem:string; fix_hint:string}>;
}

export interface WorkflowNodeOut {
  review_observation?: WorkflowReviewObservation;
  id: number;
  run_id: number;
  key: string;
  title: string;
  kind: string;
  role: string | null;
  task: string;
  inputs: string[];
  acceptance: string[];
  write_scope: string[];
  commands: string[];
  rework_to: string | null;
  max_rework: number | null;
  question: string | null;
  status: string;
  reason: string | null;
  attempt_no: number;
  rework_round: number;
  output: Record<string, unknown> | null;
  verdict: Record<string, unknown> | null;
  checks: Array<Record<string, unknown>> | null;
  agent_id: number | null;
  next_retry_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  error: Record<string, unknown> | null;
  pending: Record<string, unknown> | null;
  /** 冲突闸门载荷：基线 / 当前 / 待写入三栏数据（仅写入冲突时存在） */
  conflict: Record<string, unknown> | null;
  token_used: number;
}

export interface WorkflowFlowOut {
  run: WorkflowRunOut;
  nodes: WorkflowNodeOut[];
}

export interface WorkflowProgramOut {
  run: WorkflowRunOut;
  flows: WorkflowFlowOut[];
}

/** 子代理面板的工作流节点头：节点、所属子工作流与程序、最近一次尝试的模式、评估结论与产出摘要 */
export interface WorkflowNodeBrief {
  review_observation?: WorkflowReviewObservation;
  node_id: number;
  node_key: string;
  node_title: string;
  kind: string;
  status: string;
  attempt_no: number;
  rework_round: number;
  mode: string;
  verdict: string;
  summary: string;
  flow_key: string;
  flow_title: string;
  program_id: number | null;
  program_title: string;
  /** 产出明细（按节点类型）：explore → plan；execute → verification；review → issues */
  detail: {
    plan?: string[];
    verification?: string[];
    issues?: Array<{ severity: string; file: string; line: number | null; problem: string; fix_hint: string }>;
  };
}

export interface WorkflowEventOut {
  seq: number;
  type: string;
  node_key: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

/** plan-156-619 S10：后续任务建议（消息流底部卡片的数据契约）。 */
export interface TaskSuggestionOut {
  id: number;
  session_id: number;
  turn_id: number | null;
  title: string;
  summary: string;
  steps: string[];
  /** plan-549-2281：建议执行时使用的执行模式（在主会话里开新一轮） */
  mode: string;
  rationale?: string;
}

/** Git 面板数据（plan-20261017-goal12 项 5）。 */
export interface GitFileEntry { path: string; code: string; old_path: string | null }

export interface GitStatusOut {
  root: string;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  oid: string | null;
  state: "normal" | "merging" | "rebasing";
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
  conflicts: GitFileEntry[];
  clean: boolean;
  /** plan-20261019-git-multirepo：/git/status-all 汇总的各仓库信息（普通 /git/status 不返回） */
  repos?: Array<{ rel: string; branch: string | null; clean: boolean }>;
}

export interface GitDiffOut { path: string; text: string; truncated: boolean; binary: boolean; new: boolean }

/** 提交上的引用装饰（分支 / 远端分支 / 标签 / HEAD），历史行上以小标签展示。 */
export interface GitRefOut { name: string; kind: "head" | "branch" | "remote" | "tag" }

export interface GitLogEntry {
  sha: string; short: string; author: string; date: string; subject: string;
  parents: string[]; refs: GitRefOut[];
}

export interface GitCommitFileOut {
  path: string;
  /** 变更类型首字母：A 新增 / M 修改 / D 删除 / T 类型变更 */
  code: string;
  additions: number | null;
  deletions: number | null;
}

export interface GitCommitDetailOut {
  sha: string; short: string; author: string; email: string; date: string;
  subject: string; message: string; parents: string[]; merge: boolean;
  files: GitCommitFileOut[]; additions: number; deletions: number;
}

export interface GitBranchesOut {
  local: Array<{ name: string; current: boolean; upstream: string | null; date: string }>;
  remote: Array<{ name: string; date: string }>;
}

/** plan-20261019-toolcard-v2：工具卡 Git 栏的一个仓库摘要——分支 / 领先落后 / 未提交改动文件数与增删行数 */
export interface GitCardRepoOut {
  rel: string;
  name: string;
  branch: string | null;
  detached: boolean;
  oid: string | null;
  ahead: number;
  behind: number;
  /** 未提交改动的文件数（已暂存 + 未暂存 + 未跟踪 + 冲突，同一文件只算一次） */
  files: number;
  /** 未提交改动新增行数（已暂存 + 未暂存相对 HEAD，加未跟踪文本文件的行数） */
  additions: number;
  deletions: number;
}

export interface GitDiffStatOut {
  additions: number;
  deletions: number;
  files: number;
  repos: GitCardRepoOut[];
}

/** plan-20261019-git-multirepo：项目内的一个仓库（根仓库 rel 为空串） */
export interface GitRepoOut {
  rel: string;
  name: string;
  path: string;
  is_root: boolean;
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  /** 未提交改动的文件数（含未跟踪） */
  changes: number;
}

/** plan-20261019-git-multirepo：Git 接口的作用对象——哪个仓库（相对项目根）、哪个会话（会话工作树优先） */
export interface GitScope {
  repo?: string; sessionId?: number | null;
  /** 仅用于只读传输层；gitBody/gitQs 不会把控制参数写入请求对象。 */
  freshness?: "refresh"; signal?: AbortSignal;
}

export interface GitStashEntry {
  ref: string;
  index: number;
  message: string;
  date: string;
  sha: string;
  branch: string | null;
}

export interface GitStashShowFile {
  path: string;
  code: string;
  additions: number | null;
  deletions: number | null;
}

export interface GitStashShowOut {
  ref: string;
  index: number;
  stat: string;
  patch?: string;
  truncated?: boolean;
  files: GitStashShowFile[];
  additions: number;
  deletions: number;
}

export interface BrowserBookmarkOut {
  id: number;
  title: string;
  url: string;
  folder: string;
  favicon_url: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface BrowserHistoryOut {
  id: number;
  url: string;
  title: string;
  favicon_url: string | null;
  visit_count: number;
  last_visited_at: string;
}

/** plan-20261026-round-changes：整组续跑轮的查询参数。
 *  只传**额外轮**（本轮结束后由后台事件唤醒的续跑轮），基底轮走 URL 里的 turn_id；
 *  后端会校验「同会话 + 比基底轮更晚 + 触发消息带续跑标记」，不合规的轮次直接丢弃。 */
function turnIdsQs(extraTurnIds?: readonly number[]): string {
  const ids = (extraTurnIds ?? []).filter((id) => Number.isInteger(id) && id > 0);
  return ids.length > 0 ? `turn_ids=${ids.join(",")}` : "";
}

export interface MessagePage {
  items: MessageOut[];
  context: MessageOut[];
  before_id: number | null;
  after_id: number | null;
  has_before: boolean;
  has_after: boolean;
  revision: number;
  boundary_turn_ids: number[];
}

export interface MessageSearch {
  items: Array<{ id: number; turn_id: number | null; snippet: string }>;
  has_more: boolean;
  before_id: number | null;
}

export interface OutlineAttachment {
  file_id: string;
  filename: string;
  url: string;
  size: number;
  mime_type: string;
  type: string;
}

export interface OutlineRef {
  kind: ComposerRefOut["kind"];
  value: string;
  label: string;
  project_label?: string;
}

export interface SessionOutlineItem {
  message_id: number;
  turn_id: number | null;
  created_at: string | null;
  text: string;
  attachments: OutlineAttachment[];
  refs: OutlineRef[];
}

export interface SessionOutline {
  items: SessionOutlineItem[];
  revision: number;
}

export { turnIdsQs };
