import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type ModelOut, type ProviderCredentialOut, type ProviderOut } from "../../api/client";
import { OAUTH_FORMATS } from "../chat/modelGroups";
import { OAUTH_DEFAULT_BASE, describeAntigravityAccount, notify } from "./ModelsPanel.shared";

// ─────────────────────────────────────────────
// 主面板
// ─────────────────────────────────────────────
function useModelsPanelProvider() {
  const [providers, setProviders] = useState<ProviderOut[]>([]);
  const [independentModels, setIndependentModels] = useState<ModelOut[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [providerModels, setProviderModels] = useState<ModelOut[]>([]);
  const [credentials, setCredentials] = useState<ProviderCredentialOut[]>([]);
  const [listState, setListState] = useState<"loading" | "ready" | "error">("loading");
  const [modelsError, setModelsError] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailProviderId, setDetailProviderId] = useState<number | null>(null);
  /** plan-565-2323 G2：账号列表请求失败的原因。空态据此区分「真的没有账号」与「加载失败」，
   *  此前两者都走「暂无账号」，把一次请求失败显示成了没有账号。 */
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const detailRequestId = useRef(0);
  /** plan-537-2245：详情滚动容器。切换供应商时要回到顶部——此前不重置，
   *  切到内容较少的供应商会停在底部看到一片空白。 */
  const detailScrollRef = useRef<HTMLElement>(null);
  const detailCache = useRef(new Map<number, { models: ModelOut[]; credentials: ProviderCredentialOut[] }>());

  const [showProviderForm, setShowProviderForm] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderOut | null>(null);
  const [scanningProvider, setScanningProvider] = useState<ProviderOut | null>(null);
  const [editingModel, setEditingModel] = useState<ModelOut | null>(null);
  const [targetProviderForModel, setTargetProviderForModel] = useState<ProviderOut | null>(null);
  const [showModelForm, setShowModelForm] = useState(false);
  const [showCredForm, setShowCredForm] = useState(false);
  const [editingCred, setEditingCred] = useState<ProviderCredentialOut | null>(null);
  // plan-20261123-ux-fixes：模型批量管理态（切换供应商自动重置）
  const [batchMode, setBatchMode] = useState(false);
  const [selectedModelIds, setSelectedModelIds] = useState<Set<number>>(() => new Set());
  const [batchQuery, setBatchQuery] = useState("");
  const [showBatchModal, setShowBatchModal] = useState(false);
  const lastPickedIndexRef = useRef<number | null>(null);
  const batchShiftRef = useRef(false);

  // 登录/同步状态（ta3/workbuddy/trae 共用：providerId → phase）
  const [authStatus, setAuthStatus] = useState<Record<number, { phase: "idle" | "pending" | "done" | "failed"; label?: string; error?: string }>>({});
  const loginSequence = useRef<Record<number, number>>({});
  const [syncBusy, setSyncBusy] = useState<number | null>(null);
  const [proxyTest, setProxyTest] = useState<string | null>(null);

  const [confirmDialog, setConfirmDialog] = useState<{
    open: boolean; title: string; message: string; danger?: boolean; onConfirm: () => Promise<void> | void;
  }>({ open: false, title: "", message: "", onConfirm: () => {} });

  // plan-41-225（右列照图）：名称常态为「标题 + 铅笔」（点击才编辑）、
  // Key 为密码框（可显隐）、多凭据收进附属入口（主区只留一个 Key 框）。
  const [renamingName, setRenamingName] = useState(false);
  /** plan-537-2245：进入编辑前的名称快照。onChange 会实时把新名字写进 providers（左列同步变），
   *  所以 Esc 回滚与空值兜底都不能再读 selected.name——那时它已经被改掉了。 */
  const renameBaseRef = useRef("");
  /** Esc 已回滚并退出编辑：用来拦掉随后由卸载触发的 onBlur，避免又提交一次 */
  const renameCancelledRef = useRef(false);
  const [showKey, setShowKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copyingKey, setCopyingKey] = useState(false);
  const [showAllCreds, setShowAllCreds] = useState(false);

  const closeConfirm = () => setConfirmDialog((d) => ({ ...d, open: false }));

  const listRequest = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    try {
      const list = await api.listProviders(controller.signal);
      if (controller.signal.aborted) return;
      setProviders(list);
      setListState("ready");
      setSelectedId((cur) => (cur != null && list.some((p) => p.id === cur) ? cur : (list[0]?.id ?? null)));
      // plan-81-345: 清掉已删除供应商的详情缓存与登录态残留——SQLite 会复用被删供应商的 id，
      // 残留缓存会让之后新建的供应商原样显示旧 Key / 旧模型（“新增后凭空多出一个 Key”）。
      const alive = new Set(list.map((p) => p.id));
      for (const id of [...detailCache.current.keys()]) {
        if (!alive.has(id)) detailCache.current.delete(id);
      }
      setAuthStatus((prev) => {
        const stale = Object.keys(prev).filter((k) => !alive.has(Number(k)));
        if (stale.length === 0) return prev;
        const next = { ...prev };
        for (const k of stale) delete next[Number(k)];
        return next;
      });
    } catch {
      if (controller.signal.aborted) return;
      setListState("error");
    }
    try {
      const all = await api.listModels(controller.signal);
      if (!controller.signal.aborted) setIndependentModels(all.filter((model) => !model.provider_id));
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    void load();
    return () => listRequest.current?.abort();
  }, [load]);

  const selected = providers.find((p) => p.id === selectedId) || null;
  const isOAuth = !!selected && OAUTH_FORMATS.has(selected.api_format);
  /** 左列是否有可列内容。系统不支持「只加模型不加供应商」，所以有独立模型时必然也有供应商，
   *  判据只看 providers；两者都为空时不再渲染空左列——否则是「248px 空白栏 + 左上角一行暂无供应商」，
   *  而右侧大空态已经把同一件事说清楚了。 */
  const hasSideList = providers.length > 0;

  // workbuddy 供应商级积分合计（多账号时汇总展示在详情头部；全部未知时显示 --）
  // plan-565-2323 G2：只统计**可用**账号——后端现在会返回停用行，把停用账号的积分算进去
  // 会让用户以为总量还能用。
  const activeCredentials = credentials.filter((c) => c.is_active !== false);
  const creditValues = activeCredentials.map((c) => c.credits).filter((v): v is number => v != null);
  const totalCredits = creditValues.length > 0 ? creditValues.reduce((a, b) => a + Number(b), 0) : null;
  /** plan-41-225（右列照图）：主区密码框绑定的凭据（优先级最高的那条；无凭据时为 null） */
  const primaryCred = credentials.length > 0 ? credentials[0] : null;
  /** antigravity 档位 / project 常显行文案（非 antigravity 或两个字段都为空时为 ""） */
  const antigravityInfo = selected ? describeAntigravityAccount(selected) : "";

  // 选中供应商 → 拉取其模型与凭据。切换时保留旧详情直到新详情准备好，
  // 避免双栏右侧空白/高度跳变；requestId 防止慢响应回写到错误供应商。
  // 写操作完成后的静默刷新也必须属于当前供应商，否则会中止下一家正在进行的读取。
  const requestedProvider = useRef(selectedId);
  useLayoutEffect(() => {
    requestedProvider.current = selectedId;
    return () => { requestedProvider.current = null; };
  }, [selectedId]);
  const detailRequest = useRef<AbortController | null>(null);
  const loadDetail = useCallback(async (p: ProviderOut | null, force = false, silent = false) => {
    if (p && requestedProvider.current !== p.id) {
      if (force) detailCache.current.delete(p.id);
      return;
    }
    const requestId = ++detailRequestId.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    if (!p) {
      setDetailProviderId(null);
      setModelsError(false);
      setDetailLoading(false);
      setProviderModels([]);
      setCredentials([]);
      setCredentialsError(null);
      return;
    }
    const cached = detailCache.current.get(p.id);
    if (cached && !force) {
      setModelsError(false);
      setProviderModels(cached.models);
      setCredentials(cached.credentials);
      setCredentialsError(null);
      setDetailProviderId(p.id);
      setDetailLoading(false);
      return;
    }
    // plan-114-449：silent 刷新（保存后的后台同步）不切加载态，避免每次修改都闪一下。
    // plan-537-2245：非 silent 的加载 = 切换供应商/首次打开。此时必须先清空旧数据——
    // 此前只置 loading、保留 A 的模型与凭据，B 还没回来时右列显示的是 A 的内容，
    // 用户可能对别家的模型执行停用或删除。silent 刷新不清（是同一家的数据，清了会整块闪）。
    if (!silent) {
      setModelsError(false);
      setDetailLoading(true);
      setProviderModels([]);
      setCredentials([]);
      // 上一次的失败状态属于上一家供应商，切过来时必须清掉，否则会在新空态里闪一下「加载失败」
      setCredentialsError(null);
    }
    setDetailProviderId(p.id);
    try {
      const [modelsResult, credentialsResult] = await Promise.allSettled([
        api.listProviderModels(p.id, controller.signal),
        api.listProviderCredentials(p.id, controller.signal),
      ]);
      if (controller.signal.aborted || requestId !== detailRequestId.current) return;
      // plan-565-2323 G2：失败的一侧不再折成空数组落库。此前任何一侧失败都被当成「空数据」写进
      // detailCache，之后非 force 刷新一直命中空缓存，界面长期显示「暂无账号」——而供应商其实
      // 还有账号（停用的账号原本也被后端过滤，两处叠加后彻底看不出问题）。
      // 现在只落成功的数据，失败侧保留原值，失败本身交给页内提示 + 重试入口表达。
      const models = modelsResult.status === "fulfilled" ? modelsResult.value : null;
      const nextCredentials = credentialsResult.status === "fulfilled" ? credentialsResult.value : null;
      setModelsError(!models);
      if (models) setProviderModels(models);
      if (nextCredentials) setCredentials(nextCredentials);
      if (credentialsResult.status === "rejected") {
        const reason = String(credentialsResult.reason ?? "请点击重试");
        setCredentialsError(reason);
        // 复用面板既有的全局 Toast（notify）；凭据区另有常驻的失败行 + 重试按钮
        notify(`账号列表加载失败：${reason}`);
      } else {
        setCredentialsError(null);
      }
      if (models && nextCredentials) {
        detailCache.current.set(p.id, { models, credentials: nextCredentials });
      } else {
        // 部分失败不应把旧缓存标为健康；当前画面保留可用侧，返回本页时重试。
        detailCache.current.delete(p.id);
      }
    } finally {
      if (requestId === detailRequestId.current) setDetailLoading(false);
    }
  }, []);
  useEffect(() => {
    void loadDetail(selected);
    return () => detailRequest.current?.abort();
  }, [selectedId, loadDetail]);

  // plan-116-456：kiro 的 Base URL 允许留空（端点按区域推导），但空值会让用户
  // 困惑（实测反馈），通用路径（如「测试连接」）也无从下手。详情打开且为空时按
  // 账号实际 region 补写内置端点；每供应商只自动补一次，用户手改的值不再干预。
  const kiroBaseInitRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (!selected || detailLoading) return;
    if (selected.api_format !== "kiro" || (selected.base_url || "").trim()) return;
    const pid = selected.id;
    if (kiroBaseInitRef.current.has(pid)) return;
    kiroBaseInitRef.current.add(pid);
    void (async () => {
      let region = "";
      try {
        const st = await api.kiroLoginStatus(pid);
        region = (st.region || "").trim();
      } catch { /* 未登录/请求失败：回落默认区域 */ }
      const base = region ? `https://q.${region}.amazonaws.com` : OAUTH_DEFAULT_BASE.kiro;
      try {
        const updated = await api.updateProvider(pid, { base_url: base });
        setProviders((prev) => prev.map((p) => (p.id === pid ? { ...p, ...updated } : p)));
        await loadDetail(updated, true, true);
      } catch { /* 回填失败不打扰：端点仍按区域自动推导，功能不受影响 */ }
    })();
  }, [selected, detailLoading, loadDetail]);

  // 切换供应商时重置「编辑名称 / 显示密钥 / 展开多凭据 / 批量管理」临时态，避免串到下一家
  useEffect(() => {
    setRenamingName(false);
    setShowKey(false);
    setRevealedKey(null);
    setShowAllCreds(false);
    setBatchMode(false);
    setSelectedModelIds(new Set());
    setBatchQuery("");
    setShowBatchModal(false);
    lastPickedIndexRef.current = null;
    // plan-537-2245：重命名的快照与取消标记同属临时态，切走必须清，
    // 否则上一家的快照会当成下一家改名时的回滚目标
    renameBaseRef.current = "";
    renameCancelledRef.current = false;
    // plan-537-2245：详情滚动位置回到顶部——两家内容高度不同，不复位会停在底部空白处
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
  }, [selectedId]);

  // 模型列表变化（删除 / 刷新）时裁剪已失效的勾选 id
  useEffect(() => {
    setSelectedModelIds((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(providerModels.map((m) => m.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [providerModels]);

  const visibleProviderModels = useMemo(() => {
    if (!batchMode) return providerModels;
    const q = batchQuery.trim().toLowerCase();
    if (!q) return providerModels;
    return providerModels.filter((m) => m.name.toLowerCase().includes(q));
  }, [batchMode, batchQuery, providerModels]);

  const selectedBatchModels = useMemo(
    () => providerModels.filter((m) => selectedModelIds.has(m.id)),
    [providerModels, selectedModelIds],
  );

  const visibleSelectedCount = useMemo(
    () => visibleProviderModels.reduce((acc, m) => acc + (selectedModelIds.has(m.id) ? 1 : 0), 0),
    [visibleProviderModels, selectedModelIds],
  );
  const allVisibleSelected = visibleProviderModels.length > 0 && visibleSelectedCount === visibleProviderModels.length;
  const someVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount < visibleProviderModels.length;

  const toggleBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) {
        setSelectedModelIds(new Set());
        setBatchQuery("");
        lastPickedIndexRef.current = null;
      }
      return !prev;
    });
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    setSelectedModelIds((prev) => {
      const next = new Set(prev);
      for (const m of visibleProviderModels) {
        if (checked) next.add(m.id);
        else next.delete(m.id);
      }
      return next;
    });
  };
  return {
    providers, setProviders, independentModels, selectedId, setSelectedId, providerModels, setProviderModels,
    listState, modelsError, credentials, setCredentials, detailLoading, detailProviderId, credentialsError, busy, setBusy, detailScrollRef,
    detailCache, showProviderForm, setShowProviderForm, editingProvider, setEditingProvider, scanningProvider,
    setScanningProvider, editingModel, setEditingModel, targetProviderForModel, setTargetProviderForModel,
    showModelForm, setShowModelForm, showCredForm, setShowCredForm, editingCred, setEditingCred, batchMode,
    selectedModelIds, setSelectedModelIds, batchQuery, setBatchQuery, showBatchModal, setShowBatchModal,
    lastPickedIndexRef, batchShiftRef, authStatus, setAuthStatus, loginSequence, syncBusy, setSyncBusy, proxyTest,
    setProxyTest, confirmDialog, setConfirmDialog, renamingName, setRenamingName, renameBaseRef,
    renameCancelledRef, showKey, setShowKey, revealedKey, setRevealedKey, copyingKey, setCopyingKey, showAllCreds,
    setShowAllCreds, closeConfirm, load, selected, isOAuth, hasSideList, activeCredentials, totalCredits,
    primaryCred, antigravityInfo, loadDetail, visibleProviderModels, selectedBatchModels, allVisibleSelected,
    someVisibleSelected, toggleBatchMode, toggleSelectAllVisible,
  } as const;
}

export { useModelsPanelProvider };
