import { SessionLinePort } from "../plugins/SessionLinePort";
import { IxWorkflow } from "./iconkit/StackIcons";
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { projectLookup } from "../../../frontend/src/core/sessionIndex";
import { createPortal } from "react-dom";
import type { ProjectOut, SessionOut } from "../api/client";
import { api } from "../api/client";
import { useChatStore } from "../store/chat";
import { formatRelativeTime } from "../utils/time";
import { Collapse, Input, Tooltip } from "./ui";
import { ProjectIcon } from "./project/ProjectIcon";
import { WaitingIcon } from "./iconkit/WaitingIcon";
import { waitingOf } from "../utils/sessionWaiting";
import {
    IconChevronDown, IconPencil, IconMoreHorizontal, IconPin, IconCopy, IconArchive, IconGitBranch, IconTrash,
    IconRotateCcw,
  } from "./icons";
import { WORKFLOW_STATE_LABEL, sessionBusy, type SidebarProps } from "./Sidebar.shared";
import { useSidebarSessionLists } from "./Sidebar.SessionLists";

/** 悬停只更新这一行的两个操作按钮，不重新构造整个侧栏、菜单与所有项目。 */
function SessionFrame({ className, onClick, children }: {
  className: string; onClick: () => void; children: (armed: boolean) => ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  return <div className={className} onClick={onClick} data-actions-armed={armed ? "" : undefined}
    onPointerEnter={() => setArmed(true)} onPointerLeave={() => setArmed(false)}
    onPointerCancel={() => setArmed(false)}>
    {children(armed)}
  </div>;
}

function useSidebarSessionRows(viewProps: SidebarProps) {
  const fromSessionLists = useSidebarSessionLists(viewProps);
  const { togglePin, closeSessionMenu, openSessionMenu, restoreArchivedSession } = fromSessionLists;
  const {
    onSessionFocus, t, language, projects, currentSessionId, subsessionsByParent, hasPendingOf, switchSession,
    forkSession, forkingSessions, busyIds, onlyRunning, restoringId, renaming, setRenaming, collapsedSubs,
    toggleSubs, menuFor, menuPos, sessionMenuRef, setConfirmDelete, pageMode,
    renameInputRef, allowRenameBlurRef, commitRename,
  } = fromSessionLists.fromProjects;
  const byProject = useMemo(() => projectLookup(projects), [projects]);

  /** plan-156-620：主会话与子会话共用同一套行渲染（悬停跑马灯、置顶、归档、三点菜单完全一致），
   *  子会话只多一级缩进；`child` 时不再向下展开子级，也不提供分支 / 工作树（它们属于主会话）。
   *  `inPinnedSection`：该行渲染在「置顶」分区里——分区标题已表达状态，行内不再常驻钉子；
   *  此时子会话也不再缩进（它已脱离父会话组，缩进会让人误以为上一条是它的父级）。 */
  const renderSessionRow = (s: SessionOut, child: boolean, inPinnedSection = false, showProject = false) => {
    const isCurrent = s.id === currentSessionId && !pageMode;
    /** plan-20261025-shell（需求 2）：不在项目分组下的会话行（置顶分区 / 分组视图）行首显示所属项目的图标，
     *  一眼看出它属于哪个项目；悬停时同一槽位换成置顶按钮（运行中 / 等待态仍优先显示状态） */
    const proj = showProject ? byProject(s.project_id) : undefined;
    const editing = renaming?.id === s.id;
    // plan-156-619 S5：主会话下的子会话（不含子会话自身——子项不再向下嵌套，一层扁平）
    // plan-156-623：已置顶的子会话移到「置顶」分区，父组里不再重复显示。
    // plan-522-2209：children 的计算必须在等待态判定之前——父行的等待态要聚合子会话。
    const children = !child && s.side_parent_id == null
      ? [...(subsessionsByParent[s.id] || [])]
        .filter((c) => !c.pinned && (!onlyRunning || sessionBusy(c, busyIds)))
        .sort((a, b) => a.id - b.id)
      : [];
    const busy = sessionBusy(s, busyIds);
    // plan-522-2209：等待态优先级最高，且父行要连带子会话——
    // 「父亲自身计划待确认」与「任一子会话在等我」都属于「有东西等我处理」。
    const waiting = waitingOf(s, hasPendingOf)
      || children.some((c) => waitingOf(c, hasPendingOf));
    // plan-156-620：当前就在某个子会话里时强制展开，避免活动会话被折叠藏起来
    const subsOpen = !collapsedSubs.has(s.id) || children.some((c) => c.id === currentSessionId);
    const childRunning = children.some((c) => sessionBusy(c, busyIds));
    const indent = child && !inPinnedSection;
    const classes = `sb-session${indent ? " sb-subsession" : ""}${isCurrent ? " active" : ""}${menuFor === s.id ? " menu-open" : ""}`;
    return (
      <Fragment key={s.id}>
      {viewProps.nativeNavigation&&!editing ? <SessionLinePort
        className={classes} project={proj} title={s.title || t("sidebar.new_task")} tip={s.title || `会话 ${s.id}`}
        current={isCurrent} busy={busy} pinned={!!s.pinned} menuOpen={menuFor===s.id}
        time={formatRelativeTime(s.last_activity_at, language)}
        wait={waiting?(s.plan_awaiting?"计划待确认，等你看过再决定是否执行":"有子任务在等你处理"):undefined}
        count={children.length} expanded={subsOpen} running={childRunning} restore={false}
        workflow={s.workflow_state || undefined}
        workflowLabel={s.workflow_state?WORKFLOW_STATE_LABEL[s.workflow_state]:undefined}
        pinLabel={s.pinned?t("sidebar.ctx_unpin"):t("sidebar.ctx_pin")}
        archiveLabel={t("sidebar.ctx_archive")} archiveTip={busy?t("sidebar.archive_disabled"):t("sidebar.ctx_archive")}
        moreLabel={t("sidebar.ctx_more")}
        action={(action,button)=>{
          switch(action){
            case "pin":togglePin(s);return;
            case "children":toggleSubs(s.id);return;
            case "menu":if(button)openSessionMenu(button,s.id);return;
            case "archive":if(!busy)void useChatStore.getState().archiveSession(s.id);return;
            case "open":switchSession(s.id);onSessionFocus();return;
          }
        }} /> :
      <SessionFrame
        className={classes}
        onClick={() => { if (editing) return; switchSession(s.id); onSessionFocus(); }}
      >{(armed) => <>
        {/* plan-156-619 修复：行首固定槽位，悬停时淡入置顶按钮。
            已置顶与未置顶共用同一枚图钉图标（用户明确要求「非置顶图标」），
            状态差异只由颜色（accent）与 tooltip 文案表达，不换图标形状。
            plan-156-623：已置顶的行统一在「置顶」分区，那里不再重复钉子（分区标题已表达状态）。
            plan-522-2209：三分支且等待态最高优先——等待时置顶按钮根本不渲染，
            悬停也就无从把它替换掉（用户明确要求「hover 不被置顶图标替换」）。 */}
        <span className={"sb-session-slot" + (proj ? " has-proj" : "")}>
          {waiting ? (
            <Tooltip content={s.plan_awaiting ? "计划待确认，等你看过再决定是否执行" : "有子任务在等你处理"} side="top">
              <WaitingIcon size={15} label="等待处理" />
            </Tooltip>
          ) : busy ? (
            <span className="sb-session-pulse on" aria-hidden="true" />
          ) : (
            <>
            {proj && <ProjectIcon icon={proj.icon} color={proj.color} size={14} className="sb-slot-proj" />}
            <Tooltip content={s.pinned ? t("sidebar.ctx_unpin") : t("sidebar.ctx_pin")} side="top">
              {/* plan-156-622：改用 button——旧实现是 span+role，键盘不可达；
                  is-armed 由行的 pointerenter 驱动，不依赖 CSS :hover 的重算时机（快速移入后点击不会点空）。 */}
              <button
                type="button"
                className={"sb-slot-pin"
                  + (s.pinned ? " is-pinned" : "")
                  + (armed ? " is-armed" : "")}
                aria-label={s.pinned ? t("sidebar.ctx_unpin") : t("sidebar.ctx_pin")}
                aria-pressed={s.pinned}
                onClick={(e) => { e.stopPropagation(); togglePin(s); }}
              >
                <IconPin size={13} />
              </button>
            </Tooltip>
            </>
          )}
        </span>

        {/* plan-20261016-ux（问题 9）：置顶会话只出现在「置顶」分区，分区标题已说明状态，行内不再重复钉子图标 */}
        {editing ? (
          <Input className="sb-rename-input" ref={renameInputRef} autoFocus value={renaming.value} onFocus={(e) => e.target.select()}
            onChange={(e) => setRenaming({ id: s.id, value: e.target.value })}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onBlur={() => {
              const el = renameInputRef.current;
              window.setTimeout(() => {
                if (!el || !document.contains(el)) return;      // 已提交/卸载
                if (document.activeElement === el) return;       // 焦点还在（未真失焦）
                if (allowRenameBlurRef.current) { allowRenameBlurRef.current = false; commitRename(s.id, s.title || ""); return; }
                // 被动失焦（列表刷新/重排）→ 恢复焦点继续编辑，不再让重命名"半途而废"
                el.focus();
                el.select();
              }, 120);
            }}
            onKeyDown={(e) => {
              const native = e.nativeEvent as KeyboardEvent & { isComposing?: boolean };
              // S1：中文输入法选词回车不算提交（isComposing / keyCode 229）
              if (e.key === "Enter" && !native.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                allowRenameBlurRef.current = true;
                commitRename(s.id, s.title || "");
                return;
              }
              if (e.key === "Escape") { e.preventDefault(); setRenaming(null); }
            }} />
        ) : (
          <Tooltip content={s.title || `会话 ${s.id}`}>
          <span className="sb-session-title" role="button" tabIndex={0} aria-current={isCurrent ? "page" : undefined}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") { e.preventDefault(); e.currentTarget.click(); }
            }}
          >
            <span className="sb-title-inner">{s.title || t("sidebar.new_task")}</span>
          </span>
          </Tooltip>
        )}
        {/* plan-156-620：历史子会话折叠开关（plan-549-2281 起不再产生新子会话）。
            这些是升级前已派发的挂靠会话——只保留「看与打开」的能力，不提供新建入口；
            文案用中性的「历史子会话」，不再暗示「并行执行」。
            plan-20261018-sidebar-toggle：由「数量 + 箭头」胶囊改为与行尾归档 / 三点同规格的
            20px 图标按钮——胶囊比图标宽 15px，且与行尾图标相隔 18px（行 gap 8 + 槽位左空 10），
            视觉上明显偏散；数量移入 Tooltip，图标只剩折叠箭头。 */}
        {children.length > 0 && !editing && (
          <Tooltip
            content={`${children.length} 个历史子会话 · ${subsOpen ? "收起" : "展开"}`}
            side="top"
          >
            <button
              type="button"
              className={"sb-sub-toggle" + (childRunning ? " is-running" : "")}
              aria-expanded={subsOpen}
              aria-label={`${children.length} 个历史子会话，${subsOpen ? "收起" : "展开"}`}
              onClick={(e) => { e.stopPropagation(); toggleSubs(s.id); }}
            >
              <IconChevronDown size={13} />
            </button>
          </Tooltip>
        )}
        {/* plan-156-619 S1：工作流标记从「标题左侧」移到「标题右侧、时间之前」——
            它此前与运行指示并排，两者同时出现会把标题起点往右推，破坏与项目名的左对齐。 */}
        {s.workflow_state && (
          <span
            className={"sb-session-wf is-" + s.workflow_state}
            aria-label={WORKFLOW_STATE_LABEL[s.workflow_state]}
          >
            <IxWorkflow size={12} />
          </span>
        )}
        {/* plan-156-620：行尾固定宽度槽位——平时显示时间，悬停 / 菜单打开时同一位置换成归档与三点按钮。
            槽位宽度不变，标题与子会话开关不会因悬停而位移（此前时间隐藏、按钮出现会让左侧元素跳动）。 */}
        <span className="sb-session-trail">
          <span className="sb-session-time">{formatRelativeTime(s.last_activity_at, language)}</span>
          {/* v7: 一键归档（三点菜单图标左侧）。运行中的会话禁止归档。
              plan-156-622：改 button，并用 is-armed 跟随行 hover；归档会改数据，
              因此仍保持「看不见不可点」，仅 ⋯ 常驻命中。 */}
          <Tooltip content={sessionBusy(s, busyIds) ? t("sidebar.archive_disabled") : t("sidebar.ctx_archive")} side="top">
            <button
              type="button"
              className={"sb-session-actions sb-session-archive"
                + (sessionBusy(s, busyIds) ? " disabled" : "")
                + (armed ? " is-armed" : "")}
              aria-label={t("sidebar.ctx_archive")}
              aria-disabled={sessionBusy(s, busyIds)}
              onClick={(e) => {
                e.stopPropagation();
                if (sessionBusy(s, busyIds)) return;
                // plan-20261025-shell（需求 8）：统一归档动作——归档的是当前会话时自动回退
                void useChatStore.getState().archiveSession(s.id);
              }}
            >
              <IconArchive size={14} />
            </button>
          </Tooltip>
          {/* plan-156-622：⋯ 常驻可点（只靠 opacity 淡入）——它只弹菜单、不改数据，
              常驻命中可以彻底避开「悬停太早/太快→样式没跟上→点空」的时序问题。 */}
          <Tooltip content={t("sidebar.ctx_more")} side="top">
            <button
              type="button"
              className={"sb-session-actions sb-session-more" + (menuFor === s.id ? " is-open" : "")}
              aria-label={t("sidebar.ctx_more")}
              aria-haspopup="menu"
              aria-expanded={menuFor === s.id}
              onClick={(e) => { e.stopPropagation(); openSessionMenu(e.currentTarget, s.id); }}
            >
              <IconMoreHorizontal size={14} />
            </button>
          </Tooltip>
        </span>
      </>}</SessionFrame>}
        {/* plan-156-622：菜单 portal 到 body——旧实现挂在行内，子会话行会被
            .sb-subsessions-inner 的 overflow:hidden 整体裁掉（DOM 里有菜单、屏幕上看不见），
            用户看到的就是「三个点点击无反应」。 */}
        {menuFor === s.id && createPortal(
          <div
            ref={sessionMenuRef}
            className="context-menu sb-context-menu sb-floating-menu"
            style={menuPos ?? undefined}
            role="menu"
            aria-label={t("sidebar.ctx_more")}
            onClick={(e) => { e.stopPropagation(); closeSessionMenu(); }}
          >
            <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { setRenaming({ id: s.id, value: s.title || "" }); closeSessionMenu(); }}><IconPencil size={13} /> {t("sidebar.ctx_rename")}</div>
            {!child && <div role="menuitem" tabIndex={-1} className={"context-menu-item" + (forkingSessions[s.id] ? " disabled" : "")} aria-disabled={!!forkingSessions[s.id]} onClick={() => { if (forkingSessions[s.id]) return; void forkSession(s.id); onSessionFocus(); }}><IconCopy size={13} /> {forkingSessions[s.id] ? "正在创建分支…" : t("sidebar.ctx_fork")}</div>}
            <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { togglePin(s); closeSessionMenu(); }}><IconPin size={13} /> {s.pinned ? t("sidebar.ctx_unpin") : t("sidebar.ctx_pin")}</div>
            {!child && <div role="menuitem" tabIndex={-1} className="context-menu-item" onClick={() => { api.createWorktree(s.id); closeSessionMenu(); }}><IconGitBranch size={13} /> {t("sidebar.ctx_worktree")}</div>}
            <div role="menuitem" tabIndex={-1}
              aria-disabled={sessionBusy(s, busyIds)}
              className={"context-menu-item" + (sessionBusy(s, busyIds) ? " disabled" : "")}
              onClick={() => {
                if (sessionBusy(s, busyIds)) return;
                closeSessionMenu();
                void useChatStore.getState().archiveSession(s.id);
              }}
            ><IconArchive size={13} /> {t("sidebar.ctx_archive")}</div>
            <div className="context-menu-divider" />
            <div role="menuitem" tabIndex={-1} className="context-menu-item danger" onClick={() => { setConfirmDelete(s); closeSessionMenu(); }}><IconTrash size={13} /> {t("sidebar.ctx_delete")}</div>
          </div>,
          document.body,
        )}
      {/* plan-156-619 S5：父会话下缩进一级列出历史子会话（一层扁平，不再向下嵌套）。
          几何与普通会话行一致（同一 20px 状态槽），只多一个「子会话」细标识——
          不加色块、不加左侧竖线（项目规则禁止装饰性竖线表达层级）。
          plan-549-2281：子会话的创建入口已下线，这里保留展示，升级前的挂靠会话仍然可打开。 */}
      {/* plan-20261019-motion-sweep：展开 / 收起改用统一 Collapse（--dur-3 + emphasized-decel，带淡入淡出），
          此前自带的 grid 过渡只有 --dur-2 的 120ms，视觉上几乎等同瞬切。 */}
      {children.length > 0 && (
        <Collapse open={subsOpen} className="sb-subsessions">
          <div className="sb-subsessions-inner">
            {children.map((c) => renderSessionRow(c, true))}
          </div>
        </Collapse>
      )}
      </Fragment>
    );
  };

  /** 列表入口（可直接传给 `.map`：不能把下标误当成 child 参数） */
  const renderSession = (s: SessionOut) => renderSessionRow(s, false);

  /** plan-20261213-sidebar-ux：已归档视图的会话行——点击整行或行尾恢复按钮都会恢复并回到列表。 */
  const renderArchivedRow = (s: SessionOut, g: { icon: ProjectOut["icon"]; color: ProjectOut["color"] }) => {
    const busy = restoringId === s.id;
    const restore = () => { if (!busy) void restoreArchivedSession(s); };
    if(viewProps.nativeNavigation)return <SessionLinePort key={s.id}
      className={"sb-session sb-archived-row"+(busy?" is-busy":"")} project={g}
      title={s.title||t("sidebar.new_task")} tip={s.title||`会话 ${s.id}`}
      current={false} busy={busy} pinned={false} menuOpen={false}
      time={formatRelativeTime(s.last_activity_at,language)}
      count={0} expanded={false} running={false} restore
      pinLabel="" archiveLabel={t("sidebar.restore_session")} archiveTip={t("sidebar.restore_session")}
      moreLabel="" action={()=>restore()} />;
    return (
      <div key={s.id} className={"sb-session sb-archived-row" + (busy ? " is-busy" : "")} onClick={restore}>
        <span className="sb-session-slot">
          <ProjectIcon icon={g.icon} color={g.color} size={14} />
        </span>
        <Tooltip content={s.title || `会话 ${s.id}`}>
          <span className="sb-session-title" role="button" tabIndex={0}
            aria-label={t("sidebar.restore_session") + " " + (s.title || "")}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") { e.preventDefault(); restore(); }
            }}>
            <span className="sb-title-inner">{s.title || t("sidebar.new_task")}</span>
          </span>
        </Tooltip>
        <span className="sb-session-trail">
          <span className="sb-session-time">{formatRelativeTime(s.last_activity_at, language)}</span>
          <Tooltip content={t("sidebar.restore_session")} side="top">
            <button
              type="button"
              className="sb-session-actions sb-session-archive"
              aria-label={t("sidebar.restore_session")}
              onClick={(e) => { e.stopPropagation(); restore(); }}
            >
              <IconRotateCcw size={14} />
            </button>
          </Tooltip>
        </span>
      </div>
    );
  };
  return { fromSessionLists, renderSessionRow, renderSession, renderArchivedRow } as const;
}

export { useSidebarSessionRows };
