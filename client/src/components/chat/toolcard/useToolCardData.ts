/** 工具卡数据聚合（plan-156-619 S7b；plan-20261019-toolcard-v2 重做）。
 *
 * 五个栏目的数据来源各不相同，集中在这里取一次，避免每个栏目组件各自订阅、各自发请求。
 *
 * 口径：
 *  · 进程 / 计划 / 子代理 / 工作流：本地派生（会话切片），切会话即随切片切换；
 *  · Git：**会话工作树级**——分支、领先落后、未提交改动的文件数与增删行数，一次请求取齐
 *    （`/git/diff-stat`）。不再与「本会话改过的文件」取交集，也不再列文件：
 *    工具卡只给「更改 +N −M / 分支 / 提交或推送」三个入口，文件清单在右侧 Git 面板；
 *  · 计划标题：读计划文档首个一级标题（模块级缓存，切会话不重复请求）；
 *  · 空栏目 → 返回 `null`，由容器决定不渲染该栏目（而不是显示「暂无」）。
 *
 * Git 摘要的刷新时机：挂载 / 切项目、本会话写盘事件（节流）、运行期间每 5 秒、一轮结束、窗口重新获得焦点、
 * 以及卡片内做完切分支 / 新建分支后（`actions.refreshGit(true)` 强制刷新）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type GitCardRepoOut, type GitDiffStatOut, type GitStatusOut } from "../../../api/client";
import { latestMemo } from "../../../../../frontend/src/core/latestMemo";
import { findSession, useChatStore } from "../../../store/chat";
import { usePanelStore, type PanelTabId } from "../../../store/panel";
import { useWorkflowStore } from "../../../store/workflow";
import { useBgTaskStore, type BgTask } from "../../../store/bgTasks";
import { useProgressRows, type ProgressRow, type TurnPhase } from "../taskProgress";
import { isListedSubagent, subagentState } from "../subagentStatus";
import { foldProcessRows, type ProcessEntry } from "./processFold";
import type { PlanCardInfo } from "../../../store/chat";
import type { TurnOut } from "../../../api/client";

// 单独打开会话工具时还未挂载右侧工作流面板。首次读取不污染详细页错误状态，
// 也不能让它晚到的初始摘要盖掉已经从面板/事件获得的列表。失败后下次展开可再试。
const priming = new Set<number>();
export function primeCardWorkflows(sessionId: number) {
  if (priming.has(sessionId) || useWorkflowStore.getState().bySession[sessionId] !== undefined) return;
  priming.add(sessionId);
  void api.listWorkflows(sessionId).then(list => {
    if (!Array.isArray(list)) return;
    useWorkflowStore.setState(state => state.bySession[sessionId] !== undefined ? state
      : { bySession: { ...state.bySession, [sessionId]: list } });
  }).catch(() => { /* 旧后端没有工作流，保留原来的其它卡片。 */ })
    .finally(() => priming.delete(sessionId));
}

/** Git 摘要缓存有效期（ms）：同一工作区重复读取合并；略短于 5s 轮询，保证轮询总能拿到新数据。 */
const GIT_CACHE_MS = 4000;
/** 运行期间轮询 Git 摘要的间隔（ms）。 */
const GIT_POLL_MS = 5000;
/** 写盘事件触发刷新的节流（ms）：一轮里连续写很多文件时不会逐个请求。 */
const GIT_EVENT_THROTTLE_MS = 1500;
/** 计划标题兜底文案（文档没有一级标题 / 读取失败时）。 */
const PLAN_TITLE_FALLBACK = "任务执行计划";
/** 计划文档里取标题的匹配：首个一级（或二级）标题。 */
const PLAN_HEADING_RE = /^#{1,2}\s+(.+?)\s*#*\s*$/m;

const WORKFLOW_OPEN_STATUS = new Set(["draft", "running", "waiting_human", "paused"]);
/** turn 仍「活着」的状态：已确认的计划只在执行轮活着时展示。 */
const TURN_ALIVE_STATUS = new Set(["running", "interrupted", "awaiting_confirmation"]);

