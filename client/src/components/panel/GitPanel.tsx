/** Git 面板：右侧面板里的常规 Git 操作。
 *
 * 四个视图：
 *  - 「更改」：冲突（置顶）→ 已暂存的更改 → 更改 → 未跟踪 → 固定提交卡；
 *  - 「历史」：提交列表（分支 / 标签装饰）→ 吸顶导航与单个提交的文件差异；
 *  - 「分支」：本地 / 远程分支切换、创建与删除；
 *  - 「贮藏」：新建贮藏、展开文件统计、应用 / 弹出 / 删除贮藏。
 *
 * 严格绑定入参 `sessionId` 对应的会话桶与 `GitScope`（repo + sessionId），
 * 多会话保活切换时互不串流。 */
import { api } from "../../api/client";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button, Checkbox, Collapse, Dialog, Empty, FormDialog, IconButton, Input, Menu, Segmented, Textarea, Tooltip } from "../ui";
import {
    IconAlertTriangle, IconArchive, IconArrowDown, IconArrowUp, IconCheck, IconChevronDown, IconDownload,
    IconExternalLink, IconGitBranch, IconGlobe, IconLayers, IconMoreHorizontal, IconRefresh, IconRotateCcw,
    IconSearch, IconSpinner, IconX,
  } from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import { SYNC_LABELS, splitPath, type GitPanelInput } from "./GitPanel.shared";
import { useGitPanelBranches } from "./GitPanel.Branches";

