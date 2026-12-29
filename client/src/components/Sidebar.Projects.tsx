import { projectActivity } from "../../../frontend/src/core/sessionIndex";
import { IxNewChat, IxSearch, IxAutomation, IxExtensions } from "./iconkit/StackIcons";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectOut, SessionOut } from "../api/client";
import { api } from "../api/client";
import { useChatStore } from "../store/chat";
import { sessionWorkflowRunning, useWorkflowStore } from "../store/workflow";
import { useI18n } from "../store/i18n";
import { parseUtc } from "../utils/time";
import { usePendingInteractions } from "../store/pendingInteractions";
import { SUBS_COLLAPSED_KEY, loadCollapsedProjects, sessionBusy, shortPath, type SidebarProps } from "./Sidebar.shared";

// plan-128-518：折叠状态不再改变侧栏自身渲染——内容始终按展开态挂载，由左面板的宽度收窄 + overflow 裁切呈现，
// 折叠时左侧内容原地不动、只有右边缘（边框）与中间面板向左移；logo/折叠/前进后退已提到全局固定层（WindowNavCluster）。
function useSidebarProjects({ active, onChange, onSessionFocus }: SidebarProps) {
  const { t, language } = useI18n();
  const projects = useChatStore((s) => s.projects);
  const sessions = useChatStore((s) => s.sessions);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const currentProjectId = useChatStore((s) => s.currentProjectId);
  const loadBootstrap = useChatStore((s) => s.loadBootstrap);
  /** plan-156-619 S5：主会话 id → 子会话列表（子会话不进入 list_sessions，必须单独取）。 */
  const subsessionsByParent = useChatStore((s) => s.subsessionsByParent);
  /** plan-522-2209：跨会话待办索引。订阅整个 map 是为了「审批到达 / 结束时侧栏重算等待态」——
   *  hasPending() 读的是 getState()，不订阅就不会触发重渲染，问号会停在旧值上。 */
  const pendingBySession = usePendingInteractions((s) => s.pendingBySession);
  /** 把订阅值折成一个纯判定函数：不读 getState，避免与订阅时序错位。 */
  const hasPendingOf = useMemo(
    () => (id: number) => {
      const bucket = pendingBySession[id];
      return Boolean(bucket && Object.keys(bucket).length > 0);
    },
    [pendingBySession],
  );
  const switchSession = useChatStore((s) => s.switchSession);
  const deleteSession = useChatStore((s) => s.deleteSession);
  const renameSession = useChatStore((s) => s.renameSession);
  const forkSession = useChatStore((s) => s.forkSession);
  const forkingSessions = useChatStore((s) => s.forkingSessions);
  // 本地得知的后台工作流执行中的会话（只在 bySession 变化时重算，避免每次工作流事件都重绘侧栏）；
  // 加上「待唤醒」的会话（工作流结束到主代理被唤醒之间的空档，转圈不断；plan-20261014-actions-wait）
  const wfBySession = useWorkflowStore((s) => s.bySession);
  const wfWakeupPending = useWorkflowStore((s) => s.wakeupPending);
  const wfBusyIds = useMemo(() => {
    const ids = new Set(Object.entries(wfBySession).filter(([, runs]) => sessionWorkflowRunning(runs)).map(([sid]) => Number(sid)));
    for (const sid of Object.keys(wfWakeupPending)) ids.add(Number(sid));
    return ids;
  }, [wfBySession, wfWakeupPending]);
  // 当前会话的执行态以 store 为准（消息流与输入框同源）；列表标记刷新有延迟，故合并判定，两侧才能一致
  const currentRunning = useChatStore((s) => s.isRunning || s.runningTurnId != null);
  const busyIds = useMemo(() => {
    const ids = new Set(wfBusyIds);
    if (currentRunning && currentSessionId != null) ids.add(currentSessionId);
    return ids;
  }, [wfBusyIds, currentRunning, currentSessionId]);
  /** plan-20261213-sidebar-ux：常规侧栏「仅看运行中」的计数口径与行状态一致。 */
  const activity = useMemo(() => projectActivity(
    sessions, row => sessionBusy(row, busyIds), row => parseUtc(row.last_activity_at),
  ), [sessions, busyIds]);
  const runningCount = activity.count;
  // plan-31-151 S3：侧栏头部拖拽/双击改由系统 -webkit-app-region:drag 处理（见 global.css），
  //   自研 useWindowDrag 已随 frame:false 伪最大化架构一并移除。

  const [view, setView] = useState<"group" | "project">(() => {
    return (localStorage.getItem("chatcoder:sidebar-view") as "group" | "project") || "project";
  });
  // plan-20261016-ux（问题 9）：置顶会话单独成区后「按置顶」排序已无意义（旧存储值按「最近」处理）
  const [sort, setSort] = useState<"recent" | "name">(() => {
    return localStorage.getItem("chatcoder:sidebar-sort") === "name" ? "name" : "recent";
  });
  const [collapsedProjects, setCollapsedProjects] = useState<Record<number, boolean>>(loadCollapsedProjects);
  const [projectLimits, setProjectLimits] = useState<Record<number, number>>({});
  /** plan-20261213-sidebar-ux：与协作侧栏对齐的运行中筛选、折叠组与已归档视图状态。 */
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [filteredClosed, setFilteredClosed] = useState<Set<number>>(() => new Set());
  const [archived, setArchived] = useState(false);
  const [archivedSessions, setArchivedSessions] = useState<SessionOut[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<ProjectOut[]>([]);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  /** 分组视图里各时间分组「显示更多」的条数上限（与项目下会话同一分批口径） */
  const [bucketLimits, setBucketLimits] = useState<Record<string, number>>({});
  const [renaming, setRenaming] = useState<{ id: number; value: string } | null>(null);
  /** plan-156-620：折叠了子会话的主会话 id（本地记忆；默认展开） */
  const [collapsedSubs, setCollapsedSubs] = useState<Set<number>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(SUBS_COLLAPSED_KEY) || "[]");
      return new Set(Array.isArray(raw) ? raw.filter((x): x is number => typeof x === "number") : []);
    } catch { return new Set(); }
  });
  const toggleSubs = (parentId: number) => {
    setCollapsedSubs((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId); else next.add(parentId);
      try { localStorage.setItem(SUBS_COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* 存储不可用时只在本次生效 */ }
      return next;
    });
  };
  const [menuFor, setMenuFor] = useState<number | null>(null);
  /** 侧栏计数不需要下载全部活跃会话和归档项目。完整归档恢复设置页仍读全量，
   * 不能用这里的精简结果代替清理前的影响范围检查。 */
  const [archiveRead, setArchiveRead] = useState<"idle"|"loading"|"failed">("idle");
  const [archiveSeq, setArchiveSeq] = useState(0);
  const cold = useChatStore(s => s.loading && s.sessions.length === 0);
  useEffect(() => {
    // 恢复会话会先刷新活动目录、再关闭归档；中间一步不重下所有项目。
    if (restoringId !== null || (cold && !archived)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async () => {
      if (signal.aborted) return;
      try {
        const [ss, ps] = await Promise.all([
          api.listSessions(undefined, true, { archivedOnly:true, signal }),
          archived ? api.listProjects({ include_archived:true }, signal) : undefined,
        ]);
        if (signal.aborted) return;
        setArchivedSessions(ss.filter(s => s.status === "archived"));
        if (ps) setArchivedProjects(ps);
        setArchiveRead("idle");
      } catch {
        if (!signal.aborted) setArchiveRead("failed");
      }
    };
    // 归档页立即响应。背景计数避开冷启动空列表及批量会话变更时的重复加载。
    let timer: number | undefined;
    if (archived) {
      setArchiveRead("loading");
      void refresh();
    } else {
      timer = window.setTimeout(refresh, 240);
    }
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [sessions.length, archived, archiveSeq, cold, restoringId]);
  /** plan-156-622：会话菜单的浮层坐标。
   *  旧实现用行内的 position:absolute 菜单，子会话行会被 .sb-subsessions-inner 的
   *  overflow:hidden 整体裁掉（点击后 DOM 里确实有菜单，但屏幕上看不见），
   *  用户反馈就是「三个点点击无反应」。改为 portal 到 body + fixed 定位，不受任何祖先裁切。 */
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLElement | null>(null);
  const [projectMenuFor, setProjectMenuFor] = useState<number | null>(null);
  /** plan-20261025-popclip：项目菜单与会话菜单同样 portal 到 body——行内 absolute 菜单在列表靠下的项目上
   *  会被侧栏滚动区裁掉（只露出上半截，要滚动才看得到）。 */
  const [projectMenuPos, setProjectMenuPos] = useState<{ left: number; top: number } | null>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  /** 新建工作树弹窗的目标项目（null = 关闭） */
  const [worktreeFor, setWorktreeFor] = useState<ProjectOut | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SessionOut | null>(null);
  // plan-41-233：页面态 = nav 落在「拓展/定时任务/设置」等页面（会话页 chat 不算）。
  // 页面态下抑制会话行的聚焦高亮——避免 nav 项与会话行同时「双聚焦」。
  const pageMode = active != null && active !== "chat";

  /** plan-20261025-sidebar-row：切换条按自身可用宽度收拢。
   *  侧栏拖到最窄（240px，内容宽 220px）时，「分组/项目」分段控件（约 134px）+ 排序按钮（54px）
   *  + 新建项目图标刚好溢出，排序按钮被 flex-wrap 折到第二行、孤零零靠右，看起来像排版错乱。
   *  这里观察切换条的**内容宽度**（不含内边距），窄时在 data-fit 上写 tight，
   *  由 CSS 收起排序按钮的文字只留图标——当前排序方式仍由悬停提示与 aria-label 承接，功能不丢。
   *  为什么不用容器查询：项目内已有结论（见 composer/useToolbarFit.ts），container-type 会让
   *  该元素成为层叠上下文，把内部浮层压到别的层下面；直接观察宽度没有这个副作用。 */
  const viewbarRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = viewbarRef.current;
    if (!el) return;
    const apply = (width: number) => {
      // plan-20261213-sidebar-ux：新增「仅看运行中」「全部收起」按钮后，中等宽度也需要收起分段图标与排序文字，
      // 否则默认 260px 侧栏的视图条会折成两行；阈值按内容宽度（不含左右内边距）计算。
      const next = width < 300 ? "tight" : "";
      if (el.dataset.fit !== next) el.dataset.fit = next;
    };
    const cs = getComputedStyle(el);
    apply(el.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
    const ro = new ResizeObserver((entries) => apply(entries[0].contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── S1（plan-41-197）：重命名稳定性 ────────────────────────────────
  // 用户反馈“会话运行时点重命名会很快失去焦点，导致重命名失败”。三层根因：
  //   ① onBlur 无条件提交退出——运行期列表高频重写，任何一次被动失焦都会终止编辑；
  //   ② Enter 未判中文输入法合成态（选词回车直接结束）；
  //   ③ 无焦点保活。
  // 对策：失焦后 120ms 自检——焦点已离开且用户没有主动点击别处 → 恢复焦点继续编辑；
  //   用户主动点击别处时才提交。输入值走 ref 读取，规避 onBlur 闭包过期。
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameValueRef = useRef<{ id: number; value: string } | null>(null);
  const allowRenameBlurRef = useRef(false);
  useEffect(() => { renameValueRef.current = renaming; }, [renaming]);

  /** S1：提交重命名（读 ref 拿最新值；标题未变化则不请求） */
  const commitRename = (id: number, originalTitle: string) => {
    const cur = renameValueRef.current;
    setRenaming(null);
    renameValueRef.current = null;
    const title = (cur && cur.id === id ? cur.value : "").trim();
    if (title && title !== originalTitle) void renameSession(id, title);
  };

  // ── S1：浮窗外点关闭 + Esc 关闭（会话 / 项目两处菜单共用；排序已改为一键切换，不再有菜单） ──
  // 此前菜单只能再次点击触发按钮关闭，点击空白处无反应
  // （用户要求“所有浮窗，点击空白处应该自动关闭”）。触发按钮自身除外，避免“先关后开”抖动。
  const anyMenuOpen = menuFor !== null || projectMenuFor !== null;
  useEffect(() => {
    if (!anyMenuOpen) return;
    const closeAll = () => { setMenuFor(null); setMenuPos(null); setProjectMenuFor(null); setProjectMenuPos(null); };
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest(".sb-context-menu, .sb-session-actions, .sb-project-actions, .sb-icon-btn")) return;
      closeAll();
    };
    // plan-20261213-pages：两个已有 portal 共享菜单键盘行为，跳过运行中不可用的操作。
    const menu = projectMenuRef.current ?? sessionMenuRef.current;
    const options = () => Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(.disabled)') ?? []);
    options()[0]?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === "Escape" || e.key === "Tab") {
        if (e.key === "Escape") e.preventDefault();
        closeAll();
        menuButton.current?.focus({ preventScroll: true });
        return;
      }
      if (!menu?.contains(e.target as Node)) return;
      const items = options();
      const index = items.indexOf(e.target as HTMLElement);
      if (index < 0) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!e.repeat) items[index].click();
        return;
      }
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
        : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [anyMenuOpen, menuFor, projectMenuFor]);

  // ── S1：重命名编辑期间，仅“用户主动点击别处”才允许 blur 提交 ──
  useEffect(() => {
    if (!renaming) { allowRenameBlurRef.current = false; return; }
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest(".sb-rename-input")) return;
      allowRenameBlurRef.current = true;
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [renaming]);

  /* plan-156-622：菜单挂到 body 后量一次实际尺寸，越出视口就夹回来——
     行可能贴着窗口底部，按行底边展开会把菜单推到屏幕外。会话菜单与项目菜单共用。 */
  const clampMenu = (
    el: HTMLDivElement | null,
    pos: { left: number; top: number } | null,
    setPos: (p: { left: number; top: number }) => void,
  ) => {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 8;
    let { left, top } = pos ?? { left: r.left, top: r.top };
    if (r.right > window.innerWidth - pad) left -= r.right - (window.innerWidth - pad);
    if (r.bottom > window.innerHeight - pad) top -= r.bottom - (window.innerHeight - pad);
    if (left < pad) left = pad;
    if (top < pad) top = pad;
    if (Math.abs(left - r.left) > 0.5 || Math.abs(top - r.top) > 0.5) setPos({ left, top });
  };
  // 只在打开时校正；夹取后再渲染不会形成回路（位置已收敛）
  useLayoutEffect(() => {
    if (menuFor !== null) clampMenu(sessionMenuRef.current, menuPos, setMenuPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuFor]);
  useLayoutEffect(() => {
    if (projectMenuFor !== null) clampMenu(projectMenuRef.current, projectMenuPos, setProjectMenuPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectMenuFor]);

  const navItems = useMemo(() => [
    { key: "chat", label: t("sidebar.new_task"), icon: <IxNewChat size={16} />, shortcut: "Ctrl+N" },
    { key: "search", label: t("sidebar.search"), icon: <IxSearch size={16} />, shortcut: "Ctrl+K" },
    { key: "scheduled", label: t("sidebar.automation"), icon: <IxAutomation size={16} /> },
    // plan-282-1441（#6）：原「技能」入口改为「拓展」（插件/技能/连接器三合一）
    { key: "skills", label: t("sidebar.extensions"), icon: <IxExtensions size={16} /> },
  ] as const, [t]);

  // Ctrl+N 新建任务由 App 统一处理（chatcoder:new-task），侧栏不再自行监听，避免设置页等场景下失效或重复触发
  const openCommandCenter = () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  };

  useEffect(() => {
    try { localStorage.setItem("chatcoder:sidebar-view", view); } catch { /* ignore */ }
  }, [view]);

  useEffect(() => {
    try { localStorage.setItem("chatcoder:sidebar-sort", sort); } catch { /* ignore */ }
  }, [sort]);

  /* plan-156-620：子会话桶由 store.loadSubsessionIndex 一次性重建（启动 / 重连），
     不再按会话逐个请求——旧做法每次进侧栏发上百个 /subsessions，拖慢全部接口。
     plan-549-2281：子会话创建已下线，桶里只有历史存量。 */

  /** 主项目（排除工作树——工作树作为其父项目下的独立工作区单独渲染）。
   *  plan-20261025-shell（需求 2）：排序同样作用于项目本身——此前只排项目内的会话，项目始终按创建顺序，
   *  选「按最近」时最近在忙的项目仍可能沉在底部。最近 = 项目内会话的最近活动时间；名称 = 按显示名的拼音序。
   *
   *  plan-20261025-projectsort：项目排序的时间基准必须**稳定**。
   *  `last_activity_at` 随每条流式消息推进——两个项目各有一个会话同时在跑时，两边的值交替变大，
   *  项目顺序就会来回超车（用户反馈「顺序频繁变化」）。运行项目仅按原顺序置顶；
   *  只有不在运行的会话才用最近活动时间，它此时已不再推进，同样不会抖动。 */
  const visibleProjects = useMemo(() => {
    const list = projects.filter((p) => !p.archived && !p.is_worktree);
    const nameOf = (p: ProjectOut) => p.name || shortPath(p.path);
    if (sort === "name") return [...list].sort((a, b) => nameOf(a).localeCompare(nameOf(b), "zh-Hans-CN"));
    // 运行中的项目和无会话项目保持各自原始顺序；只有已结束的会话参与时间排序。
    return list.sort(activity.compare);
  }, [projects, sort, activity]);

  /** plan-282-1441（#5）：工作树按父项目分组（parent_project_id → 工作树列表） */
  const worktreesByParent = useMemo(() => {
    const m = new Map<number, ProjectOut[]>();
    for (const p of projects) {
      if (p.archived || !p.is_worktree) continue;
      const key = p.parent_project_id ?? 0;
      const arr = m.get(key) ?? [];
      arr.push(p);
      m.set(key, arr);
    }
    return m;
  }, [projects]);

  /** 侧栏「合并到主工作区」目标（弹窗状态） */
  const [mergeWorktree, setMergeWorktree] = useState<ProjectOut | null>(null);
  /** 合并方向：to_main=工作树→主工作区；from_main=主工作区→工作树 */
  const [mergeDirection, setMergeDirection] = useState<"to_main" | "from_main">("to_main");
  const [dropWorktree, setDropWorktree] = useState<ProjectOut | null>(null);
  return {
    active, onChange, onSessionFocus, t, language, projects, sessions, currentSessionId, currentProjectId,
    loadBootstrap, subsessionsByParent, hasPendingOf, switchSession, deleteSession, forkSession, forkingSessions,
    busyIds, runningCount, view, setView, sort, setSort, collapsedProjects, setCollapsedProjects, projectLimits,
    setProjectLimits, onlyRunning, setOnlyRunning, filteredClosed, setFilteredClosed, archived, setArchived,
    archiveRead, setArchiveSeq, archivedSessions, archivedProjects, restoringId, setRestoringId, bucketLimits, setBucketLimits, renaming,
    setRenaming, collapsedSubs, toggleSubs, menuFor, setMenuFor, menuPos, setMenuPos, sessionMenuRef, menuButton,
    projectMenuFor, setProjectMenuFor, projectMenuPos, setProjectMenuPos,
    projectMenuRef, worktreeFor, setWorktreeFor, confirmDelete, setConfirmDelete, pageMode, viewbarRef,
    renameInputRef, allowRenameBlurRef, commitRename, navItems, openCommandCenter, visibleProjects,
    worktreesByParent, mergeWorktree, setMergeWorktree, mergeDirection, setMergeDirection, dropWorktree,
    setDropWorktree,
  } as const;
}

export { useSidebarProjects };
