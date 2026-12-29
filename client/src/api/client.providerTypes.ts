/** v3.0 (plan-88): 工具级规则候选清单项（PolicyPanel 工具下拉数据源） */
export interface ExecPolicyToolInfo {
  name: string;
  risk_level: string;
  description: string;
  /** plan-20261019-policy-search：工具类别（core / subagent / mcp），权限模式白名单按类分组 */
  group?: string;
}

/** plan-334-1661: 电脑操控操作路线（应用 + 意图 → 通用原则） */
/** plan-20261018-operator-boost：路线类型——desktop 桌面应用（电脑操控）/ browser 网页（内置浏览器） */
export type RecipeScope = "desktop" | "browser";

export interface DesktopRecipe {
  id: number;
  scope?: RecipeScope;
  app_name: string;
  intent: string;
  /** 通用原则：跨界面版本仍成立的操作知识，是复用时的核心依据 */
  principle: string;
  pitfalls: string;
  steps: Array<Record<string, unknown>>;
  usage_count: number;
  last_used_at: string | null;
  /** agent = AI 沉淀；user = 用户手写或编辑过 */
  source: string;
  created_at: string | null;
  updated_at: string | null;
}

/** plan-334-1661: 电脑操控内核状态 */
export interface DesktopStatus {
  core_found: boolean;
  core_path: string;
  running: boolean;
  info: Record<string, unknown>;
}

/** v2.2 (对齐 zcode 3.13): 子代理类型 */
export type SubagentExecutionMode = "readonly" | "agent";

export interface SubagentProfileOut {
  id: number;
  name: string;
  display_name: string;
  description: string | null;
  model_id: number | null;
  reasoning_effort: string | null;
  execution_mode: SubagentExecutionMode;
  is_active: boolean;
  builtin: boolean;
  revision: number;
}

export interface SubagentProfileDetail extends SubagentProfileOut {
  system_prompt: string | null;
  default_prompt: string;
  runtime_rules: string;
  preview: { standard: string; ta3: string };
}

export interface SubagentProfileInput {
  name?: string;
  description?: string | null;
  model_id?: number | null;
  reasoning_effort?: string | null;
  execution_mode?: SubagentExecutionMode;
  is_active?: boolean;
  system_prompt?: string | null;
  revision?: number;
  reset?: "prompt" | "all";
}

/** plan-270-1358: ta3 额度与用量（字段对齐 Ta+3 quotaService / quotaView 投影）。 */
export interface Ta3QuotaWindowOut {
  /** 枚举：DAILY / WEEKLY / MONTHLY */
  window?: string;
  key?: string;
  /** 中文展示名（仅渲染） */
  label?: string;
  /** null = 该窗口不限额度（不画进度条） */
  percentUsed?: number | null;
  windowStartEpochSeconds?: number;
  resetEpochSeconds?: number;
  canOverdraft?: boolean;
  /** v46: 服务端权威判定「当前窗口是否可重置」（实测周窗未用尽时返回 false） */
  canReset?: boolean;
  selfResetEnabled?: boolean;
  selfResetUsed?: number;
  selfResetMax?: number | null;
  selfResetRemain?: number | null;
  selfResetHint?: string;
  resetPending?: boolean;
}

export interface Ta3QuotaOut {
  userId?: string;
  plan?: { planName?: string; endEpochSeconds?: number | null } | null;
  concurrency?: { limit?: number | null } | null;
  serverTimeEpochSeconds?: number;
  windows?: Ta3QuotaWindowOut[];
}

export interface Ta3QuotaTrendPointOut {
  date?: string;
  requestCount?: number;
  tokenCount?: number;
  inputTokenCount?: number;
  outputTokenCount?: number;
  cacheTokenCount?: number;
  reasoningTokenCount?: number;
  avgResponseTime?: number | null;
}

export interface Ta3QuotaTrendOut {
  period?: string;
  startDate?: string;
  endDate?: string;
  points?: Ta3QuotaTrendPointOut[];
}

export interface Ta3ModelStatusModelOut {
  model?: string;
  displayName?: string;
  protocols?: string[];
  rate?: { currentMultiplier?: number | null; tier?: string; nextMultiplier?: number | null; nextChangeAt?: string; nextTier?: string } | null;
  load?: { grade?: string; reasons?: string[]; latencyP50Ms?: number | null; requestsLastHour?: number | null } | null;
  prices?: { currency?: string; inputPerMtok?: number | null; outputPerMtok?: number | null } | null;
  /** off_peak_cheaper / busy_defer / unavailable */
  hint?: string;
}

export interface Ta3ModelStatusOut {
  generatedAt?: string;
  cacheSeconds?: number | null;
  models?: Ta3ModelStatusModelOut[];
}

export interface Ta3QuotaActionResult {
  status?: string;
  message?: string;
  [k: string]: unknown;
}

/** v26: kiro 剩余积分额度明细（GetUsageLimits 规范化视图）。 */
export interface KiroQuotaBreakdownOut {
  type?: string;
  used?: number;
  limit?: number;
  remaining?: number;
}