/** 与右侧 Git 面板共用的「当前仓库」记忆键（多仓库项目：卡片与面板默认作用于同一个仓库）。 */
const gitRepoKey = (projectId: number, sid: number | null = null) =>
  "chatcoder.git.repo." + projectId + (sid == null ? "" : ".s" + sid);

export interface GitSectionData {
  projectId: number;
  sessionId: number | null;
  /** 项目内全部仓库的摘要（根仓库在前；单仓库项目只有一个） */
  repos: GitCardRepoOut[];
  /** 当前作用的仓库（分支行显示它的分支，分支弹窗对它操作） */
  repo: GitCardRepoOut;
  /** 全部仓库合计：未提交改动的文件数 / 新增行 / 删除行 */
  files: number;
  additions: number;
  deletions: number;
  /** 是否拿到了增删行数：后端版本较旧（没有 /git/diff-stat）时为 false，界面只显示文件数 */
  hasLineStats: boolean;
}

export interface PlanSectionData {
  turnId: number;
  title: string;
  planDocPath: string;
  awaiting: boolean;
}

export interface ProcessSectionData {
  rows: ProgressRow[];
  /** 按限高动态折叠后的展示条目（见 processFold.ts） */
  entries: ProcessEntry[];
  done: number;
  total: number;
  /** 胶囊上显示的那一行（优先 running，其次第一个未完成；已结束的清单不再指认「当前」） */
  currentTitle: string;
  hasRunning: boolean;
  /** 清单所属轮次的阶段（与右面板摘要同源）：决定栏目头计数的语气与状态词 */
  phase: TurnPhase;
  /** 续接清单（上一轮未完成、本轮尚未更新） */
  carried: boolean;
}

export interface SubagentSectionData {
  running: { id: number; name: string }[];
  /** 尚未开始（如工作流里排队的节点）：折成一行，不冒充已完成 */
  pending: { id: number; name: string }[];
  /** 已结束条目（当前轮次的排在最前）；全部折成一行展示，逐项保留真实结果 */
  finished: { id: number; name: string; state: "done" | "failed" | "stopped" }[];
}

export interface WorkflowItem {
  id: number;
  title: string;
  status: string;
  done: number;
  total: number;
}

export interface WorkflowSectionData {
  /** 未结束的运行（草稿 / 运行中 / 待人工 / 暂停）：逐个列出，不折叠 */
  open: WorkflowItem[];
  /** 已结束的运行（成功 / 失败 / 取消）：折成一行，新的在前 */
  finished: WorkflowItem[];
}

/** plan-20261020-bgtask：运行中的后台命令（启动先后）。退出即消失，没有「已完成」折叠行。 */
export interface BgTaskSectionData {
  sessionId: number;
  tasks: BgTask[];
}

export interface ToolCardActions {
  /** 重新读取 Git 摘要；force 绕过缓存（切分支 / 新建分支之后用） */
  refreshGit: (force?: boolean) => void;
  /** 多仓库项目切换卡片作用的仓库（记在 localStorage，与右侧 Git 面板同键） */
  setGitRepo: (rel: string) => void;
}

export interface ToolCardData {
  git: GitSectionData | null;
  plan: PlanSectionData | null;
  process: ProcessSectionData | null;
  subagent: SubagentSectionData | null;
  workflow: WorkflowSectionData | null;
  bgtask: BgTaskSectionData | null;
  actions: ToolCardActions;
}

/* 项目、会话与实际工作树组合隔离；同一个项目下的 linked worktree 不共享摘要。 */
const gitCache = latestMemo<GitDiffStatOut>(GIT_CACHE_MS, 64);
const planTitleCache = new Map<string, string>();

const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** 后端没有这个接口（版本比前端旧）：404 / 405。 */
const isMissingEndpoint = (e: unknown): boolean => e instanceof ApiError && (e.status === 404 || e.status === 405);

