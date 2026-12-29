/**
 * 内置浏览器面板（plan-20261015-browser-agent 重构）
 *
 * 1. 多标签保活：所有标签的 webview 常驻，切换标签 / 面板折叠 / 切换会话都不重载；
 * 2. **停泊**：面板不在屏幕上（折叠、页面态、看别的面板标签、别的会话）或标签不在前台时，
 *    webview 不再 display:none（那会让页面视口变成 0×0，AI 什么都做不了），而是收进视口内 1px 的
 *    近透明容器，保持原有逻辑尺寸继续渲染——AI 在后台照常点击、输入、截图，用户展开面板时页面
 *    原样就在那里（实验依据见 ai/chatcoder-plan-20261015-browser-agent.md §3）；
 * 3. 地址 / 标题 / 图标 / 加载态 / 前进后退以 webview 导航事件为准；导航走命令式 API；
 * 4. AI 操作可视化（光标、高亮、波纹、截图闪白、状态胶囊）与网页弹窗（应用内对话框）；
 * 5. 元素标注、截图发送到输入框、DOM 快照、控制台求值、开发者工具（低频项收进「更多」菜单）。
 */
import { api } from "../../api/client";
import { ElementInspector } from "./ElementInspector";
import { BrowserStartPage } from "./BrowserStartPage";
import { BrowserFindBar, type FindGuest } from "./BrowserFindBar";
import { BrowserManagerModals } from "./BrowserManagerModals";
import { BrowserScreenshotAnnotator } from "./BrowserScreenshotAnnotator";
import { isBrowserHttpUrl } from "./browserLibrary";
import { BrowserAgentCapsule, BrowserAgentElsewhere, BrowserAgentOverlay, BrowserPageDialog } from "./BrowserAgentLayer";
import { isGuestFrame } from "./frameBridge";
import { getFrame } from "../../browserAgent/frames";
import { Button, Collapse, IconButton, Input, Menu, Popover, Textarea, Tooltip } from "../ui";
import { PointContextMenu, type PointMenuView } from "../ui/ContextMenu";
import {
    IconArrowLeft, IconArrowRight, IconRefresh, IconGlobe, IconTarget, IconArrowUp, IconX, IconCode, IconBug,
    IconTerminal, IconPlus, IconMinus, IconCamera, IconLock, IconMoreHorizontal, IconSparkles, IconSpinner,
    IconExternalLink, IconHistory, IconPin, IconStar, IconFolder, IconDownload, IconLayoutGrid, IconCheck,
    IconLayers, IconSearch,
  } from "../icons";
import { hostOf, redactDiagnostic, safeContextUrl, type BrowserPanelInput } from "./BrowserPanel.shared";
import { useBrowserPanelCommands } from "./BrowserPanel.Commands";

type BrowserCommands=ReturnType<typeof useBrowserPanelCommands>;
export type BrowserViews=Record<"tabs"|"navigation"|"tools"|"bookmarks",(commands:BrowserCommands)=>React.ReactNode>
  & { pointMenu?: PointMenuView };

