import {historyPort} from "../features/sidebar/legacyHistory";
import {useSidebarHistory} from "./sidebarHistory";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { api, type ProjectOut, type SessionOut } from "../../../client/src/api/client";
import { TIME_BUCKETS, timeBucketOf } from "../../../client/src/utils/workspaceNavigation";
import { parseUtc } from "../../../client/src/utils/time";
import { stored, persist } from "../native/host";
import type { NativeScope } from "../native/scope";
import { groupSessions, projectActivity } from "../core/sessionIndex";
import { sideFocus } from "./sideFocus";
import type { MainAction } from "../plugins/mainNavigation";
import { confirmDialog } from "../design/confirmStore";
import { openEditProject } from "../features/project/projectDialogStore";
import { getShellPort } from "../ports/hostPort";
import "./desk.css";

const SESSION_PAGE_STEP = 5;
const SESSION_EXPAND_ALL_THRESHOLD = 10;
const COLLAPSED_STORAGE_KEY = "chatcoder:collapsed-projects";

export type EntryKind =
  | "section"
  | "bucket"
  | "project"
  | "session"
  | "empty"
  | "more"
  | "archived-group";

export type Entry = {
  id: string;
  kind?: EntryKind;
  project: ProjectOut;
  session?: SessionOut;
  count: number;
  bucket?: string;
  more?: string;
  label?: string;
  isWorktree?: boolean;
  branchTag?: string | null;
  isPinnedSection?: boolean;
  showProject?: boolean;
  archived?: boolean;
  archivedGroup?: { key: string; name: string; icon: string | null; color: string | null };
  waiting?: boolean;
  waitTip?: string;
  workflowState?: string | null;
  workflowLabel?: string | null;
  subsessionCount?: number;
  childrenOpen?: boolean;
  childRunning?: boolean;
  child?: boolean;
  emptyHint?: boolean;
  expandAll?: boolean;
};

export type ProjectGroupNode = {
  project: ProjectOut;
  entry: Entry;
  children: Entry[];
  worktrees: ProjectGroupNode[];
};

const WORKFLOW_STATE_LABEL: Record<string, string> = {
  attention: "工作流等待你的决定",
  paused: "工作流已暂停",
  running: "工作流进行中",
  draft: "工作流待确认",
};

export function activeTasks(rows: SessionOut[]) {
  const pinned: SessionOut[] = [], regular: SessionOut[] = [];
  for (const row of rows) if (row.status !== "archived" && !row.side_kind) (row.pinned ? pinned : regular).push(row);
  return pinned.length ? pinned.concat(regular) : regular;
}

function loadCollapsedSet(): Set<number> {
  try {
    const raw = JSON.parse(stored(COLLAPSED_STORAGE_KEY, "{}"));
    if (!raw || typeof raw !== "object") return new Set();
    const out = new Set<number>();
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      const id = Number(key);
      if (Number.isSafeInteger(id) && id > 0 && val === true) out.add(id);
    }
    return out;
  } catch {
    return new Set();
  }
}

function saveCollapsedSet(folded: ReadonlySet<number>, allIds: readonly number[]) {
  const map: Record<string, boolean> = {};
  for (const id of allIds) map[String(id)] = folded.has(id);
  for (const id of folded) map[String(id)] = true;
  persist(COLLAPSED_STORAGE_KEY, JSON.stringify(map));
}

function isBusy(row: SessionOut): boolean {
  return !!row.has_running || !!row.workflow_running;
}

function shortPath(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/$/, "");
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

function displayNameOf(p: ProjectOut): string {
  return p.name?.trim() || shortPath(p.path);
}

