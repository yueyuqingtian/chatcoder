/** plan-41-198：市场条目类型与三种来源：
 *  - scan     本机扫描到、尚未安装 → 可直接一键安装（本地目录安装）；
 *  - market   仅在内置精选目录中 → 前往市场获取后走导入/安装通道；
 *  - installed 已安装 → 进入管理（启停/卸载）。 */
export type MarketKind = "plugin" | "skill" | "connector";

export interface MarketItem {
  id: string;
  kind: MarketKind;
  name: string;
  displayName: string;
  /** 中文说明（优先展示） */
  descriptionZh?: string;
  /** 原始说明（多为英文，作为补充） */
  description?: string;
  category: string;
  tags?: string[];
  author?: string;
  downloads?: number | null;
  version?: string | null;
  featured?: boolean;
  installKind: "remote" | "scan" | "market" | "installed";
  installed: boolean;
  enabled: boolean;
  source?: string;
  path?: string;
  skills?: string[];
  hasMcp?: boolean;
  /** plan-284-1450：远端原始分类 code（界面显示中文，筛选仍用 code） */
  categoryCode?: string;
  /** plan-284-1450：远端条目主键（已装比对用） */
  marketId?: string;
  /** plan-284-1451：本机记录 id（技能/连接器才有）——行内启停与卸载用它定位记录 */
  localId?: number;
  /** 远端卡片关联本机登记时由服务端重新确认。旧版未提供，禁止根据展示名猜测。 */
  localName?: string | null;
  /** 同一市场名称与标识定位到不同登记时，不展示写入入口，仅允许前往已安装列表。 */
  localConflict?: boolean;
  /** plan-284-1452：分组标记——builtin 应用内置 / local 本机已安装；缺省为市场条目 */
  group?: "builtin" | "local";
  /** plan-41-225：远端图标地址（仅 https；缺失或加载失败时回退首字母色块） */
  iconUrl?: string;
  /** plan-41-225：安装/获取次数（远面条目） */
  installCount?: number;
  /** plan-41-225：条目归属（official 等） */
  location?: string;
  /** plan-41-225：内容更新时间（远端毫秒时间戳字符串） */
  updatedAt?: string;
}

/** plan-41-225：远端市场分类维度（facets.categories） */
export interface MarketCategoryFacet { code: string; label: string; count: number }

/** plan-41-225：市场浏览响应（远端分页 + 已装状态 + 缓存降级） */
export interface MarketBrowseOut {
  ok: boolean;
  kind: MarketKind;
  items: MarketItem[];
  page: number;
  pageSize: number;
  lastPage: number;
  total: number;
  categories: MarketCategoryFacet[];
  installedCount: number;
  marketUrl: string;
  /** cached=true 命中缓存；degraded=true 表示远端不可达（用了过期缓存或本机兜底） */
  cached?: boolean;
  degraded?: boolean;
}

export interface MarketCatalogOut {
  ok: boolean;
  kind: MarketKind;
  marketUrl: string;
  items: MarketItem[];
  categories: string[];
  installedCount: number;
  localCount?: number;
}

