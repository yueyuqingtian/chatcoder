/** 文件管理面板（v2）：项目目录树 + 文件预览（monaco）+ 在外部打开。
 * v11: 变更审核 diff 视图——diffPreview.path 匹配当前预览文件时，
 * 用 Monaco DiffEditor 展示 before/after，可切换「变更对比 / 当前内容」。
 *
 * plan-20261009-ui U8：
 *  · 目录树改为**扁平化 + 虚拟滚动**（@tanstack/react-virtual，项目已有依赖）：上万个节点也只渲染可见行；
 *  · 文件 / 文件夹统一用 Material 文件类型图标（iconkit/FileIcon），取代文字徽标（TS / JS …）；
 *  · 树头：项目图标 + 名称 + 刷新 / 全部折叠；下方是过滤框（匹配的文件与其祖先目录自动展开并高亮）；
 *  · 键盘：↑↓ 移动、→ 展开 / 进入、← 折叠 / 回父级、Enter 打开、Home / End；
 *  · 预览头：路径面包屑（点目录 → 在树里定位）+ 分段切换（变更对比 / 当前内容，预览 / 源码）+ 外部打开 + 关闭；
 *  · 没有预览时树占满整个面板，打开预览后树收成侧栏（宽度带弹簧过渡）。 */
import { FileDiffView } from "./FileDiffView";
import { ResourceLoading } from "./ResourceLoading";
import { usePanelStore } from "../../store/panel";
import {
    IconArrowLeft, IconArrowToggle, IconAt, IconChevronLeft, IconChevronRight, IconCopy, IconExternalLink,
    IconFilePlus, IconFolder, IconFolderOpen, IconFolderPlus, IconListFilter, IconLocate, IconMoreHorizontal,
    IconPanelLeft, IconSearch, IconX,
  } from "../icons";
import ResourcePreview from "./ResourcePreview";
import { Button, Collapse, Empty, FormDialog, IconButton, Input, Menu, Segmented, Tooltip } from "../ui";
import { PointContextMenu, type PointMenuView } from "../ui/ContextMenu";
import { ConfirmDialog } from "../ConfirmDialog";
import { FileIcon } from "../iconkit/FileIcon";
import { ProjectIcon } from "../project/ProjectIcon";
import { Hit, pathKey, relativeTo, type FileTreePanelInput } from "./FileTreePanel.shared";
import { useFileTreePanelNavigation } from "./FileTreePanel.Navigation";

