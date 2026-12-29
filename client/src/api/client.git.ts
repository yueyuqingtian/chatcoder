import type { FileChangeOut, FileDiffOut, RevertFilesResult, RevertLockOut, TurnSnapshotOut } from "@chatcoder/shared";
import {
    turnIdsQs, type GitBranchesOut, type GitCommitDetailOut, type GitDiffOut, type GitDiffStatOut,
    type GitLogEntry, type GitRepoOut, type GitScope, type GitStashEntry, type GitStashShowOut, type GitStatusOut,
  } from "./client.timelineTypes";
import { get, post, put } from "./client.transport";
import { gitBody, gitQs } from "./client.queries";

const gitApi = {
  // ── Git（plan-20261017-goal12 项 5）──
  // plan-20261019-git-multirepo：scope 指定操作哪个仓库（相对项目根，空 = 根仓库）与会话（会话工作树优先）
  /** 项目内的全部仓库（根仓库在前），带分支与改动数 */
  gitRepos: (projectId: number, scope: GitScope = {}) =>
    get<GitRepoOut[]>(`/git/repos?${gitQs(projectId, { sessionId: scope.sessionId })}`, scope.signal, scope.freshness, { timeoutMs: 30_000, maxRetries: 1 }),
  /** 汇总全部仓库的状态（路径带仓库前缀），供工具卡按项目展示改动 */
  gitStatusAll: (projectId: number, scope: GitScope = {}) =>
    get<GitStatusOut>(`/git/status-all?${gitQs(projectId, { sessionId: scope.sessionId })}`, scope.signal, scope.freshness, { timeoutMs: 30_000, maxRetries: 1 }),
  /** plan-20261019-toolcard-v2 / plan-fix24-8: 多仓库未提交改动汇总给足 30s 超时并限制重试，避免占满后端 Git 信号量。 */
  gitDiffStat: (projectId: number, scope: GitScope = {}) =>
    get<GitDiffStatOut>(`/git/diff-stat?${gitQs(projectId, { sessionId: scope.sessionId })}`, scope.signal, scope.freshness, { timeoutMs: 30_000, maxRetries: 1 }),
  gitStatus: (projectId: number, scope: GitScope = {}) => get<GitStatusOut>(`/git/status?${gitQs(projectId, scope)}`, scope.signal, scope.freshness),
  gitDiff: (projectId: number, path: string, staged = false, scope: GitScope = {}) =>
    get<GitDiffOut>(`/git/diff?${gitQs(projectId, scope)}&path=${encodeURIComponent(path)}&staged=${staged ? "true" : "false"}`, scope.signal, scope.freshness),
  gitLog: (projectId: number, limit = 40, skip = 0, scope: GitScope = {}) =>
    get<GitLogEntry[]>(`/git/log?${gitQs(projectId, scope)}&limit=${limit}&skip=${skip}`, scope.signal, scope.freshness),
  gitCommitDetail: (projectId: number, sha: string, scope: GitScope = {}) =>
    get<GitCommitDetailOut>(`/git/commit?${gitQs(projectId, scope)}&sha=${encodeURIComponent(sha)}`, scope.signal, scope.freshness),
  gitCommitDiff: (projectId: number, sha: string, path: string, scope: GitScope = {}) =>
    get<GitDiffOut>(`/git/commit/diff?${gitQs(projectId, scope)}&sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(path)}`, scope.signal, scope.freshness),
  gitBranches: (projectId: number, scope: GitScope = {}) => get<GitBranchesOut>(`/git/branches?${gitQs(projectId, scope)}`, scope.signal, scope.freshness),
  gitStage: (projectId: number, paths: string[], scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/stage", { ...gitBody(projectId, scope), paths }),
  gitUnstage: (projectId: number, paths: string[], scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/unstage", { ...gitBody(projectId, scope), paths }),
  gitDiscard: (projectId: number, paths: string[], untracked: string[], scope: GitScope = {}, preserveIndex = false) =>
    post<{ ok: boolean }>("/git/discard", { ...gitBody(projectId, scope), paths, untracked, preserve_index: preserveIndex }),
  gitCommit: (projectId: number, message: string, amend = false, scope: GitScope = {}) =>
    post<{ ok: boolean; sha: string }>("/git/commit", { ...gitBody(projectId, scope), message, amend }),
  // 拉取冲突不抛错：conflict/conflicts/state 交给面板直接进入冲突处理
  gitSync: (projectId: number, action: "fetch" | "pull" | "push", scope: GitScope = {}, opId?: string) =>
    post<{ ok: boolean; output: string; conflict?: boolean; conflicts?: string[]; state?: string; cancelled?: boolean }>(
      "/git/sync", { ...gitBody(projectId, scope), action, op_id: opId || undefined }),
  gitSyncProgress: (opId: string, signal?: AbortSignal) =>
    get<{ phase: string | null; percent: number | null }>(`/git/sync/progress?op_id=${encodeURIComponent(opId)}`, signal),
  gitSyncCancel: (opId: string) =>
    post<{ ok: boolean; cancelled: boolean }>("/git/sync/cancel", { op_id: opId }),
  gitResetSoft: (projectId: number, scope: GitScope = {}) =>
    post<{ ok: boolean; previous_sha: string; message: string }>("/git/reset-soft", gitBody(projectId, scope)),
  gitStageHunk: (projectId: number, patch: string, scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/stage-hunk", { ...gitBody(projectId, scope), patch }),
  gitUnstageHunk: (projectId: number, patch: string, scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/unstage-hunk", { ...gitBody(projectId, scope), patch }),
  gitStashes: (projectId: number, scope: GitScope = {}) =>
    get<GitStashEntry[]>(`/git/stashes?${gitQs(projectId, scope)}`, scope.signal, scope.freshness),
  gitStashShow: (projectId: number, index = 0, scope: GitScope = {}, sha?: string, filesOnly = false) =>
    get<GitStashShowOut>(`/git/stash/show?${gitQs(projectId, scope)}&index=${index}${sha ? `&sha=${encodeURIComponent(sha)}` : ""}${filesOnly ? "&files_only=true" : ""}`, scope.signal, scope.freshness),
  gitStashDiff: (projectId: number, index: number, sha: string, path: string, scope: GitScope = {}) =>
    get<GitDiffOut>(`/git/stash/show?${gitQs(projectId, scope)}&index=${index}&sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(path)}`, scope.signal, scope.freshness),
  gitStashPush: (projectId: number, opts: { message?: string; include_untracked?: boolean; paths?: string[] } = {}, scope: GitScope = {}) =>
    post<{ ok: boolean; output: string }>("/git/stash/push", { ...gitBody(projectId, scope), ...opts }),
  gitStashApply: (projectId: number, index = 0, scope: GitScope = {}) =>
    post<{ ok: boolean; output: string; conflict?: boolean; conflicts?: string[]; state?: string }>(
      "/git/stash/apply", { ...gitBody(projectId, scope), index }),
  gitStashPop: (projectId: number, index = 0, scope: GitScope = {}) =>
    post<{ ok: boolean; output: string; conflict?: boolean; conflicts?: string[]; state?: string }>(
      "/git/stash/pop", { ...gitBody(projectId, scope), index }),
  gitStashDrop: (projectId: number, index = 0, scope: GitScope = {}) =>
    post<{ ok: boolean; output: string }>("/git/stash/drop", { ...gitBody(projectId, scope), index }),
  // 切换分支时可能返回 switched=false + reason=dirty：界面据此让用户选择暂存或放弃改动
  gitBranch: (projectId: number, action: "checkout" | "create" | "delete", name: string,
    opts: { base?: string; force?: boolean; onDirty?: "stash" | "discard" } = {}, scope: GitScope = {}) =>
    post<{
      ok: boolean; output: string;
      switched?: boolean; stashed?: boolean; created?: boolean; deleted?: boolean;
      reason?: "dirty"; files?: string[];
      conflict?: boolean; conflicts?: string[]; state?: string;
    }>("/git/branch", {
      ...gitBody(projectId, scope), action, name,
      base: opts.base, force: opts.force, on_dirty: opts.onDirty,
    }),
  gitResolve: (projectId: number, path: string, side: "ours" | "theirs", scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/resolve", { ...gitBody(projectId, scope), path, side }),
  gitMergeAbort: (projectId: number, scope: GitScope = {}) =>
    post<{ ok: boolean }>("/git/merge/abort", gitBody(projectId, scope)),
  getTurnSnapshot: (turnId: number) => get<TurnSnapshotOut>(`/turns/${turnId}/snapshot`),

  // ── 变更审核（v11）──
  /** plan-20261026-round-changes: extraTurnIds 只传额外轮（续跑轮），不传即单轮口径。
   *  整轮清单在同一文件上取「组内首条写前 / 末条写后」，卡片据此只展示一张。 */
  getTurnChanges: (turnId: number, extraTurnIds?: readonly number[], signal?: AbortSignal) => {
    const qs = turnIdsQs(extraTurnIds);
    return get<FileChangeOut[]>("/turns/" + turnId + "/changes" + (qs ? "?" + qs : ""), signal);
  },
  /** plan-89-387: 传 callKey 取「这一次编辑」的变更（同轮多次编辑各自独立）；不传为整轮累积。
   *  plan-20261026-round-changes: extraTurnIds 传整组续跑轮，取整组累积 diff。 */
  getFileDiff: (turnId: number, path: string, callKey?: string, extraTurnIds?: readonly number[], fullFile = false) => {
    const qs = turnIdsQs(extraTurnIds);
    return get<FileDiffOut>(
      `/turns/${turnId}/changes/diff?path=${encodeURIComponent(path)}`
      + `${callKey ? `&call_key=${encodeURIComponent(callKey)}` : ""}${qs ? `&${qs}` : ""}${fullFile ? "&full_file=true" : ""}`,
    );
  },
  reviewFiles: (turnId: number, paths: string[], reviewed: boolean) =>
    put<{ ok: boolean; updated: number }>(`/turns/${turnId}/reviews`, { paths, reviewed }),
  /** plan-20261018-turn-changes: 仅撤销该轮的文件改动（不删消息、不改 turn 状态）。
   *  后端会强校验「更新的轮次必须先撤销」，乱序请求返回 409 order_violation。
   *  plan-20261026-round-changes: extraTurnIds 传整组续跑轮，后端一次把整组恢复到组首写前内容。 */
  revertTurnFiles: (turnId: number, allowPartial = false, extraTurnIds?: readonly number[]) => {
    const qs = turnIdsQs(extraTurnIds);
    return post<RevertFilesResult>(
      `/turns/${turnId}/revert_files?allow_partial=${allowPartial ? "true" : "false"}${qs ? `&${qs}` : ""}`,
    );
  },
  /** plan-20261018-turn-changes: 撤销顺序锁——该会话当前唯一可撤销的轮次。 */
  getRevertLock: (sessionId: number) =>
    get<RevertLockOut>(`/turns/sessions/${sessionId}/revert_lock`),
};

export { gitApi };
