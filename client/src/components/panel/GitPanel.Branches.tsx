import { useMemo } from "react";
import { Badge, Button, Collapse, Empty, IconButton, Input, Tooltip } from "../ui";
import {
    IconArchive, IconArrowUp, IconChevronDown, IconGitBranch, IconGlobe, IconPlay, IconPlus, IconRefresh,
    IconSearch, IconTrash,
  } from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import { DiffView, fmtDate, relTime, splitPath, stateLetter, type GitPanelInput } from "./GitPanel.shared";
import { useGitPanelHistory } from "./GitPanel.History";

function useGitPanelBranches(viewProps: GitPanelInput) {
  const fromHistory = useGitPanelHistory(viewProps);
  const { bfQuery, localBranches } = fromHistory;
  const { doCheckout, openStashDialog, toggleStashDetail, doStashRestore } = fromHistory.fromChanges.fromCommands;
  const {
    status, busy, branches, branchesLoading, branchFilter, setBranchFilter, setNewBranchOpen, setNewBranch,
    setPending, stashes, stashesLoading, expandedStash, stashDetails, stashDetailLoading, refreshStashes,
  } = fromHistory.fromChanges.fromCommands.fromRepository;
  const remoteBranches = useMemo(
    () => (branches?.remote ?? []).filter((b) => !bfQuery || b.name.toLowerCase().includes(bfQuery)),
    [branches, bfQuery],
  );

  const branchesView = (
    <div className="gp-subview">
      <div className="gp-subview-bar">
        <Input
          size="sm"
          clearable
          prefix={<IconSearch size={13} />}
          placeholder="筛选分支…"
          aria-label="筛选分支"
          value={branchFilter}
          onChange={(e) => setBranchFilter(e.target.value)}
        />
        <Button
          variant="secondary"
          size="sm"
          icon={<IconPlus size={13} />}
          disabled={busy != null}
          onClick={() => {
            setNewBranch("");
            setNewBranchOpen(true);
          }}
        >
          新建
        </Button>
      </div>
      {branchesLoading && !branches ? (
        <div className="gp-loading">读取分支列表…</div>
      ) : !branches ? (
        <div className="gp-empty-wrap"><Empty size="sm" mood="calm" title="无法读取分支列表" /></div>
      ) : (
        <div className="gp-subview-scroll">
          <div className="gp-group-head">
            <span>本地分支</span>
            <span className="gp-count">{localBranches.length}</span>
          </div>
          {localBranches.length === 0 ? (
            <div className="gp-diff-note">没有匹配的本地分支</div>
          ) : (
            <ul className="gp-list">
              {localBranches.map((b) => (
                <li key={b.name} className={`gp-list-row${b.current ? " is-current" : ""}`}>
                  <div className="gp-list-main">
                    <Tooltip content={b.name} side="top">
                      <span className="gp-list-title">
                        <IconGitBranch size={13} />
                        <span className="gp-mono-ellipsis">{b.name}</span>
                        {b.current && <Badge size="xs" tone="accent">当前</Badge>}
                      </span>
                    </Tooltip>
                    <div className="gp-list-meta">
                      {b.upstream && (
                        <Tooltip content={`上游：${b.upstream}`} side="top">
                          <span className="gp-mono-ellipsis">{b.upstream}</span>
                        </Tooltip>
                      )}
                      {b.date && <span>{relTime(b.date)}</span>}
                    </div>
                  </div>
                  <div className="gp-list-ops">
                    {!b.current && (
                      <>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={busy != null}
                          onClick={() => void doCheckout(b.name)}
                        >
                          切换
                        </Button>
                        <Tooltip content="删除分支" side="top">
                          <IconButton
                            size="xs"
                            icon={<IconTrash size={12} />}
                            aria-label={`删除分支 ${b.name}`}
                            tone="danger"
                            disabled={busy != null}
                            onClick={() => setPending({ kind: "delete-branch", name: b.name })}
                          />
                        </Tooltip>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {remoteBranches.length > 0 && (
            <>
              <div className="gp-group-head">
                <span>远程分支</span>
                <span className="gp-count">{remoteBranches.length}</span>
              </div>
              <ul className="gp-list">
                {remoteBranches.slice(0, 60).map((b) => (
                  <li key={b.name} className="gp-list-row">
                    <div className="gp-list-main">
                      <Tooltip content={b.name} side="top">
                        <span className="gp-list-title">
                          <IconGlobe size={13} />
                          <span className="gp-mono-ellipsis">{b.name}</span>
                        </span>
                      </Tooltip>
                      {b.date && <div className="gp-list-meta"><span>{relTime(b.date)}</span></div>}
                    </div>
                    <div className="gp-list-ops">
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={busy != null}
                        onClick={() => void doCheckout(b.name)}
                      >
                        检出
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );

  /** 贮藏（Stash）视图 */
  const stashView = (
    <div className="gp-subview">
      <div className="gp-subview-bar">
        <span className="gp-subview-hint">
          {stashes.length > 0 ? `共 ${stashes.length} 条贮藏` : "暂存工作区未提交的改动"}
        </span>
        <div className="gp-subview-bar-ops">
          <Tooltip content="刷新贮藏列表" side="top">
            <IconButton
              size="xs"
              icon={<IconRefresh size={13} />}
              aria-label="刷新贮藏列表"
              disabled={stashesLoading}
              onClick={() => void refreshStashes()}
            />
          </Tooltip>
          <Button
            variant="secondary"
            size="sm"
            icon={<IconArchive size={13} />}
            disabled={busy != null || !status || status.clean}
            onClick={() => openStashDialog(true)}
          >
            新建贮藏
          </Button>
        </div>
      </div>

      {stashesLoading && stashes.length === 0 ? (
        <div className="gp-loading">读取贮藏列表…</div>
      ) : stashes.length === 0 ? (
        <div className="gp-empty-wrap">
          <Empty
            size="sm"
            mood="calm"
            title="还没有贮藏记录"
            desc={status && !status.clean ? "可把当前未提交改动暂存到贮藏栈，稍后再恢复" : "工作区当前没有未提交改动"}
            action={
              status && !status.clean ? (
                <Button variant="secondary" size="sm" icon={<IconArchive size={13} />} onClick={() => openStashDialog(true)}>
                  贮藏当前改动
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="gp-subview-scroll">
          <ul className="gp-stash-list">
            {stashes.map((s) => {
              const open = expandedStash === s.index;
              const detail = stashDetails[s.index];
              const loadingThis = stashDetailLoading === s.index;
              return (
                <li key={s.ref} className={`gp-stash-item${open ? " is-open" : ""}`}>
                  <div className="gp-stash-head">
                    <button
                      type="button"
                      className="gp-stash-toggle"
                      aria-expanded={open}
                      onClick={() => void toggleStashDetail(s.index)}
                    >
                      <IconChevronDown size={12} className={"gp-section-caret" + (open ? " is-open" : "")} />
                      <div className="gp-stash-info">
                        <div className="gp-stash-top">
                          <span className="gp-stash-ref">{s.ref}</span>
                          {s.branch && (
                            <Tooltip content={`分支：${s.branch}`} side="top">
                              <span className="gp-ref is-branch">{s.branch}</span>
                            </Tooltip>
                          )}
                          <Tooltip content={fmtDate(s.date)} side="top">
                            <span className="gp-stash-time">{relTime(s.date)}</span>
                          </Tooltip>
                        </div>
                        <Tooltip content={s.message} side="top">
                          <div className="gp-stash-msg">{s.message}</div>
                        </Tooltip>
                      </div>
                    </button>
                    <div className="gp-stash-ops">
                      <Tooltip content="应用（保留该条贮藏）" side="top">
                        <IconButton
                          size="xs"
                          icon={<IconPlay size={12} />}
                          aria-label={`应用 ${s.ref}`}
                          disabled={busy != null}
                          onClick={() => doStashRestore("apply", s.index)}
                        />
                      </Tooltip>
                      <Tooltip content="弹出（应用并从列表移除）" side="top">
                        <IconButton
                          size="xs"
                          icon={<IconArrowUp size={12} />}
                          aria-label={`弹出 ${s.ref}`}
                          disabled={busy != null}
                          onClick={() => doStashRestore("pop", s.index)}
                        />
                      </Tooltip>
                      <Tooltip content="删除该条贮藏" side="top">
                        <IconButton
                          size="xs"
                          icon={<IconTrash size={12} />}
                          aria-label={`删除 ${s.ref}`}
                          tone="danger"
                          disabled={busy != null}
                          onClick={() =>
                            setPending({
                              kind: "stash-drop",
                              index: s.index,
                              refName: s.ref,
                              message: s.message,
                            })
                          }
                        />
                      </Tooltip>
                    </div>
                  </div>
                  <Collapse open={open} lazy>
                    {() => (
                      <div className="gp-stash-detail">
                        {loadingThis ? (
                          <div className="gp-diff-note">读取文件变更…</div>
                        ) : detail ? (
                          <>
                            <div className="gp-stash-stat">
                              {detail.files.length} 个文件 · <span className="gp-up">+{detail.additions}</span>{" "}
                              <span className="gp-down">−{detail.deletions}</span>
                            </div>
                            <ul className="gp-stash-files">
                              {detail.files.map((f) => {
                                const { dir, name } = splitPath(f.path);
                                const letter = stateLetter(f.code);
                                return (
                                  <li key={f.path} className="gp-stash-file">
                                    <Tooltip content={f.path} side="top">
                                      <span className="gp-stash-file-main">
                                        <span className="gp-file-ic"><FileIcon name={name} size={14} /></span>
                                        <span className="gp-name">{name}</span>
                                        {dir && <span className="gp-dir">{dir}</span>}
                                      </span>
                                    </Tooltip>
                                    <span className={`gp-state is-${letter.toLowerCase()}`}>{letter}</span>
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
                                  </li>
                                );
                              })}
                            </ul>
                            {detail.patch && <DiffView path="" wrap diff={{
                              path: "", text: detail.patch, truncated: !!detail.truncated, binary: false, new: false,
                            }} />}
                          </>
                        ) : (
                          <div className="gp-diff-note">暂无详情</div>
                        )}
                      </div>
                    )}
                  </Collapse>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
  return { fromHistory, branchesView, stashView } as const;
}

export { useGitPanelBranches };