/** v2.2 (对齐 zcode 3.18): 全局设置（设置中心持久化统一，落 config.json） */
export interface GlobalSettingsOut {
  memory_enabled: boolean;
  global_rules: string;
  /** plan-278-1391: 上下文压缩触发阈值（0.50~0.95，默认 0.90）；压缩常开，由此阈值决定何时触发 */
  auto_compact_threshold_ratio?: number;
  /** plan-20261124-context-sanitize：上下文构造脱敏总开关（默认开启） */
  context_sanitize_enabled?: boolean;
  /** plan-20261124-context-sanitize：当前生效的脱敏关键词列表（不区分大小写；传 null 恢复默认） */
  context_sanitize_keywords?: string[] | null;
  /** plan-20261124-context-sanitize：只读，后端内置默认脱敏关键词列表 */
  default_context_sanitize_keywords?: string[];
  language: string;
  /** plan-75-332: 以下五项旧风控已废弃（后端仅保留字段兼容旧 config.json，
   *  不再参与任何判定）——是否需审批统一由会话权限模式裁决。 */
  auto_approve_tools: boolean;
  force_approval_tools: string;
  /** 常规面板补项 */
  terminal_shell: string;
  terminal_font: string;
  http_proxy: string;
  enhanced_search: boolean;
  /** 只读：增强搜索实际使用的 rg 来源（bundled 随包内置 / path 系统 PATH / none 未找到，回落纯 Python） */
  ripgrep_source?: "bundled" | "path" | "none";
  show_todos: boolean;
  /** plan-156-619 S2：消息区搜索入口按钮（左上角）。默认关闭；关闭只隐藏入口，Ctrl+F 仍可唤起 */
  show_message_search?: boolean;
  /** v3.0 (plan-88): 计划模式允许访问工作区外路径（plan-75-332 废弃） */
  plan_mode_allow_outside_access: boolean;
  /** v32 (plan-89): 沙箱模式（plan-75-332 废弃） */
  sandbox_mode: string;
  /** v36 (plan-321-1600 R2): 工作目录外读取自动审批（plan-75-332 废弃） */
  auto_approve_outside_read?: boolean;
  /** plan-75-332: 审批「解释」专用模型 id；null/缺省 = 跟随会话模型 */
  approval_explain_model_id?: number | null;
  /** plan-75-332: 审批「解释」专用思考深度；null/缺省 = 跟随会话思考深度 */
  approval_explain_reasoning_effort?: string | null;
  /** v36 (plan-321-1600 R3): ta3 额度自动透支（报错时查额度，日额度>=100% 自动透支一次） */
  auto_overdraft_on_quota_exceeded?: boolean;
  /** v46: ta3 额度自动重置（报错时查额度，周/月额度用尽则自动提交重置） */
  auto_reset_on_quota_exceeded?: boolean;
  /** v45: 异常自动重试间隔（逗号分隔的秒数标签，个数即重试次数；空串 = 不重试，默认 10,20,30） */
  agent_retry_intervals?: string;
  /** 采样温度（0–2）：工具轮 / 文本轮，默认 0.3 / 0.7；Claude 系与思考模式下由适配器按规则忽略 */
  agent_tool_temperature?: number;
  agent_text_temperature?: number;
  /** 单次最大输出 token（0 = 不限制；官方直连由适配器按模型兜底） */
  agent_max_output_tokens?: number;
  /** 内置浏览器工具开关（设置 → 电脑操控 → 内置浏览器） */
  browser_enabled?: boolean;
  /** 后台无头浏览器（仅未连接桌面端时的兜底浏览器生效；设置 → 电脑操控） */
  browser_headless?: boolean;
  /** 下一步建议卡开关（默认关闭；开启后智能体 / 工作流模式才注入建议卡工具与提示词） */
  suggestion_enabled?: boolean;
  /** plan-693-2868（§7 P5-8 / D8）：社区仓库地址（`owner/repo`）。
   *  留空 = 关闭社区（拓展页隐藏所有社区入口）；服务端 `community_service.repo()` 直接读这份配置。
   *  与其它设置项一样「修改即保存」——注意这是**整条链路的开关**，不是单纯的地址字段。 */
  community_repo?: string;
  /** 任务完成系统通知：always 始终开启 / unfocused 仅窗口未聚焦时（默认）/ off 关闭 */
  task_notify_mode?: "always" | "unfocused" | "off";
  /** plan-20261120-queue-message-mode：任务执行中新消息处理方式（queue 排队入列 / immediate 直接发送） */
  queue_message_mode?: "queue" | "immediate";
  /** plan-334-1661: 电脑操控总开关（开启后 desktop_* 工具集可用） */
  desktop_enabled?: boolean;
  /** plan-334-1661: 普通电脑操作子开关 */
  desktop_plain_ops_enabled?: boolean;
  /** plan-334-1661: 写操作是否要求目标窗口在前台（安全护栏） */
  desktop_require_foreground?: boolean;
  /** plan-334-1661: 截图 JPEG 画质（10~100） */
  desktop_screenshot_quality?: number;
  /** plan-334-1661: 截图缩放长边像素（0 = 不缩放） */
  desktop_screenshot_max_dim?: number;
  /** plan-334-1661: 操作路线沉淀开关 */
  desktop_recipe_enabled?: boolean;
  /** plan-20261019-desktop-targeting: 电脑操控坐标口径（auto 按模型自动 / pixel 图上像素 / norm1000 0–1000 比例） */
  desktop_coord_mode?: string;
  /** plan-r0108-9: 高速操控执行模型 id；0 = 跟随当前会话模型 */
  desktop_actor_model_id?: number;
  /** 单会话子代理并发上限（1~30） */
  max_concurrent_subagents?: number;
  /** plan-156-619 S4e: 子代理开关 */
  subagent_enabled?: boolean;
  subagent_explore_enabled?: boolean;
  subagent_execute_enabled?: boolean;
  /** plan-156-619 S4e: 子代理默认模型 id；0 = 跟随主代理 */
  subagent_model_id?: number;
  /** plan-156-619 S4e: 子代理思考深度档位；空 = 跟随会话档位 */
  subagent_reasoning_effort?: string;
  /** plan-549-2281: GUI 操作（电脑操控 / 内置浏览器）交给操控子代理——沿用原操控开关语义 */
  operator_subagent_enabled?: boolean;
  /** plan-549-2281: 操控子代理思考深度（lowest = 模型最低档 / follow = 跟随子代理设置 / 具体档位） */
  operator_subagent_effort?: string;
  /** plan-156-619 S7: 综合工具卡各栏目的全局默认展开策略（true = 默认全展开）。旧字段，仅作逐栏默认缺省时的回落 */
  tool_card_sections_expanded?: boolean;
  /** plan-20261019-toolcard-v2: 工具卡默认形态（capsule = 右上角悬浮胶囊 / expanded = 展开卡片） */
  tool_card_default_form?: "capsule" | "expanded";
  /** plan-20261019-toolcard-v2: 逐栏默认展开（git / plan / process / subagent / workflow），缺省的栏目回落旧布尔 */
  tool_card_section_defaults?: Partial<Record<"git" | "plan" | "process" | "subagent" | "workflow" | "bgtask", boolean>>;
  /** 工作流运行时（设置 → 工作流）：关闭后主代理不再规划新的工作流 */
  workflow_enabled?: boolean;
  /** 所有会话的工作流子代理合计上限（0 = 不限） */
  workflow_max_concurrent_global?: number;
  /** 同一会话内工作流子代理合计上限（0 = 不限） */
  workflow_max_concurrent_per_session?: number;
  /** 单个子工作流内并行节点上限（1~4） */
  workflow_max_parallel_nodes_per_flow?: number;
  /** 模板未指定时的返工上限（0~3） */
  workflow_default_max_rework?: number;
  /** 单次运行的 token 预算（0 = 不限） */
  workflow_token_budget_per_run?: number;
  /** 计划生成后是否需要用户确认才开始（关闭则规划后直接执行） */
  workflow_confirm_before_start?: boolean;
  /** 网络中断暂停后是否自动续跑一次（默认关闭） */
  workflow_auto_resume_on_network?: boolean;
  /** 组装方式：runtime（主代理自主组装）/ presets_only（只允许预设或用户模板） */
  workflow_composition_mode?: "runtime" | "presets_only";
  /** 热点文件（逗号或换行分隔）：规划期并行写入时给出串行化建议 */
  workflow_hot_files?: string;
  /** 评估的确定性检查必须通过（关闭则检查结果只记录，不阻止通过） */
  workflow_require_checks?: boolean;
  /** 返工前确认：评估要求返工时先交给主代理核实、由用户确认后再返工（关闭则自动返工） */
  workflow_rework_confirm?: boolean;
  /** 自动三方合并不重叠的改动（关闭则直接转入重做） */
  workflow_auto_merge?: boolean;
  /** 同一处真冲突：queue 先自动重做、多次失败再决定；ask 每次都由用户决定 */
  workflow_conflict_policy?: "queue" | "ask";
  /** 子工作流未声明隔离方式时的默认值：shared 共享工作区 / worktree 独立工作树 */
  workflow_isolation_default?: "shared" | "worktree";
  /** plan-20261213-collab-overhaul → plan-20261213-collab-v2：协作模式默认执行方式（relay / parallel / orchestrated） */
  collab_default_mode?: "relay" | "parallel" | "orchestrated";
  /** 接力时附带的近期全员轮次上限（0~10） */
  collab_revision?: number;
  collab_default_strategy?: "auto" | "parallel" | "discuss" | "orchestrated" | "relay";
  collab_default_team_id?: string;
  collab_default_recipient?: "all" | "lead";
  collab_message_view?: "key" | "all" | "summary";
  collab_allow_member_chat?: boolean;
  collab_auto_summarize?: boolean;
  collab_exchange_limit?: number;
  collab_handoff_rounds?: number;
  /** 每条前序交接回复的最大字符数（1000~32000） */
  collab_handoff_max_chars?: number;
  /** 接力交接时附带上游成员改动文件与命令统计 */
  collab_handoff_include_tools?: boolean;
  /** 协作附加系统提示词 */
  collab_system_prompt?: string;
  /** Codex CLI 沙盒策略 */
  collab_codex_sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Codex CLI 审批策略 */
  collab_codex_approval?: "on-request" | "untrusted" | "never";
  /** Codex CLI 自定义可执行文件路径（留空自动探测） */
  collab_codex_path?: string;
  /** Antigravity CLI 运行模式 */
  collab_agy_mode?: "auto" | "accept-edits" | "plan";
  /** Antigravity CLI 自动跳过工具权限询问 */
  collab_agy_skip_permissions?: boolean;
  /** Antigravity CLI 沙盒模式 */
  collab_agy_sandbox?: boolean;
  /** Antigravity CLI 自定义可执行文件路径（留空自动探测） */
  collab_agy_path?: string;
  /** ChatCoder 协作成员审批与执行策略 */
  collab_chatcoder_approval?: "ask" | "auto" | "plan";
  /** 单成员执行超时（秒，0 = 不限） */
  collab_member_timeout_sec?: number;
  /** 执行中自动展开工具调用流 */
  collab_auto_expand_tools?: boolean;
  /** 执行中自动展开实时思考正文 */
  collab_auto_expand_thinking?: boolean;
  /** 在成员卡片和消息行展示实时上下文占用条 */
  collab_show_context_bar?: boolean;
}

