export const agents = ["codex", "antigravity", "chatcoder"] as const;
export type Agent = (typeof agents)[number];
export type AccountProvider = "codex" | "antigravity";
export type CollabMode = "relay" | "parallel" | "orchestrated";
export type ResumeStrategy = "new_session_summary" | "resume_original";
export type RoleColor = "info" | "accent" | "success" | "warning" | "purple" | "neutral";

export type CollabRole = {
  id: number;
  key: string;
  name: string;
  description: string;
  responsibilities: string;
  system_prompt: string;
  color: RoleColor;
  can_plan: boolean;
  is_builtin: boolean;
  sort_order: number;
};

export type RolesConfig = {
  planner_agent?: Agent | "";
  role_owners?: Partial<Record<string, Agent>>;
  auto_review?: boolean;
  max_rework_rounds?: number;
};

export type QuotaBucket = {
  id: string;
  group: string;
  label: string;
  window: string;
  remaining_pct: number;
  used_pct: number;
  reset_at: string;
  reset_epoch?: number | null;
};

export type CollabAccount = {
  id: number;
  provider: AccountProvider;
  account_uid: string;
  label: string;
  email: string;
  plan_type: string;
  is_active: boolean;
  status: "ok" | "low" | "exhausted" | "unauthorized" | "error" | "unknown";
  min_remaining_pct: number | null;
  ordinary_allowed?: boolean | null;
  buckets: QuotaBucket[];
  credits?: Record<string, unknown> | null;
  error: string;
  quota_updated_at?: number | null;
  quota_stale?: boolean;
  quota_last_success_at?: number | null;
};

export type AccountLoginState = {
  login_id: string;
  provider: AccountProvider;
  method: string;
  status: "pending" | "completed" | "failed" | "cancelled";
  auth_url: string;
  verification_url: string;
  user_code: string;
  needs_code: boolean;
  error: string;
  account?: CollabAccount | null;
};

export type ResumePreview = {
  has_original_context: boolean;
  context_id: string;
  round_id: number | null;
  summary: string;
  resume_prompt: string;
};

export type CollabSessionCandidate = {
  kind: "chat" | "collaboration";
  id: number;
  title: string;
  project_id: number | null;
  project_name: string;
  archived: boolean;
  updated_at: string;
  summary_hint: string;
};

export type SessionRefItem = {
  kind: "chat" | "collaboration";
  id: number;
  title: string;
  project_name?: string;
};

export type OrchestratedStep = {
  id: string;
  title: string;
  role_key: string;
  role_name: string;
  role_color?: string;
  agent: Agent;
  instructions: string;
  depends_on: string[];
  acceptance?: string;
  status: "pending" | "running" | "done" | "failed" | "stopped" | "skipped";
  job_id: string;
};

export type RoundPlan = {
  planner: Agent;
  summary: string;
  fallback?: boolean;
  steps: OrchestratedStep[];
};
export const names: Record<Agent, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  chatcoder: "ChatCoder",
};
export const agentTagline: Record<Agent, string> = {
  codex: "OpenAI Codex CLI · 代码编辑与命令执行",
  antigravity: "Antigravity CLI · 深度推理与多步规划",
  chatcoder: "ChatCoder 内置引擎 · 项目规则与审批流",
};
export const effortLabel = (value: string) =>
  (
    ({
      none: "关闭",
      minimal: "极简",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "超高",
      max: "最大",
      auto: "自动",
      enabled: "开启",
      disabled: "关闭",
    }) as Record<string, string>
  )[value] ??
  (value || "默认");