export function GitPanel(viewProps: GitPanelInput) {
  const fromBranches = useGitPanelBranches(viewProps);
  const { branchesView, stashView } = fromBranches;
  const { repoPopover, branchPopover, historyView } = fromBranches.fromHistory;
  const { syncDisabled, syncHint, syncing, aheadCount, branchName, currentRepoName, renderSection } = fromBranches.fromHistory.fromChanges;
  const {
    cancelSync, run, stagedRows, conflictRows, stagedCount, conflictCount, dirtyCount, merging, showFilterBox,
    normFilter, filteredStaged, filteredUnstaged, filteredUntracked, canCommit, doCommit, doCommitAndPush,
    doSync, openStashDialog,
  } = fromBranches.fromHistory.fromChanges.fromCommands;
  const {
    projectId, status, repos, repoOpen, setRepoOpen, repoBtnRef, scope, error, setError, loading, busy, syncWaited,
    syncCancelPending, syncProgress, activeSyncOpId, notice, setNotice, noticeTone, setNoticeTone, filterOpen,
    setFilterOpen, filterQuery, setFilterQuery, message, setMessage, amend, setAmend, branchOpen, setBranchOpen,
    branchBtnRef, setPending,
    view, setView, stashes,
    openInFilesPanel, refresh, refreshStashes, refreshBranches,
    fetchRepos, effectiveSessionId, loadHistory,
  } = fromBranches.fromHistory.fromChanges.fromCommands.fromRepository;

  if (projectId == null) {
    return (
      <div className="gp-panel">
        <Empty size="sm" mood="calm" title="先选择一个项目" />
      </div>
    );
  }

  return (
    <div className="gp-panel">
      {/* 顶栏：仓库（多仓库时）+ 分支 + 远端同步 */}
      <div className="gp-head">
        <div className="gp-head-scope">
          {repos.length > 1 && (
            <div className="gp-repo-wrap">
              <Tooltip content={`当前仓库：${currentRepoName}`} side="bottom">
                <Button
                  ref={repoBtnRef}
                  variant="ghost"
                  size="sm"
                  className={`gp-repo-btn${repoOpen ? " is-open" : ""}`}
                  aria-haspopup="menu"
                  aria-expanded={repoOpen}
                  aria-label={`切换仓库，当前 ${currentRepoName}`}
                  onClick={() => {
                    const next = !repoOpen;
                    setRepoOpen(next);
                    if (next) void fetchRepos();
                  }}
                >
                  <IconLayers size={13} />
                  <span className="gp-repo-name">{currentRepoName}</span>
                  <IconChevronDown size={11} />
                </Button>
              </Tooltip>
              {repoPopover}
            </div>
          )}
          <div className="gp-branch-wrap">
            <Tooltip content={`当前分支：${branchName}`} side="bottom">
              <Button
                ref={branchBtnRef}
                variant="ghost"
                size="sm"
                className={`gp-branch-btn${branchOpen ? " is-open" : ""}`}
                aria-haspopup="menu"
                aria-expanded={branchOpen}
                onClick={() => setBranchOpen((v) => !v)}
              >
                <IconGitBranch size={13} />
                <span className="gp-branch-label">{branchName}</span>
                <IconChevronDown size={11} />
              </Button>
            </Tooltip>
            {status && (status.ahead > 0 || status.behind > 0) && (
              <Tooltip content={`领先 ${status.ahead} · 落后 ${status.behind}`} side="bottom">
                <span className="gp-sync-chip">
                  {status.ahead > 0 && <span className="gp-up"><IconArrowUp size={10} />{status.ahead}</span>}
                  {status.behind > 0 && <span className="gp-down"><IconArrowDown size={10} />{status.behind}</span>}
                </span>
              </Tooltip>
            )}
            {branchPopover}
          </div>
        </div>
        <div className="gp-head-ops">
          <Tooltip content={syncHint("抓取远端更新（不合并到本地）")} side="bottom">
            <IconButton
              size="sm"
              icon={<IconGlobe size={14} />}
              aria-label="抓取远端更新"
              loading={busy === "fetch"}
              disabled={syncDisabled}
              onClick={() => doSync("fetch")}
            />
          </Tooltip>
          <Tooltip content={syncHint((status?.behind ?? 0) > 0 ? `拉取并合并 ${status?.behind} 个远端提交` : "拉取并合并远端更新")} side="bottom">
            <IconButton
              size="sm"
              icon={<IconDownload size={14} />}
              aria-label="拉取并合并远端更新"
              loading={busy === "pull"}
              disabled={syncDisabled}
              onClick={() => doSync("pull")}
            />
          </Tooltip>
          <Tooltip content={syncHint(aheadCount > 0 ? `推送 ${aheadCount} 个提交到远端` : "没有待推送的提交")} side="bottom">
            <span className="gp-push-wrap">
              <IconButton
                size="sm"
                icon={<IconArrowUp size={14} />}
                aria-label="推送当前分支"
                loading={busy === "push"}
                disabled={syncDisabled || aheadCount === 0}
                onClick={() => doSync("push")}
              />
              {aheadCount > 0 && <span className="gp-push-badge" aria-hidden>{aheadCount}</span>}
            </span>
          </Tooltip>
          <Tooltip content="重新读取仓库状态" side="bottom">
            <IconButton
              size="sm"
              icon={<IconRefresh size={14} />}
              aria-label="刷新状态"
              disabled={loading}
              onClick={() => {
                void refresh(true);
                void refreshStashes(true);
                void fetchRepos(true);
                if (view === "branches" || branchOpen) void refreshBranches(true);
                if (view === "history") void loadHistory(true, true);
                window.dispatchEvent(new CustomEvent("chatcoder:git-reload", {
                  detail: { projectId, sessionId: effectiveSessionId },
                }));
              }}
            />
          </Tooltip>
        </div>
      </div>

      {/* 远端同步进度条（可真实取消后端子进程） */}
      <Collapse open={syncing}>
        <div className="gp-sync-bar" role="status" aria-live="polite">
          <span className="gp-sync-spin" aria-hidden><IconSpinner size={12} /></span>
          <span className="gp-sync-text">
            {SYNC_LABELS[busy ?? ""] ?? "正在同步"} · {({
              connecting: "正在连接", counting: "正在统计对象", compressing: "正在压缩对象",
              receiving: "正在接收对象", writing: "正在发送对象", resolving: "正在处理差异", cancelled: "正在取消",
            } as Record<string, string>)[syncProgress.phase ?? "connecting"] ?? "正在连接"}
            {syncProgress.percent != null && ` ${syncProgress.percent}%`} · {syncWaited}s
          </span>
          <Button variant="ghost" size="xs" className="gp-sync-cancel" loading={syncCancelPending}
            disabled={!activeSyncOpId.current || syncCancelPending} onClick={() => void cancelSync()}>
            取消
          </Button>
        </div>
      </Collapse>

      {/* 四段视图切换 + 变更筛选入口 */}
      <div className="gp-views">
        <Segmented
          value={view}
          onChange={setView}
          size="sm"
          block
          aria-label="Git 视图"
          options={[
            { value: "changes", label: "更改", count: dirtyCount > 0 ? dirtyCount : undefined },
            { value: "history", label: "历史" },
            { value: "branches", label: "分支" },
            { value: "stash", label: "贮藏", count: stashes.length > 0 ? stashes.length : undefined },
          ]}
        />
        {view === "changes" && dirtyCount > 0 && dirtyCount < 8 && (
          <Tooltip content={filterOpen ? "收起筛选" : "筛选变更文件"} side="bottom">
            <IconButton
              size="xs"
              active={filterOpen || filterQuery.trim().length > 0}
              icon={<IconSearch size={13} />}
              aria-label="筛选变更文件"
              onClick={() => {
                setFilterOpen((v) => {
                  if (v) setFilterQuery("");
                  return !v;
                });
              }}
            />
          </Tooltip>
        )}
      </div>

      {/* 全局提示条 */}
      <Collapse open={!!(notice || error)} lazy>
        {() => (
          <div className={`gp-notice${error ? " is-error" : noticeTone === "warn" ? " is-warn" : ""}`} role={error ? "alert" : "status"}>
            <span className="gp-notice-text">{error ?? notice}</span>
            <IconButton
              size="xs"
              icon={<IconX size={12} />}
              aria-label="关闭提示"
              onClick={() => {
                setNotice(null);
                setError(null);
                setNoticeTone("info");
              }}
            />
          </div>
        )}
      </Collapse>

      {view === "history" && historyView}
      {view === "branches" && branchesView}
      {view === "stash" && stashView}

      {view === "changes" && !status && !error && <div className="gp-loading">正在读取仓库状态…</div>}
      {view === "changes" && !status && error && (
        <div className="gp-empty-wrap">
          <Empty size="sm" mood="think" title="无法使用 Git" desc={error} />
        </div>
      )}

      {view === "changes" && status && (
        <>
          <Collapse open={showFilterBox} lazy>
            {() => (
              <div className="gp-filter-bar">
                <Input
                  size="sm"
                  clearable
                  prefix={<IconSearch size={13} />}
                  placeholder={`筛选变更文件（${dirtyCount}）…`}
                  aria-label="筛选变更文件"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                />
              </div>
            )}
          </Collapse>

          <div className="gp-body">
            {/* 合并进行中 & 冲突区置顶 */}
            <Collapse open={merging} lazy>
              {() => (
                <div className="gp-merge-banner">
                  <IconAlertTriangle size={14} />
                  <span className="gp-merge-text">
                    {conflictCount > 0 ? `合并进行中，${conflictCount} 个文件有冲突` : "合并进行中，冲突已全部解决，可提交完成合并"}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy != null}
                    onClick={() =>
                      void run("abort", async () => {
                        await api.gitMergeAbort(projectId, scope);
                        return "已中止合并";
                      })
                    }
                  >
                    中止合并
                  </Button>
                </div>
              )}
            </Collapse>

            <Collapse open={conflictCount > 0} lazy>
              {() => (
                <div className="gp-conflict-box">
                  <div className="gp-conflict-help">冲突文件需先选择保留哪一边，处理完再一起提交。</div>
                  <div className="gp-conflict-actions">
                    {conflictRows.map((c) => {
                      const { name } = splitPath(c.path);
                      return (
                        <div key={`cf-${c.path}`} className="gp-conflict-row">
                          <Tooltip content={c.path} side="top">
                            <span className="gp-conflict-name">
                              <span className="gp-file-ic"><FileIcon name={name} size={14} /></span>
                              <span className="gp-mono-ellipsis">{c.path}</span>
                            </span>
                          </Tooltip>
                          <div className="gp-conflict-ops">
                            <Tooltip content="在文件面板中打开" side="top">
                              <IconButton
                                size="xs"
                                icon={<IconExternalLink size={12} />}
                                aria-label={`在文件面板中打开 ${name}`}
                                onClick={() => openInFilesPanel(c.path)}
                              />
                            </Tooltip>
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={busy != null}
                              onClick={() =>
                                void run("resolve", async () => {
                                  await api.gitResolve(projectId, c.path, "ours", scope);
                                })
                              }
                            >
                              采用我方
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={busy != null}
                              onClick={() =>
                                void run("resolve", async () => {
                                  await api.gitResolve(projectId, c.path, "theirs", scope);
                                })
                              }
                            >
                              采用对方
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </Collapse>

            {/* 三段式分区：已暂存的更改 / 更改 / 未跟踪 */}
            {renderSection({ key: "staged", title: "已暂存的更改", rows: filteredStaged })}
            {renderSection({ key: "unstaged", title: "更改", rows: filteredUnstaged })}
            {renderSection({ key: "untracked", title: "未跟踪", rows: filteredUntracked })}

            {normFilter &&
              filteredStaged.length === 0 &&
              filteredUnstaged.length === 0 &&
              filteredUntracked.length === 0 &&
              dirtyCount > 0 && (
                <div className="gp-filter-empty">
                  <span>没有匹配「{filterQuery.trim()}」的变更文件</span>
                  <Button variant="ghost" size="xs" onClick={() => setFilterQuery("")}>清除筛选</Button>
                </div>
              )}

            {status.clean && !merging && (
              <div className="gp-clean">
                <IconCheck size={16} />
                <span>工作区干净，没有未提交的改动</span>
              </div>
            )}
          </div>

          {/* 固定在底部的提交区 */}
          <div className="gp-commit">
            <Textarea
              className="gp-commit-input"
              rows={2}
              value={message}
              placeholder={stagedCount > 0 || amend ? "填写提交信息（Ctrl+Enter 提交）" : "先暂存要提交的文件"}
              aria-label="提交信息"
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canCommit) {
                  e.preventDefault();
                  void doCommit();
                }
              }}
            />
            <div className="gp-commit-guidance">
              <Button size="xs" variant="ghost" disabled={busy != null || !!message.trim() || stagedCount === 0}
                onClick={() => setMessage(stagedRows.length === 1 ? `更新 ${stagedRows[0].path}` : `更新 ${stagedCount} 个文件`)}>
                填入提交说明
              </Button>
              <span className={message.split("\n")[0].length > 72 ? "is-long" : undefined}>
                首行 {message.split("\n")[0].length} / 72
              </span>
            </div>
            <div className="gp-commit-foot">
              <Tooltip content="把这次改动并入上一次提交，不新增提交记录" side="top">
                <span className="gp-amend-wrap">
                  <Checkbox
                    className="gp-amend"
                    label="修改上次提交"
                    checked={amend}
                    onChange={setAmend}
                    disabled={busy != null}
                  />
                </span>
              </Tooltip>
              <div className="gp-commit-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canCommit}
                  loading={busy === "commit"}
                  onClick={() => void doCommit()}
                >
                  提交{stagedCount > 0 ? `（${stagedCount}）` : ""}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!canCommit}
                  loading={busy === "commit-push"}
                  onClick={() => void doCommitAndPush()}
                >
                  提交并推送
                </Button>
                <Menu
                  align="end"
                  side="top"
                  trigger={
                    <IconButton
                      size="sm"
                      icon={<IconMoreHorizontal size={14} />}
                      aria-label="更多提交操作"
                      disabled={busy != null}
                    />
                  }
                  entries={[
                    {
                      key: "reset-soft",
                      label: "撤销上次提交 (Soft Reset)…",
                      icon: <IconRotateCcw size={13} />,
                      onSelect: () => setPending({ kind: "reset-soft" }),
                    },
                    {
                      key: "stash-now",
                      label: "贮藏当前改动…",
                      icon: <IconArchive size={13} />,
                      disabled: status.clean,
                      onSelect: () => openStashDialog(true),
                    },
                  ]}
                />
              </div>
            </div>
          </div>
        </>
      )}

      <GitPrompts commands={fromBranches.fromHistory.fromChanges.fromCommands}/>
    </div>
  );
}

/** 两种视图共用相同的危险操作确认与受控表单，不允许插件绕过弹窗。 */
export function GitPrompts({commands}:{commands:ReturnType<typeof import("./GitPanel.Commands").useGitPanelCommands>}) {
  const {run,doDiscard,doDeleteBranch,doResetSoft,doCheckout,doStashPush,doStashDrop}=commands;
  const {projectId,status,scope,busy,refreshBranches,newBranchOpen,setNewBranchOpen,newBranch,setNewBranch,
    pending,setPending,dirtySwitch,setDirtySwitch,stashDialogOpen,setStashDialogOpen,stashMessage,setStashMessage,
    stashIncludeUntracked,setStashIncludeUntracked}=commands.fromRepository;
  if(projectId==null)return null;
  return <>
      {/* 切换分支被本地改动阻止 */}
      <Dialog
        open={dirtySwitch != null}
        onClose={() => setDirtySwitch(null)}
        title="本地改动阻止切换分支"
        subtitle={dirtySwitch ? `切换到「${dirtySwitch.name}」前，需要先处理下列未提交的改动` : undefined}
        width={460}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDirtySwitch(null)}>取消</Button>
            <Button
              variant="danger-ghost"
              disabled={busy != null}
              onClick={() => dirtySwitch && void doCheckout(dirtySwitch.name, "discard")}
            >
              放弃改动并切换
            </Button>
            <Button
              variant="primary"
              loading={busy === "checkout"}
              disabled={busy != null}
              onClick={() => dirtySwitch && void doCheckout(dirtySwitch.name, "stash")}
            >
              暂存改动并切换
            </Button>
          </>
        }
      >
        <div className="gp-dirty">
          <p className="gp-dirty-hint">
            「暂存改动并切换」会在切换后自动恢复这些改动；「放弃改动」会永久丢弃它们，无法恢复。
          </p>
          <ul className="gp-dirty-list">
            {(dirtySwitch?.files ?? []).slice(0, 8).map((f) => (
              <li key={f}><code>{f}</code></li>
            ))}
          </ul>
          {(dirtySwitch?.files.length ?? 0) > 8 && (
            <p className="gp-dirty-more">还有 {dirtySwitch!.files.length - 8} 个文件未列出</p>
          )}
        </div>
      </Dialog>

      {/* 新建分支 */}
      <FormDialog
        open={newBranchOpen}
        onClose={() => setNewBranchOpen(false)}
        title="新建分支"
        subtitle="从当前提交创建并切换到新分支"
        submitLabel="创建并切换"
        submitDisabled={!newBranch.trim() || busy != null}
        onSubmit={() => {
          const name = newBranch.trim();
          setNewBranchOpen(false);
          void run("branch", async () => {
            const out = (await api.gitBranch(projectId, "create", name, {}, scope)).output;
            void refreshBranches();
            return out;
          });
        }}
        width={420}
      >
        <Input
          value={newBranch}
          placeholder="如：feat/login"
          aria-label="新分支名称"
          onChange={(e) => setNewBranch(e.target.value)}
          autoFocus
        />
      </FormDialog>

      {/* 新建贮藏 */}
      <FormDialog
        open={stashDialogOpen}
        onClose={() => setStashDialogOpen(false)}
        title="新建贮藏"
        subtitle="将当前工作区改动存入贮藏栈，使工作区恢复干净"
        submitLabel="贮藏"
        submitDisabled={busy != null || !status || status.clean}
        onSubmit={doStashPush}
        width={420}
      >
        <div className="gp-stash-form">
          <Input
            value={stashMessage}
            placeholder="可选：贮藏说明（如 WIP 登录校验）"
            aria-label="贮藏说明"
            onChange={(e) => setStashMessage(e.target.value)}
            autoFocus
          />
          <Checkbox
            label="包含未跟踪文件"
            checked={stashIncludeUntracked}
            onChange={setStashIncludeUntracked}
          />
        </div>
      </FormDialog>

      {/* 丢弃改动 / 删除未跟踪 */}
      <ConfirmDialog
        open={pending?.kind === "discard"}
        title={pending?.kind === "discard" && pending.paths.length === 0 ? "删除未跟踪文件" : "丢弃改动"}
        message={
          pending?.kind === "discard"
            ? pending.paths.length === 0
              ? `将永久删除未跟踪文件「${pending.label}」，且无法恢复。确定继续吗？`
              : `将丢弃「${pending.label}」的工作区改动，保留已暂存的版本。确定继续吗？`
            : ""
        }
        confirmLabel={pending?.kind === "discard" && pending.paths.length === 0 ? "删除" : "丢弃"}
        danger
        busy={busy === "discard"}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending?.kind === "discard") void doDiscard(pending);
        }}
      />

      {/* 删除分支 */}
      <ConfirmDialog
        open={pending?.kind === "delete-branch"}
        title="删除分支"
        message={
          pending?.kind === "delete-branch"
            ? `将删除本地分支「${pending.name}」。只有已合并的分支会被删除，否则 git 会拒绝。`
            : ""
        }
        confirmLabel="删除"
        danger
        busy={busy === "branch"}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending?.kind === "delete-branch") void doDeleteBranch(pending.name);
        }}
      />

      {/* 撤销上次提交（Soft Reset） */}
      <ConfirmDialog
        open={pending?.kind === "reset-soft"}
        title="撤销上次提交"
        message="将执行 git reset --soft HEAD~1：回退最近一次提交记录，所有改动保留在「已暂存的更改」中，旧提交说明会回填到输入框。确定继续吗？"
        confirmLabel="撤销提交"
        busy={busy === "reset-soft"}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          void doResetSoft();
        }}
      />

      {/* 删除贮藏 */}
      <ConfirmDialog
        open={pending?.kind === "stash-drop"}
        title="删除贮藏"
        message={
          pending?.kind === "stash-drop"
            ? `将永久删除贮藏「${pending.refName}：${pending.message}」，且无法恢复。确定继续吗？`
            : ""
        }
        confirmLabel="删除"
        danger
        busy={busy === "stash-drop"}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending?.kind === "stash-drop") void doStashDrop(pending.index);
        }}
      />
  </>;
}
