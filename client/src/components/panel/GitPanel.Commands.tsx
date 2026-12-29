import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type GitFileEntry } from "../../api/client";
import { usePanelStore } from "../../store/panel";
import { SYNC_LABELS, createOpId, sortByName, type GitPanelInput, type Pending, type SectionKey, type SectionRow } from "./GitPanel.shared";
import { useGitPanelRepository } from "./GitPanel.Repository";

function useGitPanelCommands(viewProps: GitPanelInput) {
  const fromRepository = useGitPanelRepository(viewProps);
  const {
    overrideProjectId, visible, workspaceRunning, initialFile, projectId, isRunning, status, repos, reposReady,
    repo, scope, setError, loading, busy, setBusy, setSyncWaited, syncCancelPending, setSyncCancelPending,
    setSyncProgress, runSeq, activeSyncOpId, setNotice, setNoticeTone, selected, setSelected, setDiff,
    setDiffLoading, filterOpen, filterQuery, message, setMessage, amend, setAmend, branchOpen, setCollapsed,
    setPending, setDirtySwitch, view, setView, expandedStash, setExpandedStash, stashDetails, setStashDetails,
    setStashDetailLoading, setStashDialogOpen, stashMessage, setStashMessage, stashIncludeUntracked,
    setStashIncludeUntracked, workDiffSeq, refresh, refreshStashes, loadHistory, closeCommit, refreshBranches,
    chooseRepo,
  } = fromRepository;

  // plan-771-3177：网络连接阶段由本地计时兜底，传输阶段显示 Git 报告的真实进度。
  useEffect(() => {
    if (busy == null || SYNC_LABELS[busy] === undefined) {
      setSyncWaited(0);
      setSyncProgress({ phase: null, percent: null });
      return;
    }
    const started = Date.now();
    setSyncWaited(0);
    setSyncProgress({ phase: null, percent: null });
    let pending: AbortController | null = null;
    const tick = () => {
      setSyncWaited(Math.floor((Date.now() - started) / 1000));
      const op = activeSyncOpId.current;
      if (!op || pending) return;
      const controller = new AbortController();
      pending = controller;
      void api.gitSyncProgress(op, controller.signal).then((progress) => {
        if (!controller.signal.aborted && activeSyncOpId.current === op && progress.phase) setSyncProgress(progress);
      }).catch(() => {}).finally(() => { if (pending === controller) pending = null; });
    };
    tick();
    const timer = window.setInterval(tick, 650);
    return () => { window.clearInterval(timer); pending?.abort(); };
  }, [busy]);

  useEffect(() => {
    if (!visible || !reposReady) return;
    if (view === "history") void loadHistory(true);
    else if (view === "branches") void refreshBranches();
    else if (view === "stash") void refreshStashes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, repo, visible, view, reposReady]);

  const repoOfPath = useCallback(
    (path: string): string => {
      const norm = path.replace(/\\/g, "/");
      let hit = "";
      for (const r of repos) {
        if (r.rel && (norm === r.rel || norm.startsWith(`${r.rel}/`)) && r.rel.length > hit.length) hit = r.rel;
      }
      return hit;
    },
    [repos],
  );

  /** 工具卡点击文件 → 切到「变更」视图并展开对应分区的差异 */
  const regularFocus = usePanelStore((s) => s.gitFocus);
  // plan-20261213-collab-parity：协作面板的预览、运行状态与常规标签各自隔离。
  const [localFocus, setLocalFocus] = useState(() => initialFile ? { ...initialFile, projectId, repo: "" } : null);
  const gitFocus = overrideProjectId != null ? localFocus : regularFocus;
  useEffect(() => {
    if (!visible || !gitFocus || !status || !reposReady) return;
    if (gitFocus.projectId != null && projectId != null && gitFocus.projectId !== projectId) {
      usePanelStore.getState().clearGitFocus();
      return;
    }
    const target = repoOfPath(gitFocus.path) || gitFocus.repo;
    if (target !== repo) {
      chooseRepo(target);
      return;
    }
    if (overrideProjectId != null) setLocalFocus(null);
    else usePanelStore.getState().clearGitFocus();
    const path =
      repo && (gitFocus.path === repo || gitFocus.path.startsWith(`${repo}/`))
        ? gitFocus.path.slice(repo.length + 1)
        : gitFocus.path;
    setView("changes");
    let section: SectionKey = gitFocus.staged ? "staged" : "unstaged";
    if (gitFocus.staged && status.staged.some((e) => e.path === path)) section = "staged";
    else if (!gitFocus.staged && status.unstaged.some((e) => e.path === path)) section = "unstaged";
    else if (status.untracked.some((e) => e.path === path)) section = "untracked";
    else if (status.staged.some((e) => e.path === path)) section = "staged";
    if (selected?.section === section && selected?.path === path) return;
    setSelected({ section, path });
    void loadDiff(path, section === "staged");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gitFocus, status, visible, projectId, repo, reposReady]);

  // AI 一轮结束后自动刷新
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    if (wasRunning.current && !isRunning && visible) {
      void refresh();
      void refreshStashes();
    }
    wasRunning.current = isRunning;
  }, [isRunning, visible, refresh, refreshStashes]);

  useEffect(() => {
    if (!workspaceRunning || !visible || !reposReady || busy || loading || view !== "changes") return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void refresh();
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [workspaceRunning, visible, reposReady, busy, loading, refresh, view]);

  // 会话工具卡里切换分支 / 暂存后广播该事件
  useEffect(() => {
    if (!visible) return;
    const onChanged = () => {
      void refresh();
      void refreshStashes();
    };
    window.addEventListener("chatcoder:git-changed", onChanged);
    return () => window.removeEventListener("chatcoder:git-changed", onChanged);
  }, [visible, refresh, refreshStashes]);

  useEffect(() => {
    if (branchOpen) void refreshBranches();
  }, [branchOpen, refreshBranches]);

  /** plan-771-3177：收到后端取消确认后再释放同步操作槽位。 */
  const cancelSync = async () => {
    const opId = activeSyncOpId.current;
    if (!opId || syncCancelPending) return;
    setSyncCancelPending(true);
    try {
      const result = await api.gitSyncCancel(opId);
      if (activeSyncOpId.current !== opId) return;
      if (!result.cancelled) {
        setNoticeTone("warn"); setNotice("同步仍在收尾，暂时无法取消");
        return;
      }
      activeSyncOpId.current = null;
      runSeq.current++;
      setBusy(null);
      setSyncWaited(0);
      setNotice("已取消远端同步");
      setNoticeTone("warn");
      void refresh();
    } catch {
      if (activeSyncOpId.current === opId) {
        setNoticeTone("warn"); setNotice("取消请求未送达，可再次尝试");
      }
    } finally {
      setSyncCancelPending(false);
    }
  };

  /** 读取某个文件在特定分区的差异 */
  const loadDiff = async (path: string, staged: boolean) => {
    if (projectId == null) return;
    const mine = ++workDiffSeq.current;
    setDiffLoading(true);
    try {
      const d = await api.gitDiff(projectId, path, staged, scope);
      if (mine === workDiffSeq.current) setDiff(d);
    } catch (e) {
      if (mine !== workDiffSeq.current) return;
      setDiff(null);
      setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
    } finally {
      if (mine === workDiffSeq.current) setDiffLoading(false);
    }
  };

  /** 统一执行写操作并在完成后刷新状态与保留/更新展开的差异 */
  const run = async (label: string, fn: () => Promise<string | void>) => {
    if (projectId == null) return;
    const mine = ++runSeq.current;
    setBusy(label);
    setSyncWaited(0);
    setNotice(null);
    setError(null);
    let failure: string | null = null;
    try {
      try {
        const out = await fn();
        if (mine === runSeq.current && out) setNotice(out);
      } catch (e) {
        failure = e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e);
      }
      if (mine !== runSeq.current) return;
      const st = await refresh();
      if (failure !== null) setError(failure);
      if (selected && st) {
        const existsInSection =
          selected.section === "staged"
            ? st.staged.some((e) => e.path === selected.path)
            : selected.section === "unstaged"
              ? st.unstaged.some((e) => e.path === selected.path)
              : st.untracked.some((e) => e.path === selected.path);
        if (!existsInSection) {
          workDiffSeq.current++;
          setSelected(null);
          setDiff(null);
          setDiffLoading(false);
        } else {
          void loadDiff(selected.path, selected.section === "staged");
        }
      }
    } finally {
      if (mine === runSeq.current) setBusy(null);
    }
  };

  const openDiff = async (section: SectionKey, path: string) => {
    if (projectId == null) return;
    if (selected?.section === section && selected?.path === path) {
      workDiffSeq.current++;
      setSelected(null);
      setDiff(null);
      setDiffLoading(false);
      return;
    }
    setSelected({ section, path });
    await loadDiff(path, section === "staged");
  };

  const toggleSection = (s: SectionKey) => setCollapsed((c) => ({ ...c, [s]: !c[s] }));

  // 三段式独立变更数据（彻底废除强行合并，MM 文件在两段各占一行）
  const { stagedRows, unstagedRows, untrackedRows, conflictRows } = useMemo(() => {
    if (!status) {
      return {
        stagedRows: [] as SectionRow[],
        unstagedRows: [] as SectionRow[],
        untrackedRows: [] as SectionRow[],
        conflictRows: [] as GitFileEntry[],
      };
    }
    return {
      stagedRows: sortByName(status.staged, "staged"),
      unstagedRows: sortByName(status.unstaged, "unstaged"),
      untrackedRows: sortByName(status.untracked, "untracked"),
      conflictRows: status.conflicts,
    };
  }, [status]);

  const stagedCount = stagedRows.length;
  const conflictCount = conflictRows.length;
  const dirtyCount = stagedRows.length + unstagedRows.length + untrackedRows.length + conflictRows.length;
  const merging = status?.state === "merging";

  // 变更筛选：总数 >= 8 或用户主动展开/有查询词时显示过滤框
  const showFilterBox = dirtyCount >= 8 || filterOpen || filterQuery.trim().length > 0;
  const normFilter = filterQuery.trim().toLowerCase();
  const filteredStaged = useMemo(
    () => (normFilter ? stagedRows.filter((r) => r.path.toLowerCase().includes(normFilter)) : stagedRows),
    [stagedRows, normFilter],
  );
  const filteredUnstaged = useMemo(
    () => (normFilter ? unstagedRows.filter((r) => r.path.toLowerCase().includes(normFilter)) : unstagedRows),
    [unstagedRows, normFilter],
  );
  const filteredUntracked = useMemo(
    () => (normFilter ? untrackedRows.filter((r) => r.path.toLowerCase().includes(normFilter)) : untrackedRows),
    [untrackedRows, normFilter],
  );

  // 单文件操作
  const stagePaths = (paths: string[]) =>
    void run("stage", async () => {
      if (projectId == null || paths.length === 0) return;
      await api.gitStage(projectId, paths, scope);
    });

  const unstagePaths = (paths: string[]) =>
    void run("unstage", async () => {
      if (projectId == null || paths.length === 0) return;
      await api.gitUnstage(projectId, paths, scope);
    });

  const handleHunkAction = (mode: "stage" | "unstage", patch: string) =>
    void run(mode === "stage" ? "stage-hunk" : "unstage-hunk", async () => {
      if (projectId == null) return;
      if (mode === "stage") await api.gitStageHunk(projectId, patch, scope);
      else await api.gitUnstageHunk(projectId, patch, scope);
    });

  const canCommit = message.trim().length > 0 && (stagedCount > 0 || amend) && !busy;

  const doCommit = () =>
    run("commit", async () => {
      if (projectId == null) return;
      const res = await api.gitCommit(projectId, message.trim(), amend, scope);
      setMessage("");
      setAmend(false);
      void loadHistory(true);
      return `已提交 ${res.sha}`;
    });

  const doCommitAndPush = () =>
    run("commit-push", async () => {
      if (projectId == null) return;
      await api.gitCommit(projectId, message.trim(), amend, scope);
      setMessage("");
      setAmend(false);
      void loadHistory(true);
      const opId = createOpId();
      activeSyncOpId.current = opId;
      try {
        const out = await api.gitSync(projectId, "push", scope, opId);
        return out.output || "已提交并推送";
      } finally {
        if (activeSyncOpId.current === opId) activeSyncOpId.current = null;
      }
    });

  const doDiscard = (p: Extract<Pending, { kind: "discard" }>) =>
    run("discard", async () => {
      if (projectId == null) return;
      await api.gitDiscard(projectId, p.paths, p.untracked, scope, true);
      setPending(null);
      return "已丢弃改动";
    });

  const doDeleteBranch = (name: string) =>
    run("branch", async () => {
      if (projectId == null) return;
      const out = await api.gitBranch(projectId, "delete", name, {}, scope);
      setPending(null);
      void refreshBranches();
      return out.output;
    });

  const doResetSoft = () =>
    run("reset-soft", async () => {
      if (projectId == null) return;
      const res = await api.gitResetSoft(projectId, scope);
      setPending(null);
      if (res.message) {
        setMessage((prev) => (prev.trim() ? `${res.message}\n\n${prev.trim()}` : res.message));
      }
      void loadHistory(true);
      return `已撤销提交 ${res.previous_sha}，改动保留在已暂存区`;
    });

  // 远端同步（带真实可取消 opId）
  const doSync = (action: "fetch" | "pull" | "push") =>
    void run(action, async () => {
      if (projectId == null) return;
      const opId = createOpId();
      activeSyncOpId.current = opId;
      try {
        const res = await api.gitSync(projectId, action, scope, opId);
        if (res.cancelled) {
          setNoticeTone("warn");
          return "已取消同步";
        }
        if (action === "pull" && res.conflict) {
          setView("changes");
          setNoticeTone("warn");
          return `拉取产生 ${res.conflicts?.length ?? 0} 个冲突文件，请在「冲突」区处理后再提交。`;
        }
        setNoticeTone("info");
        return res.output;
      } finally {
        if (activeSyncOpId.current === opId) activeSyncOpId.current = null;
      }
    });

  /** 切换分支 */
  const doCheckout = async (name: string, onDirty?: "stash" | "discard") => {
    if (projectId == null) return;
    setBusy("checkout");
    setError(null);
    setNotice(null);
    try {
      const res = await api.gitBranch(projectId, "checkout", name, { onDirty }, scope);
      if (res.switched === false && res.reason === "dirty") {
        setDirtySwitch({ name, files: res.files ?? [] });
        return;
      }
      setDirtySwitch(null);
      if (res.conflict) {
        setView("changes");
        setNoticeTone("warn");
        setNotice(`已切换到 ${name}，但暂存的改动恢复时产生 ${res.conflicts?.length ?? 0} 个冲突，请在「冲突」区处理。`);
      } else if (res.output) {
        setNoticeTone("info");
        setNotice(res.output);
      }
      closeCommit();
      await refresh();
      void refreshBranches();
      void refreshStashes();
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
    } finally {
      setBusy(null);
    }
  };

  // Stash 操作
  const openStashDialog = (includeUntracked = true) => {
    setStashMessage("");
    setStashIncludeUntracked(includeUntracked);
    setStashDialogOpen(true);
  };

  const doStashPush = () =>
    void run("stash-push", async () => {
      if (projectId == null) return;
      const res = await api.gitStashPush(
        projectId,
        {
          message: stashMessage.trim() || undefined,
          include_untracked: stashIncludeUntracked,
        },
        scope,
      );
      setStashDialogOpen(false);
      setStashMessage("");
      void refreshStashes();
      return res.output;
    });

  const toggleStashDetail = async (index: number) => {
    if (expandedStash === index) {
      setExpandedStash(null);
      return;
    }
    setExpandedStash(index);
    if (stashDetails[index] || projectId == null) return;
    setStashDetailLoading(index);
    try {
      const detail = await api.gitStashShow(projectId, index, scope);
      setStashDetails((prev) => ({ ...prev, [index]: detail }));
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error:\s*/, "") : String(e));
    } finally {
      setStashDetailLoading((cur) => (cur === index ? null : cur));
    }
  };

  const doStashRestore = (op: "apply" | "pop", index: number) =>
    void run(`stash-${op}`, async () => {
      if (projectId == null) return;
      const res =
        op === "apply"
          ? await api.gitStashApply(projectId, index, scope)
          : await api.gitStashPop(projectId, index, scope);
      void refreshStashes();
      if (res.conflict) {
        setView("changes");
        setNoticeTone("warn");
        return `恢复贮藏产生 ${res.conflicts?.length ?? 0} 个冲突文件，请在「变更」视图处理。`;
      }
      setNoticeTone("info");
      return res.output || (op === "pop" ? "已弹出贮藏" : "已应用贮藏");
    });

  const doStashDrop = (index: number) =>
    void run("stash-drop", async () => {
      if (projectId == null) return;
      const res = await api.gitStashDrop(projectId, index, scope);
      setPending(null);
      if (expandedStash === index) setExpandedStash(null);
      void refreshStashes();
      return res.output || "已删除贮藏";
    });
  return {
    fromRepository, cancelSync, run, openDiff, toggleSection, stagedRows, conflictRows, stagedCount, conflictCount,
    dirtyCount, merging, showFilterBox, normFilter, filteredStaged, filteredUnstaged, filteredUntracked,
    stagePaths, unstagePaths, handleHunkAction, canCommit, doCommit, doCommitAndPush, doDiscard, doDeleteBranch,
    doResetSoft, doSync, doCheckout, openStashDialog, doStashPush, toggleStashDetail, doStashRestore, doStashDrop,
  } as const;
}

export { useGitPanelCommands };