export type Model = {
  id: string; name: string; efforts: string[]; default: string; window?: number;
  model_name?: string; provider_id?: number | null; provider_name?: string;
};
export type Source = { agent: Agent; models: Model[]; installed: boolean; error: string; path?: string };
export type Choice = { agent: Agent; model: string; effort: string; roles?: string[] };
export type Member = Choice & { name: string; window?: number; roles?: string[] };
export type ActiveAgentState = { agent: Agent; stage: string; tools: number };
export type Room = {
  id: number;
  title: string;
  project: number;
  members: Member[];
  contexts?: Partial<Record<Agent, string>>;
  updated: number;
  running: boolean;
  waiting: boolean;
  archived: boolean;
  pinned?: boolean;
  default_mode?: CollabMode;
  roles_config?: RolesConfig;
  active?: ActiveAgentState[];
  active_mode?: CollabMode | null;
  active_targets?: Agent[];
  queued?: number;
};
export type Status = "done" | "running" | "failed" | "stopped" | "queued";
export type ToolKind = "read" | "write" | "command" | "search" | "web" | "mcp" | "agent" | "other";
export type PlanStep = { step: string; status: "pending" | "in_progress" | "completed" };
export type Tool = {
  key: string;
  name: string;
  kind?: ToolKind;
  summary?: string;
  path?: string;
  args: string;
  output: string;
  diff?: string;
  diff_stats?: Array<{ path: string; additions: number; deletions: number }>;
  change_stat?: { path: string; additions: number; deletions: number };
  returncode?: number;
  exit_note?: string;
  state: Status;
  started: number;
  ended?: number;
};
export type JobFileChange = {
  path: string;
  action: "modified" | "added" | "deleted";
  additions?: number;
  deletions?: number;
  patch?: string;
};
/** plan-20261213-message-rails：本轮每个成员独立维护流顺序，工具结果在 tools 原位更新。 */
export type JobEvent =
  | { kind: "text" | "thinking"; text: string }
  | { kind: "tool"; index: number; key?: string };
export type AgentEnvelope = { id: string; text: string; sender?: string; recipient?: string };
export type Subagent = {
  id: string;
  parent_id?: string;
  title: string;
  description?: string;
  state: "running" | "requires_action" | "idle" | "unknown";
  stop_reason?: string;
  source?: "acp" | "stream-json";
  error?: string;
  started?: number;
  ended?: number;
  text?: string;
  thinking?: string;
  tools?: Tool[];
  timeline?: JobEvent[];
  messages?: AgentEnvelope[];
  files?: string[];
  plan?: PlanStep[];
};
export type Job = {
  job_id?: string;
  step_id?: string;
  step_title?: string;
  role_key?: string;
  role_name?: string;
  role_color?: string;
  quota_exceeded?: boolean;
  resume_rejected?: boolean;
  agent: Agent;
  model?: string;
  model_name?: string;
  effort?: string;
  state: Status;
  text: string;
  thinking?: string;
  stage: string;
  tools: Tool[];
  timeline?: JobEvent[];
  plan?: PlanStep[];
  subagents?: Subagent[];
  messages?: AgentEnvelope[];
  progress_version?: number;
  files?: string[];
  /** plan-20261213-collab-flow-overhaul：后端在成员完成态权威结算的文件变更清单。 */
  file_changes?: JobFileChange[];
  native_turn_id?: number;
  continued: boolean;
  context_id?: string;
  compacted?: boolean;
  error?: string;
  started?: number;
  ended?: number;
  input?: number;
  cached_input?: number;
  window?: number;
  output?: number;
  reasoning_output?: number;
  total_cached_input?: number;
  transport?: "acp" | "stream-json";
  total_input?: number;
  total_output?: number;
  estimated?: boolean;
};
export type Question = { question: string; options?: string[]; multiple?: boolean; allow_custom?: boolean };
export type Pending = {
  id: string;
  agent?: Agent;
  label: string;
  detail: { questions?: Question[]; [k: string]: unknown };
};
export type Round = {
  resources?: import("./inputResources").SharedResources | null;
  id: number;
  rev?: number;
  prompt: string;
  jobs: Job[];
  started: number;
  running: boolean;
  mode?: CollabMode;
  plan?: RoundPlan | null;
  pending?: Pending | null;
  pending_list?: Pending[];
  stopping?: boolean;
};
export type QueuedRound = {
  id: string;
  prompt: string;
  targets: Agent[];
  mode: CollabMode;
  resources?: import("./inputResources").SharedResources | null;
  created: number;
  flushing?: boolean;
};
export type Page = { more: boolean; rounds: Round[]; queue?: QueuedRound[] };
export type HandoffInfo = {
  handoff_rounds: number;
  handoff_max_chars: number;
  include_tools: boolean;
  system_prompt: string;
  contexts: Partial<Record<Agent, string>>;
  shared_rounds: Array<{
    id: number;
    prompt: string;
    mode: CollabMode;
    replies: Array<{ agent: Agent; text: string; files: string[]; tools_count: number }>;
  }>;
};
export type AttachedFileRef = { path: string; name: string };
export type CollabPrefs = {
  defaultMode: CollabMode;
  autoExpandTools: boolean;
  autoExpandThinking: boolean;
  showContextBar: boolean;
};