export type GlobalSettingsIn = Partial<Omit<GlobalSettingsOut, "default_context_sanitize_keywords">>;

/** plan-20261020-bgtask：运行中的后台命令；elapsed 为服务端算好的已运行秒数（前端以收到的时刻为基准累加） */
export interface BgProcessOut {
  shell_id: string;
  command: string;
  cwd: string;
  turn_id: number | null;
  started_at: number;
  elapsed: number;
}

// plan-549-2281 复盘清理：RuntimeLimitsOut 随 getRuntimeLimits 一并删除（无任何消费方）。

/** plan-522-2209：一条未决交互的轻量摘要（不含命令原文与文件路径）。
 *  用于前端在建立全局连接后重建「哪些会话在等我」的索引。 */
export interface PendingApprovalItem {
  approval_id: string;
  session_id: number | null;
  kind: "tool_call" | "question";
  tool: string | null;
  action_label: string | null;
  agent_name: string | null;
  is_subagent: boolean;
  /** plan-549-2281 复盘修复：删除顶层 subagent_title 死字段——后端 pending 摘要从不下发它，
   *  任务标题始终在 detail.subagent_title 里，前端读取也全走 detail。 */
  /** 审批详情（已剔除提问的作答内容）——卡片要渲染工具名、动作短语与命令原文，
   *  缺了它跨会话审批卡就只剩一句「有个审批在等你」。 */
  detail: Record<string, unknown>;
}

export interface PendingApprovalsOut {
  items: PendingApprovalItem[];
  total: number;
}

/** 问题7/8: 终端 Shell 选项（available=当前设备实际存在） */
export interface TerminalShellOption { value: string; label: string; available: boolean; }

/** 问题7/8: 候选等宽字体 */
export interface TerminalOptionsOut { shells: TerminalShellOption[]; }
