import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    api, type GitBranchesOut, type GitCommitDetailOut, type GitDiffOut, type GitLogEntry, type GitRepoOut,
    type GitScope, type GitStashEntry, type GitStashShowOut, type GitStatusOut,
  } from "../../api/client";
import { findSession, useChatStore } from "../../store/chat";
import { bucketSessionId, usePanelStore } from "../../store/panel";
import { type GitPanelInput, type PanelView, type Pending, type SectionKey } from "./GitPanel.shared";

function useGitPanelRepository({ sessionId, projectId: overrideProjectId = null, visible = true,
  workspaceRunning, initialFile, onOpenFile, onCompareFile,
}: GitPanelInput) {
  // 严格按会话隔离：优先用 RightPanel 传入的 sessionId（所属会话桶）定位项目与 GitScope，
  // 协作模式可直接传入 overrideProjectId 复用完整 Git 变更与分支能力（plan-20261213-collab-overhaul）。
  const activeBucket = usePanelStore((s) => s.activeBucket);
  const effectiveSessionId = overrideProjectId != null ? null : sessionId === undefined ? bucketSessionId(activeBucket) : sessionId;
  const fallbackProjectId = useChatStore((s) => s.currentProjectId);
  const sessionProjectId = useChatStore((s) =>
    effectiveSessionId == null ? null : findSession(s, effectiveSessionId)?.project_id ?? null,
  );
  const projectId = overrideProjectId ?? sessionProjectId ?? fallbackProjectId;
  const regularRunning = useChatStore((s) =>
    effectiveSessionId == null
      ? s.isRunning
      : (s.sessionState[effectiveSessionId]?.isRunning ?? (s.currentSessionId === effectiveSessionId && s.isRunning)),
  );

  const isRunning = workspaceRunning ?? regularRunning;
  const [status, setStatus] = useState<GitStatusOut | null>(null);
  const [repos, setRepos] = useState<GitRepoOut[]>([]);
  const [repoSel, setRepoSel] = useState<{ projectId: number | null; rel: string }>({ projectId: null, rel: "" });
  const [reposReady, setReposReady] = useState(false);
  const [repoOpen, setRepoOpen] = useState(false);
  const repo = repoSel.projectId === projectId ? repoSel.rel : "";
  const repoBtnRef = useRef<HTMLButtonElement>(null);

  const scope = useMemo<GitScope>(
    () => ({ repo, sessionId: effectiveSessionId }),
    [repo, effectiveSessionId],
  );

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [syncWaited, setSyncWaited] = useState(0);
  const [syncCancelPending, setSyncCancelPending] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ phase: string | null; percent: number | null }>({ phase: null, percent: null });
  const runSeq = useRef(0);
  const activeSyncOpId = useRef<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<"info" | "warn">("info");

  // 选中差异（带 section，彻底隔离 MM 文件在 staged 与 unstaged 各自展开）
  const [selected, setSelected] = useState<{ section: SectionKey; path: string } | null>(null);
  const [diff, setDiff] = useState<GitDiffOut | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [wrapDiff, setWrapDiff] = useState(false);

  // 变更筛选
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");

  // 提交区
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);

  // 分支
  const [branches, setBranches] = useState<GitBranchesOut | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchFilter, setBranchFilter] = useState("");
  const [branchOpen, setBranchOpen] = useState(false);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const branchBtnRef = useRef<HTMLButtonElement>(null);

  // 分区折叠（默认全部展开）
  const [collapsed, setCollapsed] = useState<Record<SectionKey, boolean>>({
    staged: false,
    unstaged: false,
    untracked: false,
  });

  // 确认弹窗 / 脏切换弹窗
  const [pending, setPending] = useState<Pending>(null);
  const [dirtySwitch, setDirtySwitch] = useState<{ name: string; files: string[] } | null>(null);

  // 四段视图：更改 / 历史 / 分支 / 贮藏
  const [view, setView] = useState<PanelView>("changes");

  // 历史
  const [history, setHistory] = useState<GitLogEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyMore, setHistoryMore] = useState(false);
  const [openSha, setOpenSha] = useState<string | null>(null);
  const [commit, setCommit] = useState<GitCommitDetailOut | null>(null);
  const [commitLoading, setCommitLoading] = useState(false);
  const [commitFile, setCommitFile] = useState<string | null>(null);
  const [commitDiff, setCommitDiff] = useState<GitDiffOut | null>(null);
  const [commitDiffLoading, setCommitDiffLoading] = useState(false);

  // 贮藏（Stash）
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [stashesLoading, setStashesLoading] = useState(false);
  const [expandedStash, setExpandedStash] = useState<number | null>(null);
  const [stashDetails, setStashDetails] = useState<Record<number, GitStashShowOut>>({});
  const [stashDetailLoading, setStashDetailLoading] = useState<number | null>(null);
  const [stashDialogOpen, setStashDialogOpen] = useState(false);
  const [stashMessage, setStashMessage] = useState("");
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(true);

  const seq = useRef(0);
  const histSeq = useRef(0);
  const commitSeq = useRef(0);
  const diffSeq = useRef(0);
  const workDiffSeq = useRef(0);
  const stashSeq = useRef(0);
  const branchSeq = useRef(0);
  const reposSeq = useRef(0);
  const reads = useRef(new Map<string, AbortController>());
  const readScope = useCallback((lane: string, fresh = false): GitScope => {
    const active = reads.current;
    active.get(lane)?.abort();
    const controller = new AbortController();
    active.set(lane, controller);
    return { ...scope, signal: controller.signal, freshness: fresh ? "refresh" : undefined };
  }, [scope]);
  // 卸载或切换仓库时先使前一代失效，再取消尚未完成的只读请求；写入仍遵循原确认流程。
  useLayoutEffect(() => {
    const active = reads.current;
    return () => {
      for (const counter of [seq, histSeq, commitSeq, diffSeq, workDiffSeq, stashSeq, branchSeq, reposSeq])
        counter.current++;
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, [scope, projectId, visible]);
  useLayoutEffect(() => {
    setStatus(null); setError(null); setBranches(null); setStashes([]); setHistory([]);
    setPending(null); setDirtySwitch(null); setBranchOpen(false); setNewBranchOpen(false);
    setSelected(null); setDiff(null); setExpandedStash(null); setStashDetails({});
    setLoading(false); setBranchesLoading(false); setStashesLoading(false); setHistoryLoading(false);
    setDiffLoading(false); setStashDetailLoading(null);
  }, [scope, projectId]);
  const HISTORY_PAGE = 40;

  const repoStorageKey = (pid: number) =>
    effectiveSessionId != null ? `chatcoder.git.repo.${pid}.s${effectiveSessionId}` : `chatcoder.git.repo.${pid}`;

  /** 在右侧「文件」管理面板中打开指定文件 */
  const openInFilesPanel = useCallback(
    (relPath: string) => {
      const fullRel = repo ? `${repo}/${relPath}` : relPath;
      if (onOpenFile) return onOpenFile(fullRel);
      const ps = usePanelStore.getState();
      ps.setPreviewPath(fullRel);
      ps.openPanel();
      ps.openTab("files");
    },
    [repo, onOpenFile],
  );

  /** 读取仓库状态 */
  const refresh = useCallback(async (fresh = false): Promise<GitStatusOut | null> => {
    if (projectId == null) return null;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const st = await api.gitStatus(projectId, readScope("status", fresh));
      if (mine !== seq.current) return null;
      // 部分状态不能当作“工作区干净”，也不能让缺失分组拖垮整个协作页。
      if (!st || ![st.staged, st.unstaged, st.untracked, st.conflicts].every(list =>
        Array.isArray(list) && list.every(item => item && typeof item.path === "string" && item.path.length > 0),
      )) throw new Error("Git 状态不完整，请刷新后重试。");
      setStatus(st);
      setError(null);
      return st;
    } catch (e) {
      if (mine !== seq.current) return null;
      setStatus(null);
      setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
      return null;
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [projectId, readScope]);

  /** 读取贮藏列表 */
  const refreshStashes = useCallback(async (fresh = false) => {
    if (projectId == null) return;
    const mine = ++stashSeq.current;
    setStashesLoading(true);
    try {
      const list = await api.gitStashes(projectId, readScope("stashes", fresh));
      if (mine !== stashSeq.current) return;
      setStashes(list);
      setStashDetails({});
    } catch {
      if (mine === stashSeq.current) setStashes([]);
    } finally {
      if (mine === stashSeq.current) setStashesLoading(false);
    }
  }, [projectId, readScope]);

  /** 读取历史第一页（reset）或追加下一页 */
  const loadHistory = useCallback(
    async (reset: boolean, fresh = false) => {
      if (projectId == null) return;
      const mine = ++histSeq.current;
      setHistoryLoading(true);
      try {
        const skip = reset ? 0 : history.length;
        const page = await api.gitLog(projectId, HISTORY_PAGE, skip, readScope("history", fresh));
        if (mine !== histSeq.current) return;
        setHistory((prev) => (reset ? page : [...prev, ...page]));
        setHistoryMore(page.length === HISTORY_PAGE);
      } catch (e) {
        if (mine !== histSeq.current) return;
        setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
      } finally {
        if (mine === histSeq.current) setHistoryLoading(false);
      }
    },
    [projectId, history.length, readScope],
  );

  const closeCommit = () => {
    commitSeq.current++;
    diffSeq.current++;
    setOpenSha(null);
    setCommit(null);
    setCommitLoading(false);
    setCommitFile(null);
    setCommitDiff(null);
    setCommitDiffLoading(false);
  };

  const openCommit = async (sha: string) => {
    if (projectId == null) return;
    closeCommit();
    const mine = ++commitSeq.current;
    setOpenSha(sha);
    setCommitLoading(true);
    try {
      const detail = await api.gitCommitDetail(projectId, sha, scope);
      if (mine === commitSeq.current) setCommit(detail);
    } catch (e) {
      if (mine === commitSeq.current) setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
    } finally {
      if (mine === commitSeq.current) setCommitLoading(false);
    }
  };

  const openCommitFile = async (path: string) => {
    if (projectId == null || openSha == null) return;
    if (commitFile === path) {
      setCommitFile(null);
      setCommitDiff(null);
      return;
    }
    const mine = ++diffSeq.current;
    setCommitFile(path);
    setCommitDiff(null);
    setCommitDiffLoading(true);
    try {
      const d = await api.gitCommitDiff(projectId, openSha, path, scope);
      if (mine === diffSeq.current) setCommitDiff(d);
    } catch (e) {
      if (mine === diffSeq.current) setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
    } finally {
      if (mine === diffSeq.current) setCommitDiffLoading(false);
    }
  };

  const refreshBranches = useCallback(async (fresh = false) => {
    if (projectId == null) return;
    const mine = ++branchSeq.current;
    setBranchesLoading(true);
    try {
      const list = await api.gitBranches(projectId, readScope("branches", fresh));
      if (mine === branchSeq.current) setBranches(list);
    } catch {
      if (mine === branchSeq.current) setBranches(null);
    } finally {
      if (mine === branchSeq.current) setBranchesLoading(false);
    }
  }, [projectId, readScope]);

  const fetchRepos = useCallback(async (fresh = false) => {
    if (projectId == null) return;
    try {
      const mine = ++reposSeq.current;
      const rows = await api.gitRepos(projectId, readScope("repos", fresh));
      if (mine === reposSeq.current) setRepos(rows);
    } catch {
      /* 读取失败保留现有列表 */
    }
  }, [projectId, readScope]);

  const chooseRepo = (rel: string) => {
    if (projectId == null) return;
    setRepoOpen(false);
    if (rel === repo) return;
    setStatus(null);
    setBranches(null);
    setStashes([]);
    setExpandedStash(null);
    setStashDetails({});
    setRepoSel({ projectId, rel });
    try {
      const key = repoStorageKey(projectId);
      if (rel || effectiveSessionId != null) localStorage.setItem(key, rel);
      else localStorage.removeItem(key);
    } catch {
      /* 记忆失败不影响切换 */
    }
  };

  // 项目或会话变化时重新识别仓库
  useEffect(() => {
    if (!visible || projectId == null) return;
    let cancelled = false;
    const controller = new AbortController();
    setRepoOpen(false);
    setReposReady(false);
    setRepos([]);
    void api
      .gitRepos(projectId, { sessionId: effectiveSessionId, signal: controller.signal })
      .then((list) => {
        if (cancelled) return;
        setRepos(list);
        let saved = "";
        try {
          saved =
            localStorage.getItem(repoStorageKey(projectId)) ??
            localStorage.getItem(`chatcoder.git.repo.${projectId}`) ??
            "";
        } catch {
          saved = "";
        }
        const pick = list.find((r) => r.rel === saved) ?? list.find((r) => r.is_root) ?? list[0];
        setRepoSel({ projectId, rel: pick?.rel ?? "" });
        setReposReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setRepos([]);
        setRepoSel({ projectId, rel: "" });
        setReposReady(true);
      });
    return () => {
      cancelled = true; controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, effectiveSessionId, visible]);

  // 打开 / 切换项目或仓库时刷新
  useEffect(() => {
    if (!visible || !reposReady) return;
    runSeq.current++;
    activeSyncOpId.current = null;
    setBusy(null);
    setSyncWaited(0);
    setSelected(null);
    setDiff(null);
    setHistory([]);
    setExpandedStash(null);
    setStashDetails({});
    closeCommit();
    void refresh();
    void refreshStashes();
  }, [projectId, repo, visible, reposReady, refresh, refreshStashes]);
  return {
    effectiveSessionId, overrideProjectId, visible, workspaceRunning, initialFile, onCompareFile, projectId, isRunning, status, repos,
    reposReady, repoOpen, setRepoOpen, repo, repoBtnRef, scope, error, setError, loading, busy, setBusy,
    syncWaited, setSyncWaited, syncCancelPending, setSyncCancelPending, syncProgress, setSyncProgress, runSeq,
    activeSyncOpId, notice, setNotice, noticeTone, setNoticeTone, selected, setSelected, diff, setDiff,
    diffLoading, setDiffLoading, wrapDiff, setWrapDiff, filterOpen, setFilterOpen, filterQuery, setFilterQuery,
    message, setMessage, amend, setAmend, branches, branchesLoading, branchFilter, setBranchFilter, branchOpen,
    setBranchOpen, newBranchOpen, setNewBranchOpen, newBranch, setNewBranch, branchBtnRef, collapsed, setCollapsed,
    pending, setPending, dirtySwitch, setDirtySwitch, view, setView, history, historyLoading, historyMore, openSha,
    commit, commitLoading, commitFile, commitDiff, commitDiffLoading, stashes, stashesLoading, expandedStash,
    setExpandedStash, stashDetails, setStashDetails, stashDetailLoading, setStashDetailLoading, stashDialogOpen,
    setStashDialogOpen, stashMessage, setStashMessage, stashIncludeUntracked, setStashIncludeUntracked,
    workDiffSeq, openInFilesPanel, refresh, refreshStashes, loadHistory, closeCommit, openCommit, openCommitFile,
    refreshBranches, fetchRepos, chooseRepo,
  } as const;
}

export { useGitPanelRepository };
