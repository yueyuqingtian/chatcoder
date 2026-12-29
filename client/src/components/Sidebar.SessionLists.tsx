import { notify } from "../store/toast";
import { useMemo, useRef, useState } from "react";
import { removalIssue, removalNotice } from "../../../frontend/src/core/worktreeReceipt";
import type { ProjectOut, SessionOut } from "../api/client";
import { api } from "../api/client";
import { patchSession, useChatStore } from "../store/chat";
import { useDraftsStore } from "../store/drafts";
import { TIME_BUCKETS, type TimeBucket, timeBucketOf } from "../utils/workspaceNavigation";
import { parseUtc } from "../utils/time";
import { openProjectDialog } from "../store/projectDialog";
import { saveCollapsedProjects, sessionBusy, shortPath, type SidebarProps } from "./Sidebar.shared";
import { useSidebarProjects } from "./Sidebar.Projects";

function useSidebarSessionLists(viewProps: SidebarProps) {
  const fromProjects = useSidebarProjects(viewProps);
  const {
    onChange, projects, sessions, currentProjectId, loadBootstrap, subsessionsByParent, busyIds, sort,
    collapsedProjects, setCollapsedProjects, setProjectLimits, onlyRunning, filteredClosed, setFilteredClosed,
    archived, setArchived, archivedSessions, archivedProjects, restoringId, setRestoringId, menuFor, setMenuFor,
    setMenuPos, menuButton, setProjectMenuFor, setWorktreeFor, setDropWorktree,
  } = fromProjects;

  /** plan-20261016-ux（问题 9）：置顶会话脱离项目，单独放在「置顶」分区（分组/项目切换条之下、项目标题之上）。
   *
   *  两个分区的排序规则一致地以「运行中优先」开头：
   *  - 运行中的会话排在前面，组内按「开始执行时间」倒序（后运行的在上）。不用 last_activity_at——
   *    它随每条流式消息刷新，多个并发任务会互相超车、上下跳动；running_started_at 运行期间恒定，顺序不跳变；
   *  - 置顶分区其余会话按置顶时间倒序（后置顶的在上）；项目 / 任务列表按所选排序（最近 / 名称）。
   *  id 兜底保证任何情况下顺序确定。 */
  const { pinnedSessions, filteredSessions } = useMemo(() => {
    const runKey = (s: SessionOut) => parseUtc(s.running_started_at);
    const byRunning = (a: SessionOut, b: SessionOut): number | null => {
      const busyA = sessionBusy(a, busyIds);
      const busyB = sessionBusy(b, busyIds);
      if (busyA !== busyB) return busyA ? -1 : 1;
      if (busyA && busyB) {
        const ra = runKey(a);
        const rb = runKey(b);
        return rb !== ra ? rb - ra : b.id - a.id;
      }
      return null;
    };
    const live = sessions.filter((s) => s.status !== "archived" && (!onlyRunning || sessionBusy(s, busyIds)));
    /* plan-156-623：子会话与主会话同一套置顶语义——置顶后同样移到「置顶」分区。
       此前只把 sessions 里的主会话放进分区，子会话置顶后原地不动，
       用户点了置顶除了图钉变个色看不到别的变化，自然判定为「没反应」。 */
    const liveChildren = Object.values(subsessionsByParent)
      .flat()
      .filter((c) => c.status !== "archived" && (!onlyRunning || sessionBusy(c, busyIds)));
    const pinned = [...live, ...liveChildren].filter((s) => s.pinned).sort((a, b) => {
      const r = byRunning(a, b);
      if (r !== null) return r;
      // pinned_at 缺失（极老数据）时回退最近活动时间
      const pa = parseUtc(a.pinned_at) || parseUtc(a.last_activity_at);
      const pb = parseUtc(b.pinned_at) || parseUtc(b.last_activity_at);
      return pb !== pa ? pb - pa : b.id - a.id;
    });
    const rest = live.filter((s) => !s.pinned).sort((a, b) => {
      const r = byRunning(a, b);
      if (r !== null) return r;
      if (sort === "name") return (a.title || "").localeCompare(b.title || "");
      const ta = parseUtc(a.last_activity_at);
      const tb = parseUtc(b.last_activity_at);
      return tb !== ta ? tb - ta : b.id - a.id;
    });
    return { pinnedSessions: pinned, filteredSessions: rest };
    // 依赖用 busyIds（含当前会话的运行态）——此前写成 wfBusyIds，当前会话开始运行时列表不会重排
  }, [sessions, subsessionsByParent, sort, busyIds, onlyRunning]);

  /** plan-20261025-shell（需求 2）：分组视图的时间分组（沿用上面的排序：组内运行中在前、其余按最近活动）。
   *  运行中的会话一律归入「今天」——它此刻就在动，不该因为上次落库较早被分到更早的组里。 */
  const timeGroups = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    const todayStart = d.getTime();
    const map = new Map<TimeBucket, SessionOut[]>();
    for (const s of filteredSessions) {
      const bucket: TimeBucket = sessionBusy(s, busyIds) ? "today" : timeBucketOf(parseUtc(s.last_activity_at), todayStart);
      const arr = map.get(bucket);
      if (arr) arr.push(s); else map.set(bucket, [s]);
    }
    return TIME_BUCKETS.filter((b) => map.has(b)).map((b) => [b, map.get(b)!] as const);
  }, [filteredSessions, busyIds]);

  /** 置顶 / 取消置顶：先本地更新（会话立刻移入 / 移出置顶分区），再落库；失败时以服务端为准重新拉取 */
  const togglePin = (s: SessionOut) => {
    const pinned = !s.pinned;
    const name = (s.title || `会话 ${s.id}`).slice(0, 20);
    // plan-156-623：主会话与子会话同一套语义——置顶后都会移到「置顶」分区。
    // 同时给一条 toast：点击后即使列表滚动位置没变（会话本来就在首屏），也有明确反馈。
    notify.success(pinned ? `已置顶「${name}」` : `已取消置顶「${name}」`);
    // plan-156-620：子会话不在 sessions 里，统一走 patchSession（主会话列表或子会话桶）
    useChatStore.setState((st) => patchSession(st, s.id, (x) => ({
      ...x, pinned, pinned_at: pinned ? new Date().toISOString() : null,
    })));
    api.updateSession(s.id, { pinned })
      .then(() => loadBootstrap())
      .catch(() => {
        notify.warning("置顶状态保存失败，已按服务端数据刷新");
        loadBootstrap();
      });
  };

  /** plan-156-622：关闭会话菜单（同时清掉浮层坐标，下次打开按新行位置重算）。 */
  const closeSessionMenu = () => { setMenuFor(null); setMenuPos(null); };

  /** plan-156-622：打开会话菜单。
   *  坐标按触发按钮所在行的右缘对齐、行下方展开；此时先给一个估算值，
   *  菜单挂载后由 useLayoutEffect 量实际尺寸并夹回视口内。 */
  const openSessionMenu = (button: HTMLElement, id: number) => {
    if (menuFor === id) { closeSessionMenu(); return; }
    menuButton.current = button;
    setProjectMenuFor(null);
    const row = button.closest(".sb-session") as HTMLElement | null;
    if (!row) return;
    const r = row.getBoundingClientRect();
    setMenuPos({ left: Math.max(8, r.right - 180), top: r.bottom + 2 });
    setMenuFor(id);
  };

  const isProjectOpen = (id: number) => {
    // plan-20261213-sidebar-ux：仅看运行中时沿用协作侧栏的独立折叠集合，项目默认展开。
    if (onlyRunning) return !filteredClosed.has(id);
    if (collapsedProjects[id] === true) return false;
    if (collapsedProjects[id] === false) return true;
    return id === currentProjectId;
  };

  const toggleProject = (id: number) => {
    if (onlyRunning) {
      setFilteredClosed((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      return;
    }
    setCollapsedProjects((prev) => {
      const next = { ...prev };
      const currentlyOpen = prev[id] === false || (prev[id] === undefined && id === currentProjectId);
      if (currentlyOpen) {
        next[id] = true;
      } else {
        next[id] = false;
      }
      saveCollapsedProjects(next);
      return next;
    });
    // plan-234-1171 R5: 折叠时清掉「显示更多」的条数上限——
    // 否则重新展开后仍按之前放大的 limit 渲染，上次展开的内容原样留着，
    // 与「重新展开应回到默认 5 条」的预期不符。
    setProjectLimits((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  /** plan-20261213-sidebar-ux：与协作侧栏一致的一键展开 / 收起全部项目。 */
  const allClosed = !projects.some((p) => !p.archived && isProjectOpen(p.id));
  const toggleAllFold = () => {
    if (onlyRunning) return;
    const allIds = projects.filter((p) => !p.archived).map((p) => p.id);
    const collapseAll = !allClosed;
    setCollapsedProjects((prev) => {
      const next = { ...prev };
      for (const id of allIds) next[id] = collapseAll;
      saveCollapsedProjects(next);
      return next;
    });
    setProjectLimits({});
  };

  /** plan-20261213-sidebar-ux：恢复已归档会话并返回列表（与协作侧栏的恢复行为一致）。 */
  const restoreArchivedSession = async (s: SessionOut) => {
    if (restoringId != null) return;
    setRestoringId(s.id);
    try {
      await api.updateSession(s.id, { status: "active" });
      await loadBootstrap();
      setArchived(false);
    } catch (e) {
      useChatStore.setState({ error: "恢复失败：" + String(e) });
    } finally {
      setRestoringId(null);
    }
  };

  /** 已归档视图按项目分组（含已归档项目，便于解析名称与图标），组内按最近活动倒序。 */
  const archivedGroups = useMemo(() => {
    if (!archived) return [];
    const lookup = new Map<number, ProjectOut>();
    for (const p of projects) lookup.set(p.id, p);
    for (const p of archivedProjects) lookup.set(p.id, p);
    const sorted = archivedSessions.slice().sort((a, b) =>
      (parseUtc(b.last_activity_at) - parseUtc(a.last_activity_at)) || (b.id - a.id));
    const map = new Map<string, {
      key: string; name: string; icon: ProjectOut["icon"]; color: ProjectOut["color"]; items: SessionOut[];
    }>();
    for (const s of sorted) {
      const p = s.project_id != null ? lookup.get(s.project_id) : undefined;
      const key = p ? String(p.id) : "none";
      const group = map.get(key) ?? {
        key, name: p ? (p.name || shortPath(p.path)) : "未归属项目",
        icon: p?.icon ?? null, color: p?.color ?? null, items: [],
      };
      group.items.push(s);
      map.set(key, group);
    }
    return [...map.values()];
  }, [archived, archivedSessions, archivedProjects, projects]);

  /** plan-20261009-ui U1：不再直接弹系统选目录——先打开项目弹窗（名称 / 文件夹 / 图标 / 颜色 / 索引） */
  const handleNewProject = () => openProjectDialog({ mode: "create" });

  const handleNewTaskAt = (projectId: number) => {
    useDraftsStore.getState().patchDraft("home", { projectId });
    useChatStore.setState({ currentProjectId: projectId });
    onChange("chat");
  };

  /** 新建工作树：打开命名弹窗（侧栏悬停入口与右键菜单共用）；创建成功后展开父项目，让新工作树立即可见 */
  const handleCreateWorktree = (p: ProjectOut) => setWorktreeFor(p);
  const onWorktreeCreated = (parent: ProjectOut, name: string, branch: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [parent.id]: false }));
    notify.success(`已创建工作树「${name}」（分支 ${branch}）`);
  };

  /** 删除工作树（未提交变更时后端会拒绝）。
   *  plan-308-1542 需求3-C：后端会级联删除该工作树下所有会话；若被删的正是当前选中
   *  项目/会话，需要清理选中态，否则界面会指向已不存在的项目。 */
  const removalPending = useRef(false);
  const [removingTree, setRemovingTree] = useState(false);
  const handleDeleteWorktree = async (wt: ProjectOut, force: boolean) => {
    if (removalPending.current) return;
    removalPending.current = true;
    setRemovingTree(true);
    try {
      const res = await api.deleteWorktreeProject(wt.id, force);
      const receipt = removalNotice(res, wt.name);
      setDropWorktree(null);
      const store = useChatStore.getState();
      if (res?.detached && store.currentProjectId === wt.id) {
        useChatStore.setState({ currentProjectId: null, currentSessionId: null });
      }
      notify.success(receipt);
      await loadBootstrap();
    } catch (e) {
      setDropWorktree(null);
      useChatStore.setState({ error: removalIssue(e) || String(e) });
    } finally {
      removalPending.current = false;
      setRemovingTree(false);
    }
  };
  return {
    fromProjects, pinnedSessions, filteredSessions, timeGroups, togglePin, closeSessionMenu, openSessionMenu,
    isProjectOpen, toggleProject, allClosed, toggleAllFold, restoreArchivedSession, archivedGroups,
    handleNewProject, handleNewTaskAt, handleCreateWorktree, onWorktreeCreated, handleDeleteWorktree, removingTree,
  } as const;
}

export { useSidebarSessionLists };