/** v26: kiro 剩余积分（服务端 normalize_usage 输出）。 */
export interface KiroQuotaOut {
  available?: boolean;
  used?: number;
  limit?: number;
  remaining?: number;
  /** 下一次额度重置时刻（ISO 字符串） */
  reset_at?: string | null;
  unit?: string;
  account?: string;
  breakdown?: KiroQuotaBreakdownOut[];
  raw?: Record<string, unknown>;
}

/** antigravity 配额：单个额度桶（一组模型共享一条周限额 + 一条 5 小时限额）。 */
export interface AntigravityQuotaBucketOut {
  bucket_id?: string;
  display_name?: string;
  /** weekly | 5h */
  window?: string;
  /** 下一次重置时刻（ISO 字符串） */
  reset_time?: string | null;
  /** 网关给的补充说明（可能为空） */
  description?: string | null;
  /** 剩余百分比 0-100；null = 网关没给（不是 0） */
  remaining_percent?: number | null;
}

/** antigravity 配额：一组共享额度窗口的模型。 */
export interface AntigravityQuotaGroupOut {
  display_name?: string;
  description?: string | null;
  buckets?: AntigravityQuotaBucketOut[];
}

/** antigravity 配额：分组总览 + 口径说明。 */
export interface AntigravityQuotaSummaryOut {
  groups?: AntigravityQuotaGroupOut[];
  description?: string | null;
}

/** antigravity 配额：按模型粒度的剩余额度。 */
export interface AntigravityQuotaModelOut {
  model_id?: string;
  /** 计费 token 类型（网关原样透传，如 WTUS） */
  token_type?: string;
  reset_time?: string | null;
  remaining_percent?: number | null;
}

/**
 * antigravity 配额池窗口：服务端只给「组」声明，池由后端本地重建
 * （读数与组对不上的模型是独立池，例如 Gemini 4 Argon），因此池数量不固定。
 */
export interface AntigravityQuotaPoolOut {
  /** 窗口名：5 小时 / 7 天 / 其它用网关 display_name */
  name?: string;
  /** 池名："Gemini" / "Claude & GPT" / 独立池用模型名 */
  pool?: string;
  /** 已用百分比 0-100（注意是「已用」，不是剩余） */
  used_percent?: number | null;
  remaining_percent?: number | null;
  reset_time?: string | null;
  /** true 表示池维度窗口（与具体模型无关） */
  aside?: boolean;
  /** 窗口跨度秒数（5 小时 / 7 天），供排序或展示 */
  span_seconds?: number;
}

/** antigravity 配额：模型维度窗口（含后端回填的池归属）。 */
export interface AntigravityQuotaModelWindowOut {
  name?: string;
  model_id?: string;
  vendor?: string;
  used_percent?: number | null;
  remaining_percent?: number | null;
  reset_time?: string | null;
  /** 该模型归属的池名；后端算不出时为空 */
  pool?: string;
  span_seconds?: number;
}

/** antigravity 账号配额（周限额 + 5 小时限额）。ok=false 时 error 有值，其余字段可能为空。 */
export interface AntigravityQuotaOut {
  ok?: boolean;
  summary?: AntigravityQuotaSummaryOut | null;
  models?: AntigravityQuotaModelOut[];
  /** 池视图（任意数量），优先于 summary.groups 渲染 */
  pools?: AntigravityQuotaPoolOut[];
  /** 模型维度窗口（含 pool 归属） */
  model_windows?: AntigravityQuotaModelWindowOut[];
  project?: string | null;
  tier?: string | null;
  account?: string | null;
  error?: string | null;
}

/** ProviderOut 上 antigravity 专属的三个只读展示字段（其它供应商恒为 null）。
 *  后端已随 ProviderOut 下发，共享包的 ProviderOut 尚未收录，这里以交叉类型补齐。 */
export interface ProviderAntigravityFields {
  /** 档位，如 free-tier */
  antigravity_tier?: string | null;
  /** 配额所属 project，如 aicode-consumers */
  antigravity_project?: string | null;
  /** oauth | api_key */
  antigravity_auth_kind?: string | null;
}

/** v14: 上传文件返回结构（附件统一为文件地址）。 */
export interface UploadOut {
  file_id: string;
  filename: string;
  /** 相对 uploads 根目录的路径，AI 通过 read_attachment 按此读取 */
  path: string;
  /** 静态访问地址（前端预览/下载用），如 /api/uploads/{file_id}/{filename} */
  url: string;
  size: number;
  mime_type: string;
  /** image / text / spreadsheet / document / file（任意其他格式） */
  type: string;
}

/** v14: 消息附件结构（发送与持久化统一使用）。 */
export interface AttachmentInfo {
  file_id: string;
  filename: string;
  path: string;
  url: string;
  size: number;
  mime_type: string;
  type: string;
  /** 问题15: 后端回填的服务器绝对路径（uploads_dir 下），复制时优先使用 */
  abs_path?: string;
}
