/** 应用根（v5）：三栏骨架 + 右面板最大宽度限制 + 全屏模式。 */
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { NavKey } from "./components/Sidebar";
import { Workspace } from "./components/Workspace";
import { RollbackConfirmModal } from "./components/chat/RollbackConfirmModal";
import { ImageGallery } from "./components/chat/ImageGallery";
import { WhatsNewModal } from "./components/WhatsNewModal";
import { ResizeHandle } from "./components/ResizeHandle";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Toast } from "./components/Toast";
import { WindowNavCluster } from "./components/WindowNavCluster";
import { WindowControls } from "./components/WindowControls";
import { Divider, WindowControls as WindowButtons, WindowNavCluster as WindowNavigation } from "./plugins/WindowChrome";
// plan-24-106 M5：原 `@tomagranate/liquid-glass` 折射叠加层已整体移除（该包不可用，
// 且其 SVG feDisplacementMap 只对元素背后的背景副本做位移，无法采样窗口外桌面）。
// 真正的桌面折射改由主进程的原生面板承担（electron/liquid-glass.cjs）。
import { SettingsContent, type SettingsTab } from "./components/settings";
import { createMemorySettingsScope, MemorySettingsScopeContext } from "./components/settings/memorySettingsScope";
import { CommandCenter } from "./components/CommandCenter";
import { ArchivedProjectPrompt } from "./components/ArchivedProjectPrompt";
import { ProjectDialog, MiniChat } from "./plugins/DeferredWorkspace";
import { PluginSlot } from "./plugins/registry";
import { NativeTitleTooltip, PageTransition, TooltipProvider } from "./components/ui";
import { useUiStore, initUi } from "./store/ui";
import { usePanelStore } from "./store/panel";
import { useChatStore } from "./store/chat";
import { useUpdaterStore } from "./store/updater";
import { initTheme } from "./store/theme";
import { installFocusGuard } from "./utils/focusGuard";
import { setWindowMotion } from "./perf/bus";
import { applyPaneUpdate } from "./perf/paneTransition";
import { startBrowserAgentHost } from "./browserAgent/host";
import { useBot } from "./components/collaboration/store";
// 普通模式仍同步维护模式开关、项目与全局事件；房间 UI 及消息控件只在进入协作后加载。
const roomPages=()=>import("./components/collaboration/Workspace");
const RoomMain=lazy(()=>roomPages().then(m=>({default:m.Collaboration})));
const RoomIndex=lazy(()=>roomPages().then(m=>({default:m.CollaborationSidebar})));
type RoomInput={onSettings:(tab?: string)=>void};
function Collaboration(props:RoomInput){
  return <ErrorBoundary variant="panel">
    <Suspense fallback={<div role="status" aria-busy="true">正在打开协作…</div>}>
      <RoomMain {...props}/>
    </Suspense>
  </ErrorBoundary>;
}
function CollaborationSidebar(props:RoomInput){
  return <ErrorBoundary variant="panel">
    <Suspense fallback={<div role="status" aria-busy="true" aria-label="加载房间列表"/>}>
      <RoomIndex {...props}/>
    </Suspense>
  </ErrorBoundary>;
}

/** 中列最小宽（px）：与 tokens.css 的 --main-min-w 同值——拖拽上限与 CSS 渲染期钳制同口径（plan-20261016-ux）。 */
const MAIN_MIN_W = paneLimits.main;

/** 面板折叠/展开的过渡：统一为单一 CSS 几何过渡（见 client/src/perf/paneTransition.ts）。
 *
 *  曾尝试 View Transition 快照动画，但折叠态元素不生成旧快照、快照缩放与真实折行不同步，
 *  导致“中间先缩、右面板随后铺出”的两段式观感，已放弃（详见 paneTransition.ts 头部说明）。
 *  过渡期与收尾的“运动中”状态由 PerfBus 的 panel-anim 统一表达。
 *  下方 applyPaneUpdate 的调用点：本文件的左栏折叠、以及 store/panel.ts 的右栏展开/折叠/全屏。 */

import { createSurfaces } from "./plugins/surfaces";
import { WorkbenchPorts } from "./plugins/WorkbenchPorts";
import { useLegacyDrawer } from "./plugins/useLegacyDrawer";
import { layoutSnapshot, paneLimits, widthSource } from "../../frontend/src/core/layout";
import type { Bridge } from "../../frontend/src/core/host";

const scenes = createSurfaces("workbench.scenes", {
  Workspace, SettingsContent, Collaboration, CollaborationSidebar, MiniChat,
});
const dialogs = createSurfaces("workbench.overlays", {
  Toast, RollbackConfirmModal, ImageGallery, WhatsNewModal, CommandCenter, ArchivedProjectPrompt, ProjectDialog,
});
const controls = createSurfaces("workbench.controls", {
  WindowNavCluster:WindowNavigation, WindowControls:WindowButtons, ResizeHandle:Divider,
});
if (import.meta.hot) import.meta.hot.dispose(() => { controls.dispose(); dialogs.dispose(); scenes.dispose(); });

