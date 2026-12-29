import { useMemo } from "react";
import { Button, Empty, IconButton, Popover, Tooltip } from "../ui";
import { IconArrowLeft, IconCheck, IconCopy, IconPlus, IconTrash } from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import { DiffView, STATE_LABEL, commitBodyOf, fmtDate, relTime, splitPath, stateLetter, type GitPanelInput } from "./GitPanel.shared";
import { useGitPanelChanges } from "./GitPanel.Changes";

function useGitPanelHistory(viewProps: GitPanelInput) {
  const fromChanges = useGitPanelChanges(viewProps);
  const { doCheckout } = fromChanges.fromCommands;
  const {
    repos, repoOpen, setRepoOpen, repo, repoBtnRef, busy, setNotice, setNoticeTone, branches, branchFilter,
    branchOpen, setBranchOpen, setNewBranchOpen, setNewBranch, branchBtnRef, setPending, history, historyLoading,
    historyMore, openSha, commit, commitLoading, commitFile, commitDiff, commitDiffLoading, loadHistory,
    closeCommit, openCommit, openCommitFile, chooseRepo,
  } = fromChanges.fromCommands.fromRepository;

  /** 仓库下拉 */
  const repoPopover = (
    <Popover
      open={repoOpen}
      onClose={() => setRepoOpen(false)}
      placement="bottom-start"
      className="gp-repo-pop"
      ignoreRefs={[repoBtnRef]}
      role="menu"
      aria-label="切换仓库"
    >
      <div className="gp-repo-scroll">
        {repos.map((r) => (
          <button
            key={r.rel || "root"}
            type="button"
            role="menuitemradio"
            aria-checked={r.rel === repo}
            className={`gp-repo-item${r.rel === repo ? " is-current" : ""}`}
            onClick={() => chooseRepo(r.rel)}
          >
            <span className="gp-repo-item-main">
              <Tooltip content={r.rel ? `${r.name} (${r.rel})` : r.name} side="left">
                <span className="gp-repo-item-name">
                  {r.rel === repo && <IconCheck size={12} />}
                  <span>{r.name}</span>
                </span>
              </Tooltip>
              {r.rel && r.rel !== r.name && <span className="gp-repo-item-path">{r.rel}</span>}
            </span>
            <span className="gp-repo-item-side">
              <span className="gp-repo-item-branch">{r.detached ? "游离 HEAD" : r.branch ?? "—"}</span>
              <span className={`gp-repo-item-changes${r.changes > 0 ? "" : " is-clean"}`}>
                {r.changes > 0 ? `${r.changes} 个改动` : "无改动"}
              </span>
            </span>
          </button>
        ))}
      </div>
      <div className="gp-repo-sep">切换后，变更、历史、分支与提交都作用于所选仓库</div>
    </Popover>
  );

  /** 顶栏快速分支下拉 */
  const branchPopover = (
    <Popover
      open={branchOpen}
      onClose={() => setBranchOpen(false)}
      placement="bottom-start"
      className="gp-branch-pop"
      ignoreRefs={[branchBtnRef]}
      role="menu"
      aria-label="分支"
    >
      <div className="gp-branch-scroll">
        {(branches?.local ?? []).map((b) => (
          <div key={b.name} className={`gp-branch-item${b.current ? " is-current" : ""}`}>
            <Tooltip content={b.name} side="top">
              <button
                type="button"
                className="gp-branch-pick"
                role="menuitem"
                disabled={b.current || busy != null}
                onClick={() => {
                  setBranchOpen(false);
                  void doCheckout(b.name);
                }}
              >
                <span className="gp-branch-name">{b.name}</span>
                {b.current && <IconCheck size={13} />}
              </button>
            </Tooltip>
            {!b.current && (
              <Tooltip content="删除分支" side="left">
                <IconButton
                  size="xs"
                  icon={<IconTrash size={12} />}
                  aria-label={`删除分支 ${b.name}`}
                  tone="danger"
                  onClick={() => {
                    setBranchOpen(false);
                    setPending({ kind: "delete-branch", name: b.name });
                  }}
                />
              </Tooltip>
            )}
          </div>
        ))}
        {branches && branches.remote.length > 0 && (
          <>
            <div className="gp-branch-sep">远程分支</div>
            {branches.remote.slice(0, 40).map((b) => (
              <Tooltip key={b.name} content={b.name} side="top">
                <button
                  type="button"
                  className="gp-branch-pick is-remote"
                  role="menuitem"
                  disabled={busy != null}
                  onClick={() => {
                    setBranchOpen(false);
                    void doCheckout(b.name);
                  }}
                >
                  <span className="gp-branch-name">{b.name}</span>
                </button>
              </Tooltip>
            ))}
          </>
        )}
      </div>
      <div className="gp-branch-foot">
        <Button
          variant="ghost"
          size="sm"
          block
          icon={<IconPlus size={13} />}
          className="gp-branch-new-btn"
          onClick={() => {
            setBranchOpen(false);
            setNewBranch("");
            setNewBranchOpen(true);
          }}
        >
          新建分支
        </Button>
      </div>
    </Popover>
  );

  /** 历史视图 */
  const historyView = (
    <div className="gp-history">
      {openSha ? (
        <div className="gp-cv">
          <div className="gp-cv-nav">
            <Button variant="ghost" size="sm" icon={<IconArrowLeft size={13} />} onClick={closeCommit}>
              返回历史
            </Button>
          </div>
          {commitLoading && <div className="gp-diff-note">读取提交…</div>}
          {commit && (
            <div className="gp-cv-content">
              <div className="gp-cv-subject">{commit.subject}</div>
              <div className="gp-cv-meta">
                <span className="gp-hist-sha">{commit.short}</span>
                <span>{commit.author}</span>
                <time dateTime={commit.date}>{fmtDate(commit.date)}</time>
                <Button
                  variant="ghost"
                  size="xs"
                  icon={<IconCopy size={12} />}
                  onClick={() => {
                    void navigator.clipboard?.writeText(commit.sha);
                    setNoticeTone("info");
                    setNotice(`已复制提交哈希 ${commit.short}`);
                  }}
                >
                  复制完整 ID
                </Button>
              </div>
              {commitBodyOf(commit.message) && (
                <pre className="gp-cv-body">{commitBodyOf(commit.message)}</pre>
              )}
              <div className="gp-cv-stat">
                {commit.merge ? (
                  "合并提交：不展示文件变更（与 git log 默认行为一致）"
                ) : (
                  <>
                    {commit.files.length} 个文件 · <span className="gp-up">+{commit.additions}</span>{" "}
                    <span className="gp-down">−{commit.deletions}</span>
                  </>
                )}
              </div>
              {commit.files.length > 0 && (
                <ul className="gp-cv-files">
                  {commit.files.map((f) => {
                    const { dir, name } = splitPath(f.path);
                    const active = commitFile === f.path;
                    const letter = stateLetter(f.code);
                    return (
                      <li key={f.path}>
                        <Tooltip content={f.path} side="top">
                          <button
                            type="button"
                            className={`gp-row-main gp-cv-file${active ? " is-active" : ""}`}
                            onClick={() => void openCommitFile(f.path)}
                          >
                            <span className="gp-file-ic"><FileIcon name={name} size={15} /></span>
                            <span className="gp-name">{name}</span>
                            {dir && <span className="gp-dir">{dir}</span>}
                            <Tooltip content={STATE_LABEL[f.code] ?? f.code} side="top">
                              <span className={`gp-state is-${letter.toLowerCase()}`} aria-label={STATE_LABEL[f.code] ?? f.code}>
                                {letter}
                              </span>
                            </Tooltip>
                            <span className="gp-cv-count">
                              {f.additions == null ? (
                                "二进制"
                              ) : (
                                <>
                                  <span className="gp-up">+{f.additions}</span>{" "}
                                  <span className="gp-down">−{f.deletions}</span>
                                </>
                              )}
                            </span>
                          </button>
                        </Tooltip>
                      </li>
                    );
                  })}
                </ul>
              )}
              {commitFile &&
                (commitDiffLoading ? (
                  <div className="gp-diff-note">读取差异…</div>
                ) : (
                  commitDiff && <DiffView diff={commitDiff} path={commitFile} />
                ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {history.length === 0 && !historyLoading && (
            <div className="gp-empty-wrap"><Empty size="sm" mood="calm" title="还没有提交记录" /></div>
          )}
          <ol className="gp-hist-list">
            {history.map((c) => (
              <li key={c.sha}>
                <button type="button" className="gp-hist-row" onClick={() => void openCommit(c.sha)}>
                  <span className={`gp-hist-dot${c.refs.some((r) => r.kind === "head") ? " is-head" : ""}`} aria-hidden />
                  <span className="gp-hist-main">
                    <Tooltip content={c.subject} side="top">
                      <span className="gp-hist-subject">{c.subject}</span>
                    </Tooltip>
                    <span className="gp-hist-meta">
                      {c.refs.map((r) => (
                        <Tooltip key={`${r.kind}-${r.name}`} content={r.name} side="top">
                          <span className={`gp-ref is-${r.kind}`}>{r.name}</span>
                        </Tooltip>
                      ))}
                      <span className="gp-hist-sha">{c.short}</span>
                      <Tooltip content={c.author} side="top"><span className="gp-hist-who">{c.author}</span></Tooltip>
                      <Tooltip content={fmtDate(c.date)} side="top">
                        <span className="gp-hist-when">{relTime(c.date)}</span>
                      </Tooltip>
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
          {historyLoading && <div className="gp-diff-note">读取历史…</div>}
          {historyMore && !historyLoading && (
            <Button variant="ghost" size="sm" block onClick={() => void loadHistory(false)}>
              加载更多
            </Button>
          )}
        </>
      )}
    </div>
  );

  /** 分支视图 */
  const bfQuery = branchFilter.trim().toLowerCase();
  const localBranches = useMemo(
    () => (branches?.local ?? []).filter((b) => !bfQuery || b.name.toLowerCase().includes(bfQuery)),
    [branches, bfQuery],
  );
  return { fromChanges, repoPopover, branchPopover, historyView, bfQuery, localBranches } as const;
}

export { useGitPanelHistory };
