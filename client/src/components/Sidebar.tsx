/** 左侧栏（v7 完全对齐 ZCode）：
 * 顶部 logo + 前进/后退
 * 主导航（新建任务 Ctrl+N / 搜索 Ctrl+K / 自动化 / 技能）
 * 分组|项目胶囊切换 + 操作图标（展开/排序/新建项目）
 * 项目→会话两级列表（会话行带相对时间）
 * 底部用户条（设置 + 更新徽标）
 */
import { groupSessions } from "../../../frontend/src/core/sessionIndex";
import { SidebarProjects } from "../plugins/SidebarProjects";
import { ProjectBarPort } from "../plugins/ProjectBarPort";
import { MainNavigationPort } from "../plugins/MainNavigationPort";
import { SidebarList } from "./ui/SidebarList";
import { IxSettings } from "./iconkit/StackIcons";
import { useMemo } from "react";
import { createPortal } from "react-dom";
import type { ProjectOut, SessionOut } from "../api/client";
import { api } from "../api/client";
import { ConfirmDialog } from "./ConfirmDialog";
import { MergeDialog, WorktreeCreateDialog } from "../plugins/DeferredWorktree";
import { Badge, Button, Collapse, Empty, Segmented, Tooltip } from "./ui";
import { ProjectIcon } from "./project/ProjectIcon";
import { openProjectDialog } from "../store/projectDialog";
import {
    IconChevronDown, IconFolder, IconLayers, IconSortDesc, IconPencil, IconMoreHorizontal, IconPlus,
    IconFolderPlus, IconArchive, IconGitBranch, IconTrash, IconSpinner, IconCompress, IconExpandDiagonal,
  } from "./icons";
import { SESSION_EXPAND_ALL_THRESHOLD, SESSION_PAGE_STEP, UpdateBadge, shortPath, type NavKey, type SidebarProps } from "./Sidebar.shared";
import { useSidebarSessionRows } from "./Sidebar.SessionRows";

