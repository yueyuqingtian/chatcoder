// ── 目录树（项目）──
export interface TreeNode {
  name: string;
  type: "dir" | "file";
  path: string;
  /** 空数组表示空目录，null 或缺省表示子项尚未加载。 */
  children?: TreeNode[] | null;
}

export interface ProjectTreeOut {
  path: string;
  children: TreeNode[];
}

/** plan-308-1542 需求2：输入框引用 chips 的**结构化**副本。
 *  从前只把引用拼成文本行（"使用技能：$x"）落库，消息流只能靠正则解析，
 *  且正则无终止符会把整行吞成一个纯文本 token（发送后图标变文字）。
 *  落库结构化副本后，消息流可直接渲染出与输入框一致的带图标芯片。 */
export interface ComposerRefOut {
  /** plan-633-2604（R3）：新增 "dir"——拖入的文件夹引用（值为目录路径，AI 侧用 fs_list 查看）
   *  plan-693-2868（P1）：新增 "microapp"——微应用引用（值为 appId，发送后仍保留在输入框里，可继续追问）。
   *  与 ComposerCore.ComposerRef、drafts.ComposerRefDraft 三处必须同步，漏一处 tsc 就报错。 */
  kind: "file" | "dir" | "skill" | "mcp" | "plugin" | "session" | "microapp" | "ui-selection";
  value: string;
  label: string;
  project_label?: string;
  /** plan-693-2868（P1）：微应用引用记下版本——「查看界面」要按这个版本打开标签 */
  version?: string;
  /** plan-interactive-ui：交互方案引用携带的选中详情与源码摘要，注入模型上下文用 */
  detail?: string;
}

export interface SessionMentionCandidate {
  id: number; title: string | null; project_id: number | null; project_name: string | null;
  status: string; side_kind: string | null; side_parent_id: number | null; parent_title: string | null;
  last_activity_at: string | null;
}

export interface TurnCreateBody {
  session_id: number;
  content: string;
  attachments?: Record<string, unknown>[];
  scheduled_task_id?: number;
  reasoning_effort?: string;
  // plan-230-1144 M2: 模式名放宽为 string——自定义权限模式需透传（后端 resolve_tools 解析白名单）
  mode?: string | null;
  // plan-166-767: 发送请求携带当前会话选中模型，后端据此优先解析（切换后立即发送用新模型）
  model_id?: number;
  // plan-308-1542 需求2: 引用芯片结构化落库（消息流据此渲染图标芯片）
  refs?: ComposerRefOut[];
}

export interface RollbackParams {
  restore_to_composer?: boolean;
  /** 跳过与手动改动冲突的文件，回滚其余（用户在确认弹窗里明确选择后才传 true） */
  allow_partial?: boolean;
  /** plan-fix24-10：false 表示仅撤回消息（及对应任务/工作流/子代理），保留磁盘文件改动 */
  rollback_files?: boolean;
}

/** 归档批量永久删除结果（plan-20261014-fix4，对应 POST /archive/purge）。 */
export interface ArchivePurgeResult {
  ok: boolean;
  deleted_projects: number;
  deleted_sessions: number;
  /** 已不存在的 id（重复提交或列表未刷新），不视为错误 */
  missing: { projects: number[]; sessions: number[] };
  /** 清理的附件目录与回滚备份文件数 */
  files_removed: number;
  /** 是否执行了数据库空间回收；有任务在运行或空闲空间很少时跳过 */
  compacted: boolean;
  freed_bytes: number;
  skipped?: "busy" | "small" | "unsupported" | "error";
}

export interface AuditLogOut {
  id: number;
  session_id: number | null;
  turn_id: number | null;
  action: string;
  detail: Record<string, unknown> | null;
  created_at: string | null;
}

export interface DiagnosticsOut {
  ok: boolean;
  /** plan-282-1434：后端实际返回**对象**（`{"git": {ok, detail}, ...}`，见
   *  server/app/gateway/routers/diagnostics.py），此处放宽为两种形态以贴合现实；
   *  消费侧（DiagnosticsPanel）自行归一化为列表。 */
  checks:
    | { name: string; ok: boolean; detail?: string }[]
    | Record<string, { ok?: boolean; detail?: string } | undefined>;
  /** plan-88: 各项目工作区 .chatcoder/checkpoints 占用统计 */
  checkpoints?: Array<{ workspace: string; file_count: number; size_mb: number; orphan_count: number; retention_days?: number }>;
}

export interface UpdateCheckOut {
  current: string;
  latest: string;
  has_update: boolean;
}

export interface SkillOut {
  id: number;
  name: string;
  display_name: string | null;
  description: string | null;
  source: string;
  path: string | null;
  content: string | null;
  trigger: string | null;
  tools: string[] | null;
  tags: string[] | null;
  is_active: boolean;
  auto_load: boolean;
  /** plan-284-1450：安装来源元数据（含市场图标），已安装列表据此复用市场图标 */
  meta?: Record<string, unknown> | null;
}

/** plan-230-1144 M2: 权限模式（白名单+提示词） */
export interface PermissionProfileOut {
  name: string;
  display_name: string;
  kind: "full" | "readonly" | "plan";
  builtin: boolean;
  description: string;
  /** 工具白名单；空数组 = 全量工具（不限制） */
  tools: string[];
  hint: string;
}

export interface McpServerOut {
  id: number;
  name: string;
  display_name: string | null;
  description: string | null;
  source: string;
  transport: string;
  command: string | null;
  args: string[] | null;
  env: Record<string, string> | null;
  url: string | null;
  tools: Record<string, unknown>[] | null;
  is_active: boolean;
  /** plan-284-1450：安装来源元数据（含市场图标） */
  meta?: Record<string, unknown> | null;
}