/** 旧后端没有 `/git/diff-stat` 时的降级：退回 `/git/status-all`（再不行退回 `/git/status`），
 *  拿得到分支、领先落后、改动文件数，拿不到增删行数——用 -1 标记「未知」，界面只显示文件数。
 *  前端比后端新是常态（开发时前端热更新、后端是已安装的版本），不能因为少一个接口整栏消失。 */
async function legacyGitStat(projectId: number, scope: { sessionId: number | null; freshness?: "refresh" }): Promise<GitDiffStatOut> {
  let st: GitStatusOut;
  try {
    st = await api.gitStatusAll(projectId, scope);
  } catch (e) {
    if (!isMissingEndpoint(e)) throw e;
    st = await api.gitStatus(projectId, scope);
  }
  const single = !st.repos || st.repos.length <= 1;
  const rels = st.repos && st.repos.length > 0 ? st.repos.map((r) => r.rel) : [""];
  /** 路径归属：最长仓库前缀，根仓库（空串）兜底 */
  const ownerOf = (path: string): string => {
    const p = normPath(path);
    let hit = "";
    for (const r of rels) if (r && (p === r || p.startsWith(`${r}/`)) && r.length > hit.length) hit = r;
    return hit;
  };
  const byRepo = new Map<string, Set<string>>();
  const all = new Set<string>();
  for (const f of [...st.conflicts, ...st.staged, ...st.unstaged, ...st.untracked]) {
    const p = normPath(f.path);
    if (p.endsWith("/")) continue; // 内嵌子仓库目录，单独成仓
    all.add(p);
    const owner = ownerOf(p);
    if (!byRepo.has(owner)) byRepo.set(owner, new Set());
    byRepo.get(owner)!.add(p);
  }
  const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
  const repos = rels.map((rel) => {
    const meta = st.repos?.find((r) => r.rel === rel);
    return {
      rel,
      name: rel ? baseName(rel) : baseName(st.root),
      branch: meta?.branch ?? st.branch,
      detached: single ? st.detached : false,
      oid: single ? st.oid : null,
      ahead: single ? st.ahead : 0,
      behind: single ? st.behind : 0,
      files: byRepo.get(rel)?.size ?? 0,
      additions: -1,
      deletions: -1,
    };
  });
  return { additions: -1, deletions: -1, files: all.size, repos };
}

function fetchGitStat(key: string, projectId: number, sessionId: number | null, force: boolean) {
  const scope = { sessionId, freshness: force ? "refresh" as const : undefined };
  return gitCache.read(key, force, async () => {
    try { return await api.gitDiffStat(projectId, scope); }
    catch (e) {
      if (!isMissingEndpoint(e)) throw e;
      return legacyGitStat(projectId, scope);
    }
  });
}

function readSavedRepo(projectId: number | null, sessionId: number | null): string {
  if (projectId == null) return "";
  try {
    return localStorage.getItem(gitRepoKey(projectId, sessionId)) ?? localStorage.getItem(gitRepoKey(projectId)) ?? "";
  } catch { return ""; }
}

/** 取「最新的一份、仍未完成」的计划——用户口径：
 *  · 只看最新一份；旧计划被新消息取代（发新消息时未确认的计划会被标记取消）后不再展示；
 *  · 待确认 → 展示；已确认 → 仅在其执行轮仍活着（运行 / 中断待续）时展示，执行完即收起。 */
function pickPlan(
  plansByTurn: Record<number, PlanCardInfo>,
  turns: TurnOut[],
  runningTurnId: number | null,
): Omit<PlanSectionData, "title"> | null {
  let latest: PlanCardInfo | null = null;
  for (const p of Object.values(plansByTurn)) {
    if (!latest || p.turnId > latest.turnId) latest = p;
  }
  if (!latest || !latest.planDocPath) return null;
  const awaiting = latest.status === "awaiting_confirmation";
  if (!awaiting) {
    if (latest.status !== "confirmed") return null;
    const turn = turns.find((t) => t.id === latest!.turnId);
    const alive = runningTurnId === latest.turnId
      || (turn != null && TURN_ALIVE_STATUS.has(String(turn.status)) && turn.plan_status !== "done");
    if (!alive) return null;
  }
  return { turnId: latest.turnId, planDocPath: latest.planDocPath, awaiting };
}

