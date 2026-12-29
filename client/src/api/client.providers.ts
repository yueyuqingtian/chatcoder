import type { ModelOut, ProviderOut, ProviderCredentialOut, ScannedModel } from "@chatcoder/shared";
import { del, get, getSettings, patch, post } from "./client.transport";
import {
    type AntigravityQuotaOut, type KiroQuotaOut, type Ta3ModelStatusOut, type Ta3QuotaActionResult,
    type Ta3QuotaOut, type Ta3QuotaTrendOut,
  } from "./client.providerTypes";
import { type DiagnosticsOut, type UpdateCheckOut } from "./client.workspaceTypes";

const providersApi = {

  // ── 模型 ──
  listModels: (signal?: AbortSignal) => getSettings<ModelOut[]>("/models", signal),
  createModel: (data: {
    name: string; provider?: string; provider_id?: number; base_url?: string; intelligence_level?: number;
    context_window?: number; source_type?: string; is_active?: boolean; is_multimodal?: boolean;
    api_format?: string; api_key?: string; reasoning_efforts?: string[];
  }) => post<ModelOut>("/models", data),
  updateModel: (id: number, data: Record<string, unknown>) => patch<ModelOut>(`/models/${id}`, data),
  deleteModel: (id: number) => del<{ ok: boolean }>(`/models/${id}`),

  // ── 供应商 ──
  listProviders: (signal?: AbortSignal) => getSettings<ProviderOut[]>("/providers", signal),
  createProvider: (data: { name: string; base_url?: string; api_key?: string; api_format?: string; is_active?: boolean; ta3_alt_base_urls?: string[] }) =>
    post<ProviderOut>("/providers", data),
  updateProvider: (id: number, data: Record<string, unknown>) => patch<ProviderOut>(`/providers/${id}`, data),
  deleteProvider: (id: number) => del<{ ok: boolean }>(`/providers/${id}`),
  /** plan-41-225: 保存供应商顺序（模型页左列拖拽排序，数组下标即目标顺序） */
  reorderProviders: (ids: number[]) =>
    post<{ ok: boolean; updated: number }>("/providers/reorder", { ids }),
  scanProviderModels: (id: number) => post<{ models: ScannedModel[] }>(`/providers/${id}/scan`, {}),
  listProviderModels: (id: number, signal?: AbortSignal) => getSettings<ModelOut[]>(`/providers/${id}/models`, signal),
  bulkSaveProviderModels: (id: number, models: Array<{
    name: string; is_active?: boolean; context_window?: number; is_multimodal?: boolean; reasoning_efforts?: string[];
  }>) => post<ModelOut[]>(`/providers/${id}/models`, { models }),
  /** plan-20261123-ux-fixes：批量修改/删除供应商下多个模型 */
  batchUpdateProviderModels: (id: number, data: {
    model_ids: number[];
    is_active?: boolean;
    is_multimodal?: boolean;
    context_window?: number;
    reasoning_efforts?: string[];
  }) => patch<ModelOut[]>(`/providers/${id}/models/batch`, data),
  batchDeleteProviderModels: (id: number, modelIds: number[]) =>
    post<{ ok: boolean; deleted: number }>(`/providers/${id}/models/batch-delete`, { model_ids: modelIds }),

  // ── plan-248-1258 M2.2/M2.3: 供应商凭据（多 Key/多账号）与代理 ──
  listProviderCredentials: (id: number, signal?: AbortSignal) => getSettings<ProviderCredentialOut[]>(`/providers/${id}/credentials`, signal),
  revealProviderCredentialKey: (credentialId: number) =>
    get<{ api_key: string }>(`/credentials/${credentialId}/reveal`),
  createProviderCredential: (id: number, data: {
    label?: string; api_key?: string; token_ref?: string; priority?: number; is_active?: boolean;
  }) => post<ProviderCredentialOut>(`/providers/${id}/credentials`, data),
  updateProviderCredential: (credentialId: number, data: Record<string, unknown>) =>
    patch<ProviderCredentialOut>(`/credentials/${credentialId}`, data),
  deleteProviderCredential: (credentialId: number) => del<{ ok: boolean }>(`/credentials/${credentialId}`),
  /** plan-565-2323 G3：手动复位凭据（清冷却与错误、恢复可用）——「暂缓使用」账号的入口 */
  resetProviderCredential: (credentialId: number) =>
    post<ProviderCredentialOut>(`/credentials/${credentialId}/reset`, {}),
  testProviderProxy: (id: number) =>
    post<{ ok: boolean; latency_ms: number; proxy: string | null; error: string | null }>(`/providers/${id}/proxy-test`, {}),

  // ── ta3（Ta+3 牛码）供应商（v23）──
  ta3LoginStart: (id: number) => post<{
    status: string; authorize_url?: string; state?: string; port?: number; expires_in?: number;
    account?: Record<string, unknown> | null;
  }>(`/providers/${id}/ta3/login/start`, {}),
  ta3LoginCancel: (id: number) => post<{ ok: boolean }>(`/providers/${id}/ta3/login/cancel`, {}),
  ta3LoginStatus: (id: number) => get<{ status: string; account?: Record<string, unknown> | null; error?: string | null }>(`/providers/${id}/ta3/login/status`),
  ta3Logout: (id: number) => post<{ ok: boolean }>(`/providers/${id}/ta3/logout`, {}),
  ta3Sync: (id: number) => post<{ synced: number; models: Array<{ name: string }> }>(`/providers/${id}/ta3/sync`, {}),
  // ── ta3 额度与用量 / 模型状态 / 后台网页（plan-270-1358，对齐 Ta+3 v0.4.6 quotaService）──
  ta3Quota: (id: number, opts?: { force?: boolean }) =>
    get<Ta3QuotaOut>(`/providers/${id}/ta3/quota${opts?.force ? "?force=true" : ""}`),
  ta3QuotaTrend: (id: number, opts?: {
    period?: "DAILY" | "MONTHLY"; startDate?: string; endDate?: string; callSource?: string;
  }) => {
    const qs = new URLSearchParams();
    if (opts?.period) qs.set("period", opts.period);
    if (opts?.startDate) qs.set("start_date", opts.startDate);
    if (opts?.endDate) qs.set("end_date", opts.endDate);
    if (opts?.callSource) qs.set("call_source", opts.callSource);
    const q = qs.toString();
    return get<Ta3QuotaTrendOut>(`/providers/${id}/ta3/quota/trend${q ? `?${q}` : ""}`);
  },
  ta3QuotaOverdraft: (id: number, remark = "") =>
    post<Ta3QuotaActionResult>(`/providers/${id}/ta3/quota/overdraft`, { remark }),
  ta3QuotaReset: (id: number, windowType: "WEEKLY" | "MONTHLY", remark = "") =>
    post<Ta3QuotaActionResult>(`/providers/${id}/ta3/quota/reset`, { window_type: windowType, remark }),
  ta3ModelStatus: (id: number, opts?: { model?: string; protocol?: "OPENAI" | "ANTHROPIC"; force?: boolean }) => {
    const qs = new URLSearchParams();
    if (opts?.model) qs.set("model", opts.model);
    if (opts?.protocol) qs.set("protocol", opts.protocol);
    if (opts?.force) qs.set("force", "true");
    const q = qs.toString();
    return get<Ta3ModelStatusOut>(`/providers/${id}/ta3/model-status${q ? `?${q}` : ""}`);
  },
  ta3AdminWeb: (id: number) => post<{ ok: boolean; url: string }>(`/providers/${id}/ta3/admin-web`, {}),

  // ── kiro（AWS Kiro）供应商（v26）：账号登录型，导入本机 Kiro 登录态 ──
  kiroLoginStart: (id: number) => post<{
    status: string; account?: Record<string, unknown> | null;
    region?: string | null; error?: string | null;
  }>(`/providers/${id}/kiro/login/start`, {}),
  kiroLoginCancel: (id: number) => post<{ ok: boolean }>(`/providers/${id}/kiro/login/cancel`, {}),
  kiroLoginStatus: (id: number) => get<{
    status: string; account?: Record<string, unknown> | null;
    region?: string | null; error?: string | null;
  }>(`/providers/${id}/kiro/login/status`),
  kiroLogout: (id: number) => post<{ ok: boolean }>(`/providers/${id}/kiro/logout`, {}),
  kiroSync: (id: number) =>
    post<{ synced: number; models: Array<{ name: string; model_id: string }> }>(`/providers/${id}/kiro/sync`, {}),
  /** 剩余积分（GetUsageLimits）；force=true 跳过 10s 缓存 */
  kiroQuota: (id: number, opts?: { force?: boolean }) =>
    get<KiroQuotaOut>(`/providers/${id}/kiro/quota${opts?.force ? "?force=true" : ""}`),

  // ── antigravity（Google Antigravity）供应商：账号登录型，两条登录路径 ──
  /** 主路径：导入本机 Antigravity 客户端登录态。注意后端在本机无登录态时返回 200 + ok=false + error，
   *  只有服务端异常才是 HTTPException，所以两条失败通道都要处理。 */
  antigravityLoginImport: (id: number) => post<{
    ok: boolean; account?: string; project?: string; tier?: string; error?: string | null;
  }>(`/providers/${id}/antigravity/login/import`, {}),
  /** 兜底路径：应用内独立 Google OAuth，返回 auth_url 由前端 window.open 打开 */
  antigravityLoginStart: (id: number) => post<{
    ok: boolean; auth_url?: string | null; state?: string | null; error?: string | null;
  }>(`/providers/${id}/antigravity/login/start`, {}),
  antigravityLoginStatus: (id: number) => get<{
    status: "pending" | "success" | "failed" | "cancelled" | "idle";
    message?: string; account?: string;
  }>(`/providers/${id}/antigravity/login/status`),
  antigravityLoginCancel: (id: number) => post<{ ok: boolean }>(`/providers/${id}/antigravity/login/cancel`, {}),
  antigravityLogout: (id: number) => post<{ ok: boolean }>(`/providers/${id}/antigravity/logout`, {}),
  antigravitySync: (id: number) =>
    post<{ ok: boolean; added: number; total: number; error?: string | null }>(`/providers/${id}/antigravity/sync`, {}),
  /** 账号配额（周限额 + 5 小时限额，与 Antigravity 客户端同源）；force=true 跳过后端 30s 缓存，
   *  credentialId 指定多账号场景下的目标凭据。注意查询失败也是 200 + ok=false + error，与上面一样有两条失败通道。 */
  antigravityQuota: (id: number, force = false, credentialId?: number | null) => {
    const qs = new URLSearchParams();
    if (force) qs.set("force", "true");
    if (credentialId != null) qs.set("credential_id", String(credentialId));
    const q = qs.toString();
    return get<AntigravityQuotaOut>(`/providers/${id}/antigravity/quota${q ? `?${q}` : ""}`);
  },

  // ── workbuddy（腾讯 CodeBuddy/WorkBuddy）供应商（v24）──
  // plan-271-1364: 每次 loginStart 视为「登录一个新账号」，成功后新建凭据行
  workbuddyLoginStart: (id: number) => post<{
    status: string; auth_url?: string; state?: string; expires_in?: number;
    account?: Record<string, unknown> | null;
    credential_id?: number | null; account_label?: string | null;
  }>(`/providers/${id}/workbuddy/login/start`, {}),
  workbuddyLoginCancel: (id: number) => post<{ ok: boolean }>(`/providers/${id}/workbuddy/login/cancel`, {}),
  workbuddyLoginStatus: (id: number) => get<{
    status: string; account?: Record<string, unknown> | null; error?: string | null;
    credential_id?: number | null; account_label?: string | null;
  }>(`/providers/${id}/workbuddy/login/status`),
  /** credentialId 给定 = 只退该账号；不传 = 退出全部账号（兼容旧行为） */
  workbuddyLogout: (id: number, credentialId?: number) =>
    post<{ ok: boolean }>(`/providers/${id}/workbuddy/logout${credentialId != null ? `?credential_id=${credentialId}` : ""}`, {}),
  workbuddySync: (id: number, credentialId?: number) =>
    post<{ synced: number; models: Array<{ name: string }> }>(`/providers/${id}/workbuddy/sync${credentialId != null ? `?credential_id=${credentialId}` : ""}`, {}),
  // plan-248-1258 M2.6: 积分余额查询与 Buddy 加油站签到
  workbuddyCredits: (id: number, opts?: { credentialId?: number; refresh?: boolean }) => {
    const qs = new URLSearchParams();
    if (opts?.credentialId != null) qs.set("credential_id", String(opts.credentialId));
    if (opts?.refresh) qs.set("refresh", "true");
    const q = qs.toString();
    return get<{ credentials: Array<{
      credential_id: number | null; label: string | null; credits: number | null;
      account: Record<string, unknown> | null; logged_in: boolean;
    }> }>(`/providers/${id}/workbuddy/credits${q ? `?${q}` : ""}`);
  },
  workbuddyCheckin: (id: number, credentialId?: number) =>
    post<{ results: Array<{ credential_id: number | null; label?: string | null; status: string; credit?: number | null; credits?: number | null; message?: string | null; error?: string | null }> }>(
      `/providers/${id}/workbuddy/checkin${credentialId != null ? `?credential_id=${credentialId}` : ""}`, {}),

  // ── trae（TRAE SOLO CN）供应商（v25）──
  traeLoginStart: (id: number) => post<{
    status: string; authorize_url?: string; state?: string; port?: number; expires_in?: number;
    account?: Record<string, unknown> | null;
  }>(`/providers/${id}/trae/login/start`, {}),
  traeLoginCancel: (id: number) => post<{ ok: boolean }>(`/providers/${id}/trae/login/cancel`, {}),
  traeLoginStatus: (id: number) => get<{ status: string; account?: Record<string, unknown> | null; error?: string | null }>(`/providers/${id}/trae/login/status`),
  traeLogout: (id: number) => post<{ ok: boolean }>(`/providers/${id}/trae/logout`, {}),
  traeSync: (id: number) => post<{ synced: number; models: Array<{ name: string }> }>(`/providers/${id}/trae/sync`, {}),

  // ── 诊断 ──
  runDiagnostics: () => get<DiagnosticsOut>("/diagnostics"),
  runDiagnosticsWithInventory: () =>
    get<DiagnosticsOut & { checkpoint_inventory?: unknown }>("/diagnostics?include_checkpoint_inventory=1"),
  updateCheck: () => get<UpdateCheckOut>("/update-check"),
  /** plan-88: 手动触发 checkpoint 垃圾回收（不传 workspace=全部活跃项目） */
  cleanupCheckpoints: (workspace?: string) =>
    post<{
      ok: boolean;
      /** plan-20261115：后端即使没删任何文件也会回传 workspace 与 kept，
       *  前端据此区分「清理失败」与「本来就没可删的（保留期内）」。 */
      results: Array<{ workspace?: string; deleted?: number; orphans?: number; expired?: number; overflow?: number; kept?: number }>;
      retention_days?: number;
    }>(
      `/diagnostics/checkpoints/cleanup${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
    ),
};

export { providersApi };
