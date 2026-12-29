import { displayCache, menuProjection } from "./client.menu";
import { baseForFetch, del, get, getSettings, patch, post, put, toApiError } from "./client.transport";
import {
    type CommunityBlocklistOut, type CommunityDetailOut, type CommunityInstallOut, type CommunityListOut,
    type McpServerOut, type MicroAppDetailOut, type MicroAppImportOut, type MicroAppListOut,
    type MicroAppRemoveOut, type MicroAppValidateOut, type ScanResult, type SkillOut,
  } from "./client.workspaceTypes";
import { type UploadOut } from "./client.providerTypes";

import { inventory,connectionLabel } from "../../../frontend/src/core/inventory";
function inventoryPath(kind:"skills"|"mcp-servers",id?:number){
  if(id!==undefined&&(!Number.isSafeInteger(id)||id<=0))throw Error("无效的目录编号");
  return "/"+kind+"?summary=true"+(id===undefined?"":"&id="+id);
}

const extensionsApi = {
  // 安装清单不拉取技能正文或连接器环境。旧服务忽略查询参数时同样先投影再入状态。
  skillInventory:(signal:AbortSignal,id?:number)=>get<SkillOut[]>(inventoryPath("skills",id),signal).then(inventory),
  serverInventory:(signal:AbortSignal,id?:number)=>get<McpServerOut[]>(inventoryPath("mcp-servers",id),signal).then(inventory),
  skillLocation:async(id:number,name:string,signal:AbortSignal)=>{
    const items=await get<SkillOut[]>("/skills?id="+id,signal);
    return items.find(it=>it.id===id&&it.name===name)?.path||"";
  },
  connectionLocation:async(id:number,name:string,signal:AbortSignal)=>{
    const items=await get<McpServerOut[]>("/mcp-servers?id="+id,signal);
    const item=items.find(it=>it.id===id&&it.name===name);
    return item?connectionLabel(item):"";
  },
  databaseConfiguration:async(id:number,signal:AbortSignal)=>{
    const items=await get<McpServerOut[]>("/mcp-servers?id="+id,signal);
    return items.find(it=>it.id===id&&it.name==="database");
  },

  // ── plan-230-1144 M3: 符号索引状态 / 手动重建 ──
  /** 单工作区索引摘要。注：设置页已不再展示索引摘要（统一收敛到「索引库」），
   * 本封装保留供诊断/排障脚本等调用；界面请用 symbolIndexWorkspaces。 */
  symbolIndexStatus: (workspace?: string) =>
    get<{ ok: boolean; workspace?: string; available?: boolean; files?: number; symbols?: number; last_updated?: number | null; error?: string }>(
      `/diagnostics/symbol-index${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
    ),
  symbolIndexRebuild: (workspace?: string) =>
    post<{ ok: boolean; workspace?: string; submitted?: boolean; status?: string; message?: string; error?: string }>(
      `/diagnostics/symbol-index/rebuild${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
      {},
    ),

  // ── plan-248-1258 M3.2/M3.4: 代码符号索引（每工作区开关 + 索引库页面）──
  symbolIndexWorkspaces: () =>
    get<{ workspaces: Array<{
      workspace: string; name: string; enabled: boolean; status: string;
      files: number; symbols: number; last_updated: number | null;
      progress: number; error: string | null; exists?: boolean;
      /** 进行中的实时计数（仅索引中非 0） */
      files_scanned?: number; files_total?: number;
    }> }>("/symbol-index/workspaces"),
  symbolIndexEnable: (workspace: string) =>
    post<{ error?: string | null }>("/symbol-index/enable", { workspace }),
  symbolIndexDisable: (workspace: string) =>
    post<{ error?: string | null }>("/symbol-index/disable", { workspace }),
  symbolIndexSearch: (workspace: string, query: string, kind?: string) =>
    get<{ hits: Array<{
      file_path: string; kind: string; name: string; qualified_name?: string | null;
      line_start: number; line_end: number; signature?: string | null;
    }> }>(`/symbol-index/search?workspace=${encodeURIComponent(workspace)}&query=${encodeURIComponent(query)}${kind ? `&kind=${encodeURIComponent(kind)}` : ""}`),

  // ── plan-20261009-ui U1: 选择本机文件夹（桌面版走 Electron 选择器；浏览器环境由本机后端代为弹出系统选择窗口） ──
  /** 让本机后端弹出系统自带的「选择文件夹」窗口（阻塞到用户选完 / 取消）；
   *  unsupported=true 表示当前环境弹不出（后端不在本机 / 无桌面会话），调用方回落到 browseDirs 的自绘浏览器 */
  pickDirectory: (initial?: string) =>
    post<{ path: string | null; canceled: boolean; unsupported: boolean; reason: string }>(
      "/utils/pick-directory",
      { title: "选择文件夹", initial: initial || undefined },
    ),
  /** 自绘目录浏览器的数据源（仅 pickDirectory 不可用时使用） */
  browseDirs: (path = "", showHidden = false) =>
    get<{
      path: string;
      /** 上一级；"" = 回到根（盘符 / 此电脑）；null = 当前就是根 */
      parent: string | null;
      crumbs: Array<{ name: string; path: string }>;
      entries: Array<{ name: string; path: string }>;
      places: Array<{ name: string; path: string }>;
      truncated: boolean;
    }>(`/utils/browse-dirs?path=${encodeURIComponent(path)}${showHidden ? "&show_hidden=true" : ""}`),
  /** 浏览器拖入文件夹时读不到绝对路径：按名称 + 子项在本机常见位置定位 */
  resolveDir: (name: string, children: string[]) =>
    get<{ candidates: Array<{ name: string; path: string; score: number }> }>(
      `/utils/resolve-dir?name=${encodeURIComponent(name)}&children=${encodeURIComponent(children.slice(0, 80).join(","))}`,
    ),
  /** plan-20261018-turn-changes: 网页调试环境下用本机后端代开文件 / 目录
   *  （桌面版走 Electron IPC；后端只接受本机页面调用）。 */
  openPathOnHost: (path: string, target: "explorer" | "vscode" | "idea" | "terminal" = "explorer",
    owner?: { project_id: number; session_id?: number }) =>
    post<{ ok: boolean; error?: string }>("/utils/open-path", { ...owner, path, target }),

  // ── 技能 ──
  listSkillMenu: displayCache(signal =>
    getSettings<Parameters<typeof menuProjection>[0]>("/skills?summary=true", signal).then(menuProjection)),
  listSkills: (source?: string) =>
    get<SkillOut[]>(`/skills${source ? `?source=${source}` : ""}`),
  createSkill: (data: {
    name: string; display_name?: string; description?: string; content?: string;
    source?: string; trigger?: string; tools?: string[]; tags?: string[]; auto_load?: boolean;
  }) => post<SkillOut>("/skills", data),
  updateSkill: (id: number, data: {
    display_name?: string; description?: string; content?: string; trigger?: string;
    tools?: string[]; tags?: string[]; is_active?: boolean; auto_load?: boolean;
  }) => patch<SkillOut>(`/skills/${id}`, data),
  deleteSkill: (id: number) => del<{ ok: boolean }>(`/skills/${id}`),
  // plan-230-1144 M1.3: 手动刷新 MCP 工具清单（握手失败抛 400，前端展示健康状态）
  // plan-234-1171 R1: workspace 传项目工作区根——codegraph 依赖 rootUri 定位项目，
  // 且 args 中的 ${workspaceFolder} 需在服务端 spawn 前替换。
  refreshMcpTools: (id: number, workspace?: string) =>
    post<{ ok: boolean; count: number; server: McpServerOut }>(
      `/mcp-servers/${id}/refresh-tools${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
      {},
    ),

  // ── MCP ──
  listMcpMenu: displayCache(signal =>
    getSettings<Parameters<typeof menuProjection>[0]>("/mcp-servers?summary=true", signal).then(menuProjection)),
  listMcpServers: (source?: string) =>
    get<McpServerOut[]>(`/mcp-servers${source ? `?source=${source}` : ""}`),
  createMcpServer: (data: {
    name: string; display_name?: string; description?: string; source?: string;
    transport?: string; command?: string; args?: string[]; env?: Record<string, string>;
    url?: string; is_active?: boolean; path?: string;
  }) => post<McpServerOut>("/mcp-servers", data),
  updateMcpServer: (id: number, data: {
    display_name?: string; description?: string; transport?: string; command?: string;
    args?: string[]; env?: Record<string, string>; url?: string; is_active?: boolean;
  }, workspace?: string) => patch<McpServerOut>(
    `/mcp-servers/${id}${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`, data,
  ),
 deleteMcpServer: (id: number) => del<{ ok: boolean }>(`/mcp-servers/${id}`),
  scanMcpServers: () => post<Array<{
    name: string; transport: string; command: string | null;
    args: string[]; env: Record<string, string> | null; url: string | null;
    source_path: string;
  }>>("/mcp-servers/scan"),

  // ── 微应用库（plan-693-2868 §6.5 / §7 P4：`/api/microapps`，只读写本机库）──
  /** 已安装微应用列表（`GET /api/microapps`）。
   *
   *  plan-693-2868（P4）修正两处口径，与后端 `routers/microapps.py` 对齐：
   *  ① 响应是 `{apps, count, root}` 而不是裸数组——此前按数组声明，`store/microapps.ts`
   *     拿到对象后 `Array.isArray` 恒为 false，界面永远是「还没有微应用」（静默假空态）；
   *  ② 库根由这份响应的 `root` 给出（设置页「微应用库位置」直接展示它，不再前端拼路径）。
   *  空库返回 `{apps: [], count: 0}`，不是错误。 */
  listMicroApps: (query?: string) =>
    get<MicroAppListOut>(`/microapps${query ? `?q=${encodeURIComponent(query)}` : ""}`),
  /** 单个微应用详情：列表项 + manifest 原文 + 全部版本（删除单版本 / 查看详情用）。 */
  getMicroApp: (appId: string) =>
    get<MicroAppDetailOut>(`/microapps/${encodeURIComponent(appId)}`),
  /** 校验已装微应用（校验最高版本目录）：不通过也是 200 + ok=false + issues[]。 */
  validateMicroApp: (appId: string) =>
    post<MicroAppValidateOut>(`/microapps/${encodeURIComponent(appId)}/validate`, {}),
  /** 删除版本；`version="all"` 删掉整个 appId（D35 之外的本机库管理，与社区撤回无关）。 */
  removeMicroApp: (appId: string, version: string) =>
    del<MicroAppRemoveOut>(`/microapps/${encodeURIComponent(appId)}/${encodeURIComponent(version)}`),
  /** 导入本地 zip 包（multipart）：同名同版本已存在返回 409，导入后默认不启用。 */
  importMicroApp: async (file: File): Promise<MicroAppImportOut> => {
    const formData = new FormData();
    formData.append("file", file);
    // 导入链路要解压 + 校验 manifest，10s 默认超时不够（100MB 包按 §6.4 上限估算）
    const res = await fetch(`${await baseForFetch()}/microapps/import`, {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) {
      const detail = await res.text();
      throw toApiError(res, detail);
    }
    return res.json() as Promise<MicroAppImportOut>;
  },

  // ── 社区（plan-693-2868 §6.5 / §7 P5：`/api/community`，只读 + 下载安装）──
  /** 社区应用列表；`refresh=true` 跳过 TTL 缓存直接打远端（用户点「刷新」时用）。
   *  `enabled=false` 表示 `community_repo` 未配置 —— 前端据此隐藏社区入口（§7 P5-8）。 */
  listCommunityApps: (opts?: { query?: string; refresh?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.query) q.set("q", opts.query);
    if (opts?.refresh) q.set("refresh", "true");
    const qs = q.toString();
    return get<CommunityListOut>(`/community/list${qs ? `?${qs}` : ""}`);
  },
  /** 社区条目详情（索引条目 + 本机是否已装）。 */
  communityDetail: (appId: string, version: string) =>
    get<CommunityDetailOut>(
      `/community/detail?appId=${encodeURIComponent(appId)}&version=${encodeURIComponent(version)}`,
    ),
  /** 从社区安装：下载 → 校验 sha256/size → 解压 → 落库；装完默认不启用（§6.4）。 */
  installCommunityApp: (appId: string, version: string) =>
    post<CommunityInstallOut>("/community/install", { appId, version }),
  /** 读拉黑表（两档，D16）。 */
  getCommunityBlocklist: () => get<CommunityBlocklistOut>("/community/blocklist"),
  /** 写拉黑表（PUT 全量提交）：字段为 undefined 表示「本次不改这一档」，空数组表示清空。 */
  updateCommunityBlocklist: (data: { users?: string[]; apps?: string[] }) =>
    put<CommunityBlocklistOut>("/community/blocklist", data),
  /** 本机社区身份 `usr_<hex>`（首次调用时生成并落盘，幂等；发布时作 authorId，D15）。 */
  getCommunityIdentity: () => get<{ userId: string; createdAt?: string }>("/community/identity"),

  // ── 技能仓库（第15点：云端 git url 技能仓库）──
  listSkillRepos: () => get<Array<{ id: string; name: string; url: string; synced?: boolean; skill_count?: number }>>("/skills/repos"),
  createSkillRepo: (data: { url: string; name?: string }) => post<{ id: string; name: string; url: string }>("/skills/repos", data),
  syncSkillRepo: (repoId: string) => post<{ repo: Record<string, unknown>; skills: Array<{ name: string; display_name: string; description: string; path: string; content: string; trigger: string; tools: string[] }> }>(`/skills/repos/${repoId}/sync`),
  importRepoSkill: (repoId: string, skillName: string) => post<{ ok: boolean; id: number }>("/skills/repos/import", { repo_id: repoId, skill_name: skillName }),
  deleteSkillRepo: (repoId: string) => del<{ ok: boolean }>(`/skills/repos/${repoId}`),

  // ── 本地技能导入（v1.1：选择本地目录/md 文件导入技能）──
  importLocalSkill: (data: { path: string; mode?: "copy" | "link" }) =>
    post<{ ok: boolean; imported: string[]; skipped: string[]; count: number }>("/skills/import-local", data),

  /** 自动扫描外部工具（Claude/Codex/CodeBuddy/Qoder/Trae）的技能目录并同步入库。
   *  workspace 缺省时后端回退到最近使用的项目。 */
  scanSkills: (workspace?: string) =>
    post<ScanResult>(`/skills/scan${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`, {}),

  // ── 文件上传（v14: 附件统一为文件地址，不再传 base64）──
  uploadFile: async (file: File, signal?: AbortSignal): Promise<UploadOut> => {
    const formData = new FormData();
    formData.append("file", file);
    const base = await baseForFetch();
    signal?.throwIfAborted();
    const res = await fetch(`${base}/upload`, { method: "POST", body: formData, signal });
    if (!res.ok) {
      const body = await res.text();
      let detail = body;
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed.detail === "string") detail = parsed.detail;
      } catch { /* 非 JSON 错误保留原文 */ }
      throw new Error(detail || `上传失败（${res.status}）`);
    }
    return res.json();
  },

  // ── AI 规则（第8点：扫描多软件规则文档并按来源启停）──
  scanAiRules: (path?: string) =>
    get<Array<{ source: string; label: string; path: string; exists: boolean; kind: string }>>(
      `/settings/ai-rules/scan${path ? `?path=${encodeURIComponent(path)}` : ""}`
    ),
  getAiRules: (projectPath?: string) => get<{
    sources: Array<{ source: string; label: string; enabled: boolean }>;
    global_rules: string; workdir_rules: string; project_path: string;
  }>(`/settings/ai-rules${projectPath ? `?project_path=${encodeURIComponent(projectPath)}` : ""}`),
  // plan-234-1171 R7: project_path 决定项目规则归属；写入键与注入读取键同源
  setAiRules: (data: {
    enabled_sources?: string[]; global_rules?: string;
    workdir_rules?: string; project_path?: string;
  }) => put<{
    sources: Array<{ source: string; label: string; enabled: boolean }>;
    global_rules: string; workdir_rules: string; project_path: string;
  }>("/settings/ai-rules", data),
};

export { extensionsApi };
