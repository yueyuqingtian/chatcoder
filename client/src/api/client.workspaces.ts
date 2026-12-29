import type {
    ProjectOut, DbConnectionOut, DbPolicyOut, PluginMarketItem, RepoCandidate, WorktreeMergePreview, WorktreeMergeDirection, WorktreeOut,
    WorktreeRepoOut, MergeReportOut,
  } from "@chatcoder/shared";
import { displayCache } from "./client.menu";
import type { WorktreeCleanup, WorktreeRemoval } from "../../../frontend/src/core/worktreeReceipt";
import { del, get, getSettings, patch, post, put } from "./client.transport";
import { type MarketBrowseOut, type MarketCatalogOut, type MarketKind } from "./client.settingsTypes";
import { type ProjectTreeOut } from "./client.workspaceTypes";

const workspacesApi = {
  // ── 项目 ──
  listProjects: (params?: { include_archived?: boolean }, signal?: AbortSignal) =>
    get<ProjectOut[]>(`/projects${params?.include_archived ? "?include_archived=true" : ""}`, signal),
  createProject: (data: { path: string; name?: string; rules_docs?: string[]; auto_scan_rules?: boolean; icon?: string | null; color?: string | null }) =>
    post<ProjectOut>("/projects", data),
  getProject: (id: number) => get<ProjectOut>(`/projects/${id}`),
  updateProject: (id: number, data: { name?: string; rules_docs?: string[]; auto_scan_rules?: boolean; pinned?: boolean; archived?: boolean; icon?: string | null; color?: string | null }) =>
    patch<ProjectOut>(`/projects/${id}`, data),
  deleteProject: (id: number) => del<{ ok: boolean }>(`/projects/${id}`),
  // ── 工作树（plan-282-1441 #5）──
  /** 可用于创建工作树的仓库（项目根 + 子仓库） */
  listRepoCandidates: (projectId: number, signal?: AbortSignal, freshness?: "refresh") =>
    get<RepoCandidate[]>(`/projects/${projectId}/repo-candidates`, signal, freshness),
  listWorktrees: (projectId: number, signal?: AbortSignal) => get<WorktreeOut[]>(`/projects/${projectId}/worktrees`, signal),
  createWorktreeForProject: (projectId: number, data: { name?: string; branch?: string; repos?: string[] } = {}) =>
    post<{ ok: boolean; count: number; worktrees: Array<{ project_id: number; path: string; branch: string; name: string; repo: string }>; project_id: number; path: string; branch: string; name: string }>(
      `/projects/${projectId}/worktrees`, data),
  deleteWorktreeProject: (worktreeProjectId: number, force = false) =>
    del<WorktreeRemoval>(
      `/projects/worktrees/${worktreeProjectId}${force ? "?force=true" : ""}`),
  /** plan-308-1542 修复：清理"git 侧已不存在、数据库仍登记"的失效工作树（左面板僵尸项） */
  cleanupStaleWorktrees: () =>
    post<WorktreeCleanup>(
      "/projects/worktrees/cleanup-stale", {}),
  /** plan-20261019-git-multirepo：工作树包含的仓库（工作树组有多个，合并时逐个选择） */
  worktreeRepos: (worktreeProjectId: number) =>
    get<WorktreeRepoOut[]>(`/projects/worktrees/${worktreeProjectId}/repos`),
  // plan-20261019-git-multirepo：以下合并接口的 repo 为工作树组里的成员（相对路径，"." = 根仓库）
  worktreeMergePreview: (worktreeProjectId: number, direction: WorktreeMergeDirection = "to_main", repo = "", forApply=false) =>
    post<WorktreeMergePreview & { preview_id?:string }>(`/projects/worktrees/${worktreeProjectId}/merge/preview`, { direction, repo, ...(forApply?{for_apply:true}:{}) }),
  worktreeMergeFile: (worktreeProjectId: number, path: string, direction: WorktreeMergeDirection = "to_main", repo = "") =>
    post<{ ok: boolean; path: string; base: string | null; ours: string | null; theirs: string | null; binary?: boolean }>(
      `/projects/worktrees/${worktreeProjectId}/merge/file`, { path, direction, repo }),
  worktreeMergeApply: (
    worktreeProjectId: number,
    files: Array<{ path: string; content?: string; deleted?: boolean; allow_empty?:boolean }>,
    direction: WorktreeMergeDirection = "to_main",
    repo = "",
    previewId: string,
  ) =>
    post<{ ok: boolean; committed: boolean; written: string[] }>(
      `/projects/worktrees/${worktreeProjectId}/merge/apply`, { files, direction, repo, preview_id:previewId }),
  worktreeMergeAi: (
    worktreeProjectId: number,
    path: string,
    hunk?: Record<string, unknown>,
    opts?: { direction?: WorktreeMergeDirection; modelId?: number | null; repo?: string },
  ) =>
    post<{ ok: boolean; suggestion?: string; error?: string; model?: string }>(
      `/projects/worktrees/${worktreeProjectId}/merge/ai`,
      { path, hunk, direction: opts?.direction ?? "to_main", model_id: opts?.modelId ?? null, repo: opts?.repo ?? "" }),
  /** plan-308-1542 需求3-A：一键 AI 智能合并（进度经 WS merge.progress 广播）。 */
  worktreeMergeAiAll: (
    worktreeProjectId: number,
    opts?: { direction?: WorktreeMergeDirection; modelId?: number | null; sessionId?: number | null; repo?: string; forApply?: boolean },
  ) =>
    post<{ ok: boolean; merge_id: string; resolved?: Record<string, string>; report?: MergeReportOut; engine?: string; preview?: WorktreeMergePreview }>(
      `/projects/worktrees/${worktreeProjectId}/merge/ai-all`,
      { direction: opts?.direction ?? "to_main", model_id: opts?.modelId ?? null, session_id: opts?.sessionId ?? null,
        repo: opts?.repo ?? "", ...(opts?.forApply?{for_apply:true}:{}) }),
  /** 合并前自动提交某一侧的未提交改动（side: worktree | main） */
  worktreeCommit: (worktreeProjectId: number, side: "worktree" | "main", message?: string, repo = "") =>
    post<{ ok: boolean; committed: boolean; message: string }>(
      `/projects/worktrees/${worktreeProjectId}/commit`, { side, message, repo }),
  // ── 插件市场（plan-282-1441 #6）──
  pluginMarketplace: () =>
    get<{ ok: boolean; items: PluginMarketItem[]; installedCount: number }>("/plugins/marketplace"),
  // 只请求已安装插件；输入框挂载不应触发市场对其他本机工具的全目录扫描。
  pluginMenu: displayCache(async signal => {
    const items = await getSettings<PluginMarketItem[]>("/plugins/installed", signal);
    return items.filter(p => p.installed && p.enabled)
      .map(({ name, displayName, descriptionZh, description, category, logo }) =>
        ({ name, displayName, descriptionZh, description, category, logo }));
  }),
  pluginInstalled: () => get<PluginMarketItem[]>("/plugins/installed"),
  pluginInstallDir: (path: string) =>
    post<{ ok: boolean; name: string; path: string; skills: number; connectorCount?: number }>("/plugins/install-dir", { path }),
  pluginInstallGit: (repoUrl: string, market = "local") =>
    post<{ ok: boolean; name: string; path: string; skills: number; connectorCount?: number }>("/plugins/install-git", { repo_url: repoUrl, market }),
  pluginSetEnabled: (name: string, enabled: boolean) =>
    patch<{ ok: boolean; name: string; enabled: boolean }>(
      `/plugins/${encodeURIComponent(name)}/enabled`, { enabled }),
  pluginUninstall: (name: string) =>
    del<{ ok: boolean; name: string }>(`/plugins/${encodeURIComponent(name)}`),
  // ── 市场目录（plan-41-198）：左面板「拓展」市场视图的统一数据源 ──
  /** 市场目录：内置精选 + 本机真实项叠加（已安装 / 可直接安装 / 需前往市场）。 */
  marketCatalog: (kind: MarketKind) =>
    get<MarketCatalogOut>(`/market/catalog?kind=${kind}`),
  /** 已安装聚合计数（插件 / 技能 / 连接器 / 智能体）。 */
  marketInstalled: () =>
    get<{ ok: boolean; counts: Record<MarketKind | "agent", number> }>("/market/installed"),
  /** plan-41-225：市场浏览（远端分页 + 已装状态 + 缓存降级）。
   *  全量可见的实现：远端分页 + 无限滚动（本地只渲染可视区）；搜索/分类透传远端参数
   *  以覆盖全库（43,710 条技能量级），而不是本地过滤已加载的那几页。 */
  marketBrowse: (opts: {
    kind: MarketKind; page?: number; pageSize?: number;
    keyword?: string; category?: string; sort?: "hot" | "new";
  }) => {
    const q = new URLSearchParams({ kind: opts.kind });
    q.set("page", String(opts.page ?? 1));
    q.set("page_size", String(opts.pageSize ?? 40));
    if (opts.keyword) q.set("keyword", opts.keyword);
    if (opts.category) q.set("category", opts.category);
    if (opts.sort) q.set("sort", opts.sort);
    return get<MarketBrowseOut>(`/market/browse?${q.toString()}`);
  },
  /** plan-41-225：把市场条目安装到本机（三类均可，全程不跳浏览器）。
   *  ident 为**远端条目 id**（从 `MarketItem.id` 形如 `skill:xxx` 拆出）；
   *  技能→下载包并落盘入库；插件→下载包并复用插件安装流程；连接器→写 MCP 配置（默认不启用）。 */
  marketInstall: (data: {
    kind: MarketKind; ident: string; displayName?: string; description?: string;
  }) => post<{
    ok: boolean; kind: string; name: string; path?: string;
    skillId?:number; skills?: number; bytes?: number; connectors?: string[];
    /** plan-59-286：插件贡献的连接器数量（与连接器安装返回的 connectors 清单区分开） */
    connectorCount?: number;
    updated?: boolean; enabled?: boolean;
  }>("/market/install", {kind:data.kind,ident:data.ident,display_name:data.displayName,description:data.description}),

  // ── 数据库连接（plan-282-1441 #7，内置 MCP）──
  listDbConnections: (projectId: number) => get<DbConnectionOut[]>(`/db/connections?project_id=${projectId}`),
  createDbConnection: (data: {
    project_id: number; name: string; kind: string; host: string; port?: number;
    database?: string; username?: string; password?: string;
    params?: Record<string, unknown>; is_active?: boolean;
  }) => post<{ ok: boolean; id: number }>("/db/connections", data),
  updateDbConnection: (id: number, data: {
    name?: string; kind?: string; host?: string; port?: number; database?: string;
    username?: string; password?: string; params?: Record<string, unknown>; is_active?: boolean;
  }) => patch<{ ok: boolean }>(`/db/connections/${id}`, data),
  deleteDbConnection: (id: number) => del<{ ok: boolean }>(`/db/connections/${id}`),
  testDbConnection: (id: number) =>
    post<{ ok: boolean; server?: string; error?: string }>(`/db/connections/${id}/test`, {}),
  getDbPolicy: (projectId: number) => get<DbPolicyOut>(`/db/policy?project_id=${projectId}`),
  setDbPolicy: (projectId: number, data: Partial<DbPolicyOut>) =>
    put<DbPolicyOut>(`/db/policy?project_id=${projectId}`, data),
  scanProjectRules: (id: number) => get<string[]>(`/projects/${id}/scan-rules`),
  getProjectTree: (id: number, depth = 8, showHidden = false) =>
    get<ProjectTreeOut>(`/projects/${id}/tree?depth=${depth}&show_hidden=${showHidden ? "true" : "false"}`),
  /** 问题2: 轻量文件存在性校验（不读内容），供消息内文件链接判断是否可点击 */
  projectStat: (id: number, path: string) =>
    get<{ exists: boolean; is_dir: boolean }>(`/projects/${id}/stat?path=${encodeURIComponent(path)}`),
  /** 问题13: 按路径子串搜索项目内全部文件（@ 引用文件补全） */
  projectFileSearch: (id: number, q: string, limit = 100, showHidden = false, options: {
    sessionId?: number | null; mode?: "path" | "content" | "mention"; extension?: string; signal?: AbortSignal;
  } = {}) => {
    const params = new URLSearchParams({ q, limit: String(limit), show_hidden: String(showHidden) });
    if (options.sessionId != null) params.set("session_id", String(options.sessionId));
    if (options.mode) params.set("mode", options.mode);
    if (options.extension) params.set("extension", options.extension);
    return get<string[]>(`/projects/${id}/files/search?${params}`, options.signal);
  },
  projectFileCreate: (id: number, data: { path: string; type: "file" | "dir"; content?: string; session_id?: number | null }) =>
    post<{ ok: boolean; path: string; relative_path: string; type: "file" | "dir" }>(`/projects/${id}/files/create`, data),
  projectFileRename: (id: number, data: { src: string; dst: string; session_id?: number | null }) =>
    post<{ ok: boolean; path: string; relative_path: string; type: "file" | "dir" }>(`/projects/${id}/files/rename`, data),
  projectFileDelete: (id: number, data: { path: string; recursive?: boolean; permanent?: boolean; session_id?: number | null }) =>
    post<{ ok: boolean; path: string; trashed: boolean }>(`/projects/${id}/files/delete`, data),
  projectFileDuplicate: (id: number, data: { path: string; dst?: string; session_id?: number | null }) =>
    post<{ ok: boolean; path: string; relative_path: string; type: "file" | "dir" }>(`/projects/${id}/files/duplicate`, data),
  readProjectFile: (id: number, path: string) =>
    get<{ path: string; content: string; size: number; truncated: boolean; language: string | null }>(
      `/projects/${id}/read-file?path=${encodeURIComponent(path)}`,
    ),
};

export { workspacesApi };
