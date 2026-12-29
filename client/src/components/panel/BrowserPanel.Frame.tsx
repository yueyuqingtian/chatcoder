import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useChatStore, type BrowserRef } from "../../store/chat";
import { sessionKey, useBrowserStore, type ElementInfo } from "../../store/browser";
import { usePanelStore } from "../../store/panel";
import { api, type BrowserBookmarkOut } from "../../api/client";
import { type BrowserDownload, type BrowserManager, type VaultItem } from "./BrowserManagerModals";
import { type BrowserScreenshot } from "./BrowserScreenshotAnnotator";
import { isBrowserHttpUrl, useBrowserLibrary } from "./browserLibrary";
import { useFrameBridge, type FrameEl } from "./frameBridge";
import { markFrameReady, noteLoadingStop, noteNavigationStart, pushConsole, registerFrame, unregisterFrame } from "../../browserAgent/frames";
import { isBusy, subscribe } from "../../perf/bus";
import { healParkedWrapper, releaseParkHeal } from "../../browserAgent/parkGuard";
import { registerReconcileTask, RECONCILE_ORDER } from "../../perf/reconcile";
import { recordDerivation } from "../../perf/metrics";
import { estimateViewport, type BrowserPanelInput, type ElementAnnotation, type LoginOffer } from "./BrowserPanel.shared";