export function BrowserPanel(viewProps: BrowserPanelInput & {views?:BrowserViews}) {
  const {views}=viewProps;
  const fromCommands = useBrowserPanelCommands(viewProps);
  const {
    handleSendAnnotToChat, addPageContext, openManager, beginFind, changeZoom, saveCurrentBookmark, openDevTools,
    openExternal, submitUrl, suggestions, suggestionsOpen, displayTabs, tabItems, bookmarkFolders, directBookmarks,
    visibleLoginOffer, resolveLogin, handleBrowserKeys, agentTab, elsewhereTab, dialog, secure, loading,
    mountSrcOf,
  } = fromCommands;
  const {
    markUser, toggleSelect, handleOverlayMouseMove, handleOverlayClick, ensureShareable, sourceOf, attach,
    captureAction, startCapture, handleCaptureToComposer,
  } = fromCommands.fromCapture;
  const {
    activeSessionId, sKey, browserState, updateSessionState, newTab, closeTab, restoreClosedTab, goHome,
    setActiveTab, updateTab, goBack, goForward, reload, stop, bookmarks, bookmarkBar, refreshBookmarks,
    toggleBookmarkBar, isElectron, tabs, activeTabId, activeTab, tabView, domSnapshot, selecting, agent, shown,
    inputUrl, setInputUrl, setUrlFocused, urlInputRef, activeIsBlank, annotState, setAnnotState, elementBatch,
    setElementBatch, multiSelect, setMultiSelect, annotText, setAnnotText, sentToast, capturing, moreOpen,
    setMoreOpen, moreAnchorRef, panelRef, addressRef, setSuggesting, suggestionIndex, setSuggestionIndex, manager,
    setManager, bookmarkToEdit, bookmarkMenu, setBookmarkMenu, find, setFind, shot, shotOpen, setShotOpen,
    shotSequence, tabMenu, setTabMenu, linkTarget, zoom, vaultMatches, setVaultRevision, downloads, newDownload,
    activeBookmark, loginProtected, canAttach, hoverInfo, setHoverInfo, cursorPos, viewportRef, tabFrameRefs,
    frameBridge, viewportSize, getTabRefCallback, showToast,
  } = fromCommands.fromCapture.fromFrame;

  return (
    <div className="browser-panel bp" ref={panelRef} onPointerDownCapture={markUser} onKeyDownCapture={handleBrowserKeys} onWheelCapture={markUser}>
      {/* 标签条 */}
      {views ? views.tabs(fromCommands) : <>
      <div className="bp-tabs" role="tablist">
        <div className="bp-tabs-list">
          {displayTabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const aiWorking = agent.phase === "working" && agent.tabId === tab.id;
            const label = tab.title || (tab.url ? hostOf(tab.url) || tab.url : "新标签页");
            return (
              <div
                key={tab.id}
                className={`bp-tab${isActive ? " is-active" : ""}${tab.owner === "ai" ? " is-ai" : ""}`}
                role="tab"
                aria-selected={isActive}
                tabIndex={0}
                onClick={() => setActiveTab(activeSessionId, tab.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setActiveTab(activeSessionId, tab.id); }
                  if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault(); const rect = e.currentTarget.getBoundingClientRect();
                    setTabMenu({ x: rect.left, y: rect.bottom, tabId: tab.id });
                  }
                }}
                onAuxClick={(e) => { if (e.button === 1 && !tab.pinned) { e.preventDefault(); closeTab(activeSessionId, tab.id); } }}
                onDoubleClick={() => updateTab(activeSessionId, tab.id, { pinned: !tab.pinned })}
                onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, tabId: tab.id }); }}
              >
                <span className="bp-tab-ic">
                  {tab.loading ? <IconSpinner size={12} />
                    : tab.owner === "ai" ? <IconSparkles size={12} />
                      : tab.favicon ? <img src={tab.favicon} alt="" width={14} height={14} onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }} />
                        : <IconGlobe size={12} />}
                </span>
                <Tooltip content={label}><span className="bp-tab-title">{label}</span></Tooltip>
                {aiWorking && <span className="bp-tab-dot" aria-label="AI 正在操作" />}
                {tab.pinned ? <span className="bp-tab-pin"><IconPin size={12} /></span>
                  : <IconButton size="xs" icon={<IconX size={10} />} aria-label={`关闭标签：${label}`}
                    onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); closeTab(activeSessionId, tab.id); }} />}
              </div>
            );
          })}
        </div>
        <IconButton size="xs" icon={<IconHistory size={14} />} title="恢复最近关闭的标签页" disabled={!browserState.closedTabs.length}
          onClick={() => restoreClosedTab(activeSessionId)} />
        <IconButton size="xs" icon={<IconPlus size={14} />} title="新建标签页"
          onClick={() => { newTab(activeSessionId); updateSessionState(activeSessionId, { tabView: "preview" }); }} />
      </div>

      </>}
      {/* 工具栏 */}
      <div className="bp-toolbar">
        {views ? views.navigation(fromCommands) : <>
        <div className="bp-tool-group bp-nav">
        <IconButton size="xs" icon={<IconArrowLeft size={14} />} title="后退" disabled={!activeTab?.canGoBack} onClick={() => { markUser(); goBack(activeSessionId, activeTabId); }} />
        <IconButton size="xs" icon={<IconArrowRight size={14} />} title="前进" disabled={!activeTab?.canGoForward} onClick={() => { markUser(); goForward(activeSessionId, activeTabId); }} />
        {loading
          ? <IconButton size="xs" icon={<IconX size={14} />} title="停止加载" onClick={() => stop(activeSessionId, activeTabId)} />
          : <IconButton size="xs" icon={<IconRefresh size={14} />} title="刷新" disabled={!activeTab?.url} onClick={() => { markUser(); reload(activeSessionId, activeTabId); }} />}
        <IconButton size="xs" icon={<IconLayoutGrid size={14} />} title="回到起始页" disabled={activeIsBlank} onClick={() => goHome(activeSessionId, activeTabId)} />
        </div>
        </>}
        <div className="bp-address" ref={addressRef} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) { setSuggesting(false); setUrlFocused(false); }
        }}>
        <Input
          ref={urlInputRef}
          size="sm"
          wrapClassName="bp-url"
          prefix={vaultMatches.length > 0 ? <Menu align="start" trigger={<IconButton size="xs" icon={<IconLock size={13} />}
            aria-label="自动填充已保存的账号" />}
            entries={[
              { label: hostOf(activeTab?.url || ""), groupLabel: true },
              ...vaultMatches.map((item) => ({ label: item.label ? `${item.username} · ${item.label}` : item.username, onSelect: () => {
                const wcId = getFrame(sKey, activeTabId)?.wcId;
                if (!wcId) return;
                void window.chatcoderAPI?.browserVaultAutofill?.(wcId, item.id).then((result) => {
                  showToast(result.ok ? "已填充登录表单" : result.error || "自动填充失败");
                }).catch(() => showToast("自动填充失败"));
              } })),
              { label: "管理密码库", onSelect: () => openManager("vault") },
            ]} /> : <Tooltip content={secure ? "HTTPS 连接" : hostOf(activeTab?.url || "") || "起始页"}>
              <span className="bp-url-ic">{activeTab?.owner === "ai" ? <IconSparkles size={13} /> : secure ? <IconLock size={13} /> : <IconGlobe size={13} />}</span>
            </Tooltip>}
          suffix={<>
            {zoom !== 1 && <Button size="xs" variant="ghost" aria-label="重置缩放" onClick={() => changeZoom(1)}>{Math.round(zoom * 100)}%</Button>}
            <IconButton size="xs" icon={<IconStar size={13} />} active={!!activeBookmark}
              title={activeBookmark ? "编辑书签" : "收藏当前页面"}
              disabled={loginProtected || !isBrowserHttpUrl(activeTab?.url || "")} onClick={() => void saveCurrentBookmark()} />
          </>}
          value={inputUrl}
          onChange={(e) => { setInputUrl(e.target.value); setSuggestionIndex(-1); setSuggesting(true); }}
          onFocus={(e) => { setUrlFocused(true); setSuggesting(true); e.currentTarget.select(); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); submitUrl(suggestionsOpen ? suggestions[suggestionIndex]?.url : undefined); }
            if (e.key === "Escape") { e.stopPropagation(); setSuggesting(false); setInputUrl(activeTab?.url || ""); e.currentTarget.blur(); }
            if (suggestionsOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              setSuggestionIndex((index) => (index + (e.key === "ArrowDown" ? 1 : index < 0 ? 0 : -1) + suggestions.length) % suggestions.length);
            }
          }}
          placeholder="输入网址，如 localhost:5173"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          aria-label="网址"
          aria-expanded={suggestionsOpen}
          aria-controls={suggestionsOpen ? `bp-suggestions-${sKey}` : undefined}
          aria-activedescendant={suggestionsOpen && suggestionIndex >= 0 ? `bp-suggestion-${sKey}-${suggestionIndex}` : undefined}
          aria-autocomplete="list"
          role="combobox"
        />
        <Popover open={suggestionsOpen} onClose={() => setSuggesting(false)} ignoreRefs={[addressRef]}
          placement="bottom-start" className="bp-suggestions" role="listbox" aria-label="网址建议">
          <div id={`bp-suggestions-${sKey}`} className="bp-suggestions-list">
            {suggestions.map((item, index) => (
              <button
                key={item.url}
                type="button"
                id={`bp-suggestion-${sKey}-${index}`}
                className={`pop-item bp-suggestion${suggestionIndex === index ? " is-hl" : ""}`}
                role="option"
                aria-selected={suggestionIndex === index}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setSuggestionIndex(index)}
                onClick={() => submitUrl(item.url)}
              >
                <span className="pop-item-icon">
                  {item.type === "书签" ? <IconStar size={14} /> : <IconHistory size={14} />}
                </span>
                <span className="pop-item-main">
                  <span className="pop-item-title">{item.title || item.url}</span>
                  <span className="pop-item-desc">{item.url}</span>
                </span>
                <span className="pop-item-end">
                  <span className="bp-suggestion-tag">{item.type}</span>
                </span>
              </button>
            ))}
          </div>
        </Popover>
        </div>
        <div className="bp-tool-group bp-tools">
        {views ? views.tools(fromCommands) : <>
        <IconButton size="xs" icon={<IconTarget size={14} />} title={selecting ? "退出标注（Esc）" : "选择网页元素并标注"} active={selecting} disabled={!canAttach} onClick={toggleSelect} />
        <Menu trigger={<IconButton size="xs" icon={<IconCamera size={14} />} aria-label="截图标注" loading={capturing} disabled={capturing || !activeTab?.url || !isElectron} />}
          entries={[
            { label: "标注当前视口", onSelect: () => startCapture() },
            { label: "标注整页长图", onSelect: () => startCapture(true) },
            { label: "框选区域", onSelect: () => startCapture(false, true) },
            { label: "直接添加视口截图到对话", disabled: !canAttach, onSelect: handleCaptureToComposer },
          ]} />
        <Menu trigger={<IconButton size="xs" icon={<IconSparkles size={14} />} aria-label="网页 AI 操作" disabled={!canAttach || capturing} />}
          entries={[
            { label: "分析当前页面", onSelect: () => addPageContext(false) },
            { label: "诊断页面报错", onSelect: () => addPageContext(true) },
            { label: "连续标注多个元素", onSelect: () => {
              setMultiSelect(true); setElementBatch([]); setAnnotState(null);
              updateSessionState(activeSessionId, { tabView: "preview", selecting: true });
            } },
          ]} />
        <span className="bp-download-slot">
          <IconButton size="xs" icon={<IconDownload size={14} />} title="下载" disabled={!isElectron} onClick={() => openManager("downloads")} />
          {newDownload && <span className="bp-download-dot" aria-label="有新的下载" />}
        </span>
        </>}
        <div className="bp-more-anchor" ref={moreAnchorRef}>
          <IconButton size="xs" icon={<IconMoreHorizontal size={14} />} title="更多" active={moreOpen || tabView !== "preview"} onClick={() => setMoreOpen((v) => !v)} />
          {newDownload && <span className="bp-download-dot bp-download-dot-compact" aria-label="有新的下载" />}
          <Popover open={moreOpen} onClose={() => setMoreOpen(false)} placement="bottom-end" className="bp-menu" ignoreRefs={[moreAnchorRef]} role="menu" aria-label="更多">
            <button type="button" role="menuitem" className="pop-item" onClick={() => openManager("bookmarks")}>
              <span className="pop-item-icon"><IconStar size={15} /></span>
              <span className="pop-item-title">管理书签</span>
            </button>
            <button type="button" role="menuitem" className="pop-item" onClick={() => openManager("history")}>
              <span className="pop-item-icon"><IconHistory size={15} /></span>
              <span className="pop-item-title">浏览历史</span>
            </button>
            <button type="button" role="menuitem" className="pop-item" disabled={!isElectron} onClick={() => openManager("vault")}>
              <span className="pop-item-icon"><IconLock size={15} /></span>
              <span className="pop-item-title">密码库</span>
            </button>
            <button type="button" role="menuitem" className="pop-item" disabled={!isElectron} onClick={() => openManager("downloads")}>
              <span className="pop-item-icon"><IconDownload size={15} /></span>
              <span className="pop-item-title">下载管理</span>
              {downloads.length > 0 && (
                <span className="pop-item-end"><span className="bp-menu-badge">{downloads.length}</span></span>
              )}
            </button>
            <div className="pop-sep" />
            <button type="button" role="menuitem" className={`pop-item${bookmarkBar ? " is-selected" : ""}`} onClick={() => { toggleBookmarkBar(); setMoreOpen(false); }}>
              <span className="pop-item-icon"><IconLayers size={15} /></span>
              <span className="pop-item-title">{bookmarkBar ? "隐藏书签栏" : "显示书签栏"}</span>
              {bookmarkBar && <span className="pop-item-end"><span className="pop-item-check"><IconCheck size={14} /></span></span>}
            </button>
            <button type="button" role="menuitem" className="pop-item" disabled={!activeTab?.url || !isElectron} onClick={() => { beginFind(); setMoreOpen(false); }}>
              <span className="pop-item-icon"><IconSearch size={15} /></span>
              <span className="pop-item-title">页内查找</span>
            </button>
            <div className="bp-menu-zoom" role="group" aria-label="网页缩放">
              <span className="bp-menu-zoom-label">页面缩放</span>
              <div className="bp-zoom-pill">
                <Button size="xs" variant="ghost" className="bp-zoom-btn" icon={<IconMinus size={12} />} iconOnly
                  aria-label="缩小" disabled={!activeTab?.url || !isElectron || zoom <= 0.25} onClick={() => changeZoom(zoom - 0.1)} />
                <Button size="xs" variant="ghost" className="bp-zoom-val"
                  aria-label="重置缩放" disabled={!activeTab?.url || !isElectron} onClick={() => changeZoom(1)}>
                  {Math.round(zoom * 100)}%
                </Button>
                <Button size="xs" variant="ghost" className="bp-zoom-btn" icon={<IconPlus size={12} />} iconOnly
                  aria-label="放大" disabled={!activeTab?.url || !isElectron || zoom >= 3} onClick={() => changeZoom(zoom + 0.1)} />
              </div>
            </div>
            <div className="pop-sep" />
            <button type="button" role="menuitem" className={`pop-item${tabView === "preview" ? " is-selected" : ""}`} onClick={() => { updateSessionState(activeSessionId, { tabView: "preview" }); setMoreOpen(false); }}>
              <span className="pop-item-icon"><IconGlobe size={15} /></span>
              <span className="pop-item-title">网页视图</span>
              {tabView === "preview" && <span className="pop-item-end"><span className="pop-item-check"><IconCheck size={14} /></span></span>}
            </button>
            <button type="button" role="menuitem" className={`pop-item${tabView === "dom" ? " is-selected" : ""}`} onClick={() => { updateSessionState(activeSessionId, { tabView: "dom" }); setMoreOpen(false); }}>
              <span className="pop-item-icon"><IconCode size={15} /></span>
              <span className="pop-item-title">DOM 快照</span>
              {tabView === "dom" && <span className="pop-item-end"><span className="pop-item-check"><IconCheck size={14} /></span></span>}
            </button>
            <button type="button" role="menuitem" className={`pop-item${tabView === "console" ? " is-selected" : ""}`} onClick={() => { updateSessionState(activeSessionId, { tabView: "console" }); setMoreOpen(false); }}>
              <span className="pop-item-icon"><IconTerminal size={15} /></span>
              <span className="pop-item-title">控制台求值</span>
              {tabView === "console" && <span className="pop-item-end"><span className="pop-item-check"><IconCheck size={14} /></span></span>}
            </button>
            <div className="pop-sep" />
            <button type="button" role="menuitem" className="pop-item" disabled={!activeTab?.url} onClick={openExternal}>
              <span className="pop-item-icon"><IconExternalLink size={15} /></span>
              <span className="pop-item-title">在系统浏览器中打开</span>
            </button>
            <button type="button" role="menuitem" className="pop-item" onClick={() => void openDevTools()}>
              <span className="pop-item-icon"><IconBug size={15} /></span>
              <span className="pop-item-title">开发者工具</span>
            </button>
          </Popover>
        </div>
        </div>
        {/* 加载进度：工具栏底边的固定槽位，出现 / 消失不改变任何布局 */}
        <span className={`bp-load${loading ? " is-loading" : ""}`} aria-hidden />
      </div>
      <Collapse open={bookmarkBar && bookmarks.length > 0} lazy>
        {views ? views.bookmarks(fromCommands) : <>
        <div className="bp-bookmarks-bar" aria-label="书签栏">
          {directBookmarks.slice(0, 4).map((bookmark) => <Tooltip key={bookmark.id} content={bookmark.title}>
            <Button size="xs" variant="ghost" className="bp-bookmark" icon={bookmark.favicon_url && isBrowserHttpUrl(bookmark.favicon_url)
              ? <img src={bookmark.favicon_url} alt="" /> : <IconGlobe size={12} />}
              onContextMenu={(event) => { event.preventDefault(); setBookmarkMenu({ x: event.clientX, y: event.clientY, item: bookmark }); }}
              onClick={() => submitUrl(bookmark.url)}>
              <span>{bookmark.title}</span>
            </Button>
          </Tooltip>)}
          {Array.from(bookmarkFolders).slice(0, 2).map(([folder, items]) => <Menu key={folder}
            trigger={<Button size="xs" variant="ghost" className="bp-bookmark" icon={<IconFolder size={13} />}><span>{folder}</span></Button>}
            entries={items.map((item) => ({ label: item.title, onSelect: () => submitUrl(item.url) }))} />)}
          <Menu trigger={<IconButton size="xs" aria-label="书签栏更多" icon={<IconMoreHorizontal size={13} />} />}
            entries={[
              ...directBookmarks.slice(4).map((item) => ({ label: item.title, onSelect: () => submitUrl(item.url) })),
              ...Array.from(bookmarkFolders).slice(2).flatMap(([folder, items]) => [
                { label: folder, groupLabel: true }, ...items.map((item) => ({ label: item.title, onSelect: () => submitUrl(item.url) })),
              ]),
              { label: "管理书签", onSelect: () => openManager("bookmarks") },
            ]} />
        </div>
        </>}
      </Collapse>
      <Collapse open={visibleLoginOffer != null} lazy>
        {visibleLoginOffer && <div className="bp-login-offer" role="status">
          <span>{visibleLoginOffer.update ? "更新" : "保存"} {hostOf(visibleLoginOffer.origin)} 的账号「{visibleLoginOffer.username}」？</span>
          <div className="bp-tool-group">
            <Button size="xs" variant="primary" onClick={() => void resolveLogin("save")}>{visibleLoginOffer.update ? "更新" : "保存"}</Button>
            <Button size="xs" variant="ghost" onClick={() => void resolveLogin("never")}>此站点不提醒</Button>
            <IconButton size="xs" title="暂不保存" icon={<IconX size={13} />} onClick={() => void resolveLogin("skip")} />
          </div>
        </div>}
      </Collapse>
      <BrowserFindBar open={find?.tabId === activeTabId && shown} frame={(tabFrameRefs.current.get(activeTabId) ?? null) as FindGuest | null}
        seed={find?.seed ?? ""} onClose={() => setFind(null)} />

      {/* 视口 */}
      <div className="browser-viewport bp-viewport" ref={viewportRef} style={{ cursor: selecting ? "crosshair" : undefined }}>
        {tabs.map((tab) => {
          const isFront = tab.id === activeTabId && tabView === "preview";
          const hasPage = Boolean(tab.url || tab.src);
          // 前台且面板可见：正常显示；其余（有页面的）标签停泊——保持尺寸继续渲染，AI 可在后台操作
          const parked = hasPage && !(isFront && shown);
          const hiddenBlank = !hasPage && !isFront;
          return (
            <div
              key={tab.id}
              className={`browser-tab-frame-wrapper${parked ? " is-parked" : ""}${hiddenBlank ? " is-hidden" : ""}`}
              aria-hidden={parked || hiddenBlank}
            >
              {!hasPage ? (
                <BrowserStartPage onNavigate={submitUrl} />
              ) : isElectron ? (
                <webview
                  ref={getTabRefCallback(tab.id)}
                  src={mountSrcOf(tab)}
                  className="browser-frame-element"
                  // 允许网页请求新窗口：主进程拦下后改为在面板里新开标签（见 browser-agent.cjs）
                  {...({ allowpopups: "true" } as Record<string, string>)}
                />
              ) : (
                <iframe
                  ref={getTabRefCallback(tab.id)}
                  src={tab.src}
                  className="browser-frame-element"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                  title={`browser-${tab.id}`}
                />
              )}
              {tab.error && isFront && (
                <div className="bp-error">
                  <div className="bp-error-title">页面无法打开</div>
                  <div className="bp-error-msg">{tab.error}</div>
                  <Button size="sm" variant="ghost" onClick={() => reload(activeSessionId, tab.id)}>重试</Button>
                </div>
              )}
              <BrowserAgentOverlay agent={agent} tabId={tab.id} shown={isFront && shown} />
            </div>
          );
        })}

        {tabView === "dom" && (
          <div className="browser-subview browser-dom-view">
            <div className="browser-subview-header">
              <span className="browser-subview-title">DOM 结构快照（{activeTab?.title || "当前页面"}）</span>
              <Button size="sm" variant="ghost" disabled={!canAttach || capturing}
                onClick={() => void captureAction(async () => {
                  const source = sourceOf();
                  await ensureShareable(source.tabId);
                  let snapshot = "";
                  const currentFrame = tabFrameRefs.current.get(activeTabId);
                  try {
                    if (isGuestFrame(currentFrame)) snapshot = (await frameBridge.call<string>(activeTabId, "document.documentElement.outerHTML", { waitReady: true })) || "";
                    else if (currentFrame?.contentDocument) snapshot = currentFrame.contentDocument.documentElement.outerHTML;
                  } catch { /* ignore */ }
                  const truncated = redactDiagnostic(snapshot || `[页面 ${safeContextUrl(source.url)}]`).slice(0, 4000);
                  await attach(source, { kind: "dom", text: truncated });
                  updateSessionState(activeSessionId, { domSnapshot: truncated });
                })}
              >
                发送快照到输入框
              </Button>
            </div>
            <pre className="browser-code-pre">{domSnapshot || "暂无快照，点击上方按钮捕获当前页面 DOM"}</pre>
          </div>
        )}

        {tabView === "console" && (
          <div className="browser-subview browser-console-view">
            <div className="browser-subview-header">
              <span className="browser-subview-title">控制台求值</span>
            </div>
            <div className="browser-console-tip">输入 JavaScript 表达式，按 Enter 执行并把结果添加到输入框：</div>
            <div className="browser-console-input-row">
              <Input
                className="browser-console-input"
                placeholder="例如：document.title 或 location.href"
                aria-label="控制台表达式"
                disabled={!canAttach || capturing}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                  const code = e.currentTarget.value;
                  if (!code) return;
                  void captureAction(async () => {
                    const source = sourceOf();
                    await ensureShareable(source.tabId);
                    const result = await frameBridge.invoke<string>(source.tabId, code, { waitReady: true });
                    const output = result.ok ? String(result.value) : result.notReady ? "页面尚未就绪" : result.error;
                    await attach(source, { kind: "console", text: redactDiagnostic(`> ${code}\n${output}`).slice(0, 5500) });
                  });
                }}
              />
            </div>
          </div>
        )}

        {selecting && canAttach && (
          <div className="browser-annot-overlay active" onMouseMove={handleOverlayMouseMove} onClick={handleOverlayClick} onMouseLeave={() => setHoverInfo(null)}>
            <div className="browser-annot-tip">{multiSelect ? "依次点击要标注的网页元素" : "点击网页元素进行标注"} · Esc 退出</div>
            <ElementInspector hoverInfo={hoverInfo} cursorPos={cursorPos} containerRect={viewportSize ?? undefined} />
            {multiSelect && elementBatch.map((item, i) => <span key={i} className="bp-element-pin"
              style={{ left: item.clickX, top: item.clickY }}>{i + 1}</span>)}
          </div>
        )}

        <Collapse className="bp-annot-card-layer" open={!!annotState && canAttach} lazy>
        {annotState && (
          <div className="browser-annot-card" style={{ left: annotState.x, top: annotState.y }}>
            <div className="browser-annot-card-header">
              <span className="browser-annot-card-title">已选中元素</span>
              <IconButton size="xs" icon={<IconX size={12} />} title="关闭" onClick={() => { setAnnotState(null); setAnnotText(""); }} />
            </div>
            <div className="browser-annot-card-source">{annotState.source.substring(0, 160)}</div>
            {annotState.info && (
              <div className="browser-annot-info">
                <div className="browser-annot-info-title">
                  &lt;{annotState.info.tag}&gt;
                  {annotState.info.id && <span className="browser-annot-info-id">#{annotState.info.id}</span>}
                  {annotState.info.className && (
                    <span className="browser-annot-info-cls">.{annotState.info.className.split(" ").filter(Boolean).slice(0, 3).join(".")}</span>
                  )}
                </div>
                <div className="browser-annot-info-grid">
                  <span>尺寸</span><b>{annotState.info.width} × {annotState.info.height}px</b>
                  <span>位置</span><b>({annotState.info.x}, {annotState.info.y})</b>
                  <span>布局</span><b>{annotState.info.display}</b>
                  <span>字体</span><b>{annotState.info.fontSize}</b>
                  {annotState.info.color && <span>文字色</span>}
                  {annotState.info.color && <b style={{ color: annotState.info.color }}>{annotState.info.color}</b>}
                </div>
              </div>
            )}
            <Textarea
              className="browser-annot-card-textarea"
              value={annotText}
              onChange={(e) => setAnnotText(e.target.value)}
              placeholder="描述你希望 AI 关注的问题或修改建议…"
              autoFocus
            />
            <div className="browser-annot-card-actions">
              <Button size="sm" variant="ghost" onClick={() => { setMultiSelect(true); setElementBatch([annotState]); setAnnotState(null); }}>
                继续选取
              </Button>
              <Button size="sm" variant="primary" disabled={capturing} icon={<IconArrowUp size={12} />} onClick={handleSendAnnotToChat}>
                添加到对话
              </Button>
            </div>
          </div>
        )}
        </Collapse>
        <Collapse className="bp-element-batch-layer" open={selecting && multiSelect && canAttach} lazy>
          <div className="bp-element-batch">
            <span>已选 {elementBatch.length} 个元素</span>
            <div className="bp-element-list">{elementBatch.map((item, i) => <div key={i} className="bp-element-entry">
              <span>{i + 1}. {item.info?.selector || item.info?.tag || item.source}</span>
              <IconButton size="xs" title={`移除元素 ${i + 1}`} icon={<IconX size={12} />}
                onClick={() => setElementBatch((old) => old.filter((_, index) => index !== i))} />
            </div>)}</div>
            <Input size="sm" value={annotText} aria-label="批注说明" placeholder="添加说明（选填）" onChange={(event) => setAnnotText(event.target.value)} />
            <div className="browser-annot-card-actions">
              <Button variant="ghost" size="sm" onClick={toggleSelect}>退出</Button>
              <Button variant="primary" size="sm" disabled={!elementBatch.length || capturing} onClick={handleSendAnnotToChat}>添加到对话</Button>
            </div>
          </div>
        </Collapse>

        {/* 顶部提示：AI 在用户没在看的标签里工作 */}
        {elsewhereTab && elsewhereTab.id !== activeTabId && (
          <BrowserAgentElsewhere
            title={elsewhereTab.title || hostOf(elsewhereTab.url)}
            onView={() => { setActiveTab(activeSessionId, elsewhereTab.id); updateSessionState(activeSessionId, { agentElsewhere: null }); }}
            onDismiss={() => updateSessionState(activeSessionId, { agentElsewhere: null })}
          />
        )}

        {/* 底部状态胶囊：AI 正在做什么（AI 在别的标签工作时点击可切过去） */}
        {shown && (
          <BrowserAgentCapsule
            agent={agent}
            onReveal={agentTab && agentTab.id !== activeTabId ? () => setActiveTab(activeSessionId, agentTab.id) : undefined}
          />
        )}

        {sentToast && <div className="bp-toast" role="status">{sentToast}</div>}
        <div className={`bp-statusbar${linkTarget ? " is-visible" : ""}`} aria-hidden={!linkTarget}>{linkTarget}</div>

        {dialog && <BrowserPageDialog sessionId={activeSessionId} dialog={dialog} />}
      </div>
      <PointContextMenu view={views?.pointMenu} point={tabMenu} items={tabItems} onClose={() => setTabMenu(null)} />
      <PointContextMenu view={views?.pointMenu} point={bookmarkMenu} onClose={() => setBookmarkMenu(null)}
        items={bookmarkMenu ? [
          { label: "打开书签", onClick: () => submitUrl(bookmarkMenu.item.url) },
          { label: "编辑书签", onClick: () => openManager("bookmarks", bookmarkMenu.item) },
          { label: "删除书签", danger: true, onClick: () => {
            void api.deleteBrowserBookmark(bookmarkMenu.item.id).then(refreshBookmarks).catch((error: unknown) => showToast(String(error)));
          } },
        ] : []} />
      <BrowserManagerModals mode={manager} onMode={setManager} url={activeTab?.url || ""} title={activeTab?.title || ""}
        activeBookmark={activeBookmark} bookmarkToEdit={bookmarkToEdit} downloads={downloads} isElectron={isElectron}
        onNavigate={submitUrl} onVaultChanged={() => setVaultRevision((value) => value + 1)} />
      {shot && <BrowserScreenshotAnnotator key={shotSequence} open={shotOpen} shot={shot}
        canAttach={tabs.some((tab) => tab.id === shot.tabId && !tab.loginProtected)} onClose={() => setShotOpen(false)}
        onAttach={async (blob, note) => { await attach(shot, { kind: "screenshot", note }, blob); setShotOpen(false); }} />}
    </div>
  );
}
