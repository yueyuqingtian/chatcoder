import { useCallback, useEffect, useRef } from "react";
import { api, type ProviderCredentialOut, type ProviderOut } from "../../api/client";
import { IconTrash } from "../icons";
import { type MenuEntry } from "../ui";
import { useModelsPanelProvider } from "./ModelsPanel.Provider";
import { ANTIGRAVITY_POLL_DEADLINE_MS, ANTIGRAVITY_POLL_MS, notify } from "./ModelsPanel.shared";

function useModelsPanelOperations() {
  const fromProvider = useModelsPanelProvider();
  const {
    setProviders, selectedId, credentials, setCredentials, detailLoading, setBusy, selectedModelIds,
    setSelectedModelIds, lastPickedIndexRef, setAuthStatus, loginSequence, setSyncBusy, setProxyTest,
    setConfirmDialog, closeConfirm, load, selected, activeCredentials, loadDetail, visibleProviderModels,
  } = fromProvider;

  const togglePickModel = (modelId: number, rowIndex: number, shiftKey = false) => {
    setSelectedModelIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastPickedIndexRef.current != null && lastPickedIndexRef.current !== rowIndex) {
        const start = Math.min(lastPickedIndexRef.current, rowIndex);
        const end = Math.max(lastPickedIndexRef.current, rowIndex);
        const shouldSelect = !prev.has(modelId);
        for (let i = start; i <= end; i++) {
          const item = visibleProviderModels[i];
          if (!item) continue;
          if (shouldSelect) next.add(item.id);
          else next.delete(item.id);
        }
      } else if (next.has(modelId)) {
        next.delete(modelId);
      } else {
        next.add(modelId);
      }
      return next;
    });
    lastPickedIndexRef.current = rowIndex;
  };

  const batchMoreEntries: MenuEntry[] = [
    {
      key: "pick-active",
      label: "勾选全部已启用",
      onSelect: () => setSelectedModelIds(new Set(visibleProviderModels.filter((m) => m.is_active).map((m) => m.id))),
    },
    {
      key: "pick-inactive",
      label: "勾选全部已停用",
      onSelect: () => setSelectedModelIds(new Set(visibleProviderModels.filter((m) => !m.is_active).map((m) => m.id))),
    },
    {
      key: "clear-pick",
      label: "清空已选",
      disabled: selectedModelIds.size === 0,
      divider: true,
      onSelect: () => setSelectedModelIds(new Set()),
    },
    {
      key: "batch-delete",
      label: `删除所选（${selectedModelIds.size}）`,
      icon: <IconTrash size={13} />,
      danger: true,
      disabled: selectedModelIds.size === 0,
      onSelect: () => {
        if (!selected || selectedModelIds.size === 0) return;
        const ids = Array.from(selectedModelIds);
        setConfirmDialog({
          open: true,
          title: "批量删除模型",
          message: `确认删除选中的 ${ids.length} 个模型？删除后无法恢复。`,
          danger: true,
          onConfirm: async () => {
            closeConfirm();
            try {
              const res = await api.batchDeleteProviderModels(selected.id, ids);
              setSelectedModelIds(new Set());
              await loadDetail(selected, true, true);
              await load();
              notify(`已删除 ${res.deleted} 个模型`);
            } catch (e) {
              notify(String(e));
            }
          },
        });
      },
    },
  ];

  // plan-20261123-ux-fixes：按供应商维度为 patchProvider 分配单调序号，避免连续点击时旧响应覆盖新乐观状态
  const patchSeqRef = useRef<Record<number, number>>({});
  const patchProvider = async (id: number, data: Record<string, unknown>) => {
    const seq = (patchSeqRef.current[id] || 0) + 1;
    patchSeqRef.current[id] = seq;
    let rollbackItem: ProviderOut | undefined;
    setProviders((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      rollbackItem = p;
      return { ...p, ...data } as ProviderOut;
    }));
    try {
      const updated = await api.updateProvider(id, data);
      if (patchSeqRef.current[id] !== seq) return;
      setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...updated } : p)));
      if (selectedId === id && ("credential_strategy" in data || "api_format" in data)) {
        await loadDetail(updated, true, true);
      }
    } catch (e) {
      if (patchSeqRef.current[id] === seq && rollbackItem) {
        const snap = rollbackItem;
        setProviders((prev) => prev.map((p) => (p.id === id ? snap : p)));
      }
      notify(String(e));
    }
  };

  /** plan-565-2323 G3：手动复位凭据（清冷却与错误，恢复为可用）。
   *  此前「暂缓使用」的账号**没有任何入口**能变回可用，用户只能等它自己好或删掉重建。 */
  const handleResetCredential = async (c: ProviderCredentialOut) => {
    try {
      await api.resetProviderCredential(c.id);
      await loadDetail(selected, true, true);
      // 左列徽标（可用 / 停用数）同步——复位会改变可用数
      await load();
    } catch (e) { notify(String(e)); }
  };

  // ── workbuddy 积分：余额查询结果直接回写 UI，避免写引擎异步落库造成刷新后仍为空 ──
  const loadCredits = useCallback(async (p: ProviderOut, refresh = false) => {
    if (p.api_format !== "workbuddy") return;
    const providerId = p.id;
    try {
      const response = await api.workbuddyCredits(providerId, { refresh });
      if (selectedId !== providerId) return;
      setCredentials((prev) => {
        const byId = new Map(prev.map((c) => [c.id, c]));
        for (const item of response.credentials) {
          if (item.credential_id == null) continue;
          const old = byId.get(item.credential_id);
          if (old) byId.set(item.credential_id, { ...old, credits: item.credits });
        }
        return [...byId.values()];
      });
      // 旧版本 provider 级登录态没有 credential_id：将余额显示为一个明确的账号行。
      const legacy = response.credentials.find((item) => item.credential_id == null && item.logged_in);
      if (legacy && selectedId === providerId) {
        setCredentials((prev) => {
          const syntheticId = -providerId;
          const synthetic = {
            id: syntheticId,
            provider_id: providerId,
            label: legacy.label || "WorkBuddy 账号",
            has_api_key: false,
            api_key_preview: null,
            token_ref: "legacy-workbuddy-auth",
            priority: 0,
            is_active: true,
            status: "ok",
            last_error: null,
            cooldown_until: null,
            last_ok_at: null,
            credits: legacy.credits,
            extra: legacy.account,
          } as ProviderCredentialOut;
          const exists = prev.some((c) => c.id === syntheticId);
          return exists ? prev.map((c) => c.id === syntheticId ? { ...c, ...synthetic } : c) : [...prev, synthetic];
        });
      }
    } catch (e) { notify(String(e)); }
  }, [selectedId]);
  useEffect(() => {
    if (selected?.api_format === "workbuddy" && !detailLoading) void loadCredits(selected, false);
  }, [selectedId, selected?.api_format, detailLoading, loadCredits]);

  const handleCheckin = async (p: ProviderOut, credentialId?: number) => {
    // plan-565-2323 G2：不带 id 的批量签到只能作用于**可用**账号——后端不带 credential_id 时
    // 会给该供应商的全部凭据（含手动停用的）发签到请求。原实现会替用户去动已停用的账号，
    // 与「停用」的语义相违。所以这里由前端按可用账号逐个调用；无凭据的旧数据仍走不带 id 的路径
    // （后端会回落到 provider 级账号，不能因为前端过滤把这个兼容路径弄没）。
    let targets: number[] | null = null;
    if (credentialId != null) {
      targets = [credentialId];
    } else if (credentials.length > 0) {
      targets = activeCredentials.map((c) => c.id);
      if (targets.length === 0) {
        notify("该供应商的账号全部处于停用状态，请先启用至少一个账号");
        return;
      }
    }
    setBusy(true);
    try {
      const batches = targets == null ? [await api.workbuddyCheckin(p.id)]
        : await Promise.all(targets.map((id) => api.workbuddyCheckin(p.id, id)));
      const results = batches.flatMap((r) => r.results);
      const okCount = results.filter((x) => x.status === "claimed").length;
      const already = results.filter((x) => x.status === "already_claimed").length;
      const failed = results.filter((x) => !["claimed", "already_claimed"].includes(x.status));
      notify(`签到完成：成功 ${okCount} 个${already ? `，今日已签 ${already} 个` : ""}${failed.length ? `，失败 ${failed.length} 个` : ""}`);
      await loadCredits(p, true);
      await loadDetail(p, true);
    } catch (e) { notify(String(e)); }
    finally { setBusy(false); }
  };

  const handleProxyTest = async (p: ProviderOut) => {
    setProxyTest("测试中…");
    try {
      const r = await api.testProviderProxy(p.id);
      setProxyTest(r.ok ? `连通（${r.latency_ms}ms）${r.proxy ? ` · 代理 ${r.proxy}` : " · 直连"}` : `失败：${r.error || "未知错误"}`);
    } catch (e) { setProxyTest(String(e)); }
  };

  // ── OAuth 登录（ta3 / workbuddy / trae）──
  // plan-271-1364: workbuddy 每次登录视为「登录新账号」——成功后服务端自动建凭据行，
  // 这里刷新凭据列表即可看到新账号；ta3/trae 保持原有单账号语义。
  const handleLogin = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    const fmt = p.api_format;
    const isWorkbuddy = fmt === "workbuddy";
    try {
      const start = isWorkbuddy ? await api.workbuddyLoginStart(p.id)
        : fmt === "ta3" ? await api.ta3LoginStart(p.id)
          : fmt === "kiro" ? await api.kiroLoginStart(p.id)
            : await api.traeLoginStart(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      const url = (start as { auth_url?: string; authorize_url?: string }).auth_url || (start as { authorize_url?: string }).authorize_url;
      const statusOf = async () => isWorkbuddy ? api.workbuddyLoginStatus(p.id)
        : fmt === "ta3" ? api.ta3LoginStatus(p.id)
          : fmt === "kiro" ? api.kiroLoginStatus(p.id) : api.traeLoginStatus(p.id);
      const onLoggedIn = async (label?: string) => {
        if (loginSequence.current[p.id] !== sequence) return;
        await load();
        if (loginSequence.current[p.id] !== sequence) return;
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "done", label: label || "已登录" } }));
        if (isWorkbuddy) {
          // 多账号：刷新凭据列表（新账号已在服务端建行），并同步模型目录
          await loadDetail(p, true);
          await handleSync(p, false, false);
          notify(`账号登录成功${label ? `：${label}` : ""}`);
        } else {
          await handleSync(p, false);
        }
      };
      if (start.status === "logged_in") {
        const wStart = start as { account_label?: string | null; account?: Record<string, unknown> | null };
        await onLoggedIn(wStart.account_label || (wStart.account as Record<string, string>)?.label);
        return;
      }
      // 明确的失败（含 kiro 导入失败）直接回显服务端原因，不再当成「没有授权地址」
      if (start.status === "failed") {
        const msg = (start as { error?: string | null }).error || "登录失败";
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: msg } }));
        return;
      }
      if (!url) throw new Error("未获取到授权地址");
      const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
      if (w.chatcoderAPI?.openExternal) await w.chatcoderAPI.openExternal(url);
      else window.open(url, "_blank");
      const deadline = Date.now() + (((start as { expires_in?: number }).expires_in ?? 300) + 10) * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        if (loginSequence.current[p.id] !== sequence) return;
        const st = await statusOf();
        if (loginSequence.current[p.id] !== sequence) return;
        if (st.status === "cancelled") {
          setAuthStatus(s => ({ ...s, [p.id]: { phase: "idle" } }));
          return;
        }
        if (st.status === "logged_in") {
          const wSt = st as { account_label?: string | null; account?: Record<string, unknown> | null };
          await onLoggedIn(wSt.account_label || (wSt.account as Record<string, string>)?.label);
          return;
        }
        if (st.status === "failed") {
          setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: st.error || "登录失败" } }));
          return;
        }
      }
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: "登录超时，请重试" } }));
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleSync = async (p: ProviderOut, showMsg = true, reloadList = true) => {
    setSyncBusy(p.id);
    try {
      // antigravity 的同步返回 {ok, added, total}，与其它账号型供应商的 {synced, models} 形状不同
      if (p.api_format === "antigravity") {
        const r = await api.antigravitySync(p.id);
        if (reloadList) await load();
        await loadDetail(p, true);
        if (showMsg) notify(`同步完成：新增 ${r.added} 个，共 ${r.total} 个模型`);
        return;
      }
      const r = p.api_format === "workbuddy" ? await api.workbuddySync(p.id)
        : p.api_format === "ta3" ? await api.ta3Sync(p.id)
          : p.api_format === "kiro" ? await api.kiroSync(p.id) : await api.traeSync(p.id);
      if (reloadList) await load();
      await loadDetail(p, true);
      if (showMsg) notify(`同步完成：${r.synced} 个模型`);
    } catch (e) {
      if (p.api_format === "ta3") {
        setAuthStatus(s => ({ ...s, [p.id]: { phase: "failed", error: `已登录，模型同步失败：${String(e)}` } }));
        await load();
      } else if (showMsg) notify(String(e));
    }
    finally { setSyncBusy(null); }
  };

  /** 退出账号：workbuddy 传 credentialId 只退该账号；不传/其他类型为退出全部。 */
  const handleLogout = (p: ProviderOut, cred?: ProviderCredentialOut | null) => {
    const who = cred?.label || p.account_label || p.name;
    setConfirmDialog({
      open: true,
      title: cred ? "退出该账号" : "退出账号",
      message: cred
        ? `退出账号「${who}」？该账号将从轮转中移除（其他账号不受影响）。`
        : `退出账号「${who}」？其下模型将不可用。`,
      danger: true,
      onConfirm: async () => {
        closeConfirm();
        try {
          if (p.api_format === "workbuddy") await api.workbuddyLogout(p.id, cred?.id);
          else if (p.api_format === "ta3") await api.ta3Logout(p.id);
          else if (p.api_format === "kiro") await api.kiroLogout(p.id);
          else if (p.api_format === "antigravity") await api.antigravityLogout(p.id);
          else await api.traeLogout(p.id);
          await load();
          await loadDetail(p, true);
          if (p.api_format === "workbuddy") await loadCredits(p, true);
        } catch (e) { notify(String(e)); }
      },
    });
  };

  // ── antigravity：两条登录路径 ──
  // 主路径导入本机 Antigravity 客户端登录态（即时完成），兜底路径走应用内 Google OAuth。
  // 两条成功后动作一致：刷新供应商 / 凭据，再自动同步一次模型目录。
  const handleAntigravityLoggedIn = async (p: ProviderOut, info?: { account?: string; tier?: string }) => {
    await load();
    await loadDetail(p, true);
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "done", label: info?.account || "已登录" } }));
    notify(`Antigravity 登录成功${info?.account ? `：${info.account}` : ""}${info?.tier ? ` · 档位 ${info.tier}` : ""}`);
    // 同步失败只走 notify 提示，不影响「登录成功」这个结论
    await handleSync(p, false);
  };

  const handleAntigravityImport = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    try {
      const r = await api.antigravityLoginImport(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      // 后端在「本机无登录态」时返回 200 + ok=false + error（4xx/5xx 只用于服务端异常），两条都要兜
      if (!r.ok) {
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: r.error || "导入本机登录态失败" } }));
        return;
      }
      await handleAntigravityLoggedIn(p, { account: r.account, tier: r.tier });
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleAntigravityOAuth = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    try {
      const start = await api.antigravityLoginStart(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      if (!start.ok || !start.auth_url) {
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: start.error || "未获取到授权地址" } }));
        return;
      }
      const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
      if (w.chatcoderAPI?.openExternal) await w.chatcoderAPI.openExternal(start.auth_url);
      else window.open(start.auth_url, "_blank");
      // 每 1.5s 轮询一次，最长 120s；success 刷新，failed/cancelled 提示 message 并停止
      const deadline = Date.now() + ANTIGRAVITY_POLL_DEADLINE_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, ANTIGRAVITY_POLL_MS));
        if (loginSequence.current[p.id] !== sequence) return;
        const st = await api.antigravityLoginStatus(p.id);
        if (loginSequence.current[p.id] !== sequence) return;
        if (st.status === "success") {
          await handleAntigravityLoggedIn(p, { account: st.account });
          return;
        }
        if (st.status === "failed" || st.status === "cancelled") {
          setAuthStatus((s) => ({
            ...s,
            [p.id]: { phase: "failed", error: st.message || (st.status === "cancelled" ? "登录已取消" : "登录失败") },
          }));
          return;
        }
      }
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: "登录超时，请重试" } }));
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleAntigravityCancel = async (p: ProviderOut) => {
    loginSequence.current[p.id] = (loginSequence.current[p.id] || 0) + 1;
    try { await api.antigravityLoginCancel(p.id); } catch (e) { notify(String(e)); }
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "idle" } }));
  };
  return {
    fromProvider, togglePickModel, batchMoreEntries, patchProvider, handleResetCredential, loadCredits,
    handleCheckin, handleProxyTest, handleLogin, handleSync, handleLogout, handleAntigravityImport,
    handleAntigravityOAuth, handleAntigravityCancel,
  } as const;
}

export { useModelsPanelOperations };