/** 主窗口使用 Vue 展示层。保留同一套路径校验、虚拟窗口、变更确认、编辑器和协作宿主。 */
type Navigation = ReturnType<typeof useFileTreePanelNavigation>;
export interface FileViews {
  pointMenu?: PointMenuView;
  toolbar(navigation:Navigation): React.ReactNode;
  rows(navigation:Navigation): React.ReactNode;
  preview(navigation:Navigation): React.ReactNode;
  create(navigation:Navigation): React.ReactNode;
}
export function FileTreePanel(viewProps: FileTreePanelInput & { views?:FileViews }) {
  const { views } = viewProps;
  const fromNavigation = useFileTreePanelNavigation(viewProps);
  const {
    openExternal, linkedFile, remoteSearch, rowHeight, treeId, rows, virtualizer, virtualRows, activeDescendant,
    toggling, revealRange, activate, onTreeKeyDown, revealNode, revealDirectory, revealDir, startCreate, saveEdit,
    deleteEntry, copyPath, referenceFile, revealExternal, contextItems, expandFirstLevels, fileName, dirParts,
  } = fromNavigation;
  const {
    collaboration, previewRequestId, previewTarget, previewPath, previewLine, setPreviewPath, turnFileReview,
    diffPreview, tree, setOpenPaths, filter, setFilter, showHidden, setShowHidden, loadingTree, searchMode,
    setSearchMode, extension, setExtension, searching, searchError, gitMarks, context, setContext, create,
    setCreate, rename, setRename, deleting, setDeleting, editValue, setEditValue, editError, setEditError,
    mutating, cursor, setCursor, contentLang, contentError, diffLayout, setDiffLayout, viewMode, setViewMode,
    panelRef, crumbsRef, narrow, treeCollapsed, toggleTree, treeRef, project, projectRoot, resourceSource,
    previewRel, previewNode, previewKey, wide, previewChangeSignature, hasDiff, isDeletedDiff, showDiff,
    diffModelKey, mountedDiffKey, loadTree, refreshMarks,
  } = fromNavigation.fromSelection;

  if (previewTarget) return <div className="ft-panel resource-attachment-panel" ref={panelRef}>
    <ResourcePreview
      key={`${previewRequestId}:${JSON.stringify(previewTarget)}:${previewChangeSignature}`}
      source={previewTarget}
      line={previewLine}
      onProjectLink={collaboration ? linkedFile : undefined}
      onClose={() => setPreviewPath(null)}
      onDirectory={(dirPath) => {
        setPreviewPath(null);
        void revealDirectory(dirPath);
      }}
    />
  </div>;

  return (
    <div className={"ft-panel" + (narrow ? " is-narrow" : "")} ref={panelRef}>
      {contentError && <div className="resource-notice" role="alert">{contentError}</div>}
      <div className={"ft-body" + (previewPath ? " has-preview" : "") + (wide ? " is-wide" : "") + (previewPath && treeCollapsed && !narrow ? " tree-collapsed" : "")}>
        {/* 左：目录树（预览时可收起；收起后不可聚焦，见 panel.css .tree-collapsed） */}
        <div className="ft-tree-col" aria-hidden={previewPath && treeCollapsed && !narrow ? true : undefined}>
          {views ? views.toolbar(fromNavigation) : <>
          <div className="ft-tree-head">
            <Tooltip content={projectRoot || "未关联项目"} side="bottom">
              <span className="ft-root">{remoteSearch ? "搜索结果" : "项目文件"}</span>
            </Tooltip>
            <div className="ft-actions">
              <IconButton size="xs" title="新建文件" icon={<IconFilePlus size={15} />} disabled={!projectRoot} onClick={() => startCreate("file")} />
              <IconButton size="xs" title="新建文件夹" icon={<IconFolderPlus size={15} />} disabled={!projectRoot} onClick={() => startCreate("dir")} />
              <IconButton size="xs" title="定位当前文件" icon={<IconLocate size={15} />} disabled={!previewPath} onClick={() => void revealNode(previewNode)} />
              <Menu trigger={<IconButton size="xs" aria-label="更多文件操作" icon={<IconMoreHorizontal size={14} />} disabled={!projectRoot} />}
                entries={[
                  { label: "显示隐藏项和忽略目录", active: showHidden, onSelect: () => setShowHidden(!showHidden) },
                  { label: "展开前三层", onSelect: expandFirstLevels },
                  { label: "全部折叠", onSelect: () => setOpenPaths(new Set(tree.map((node) => pathKey(node.path)))) },
                  { label: "刷新", onSelect: () => { if (collaboration) collaboration.refresh(); else { void loadTree(); void refreshMarks(() => true); } } },
                  { label: "打开项目目录", onSelect: () => revealExternal(projectRoot) },
                ]} />
            </div>
          </div>
          <div className="ft-search">
            <Input
              className="ft-filter-input"
              size="sm"
              prefix={<IconSearch size={14} />}
              clearable
              value={filter}
              placeholder={searchMode === "content" ? "搜索全文…" : searchMode === "path" ? "搜索路径…" : "过滤文件…"}
              aria-label="搜索文件"
              spellCheck={false}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) { e.stopPropagation(); setFilter(""); }
                if (e.key === "Enter" && filter.trim() && searchMode === "tree") setSearchMode("path");
              }}
            />
            <Menu trigger={<IconButton size="xs" active={searchMode !== "tree"} aria-label="搜索范围" icon={<IconListFilter size={15} />} />}
              entries={[
                { label: "过滤目录树", active: searchMode === "tree", onSelect: () => setSearchMode("tree") },
                { label: "全库按路径搜索", active: searchMode === "path", onSelect: () => setSearchMode("path") },
                { label: "全库按内容搜索", active: searchMode === "content", onSelect: () => setSearchMode("content") },
              ]} />
          </div>
          <Collapse open={searchMode !== "tree"} lazy>
            <div className="ft-search"><Input size="sm" value={extension} onChange={(e) => setExtension(e.target.value)}
              aria-label="扩展名过滤" placeholder="限定扩展名（如 ts）" /></div>
          </Collapse>
          </>}
          <div className={"ft-tree" + (toggling ? " is-toggling" : "")} ref={treeRef} role="tree" tabIndex={0} aria-label="项目文件" aria-activedescendant={activeDescendant} aria-busy={loadingTree || searching || undefined} onKeyDown={onTreeKeyDown}>
            {views ? views.rows(fromNavigation) : <>
            <div className="ft-tree-inner" style={{ height: virtualizer.getTotalSize() }}>
              {virtualRows.map((v) => {
                const r = rows[v.index];
                const n = r.node;
                const isDir = n.type === "dir";
                const Folder = r.open ? IconFolderOpen : IconFolder;
                const root = isDir && r.depth === 0;
                const selected = previewKey ? pathKey(n.path) === previewKey : n.path === cursor;
                const mark = gitMarks.get(pathKey(n.path));
                const editing = rename && pathKey(rename.path) === pathKey(n.path);
                const entering = revealRange != null && v.index >= revealRange[0] && v.index <= revealRange[1];
                return (
                  <div
                    key={n.path}
                    id={treeId + "-" + v.index}
                    role="treeitem"
                    aria-level={r.depth + 1}
                    aria-expanded={isDir ? r.open : undefined}
                    aria-selected={selected}
                    className={"ft-row" + (isDir ? "" : " ft-file") + (root ? " ft-project" : "") + (selected ? " active" : "") + (n.path === cursor ? " is-cursor" : "") + (entering ? " is-entering" : "")}
                    style={{
                      height: rowHeight,
                      transform: `translateY(${v.start}px)`,
                      paddingLeft: remoteSearch ? 4 : `min(${4 + r.depth * 14}px, 32%)`,
                      // 入场错峰：越靠下的行越晚出现，最多错开 12 档
                      ...(entering ? { ["--i" as string]: Math.min(v.index - revealRange[0], 12) } : null),
                    }}
                    onClick={() => { if (!editing) activate(r); }}
                    onContextMenu={(e) => {
                      e.preventDefault(); e.stopPropagation(); setCursor(n.path);
                      setContext({ x: e.clientX, y: e.clientY, node: n });
                    }}
                  >
                    {!remoteSearch && <span className="ft-chev">{isDir && <IconArrowToggle open={r.open} size={12} />}</span>}
                    {root && project ? <ProjectIcon icon={project.icon} color={project.color} size={16} />
                      : isDir ? <Folder size={16} className="ft-folder" /> : <FileIcon name={n.name} size={16} />}
                    {editing ? <Input size="sm" className="ft-rename" autoFocus value={editValue} disabled={mutating}
                      aria-label="新名称" invalid={!!editError} onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setEditValue(e.target.value)} onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") { e.preventDefault(); saveEdit(); }
                        if (e.key === "Escape") { setRename(null); setEditError(""); treeRef.current?.focus(); }
                      }} /> : (
                      <Tooltip content={n.path} side="bottom">
                        <span className="ft-label">
                          <span className="ft-name"><Hit text={n.name} range={r.hit} /></span>
                          {r.directory && <span className="ft-directory">{r.directory}</span>}
                        </span>
                      </Tooltip>
                    )}
                    {mark && <span className={`ft-git-mark mark-${mark === "•" ? "dir" : mark.toLowerCase()}`}
                      aria-label={mark === "•" ? "目录中有 Git 变更" : `Git 状态 ${mark}`}>{mark}</span>}
                  </div>
                );
              })}
            </div>
            </>}
            {rows.length === 0 && (searchError ? <div className="resource-notice" role="alert">{searchError}</div>
              : (remoteSearch ? searching : loadingTree) ? <ResourceLoading />
              : contentError ? <Button size="sm" variant="ghost" onClick={() => void loadTree()}>重试加载</Button>
              : <Empty size="sm" mood={filter.trim() ? "think" : "calm"}
                title={filter.trim() ? `没有匹配「${filter.trim()}」的文件` : projectRoot ? "项目里还没有文件" : "此会话未关联项目"} />)}
            {!remoteSearch && filter.trim() && rows.length === 0 && !loadingTree &&
              <Button size="sm" variant="ghost" onClick={() => setSearchMode("path")}>在整个项目中搜索</Button>}
          </div>
          {rename && editError && <div className="resource-notice" role="alert">{editError}</div>}
        </div>

        {/* 宽面板且没有预览：右侧空态说明（引导点选左侧文件） */}
        {wide && !previewPath && (
          <div className="ft-wide-empty">
            <Empty size="sm" mood="calm" title="选择左侧文件进行预览" />
          </div>
        )}

        {/* 右：预览 */}
        {previewPath && (
          <div className="ft-preview">
            {views ? views.preview(fromNavigation) : <>
            <div className="ft-preview-head">
              <div className="ft-ph-row">
                {narrow ? (
                  <Tooltip content="返回文件列表" side="bottom">
                    <button type="button" className="ui-icon-btn ft-back" aria-label="返回文件列表" onClick={() => setPreviewPath(null)}><IconArrowLeft size={14} /></button>
                  </Tooltip>
                ) : (
                  <Tooltip content={treeCollapsed ? "展开目录" : "收起目录"} side="bottom">
                    <button
                      type="button"
                      className="ui-icon-btn ft-tree-toggle"
                      aria-label={treeCollapsed ? "展开目录" : "收起目录"}
                      aria-pressed={!treeCollapsed}
                      onClick={toggleTree}
                    >
                      <IconPanelLeft size={16} open={!treeCollapsed} />
                    </button>
                  </Tooltip>
                )}
                <span className="ft-ph-file">
                  <FileIcon name={fileName} size={16} />
                  <span className="ft-ph-name">{fileName}</span>
                </span>
                {isDeletedDiff && <span className="ft-ph-deleted">已删除</span>}
                <Menu trigger={<IconButton size="xs" aria-label="预览文件操作" icon={<IconMoreHorizontal size={14} />} />}
                  entries={[
                    { label: "复制相对路径", icon: <IconCopy size={14} />, onSelect: () => copyPath(previewRel) },
                    ...(!isDeletedDiff ? [
                      { label: "引用到对话", icon: <IconAt size={14} />, onSelect: () => referenceFile(previewNode) },
                      { label: "在资源管理器中显示", icon: <IconFolderOpen size={14} />, onSelect: () => void openExternal(previewPath, "explorer") },
                      ...(window.chatcoderAPI?.openPath ? [{ label: "用默认应用打开", icon: <IconExternalLink size={14} />, onSelect: () => void openExternal(previewPath) }] : []),
                      { label: "用 VS Code 打开", icon: <IconExternalLink size={14} />, onSelect: () => void openExternal(previewPath, "vscode") },
                      { label: "用 IntelliJ IDEA 打开", icon: <IconExternalLink size={14} />, onSelect: () => void openExternal(previewPath, "idea") },
                    ] : []),
                    { label: "在目录树中定位", icon: <IconLocate size={15} />, onSelect: () => void revealNode(previewNode, false, narrow) },
                  ]} />
                {(hasDiff || turnFileReview) && !isDeletedDiff && (
                  <Segmented
                    size="sm"
                    value={turnFileReview?.mode ?? viewMode}
                    onChange={value => { if (turnFileReview) void usePanelStore.getState().openTurnFile(turnFileReview, turnFileReview.index, value); else setViewMode(value); }}
                    aria-label="预览方式"
                    options={[{ value: "diff", label: "变更对比" }, { value: "content", label: "当前内容" }]}
                  />
                )}
                {!isDeletedDiff && window.chatcoderAPI?.openPath && (
                  <Tooltip content="在外部打开" side="bottom">
                    <button type="button" className="ui-icon-btn" aria-label="在外部打开" onClick={() => openExternal(previewPath)}><IconExternalLink size={14} /></button>
                  </Tooltip>
                )}
                {!narrow && (
                  <Tooltip content="关闭预览" side="bottom">
                    <button type="button" className="ui-icon-btn" aria-label="关闭预览" onClick={() => setPreviewPath(null)}><IconX size={14} /></button>
                  </Tooltip>
                )}
              </div>
              {turnFileReview && <div className="file-review-navigation">
                <span className="resource-origin">本轮文件</span>
                <span className="file-review-name">{turnFileReview.index + 1} / {turnFileReview.files.length}</span>
                <div className="resource-actions">
                  <Tooltip content="上一个文件"><Button variant="ghost" size="xs" iconOnly icon={<IconChevronLeft size={14}/>} aria-label="上一个变更文件" disabled={turnFileReview.index <= 0} onClick={() => void usePanelStore.getState().openTurnFile(turnFileReview, turnFileReview.index - 1, turnFileReview.mode)}/></Tooltip>
                  <Tooltip content="下一个文件"><Button variant="ghost" size="xs" iconOnly icon={<IconChevronRight size={14}/>} aria-label="下一个变更文件" disabled={turnFileReview.index >= turnFileReview.files.length - 1} onClick={() => void usePanelStore.getState().openTurnFile(turnFileReview, turnFileReview.index + 1, turnFileReview.mode)}/></Tooltip>
                </div>
              </div>}
              {dirParts.length > 0 && (
                <div className="ft-crumbs" ref={crumbsRef} aria-label="文件路径">
                  {dirParts.map((seg, i) => (
                    <span className="ft-crumb-wrap" key={`${i}:${seg}`}>
                      {i > 0 && <IconChevronRight size={10} className="ft-crumb-sep" />}
                      <button type="button" className="ft-crumb" onClick={() => revealDir(dirParts.slice(0, i + 1).join("/"))}>{seg}</button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            </>}
            {collaboration?.comparing ? <ResourceLoading>正在对比文件版本…</ResourceLoading>
            : turnFileReview?.loading ? <ResourceLoading>正在读取本轮变更…</ResourceLoading>
            : turnFileReview?.error ? <div className="resource-state" role="alert"><p>{turnFileReview.error}</p><Button size="sm" variant="outline" onClick={() => void usePanelStore.getState().openTurnFile(turnFileReview, turnFileReview.index, "diff")}>重试</Button></div>
            : showDiff ? (
              <div className="ft-diff-body">
                {/* plan-20261018-turn-changes: 只有 mountedDiffKey 与当前 diff 一致时才挂载编辑器。
                    旧实例先卸载、隔一帧再挂载新实例，避免 monaco 0.55 在同一个 tick 里
                    dispose 旧 TextModel 又 reset 新 model，抛
                    "TextModel got disposed before DiffEditorWidget model got reset"。 */}
                {mountedDiffKey === diffModelKey && (
                  <FileDiffView key={`${previewRequestId}:${mountedDiffKey}`} diff={diffPreview!} language={contentLang} mode={diffLayout ?? (narrow ? "inline" : "side")} onModeChange={setDiffLayout}/>

                )}

              </div>
            ) : resourceSource ? (
              <ResourcePreview showName={false} key={`${previewRequestId}:${JSON.stringify(resourceSource)}:${previewChangeSignature}`} source={resourceSource} line={previewLine} onProjectLink={collaboration ? linkedFile : undefined} onDirectory={path=>void revealDirectory(path)} />
            ) : <div className="resource-state">此会话未关联项目，无法读取项目文件。</div>}
          </div>
        )}
      </div>
      <PointContextMenu view={views?.pointMenu} point={context} items={contextItems} onClose={() => setContext(null)} />
      {views ? views.create(fromNavigation) : <>
      <FormDialog open={create != null} title={create?.type === "dir" ? "新建文件夹" : "新建文件"}
        subtitle={create?.parent || projectRoot} onClose={() => { if (!mutating) setCreate(null); }}
        onSubmit={saveEdit} submitDisabled={mutating || !editValue.trim()}>
        <Input value={editValue} onChange={(e) => setEditValue(e.target.value)} autoFocus
          placeholder="输入名称或相对路径" aria-label="名称" invalid={!!editError} disabled={mutating}
          onKeyDown={(e) => { if (e.key === "Enter") saveEdit(); }} />
        {editError && <div role="alert" className="resource-notice">{editError}</div>}
      </FormDialog>
      </>}
      <ConfirmDialog open={deleting != null} title={deleting?.type === "dir" ? "删除文件夹" : "删除文件"}
        message={editError || `删除「${deleting ? relativeTo(projectRoot, deleting.path) : ""}」${deleting?.type === "dir" ? "及其所有内容" : ""}？回收站不可用时将永久删除。`}
        danger confirmLabel="删除" busy={mutating} busyLabel="正在删除…" onConfirm={deleteEntry} onCancel={() => setDeleting(null)} />
    </div>
  );
}

export { type CollaborationFilesHost } from "./FileTreePanel.shared";