export const titleOf = (room: Room) =>
  room.title || (room.members.length === 1 ? "与 " + names[room.members[0].agent] + " 单聊" : "新协作会话");
export const statusLabel: Record<Status, string> = {
  queued: "排队中",
  running: "执行中",
  done: "已完成",
  stopped: "已停止",
  failed: "失败",
};

const LIVE_STAGE_LABELS: Record<string, string> = {
  正在连接: "正在连接",
  思考中: "思考中",
  回复中: "回复中",
  整理结果: "处理中",
  处理中: "处理中",
  压缩上下文: "压缩中",
  等待确认: "等待确认",
};

/** plan-20261213-collab-status-line：收敛运行时阶段文案，屏蔽底层工具名与原始执行命令。 */
export function liveStageText(stage?: string, awaiting = false): string {
  if (awaiting) return "等待确认";
  const raw = (stage || "").trim();
  if (!raw || raw === "执行中") return "处理中";
  return LIVE_STAGE_LABELS[raw] ?? "工作中";
}
export const modeLabel: Record<CollabMode, string> = {
  orchestrated: "规划编排",
  relay: "顺序接力",
  parallel: "并行对照",
};

export const jobKeyOf = (job: Job, index?: number): string =>
  job.job_id || (index != null ? `${job.agent}-${index}` : job.agent);

export const choiceFor = (agent: Agent, model: Model, effort?: string, roles?: string[]): Choice => ({
  agent,
  model: model.id,
  effort: effort && model.efforts.includes(effort) ? effort : model.default || "",
  ...(roles?.length ? { roles } : {}),
});

export function recipients(raw: string, members: Member[]) {
  const targets: Agent[] = [];
  const unknown: string[] = [];
  const stripped = raw
    .replace(/(^|[\s,，、])@([a-z][\w-]*)(?=$|[\s,，。:：、]|[\u3400-\u9fff])/gi, (_, space, name: string) => {
      const agent = members.find((m) => m.agent === name.toLowerCase())?.agent;
      if (!agent) unknown.push(name);
      else if (!targets.includes(agent)) targets.push(agent);
      return space;
    })
    .trim();
  const prompt = targets.length ? stripped.replace(/^[,，。:：、\s]+/, "") : stripped;
  if (/(^|\s)@$/.test(prompt)) unknown.push("请选择成员");
  return { targets, unknown, prompt };
}