export function useSidebar(s: NativeScope) {
  const collapsed = ref<Set<number>>(loadCollapsedSet());
  const filteredClosed = ref<Set<number>>(new Set());
  const draft = ref("");
  const target = ref<Entry>();
  const deleteTarget = ref<SessionOut>();
  const worktreeTarget = ref<ProjectOut>();
  const worktreeName = ref("");
  const worktreeBranch = ref("");
  const worktreeError = ref("");
  const saving = ref(false);
  const forkingId = ref<number | null>(null);
  const restoringId = ref<number | null>(null);

  const en = computed(() => s.language === "en");
  const text = (zh: string, english: string) => (en.value ? english : zh);
  const grouped = ref(stored("chatcoder:sidebar-view") === "group");
  const byName = ref(stored("chatcoder:sidebar-sort") === "name");
  const onlyRunning = ref(false);
  const archived = ref(false);
  const archiveRead = ref<"idle" | "loading" | "failed">("idle");
  const archiveSeq = ref(0);
  const archivedSessions = ref<SessionOut[]>([]);
  const archivedProjects = ref<ProjectOut[]>([]);
  const limits = ref(new Map<string, number>());
  const history=useSidebarHistory(s);

  watch(grouped, v => persist("chatcoder:sidebar-view", v ? "group" : "project"));
  watch(byName, v => persist("chatcoder:sidebar-sort", v ? "name" : "recent"));

  const stamp = (v: SessionOut) => parseUtc(v.last_activity_at || v.created_at || "") || 0;
  const runStamp = (v: SessionOut) => parseUtc(v.running_started_at || "");

  // plan-20261219-sidebar：对齐旧版排序口径——运行中优先且按 running_started_at 稳定排序，避免流式期间来回跳序。
  const byRunning = (a: SessionOut, b: SessionOut): number | null => {
    const ba = isBusy(a), bb = isBusy(b);
    if (ba !== bb) return ba ? -1 : 1;
    if (ba && bb) {
      const ra = runStamp(a), rb = runStamp(b);
      return rb !== ra ? rb - ra : b.id - a.id;
    }
    return null;
  };

  const liveSessions = computed(() =>
    s.sessions.filter(r => r.status !== "archived" && !r.side_kind && (!onlyRunning.value || isBusy(r))),
  );

  // 独立置顶分区并严格从项目/分组列表去重，避免同一会话出现两次。
  const pinnedSessions = computed(() =>
    [...liveSessions.value.filter(r=>!!r.pinned),...history.approved.value.filter(r=>r.pinned&&(!onlyRunning.value||isBusy(r)))].sort((a, b) => {
      const r = byRunning(a, b);
      if (r !== null) return r;
      const pa = parseUtc(a.pinned_at) || stamp(a);
      const pb = parseUtc(b.pinned_at) || stamp(b);
      return pb !== pa ? pb - pa : b.id - a.id;
    }),
  );

  const regularSessions = computed(() =>
    liveSessions.value.filter(r => !r.pinned).sort((a, b) => {
      const r = byRunning(a, b);
      if (r !== null) return r;
      if (byName.value) return (a.title || "").localeCompare(b.title || "");
      const ta = stamp(a), tb = stamp(b);
      return tb !== ta ? tb - ta : b.id - a.id;
    }),
  );

  const activity = computed(() => projectActivity(s.sessions, isBusy, stamp));
  const runningCount = computed(() => activity.value.count);

  const allActiveProjects = computed(() => s.projects.filter(p => !p.archived));
  const projectById = computed(() => new Map(allActiveProjects.value.map(p => [p.id, p])));

  const worktreesByParent = computed(() => {
    const m = new Map<number, ProjectOut[]>();
    for (const p of allActiveProjects.value) {
      if (!p.is_worktree) continue;
      const key = p.parent_project_id ?? 0;
      const list = m.get(key);
      if (list) list.push(p);
      else m.set(key, [p]);
    }
    return m;
  });

  const rootProjects = computed(() => {
    const list = allActiveProjects.value.filter(p => !p.is_worktree);
    return [...list].sort((a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (byName.value ? displayNameOf(a).localeCompare(displayNameOf(b), "zh-Hans-CN") : activity.value.compare(a, b)),
    );
  });

  // 父项目缺失或已归档的孤立工作树仍保留在末尾，避免数据静默消失。
  const orphanWorktrees = computed(() => {
    const rootIds = new Set(rootProjects.value.map(p => p.id));
    return allActiveProjects.value.filter(p => p.is_worktree && (p.parent_project_id == null || !rootIds.has(p.parent_project_id)));
  });

  const projects = computed(() => [...rootProjects.value, ...allActiveProjects.value.filter(p => p.is_worktree)]);
  const catalog = computed(() => groupSessions(regularSessions.value));

  const runningProjectIds = computed(() => (onlyRunning.value ? catalog.value : null));

  const displayProjects = computed(() => {
    const map = runningProjectIds.value;
    if (!map) return rootProjects.value;
    return rootProjects.value.filter(p =>
      map.has(p.id) || (worktreesByParent.value.get(p.id) ?? []).some(wt => map.has(wt.id)),
    );
  });

  const displayOrphans = computed(() => {
    const map = runningProjectIds.value;
    if (!map) return orphanWorktrees.value;
    return orphanWorktrees.value.filter(wt => map.has(wt.id));
  });

  const isProjectOpen = (id: number) =>
    onlyRunning.value ? !filteredClosed.value.has(id) : !collapsed.value.has(id);

  const visibleFoldIds = computed(() => {
    const ids: number[] = [];
    for (const p of displayProjects.value) {
      ids.push(p.id);
      for (const wt of worktreesByParent.value.get(p.id) ?? []) ids.push(wt.id);
    }
    for (const wt of displayOrphans.value) ids.push(wt.id);
    return ids;
  });

  const allFolded = computed(() => {
    const ids = visibleFoldIds.value;
    return ids.length > 0 && ids.every(id => !isProjectOpen(id));
  });

  function fold(id: number) {
    if (onlyRunning.value) {
      const next = new Set(filteredClosed.value);
      if (!next.delete(id)) next.add(id);
      filteredClosed.value = next;
      return;
    }
    const next = new Set(collapsed.value);
    const wasOpen = !next.has(id);
    if (wasOpen) next.add(id);
    else next.delete(id);
    collapsed.value = next;
    saveCollapsedSet(next, projects.value.map(p => p.id));
    if (wasOpen) {
      const key = String(id);
      if (limits.value.has(key)) {
        const nextLimits = new Map(limits.value);
        nextLimits.delete(key);
        limits.value = nextLimits;
      }
    }
  }

  function toggleAllFold() {
    if (onlyRunning.value) return;
    const allIds = projects.value.map(p => p.id);
    const next = allFolded.value ? new Set<number>() : new Set<number>(allIds);
    collapsed.value = next;
    saveCollapsedSet(next, allIds);
    limits.value = new Map();
  }

  function sessionEntry(session: SessionOut, owner: ProjectOut, opts: { pinnedSection?: boolean; showProject?: boolean; archived?: boolean; group?: Entry["archivedGroup"] } = {}): Entry {
    const children=opts.archived?[]:(history.byParent.value.get(session.id)??[]).filter(r=>!onlyRunning.value||isBusy(r));
    const workflowPending = session.workflow_state==="draft" || session.workflow_state==="attention";
    const waiting = !opts.archived && (session.plan_awaiting || workflowPending || history.waits(session) ||
      children.some(x=>x.workflow_state==="draft" || x.workflow_state==="attention" || x.plan_awaiting || history.waits(x)));
    return {
      id: (opts.archived ? "arch-" : opts.pinnedSection ? "pin-" : "session-") + session.id,
      kind: "session",
      project: owner,
      session,
      count: 0,
      isPinnedSection: opts.pinnedSection,
      showProject: opts.showProject,
      archived: opts.archived,
      archivedGroup: opts.group,
      waiting,
      waitTip: waiting ? (workflowPending ? text("工作流待确认","Workflow awaiting confirmation") : session.plan_awaiting ? text("计划待确认，等你看过再决定是否执行","Plan awaiting confirmation") : text("有待处理的任务","Action required")) : undefined,
      workflowState: workflowPending || session.plan_awaiting ? null : session.workflow_state ?? null,
      workflowLabel: session.workflow_state ? WORKFLOW_STATE_LABEL[session.workflow_state] ?? session.workflow_state : null,
      subsessionCount: children.length,
      childrenOpen: !history.folded.value.has(session.id)||children.some(c=>c.id===s.sessionId),
      childRunning: children.some(isBusy), child: session.side_kind==="sub",
    };
  }

  // 普通和虚拟列表共用同一扁平顺序；子项置顶后从父组移除。
  function addFamily(out:Entry[],session:SessionOut,owner:ProjectOut,opts:{pinnedSection?:boolean;showProject?:boolean}){
    const row=sessionEntry(session,owner,opts);out.push(row);
    if(row.subsessionCount&&row.childrenOpen)for(const child of history.byParent.value.get(session.id)??[]){
      if(!onlyRunning.value||isBusy(child))out.push(sessionEntry(child,owner,{}));
    }
  }
  function projectEntryOf(project: ProjectOut): Entry {
    const isWt = !!project.is_worktree;
    const name = displayNameOf(project);
    const branchTag = isWt && project.worktree_branch && project.worktree_branch !== name ? project.worktree_branch : null;
    const count = catalog.value.get(project.id)?.length ?? 0;
    return {
      id: "project-" + project.id,
      kind: "project",
      project,
      count,
      isWorktree: isWt,
      branchTag,
    };
  }

  function buildBatch(key: string, project: ProjectOut, rows: SessionOut[], initial: number, opts: { showProject?: boolean; emptyHint?: boolean; isWorktree?: boolean } = {}): Entry[] {
    const out: Entry[] = [];
    const limit = limits.value.get(key) ?? initial;
    // plan-20261217-kernel：经搜索或历史切回未展示的会话时，保留键盘定位目标。
    const count = Math.max(limit, rows.findIndex(v => v.id===s.sessionId||(history.byParent.value.get(v.id)??[]).some(c=>c.id===s.sessionId)) + 1);
    for (const row of rows.slice(0, count)) {
      const owner = projectById.value.get(row.project_id ?? -1) ?? project;
      addFamily(out,row,owner,{showProject:opts.showProject});
    }
    if (!rows.length && opts.emptyHint) {
      out.push({ id: "empty-" + key, kind: "empty", project, count: 0, isWorktree: opts.isWorktree, emptyHint: true });
    }
    if (count < rows.length) {
      const expandAll = limit >= SESSION_EXPAND_ALL_THRESHOLD;
      out.push({ id: "more-" + key, kind: "more", project, count: rows.length - count, more: key, expandAll });
    }
    return out;
  }

  // 独立置顶条目：与项目/时间分组列表完全去重。
  const pinnedEntries = computed<Entry[]>(() => {
    if (archived.value || !pinnedSessions.value.length) return [];
    const out: Entry[] = [];
    for (const row of pinnedSessions.value) {
      const owner = projectById.value.get(row.project_id ?? -1);
      if(owner)addFamily(out,row,owner,{pinnedSection:true,showProject:true});
    }
    return out;
  });

  // 供非虚拟化模式做平滑 grid 折叠的层级结构；工作树与父项目同级并保持独立折叠。
  const projectGroups = computed<ProjectGroupNode[]>(() => {
    const map = runningProjectIds.value;
    const makeNode = (p: ProjectOut, isWt: boolean): ProjectGroupNode => ({
      project: p,
      entry: projectEntryOf(p),
      children: buildBatch(String(p.id), p, catalog.value.get(p.id) ?? [], SESSION_PAGE_STEP, { emptyHint: true, isWorktree: isWt }),
      worktrees: [],
    });
    const nodes: ProjectGroupNode[] = [];
    for (const p of displayProjects.value) {
      const node = makeNode(p, false);
      const showSelf = !map || map.has(p.id);
      if (!showSelf) node.children = [];
      const wts = (worktreesByParent.value.get(p.id) ?? []).filter(wt => !map || map.has(wt.id));
      node.worktrees = wts.map(wt => makeNode(wt, true));
      nodes.push(node);
    }
    for (const wt of displayOrphans.value) nodes.push(makeNode(wt, true));
    return nodes;
  });

  const regularEntries = computed<Entry[]>(() => {
    const out: Entry[] = [];
    if (grouped.value) {
      const byId = projectById.value;
      if (byName.value) {
        const list = regularSessions.value.filter(r => byId.has(r.project_id ?? -1));
        if (list.length) {
          out.push({
            id: "section-tasks",
            kind: "section",
            project: byId.get(list[0].project_id!)!,
            count: list.length,
            label: onlyRunning.value ? s.t("sidebar.section_running") : s.t("sidebar.section_tasks"),
          });
          for(const row of list)addFamily(out,row,byId.get(row.project_id!)!,{showProject:true});
        }
        return out;
      }
      const today = new Date().setHours(0, 0, 0, 0);
      for (const key of TIME_BUCKETS) {
        const rows = regularSessions.value.filter(v => byId.has(v.project_id ?? -1) && (isBusy(v) ? "today" : timeBucketOf(stamp(v), today)) === key);
        if (!rows.length) continue;
        const owner = byId.get(rows[0].project_id!)!;
        out.push({ id: "bucket-" + key, kind: "bucket", project: owner, count: rows.length, bucket: s.t("sidebar.bucket_" + key) });
        out.push(...buildBatch("bucket:" + key, owner, rows, SESSION_PAGE_STEP * 2, { showProject: true }));
      }
      return out;
    }
    for (const node of projectGroups.value) {
      out.push(node.entry);
      if (isProjectOpen(node.project.id)) out.push(...node.children);
      for (const wt of node.worktrees) {
        out.push(wt.entry);
        if (isProjectOpen(wt.project.id)) out.push(...wt.children);
      }
    }
    return out;
  });

  // 归档视图：后台 240ms 防抖刷新角标，进入归档视图立即拉取归档项目和会话；过期响应会被中止丢弃。
  let archiveController: AbortController | undefined;
  let archiveTimer: number | undefined;
  watch([() => s.sessions.length, archived, archiveSeq, () => s.loading], () => {
    if (restoringId.value !== null || (s.loading && !s.sessions.length && !archived.value)) return;
    archiveController?.abort();
    if (archiveTimer !== undefined) { window.clearTimeout(archiveTimer); archiveTimer = undefined; }
    const controller = new AbortController();
    archiveController = controller;
    const { signal } = controller;
    const refresh = async () => {
      if (signal.aborted) return;
      try {
        const [ss, ps] = await Promise.all([
          api.listSessions(undefined, true, { archivedOnly: true, signal }),
          archived.value ? api.listProjects({ include_archived: true }, signal) : Promise.resolve(undefined),
        ]);
        if (signal.aborted) return;
        archivedSessions.value = ss.filter(r => r.status === "archived");
        if (ps) archivedProjects.value = ps;
        archiveRead.value = "idle";
      } catch {
        if (!signal.aborted) archiveRead.value = "failed";
      }
    };
    if (archived.value) {
      archiveRead.value = "loading";
      void refresh();
    } else {
      archiveTimer = window.setTimeout(() => void refresh(), 240);
    }
  }, { immediate: true });

  onBeforeUnmount(() => {
    archiveController?.abort();
    if (archiveTimer !== undefined) window.clearTimeout(archiveTimer);
  });

  const archivedGroups = computed(() => {
    if (!archived.value) return [];
    const lookup = new Map<number, ProjectOut>();
    for (const p of s.projects) lookup.set(p.id, p);
    for (const p of archivedProjects.value) lookup.set(p.id, p);
    const sorted = archivedSessions.value.slice().sort((a, b) => (stamp(b) - stamp(a)) || (b.id - a.id));
    const map = new Map<string, { key: string; name: string; icon: string | null; color: string | null; project: ProjectOut; items: SessionOut[] }>();
    const fallback: ProjectOut = { id: -1, name: text("未归属项目", "Unassigned"), path: "", rules_docs: null, auto_scan_rules: false, pinned: false, archived: true };
    for (const row of sorted) {
      const owner = row.project_id != null ? lookup.get(row.project_id) : undefined;
      const key = owner ? String(owner.id) : "none";
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          name: owner ? displayNameOf(owner) : text("未归属项目", "Unassigned"),
          icon: owner?.icon ?? null,
          color: owner?.color ?? null,
          project: owner ?? fallback,
          items: [],
        };
        map.set(key, group);
      }
      group.items.push(row);
    }
    return [...map.values()];
  });

  const entries = computed<Entry[]>(() => {
    if (archived.value) {
      const out: Entry[] = [];
      for (const g of archivedGroups.value) {
        out.push({
          id: "arch-group-" + g.key,
          kind: "archived-group",
          project: g.project,
          count: g.items.length,
          archivedGroup: { key: g.key, name: g.name, icon: g.icon, color: g.color },
        });
        if (!isProjectOpen(g.project.id)) continue;
        for (const row of g.items) {
          out.push(sessionEntry(row, g.project, { archived: true, showProject: false, group: { key: g.key, name: g.name, icon: g.icon, color: g.color } }));
        }
      }
      return out;
    }
    const out: Entry[] = [];
    if (pinnedEntries.value.length) {
      out.push({ id: "section-pinned", kind: "section", project: pinnedEntries.value[0].project, count: pinnedEntries.value.length, label: s.t("sidebar.section_pinned") });
      out.push(...pinnedEntries.value);
    }
    out.push(...regularEntries.value);
    return out;
  });

  const focus = sideFocus(s, entries, collapsed);

  function more(key: string) {
    const nextLimits = new Map(limits.value);
    const isBucket = key.startsWith("bucket:");
    const current = nextLimits.get(key) ?? (isBucket ? SESSION_PAGE_STEP * 2 : SESSION_PAGE_STEP);
    nextLimits.set(key, isBucket || current >= SESSION_EXPAND_ALL_THRESHOLD ? Number.MAX_SAFE_INTEGER : current + SESSION_PAGE_STEP);
    limits.value = nextLimits;
  }

  // plan-20261219-sidebar：固定旧版四项导航与顺序；新建与搜索是即时动作，不挂停留选中态。
  function actions(): MainAction[] {
    return [
      { key: "chat", label: s.t("sidebar.new_task"), glyph: "M13 6H5v14h14v-8M10 14l2-4 7-7 2 2-7 7Z", selected: false, shortcut: "Ctrl+N", run: () => s.newChat() },
      { key: "search", label: s.t("sidebar.search"), glyph: "M17 17l4 4M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z", selected: false, shortcut: "Ctrl+K", run: () => s.openCommands(true) },
      { key: "scheduled", label: s.t("sidebar.automation"), glyph: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z", selected: s.route === "scheduled", run: () => s.navigate("scheduled") },
      { key: "skills", label: s.t("sidebar.extensions"), glyph: "m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5", selected: s.route === "market", run: () => s.navigate("market") },
    ];
  }

  async function restoreArchived(session: SessionOut) {
    if (restoringId.value !== null) return;
    restoringId.value = session.id;
    try {
      const receipt = await api.updateSession(session.id, { status: "active" });
      if (receipt?.id !== session.id || receipt.status !== "active") throw Error();
      archivedSessions.value = archivedSessions.value.filter(r => r.id !== session.id);
      await s.reload();
      archived.value = false;
      archiveSeq.value++;
    } catch {
      s.notify(text("未能恢复会话，请刷新归档列表核对。", "Could not restore session. Refresh to verify."));
    } finally {
      restoringId.value = null;
    }
  }

  async function createWorktree() {
    const parent = worktreeTarget.value;
    if (!parent || saving.value) return false;
    saving.value = true;
    worktreeError.value = "";
    try {
      const res = await api.createWorktreeForProject(parent.id, {
        name: worktreeName.value.trim() || undefined,
        branch: worktreeBranch.value.trim() || undefined,
      });
      if (!res?.ok) throw Error();
      const next = new Set(collapsed.value);
      next.delete(parent.id);
      collapsed.value = next;
      saveCollapsedSet(next, projects.value.map(p => p.id));
      worktreeTarget.value = undefined;
      worktreeName.value = "";
      worktreeBranch.value = "";
      await s.reload();
      s.notify(text(`已创建工作树「${res.name}」（分支 ${res.branch}）`, `Created worktree "${res.name}" (${res.branch})`));
      return true;
    } catch {
      worktreeError.value = text("创建工作树失败，请确认项目是有效 Git 仓库且名称未冲突。", "Could not create worktree. Check repository state and name.");
      return false;
    } finally {
      saving.value = false;
    }
  }

  // 左栏批准索引只授予历史导航。行标记损坏时仍以主清单、项目/记录种类和父链接重新确认，不把操作发给父会话。
  function writableMain(row:SessionOut,projectId:number){
    const actual=s.sessions.find(v=>v.id===row.id);
    return !!actual&&actual.status==="active"&&row.project_id===projectId&&actual.project_id===projectId&&
      actual.side_parent_id==null&&!actual.side_kind&&row.side_parent_id==null&&!row.side_kind&&
      !!s.projects.find(v=>v.id===projectId&&!v.archived)&&!history.approved.value.some(v=>v.id===row.id);
  }
  async function confirmDelete() {
    const m = deleteTarget.value;
    if (!m || saving.value) return false;
    saving.value = true;
    try {
      // 对齐旧左栏：DELETE 不传 permanent，服务端默认软归档。永久清理仅归档管理页拥有。
      const live=s.sessions.find(row=>row.id===m.id);
      if(m.project_id==null||!writableMain(m,m.project_id))throw Error();
      if(!live||live.project_id!==m.project_id||live.status!=="active"||isBusy(live))throw Error();
      const receipt = await api.deleteSession(m.id);
      if (!receipt?.ok) throw Error();
      deleteTarget.value = undefined;
      s.afterArchive?.(m.id);
      await s.reload();
      archiveSeq.value++;
      return true;
    } catch {
      s.notify(text("未确认会话已移入归档，请刷新核对。", "Archiving was not confirmed. Refresh to check."));
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function change(x: Entry, key: string) {
    if (saving.value) return;
    const { project: q, session: m } = x;
    if(key==="view-history" && m?.side_parent_id){
      const child=history.approved.value.find(row=>row.id===m.id&&row.side_parent_id===m.side_parent_id);
      if(child&&child.project_id!=null)historyPort(s).open(child.side_parent_id!,child.id,child.project_id,child.created_at);
      return;
    }
    if(m){
      if(x.child||m.side_parent_id!=null||m.side_kind)return;
      if(key!=="restore"&&!writableMain(m,q.id))return;
      if(!["save","archive","delete","rename","pin","fork","session-worktree","children","restore"].includes(key))return;
    }
    if(key==="session-worktree"&&m){
      const can=()=>s.sessions.some(r=>r.id===m.id&&r.project_id===q.id&&r.status==="active"&&
        r.side_parent_id==null&&!r.side_kind&&!r.worktree_path&&!isBusy(r))&&s.projects.some(p=>p.id===q.id&&!p.archived)&&
        !historyPort(s).owner.value&&s.profile?.git!==false;
      if(!can())return;
      const origin={route:s.route,sid:s.sessionId,pid:s.projectId};let changed=false;
      const detach=watch(()=>[s.route,s.sessionId,s.projectId],()=>{changed=true;},{flush:"sync"});
      saving.value=true;
      try{
        const confirmed=await confirmDialog({title:text("创建会话工作树","Create session worktree"),
          message:text("在独立工作树中继续会话：","Continue this conversation in a worktree: ")+(m.title||String(m.id)),
          confirmText:text("创建","Create")});
        if(!confirmed||changed||!can()||s.route!==origin.route||s.sessionId!==origin.sid||s.projectId!==origin.pid)return;
        const receipt=await api.createWorktree(m.id);
        if(!changed){if(!receipt?.ok||!receipt.path)throw Error();await s.reload();}
      }catch{if(!changed)s.notify(text("未确认工作树创建成功，请刷新后核对。","Worktree creation was not confirmed. Refresh to check."));}
      finally{detach();saving.value=false;}
      return;
    }
    if(key==="children" && m){history.toggle(m.id);return;}
    if (key === "edit" && !m) { openEditProject(q.id); return; }
    if (key === "rename") { draft.value = m?.title || q.name; target.value = x; return; }
    if (key === "new") { s.selectProject(q.id); s.newChat(); return; }
    if (key === "open-folder") {
      const shell = getShellPort();
      if (shell.canOpenPath && q.path) void shell.openPath(q.path);
      return;
    }
    if (key === "worktree") {
      worktreeError.value = "";
      worktreeName.value = "";
      worktreeBranch.value = "";
      worktreeTarget.value = q;
      return;
    }
    if (key === "manage-worktrees") { s.openSettings("worktrees"); return; }
    if (key === "restore" && m) { await restoreArchived(m); return; }
    if (key === "delete" && m) {
      if (isBusy(m)) {
        s.notify(text("任务正在运行，请先停止后再操作。", "Stop the running task first."));
        return;
      }
      deleteTarget.value = m;
      return;
    }
    if (key === "fork" && m) {
      if (forkingId.value !== null) return;
      forkingId.value = m.id;
      try {
        const created = await api.forkSession(m.id);
        if (!created?.id) throw Error();
        await s.reload();
        s.selectSession(created.id);
      } catch {
        s.notify(text("未能创建分支会话，请稍后重试。", "Could not fork session."));
      } finally {
        forkingId.value = null;
      }
      return;
    }
    if (key === "archive" && m) {
      const current = s.sessions.find(r=>r.id===m.id)??history.approved.value.find(r=>r.id===m.id);
      if (!current || isBusy(current) || current.status === "archived") {
        s.notify(text("任务正在运行或已移出列表，请刷新后再试。", "This task is running or no longer active. Refresh before archiving."));
        return;
      }
    }
    if (key === "archive" && !m && !(await confirmDialog({
      title: text("归档项目", "Archive project"),
      message: text("归档项目后可在设置 › 归档中恢复，其下会话也将一并移入归档。继续？", "Archive this project? You can restore it later in Settings › Archive."),
      confirmText: text("确认归档", "Archive"),
      danger: true,
    }))) return;
    saving.value = true;
    try {
      if (m) {
        const receipt = await api.updateSession(m.id, key === "save" ? { title: draft.value.trim() } : key === "archive" ? { status: "archived" } : { pinned: !m.pinned });
        if (key === "archive") {
          if (receipt?.id !== m.id || receipt.status !== "archived") throw Error();
          s.afterArchive?.(m.id);
          archiveSeq.value++;
        }
      } else {
        await api.updateProject(q.id, key === "save" ? { name: draft.value.trim() } : key === "archive" ? { archived: true } : { pinned: !q.pinned });
        if (key === "archive" && s.projectId === q.id) s.newChat();
      }
      target.value = undefined;
      await s.reload();
    } catch {
      s.notify(text("未能更新，请刷新列表核对。", "Could not update. Refresh to check."));
    } finally {
      saving.value = false;
    }
  }

  function save() {
    if (target.value && draft.value.trim()) void change(target.value, "save");
    return false;
  }

  function retryArchive() {
    archiveSeq.value++;
  }

  return {
    collapsed, filteredClosed, draft, target, deleteTarget, worktreeTarget, worktreeName, worktreeBranch, worktreeError,
    saving, forkingId, restoringId, en, text, grouped, byName, onlyRunning, runningCount, archived, archiveRead,
    archivedSessions, archivedGroups, projects, pinnedEntries, projectGroups, regularEntries, entries, allFolded,
    isProjectOpen, fold, toggleAllFold, focus, more, actions, change, save, restoreArchived, createWorktree,
    confirmDelete, retryArchive,
  };
}
