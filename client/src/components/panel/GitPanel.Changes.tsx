import { Button, Collapse, IconButton, Menu, Tooltip } from "../ui";
import { IconChevronDown, IconExternalLink, IconMinus, IconMoreHorizontal, IconPlus, IconRotateCcw, IconTrash } from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import {
    DiffView, STATE_LABEL, SYNC_LABELS, splitPath, stateLetter, type GitPanelInput, type SectionKey,
    type SectionRow,
  } from "./GitPanel.shared";
import { useGitPanelCommands } from "./GitPanel.Commands";

function useGitPanelChanges(viewProps: GitPanelInput) {
  const fromCommands = useGitPanelCommands(viewProps);
  const { openDiff, toggleSection, stagePaths, unstagePaths, handleHunkAction, openStashDialog } = fromCommands;
  const {
    onCompareFile, status, repos, repo, busy, selected, diff, diffLoading, wrapDiff, setWrapDiff, collapsed,
    setPending, openInFilesPanel,
  } = fromCommands.fromRepository;

  const statusMissing = !status;
  const syncDisabled = statusMissing || busy != null;
  const syncHint = (idle: string) => (statusMissing ? "仓库状态未就绪" : busy != null ? "正在同步…" : idle);
  const syncing = busy != null && SYNC_LABELS[busy] !== undefined;
  const aheadCount = status?.ahead ?? 0;
  const branchName = status?.detached ? `游离 ${status.oid ?? ""}` : status?.branch ?? "—";
  const currentRepoName = repos.find((r) => r.rel === repo)?.name ?? "仓库";

  /** 单行变更渲染 */
  const renderChangeRow = (r: SectionRow) => {
    const { dir, name } = splitPath(r.path);
    const active = selected?.section === r.section && selected?.path === r.path;
    const letter = stateLetter(r.code);
    const label = STATE_LABEL[r.code] ?? r.code;
    const stateCls = r.section === "untracked" ? "is-untracked" : `is-${letter.toLowerCase()}`;
    const tipText = r.oldPath ? `${r.oldPath} → ${r.path}` : r.path;
    const isDeleted = r.code === "D";

    return (
      <div key={`${r.section}:${r.path}`} className="gp-row-wrap">
        <div className={`gp-row${active ? " is-active" : ""}`}>
          <Tooltip content={tipText} side="top">
            <button
              type="button"
              className="gp-row-main"
              aria-expanded={active}
              aria-label={"查看差异 " + tipText + "，" + label}
              onClick={() => void openDiff(r.section, r.path)}
            >
              <span className="gp-file-ic"><FileIcon name={name} size={15} /></span>
              <span className="gp-file-text">
                <span className="gp-name">{name}</span>
                {(dir || r.oldPath) && (
                  <span className="gp-dir">{dir.slice(0, -1)}{r.oldPath && " ← " + r.oldPath}</span>
                )}
              </span>
              <Tooltip content={label} side="top">
                <span className={`gp-state ${stateCls}`} aria-label={label}>{letter}</span>
              </Tooltip>
            </button>
          </Tooltip>
          <span className="gp-row-ops">
            {!isDeleted && (
              <Tooltip content="在文件面板中打开" side="top">
                <IconButton
                  size="xs"
                  icon={<IconExternalLink size={12} />}
                  aria-label={`在文件面板中打开 ${name}`}
                  onClick={() => openInFilesPanel(r.path)}
                />
              </Tooltip>
            )}
            {r.section === "staged" && (
              <Tooltip content="取消暂存" side="top">
                <IconButton
                  size="xs"
                  icon={<IconMinus size={13} />}
                  aria-label={`取消暂存 ${name}`}
                  disabled={busy != null}
                  onClick={() => unstagePaths([r.path])}
                />
              </Tooltip>
            )}
            {r.section === "unstaged" && (
              <>
                <Tooltip content="丢弃改动" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconRotateCcw size={12} />}
                    aria-label={`丢弃改动 ${name}`}
                    tone="danger"
                    disabled={busy != null}
                    onClick={() =>
                      setPending({
                        kind: "discard",
                        paths: [r.path],
                        untracked: [],
                        label: r.path,
                      })
                    }
                  />
                </Tooltip>
                <Tooltip content="暂存改动" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconPlus size={13} />}
                    aria-label={`暂存 ${name}`}
                    disabled={busy != null}
                    onClick={() => stagePaths([r.path])}
                  />
                </Tooltip>
              </>
            )}
            {r.section === "untracked" && (
              <>
                <Tooltip content="删除未跟踪文件" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconTrash size={12} />}
                    aria-label={`删除未跟踪文件 ${name}`}
                    tone="danger"
                    disabled={busy != null}
                    onClick={() =>
                      setPending({
                        kind: "discard",
                        paths: [],
                        untracked: [r.path],
                        label: r.path,
                      })
                    }
                  />
                </Tooltip>
                <Tooltip content="暂存文件" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconPlus size={13} />}
                    aria-label={`暂存 ${name}`}
                    disabled={busy != null}
                    onClick={() => stagePaths([r.path])}
                  />
                </Tooltip>
              </>
            )}
          </span>
        </div>
        <Collapse open={active} lazy>
          {() => (
            <div className="gp-diff-inline">
              <div className="gp-diff-actions">
                {onCompareFile && <Button size="xs" variant="ghost" onClick={() => onCompareFile(repo ? repo+"/"+r.path : r.path, r.section === "staged")}>并排对比</Button>}
                {!isDeleted && <Button size="xs" variant="ghost" onClick={() => openInFilesPanel(r.path)}>打开文件</Button>}
                <Button size="xs" variant="ghost" disabled={busy != null}
                  onClick={() => r.section === "staged" ? unstagePaths([r.path]) : stagePaths([r.path])}>
                  {r.section === "staged" ? "取消暂存" : "暂存"}
                </Button>
                <Button size="xs" variant="ghost" aria-pressed={wrapDiff} onClick={() => setWrapDiff(!wrapDiff)}>自动换行</Button>
              </div>
              {diffLoading ? (
                <div className="gp-diff-note">读取差异…</div>
              ) : diff && diff.path === r.path ? (
                <DiffView
                  diff={diff}
                  path={r.path}
                  wrap={wrapDiff}
                  hunkMode={r.section === "staged" ? "unstage" : r.section === "unstaged" ? "stage" : undefined}
                  hunkBusy={busy != null}
                  onHunkAction={
                    r.section === "staged" || r.section === "unstaged"
                      ? (patch) => handleHunkAction(r.section === "staged" ? "unstage" : "stage", patch)
                      : undefined
                  }
                />
              ) : (
                <div className="gp-diff-note">没有可显示的差异</div>
              )}
            </div>
          )}
        </Collapse>
      </div>
    );
  };

  /** 三段式分组渲染 */
  const renderSection = (opts: {
    key: SectionKey;
    title: string;
    rows: SectionRow[];
  }) => {
    const { key, title, rows } = opts;
    if (rows.length === 0) return null;
    const open = !collapsed[key];
    const allPaths = rows.map((r) => r.path);

    return (
      <section className="gp-section" key={key}>
        <div className="gp-section-head">
          <button
            type="button"
            className="gp-section-title"
            aria-expanded={open}
            onClick={() => toggleSection(key)}
          >
            <IconChevronDown size={12} className={"gp-section-caret" + (open ? " is-open" : "")} />
            <span className="gp-section-label">{title}</span>
            <span className="gp-count">{rows.length}</span>
          </button>
          <div className="gp-section-actions">
            {key === "staged" && (
              <Tooltip content="全部取消暂存" side="top">
                <IconButton
                  size="xs"
                  icon={<IconMinus size={13} />}
                  aria-label="全部取消暂存"
                  disabled={busy != null}
                  onClick={() => unstagePaths(allPaths)}
                />
              </Tooltip>
            )}
            {key === "unstaged" && (
              <>
                <Tooltip content="全部暂存" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconPlus size={13} />}
                    aria-label="全部暂存更改"
                    disabled={busy != null}
                    onClick={() => stagePaths(allPaths)}
                  />
                </Tooltip>
                <Menu
                  align="end"
                  trigger={
                    <IconButton
                      size="xs"
                      icon={<IconMoreHorizontal size={14} />}
                      aria-label="更改批量操作"
                      disabled={busy != null}
                    />
                  }
                  entries={[
                    {
                      key: "stage-all",
                      label: "全部暂存",
                      onSelect: () => stagePaths(allPaths),
                    },
                    {
                      key: "stash-changes",
                      label: "贮藏当前改动…",
                      divider: true,
                      onSelect: () => openStashDialog(true),
                    },
                    {
                      key: "discard-all-unstaged",
                      label: "放弃全部工作区更改…",
                      danger: true,
                      onSelect: () =>
                        setPending({
                          kind: "discard",
                          paths: allPaths,
                          untracked: [],
                          label: `更改（${rows.length} 个文件）`,
                        }),
                    },
                  ]}
                />
              </>
            )}
            {key === "untracked" && (
              <>
                <Tooltip content="全部暂存" side="top">
                  <IconButton
                    size="xs"
                    icon={<IconPlus size={13} />}
                    aria-label="全部暂存未跟踪文件"
                    disabled={busy != null}
                    onClick={() => stagePaths(allPaths)}
                  />
                </Tooltip>
                <Menu
                  align="end"
                  trigger={
                    <IconButton
                      size="xs"
                      icon={<IconMoreHorizontal size={14} />}
                      aria-label="未跟踪文件批量操作"
                      disabled={busy != null}
                    />
                  }
                  entries={[
                    {
                      key: "stage-all-untracked",
                      label: "全部暂存",
                      onSelect: () => stagePaths(allPaths),
                    },
                    {
                      key: "stash-with-untracked",
                      label: "贮藏当前改动（含未跟踪）…",
                      divider: true,
                      onSelect: () => openStashDialog(true),
                    },
                    {
                      key: "delete-all-untracked",
                      label: "删除全部未跟踪文件…",
                      danger: true,
                      onSelect: () =>
                        setPending({
                          kind: "discard",
                          paths: [],
                          untracked: allPaths,
                          label: `未跟踪文件（${rows.length} 个文件）`,
                        }),
                    },
                  ]}
                />
              </>
            )}
          </div>
        </div>
        <Collapse open={open} lazy>
          {() => <div className="gp-section-body">{rows.map(renderChangeRow)}</div>}
        </Collapse>
      </section>
    );
  };
  return { fromCommands, syncDisabled, syncHint, syncing, aheadCount, branchName, currentRepoName, renderSection } as const;
}

export { useGitPanelChanges };