export function mergeRounds(current: Round[], next: Round[]) {
  const byId = new Map(current.map((row) => [row.id, row]));
  for (const row of next) {
    const prev = byId.get(row.id);
    // plan-20261213-collab-flow-overhaul：同一运行中轮次若带单调版本号 rev，拒绝滞后的轮询快照覆盖新推送。
    if (prev && prev.running && row.running && typeof prev.rev === "number" && typeof row.rev === "number" && row.rev < prev.rev) {
      continue;
    }
    if (!prev || prev.running || !row.running) byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export function formatTokens(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function contextPercent(input?: number | null, window?: number | null): number | null {
  if (input == null || !window || window <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((input / window) * 100)));
}

export function contextTone(percent: number | null): "ok" | "warn" | "danger" {
  if (percent == null) return "ok";
  if (percent >= 90) return "danger";
  if (percent >= 72) return "warn";
  return "ok";
}

export function formatDuration(start?: number, end?: number, nowMs = Date.now()): string {
  if (!start) return "";
  const ms = Math.max(0, (end ?? nowMs) - start);
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}分${rem}秒` : `${min}分`;
}

export function relativeTime(ms: number, nowMs = Date.now()): string {
  const diff = Math.max(0, nowMs - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function buildPromptWithRefs(prompt: string, refs: AttachedFileRef[]): string {
  const clean = prompt.trim();
  if (!refs.length) return clean;
  const refLine = "引用文件：" + refs.map((r) => `@${r.path}`).join("、");
  return clean ? `${clean}\n\n${refLine}` : refLine;
}

export type SlashAction = "model" | "orchestrated" | "relay" | "parallel" | "reset" | "compare" | "review" | "export";

export const SLASH_COMMANDS: Array<{ cmd: SlashAction; label: string; desc: string }> = [
  { cmd: "model", label: "/model", desc: "切换当前会话成员的模型与思考深度" },
  { cmd: "orchestrated", label: "/orchestrated", desc: "切换为规划编排模式（规划者按角色拆解步骤并指派）" },
  { cmd: "relay", label: "/relay", desc: "切换为顺序接力模式（前序交接给后续）" },
  { cmd: "parallel", label: "/parallel", desc: "切换为并行对照模式（全员同时独立作答）" },
  { cmd: "compare", label: "/compare", desc: "插入「并行对比方案」模板" },
  { cmd: "review", label: "/review", desc: "插入「代码审查与改进」模板" },
  { cmd: "reset", label: "/reset", desc: "重置所有成员的上下文" },
  { cmd: "export", label: "/export", desc: "导出当前协作记录为 Markdown" },
];

/** plan-20261213-collab-v2：支持行首或空白后的 `/` 命令触发（含“正文 + 空格 + /”），按光标前片段匹配。 */
export function matchSlashCommands(draft: string, caret?: number): typeof SLASH_COMMANDS | null {
  const before = caret == null ? draft : draft.slice(0, caret);
  const m = before.match(/(?:^|\s)\/([^\s]*)$/);
  if (!m) return null;
  const q = m[1].toLowerCase();
  if (!q) return SLASH_COMMANDS;
  return SLASH_COMMANDS.filter(
    (item) => item.cmd.toLowerCase().includes(q) || item.desc.toLowerCase().includes(q),
  );
}

/** 仅移除光标前触发 `/` 或 `@` 菜单的片段，保留用户原有文字与光标位置。 */
export function stripInputToken(draft: string, pattern: RegExp, caret?: number): { text: string; caret: number } {
  const pos = caret == null ? draft.length : Math.max(0, Math.min(draft.length, caret));
  const before = draft.slice(0, pos).replace(pattern, (_m: string, ws?: string) => ws ?? "");
  return { text: before + draft.slice(pos), caret: before.length };
}

export function buildRoomMarkdownExport(room: Room, projectName: string, rounds: Round[]): string {
  const lines: string[] = [
    `# ${titleOf(room)}`,
    "",
    `- 项目：${projectName || `#${room.project}`}`,
    `- 成员：${room.members.map((m) => `${names[m.agent]}（${m.name} · ${effortLabel(m.effort)}）`).join(" / ")}`,
    `- 导出时间：${new Date().toLocaleString("zh-CN")}`,
    "",
  ];
  rounds.forEach((row, idx) => {
    const modeText = modeLabel[row.mode ?? "relay"] ?? "顺序接力";
    lines.push(
      `## 第 ${idx + 1} 轮 · ${modeText}（${new Date(row.started).toLocaleString("zh-CN")}）`,
      "",
      "### 任务",
      "",
      row.prompt,
      "",
    );
    for (const job of row.jobs) {
      const modelLabel = job.model_name ? ` · ${job.model_name}` : "";
      lines.push(`### ${names[job.agent]}${modelLabel}（${statusLabel[job.state]}）`, "");
      if (job.tools.length) {
        lines.push(
          `> 工具调用 ${job.tools.length} 次${job.files?.length ? ` · 涉及文件：${job.files.join("、")}` : ""}`,
          "",
        );
      }
      if (job.text) lines.push(job.text, "");
      if (job.error) lines.push(`> 错误：${job.error}`, "");
    }
  });
  return lines.join("\n");
}