export function Sidebar(viewProps: SidebarProps) {
  const fromSessionRows = useSidebarSessionRows(viewProps);
  const { renderSessionRow, renderSession, renderArchivedRow } = fromSessionRows;
  const {
    pinnedSessions, filteredSessions, timeGroups, closeSessionMenu, isProjectOpen, toggleProject, allClosed,
    toggleAllFold, archivedGroups, handleNewProject, handleNewTaskAt, handleCreateWorktree, onWorktreeCreated,
    handleDeleteWorktree, removingTree,
  } = fromSessionRows.fromSessionLists;
  const {
    active, onChange, t, currentSessionId, currentProjectId, loadBootstrap, deleteSession, runningCount, view,
    setView, sort, setSort, projectLimits, setProjectLimits, onlyRunning, setOnlyRunning, archived, setArchived,
    archiveRead, setArchiveSeq, archivedSessions, bucketLimits, setBucketLimits, menuButton, projectMenuFor, setProjectMenuFor, projectMenuPos,
    setProjectMenuPos, projectMenuRef, worktreeFor, setWorktreeFor, confirmDelete, setConfirmDelete, viewbarRef,
    navItems, openCommandCenter, visibleProjects, worktreesByParent, mergeWorktree, setMergeWorktree,
    mergeDirection, setMergeDirection, dropWorktree, setDropWorktree,
  } = fromSessionRows.fromSessionLists.fromProjects;

  const sessionsByProject = useMemo(() => groupSessions(filteredSessions), [filteredSessions]);

  /** 项目行：普通项目与工作树共用同一套结构与样式（问题3——
   * 工作树此前被塞在父项目子层级、额外缩进且名称变灰，与普通项目割裂）。
   * 工作树仅额外带一个「工作树」标识，其余（图标位、+、更多菜单）完全一致。 */
  const renderProjectRow = (p: ProjectOut, isWorktree: boolean) => {
    // S1（plan-41-197）：唯一聚焦——选中会话后其所属项目行不再同时高亮，
    // 只有“未选中任何会话”（首页新建态）时项目才显示 current。
    const isCurrent = p.id === currentProjectId && currentSessionId == null;
    const displayName = p.name || shortPath(p.path);
    // plan-20261017-sbwt：分支名与工作树名相同（最常见）时不再重复显示标签，避免一行里出现两遍同一串文字
    const branchTag = isWorktree && p.worktree_branch && p.worktree_branch !== displayName ? p.worktree_branch : null;
    const menuOpen = projectMenuFor === p.id;
    /** plan-20261025-shell（需求 2）：行尾会话数（收起的项目也能看出体量；悬停时让位给操作按钮） */
    const sessionCount = sessionsByProject.get(p.id)?.length ?? 0;
    const openMenu = (target:HTMLElement) => {
      if (menuOpen) { setProjectMenuFor(null); return; }
      menuButton.current = target;
      closeSessionMenu();
      // 与会话菜单同一口径：贴行右缘、行下方展开，挂载后再按实际尺寸夹回视口
      const row = (target as HTMLElement).closest(".sb-project") as HTMLElement | null;
      if (!row) return;
      const r = row.getBoundingClientRect();
      setProjectMenuPos({ left: Math.max(8, r.right - 180), top: r.bottom + 2 });
      setProjectMenuFor(p.id);
    };
    const menu = projectMenuFor === p.id && createPortal(
          <div
            ref={projectMenuRef}
            className="context-menu sb-context-menu sb-floating-menu"
            style={projectMenuPos ?? undefined}
            role="menu" aria-label={displayName}
            // portal 的点击仍沿 React 树冒泡：拦在这里，避免点菜单项时连带触发项目行的展开 / 收起
            onClick={(e) => { e.stopPropagation(); setProjectMenuFor(null); }}
          >
            {!isWorktree && (
              <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => openProjectDialog({ mode: "edit", projectId: p.id })}>
                <IconPencil size={13} /> 编辑项目
              </div>
            )}
            <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => window.chatcoderAPI?.openPath?.(p.path)}><IconFolder size={13} /> {t("sidebar.ctx_open_in_folder")}</div>
            {isWorktree ? (
              <>
                <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { setMergeDirection("to_main"); setMergeWorktree(p); }}>
                  <IconGitBranch size={13} /> 合并到主工作区
                </div>
                <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { setMergeDirection("from_main"); setMergeWorktree(p); }}>
                  <IconGitBranch size={13} /> 从主工作区更新
                </div>
                <div className="context-menu-divider" />
                <div role="menuitem" tabIndex={-1} className="context-menu-item danger" onClick={() => setDropWorktree(p)}>
                  <IconTrash size={13} /> 删除工作树
                </div>
              </>
            ) : (
              <>
                <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { handleCreateWorktree(p); }}>
                  <IconGitBranch size={13} /> {t("sidebar.ctx_worktree")}
                </div>
                <div className="context-menu-divider" />
                <div role="menuitem" tabIndex={-1} className="context-menu-item danger" onClick={() => { api.updateProject(p.id, { archived: true }).then(() => loadBootstrap()); }}><IconArchive size={13} /> {t("sidebar.ctx_archive_project")}</div>
              </>
            )}
          </div>,
          document.body,
        );
    if (viewProps.nativeNavigation) return <>
      <ProjectBarPort name={displayName} path={p.path} branch={branchTag ?? undefined}
        worktree={isWorktree} current={isCurrent} menuOpen={menuOpen} count={sessionCount}
        open={isProjectOpen(p.id)} icon={p.icon} color={p.color}
        taskLabel={t("sidebar.new_task_at_project")} moreLabel={t("sidebar.ctx_more") + " · " + displayName}
        events={{ toggle:() => toggleProject(p.id), task:() => handleNewTaskAt(p.id),
          copy:() => handleCreateWorktree(p), menu:openMenu }} />
      {menu}
    </>;
    return (
      <div
        className={`sb-project${isCurrent ? " current" : ""}${isWorktree ? " is-wt" : ""}${menuOpen ? " menu-open" : ""}`}
        onClick={() => toggleProject(p.id)}
      >
        {/* plan-156-619 S1：去掉展开/折叠箭头——整行点击即展开收起，展开态由子项是否出现表达。
            图标套进固定宽度槽（--sb-icon-slot），使项目名与会话标题文本起点严格一致。 */}
        <span className="sb-project-slot">
          {isWorktree ? <IconGitBranch size={14} /> : <ProjectIcon icon={p.icon} color={p.color} size={15} />}
        </span>
        {/* plan-20261017-sbwt：名称与标签放进同一主区，悬停操作以叠加层浮在右侧并淡出主区尾部，
            不再参与排版——此前操作按钮 display:none→flex 会挤压名称与标签造成跳变 */}
        <span className="sb-project-main">
          <Tooltip content={[displayName, branchTag, p.path].filter(Boolean).join(" · ")}>
            <span className="sb-project-name" role="button" tabIndex={0} aria-expanded={isProjectOpen(p.id)}
              onKeyDown={(e) => {
                if (e.key === " " || e.key === "Enter") { e.preventDefault(); e.currentTarget.click(); }
              }}>
              <span className="sb-title-inner">{displayName}</span>
            </span>
          </Tooltip>
          {branchTag && (
            <Tooltip content={`分支 ${branchTag}`} side="top">
              <span className="sb-worktree-tag">{branchTag}</span>
            </Tooltip>
          )}
        </span>
        {sessionCount > 0 && <span className="sb-project-count" aria-label={`${sessionCount} 个任务`}>{sessionCount}</span>}
        <span className="sb-project-tools">
          {!isWorktree && (
            <Tooltip content="新建工作树" side="top">
              <button type="button"
                className="sb-project-actions"
                aria-label="新建工作树"
                onClick={(e) => { e.stopPropagation(); handleCreateWorktree(p); }}
              >
                <IconGitBranch size={12} />
              </button>
            </Tooltip>
          )}
          <Tooltip content={t("sidebar.new_task_at_project")} side="top">
            <button type="button"
              className="sb-project-actions"
              aria-label={t("sidebar.new_task_at_project")}
              onClick={(e) => { e.stopPropagation(); handleNewTaskAt(p.id); }}
            >
              <IconPlus size={12} />
            </button>
          </Tooltip>
          <button type="button"
            className="sb-project-actions"
            aria-label={t("sidebar.ctx_more") + " · " + displayName}
            aria-haspopup="menu" aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              openMenu(e.currentTarget);
            }}
          >
            <IconMoreHorizontal size={13} />
          </button>
        </span>
        {menu}
      </div>
    );
  };

  /** 项目下的会话列表（普通项目与工作树共用；含「显示更多」分页） */
  const renderProjectChildren = (p: ProjectOut, emptyHint = false) => {
    const projSessions = sessionsByProject.get(p.id) ?? [];
    const limit = projectLimits[p.id] || SESSION_PAGE_STEP;
    const shown = projSessions.slice(0, limit);
    const remaining = projSessions.length - limit;
    // 达到阈值后按钮语义从「再显示一批」切换为「一次全开」
    const canExpandAll = limit >= SESSION_EXPAND_ALL_THRESHOLD && remaining > 0;
    // plan-20261019-motion-sweep：首批之外的每一批各包一层 Collapse（appear），点「显示更多」时
    // 新增的行从 0 高度平滑展开、下方按钮随之滑动，而不是整块瞬间弹出。批的 key 用序号：
    // 排序变化只换批内的行，不会让已展开的批重播入场。
    const batches: SessionOut[][] = [];
    for (let i = SESSION_PAGE_STEP; i < shown.length; i += SESSION_PAGE_STEP) {
      batches.push(shown.slice(i, i + SESSION_PAGE_STEP));
    }
    return (
      <div className="sb-project-children">
        {shown.slice(0, SESSION_PAGE_STEP).map(renderSession)}
        {batches.map((rows, n) => (
          <Collapse key={`batch-${n}`} open appear className="in-gap">
            <div className="sb-batch-list">{rows.map(renderSession)}</div>
          </Collapse>
        ))}
        {projSessions.length === 0 && (
          // plan-20261025-shell（需求 2）：普通项目展开后没有任务时同样给一行弱提示，不再是一段空白
          <div className="sb-worktree-empty">{emptyHint ? "还没有会话，点 + 开始" : t("sidebar.project_empty")}</div>
        )}
        {/* 剩余 0 项时按钮随同一条曲线收拢；收起期间 Collapse 冻结最后一次的文案，不会闪成「剩余 0 项」 */}
        <Collapse open={remaining > 0} lazy className="in-gap">
          {() => (
            <div className="sb-more-wrapper">
              <button
                type="button"
                className="sb-more-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const total = projSessions.length;
                  setProjectLimits((prev) => {
                    const cur = prev[p.id] ?? SESSION_PAGE_STEP;
                    // 已达阈值：一次展开全部（slice 会自然收敛到总数，按钮随之收拢）
                    const next = cur >= SESSION_EXPAND_ALL_THRESHOLD ? total : cur + SESSION_PAGE_STEP;
                    return { ...prev, [p.id]: next };
                  });
                }}
              >
                <IconChevronDown size={12} />
                <span>
                  {canExpandAll
                    ? t("sidebar.expand_all", { count: remaining })
                    : t("sidebar.show_more", { count: remaining })}
                </span>
              </button>
            </div>
          )}
        </Collapse>
      </div>
    );
  };

  /** 分组视图的一个时间组：先显示 10 条，其余由「展开全部」一次放出（与项目下的分批同一套 Collapse 过渡） */
  const renderBucket = (bucket: string, list: SessionOut[]) => {
    const limit = bucketLimits[bucket] || SESSION_PAGE_STEP * 2;
    const shown = list.slice(0, limit);
    const remaining = list.length - shown.length;
    return (
      <div className="sb-project-children">
        {shown.map((s) => renderSessionRow(s, false, false, true))}
        <Collapse open={remaining > 0} lazy className="in-gap">
          {() => (
            <div className="sb-more-wrapper">
              <button
                type="button"
                className="sb-more-btn"
                onClick={(e) => { e.stopPropagation(); setBucketLimits((prev) => ({ ...prev, [bucket]: list.length })); }}
              >
                <IconChevronDown size={12} />
                <span>{t("sidebar.expand_all", { count: remaining })}</span>
              </button>
            </div>
          )}
        </Collapse>
      </div>
    );
  };

  /** plan-20261213-sidebar-ux：仅看运行中时只展示含运行会话的项目 / 工作树，并默认展开。 */
  const runningProjectIds = onlyRunning ? sessionsByProject : null;
  const displayProjects = runningProjectIds
    ? visibleProjects.filter((p) =>
      runningProjectIds.has(p.id) ||
      (worktreesByParent.get(p.id) ?? []).some((wt) => runningProjectIds.has(wt.id)))
    : visibleProjects;

  return (
    <nav className="sidebar sb sb-v2">
      {/* 头部占位：logo / 折叠 / 前进后退由 App 层的 WindowNavCluster 悬浮在此位置，折叠前后坐标恒定 */}
      <div className="sb-head" aria-hidden />

      {/* 主导航 */}
      <MainNavigationPort active={active} enabled={viewProps.nativeNavigation} items={navItems}
        onChange={onChange} search={openCommandCenter}>
      <div className="sb-nav">
        {navItems.map((item) => (
          <Button key={item.key} type="button" block size="lg" variant="ghost"
            aria-current={item.key !== "chat" && item.key === active ? "page" : undefined}
            className={`sb-nav-item${item.key !== "chat" && item.key === active ? " active" : ""}`}
            onClick={() => (item.key === "search" ? openCommandCenter() : onChange(item.key as NavKey))}
            aria-label={item.label}>
            <span className="sb-nav-icon">{item.icon}</span>
            <span className="sb-nav-label">{item.label}</span>
            {"shortcut" in item && item.shortcut && <kbd className="sb-kbd">{item.shortcut}</kbd>}
          </Button>
        ))}
      </div>
      </MainNavigationPort>

      {(
        <>
          {/* 分组|项目切换 + 操作图标 */}
          <div className="sb-viewbar" ref={viewbarRef}>
            {archived ? (
              /* plan-20261213-sidebar-ux：归档视图顶栏与协作侧栏同款（标题 + 返回列表）。 */
              <div className="co-row co-between co-grow">
                <strong>{t("sidebar.archived_count", { count: archivedSessions.length })}</strong>
                <Button size="xs" variant="subtle" onClick={() => setArchived(false)}>
                  {t("sidebar.back_to_list")}
                </Button>
              </div>
            ) : (
              <>
                {/* plan-20261009-ui U4：分组 / 项目切换改用统一胶囊分段控件（滑块随选中项平移） */}
                <Segmented
                  size="sm"
                  value={view}
                  onChange={setView}
                  aria-label={t("sidebar.view_project")}
                  options={[
                    { value: "group", label: t("sidebar.view_group"), icon: <IconLayers size={13} /> },
                    { value: "project", label: t("sidebar.view_project"), icon: <IconFolder size={13} /> },
                  ]}
                />
                <div className="sb-view-actions">
                  {/* plan-20261213-sidebar-ux：对齐协作侧栏的「仅看运行中」筛选入口 */}
                  {(runningCount > 0 || onlyRunning) && (
                    <Tooltip content={onlyRunning ? t("sidebar.show_all_sessions") : t("sidebar.only_running_tip", { count: runningCount })}>
                      <Button
                        size="xs"
                        variant={onlyRunning ? "subtle" : "ghost"}
                        className="sb-run-toggle"
                        aria-pressed={onlyRunning}
                        aria-label={t("sidebar.only_running_aria", { count: runningCount })}
                        onClick={() => setOnlyRunning(!onlyRunning)}
                      >
                        <IconSpinner size={12} />
                        <span>{runningCount}</span>
                      </Button>
                    </Tooltip>
                  )}
                  {/* plan-20261025-shell（需求 2）：排序改为一键切换——按钮上直接写着当前方式（最近 / 名称），
                      点一下换成另一种；此前是图标 + 二级菜单，看不出当前按什么排、切换要点两次，菜单里的名称图标还画错了 */}
                  <Tooltip content={sort === "recent" ? "当前按最近活动排序，点击改为按名称" : "当前按名称排序，点击改为按最近活动"}>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="sb-sort-toggle"
                      icon={<IconSortDesc size={14} />}
                      aria-label={sort === "recent" ? "排序：按最近活动（点击切换为按名称）" : "排序：按名称（点击切换为按最近活动）"}
                      onClick={() => setSort(sort === "recent" ? "name" : "recent")}
                    >
                      <span key={sort} className="sb-sort-label">{sort === "recent" ? t("sidebar.sort_recent_short") : t("sidebar.sort_name_short")}</span>
                    </Button>
                  </Tooltip>
                  {/* plan-20261213-sidebar-ux：对齐协作侧栏的「全部展开 / 收起项目」 */}
                  {view === "project" && !onlyRunning && (
                    <Tooltip content={allClosed ? t("sidebar.expand_all_projects") : t("sidebar.collapse_all_projects")}>
                      <Button
                        size="xs"
                        variant="ghost"
                        iconOnly
                        className="sb-fold-toggle"
                        icon={allClosed ? <IconExpandDiagonal size={14} /> : <IconCompress size={14} />}
                        aria-label={allClosed ? t("sidebar.expand_all_projects") : t("sidebar.collapse_all_projects")}
                        onClick={toggleAllFold}
                      />
                    </Tooltip>
                  )}
                  <Tooltip content={t("sidebar.new_project")}><button className="sb-icon-btn" aria-label={t("sidebar.new_project")} onClick={handleNewProject}><IconFolderPlus size={14} /></button></Tooltip>
                </div>
              </>
            )}
          </div>

          {/* 列表区 */}
          <SidebarList>
            {/* plan-20261016-ux（问题 9）：置顶分区——在「项目 / 任务」标题之上；置顶会话从项目列表移出。
                plan-156-623：子会话置顶后同样进这里（`child` 只用于限制菜单项，缩进由 inPinnedSection 关掉）。 */}
            {!archived && pinnedSessions.length > 0 && (
              <div className="sb-pinned">
                <div className="sb-section-label">{t("sidebar.section_pinned")}</div>
                {pinnedSessions.map((p) => renderSessionRow(p, p.side_parent_id != null, true, true))}
              </div>
            )}
            {archived ? (
              /* plan-20261213-sidebar-ux：已归档视图——按项目分组展示归档会话，点击恢复并返回列表。 */
              <div key="archived" className="sb-view-pane">
                {archiveRead === "failed" ? (
                  <div role="alert" className="sb-section-label">
                    <span>归档列表未刷新</span>
                    <Button size="xs" variant="subtle" onClick={() => setArchiveSeq(n => n+1)}>重试</Button>
                  </div>
                ) : (archiveRead === "loading" || archivedGroups.length === 0) && (
                  <Empty size="sm" title={archiveRead==="loading"?"读取中…":t("sidebar.empty_archived")} />
                )}
                {archiveRead === "idle" && archivedGroups.map((g) => (
                  <section key={g.key} className="sb-archived-group">
                    <div className="sb-archived-project">
                      <ProjectIcon icon={g.icon} color={g.color} size={14} />
                      <span className="sb-archived-project-name">{g.name}</span>
                      <span className="sb-archived-project-count">{g.items.length}</span>
                    </div>
                    <div className="sb-project-children">
                      {g.items.map((s) => renderArchivedRow(s, g))}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
            /* plan-20261019-motion-sweep：分组 / 项目切换时内容整体淡入（key=view 让两种视图各自挂载一次）。
                包一层不影响布局：内部仍是自上而下的块流，与此前直接铺在 .sb-list 里一致。
                plan-20261025-shell：切换排序同样重播一次淡入，列表换序不再是一帧硬跳 */
            <div key={`${view}-${sort}-${onlyRunning ? "run" : "all"}`} className="sb-view-pane">
            {view === "project" ? (
              <>
                <div className="sb-section-label">{onlyRunning ? t("sidebar.section_running") : t("sidebar.section_projects")}</div>
                <SidebarProjects items={displayProjects} native={viewProps.nativeNavigation} collapsed={allClosed}
                  estimate={p => {
                    const group = (id: number) => {
                      if (!isProjectOpen(id)) return 34;
                      const count = sessionsByProject.get(id)?.length ?? 0;
                      const limit = projectLimits[id] || SESSION_PAGE_STEP;
                      return 38 + 34 * (Math.max(1, Math.min(count, limit)) + (count > limit ? 1 : 0));
                    };
                    return group(p.id) + (worktreesByParent.get(p.id) ?? []).reduce((sum, wt) => sum + group(wt.id), 0);
                  }}>
                  {(p) => {
                    const showSelf = !runningProjectIds || runningProjectIds.has(p.id);
                    const wts = (worktreesByParent.get(p.id) ?? [])
                      .filter((wt) => !runningProjectIds || runningProjectIds.has(wt.id));
                    return (
                      <div key={p.id} className="sb-project-group">
                        {renderProjectRow(p, false)}
                        {/* plan-20261019-motion-sweep：项目展开 / 收起走 Collapse（lazy：收起过渡结束才卸载会话行，
                            children 用函数——收起的项目不构造会话行元素）。此前是 `isProjectOpen && …` 条件渲染，
                            点一下整块瞬间出现 / 消失。 */}
                        {showSelf && <Collapse open={isProjectOpen(p.id)} lazy>{() => renderProjectChildren(p)}</Collapse>}
                        {/* 问题3：工作树与父项目**同级**、紧随其后（不再嵌在父项目子层级），
                            独立折叠不随父项目收起；样式与普通项目完全一致，仅多一个「工作树」标识 */}
                        {wts.map((wt) => (
                          <div key={`wt-${wt.id}`} className="sb-project-group sb-worktree-entry">
                            {renderProjectRow(wt, true)}
                            <Collapse open={isProjectOpen(wt.id)} lazy>{() => renderProjectChildren(wt, true)}</Collapse>
                          </div>
                        ))}
                      </div>
                    );
                  }}
                </SidebarProjects>
                {onlyRunning && displayProjects.length === 0 && pinnedSessions.length === 0 && (
                  <Empty size="sm" title={t("sidebar.empty_running")} />
                )}
                {!onlyRunning && visibleProjects.length === 0 && (
                  <Empty size="sm" title={t("sidebar.empty_projects")}
                    action={<button className="btn btn-secondary btn-sm" onClick={handleNewProject}><IconPlus size={13} /> {t("sidebar.new_project")}</button>} />
                )}
              </>
            ) : (
              <>
                {/* plan-20261025-shell（需求 2）：分组视图——按最近活动分成「今天 / 昨天 / 近 7 天 / 近 30 天 / 更早」，
                    行首是所属项目的图标；按名称排序时时间分组没有意义，退回一条「任务」列表 */}
                {sort === "name" ? (
                  <>
                    <div className="sb-section-label">{onlyRunning ? t("sidebar.section_running") : t("sidebar.section_tasks")}</div>
                    {filteredSessions.map((s) => renderSessionRow(s, false, false, true))}
                  </>
                ) : (
                  timeGroups.map(([bucket, list]) => (
                    <div key={bucket} className="sb-time-group">
                      <div className="sb-section-label">{t(`sidebar.bucket_${bucket}`)}</div>
                      {renderBucket(bucket, list)}
                    </div>
                  ))
                )}
                {filteredSessions.length === 0 && pinnedSessions.length === 0 && (
                  onlyRunning ? (
                    <Empty size="sm" title={t("sidebar.empty_running")} />
                  ) : (
                    <Empty size="sm" title={t("sidebar.empty_sessions")}
                      action={<button className="btn btn-secondary btn-sm" onClick={() => onChange("chat")}><IconPlus size={13} /> {t("sidebar.create_first_task")}</button>} />
                  )
                )}
              </>
            )}
            </div>
            )}
          </SidebarList>
        </>
      )}

      <WorktreeCreateDialog
        open={worktreeFor != null}
        subtitle={worktreeFor ? `基于「${worktreeFor.name || worktreeFor.path}」创建` : undefined}
        withName
        explain="在单独的目录里检出新分支，并行尝试方案时不会干扰主工作区；合并回主分支可在侧栏完成。"
        loadRepos={worktreeFor ? () => api.listRepoCandidates(worktreeFor.id) : undefined}
        onClose={() => setWorktreeFor(null)}
        onCreate={async (opts) => {
          const parent = worktreeFor;
          if (!parent) return;
          const res = await api.createWorktreeForProject(parent.id, opts);
          await loadBootstrap();
          onWorktreeCreated(parent, res.name, res.branch);
        }}
      />

      {/* plan-20261213-sidebar-ux：底部「已归档」入口，排版对齐协作侧栏的底部两行结构 */}
      <div className="sb-archived-entry">
        <button
          type="button"
          className={"sb-user-settings sb-archived-toggle" + (archived ? " active" : "")}
          aria-pressed={archived}
          onClick={() => setArchived(!archived)}
        >
          <IconArchive size={16} />
          <span>{archived ? t("sidebar.back_to_list") : t("sidebar.archived")}</span>
          {!archived && archivedSessions.length > 0 && <Badge size="xs">{archivedSessions.length}</Badge>}
        </button>
      </div>

      {/* 底部设置入口 */}
      <div className="sb-userbar">
        <Tooltip content={t("cmd.settings")}><button className={`sb-user-settings${active === "settings" ? " active" : ""}`} onClick={() => onChange("settings")}><IxSettings size={16} /><span>{t("cmd.settings")}</span></button></Tooltip>
        <UpdateBadge />
      </div>


      <ConfirmDialog
        open={confirmDelete !== null}
        title={t("common.delete_session_title")}
        message={t("common.delete_session_msg", { title: confirmDelete?.title || t("titlebar.new_task") })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={async () => { if (confirmDelete) await deleteSession(confirmDelete.id); setConfirmDelete(null); }}
        onCancel={() => setConfirmDelete(null)}
      />

      {/* plan-282-1441（#5）：工作树合并 / 删除 */}
      <MergeDialog
        open={mergeWorktree != null}
        direction={mergeDirection}
        worktree={mergeWorktree ? {
          id: mergeWorktree.id,
          name: mergeWorktree.name,
          path: mergeWorktree.path,
          branch: mergeWorktree.worktree_branch ?? null,
          parent_project_id: mergeWorktree.parent_project_id ?? null,
          parent_path: null,
          dirty: false,
          ahead: 0,
          behind: 0,
        } : null}
        onClose={() => setMergeWorktree(null)}
        onMerged={() => { setMergeWorktree(null); void loadBootstrap(); }}
      />
      <ConfirmDialog
        open={dropWorktree !== null}
        busy={removingTree}
        title="删除工作树"
        message={
          `将移除工作树「${dropWorktree?.name ?? ""}」的登记。普通模式可能永久删除目录、关联会话与本地分支 ` +
          `${dropWorktree?.worktree_branch || "（工作树分支）"}。留存模式会另存目录并保留分支。`
        }
        confirmLabel="删除"
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => { if (dropWorktree) void handleDeleteWorktree(dropWorktree, false); }}
        onCancel={() => setDropWorktree(null)}
      />
    </nav>
  );
}

export { type NavKey } from "./Sidebar.shared";
