import { useEffect, useMemo, useRef } from "react";
import { normalizeUrl, type BrowserTabState } from "../../store/browser";
import { api, type BrowserBookmarkOut } from "../../api/client";
import { type BrowserDownload, type BrowserManager } from "./BrowserManagerModals";
import { browserSearchTarget, isBrowserHttpUrl, useBrowserLibrary } from "./browserLibrary";
import { isGuestFrame } from "./frameBridge";
import { findFrameByWcId, getFrame } from "../../browserAgent/frames";
import { redactDiagnostic, type BrowserPanelInput } from "./BrowserPanel.shared";
import { useBrowserPanelCapture } from "./BrowserPanel.Capture";

function useBrowserPanelCommands(viewProps: BrowserPanelInput) {
  const fromCapture = useBrowserPanelCapture(viewProps);
  const {
    markUser, captureDataUrl, ensureShareable, sourceOf, attach, captureAction, startCapture, capturePageImage,
    imageFrom, describe,
  } = fromCapture;
  const {
    activeSessionId, sKey, browserState, updateSessionState, newTab, closeTab, restoreClosedTab, updateTab,
    navigate, reload, bookmarks, refreshBookmarks, isElectron, tabs, activeTabId, activeTab, agent, shown,
    inputUrl, urlInputRef, annotState, setAnnotState, elementBatch, setElementBatch, multiSelect, annotText,
    setAnnotText, setMoreOpen, suggesting, setSuggesting, suggestedHistory, manager, setManager, setBookmarkToEdit,
    setFind, shotOpen, tabMenu, zoom, setZoom, setVaultRevision, loginOffer, setLoginOffer, setDownloads,
    setNewDownload, loginProtected, viewportRef, tabFrameRefs, frameBridge, mountSrcRef, showToast,
  } = fromCapture.fromFrame;
  const handleSendAnnotToChat = () => void captureAction(async () => {
    const items = multiSelect ? elementBatch : annotState ? [annotState] : [];
    if (!items.length) return;
    const source = sourceOf();
    await ensureShareable(source.tabId);
    const viewport = viewportRef.current?.getBoundingClientRect();
    const data = await captureDataUrl(source.tabId);
    let blob: Blob | undefined;
    if (data && viewport) {
      const image = await imageFrom(data);
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(image, 0, 0);
        const scaleX = canvas.width / viewport.width, scaleY = canvas.height / viewport.height;
        items.forEach((item, index) => {
          const x = Math.max(13, Math.min(canvas.width - 13, item.clickX * scaleX));
          const y = Math.max(13, Math.min(canvas.height - 13, item.clickY * scaleY));
          ctx.fillStyle = "#3478f6"; ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          ctx.fillStyle = "#ffffff"; ctx.font = "bold 13px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
          ctx.fillText(String(index + 1), x, y);
        });
        blob = await new Promise<Blob | undefined>((resolve) => canvas.toBlob((png) => resolve(png ?? undefined), "image/png"));
      }
    }
    await attach(source, { kind: "element", text: items.map(describe).join("\n"), note: annotText.trim() || undefined }, blob);
    updateSessionState(activeSessionId, { selecting: false });
    setAnnotState(null); setElementBatch([]); setAnnotText("");
  });
  const addPageContext = (diagnostic: boolean) => void captureAction(async () => {
    const source = sourceOf();
    await ensureShareable(source.tabId);
    const rec = getFrame(sKey, source.tabId);
    let text = "";
    if (diagnostic) {
      const errors = rec?.console.filter((entry) => entry.navSeq === rec.navSeq && /error/i.test(entry.level)).slice(-10) ?? [];
      const network = rec?.wcId ? await window.chatcoderAPI?.browserAgentExec?.(rec.wcId, "diagnosticNetwork") : null;
      const failures: Array<{ method: string; url: string; status: string | number }> = network?.result?.entries ?? [];
      text = [
        "请诊断当前页面的报错。",
        errors.length ? `控制台错误\n${errors.map((entry) => redactDiagnostic(entry.text).slice(0, 420)).join("\n")}` : "当前页面没有记录到控制台错误。",
        failures.length ? `失败的网络请求\n${failures.map((entry) => `${entry.method} ${entry.url} (${entry.status})`).join("\n")}`
          : network?.result?.available ? "没有记录到失败的网络请求。" : "网络诊断通道不可用。",
      ].join("\n\n");
    } else {
      const summary = await frameBridge.call<string>(source.tabId,
        "(() => (document.querySelector('main, article, [role=main]') || document.body)?.innerText.slice(0, 5500) || '')()", { waitReady: true });
      text = `请分析当前页面。\n\n页面正文\n${redactDiagnostic(summary || "")}`;
    }
    const image = await captureDataUrl(source.tabId);
    await attach(source, { kind: diagnostic ? "diagnostic" : "page", text }, image ? await (await fetch(image)).blob() : undefined);
  });

  const refreshDownloads = async () => {
    const response = await window.chatcoderAPI?.browserAgentExec?.(0, "downloads", { limit: 50, user_interface: true });
    if (response?.ok && Array.isArray(response.result?.items)) setDownloads(response.result.items);
  };
  const openManager = (mode: BrowserManager, editing: BrowserBookmarkOut | null = null) => {
    setMoreOpen(false);
    setBookmarkToEdit(editing);
    setManager(mode);
    if (mode === "downloads") {
      setNewDownload(false);
      void refreshDownloads().catch(() => {});
    }
  };
  const beginFind = (seed = "") => {
    if (!activeTab?.url || !isElectron) return;
    updateSessionState(activeSessionId, { tabView: "preview" });
    setFind({ seed, tabId: activeTabId });
  };
  const changeZoom = (next: number) => {
    const frame = tabFrameRefs.current.get(activeTabId);
    const factor = Math.min(3, Math.max(0.25, Math.round(next * 100) / 100));
    try { if (frame?.setZoomFactor) { frame.setZoomFactor(factor); setZoom(factor); } } catch { /* 网页仍在加载 */ }
  };
  const saveCurrentBookmark = async (url = activeTab?.url ?? "", title = activeTab?.title ?? "", edit = true) => {
    if (!isBrowserHttpUrl(url) || loginProtected) return;
    try {
      const saved = useBrowserLibrary.getState().bookmarks.find((item) => item.url === url);
      if (saved && edit) { openManager("bookmarks", saved); return; }
      if (saved) { showToast("当前网页已收藏"); return; }
      await api.saveBrowserBookmark({ url: url.slice(0, 2000), title: title.slice(0, 300), favicon_url: activeTab?.favicon?.slice(0, 2000) });
      await refreshBookmarks();
      showToast("已添加书签");
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
  };

  const openDevTools = async () => {
    setMoreOpen(false);
    const frame = tabFrameRefs.current.get(activeTabId);
    try {
      if (!isGuestFrame(frame)) return;
      if (frame.isDevToolsOpened?.()) frame.closeDevTools();
      else frameBridge.openDevTools(activeTabId);
    } catch (e) {
      console.warn("openDevTools error:", e);
    }
  };

  const openExternal = () => {
    setMoreOpen(false);
    const u = activeTab?.url;
    if (!u) return;
    if (window.chatcoderAPI?.openExternal) void window.chatcoderAPI.openExternal(u);
    else window.open(u, "_blank", "noopener");
  };

  const submitUrl = (value = browserSearchTarget(inputUrl)) => {
    const url = normalizeUrl(value);
    if (!url || !activeTab) return;
    if (!/^(https?:\/\/|file:\/\/)/i.test(url)) { showToast("请输入 HTTP、HTTPS 或本地文件网址"); return; }
    markUser();
    setSuggesting(false);
    updateSessionState(activeSessionId, { tabView: "preview", selecting: false });
    navigate(activeSessionId, url, activeTabId);
    urlInputRef.current?.blur();
  };

  const suggestions = useMemo(() => {
    const query = inputUrl.trim().toLowerCase();
    if (!query || query === activeTab?.url.toLowerCase()) return [];
    const matches = bookmarks.filter((item) => [item.title, item.url, item.folder].some((value) => value.toLowerCase().includes(query)));
    const combined = [...matches.map((item) => ({ url: item.url, title: item.title, type: "书签" })),
      ...suggestedHistory.map((item) => ({ url: item.url, title: item.title, type: "历史" }))];
    const seen = new Set<string>();
    const result = combined.filter((item) => {
      if (seen.has(item.url)) return false;
      seen.add(item.url); return true;
    }).slice(0, 6);
    const target = browserSearchTarget(inputUrl);
    if (target !== inputUrl.trim()) result.push({ url: target, title: `搜索「${inputUrl.trim()}」`, type: "搜索" });
    return result;
  }, [bookmarks, suggestedHistory, inputUrl, activeTab?.url]);
  const suggestionsOpen = shown && suggesting && suggestions.length > 0;
  const selectedTab = tabMenu ? tabs.find((tab) => tab.id === tabMenu.tabId) : undefined;
  const displayTabs = [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
  const tabItems = selectedTab ? [
    { label: selectedTab.pinned ? "取消固定" : "固定标签", onClick: () => updateTab(activeSessionId, selectedTab.id, { pinned: !selectedTab.pinned }) },
    { label: "刷新标签", onClick: () => reload(activeSessionId, selectedTab.id) },
    { label: "复制标签", onClick: () => newTab(activeSessionId, selectedTab.loginProtected ? "" : selectedTab.url) },
    { label: "关闭其他标签", onClick: () => tabs.filter((tab) => tab.id !== selectedTab.id && !tab.pinned).forEach((tab) => closeTab(activeSessionId, tab.id)) },
    { label: "关闭右侧标签", onClick: () => displayTabs.slice(displayTabs.indexOf(selectedTab) + 1)
      .filter((tab) => !tab.pinned).forEach((tab) => closeTab(activeSessionId, tab.id)) },
    { label: "关闭标签", onClick: () => closeTab(activeSessionId, selectedTab.id) },
  ] : [];
  const bookmarkFolders = new Map<string, BrowserBookmarkOut[]>();
  for (const item of bookmarks) {
    if (item.folder) bookmarkFolders.set(item.folder, [...(bookmarkFolders.get(item.folder) ?? []), item]);
  }
  const directBookmarks = bookmarks.filter((item) => !item.folder || item.sort_order < 0);
  const visibleLoginOffer = loginOffer?.tabId === activeTabId ? loginOffer : null;

  const resolveLogin = async (action: "save" | "never" | "skip") => {
    if (!visibleLoginOffer) return;
    const result = await window.chatcoderAPI?.browserVaultResolveLogin?.(visibleLoginOffer.id, action).catch(() => null);
    if (!result?.ok && action !== "skip") showToast(result?.error || "无法保存登录凭据");
    else if (action === "save") { setVaultRevision((value) => value + 1); showToast("登录凭据已加密保存"); }
    setLoginOffer(null);
  };

  const handleShortcut = (action: string) => {
    if (!shown || manager || shotOpen) return false;
    switch (action) {
      case "address": urlInputRef.current?.focus(); urlInputRef.current?.select(); break;
      case "new-tab": newTab(activeSessionId); updateSessionState(activeSessionId, { tabView: "preview" }); break;
      case "close-tab": closeTab(activeSessionId, activeTabId); break;
      case "restore-tab": restoreClosedTab(activeSessionId); break;
      case "reload": reload(activeSessionId, activeTabId); break;
      case "find": beginFind(); break;
      case "zoom-in": changeZoom(zoom + 0.1); break;
      case "zoom-out": changeZoom(zoom - 0.1); break;
      case "zoom-reset": changeZoom(1); break;
      case "bookmark": void saveCurrentBookmark(); break;
      case "devtools": void openDevTools(); break;
      default: return false;
    }
    markUser();
    return true;
  };
  const handleGuestEvent = (event: { type: string; wcId: number; [key: string]: unknown }) => {
    if (event.type === "download") {
      if (!shown) return;
      if (manager !== "downloads") setNewDownload(true);
      const download = event as unknown as BrowserDownload;
      if (typeof download.id === "number") setDownloads((old) => [...old.filter((item) => item.id !== download.id), download]
        .sort((a, b) => a.id - b.id).slice(-50));
      return;
    }
    const record = findFrameByWcId(Number(event.wcId));
    if (!record || record.sid !== sKey) return;
    if (event.type === "login-offer") {
      const tab = tabs.find((item) => item.id === record.tabId);
      if (tab?.owner === "user" && typeof event.id === "string") setLoginOffer({ tabId: record.tabId, id: event.id,
        origin: String(event.origin), username: String(event.username), update: event.update === true });
      return;
    }
    if (!shown || record.tabId !== activeTabId) return;
    if (event.type === "browser-shortcut") { handleShortcut(String(event.action)); return; }
    if (event.type !== "context-action") return;
    const action = String(event.action);
    const value = String(event.text ?? "");
    if (action === "open-new-tab") {
      const url = String(event.url ?? "");
      if (/^(https?:\/\/|file:\/\/)/i.test(url)) newTab(activeSessionId, url);
    } else if (action === "find-in-page") beginFind(value);
    else if (action === "bookmark-page") void saveCurrentBookmark(String(event.pageUrl ?? ""), String(event.title ?? ""), false);
    else if (action === "screenshot-annotate") startCapture();
    else if (action === "send-image-ai") capturePageImage(Number(event.x), Number(event.y), String(event.srcUrl ?? ""));
    else if (action === "autofill-failed") showToast(String(event.error || "自动填充失败"));
    else if (action === "open-vault") openManager("vault");
    else if (action === "ask-ai-selection" && value) {
      void captureAction(() => attach(sourceOf(), { kind: "selection", text: `请解释页面选区。\n\n${redactDiagnostic(value)}` }));
    }
  };
  const eventHandler = useRef(handleGuestEvent);
  eventHandler.current = handleGuestEvent;
  useEffect(() => window.chatcoderAPI?.onBrowserAgentEvent?.((event) => eventHandler.current(event)), []);
  useEffect(() => {
    if (!loginOffer) return;
    const timer = window.setTimeout(() => setLoginOffer(null), 118_000);
    return () => window.clearTimeout(timer);
  }, [loginOffer]);
  const handleBrowserKeys = (event: React.KeyboardEvent) => {
    markUser();
    if (event.altKey || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    const chord = event.ctrlKey || event.metaKey;
    const action = key === "f12" ? "devtools" : key === "f5" ? "reload"
      : chord && key === "t" ? (event.shiftKey ? "restore-tab" : "new-tab")
      : chord && !event.shiftKey ? ({
        l: "address", w: "close-tab", r: "reload", f: "find", "=": "zoom-in", "+": "zoom-in",
        "-": "zoom-out", "0": "zoom-reset", d: "bookmark",
      } as Record<string, string>)[key] : null;
    if (action && handleShortcut(action)) { event.preventDefault(); event.stopPropagation(); }
  };

  const agentTab = agent.tabId ? tabs.find((t) => t.id === agent.tabId) : undefined;
  const elsewhereTab = browserState.agentElsewhere ? tabs.find((t) => t.id === browserState.agentElsewhere) : undefined;
  const dialog = browserState.dialog;
  const secure = (activeTab?.url || "").startsWith("https://");
  const loading = !!activeTab?.loading;

  /** 某个标签的 webview 当前该用的挂载地址（见 mountSrcRef 说明） */
  const mountSrcOf = (tab: BrowserTabState): string => {
    const m = mountSrcRef.current;
    const cur = m.get(tab.id);
    if (!cur) {
      const src = tab.url || tab.src;
      m.set(tab.id, { src, seen: tab.src });
      return src;
    }
    if (cur.seen !== tab.src) {
      // 显式导航在 webview 未就绪时写入了新 src：此时才需要改属性触发加载
      cur.seen = tab.src;
      cur.src = tab.src;
    }
    return cur.src;
  };
  return {
    fromCapture, handleSendAnnotToChat, addPageContext, openManager, beginFind, changeZoom, saveCurrentBookmark,
    openDevTools, openExternal, submitUrl, suggestions, suggestionsOpen, displayTabs, tabItems, bookmarkFolders,
    directBookmarks, visibleLoginOffer, resolveLogin, handleBrowserKeys, agentTab, elsewhereTab, dialog, secure,
    loading, mountSrcOf,
  } as const;
}

export { useBrowserPanelCommands };