export interface ScanResult {
  added: number;
  updated: number;
  unchanged: number;
  total_scanned: number;
}

/** plan-693-2868（P1/P4）：已安装微应用（`GET /api/microapps` 的**列表项**）。
 *
 *  字段口径以 P4 落地的后端路由为准（server/app/gateway/routers/microapps.py `_app_summary()`）：
 *  appId / name / version / description / methods / perms / vendors / installedVersions /
 *  sizeBytes / origin / path。两处不要各写一套——「工具说有、管理页说没有」正是口径漂移的症状。
 *
 *  注意 `version` 是**当前版本**（同一 appId 已装的最高版本），全部版本见 `installedVersions`。 */
export interface MicroAppOut {
  appId: string;
  name: string;
  version: string;
  description?: string | null;
  /** 入口页（相对 app 目录，缺省由主进程 / MicroAppPanel 按 app/index.html 补） */
  entry?: string | null;
  /** 声明的方法面：菜单与工具卡的补充说明可用 */
  methods?: string[] | null;
  /** 声明的权限清单（安装前展示用，§6.4「安装前展示」） */
  perms?: string[] | null;
  /** 声明的共享 vendor（§6.3） */
  vendors?: Array<{ name: string; version: string }> | null;
  /** 该 appId 全部已装版本（升序）；删除单个版本时用 */
  installedVersions?: string[] | null;
  /** 该 appId 所有版本合计的磁盘占用 */
  sizeBytes?: number | null;
  /** 来源记录（`.origin.json`）：source = local / import / community；缺文件时回落 local */
  origin?: MicroAppOrigin | null;
  /** 当前版本目录的绝对路径 */
  path?: string | null;
}

/** `.origin.json` 的形状（§6.1 目录图）：缺文件视为本地手写（source=local）。 */
export interface MicroAppOrigin {
  source?: string;
  /** 导入时间（import） */
  importedAt?: string;
  /** 社区来源：仓库标识与作者（D15） */
  repo?: string;
  authorId?: string;
  authorName?: string;
  /** 社区来源：安装时的包哈希（篡改校验用） */
  sha256?: string;
  [key: string]: unknown;
}

/** `GET /api/microapps` 的响应体（后端返回 `{apps, count, root}`，不是裸数组）。 */
export interface MicroAppListOut {
  apps: MicroAppOut[];
  count: number;
  /** 库根（`CHATCODER_MICROAPP_ROOT` → 默认 `~/.chatcoder/microapps`，§6.1） */
  root: string;
}

/** 单个已装版本的展示信息（`GET /api/microapps/{appId}` 的 versions[]）。 */
export interface MicroAppVersionOut {
  version: string;
  path: string;
  sizeBytes: number;
  hasManifest: boolean;
  origin: MicroAppOrigin;
}

/** `GET /api/microapps/{appId}` 的响应体：列表项 + manifest 原文 + 全部版本。 */
export interface MicroAppDetailOut extends MicroAppOut {
  appDir: string;
  versions: MicroAppVersionOut[];
  manifest: Record<string, unknown>;
  manifestText: string;
}

/** `POST /api/microapps/{appId}/validate`：校验不过也是 200（ok=false + issues[]）。 */
export interface MicroAppValidateOut {
  ok: boolean;
  appId: string;
  version: string;
  path: string;
  issues: string[];
}

/** `DELETE /api/microapps/{appId}/{version}`：version=all 时删掉整个 appId。 */
export interface MicroAppRemoveOut {
  ok: boolean;
  appId: string;
  version: string;
  deleted: string;
  appRemoved: boolean;
  remainingVersions: string[];
}

/** `POST /api/microapps/import`：导入成功后**默认不启用**（返回 enabled=false）。 */
export interface MicroAppImportOut {
  ok: boolean;
  appId: string;
  version: string;
  path: string;
  bytes: number;
  unpackedBytes: number;
  origin: MicroAppOrigin;
  enabled: boolean;
  message: string;
}

/** 社区索引条目（§6.4「索引条目」；`_entry_dict` 原样透出 apps.json 的字段）。 */
export interface CommunityAppOut {
  appId: string;
  name: string;
  version: string;
  /** 作者标识 `usr_<uuid>`（D15，不可验证） */
  authorId?: string;
  authorName?: string;
  desc?: string;
  size?: number;
  sha256?: string;
  perms?: string[];
  methods?: string[];
  vendors?: Array<{ name: string; version: string }>;
  downloadUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** `GET /api/community/list`：`enabled=false` 表示社区未配置（入口应隐藏，§7 P5-8）。 */
export interface CommunityListOut {
  apps: CommunityAppOut[];
  enabled: boolean;
  /** true = 远端不可达，数据来自过期本地缓存（界面应提示） */
  stale: boolean;
  source?: string;
  repo?: string;
  updatedAt?: string;
  staleSeconds?: number;
  query?: string;
  count: number;
}

/** `GET /api/community/detail`：索引条目 + 本机是否已装（不代表已注入）。 */
export interface CommunityDetailOut extends CommunityAppOut {
  enabled: boolean;
  stale: boolean;
  installed: boolean;
}

/** `POST /api/community/install`：装完默认不启用（enabled=false）。 */
export interface CommunityInstallOut {
  ok?: boolean;
  appId: string;
  version: string;
  path?: string;
  origin?: MicroAppOrigin;
  enabled: boolean;
  [key: string]: unknown;
}

/** 拉黑表两档（D16）：users 按 authorId 过滤该作者全部条目，apps 按 appId 过滤单条。 */
export interface CommunityBlocklistOut {
  users: string[];
  apps: string[];
}