function useBrowserPanelFrame({ sessionId, visible = true }: BrowserPanelInput) {
  const followedSessionId = useChatStore((s) => s.currentSessionId);
  const activeSessionId = sessionId !== undefined ? sessionId : followedSessionId;
  const sKey = sessionKey(activeSessionId);
  const browserState = useBrowserStore((s) => s.getSessionState(activeSessionId));
  const updateSessionState = useBrowserStore((s) => s.updateSessionState);
  const newTab = useBrowserStore((s) => s.newTab);
  const closeTab = useBrowserStore((s) => s.closeTab);
  const restoreClosedTab = useBrowserStore((s) => s.restoreClosedTab);
  const goHome = useBrowserStore((s) => s.goHome);
  const setActiveTab = useBrowserStore((s) => s.setActiveTab);
  const updateTab = useBrowserStore((s) => s.updateTab);
  const navigate = useBrowserStore((s) => s.navigate);
  const goBack = useBrowserStore((s) => s.goBack);
  const goForward = useBrowserStore((s) => s.goForward);
  const reload = useBrowserStore((s) => s.reload);
  const stop = useBrowserStore((s) => s.stop);
  const noteUserActive = useBrowserStore((s) => s.noteUserActive);
  const panelOnScreen = usePanelStore((s) => s.onScreen);
  const putBrowserRef = useChatStore((s) => s.addComposerBrowserRef);
  const addComposerBrowserRef = (ref: BrowserRef) => putBrowserRef({ ...ref, sessionId: activeSessionId });
  const bookmarks = useBrowserLibrary((s) => s.bookmarks);
  const history = useBrowserLibrary((s) => s.history);
  const bookmarkBar = useBrowserLibrary((s) => s.bookmarkBar);
  const refreshBookmarks = useBrowserLibrary((s) => s.refreshBookmarks);
  const refreshHistory = useBrowserLibrary((s) => s.refreshHistory);
  const toggleBookmarkBar = useBrowserLibrary((s) => s.toggleBookmarkBar);

  const isElectron = typeof window !== "undefined" && Boolean(window.chatcoderAPI?.openBrowserDevTools || (window as any).process?.versions?.electron);

  const tabs = browserState.tabs || [];
  const activeTabId = browserState.activeTabId || (tabs[0]?.id ?? "");
  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];
  const tabView = browserState.tabView;
  const domSnapshot = browserState.domSnapshot;
  const selecting = browserState.selecting;
  const agent = browserState.agent;
  /** 面板此刻真的显示在屏幕上（RightPanel 可见标签 ∧ 右面板展开且不在页面态） */
  const shown = visible && panelOnScreen;
  // 缺省标签只供只读占位。首次按 Shift 或按下鼠标时才创建会话会更换标签 id，
  // 卸载正在获焦的标签，令后续 F10 或点击发往地址栏。隐藏面板不提前分配。
  useLayoutEffect(() => {
    if (shown) useBrowserStore.getState().ensureSession(activeSessionId);
  }, [shown, activeSessionId]);

  const [inputUrl, setInputUrl] = useState(activeTab?.url || "");
  const [urlFocused, setUrlFocused] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const activeIsBlank = !!activeTab && !activeTab.url && !activeTab.src;
  useEffect(() => {
    if (!shown || !activeIsBlank) return;
    // 已选标签切换仍应让 Home / End 和方向键连续可用，不能将焦点从任一标签栏抢走。
    // “新建标签页”位于内层 tablist 之外，仍按原行为聚焦空白地址栏。
    if (document.activeElement?.closest(".rp-tabs [role=tab],.wb-browse-tabs [role=tab]")) return;
    urlInputRef.current?.focus({ preventScroll: true });
  }, [shown, activeIsBlank, activeTabId]);
  const [annotState, setAnnotState] = useState<ElementAnnotation | null>(null);
  const [elementBatch, setElementBatch] = useState<ElementAnnotation[]>([]);
  const [multiSelect, setMultiSelect] = useState(false);
  const [annotText, setAnnotText] = useState("");
  const [sentToast, setSentToast] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const busyCapture = useRef(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreAnchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLDivElement>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(-1);
  const [suggestedHistory, setSuggestedHistory] = useState<typeof history>([]);
  const [manager, setManager] = useState<BrowserManager | null>(null);
  const [bookmarkToEdit, setBookmarkToEdit] = useState<BrowserBookmarkOut | null>(null);
  const [bookmarkMenu, setBookmarkMenu] = useState<{ x: number; y: number; item: BrowserBookmarkOut } | null>(null);
  const [find, setFind] = useState<{ seed: string; tabId: string } | null>(null);
  const [shot, setShot] = useState<BrowserScreenshot | null>(null);
  const [shotOpen, setShotOpen] = useState(false);
  const [shotSequence, setShotSequence] = useState(0);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [linkTarget, setLinkTarget] = useState("");
  const linkTimer = useRef(0);
  const toastTimer = useRef(0);
  const [zoom, setZoom] = useState(1);
  const [vaultMatches, setVaultMatches] = useState<VaultItem[]>([]);
  const [vaultRevision, setVaultRevision] = useState(0);
  const [loginOffer, setLoginOffer] = useState<LoginOffer | null>(null);
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  const [newDownload, setNewDownload] = useState(false);
  const activeBookmark = bookmarks.find((item) => item.url === activeTab?.url);
  const loginProtected = activeTab?.loginProtected === true;
  const isUserPage = activeTab?.owner !== "ai";
  const canAttach = Boolean(activeTab?.url) && !loginProtected;

  const [hoverInfo, setHoverInfo] = useState<{ rect: { x: number; y: number; width: number; height: number }; info: ElementInfo } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  // plan-20261018-operator-boost：停泊 / 取消停泊后检查停泊网页是否仍在视口原点（被祖先包含块带离视口会不出帧），
  // 取消停泊后还原守卫临时覆盖的祖先样式。放在下一帧做：等面板几何与类名都已提交。
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const root = viewportRef.current;
      root?.querySelectorAll<HTMLElement>(".browser-tab-frame-wrapper.is-parked").forEach((w) => { healParkedWrapper(w); });
      releaseParkHeal();
    });
    return () => cancelAnimationFrame(raf);
  }, [shown, activeTabId, tabView, tabs.length]);
  const tabFrameRefs = useRef<Map<string, HTMLIFrameElement | any>>(new Map());
  const frameBridge = useFrameBridge();
  const visitSequence = useRef(new Map<string, string>());
  /** 每个标签挂载 webview 时使用的地址：之后的导航走命令式 API，src 不再随地址变化（否则会二次加载） */
  const mountSrcRef = useRef<Map<string, { src: string; seen: string }>>(new Map());
  const tabBindingsRef = useRef<Map<string, { ref: (el: FrameEl | null) => void; el?: FrameEl; off?: () => void }>>(new Map());

  // ── 视口尺寸 ───────────────────────────────────────────
  const viewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number } | null>(null);
  const shownRef = useRef(shown);
  /** 给所有 webview / iframe 显式赋 px 尺寸。
   *  可见时按视口实测；不可见时不改（停泊期保持原逻辑尺寸，页面不重排），
   *  从未量到过尺寸的元素先给估算值——否则停泊容器只有 1px，页面会按 1px 排版。 */
  const syncFrameSize = useCallback(() => {
    const vp = viewportRef.current;
    // 视口容器尚未挂载（面板从未展开）时也要给停泊的 webview 估算尺寸，否则页面按 1px 排版、点击全部落空（plan-20261015-browser-perf R17）
    let w = 0;
    let h = 0;
    if (vp && shownRef.current) {
      w = vp.clientWidth;
      h = vp.clientHeight;
    }
    const measured = w > 0 && h > 0;
    if (measured) {
      const prev = viewportSizeRef.current;
      if (!prev || prev.width !== w || prev.height !== h) {
        viewportSizeRef.current = { width: w, height: h };
        setViewportSize({ width: w, height: h });
      }
    }
    recordDerivation("browserResize");
    const size = measured ? { width: w, height: h } : (viewportSizeRef.current ?? estimateViewport());
    for (const el of tabFrameRefs.current.values()) {
      if (!el || !el.style) continue;
      if (!measured && el.style.width) continue; // 停泊期：已有尺寸就保持
      el.style.width = `${size.width}px`;
      el.style.height = `${size.height}px`;
    }
  }, []);
  const syncFrameSizeRef = useRef(syncFrameSize);
  useEffect(() => { syncFrameSizeRef.current = syncFrameSize; }, [syncFrameSize]);

  useEffect(() => {
    shownRef.current = shown;
    if (!shown) return;
    const raf = requestAnimationFrame(() => { syncFrameSizeRef.current(); });
    return () => cancelAnimationFrame(raf);
  }, [shown]);

  useEffect(() => {
    if (shown) {
      void refreshBookmarks().catch(() => {});
      void refreshHistory().catch(() => {});
    }
  }, [shown, refreshBookmarks, refreshHistory]);

  const recordVisit = useCallback((tabId: string, url: string, title?: string) => {
    if (!isBrowserHttpUrl(url)) return;
    const tab = useBrowserStore.getState().getSessionState(activeSessionId).tabs.find((item) => item.id === tabId);
    if (!tab || tab.owner !== "user" || tab.loginProtected) return;
    const parsed = new URL(url);
    // OAuth 回调或一次性链接可能把密钥放在 URL，跳过此类访问记录。
    if ([...parsed.searchParams.keys()].some((key) => /password|token|secret|credential|authorization|^code$/i.test(key))) return;
    void api.recordBrowserHistory({ url: url.slice(0, 2000), title: (title || tab.title || "").slice(0, 300),
      favicon_url: tab.favicon?.slice(0, 2000) }).then(() => refreshHistory()).catch(() => {});
  }, [activeSessionId, refreshHistory]);

  // ── 标签宿主元素：注册表 + 导航事件同步 ────────────────
  const bindFrameEvents = useCallback((tabId: string, el: FrameEl): (() => void) => {
    const sid = sKey;
    const onReady = () => {
      frameBridge.markReady(tabId, el);
      markFrameReady(sid, tabId, el);
      syncFrameSizeRef.current();
    };
    if (el.tagName !== "WEBVIEW") {
      const onLoad = () => {
        onReady();
        updateTab(activeSessionId, tabId, { loading: false });
        recordVisit(tabId, String(el.src || ""));
      };
      el.addEventListener("load", onLoad);
      return () => el.removeEventListener("load", onLoad);
    }
    const nav = () => {
      try { return { canGoBack: el.canGoBack(), canGoForward: el.canGoForward() }; } catch { return {}; }
    };
    const handlers: Array<[string, (e: any) => void]> = [
      ["dom-ready", onReady],
      ["did-finish-load", onReady],
      ["did-start-loading", () => updateTab(activeSessionId, tabId, { loading: true })],
      ["did-stop-loading", () => {
        noteLoadingStop(sid, tabId);
        let title = "";
        try { title = el.getTitle(); } catch { /* ignore */ }
        updateTab(activeSessionId, tabId, { loading: false, ...nav(), ...(title ? { title } : {}) });
        const visited = visitSequence.current.get(tabId);
        if (visited) {
          visitSequence.current.delete(tabId);
          recordVisit(tabId, visited, title);
        }
      }],
      ["did-start-navigation", (e) => {
        if (e.isMainFrame && !e.isInPlace) noteNavigationStart(sid, tabId);
      }],
      ["did-navigate", (e) => {
        if (!(e.httpResponseCode >= 400)) visitSequence.current.set(tabId, String(e.url || ""));
        updateTab(activeSessionId, tabId, { url: e.url, error: undefined, ...nav() });
      }],
      ["did-navigate-in-page", (e) => {
        if (!e.isMainFrame) return;
        updateTab(activeSessionId, tabId, { url: e.url, ...nav() });
        recordVisit(tabId, e.url);
      }],
      ["update-target-url", (e) => {
        if (useBrowserStore.getState().getSessionState(activeSessionId).activeTabId !== tabId) return;
        window.clearTimeout(linkTimer.current);
        setLinkTarget(String(e.url || ""));
        if (e.url) linkTimer.current = window.setTimeout(() => setLinkTarget(""), 3600);
      }],
      ["page-title-updated", (e) => updateTab(activeSessionId, tabId, { title: String(e.title || "") })],
      ["page-favicon-updated", (e) => {
        const icon = Array.isArray(e.favicons) ? e.favicons[0] : "";
        if (icon) updateTab(activeSessionId, tabId, { favicon: String(icon) });
      }],
      ["did-fail-load", (e) => {
        if (!e.isMainFrame || e.errorCode === -3) return; // -3 = 被新导航替代，不算失败
        noteLoadingStop(sid, tabId);
        visitSequence.current.delete(tabId);
        updateTab(activeSessionId, tabId, { loading: false, error: `${e.errorDescription || "ERR"} (${e.errorCode})` });
      }],
      ["render-process-gone", () => updateTab(activeSessionId, tabId, { loading: false, error: "页面渲染进程已退出" })],
      ["console-message", (e) => {
        const lv = typeof e.level === "number" ? (["verbose", "info", "warning", "error"][e.level] ?? "info") : String(e.level || "info");
        pushConsole(sid, tabId, lv, String(e.message ?? ""), `${e.sourceId ?? ""}${e.line != null ? `:${e.line}` : ""}`);
      }],
    ];
    for (const [name, fn] of handlers) el.addEventListener(name, fn);
    return () => { for (const [name, fn] of handlers) el.removeEventListener(name, fn); };
  }, [sKey, activeSessionId, frameBridge, updateTab, recordVisit]);

  const getTabRefCallback = useCallback((tabId: string) => {
    const bindings = tabBindingsRef.current;
    let binding = bindings.get(tabId);
    if (!binding) {
      binding = {
        ref: (el: FrameEl | null) => {
          const b = bindings.get(tabId);
          if (!b) return;
          if (el) {
            if (b.el === el) return;
            b.off?.();
            b.el = el;
            tabFrameRefs.current.set(tabId, el);
            registerFrame(sKey, tabId, el);
            b.off = bindFrameEvents(tabId, el);
            frameBridge.attach(tabId, el);
            if (frameBridge.markReadyIfAttached(tabId, el)) markFrameReady(sKey, tabId, el);
            // 先给尺寸（停泊期用上次 / 估算值），避免页面以 1px 视口排版
            syncFrameSizeRef.current();
          } else {
            const prev = b.el;
            b.el = undefined;
            b.off?.();
            b.off = undefined;
            tabFrameRefs.current.delete(tabId);
            frameBridge.detach(tabId);
            if (prev) unregisterFrame(sKey, tabId, prev);
          }
        },
      };
      bindings.set(tabId, binding);
    }
    return binding.ref;
  }, [sKey, bindFrameEvents, frameBridge]);

  useEffect(() => {
    const bindings = tabBindingsRef.current;
    return () => {
      for (const [tabId, b] of Array.from(bindings.entries())) {
        b.off?.();
        frameBridge.detach(tabId);
        if (b.el) unregisterFrame(sKey, tabId, b.el);
      }
      bindings.clear();
      tabFrameRefs.current.clear();
    };
  }, [frameBridge, sKey]);

  // 视口尺寸变化（拖面板、窗口缩放、折叠恢复）时重算；运动期只记账，结束后补一次
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    let raf = 0;
    let missed = false;
    const schedule = () => {
      if (isBusy()) { missed = true; return; }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { missed = false; syncFrameSize(); });
    };
    schedule();
    const offReconcile = registerReconcileTask("browser-frame-size", RECONCILE_ORDER.browserFrameSize, "浏览器框架尺寸", () => syncFrameSize());
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      ro.observe(vp);
    }
    window.addEventListener("resize", schedule);
    const off = subscribe((busy) => { if (!busy && missed) schedule(); });
    return () => {
      offReconcile();
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
      off();
    };
  }, [syncFrameSize]);

  useEffect(() => {
    const raf = requestAnimationFrame(syncFrameSize);
    return () => cancelAnimationFrame(raf);
  }, [syncFrameSize, activeTabId, tabView, tabs.length, selecting]);

  // 地址栏：切换标签或页面导航时同步（输入中不打断）
  const lastSyncedRef = useRef<{ tabId?: string; url?: string }>({});
  useEffect(() => {
    const curUrl = activeTab?.url || activeTab?.src || "";
    if (urlFocused && lastSyncedRef.current.tabId === activeTab?.id) return;
    if (lastSyncedRef.current.tabId !== activeTab?.id || lastSyncedRef.current.url !== curUrl) {
      lastSyncedRef.current = { tabId: activeTab?.id, url: curUrl };
      setInputUrl(curUrl);
    }
  }, [activeTab?.id, activeTab?.url, activeTab?.src, urlFocused]);

  const showToast = (msg: string) => {
    setSentToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setSentToast(null), 2600);
  };
  return {
    activeSessionId, sKey, browserState, updateSessionState, newTab, closeTab, restoreClosedTab, goHome,
    setActiveTab, updateTab, navigate, goBack, goForward, reload, stop, noteUserActive, addComposerBrowserRef,
    bookmarks, bookmarkBar, refreshBookmarks, toggleBookmarkBar, isElectron, tabs, activeTabId, activeTab, tabView,
    domSnapshot, selecting, agent, shown, inputUrl, setInputUrl, setUrlFocused, urlInputRef, activeIsBlank,
    annotState, setAnnotState, elementBatch, setElementBatch, multiSelect, setMultiSelect, annotText, setAnnotText,
    sentToast, capturing, setCapturing, busyCapture, moreOpen, setMoreOpen, moreAnchorRef, panelRef, addressRef,
    suggesting, setSuggesting, suggestionIndex, setSuggestionIndex, suggestedHistory, setSuggestedHistory, manager,
    setManager, bookmarkToEdit, setBookmarkToEdit, bookmarkMenu, setBookmarkMenu, find, setFind, shot, setShot,
    shotOpen, setShotOpen, shotSequence, setShotSequence, tabMenu, setTabMenu, linkTarget, setLinkTarget,
    linkTimer, toastTimer, zoom, setZoom, vaultMatches, setVaultMatches, vaultRevision, setVaultRevision,
    loginOffer, setLoginOffer, downloads, setDownloads, newDownload, setNewDownload, activeBookmark,
    loginProtected, isUserPage, canAttach, hoverInfo, setHoverInfo, cursorPos, setCursorPos, viewportRef,
    tabFrameRefs, frameBridge, mountSrcRef, viewportSize, getTabRefCallback, showToast,
  } as const;
}

export { useBrowserPanelFrame };