export default function App({ bridge }: { bridge?: Bridge } = {}) {
  const leftPanelElRef = useRef<HTMLDivElement>(null);
  const rightPanelElRef = useRef<HTMLDivElement>(null);
  const mainElRef = useRef<HTMLDivElement>(null);
  // plan-308-1555 M7：删除了原先的第二个开屏界面（纯 logo 蒙层）。
  // 用户要求只保留主进程 loading.html 那一个带加载指示的启动界面——
  // 两个开屏叠在一起会先看到「加载中」再闪一个「无加载图标的 logo」，观感割裂。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sizing = useMemo(() => widthSource(document.getElementById("root"), narrow => {
    if (!bridge) return;
    // 跨临界点才检查主输入。不能先把其祖先设为 inert 再回焦：IME 组合串已在失焦时提交。
    const writing = narrow && !!document.activeElement?.matches(".app-center .chat-panel textarea.composer-input");
    usePanelStore.getState().parkForInput(writing);
  }), [bridge]);
  const [memorySettingsScope]=useState(createMemorySettingsScope);
  const [nav, commitNav] = useState<NavKey | null>(null);
  const setNav=useCallback((value:NavKey|null)=>{
    memorySettingsScope.updateNav(value);commitNav(value);
  },[memorySettingsScope]);
  const collaboration = useBot(s => s.enabled);
  const inRoom = collaboration && nav !== "settings";
  const wasSettings = useRef(false);
  useEffect(() => {
    const restored = wasSettings.current && nav !== "settings";
    wasSettings.current = nav === "settings";
    if (!restored) return;
    // plan-20261103-flow-blank：设置返回后主区已重建、右面板仍保活，两者都需要重新提交布局。
    const frame = requestAnimationFrame(() => window.dispatchEvent(new Event("chatcoder:workspace-restored")));
    return () => cancelAnimationFrame(frame);
  }, [nav]);
  // plan-41-233：右面板状态按会话分桶，这里跟随会话切换同步「当前桶」。
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  // 进入设置前的位置：首页用 null + 空会话 ID 与消息页区分。
  const [returnLocation, setReturnLocation] = useState<{ nav: NavKey | null; sessionId: number | null }>({ nav: null, sessionId: null });
  const [settingsTab, setSettingsTab] = useState<string | undefined>(undefined);
  // v19: 设置页当前 tab（左侧 SettingsSidebar 与内容区共享）。
  const [settingsActiveTab, commitSettingsTab] = useState<SettingsTab>("general");
  const setSettingsActiveTab=useCallback((value:SettingsTab)=>{
    memorySettingsScope.updateTab(value);commitSettingsTab(value);
  },[memorySettingsScope]);
  const leftPanelWidth = useUiStore((s) => s.leftPanelWidth);
  const setLeftPanelWidth = useUiStore((s) => s.setLeftPanelWidth);
  const rightExpanded = usePanelStore((s) => s.expanded && !s.parkedForInput);
  const rightPanelWidth = usePanelStore((s) => s.width);
  const rightFullscreen = usePanelStore((s) => s.fullscreen);
  const setRightPanelWidth = usePanelStore((s) => s.setWidth);
  // plan-memory-fix：拓展/自动化等页面态不属于任何会话，右面板（会话工作台）一律收起；
  // 只派生显示态、不改面板桶状态，回到会话时自然恢复原先的展开与否。
  const pageMode = nav !== null && nav !== "chat";
  /** plan-20261025-shell（需求 7）：新建任务页（空态首页）同样没有右面板——面板与它的开关一并隐藏，
   *  只派生显示态、不改面板桶状态，进入会话后按原先的展开与否恢复。 */
  const homePage = !pageMode && currentSessionId == null;
  const rightAvailable = !collaboration && !pageMode && !homePage;
  // plan-20261101-performance：空间不足只折叠显示态，保留用户宽度和展开偏好。
  // plan-20261216：小屏只派生抽屉/面板显示态，不覆盖用户已保存的分栏尺寸。
  const [drawer, setDrawer] = useState(false);
  const snapshot = useMemo(() => layoutSnapshot(sizing.value, leftPanelWidth, rightPanelWidth, sidebarCollapsed,
    rightExpanded && rightAvailable, rightFullscreen, !bridge),
    [sizing, leftPanelWidth, rightPanelWidth, sidebarCollapsed, rightExpanded, rightAvailable, rightFullscreen, bridge]);
  const layout = useSyncExternalStore(sizing.subscribe, snapshot);
  const compact = layout.navDrawer;
  const sheet = !!bridge && layout.toolDrawer;
  useEffect(() => { setDrawer(false); }, [currentSessionId, nav, compact]);
  useEffect(() => { if (sheet || rightFullscreen) setDrawer(false); }, [sheet, rightFullscreen]);
  // plan-20261216-split-ink：新工作台在最窄时也能用抽屉；旧入口维持原全屏回退。
  const panelFits = !!bridge || layout.fits;
  const rightShown = rightExpanded && rightAvailable && (rightFullscreen || panelFits);
  const panelFitsRef = useRef(panelFits);
  panelFitsRef.current = panelFits;
  const rightFull = rightShown && rightFullscreen;
  // 右栏发起的编辑请求必须把输入框露出来。只让抽屉临时让位，保留会话标签与宽窗停靠偏好。
  useLayoutEffect(() => {
    if (!sheet && !rightFull) return;
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; origin?: string; sessionId?: number }>).detail;
      if (detail?.origin !== "right-panel" && !(event.type === "chatcoder:composer-prefill" && detail?.origin === "command-center")) return;
      const quote = event.type === "chatcoder:focus-composer";
      if (quote ? detail.sessionId !== useChatStore.getState().currentSessionId : !detail.text) return;
      const region = bridge?.snapshot().main ?? mainElRef.current;
      const field = region?.querySelector<HTMLTextAreaElement>(".chat-panel textarea.composer-input");
      if (!field) return;
      const before = document.activeElement;
      const { value, selectionStart, selectionEnd, selectionDirection } = field;
      const panel = usePanelStore.getState();
      if (panel.fullscreen) panel.setFullscreen(false);
      if (bridge && !layout.fits) panel.parkForInput(true);
      // Vue 提交 inert 与抽屉的焦点归还之后，再交给同一会话的原编辑器。
      requestAnimationFrame(() => {
        if (!field.isConnected || field.closest("[inert],[hidden]") ||
            usePanelStore.getState().activeBucket !== panel.activeBucket) return;
        const active = document.activeElement;
        if (active && active !== before && active !== document.body &&
            !active.matches(".app-main,.wc-slot-panel button,.wc-slot-fs button")) return;
        field.focus({ preventScroll: true });
        if (field.value === value) field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        // 被 inert 盖住时写入的前缀，在首次重新聚焦时可能把插入点重置到开头。
        else if (quote ? field.value.startsWith(value) : !value.trim() && field.value === detail.text) {
          field.setSelectionRange(field.value.length, field.value.length);
        }
      });
    };
    window.addEventListener("chatcoder:composer-prefill", reveal);
    window.addEventListener("chatcoder:focus-composer", reveal);
    return () => {
      window.removeEventListener("chatcoder:composer-prefill", reveal);
      window.removeEventListener("chatcoder:focus-composer", reveal);
    };
  }, [bridge, sheet, rightFull, layout.fits]);
  const rightAvailableRef = useRef(rightAvailable);
  rightAvailableRef.current = rightAvailable;
  /** plan-20261016-ux（问题 10）：右面板全屏时左栏按折叠处理——全屏面板盖住了左栏，但左上角导航区仍按
   *  左栏宽度画侧栏底色，顶部出现一块颜色不一致的区域和一道接缝；折叠后导航区与标题栏连成一条。
   *  只派生显示态，不改用户的折叠偏好，退出全屏即恢复。 */
  const sidebarHidden = (compact ? !drawer : sidebarCollapsed) || rightFull || sheet;
  const legacyDrawer = !bridge && compact && !sidebarHidden;
  const legacyLeft = compact ? layout.left : leftPanelWidth;
  useLegacyDrawer(!bridge && compact, legacyDrawer, String(nav) + ":" + currentSessionId,
    leftPanelElRef, mainElRef, setDrawer);
  const rightFullRef = useRef(rightFull);
  rightFullRef.current = rightFull;

  /** 左栏折叠/展开（S7）：与右栏同走 applyPaneUpdate——View Transition 快照动画，
   *  布局一次性到位、主线程逐帧零布局；能力缺失或用户要求减少动效时自动退化。
   *  全屏时点「展开侧栏」= 退出全屏并展开左栏（全屏下左栏不可见，按钮不能点了没反应）。 */
  const toggleSidebar = useCallback(() => {
    if (compact) {
      if (rightFullRef.current || sheet) {
        usePanelStore.getState().closePanel();
        // 关闭工具后，718px 及以上恢复常驻导航；显式展开必须覆盖先前手动收起。
        if (!layout.compact) {
          setSidebarCollapsed(false);
          return;
        }
      }
      setDrawer(v => !v);
      return;
    }
    if (rightFullRef.current) {
      usePanelStore.getState().setFullscreen(false);
      setSidebarCollapsed(false);
      return;
    }
    applyPaneUpdate(() => setSidebarCollapsed((v) => !v));
  }, [compact, sheet, layout.compact]);
  /** 标题栏的右面板开关：全屏时此前直接 return（点了没反应），现在等同收起面板（同时退出全屏） */
  const toggleRightPanelFromTitlebar = useCallback(() => {
    const panel = usePanelStore.getState();
    if (panel.fullscreen) {
      panel.closePanel();
      return;
    }
    if (!panelFitsRef.current) {
      panel.setFullscreen(true);
      return;
    }
    panel.togglePanel();
  }, []);

  // plan-20261122-right-panel：同步切换面板布局与标签，避免先绘制旧会话的面板或将同一次操作写回旧会话。
  useLayoutEffect(() => {
    const { setActiveSession } = usePanelStore.getState();
    setActiveSession(useChatStore.getState().currentSessionId);
    return useChatStore.subscribe((next, prev) => {
      if (next.currentSessionId !== prev.currentSessionId) setActiveSession(next.currentSessionId);
    });
  }, []);

  useEffect(() => {
    initTheme(); initUi();
    // plan-31-151 S3：data-window-drag 分流已移除——标题栏统一走系统 -webkit-app-region:drag。
    // plan-31-151 S2：监听主进程 maximize/unmaximize 事件，修复 frame:true +
    //   titleBarStyle:"hidden" 最大化时客户区外扩 8px 非客户区导致的边缘内容裁切。
    const offMaximizeChange = window.chatcoderAPI?.onMaximizeChange?.((isMax, inset) => {
      document.body.classList.toggle("maximized", isMax);
      // plan-20261016-ux（问题 6）：标题栏补偿只认主进程算出的真实外扩量（正常为 0）
      if (inset) {
        const root = document.documentElement.style;
        root.setProperty("--win-inset-top", `${inset.top || 0}px`);
        root.setProperty("--win-inset-left", `${inset.left || 0}px`);
        root.setProperty("--win-inset-right", `${inset.right || 0}px`);
      }
    });
    // 更新状态通道：订阅主进程推送（侧栏/关于页共享）
    useUpdaterStore.getState().init();
    // 启动全局状态通道：跨会话运行态/活动时间（侧栏实时化，不随会话切换重建）
    useChatStore.getState().connectGlobalEvents();
    // plan-20261015-browser-agent：桌面端登记为内置浏览器宿主（AI 直接操作右侧面板里的网页）
    const stopBrowserHost = startBrowserAgentHost();
    // 启动时立即触发 Bootstrap（加载项目、会话、模型与提供商列表）
    void useChatStore.getState().loadBootstrap();

    // 全局焦点保护：覆盖"切换页面后输入框无法聚焦/IME 卡死"的兜底逻辑
    const guard = installFocusGuard();
    // 主进程在改窗口几何前同步发来运动态（IPC window:motion）。
    // S7 起面板折叠/展开的过渡由 applyPaneUpdate 接管（View Transition），
    // 不再需要 chatcoder:panel-before-* 事件。
    const offMotion = window.chatcoderAPI?.onWindowMotion?.((payload) => {
      const active = payload?.active === true;
      (window as unknown as { __chatcoderWindowMotion?: boolean }).__chatcoderWindowMotion = active;
      document.documentElement.setAttribute("data-window-motion", active ? "1" : "0");
      setWindowMotion(active); // PerfBus：窗口几何运动状态（S3）
      window.dispatchEvent(new CustomEvent("chatcoder:window-motion", { detail: { active } }));
    });
    return () => {
      guard.dispose();
      offMotion?.();
      offMaximizeChange?.();
      stopBrowserHost();
      useChatStore.getState().disconnectGlobalEvents();
    };
  }, []);

  // plan-20261015-browser-agent：右面板是否真的在屏幕上（页面态下面板收起）——浏览器面板据此
  // 决定 webview 正常显示还是停泊在后台继续运行，AI 宿主据此决定是否播放可视化动画
  useEffect(() => {
    usePanelStore.getState().setOnScreen(rightShown);
  }, [rightShown]);

  // Ctrl+B 切换侧栏（对齐 zcode）；Ctrl+J 终端；Ctrl+N 新建任务（事件处理见下方 chatcoder:new-task）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // plan-20261216-split-ink：选词与嵌套编辑器先消费快捷键，不能弹出侧栏或切到新任务。
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        // 新建任务页 / 设置等页面态没有右面板：此时打开终端只会改不可见的面板状态，进会话后面板莫名弹出
        if (rightAvailableRef.current) usePanelStore.getState().openTab("terminal");
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("chatcoder:new-task"));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [toggleSidebar]);

  const openSettings = useCallback((tab?: string) => {
    // 已在设置页内再开（如工作流页的“前往子智能体设置”、命令中心）：只切 tab。
    // 此时 nav 已是 settings，若照常记录返回位置，离开时会“返回”到设置页本身（回不去）；
    // 入场快照只在从工作区进入时记录一次。
    if (nav !== "settings") {
      const { currentSessionId } = useChatStore.getState();
      setReturnLocation({ nav, sessionId: currentSessionId });
      // 设置页需要左栏（设置导航）：直接展开，不走 toggleSidebar（后者在全屏时会退出全屏）
      if (sidebarCollapsed) applyPaneUpdate(() => setSidebarCollapsed(false));
    }
    if (tab) setSettingsActiveTab(tab as SettingsTab);
    setSettingsTab(tab);
    setNav("settings");
  }, [nav, sidebarCollapsed]);

  // 设置页内的跳转（如工作流页“前往子智能体设置”）：页面之间不直接持有导航状态，经事件交给这里
  useEffect(() => {
    const onOpenTab = (event: Event) => {
      const tab = (event as CustomEvent<{ tab?: string }>).detail?.tab;
      if (tab) openSettings(tab);
    };
    window.addEventListener("chatcoder:open-settings-tab", onOpenTab);
    return () => window.removeEventListener("chatcoder:open-settings-tab", onOpenTab);
  }, [openSettings]);

  const leaveSettings = useCallback(() => {
    const target = returnLocation;
    // 返回位置不能是设置页本身（兜底：其它入口若写入了 settings，统一回到工作区首页）
    setNav(target.nav === "settings" ? null : target.nav);
    if (target.sessionId === null) {
      // plan-404-1892（图5）：统一走 startNewTask——此前手写子集漏了 artifacts 等字段，
      // 从设置页回到空会话时右侧任务摘要会残留旧会话产物
      useChatStore.getState().startNewTask();
    }
    // 退出设置页后自动刷新模型列表
    void useChatStore.getState().loadModels();

    // 从设置页返回会话页后主动聚焦输入框（登录/配置期间 textarea 已卸载重挂，
    // 不恢复焦点则用户点击会被"窗口未聚焦"或卸载竞态吞掉）
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("chatcoder:focus-composer"));
    }, 50);
  }, [returnLocation]);

  // 新建任务：Ctrl+N 与命令中心「新建任务」共用此事件，语义同侧栏点「新建任务」。
  // 设置页里侧栏已换成设置导航（不挂载 Sidebar），这里不依赖侧栏，先按正常路径离开设置，再进入会话页空态。
  useEffect(() => {
    const onNewTask = () => {
      if (nav === "settings") leaveSettings();
      if (useBot.getState().enabled) {
        useBot.getState().go(null);
        return;
      }
      setNav("chat");
      useChatStore.getState().startNewTask();
      window.dispatchEvent(new CustomEvent("chatcoder:focus-composer"));
    };
    window.addEventListener("chatcoder:new-task", onNewTask);
    return () => window.removeEventListener("chatcoder:new-task", onNewTask);
  }, [nav, leaveSettings]);

  // v16: 模型选择器「管理模型」入口 —— 打开设置页并定位到模型 tab
  useEffect(() => {
    const handler = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: string }>).detail?.tab;
      openSettings(tab);
    };
    window.addEventListener("chatcoder:open-settings", handler);
    return () => window.removeEventListener("chatcoder:open-settings", handler);
  }, [openSettings]);
  // S14（plan-41-197）：反向通道——设置页内容区需要“离开设置页进入刚打开的会话”时
  // （如归档恢复并打开），由内容区派发该事件：退出设置并回到工作区。
  // 与 leaveSettings 的差异：**不按入场快照重置 currentSessionId**——调用方刚刚
  // switchSession 切到目标会话，若在这里重置会话会被清掉（“点了恢复并打开却没进会话”）。
  useEffect(() => {
    const handler = (e: Event) => {
      // plan-41-198：detail.nav 指定离开设置后的落点——设置页「扩展管理 → 前往市场」
      // 需要直接落到左面板「拓展」（nav=skills），而不是回入场快照的会话。
      const targetNav = (e as CustomEvent<{ nav?: string }>).detail?.nav;
      setNav((targetNav as NavKey | undefined) ?? null);
      void useChatStore.getState().loadModels();
      window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent("chatcoder:focus-composer"));
      }, 50);
    };
    window.addEventListener("chatcoder:leave-settings", handler);
    return () => window.removeEventListener("chatcoder:leave-settings", handler);
  }, []);

  // plan-20261009-ui A：输入框「+」浮窗里的「探索更多插件 / 技能 / 连接器」需要直接落到左侧「拓展」页
  // （nav=skills），分类由 store/navIntent 的意图让目标页挂载时预选；与侧栏点「拓展」同一路径（setNav）。
  useEffect(() => {
    const handler = (e: Event) => {
      const target = (e as CustomEvent<{ nav?: string }>).detail?.nav;
      if (target) setNav(target as NavKey);
    };
    window.addEventListener("chatcoder:navigate", handler);
    return () => window.removeEventListener("chatcoder:navigate", handler);
  }, []);

  // plan-73-323：宠物面板 → 主窗的两个入口
  //  ①「查看会话」：切到目标会话并退出设置页（复用 switchSession 与既有 leave-settings 通道，
  //    该通道不重置 currentSessionId，所以刚切的会话不会被盖掉）；
  //  ② 面板底部齿轮：打开「设置 → 宠物」。
  useEffect(() => {
    const offFocus = window.chatcoderAPI?.onPetFocusSession?.((sessionId) => {
      useBot.getState().toggle(false);
      void useChatStore.getState().switchSession(sessionId);
      window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
    });
    const offSettings = window.chatcoderAPI?.onPetOpenSettings?.(() => {
      openSettings("pets");
    });
    return () => {
      offFocus?.();
      offSettings?.();
    };
  }, [openSettings]);
  // v19: 命令中心跳转设置 tab 同步
  useEffect(() => {
    if (settingsTab && nav === "settings") setSettingsActiveTab(settingsTab as SettingsTab);
  }, [settingsTab, nav]);
  // 设置入口由 openSettings 捕获，避免 nav 变化后覆盖首页的会话 ID。

  /** 中间区容器 ref：分隔条拖拽期间其内容根（PageTransition）被 ResizeHandle 冻结，
   *  消息 markdown/虚拟列表不再随面板宽度每帧重排（性能冻结，见 ResizeHandle Props）。 */

  // plan-31-151 S5：面板宽度由 React inline style 单源写入——effect 二次写回 DOM 是
  //   bcc223d 引入的冗余（与 inline style 重复），且会在 View Transition 快照期间
  //   污染「新状态」采样（同一几何属性三个写入者竞争，快速开合时动画方向/时序错乱）。

  const Scene = scenes.useSurfaces();
  const Dialog = dialogs.useSurfaces();
  const Control = controls.useSurfaces();
  if (bridge) return (
    <ErrorBoundary>
      <TooltipProvider>
        <NativeTitleTooltip />
        <WorkbenchPorts bridge={bridge} left={leftPanelElRef} right={rightPanelElRef}
          settings={nav === "settings" ? {
            active: settingsActiveTab, back: leaveSettings,
            open: tab => { setSettingsActiveTab(tab); setDrawer(false); },
          } : null}
          pageKey={nav === "settings" ? "settings:" + settingsActiveTab : String(nav) + ":" + currentSessionId}
          frame={{
            layout, hidden: sidebarHidden, shown: rightShown, full: rightFull, available: rightAvailable,
            home: homePage && !inRoom, drawer: compact && drawer && !rightFull && !sheet,
            dismiss: () => sheet ? usePanelStore.getState().closePanel() : setDrawer(false), configureModel: () => openSettings("models"),
          }}
          onStarted={() => setNav(null)} regions={{
          overlay: <><Dialog.Toast />
        <Dialog.RollbackConfirmModal />
        <Dialog.ImageGallery />
        <Dialog.WhatsNewModal />
        {!inRoom && <Dialog.CommandCenter panelFits={panelFits || rightFullscreen} />}
        <Dialog.ArchivedProjectPrompt />
        {/* plan-20261009-ui U1：新建 / 编辑项目弹窗单例（侧栏、输入框工作区选择器共用） */}
        <Dialog.ProjectDialog /></>,
          left: <>{nav === "settings" ? (
            /* v19: 设置侧栏经插件 slot 渲染（与外部侧栏共用壳与宽度）。 */
            <PluginSlot slot="settings-sidebar" tab={settingsActiveTab} onTab={(tab: SettingsTab) => { setSettingsActiveTab(tab); setDrawer(false); }} onBack={leaveSettings} />
          ) : inRoom ? (
            <Scene.CollaborationSidebar onSettings={openSettings} />
          ) : (
            <PluginSlot slot="sidebar" nativeNavigation active={nav} onChange={(k: NavKey) => { setDrawer(false); if (k === "settings") { openSettings(); return; } setNav(k); if (k === "chat") useChatStore.getState().startNewTask(); }} onSessionFocus={() => { setDrawer(false); setNav(null); }} collapsed={sidebarHidden} onToggleCollapse={toggleSidebar} />
          )}</>,
          leftGrip: <><Control.ResizeHandle side="left" baseWidth={layout.left} minWidth={paneLimits.left} maxWidth={paneLimits.leftMax}
            maxViewportRatio={paneLimits.leftRatio} savedMax={paneLimits.leftSavedMax} reservePx={layout.reserve + paneLimits.gutters + (rightShown ? layout.right : 0)} panelEl={leftPanelElRef} onCommit={setLeftPanelWidth} freezeRefs={[leftPanelElRef]} disabled={sidebarHidden || compact} /></>,
          rightGrip: <>{rightShown && !rightFull && !sheet && <Control.ResizeHandle side="right" baseWidth={layout.right}
            minWidth={paneLimits.right} maxWidth={paneLimits.rightSavedMax} savedMax={paneLimits.rightSavedMax} reservePx={layout.reserve + paneLimits.gutters} panelEl={rightPanelElRef} onCommit={setRightPanelWidth} freezeRefs={[rightPanelElRef]} />}</>,
          header: <>{!inRoom && <PluginSlot slot="titlebar" leftCollapsed={sidebarHidden} rightCollapsed={!rightShown} page={pageMode} panelAvailable={rightAvailable} onToggleRight={toggleRightPanelFromTitlebar} />}</>,
          main: <><PageTransition id={nav === "settings" ? "settings" : inRoom ? "collaboration" : "workspace"}>
                {nav === "settings"
                  ? <div className="settings-tex-host" data-active-setting={settingsActiveTab}><MemorySettingsScopeContext.Provider value={memorySettingsScope}><Scene.SettingsContent tab={settingsActiveTab} /></MemorySettingsScopeContext.Provider></div>
                  : inRoom ? <Scene.Collaboration onSettings={openSettings} />
                  : <Scene.Workspace nav={nav} onSessionStart={() => setNav(null)} />}
              </PageTransition></>,
          right: <><PluginSlot slot="right-panel" visible={rightShown} /></>,
          windows: <><Control.WindowNavCluster collapsed={sidebarHidden} onBackFromSettings={nav === "settings" ? leaveSettings : undefined} onToggle={toggleSidebar} onSessionFocus={() => setNav(null)}
          onMode={value => {
            if (nav === "settings") leaveSettings();
            useBot.getState().toggle(value);
          }} />
        {/* plan-20261025-shell：右上角 全屏 / 面板开关 / 窗口按钮——同样是全局固定层，面板展开收起时位置不变 */}
        <Control.WindowControls panelAvailable={rightAvailable} panelShown={rightShown} fullscreen={rightFull} onTogglePanel={toggleRightPanelFromTitlebar} /></>,
          mini: <>{rightFull && <Scene.MiniChat key={currentSessionId} native />}</>,
          }} />
      </TooltipProvider>
    </ErrorBoundary>
  );

  return (
    <ErrorBoundary>
      {/* S0（plan-41-197）：全局 Tooltip Provider —— 所有 ui/Tooltip 消费点
          （侧栏/顶栏/右面板/设置页图标按钮）共享统一展示延迟（200ms）。 */}
      <TooltipProvider>
      {/* S1（plan-41-197）：接管存量原生 title——全站悬停提示统一为圆角卡片浮层，
          与 ui/Tooltip 共享展示延迟（不再出现浏览器自带的方形浮块）。 */}
      <NativeTitleTooltip />
      {/* plan-20261025-shell（需求 5）：左栏铺在最底层，中间 / 右侧面板是浮在其上的微圆角卡片。
          rp-shown / rp-full 与 data-wc 只驱动卡片预留给右上角控件组的宽度（见 shell.css）。 */}
      <div
        className={"app-shell" + (rightShown ? " rp-shown" : "") + (rightFull ? " rp-full" : "") + (sidebarHidden || legacyDrawer ? " sidebar-collapsed" : "")}
        data-wc={rightAvailable ? "panel" : "win"}
        style={{ ["--pane-w" as string]: sidebarHidden || legacyDrawer ? "0px" : `${leftPanelWidth}px` }}
      >
        {/* plan-565-2323 G15：两个全局固定浮层（左上导航组 / 右上控件组）必须排在**所有**
            `-webkit-app-region: drag` 元素之后（即 .app-right 之后、本容器末尾）。

            原因（本次事故根因，plan-282-1520 已记录过同类机制）：
            Electron 的拖拽区仲裁以 DOM 顺序为准——drag 元素的后代声明 no-drag 能从拖拽区里「挖洞」，
            但**独立的固定浮层**落在某个 drag 元素的矩形之上时，不会挖洞，drag 直接吞掉点击。
            折叠侧栏后中间卡片左移，`.titlebar`（drag 区）的矩形从 x=6 起重新罩住左上导航组，
            于是「第一次折叠能点、折叠后就点不了」；右上控件组则从一开始就叠在 `.titlebar` /
            `.rp-head` 的 drag 区上，所以窗口按钮始终点不动。
            把这两个浮层放到 DOM 末尾后，它们的 no-drag 位于所有 drag 声明之后，仲裁以它们为准。 */}
        <Toast />
        <RollbackConfirmModal />
        <ImageGallery />
        <WhatsNewModal />
        {!inRoom && <CommandCenter panelFits={panelFits || rightFullscreen} />}
        <ArchivedProjectPrompt />
        {/* plan-20261009-ui U1：新建 / 编辑项目弹窗单例（侧栏、输入框工作区选择器共用） */}
        <ProjectDialog />
        {/* v18 布局重构（对齐 zcode）：左侧栏全高（含 logo/导航箭头），
            右侧 = 顶部标题栏 + 内容行（消息流 + 右侧面板）。 */}
        {/* plan-128-518：--left-w 恒等于展开宽度，侧栏内容始终按它布局；折叠只把面板宽度收到 0 并裁切 */}
        {legacyDrawer && <div className="wb-scrim" aria-hidden="true" onClick={() => setDrawer(false)} />}
        <div ref={leftPanelElRef} tabIndex={legacyDrawer ? -1 : undefined}
          className={`app-pane app-pane-left collapsible${sidebarHidden ? " collapsed" : legacyDrawer ? " wb-drawer" : ""}`}
          style={{ ["--left-w" as string]: `${legacyLeft}px`, width: sidebarHidden ? 0 : legacyLeft, flexBasis: sidebarHidden ? 0 : legacyLeft }}>
          {nav === "settings" ? (
            /* v19: 设置侧栏经插件 slot 渲染（与外部侧栏共用壳与宽度）。 */
            <PluginSlot slot="settings-sidebar" tab={settingsActiveTab} onTab={(tab: SettingsTab) => { setSettingsActiveTab(tab); setDrawer(false); }} onBack={leaveSettings} />
          ) : inRoom ? (
            <CollaborationSidebar onSettings={openSettings} />
          ) : (
            <PluginSlot slot="sidebar" active={nav} onChange={(k: NavKey) => { setDrawer(false); if (k === "settings") { openSettings(); return; } setNav(k); if (k === "chat") useChatStore.getState().startNewTask(); }} onSessionFocus={() => { setDrawer(false); setNav(null); }} collapsed={sidebarHidden} onToggleCollapse={toggleSidebar} />
          )}
        </div>
        {/* RFL-1（plan-329-1647 S4）：中列不冻结——拖左分隔条时中列内容宽度实时跟随，消息流文本逐帧折行。
            左侧例外（plan-282-1520）：侧栏内容根 freezeRefs 钉住后逐帧跟随面板宽，拖拽期不留空白带。 */}
        {/* 折叠时不卸载分隔条：保持挂载、只禁用拖拽命中，接缝线由 CSS 在折叠态直接隐藏（见 global.css 的 .resize-handle.is-disabled） */}
        {/* plan-20261016-ux（问题 10）：左栏上限随窗口宽适度放大（max(480, 窗口宽 × 24%)，store 兜底 640） */}
        <ResizeHandle side="left" baseWidth={leftPanelWidth} minWidth={240} maxWidth={480} maxViewportRatio={0.24} reservePx={MAIN_MIN_W} panelEl={leftPanelElRef} onCommit={setLeftPanelWidth} freezeRefs={[leftPanelElRef]} disabled={sidebarHidden || compact} />
        <div className="app-right">
          {/* plan-20261025-shell：中间卡片 = 标题栏 + 主区；设置页同样渲染在这张卡片里（需求 6） */}
          <div className="app-center">
            {/* v19: 标题栏与右面板经插件 slot 渲染。
                plan-41-233：页面态（拓展/定时任务/设置等 nav 页）传 page——隐藏会话标题、项目
                与右侧图标组；左侧 logo/折叠/前进后退保留，页面态的会话聚焦由 Sidebar 抑制。 */}
            {!inRoom && <PluginSlot slot="titlebar" leftCollapsed={sidebarHidden} rightCollapsed={!rightShown} page={pageMode} panelAvailable={rightAvailable} onToggleRight={toggleRightPanelFromTitlebar} />}
            <main ref={mainElRef} tabIndex={-1} className={`app-main${!rightShown ? " right-panel-collapsed" : ""}`}>
              {/* plan-282-1421（第3项）：设置 ↔ 工作区切换过渡（id 为页面标识）。
                  plan-353-1738 M3（S1）：id 收敛为二值语义——此前用 `ws-${nav}`，
                  工作区内每次导航（chat ↔ scheduled ↔ skills）都会**同时**改变外层与本层 id，
                  两层同一套位移 + 淡入同帧播放（位移视觉叠加、opacity 相乘），
                  正是「快得不自然」的来源之一。现外层只负责 settings ↔ 工作区这一次切换，
                  工作区内部导航完全交给 Workspace 内层过渡，任何时刻只播一层。 */}
              <PageTransition id={nav === "settings" ? "settings" : inRoom ? "collaboration" : "workspace"}>
                {nav === "settings"
                  ? <div className="settings-tex-host"><MemorySettingsScopeContext.Provider value={memorySettingsScope}><SettingsContent tab={settingsActiveTab} /></MemorySettingsScopeContext.Provider></div>
                  : inRoom ? <Collaboration onSettings={openSettings} />
                  : <Workspace nav={nav} onSessionStart={() => setNav(null)} />}
              </PageTransition>
            </main>
          </div>
          {/* plan-95: 动态上限 = 容器宽 − reservePx，防溢出裁剪。
              plan-20261016-ux（问题 10）：去掉静态 1200px 上限（大屏上只能拖到约一半），只保留中列最小宽；
              渲染期另有 CSS max-width 同口径钳制（见 .app-pane-right）。
              RFL-1（S4）：freezeRefs 收窄为仅右面板内容根——中列实时跟随（消息流逐帧折行），
              右面板内的 Monaco/xterm 不逐帧重排，松手后由收敛序列一次解冻。 */}
          {rightShown && !rightFull && <ResizeHandle side="right" baseWidth={rightPanelWidth} minWidth={280} maxWidth={Number.POSITIVE_INFINITY} reservePx={MAIN_MIN_W} panelEl={rightPanelElRef} onCommit={setRightPanelWidth} freezeRefs={[rightPanelElRef]} />}
          {/* plan-20261025-shell：全屏态改为铺满窗口的 fixed 卡片（四周留同样的卡片间距），宽度交给 inset 推导 */}
          <div ref={rightPanelElRef} className={`app-pane app-pane-right${rightShown ? "" : " collapsed"}${rightFull ? " fullscreen" : ""}`} style={{ width: rightShown ? (rightFull ? "auto" : `${rightPanelWidth}px`) : "0px", flexBasis: rightShown ? (rightFull ? "auto" : `${rightPanelWidth}px`) : "0px" }}>
            {/* plan-41-233：内容常驻挂载——折叠只变几何（width:0 + visibility:hidden），
                终端 PTY 与浏览器页面不再因折叠被卸载重建（用户诉求：折叠再展开保留状态）。 */}
            <PluginSlot slot="right-panel" visible={rightShown} />
          </div>
        </div>
        {/* plan-20261016-ux（问题 10）：右面板全屏时右下角的主对话小窗（隐藏 / 打开 / 常驻） */}
        {rightFull && <MiniChat key={currentSessionId} />}
        {/* plan-565-2323 G15：两个全局固定浮层放在本容器**最后**——DOM 顺序在所有 drag 元素之后，
            它们的 `-webkit-app-region: no-drag` 才会被 Electron 的拖拽区仲裁采纳（详见上方说明）。
            位置由 CSS 的 fixed 定位决定，与文档顺序无关，移到末尾不改变任何视觉位置。 */}
        {/* plan-128-518：左上角 logo / 折叠 / 前进后退——全局固定层，折叠展开都是同一个实例、同一个位置 */}
        <WindowNavCluster collapsed={sidebarHidden} onBackFromSettings={nav === "settings" ? leaveSettings : undefined} onToggle={toggleSidebar} onSessionFocus={() => setNav(null)}
          onMode={value => {
            if (nav === "settings") leaveSettings();
            useBot.getState().toggle(value);
          }} />
        {/* plan-20261025-shell：右上角 全屏 / 面板开关 / 窗口按钮——同样是全局固定层，面板展开收起时位置不变 */}
        <WindowControls panelAvailable={rightAvailable} panelShown={rightShown} fullscreen={rightFull} onTogglePanel={toggleRightPanelFromTitlebar} />
      </div>
      </TooltipProvider>
    </ErrorBoundary>
  );
}
