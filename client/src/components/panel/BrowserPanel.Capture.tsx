import { useEffect, useRef } from "react";
import { type BrowserRef } from "../../store/chat";
import { useBrowserStore, type ElementInfo } from "../../store/browser";
import { api } from "../../api/client";
import { isBrowserHttpUrl } from "./browserLibrary";
import { isGuestFrame } from "./frameBridge";
import { getFrame } from "../../browserAgent/frames";
import { redactDiagnostic, safeContextUrl, type BrowserPanelInput, type CaptureRegion, type ElementAnnotation } from "./BrowserPanel.shared";
import { useBrowserPanelFrame } from "./BrowserPanel.Frame";

function useBrowserPanelCapture(viewProps: BrowserPanelInput) {
  const fromFrame = useBrowserPanelFrame(viewProps);
  const {
    activeSessionId, sKey, updateSessionState, noteUserActive, addComposerBrowserRef, activeTabId, activeTab,
    selecting, shown, inputUrl, setAnnotState, setElementBatch, multiSelect, setMultiSelect, setAnnotText,
    setCapturing, busyCapture, suggesting, setSuggesting, setSuggestedHistory, setFind, setShot, setShotOpen,
    setShotSequence, setLinkTarget, linkTimer, toastTimer, zoom, setZoom, setVaultMatches, vaultRevision,
    isUserPage, canAttach, setHoverInfo, setCursorPos, viewportRef, tabFrameRefs, frameBridge, showToast,
  } = fromFrame;

  useEffect(() => () => {
    window.clearTimeout(toastTimer.current);
    window.clearTimeout(linkTimer.current);
  }, []);

  useEffect(() => {
    setLinkTarget(""); setZoom(1); setAnnotState(null); setElementBatch([]); setFind(null); setSuggesting(false);
    const frame = tabFrameRefs.current.get(activeTabId);
    try { setZoom(frame?.getZoomFactor?.() ?? 1); } catch { /* 网页未准备完成 */ }
  }, [activeTabId]);

  useEffect(() => {
    setVaultMatches([]);
    const url = activeTab?.url ?? "";
    if (!shown || !isUserPage || !isBrowserHttpUrl(url)) return;
    let current = true;
    void window.chatcoderAPI?.browserVaultList?.(new URL(url).origin).then((result) => {
      if (current && result.ok && result.encryptedAvailable) setVaultMatches(result.items ?? []);
    }).catch(() => {});
    return () => { current = false; };
  }, [activeTab?.url, shown, vaultRevision, isUserPage]);

  useEffect(() => {
    setSuggestedHistory([]);
    if (!suggesting || !inputUrl.trim() || inputUrl === activeTab?.url) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void api.listBrowserHistory(inputUrl.trim(), 7).then((result) => {
        if (active) setSuggestedHistory(result.items);
      }).catch(() => {});
    }, 220);
    return () => { active = false; window.clearTimeout(timeout); };
  }, [inputUrl, suggesting, activeTab?.url]);

  const markUser = () => noteUserActive(activeSessionId);

  const toggleSelect = () => {
    const next = !selecting;
    updateSessionState(activeSessionId, { selecting: next, ...(next ? { tabView: "preview" } : {}) });
    setAnnotText("");
    if (next) {
      setMultiSelect(false);
      setElementBatch([]);
    }
    setAnnotState(null);
    setHoverInfo(null);
    setCursorPos(null);
  };

  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        updateSessionState(activeSessionId, { selecting: false });
        setHoverInfo(null);
        setCursorPos(null);
        setAnnotState(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting, activeSessionId, updateSessionState]);

  const extractElementInfo = (el: HTMLElement): ElementInfo => {
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    return {
      tag: el.tagName.toLowerCase(), id: el.id || "", className: Array.from(el.classList || []).slice(0, 6).join(" "),
      width: Math.round(rect.width), height: Math.round(rect.height), x: Math.round(rect.x), y: Math.round(rect.y),
      display: cs.display, position: cs.position, color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize,
      padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
      margin: `${cs.marginTop} ${cs.marginRight} ${cs.marginBottom} ${cs.marginLeft}`,
      text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 100),
      role: el.getAttribute("role") || undefined, ariaLabel: el.getAttribute("aria-label") || undefined,
      placeholder: (el as HTMLInputElement).placeholder || undefined,
    };
  };

  // 标注探针：注入 guest 页面，元素命中在页面内判定（坐标天然一致）
  const INSPECT_PROBE_SRC = `(() => {
    if (window.__ccInspect) { window.__ccInspect.enabled = true; return; }
    function buildInfo(el) {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(), id: el.id || '',
        className: el.className ? (typeof el.className === 'string' ? el.className : (el.className.baseVal || '')) : '',
        width: Math.round(r.width), height: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top),
        display: s.display, position: s.position, color: s.color, backgroundColor: s.backgroundColor, fontSize: s.fontSize,
        padding: s.padding, margin: s.margin, text: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 100),
        role: el.getAttribute('role') || undefined, ariaLabel: el.getAttribute('aria-label') || undefined, placeholder: el.placeholder || undefined
      };
    }
    window.__ccInspect = {
      enabled: true,
      infoAt(x, y) {
        if (!window.__ccInspect.enabled) return null;
        const el = document.elementFromPoint(x, y);
        if (!el || el === document.documentElement || el === document.body) return null;
        const r = el.getBoundingClientRect();
        return { rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }, info: buildInfo(el) };
      },
      pickAt(x, y) {
        if (!window.__ccInspect.enabled) return null;
        const el = document.elementFromPoint(x, y);
        if (!el) return null;
        const hit = window.__ccInspect.infoAt(x, y);
        return { source: (el.outerHTML || '').slice(0, 800), info: hit ? hit.info : buildInfo(el) };
      }
    };
  })()`;

  const selectingRef = useRef(selecting);
  useEffect(() => { selectingRef.current = selecting; }, [selecting]);
  const hoverQueryRef = useRef({ pending: false });

  useEffect(() => {
    if (!selecting || !canAttach) return;
    void frameBridge.invoke(activeTabId, INSPECT_PROBE_SRC, { waitReady: true });
    return () => {
      void frameBridge.invoke(activeTabId, "window.__ccInspect && (window.__ccInspect.enabled = false)", { waitReady: false });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selecting, canAttach, activeTabId, activeTab?.url, frameBridge]);

  const handleOverlayMouseMove = (e: React.MouseEvent) => {
    if (!selectingRef.current || !viewportRef.current) return;
    const vpRect = viewportRef.current.getBoundingClientRect();
    const x = e.clientX - vpRect.left;
    const y = e.clientY - vpRect.top;
    setCursorPos({ x, y });
    const frame = tabFrameRefs.current.get(activeTabId);
    if (!frame) { setHoverInfo(null); return; }
    if (isGuestFrame(frame)) {
      const q = hoverQueryRef.current;
      if (q.pending) return;
      q.pending = true;
      frameBridge
        .call(activeTabId, `window.__ccInspect ? __ccInspect.infoAt(${Math.round(x / zoom)}, ${Math.round(y / zoom)}) : null`, { waitReady: false })
        .then((res: any) => {
          q.pending = false;
          if (!selectingRef.current) return;
          if (res?.info && res.rect) setHoverInfo({
            rect: { x: res.rect.x * zoom, y: res.rect.y * zoom, width: res.rect.width * zoom, height: res.rect.height * zoom },
            info: res.info,
          });
          else setHoverInfo(null);
        })
        .catch(() => { q.pending = false; setHoverInfo(null); });
    } else {
      try {
        const doc = frame.contentDocument;
        if (!doc) { setHoverInfo(null); return; }
        const fr = frame.getBoundingClientRect();
        const el = doc.elementFromPoint(x - (fr.left - vpRect.left), y - (fr.top - vpRect.top)) as HTMLElement | null;
        if (el && el !== doc.body && el !== doc.documentElement) {
          const elRect = el.getBoundingClientRect();
          setHoverInfo({
            rect: { x: elRect.left + (fr.left - vpRect.left), y: elRect.top + (fr.top - vpRect.top), width: elRect.width, height: elRect.height },
            info: extractElementInfo(el),
          });
        } else {
          setHoverInfo(null);
        }
      } catch {
        setHoverInfo(null);
      }
    }
  };

  const handleOverlayClick = async (e: React.MouseEvent) => {
    const vp = viewportRef.current;
    if (!vp) return;
    const vpRect = vp.getBoundingClientRect();
    const localX = e.clientX - vpRect.left;
    const localY = e.clientY - vpRect.top;
    let source = "";
    let info: ElementInfo | null = null;
    const currentFrame = tabFrameRefs.current.get(activeTabId);
    if (isGuestFrame(currentFrame)) {
      try {
        const res = await frameBridge.call<any>(activeTabId, `window.__ccInspect ? __ccInspect.pickAt(${Math.round(localX / zoom)}, ${Math.round(localY / zoom)}) : null`, { waitReady: true });
        if (res) { source = res.source || ""; info = res.info || null; }
      } catch (err) {
        console.warn("inspect error:", err);
      }
    }
    if (!source && currentFrame) {
      try {
        const doc = currentFrame.contentDocument;
        if (doc) {
          const fr = currentFrame.getBoundingClientRect();
          const el = doc.elementFromPoint(localX - (fr.left - vpRect.left), localY - (fr.top - vpRect.top)) as HTMLElement | null;
          if (el) { source = el.outerHTML.slice(0, 800); info = extractElementInfo(el); }
        }
      } catch { /* 跨域 iframe */ }
    }
    if (!source) source = `页面坐标 (${Math.round(localX)}, ${Math.round(localY)})`;
    const current = useBrowserStore.getState().getSessionState(activeSessionId);
    if (current.activeTabId !== activeTabId || current.tabs.find((tab) => tab.id === activeTabId)?.url !== activeTab?.url || !current.selecting) return;
    const CARD_W = Math.min(320, vpRect.width - 16), CARD_H = 340;
    let cardX = localX + 12;
    if (cardX + CARD_W > vpRect.width - 8) cardX = Math.max(8, localX - CARD_W - 12);
    let cardY = localY + 12;
    if (cardY + CARD_H > vpRect.height - 8) cardY = Math.max(8, vpRect.height - CARD_H - 8);
    const annotation = { x: cardX, y: cardY, source, info, clickX: localX, clickY: localY };
    if (multiSelect) setElementBatch((old) => [...old.slice(0, 11), annotation]);
    else { setAnnotState(annotation); setAnnotText(""); }
    setHoverInfo(null);
  };

  /** 截图：优先主进程隐藏态截图（不受面板显隐影响），回退 webview.capturePage */
  const captureDataUrl = async (tabId = activeTabId, fullPage = false, clip?: CaptureRegion): Promise<string> => {
    const currentFrame = tabFrameRefs.current.get(tabId);
    let wcId = 0;
    try { wcId = currentFrame?.getWebContentsId?.() ?? 0; } catch { wcId = 0; }
    if (wcId && window.chatcoderAPI?.browserAgentExec) {
      const res = await window.chatcoderAPI.browserAgentExec(wcId, "capture", {
        max_side: fullPage ? 4096 : 2560, quality: 90, full_page: fullPage, user_interface: true, clip,
      });
      if (fullPage && res.ok && res.result?.mode !== "full") showToast("整页截图不可用，已打开视口截图");
      if (res?.ok && res.result?.base64) return `data:${res.result.mime || "image/jpeg"};base64,${res.result.base64}`;
    }
    if (isGuestFrame(currentFrame) && !clip) {
      const d = await frameBridge.capture(tabId);
      if (d) return d;
    }
    return "";
  };

  const ensureShareable = async (tabId: string) => {
    const state = useBrowserStore.getState().getSessionState(activeSessionId);
    if (!state.tabs.some((tab) => tab.id === tabId && !tab.loginProtected)) throw new Error("此标签页包含受保护的登录内容");
    const id = getFrame(sKey, tabId)?.wcId;
    if (!id || !window.chatcoderAPI?.browserAgentExec) return;
    const response = await window.chatcoderAPI.browserAgentExec(id, "loginProtected");
    if (!response.ok || response.result?.protected) throw new Error("此标签页包含受保护的登录内容");
  };
  const sourceOf = (tabId = activeTabId) => {
    const tab = useBrowserStore.getState().getSessionState(activeSessionId).tabs.find((item) => item.id === tabId);
    return { tabId, title: tab?.title || "网页", url: tab?.url || "about:blank" };
  };
  const attach = async (source: ReturnType<typeof sourceOf>, payload: Pick<BrowserRef, "kind" | "text" | "note" | "selector" | "bbox" | "styleDigest">, blob?: Blob) => {
    await ensureShareable(source.tabId);
    let uploaded: BrowserRef["attachment"];
    if (blob) {
      const extension = blob.type === "image/png" ? "png" : "jpg";
      uploaded = await api.uploadFile(new File([blob], `网页标注-${Date.now()}.${extension}`, { type: blob.type }));
    }
    await ensureShareable(source.tabId);
    addComposerBrowserRef({
      ...payload, id: `ref-${crypto.randomUUID()}`, pageTitle: source.title, url: safeContextUrl(source.url),
      thumbUrl: uploaded?.url, attachment: uploaded, createdAt: Date.now(),
    });
    showToast("已添加到对话输入框");
  };
  const captureAction = async (action: () => Promise<void>) => {
    if (busyCapture.current) return;
    busyCapture.current = true; setCapturing(true);
    try { await action(); }
    catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
    finally { busyCapture.current = false; setCapturing(false); }
  };
  const openScreenshot = (source: ReturnType<typeof sourceOf>, image: string, crop = false) => {
    setShot({ ...source, image, initialTool: crop ? "crop" : undefined });
    setShotSequence((value) => value + 1);
    setShotOpen(true);
  };
  const startCapture = (fullPage = false, crop = false) => void captureAction(async () => {
    const source = sourceOf();
    const image = await captureDataUrl(source.tabId, fullPage);
    if (!image) throw new Error("截图失败，请等待网页加载后重试");
    openScreenshot(source, image, crop);
  });
  const capturePageImage = (x: number, y: number, url: string) => void captureAction(async () => {
    const source = sourceOf();
    await ensureShareable(source.tabId);
    const coordinates = [x / zoom, y / zoom].map((value) => Number.isFinite(value) ? Math.round(value) : 0);
    const clip = await frameBridge.call<CaptureRegion>(source.tabId, `(() => {
      const hit = document.elementFromPoint(${coordinates[0]}, ${coordinates[1]});
      const image = hit?.closest("img") || Array.from(document.images).find((item) => item.currentSrc === ${JSON.stringify(url)});
      if (!image) return null;
      const r = image.getBoundingClientRect();
      const x = Math.max(0, r.left), y = Math.max(0, r.top);
      const width = Math.min(innerWidth, r.right) - x, height = Math.min(innerHeight, r.bottom) - y;
      return width > 4 && height > 4 ? { x, y, width, height } : null;
    })()`, { waitReady: true });
    const cropped = clip ? await captureDataUrl(source.tabId, false, clip) : "";
    const image = cropped || await captureDataUrl(source.tabId);
    if (!image) throw new Error("无法截取这张网页图片");
    openScreenshot(source, image, !cropped);
  });
  const handleCaptureToComposer = () => void captureAction(async () => {
    const source = sourceOf();
    await ensureShareable(source.tabId);
    const image = await captureDataUrl(source.tabId);
    if (!image) throw new Error("截图失败，请等待网页加载后重试");
    await attach(source, { kind: "screenshot" }, await (await fetch(image)).blob());
  });
  const imageFrom = async (url: string) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  };
  const describe = (item: ElementAnnotation, i: number) => {
    const info = item.info;
    const detail = info ? `${info.selector || info.tag} | (${info.x}, ${info.y}) ${info.width}×${info.height} | ${info.display}, ${info.fontSize}, ${info.color}` : "";
    return `${i + 1}. ${detail}\n${redactDiagnostic(item.source).slice(0, 550)}`;
  };
  return {
    fromFrame, markUser, toggleSelect, handleOverlayMouseMove, handleOverlayClick, captureDataUrl, ensureShareable,
    sourceOf, attach, captureAction, startCapture, capturePageImage, handleCaptureToComposer, imageFrom, describe,
  } as const;
}

export { useBrowserPanelCapture };