/** 计划文档标题（首个标题行；带缓存）。 */
function usePlanTitle(projectId: number | null, path: string | null): string {
  const key = projectId != null && path ? `${projectId}:${path}` : "";
  const [title, setTitle] = useState(() => (key ? planTitleCache.get(key) ?? "" : ""));
  useEffect(() => {
    if (!key || projectId == null || !path) { setTitle(""); return; }
    const cached = planTitleCache.get(key);
    if (cached) { setTitle(cached); return; }
    let cancelled = false;
    setTitle("");
    api.readProjectFile(projectId, path)
      .then((f) => {
        const m = PLAN_HEADING_RE.exec(f.content || "");
        const t = (m?.[1] ?? "").replace(/[*_`]/g, "").trim();
        if (t) planTitleCache.set(key, t);
        if (!cancelled) setTitle(t);
      })
      .catch(() => { /* 读不到用兜底文案 */ });
    return () => { cancelled = true; };
  }, [key, projectId, path]);
  return title || PLAN_TITLE_FALLBACK;
}

export function useToolCardData(sessionId: number | null): ToolCardData {
  const projectId = useChatStore(s => findSession(s, sessionId)?.project_id ?? s.currentProjectId);
  const worktree = useChatStore(s => findSession(s, sessionId)?.worktree_path ?? null);
  const key = JSON.stringify([projectId, sessionId, worktree]);
  const plansByTurn = useChatStore((s) => s.plansByTurn);
  const turns = useChatStore((s) => s.turns);
  const turnChanges = useChatStore((s) => s.turnChanges);
  const subagentMeta = useChatStore((s) => s.subagentMeta);
  const runningTurnId = useChatStore((s) => s.runningTurnId);
  const isRunning = useChatStore((s) => s.isRunning);
  const runs = useWorkflowStore((s) => (sessionId == null ? undefined : s.bySession[sessionId]));
  const progress = useProgressRows();

  // ── Git：工作区摘要（跨会话隔离）──
  const [stat, setStat] = useState<{ key: string; data: GitDiffStatOut } | null>(() => {
    const hit = projectId != null ? gitCache.peek(key) : undefined;
    return hit && projectId != null ? { key, data: hit } : null;
  });
  const [savedRepo, setSavedRepo] = useState(() => readSavedRepo(projectId, sessionId));
  /** 请求序号：只让最新一次响应落地（切项目 / 并发刷新时旧响应作废） */
  const seqRef = useRef(0);

  const refreshGit = useCallback((force = false) => {
    if (projectId == null) { setStat(null); return; }
    const mine = ++seqRef.current;
    fetchGitStat(key, projectId, sessionId, force)
      .then((data) => {
        if (mine !== seqRef.current) return;
        // 内容没变就保留原对象：运行期间每 5 秒轮询一次，不该每次都让整张卡片重渲染
        setStat((prev) => (
          prev && prev.key === key && JSON.stringify(prev.data) === JSON.stringify(data)
            ? prev
            : { key, data }
        ));
      })
      .catch(() => { if (mine === seqRef.current) setStat(null); }); // 非 Git 项目：整栏隐藏
  }, [projectId, sessionId, key]);

  const setGitRepo = useCallback((rel: string) => {
    if (projectId == null) return;
    setSavedRepo(rel);
    try {
      if (rel || sessionId != null) localStorage.setItem(gitRepoKey(projectId, sessionId), rel);
      else localStorage.removeItem(gitRepoKey(projectId));
    } catch { /* 记忆失败不影响切换 */ }
  }, [projectId, sessionId]);

  // 切项目：换上该项目的缓存（没有就先清空），并重新读取
  useEffect(() => {
    setSavedRepo(readSavedRepo(projectId, sessionId));
    const hit = projectId != null ? gitCache.peek(key) : undefined;
    setStat(hit && projectId != null ? { key, data: hit } : null);
    refreshGit(false);
    return () => { seqRef.current++; };
  }, [key, projectId, sessionId, refreshGit]);

  useEffect(() => {
    function onReload(event: Event) {
      const target = (event as CustomEvent<{ projectId: number; sessionId: number | null }>).detail;
      if (target?.projectId === projectId && target.sessionId === sessionId) refreshGit(true);
    }
    window.addEventListener("chatcoder:git-reload", onReload);
    return () => window.removeEventListener("chatcoder:git-reload", onReload);
  }, [projectId, sessionId, refreshGit]);

  // 运行期间轮询；运行刚结束（文件已落盘）强制刷新一次
  const wasRunningRef = useRef(isRunning);
  useEffect(() => {
    const justFinished = wasRunningRef.current && !isRunning;
    wasRunningRef.current = isRunning;
    if (justFinished) refreshGit(true);
    if (!isRunning) return;
    const timer = window.setInterval(() => refreshGit(true), GIT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [isRunning, refreshGit]);

  // 本会话有新的写盘记录（file.change 事件会更新 turnChanges）：节流刷新，改动数字随写盘实时变化
  const eventTimerRef = useRef<number | null>(null);
  const changesKey = useRef<string>();
  useEffect(() => {
    if (changesKey.current !== key) {
      if (eventTimerRef.current != null) window.clearTimeout(eventTimerRef.current);
      eventTimerRef.current = null;
      changesKey.current = key;
      return;
    }
    if (eventTimerRef.current != null) return;
    eventTimerRef.current = window.setTimeout(() => {
      eventTimerRef.current = null;
      refreshGit(true);
    }, GIT_EVENT_THROTTLE_MS);
  }, [turnChanges, refreshGit, key]);
  useEffect(() => () => {
    if (eventTimerRef.current != null) window.clearTimeout(eventTimerRef.current);
  }, []);

  // 窗口重新获得焦点：用户可能在外部改过文件 / 切过分支
  useEffect(() => {
    const onFocus = () => refreshGit(false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshGit]);

  const git = useMemo<GitSectionData | null>(() => {
    if (!stat || projectId == null || stat.key !== key || stat.data.repos.length === 0) return null;
    const repos = stat.data.repos;
    const repo = repos.find((r) => r.rel === savedRepo) ?? repos.find((r) => r.rel === "") ?? repos[0];
    return {
      projectId, sessionId,
      repos,
      repo,
      files: stat.data.files,
      additions: Math.max(0, stat.data.additions),
      deletions: Math.max(0, stat.data.deletions),
      hasLineStats: stat.data.additions >= 0 && stat.data.deletions >= 0,
    };
  }, [stat, projectId, sessionId, key, savedRepo]);

  const planBase = useMemo(
    () => pickPlan(plansByTurn || {}, turns || [], runningTurnId),
    [plansByTurn, turns, runningTurnId],
  );
  const planTitle = usePlanTitle(projectId, planBase?.planDocPath ?? null);
  const plan = useMemo<PlanSectionData | null>(
    () => (planBase ? { ...planBase, title: planTitle } : null),
    [planBase, planTitle],
  );

  const processData = useMemo<ProcessSectionData | null>(() => {
    const rows = progress.rows;
    if (rows.length === 0) return null;
    const done = rows.filter((r) => r.status === "done").length;
    /* plan-20261020-progress：并行派发时子会话步骤也会转圈，
       「当前动作」优先取**主代理自己**（没有 owner）正在进行的那项——否则标题会被
       某个子会话的步骤占住，用户看不到主代理实际在做什么。rows 的顺序保持不变。
       plan-20261025-progress-keep：已结束的清单保留展示，但没有「正在做」的项——不再拿第一个未完成项当当前动作。 */
    const current = rows.find((r) => r.status === "running" && !r.owner)
      ?? rows.find((r) => r.status === "running")
      ?? (progress.phase === "concluded" ? undefined : rows.find((r) => r.status !== "done"));
    return {
      rows,
      entries: foldProcessRows(rows),
      done,
      total: rows.length,
      currentTitle: current?.title ?? "",
      hasRunning: rows.some((r) => r.status === "running"),
      phase: progress.phase,
      carried: progress.carried,
    };
  }, [progress.rows, progress.phase, progress.carried]);

  const subagentData = useMemo<SubagentSectionData | null>(() => {
    const entries = Object.entries(subagentMeta || {});
    if (entries.length === 0) return null;
    const running: SubagentSectionData["running"] = [];
    const pending: SubagentSectionData["pending"] = [];
    const finished: SubagentSectionData["finished"] = [];
    /** 当前轮次已结束的条目：排在 finished 最前（「刚跑完的这一批先看到」），
     *  但**不**假装它们还在跑（plan-20261018-subagent-status-fix）。 */
    const currentTurnFinished: SubagentSectionData["finished"] = [];
    for (const [idStr, m] of entries) {
      // 列入与状态判定与右面板摘要共用（subagentStatus.ts）：终态压过「当前轮次」，幽灵条目不列出
      if (!isListedSubagent(m)) continue;
      const id = Number(idStr);
      const name = m.name || `子代理 #${id}`;
      const state = subagentState(m.status);
      if (state === "running") running.push({ id, name });
      else if (state === "pending") pending.push({ id, name });
      else if (m.turnId != null && m.turnId === runningTurnId) currentTurnFinished.push({ id, name, state });
      else finished.push({ id, name, state });
    }
    if (running.length === 0 && pending.length === 0 && currentTurnFinished.length === 0 && finished.length === 0) return null;
    return { running, pending, finished: [...currentTurnFinished, ...finished] };
  }, [subagentMeta, runningTurnId]);

  const workflowData = useMemo<WorkflowSectionData | null>(() => {
    const list = runs ?? [];
    if (list.length === 0) return null;
    const open: WorkflowItem[] = [];
    const finished: WorkflowItem[] = [];
    for (const r of list) {
      const item: WorkflowItem = {
        id: r.id,
        title: r.title || "工作流",
        status: String(r.status),
        done: r.progress?.done ?? 0,
        total: r.progress?.total ?? 0,
      };
      (WORKFLOW_OPEN_STATUS.has(item.status) ? open : finished).push(item);
    }
    finished.reverse(); // 新的在前
    return { open, finished };
  }, [runs]);

  // ── 后台任务：REST 快照 + WS 增量（见 store/bgTasks.ts）──
  // 切会话时拉一次；一轮开始 / 结束时再对一次账——事件是增量，断线重连期间漏掉的启动 / 退出由快照兜底
  const bgTasks = useBgTaskStore((s) => (sessionId == null ? undefined : s.bySession[sessionId]));
  useEffect(() => {
    if (sessionId != null) void useBgTaskStore.getState().load(sessionId);
  }, [sessionId, isRunning]);
  const bgtaskData = useMemo<BgTaskSectionData | null>(
    () => (sessionId != null && bgTasks && bgTasks.length > 0 ? { sessionId, tasks: bgTasks } : null),
    [sessionId, bgTasks],
  );

  const actions = useMemo<ToolCardActions>(() => ({ refreshGit, setGitRepo }), [refreshGit, setGitRepo]);

  return { git, plan, process: processData, subagent: subagentData, workflow: workflowData, bgtask: bgtaskData, actions };
}

/** 打开右面板某标签（面板收起时先展开——旧实现只切标签，面板收起时点了看不到任何变化）。 */
export function revealPanelTab(id: PanelTabId): void {
  const panel = usePanelStore.getState();
  panel.openPanel();
  panel.openTab(id);
}

/** 计划栏目点击：在右面板预览计划文档（与 PlanCard「查看完整计划」口径一致）。 */
export function openPlanDoc(path: string): void {
  usePanelStore.getState().openPlanPreview(path);
  revealPanelTab("files");
}

/** Git 栏目点击「更改」「提交或推送」：打开右面板 Git 标签（查看变更 / 提交 / 推送）。 */
export function openGitPanel(): void {
  revealPanelTab("git");
}
