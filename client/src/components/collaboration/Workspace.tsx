import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { SidebarList } from "../ui/SidebarList";
import { TIME_BUCKETS, type TimeBucket, timeBucketOf, nextResult } from "../../utils/workspaceNavigation";
import { formatRelativeTime } from "../../utils/time";
import { useChatStore } from "../../store/chat";
import { openProjectDialog } from "../../store/projectDialog";
import type { ProjectOut } from "../../api/client";
import { useCollabMenus } from "./RoomActions";
import { IconChevronDown, IconFolder, IconGitBranch, IconLayers, IconMoreHorizontal, IconPin, IconPlus } from "../icons";
import { ProjectIcon } from "../project/ProjectIcon";
import { Badge, Button, Collapse, Dialog, Input, Menu, PageTransition, Segmented, Tooltip } from "../ui";
import { action, AvatarStack, icon } from "./Common";
import { Conversation } from "./Conversation";
import { liveStageText, modeLabel, names, relativeTime, titleOf, type CollabMode, type Room } from "./model";
import { Setup } from "./Setup";
import { openCollabSocket, useBot } from "./store";

type Props = { onSettings: (tab?: string) => void };
type ViewMode = "project" | "time";
type SortMode = "recent" | "name";

const BUCKET_LABELS: Record<TimeBucket, string> = {
  today: "今天",
  yesterday: "昨天",
  week: "近 7 天",
  month: "近 30 天",
  older: "更早",
};

const ROOM_MODES = {
  solo: { label: "单聊", glyph: "message" },
  relay: { label: "接力", glyph: "arrowRight" },
  parallel: { label: "并行", glyph: "team" },
  orchestrated: { label: "规划", glyph: "apartment" },
} as const;

function rowIdentity(room: Room) {
  const running = room.running || room.waiting;
  const targets = running && room.active_targets?.length ? room.active_targets : room.members.map((m) => m.agent);
  const actors = running && room.active?.length ? room.active.map((item) => item.agent) : targets;
  const configured = (running ? room.active_mode : undefined) ?? room.default_mode ?? "relay";
  const mode: CollabMode | "solo" = configured === "relay" && targets.length === 1 ? "solo" : configured;
  const people = [...new Set(actors)];
  const status = room.waiting ? "等待确认" : room.running ? "执行中" : "";
  const stages = (room.active ?? []).map((item) =>
    `${names[item.agent]} · ${liveStageText(item.stage, room.waiting)}${item.tools ? `（${item.tools} 次工具）` : ""}`);
  return { mode, people, status, stages, fullMode: mode === "solo" ? "单聊专注" : modeLabel[mode] };
}

export function CollaborationSidebar({ onSettings }: Props) {
  const allProjects = useChatStore((s) => s.projects);
  const projects = useMemo(() => allProjects.filter((p) => !p.archived), [allProjects]);
  const selected = useBot((s) => s.project);
  const rooms = useBot((s) => s.rooms);
  const current = useBot((s) => s.id);
  const go = useBot((s) => s.go);

  const [view, setView] = useState<ViewMode>(
    () => (localStorage.getItem("cc.collaboration.sb.view") as ViewMode) || "project",
  );
  const [sort, setSort] = useState<SortMode>(
    () => (localStorage.getItem("cc.collaboration.sb.sort") as SortMode) || "recent",
  );
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [filteredClosed, setFilteredClosed] = useState<number[]>([]);
  const [limits, setLimits] = useState<Record<number, number>>({});
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [searchIdx, setSearchIdx] = useState(0);
  const [archived, setArchived] = useState(false);
  const resultList = useRef<HTMLDivElement>(null);
  const resultId = useId();
  const { archive, restore, roomMenu, projectEntries, createTree, dialogs, setSidebarMenu, menuProps, togglePin } = useCollabMenus(() => setArchived(false));

  const context = (id: string) => {
    const open = (event: MouseEvent | KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setSidebarMenu(id);
    };
    return {
      onContextMenu: open,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) open(event);
      },
    };
  };

  const archivedCount = useMemo(() => rooms.filter((r) => r.archived && projects.some((p) => p.id === r.project)).length, [rooms, projects]);
  const runningCount = useMemo(() => rooms.filter((r) => !r.archived && r.running).length, [rooms]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const visible = useMemo(() => {
    const base = rooms.filter((r) => projectMap.has(r.project) && r.archived === archived && (!onlyRunning || archived || r.running));
    return base.slice().sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (sort === "name") return titleOf(a).localeCompare(titleOf(b), "zh-CN");
      return b.updated - a.updated || b.id - a.id;
    });
  }, [rooms, archived, onlyRunning, sort, projectMap]);

  const activeProject = current == null ? selected : rooms.find((r) => r.id === current)?.project;
  useEffect(() => {
    // plan-20261213-collab-parity：首次读取项目是异步的，保存展开集合而不是对空列表做一次折叠。
    if (activeProject) setExpanded((prev) => new Set(prev).add(activeProject));
  }, [activeProject, current]);

  const pinned = visible.filter((r) => !archived && r.pinned);
  const lists = useMemo(() => {
    const byProject = new Map<number, Room[]>();
    for (const r of visible) {
      if (r.pinned && !archived) continue;
      const list = byProject.get(r.project) ?? [];
      list.push(r);
      byProject.set(r.project, list);
    }
    return byProject;
  }, [visible, archived]);

  const orderedProjects = useMemo(() => {
    const roots: ProjectOut[] = [];
    const trees = new Map<number, ProjectOut[]>();
    for (const p of projects) {
      const parent = p.is_worktree && p.parent_project_id ? projectMap.get(p.parent_project_id) : undefined;
      if (!parent || parent.is_worktree) roots.push(p);
      else {
        const list = trees.get(parent.id) ?? [];
        list.push(p);
        trees.set(parent.id, list);
      }
    }
    const latest = new Map<number, number>();
    for (const r of visible) {
      const key = projectMap.get(r.project)?.parent_project_id ?? r.project;
      latest.set(key, Math.max(latest.get(key) ?? 0, r.running ? Infinity : r.updated));
    }
    roots.sort((a, b) => sort === "name"
      ? (a.name || a.path).localeCompare(b.name || b.path, "zh-CN")
      : (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0));
    return roots.flatMap((p) => [p, ...(trees.get(p.id) ?? [])]);
  }, [projects, projectMap, visible, sort]);

  const filtered = onlyRunning || archived;
  const allClosed = !projects.some((p) => expanded.has(p.id));
  function toggleProject(id: number) {
    if (filtered) {
      setFilteredClosed((prev) => prev.includes(id) ? prev.filter((n) => n !== id) : [...prev, id]);
      return;
    }
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    setLimits((old) => ({ ...old, [id]: 5 }));
  }

  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || e.repeat || !(e.metaKey || e.ctrlKey) ||
          document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch(true);
        setQuery("");
        setSearchIdx(0);
      }
      if (e.key.toLowerCase() === "o") {
        e.preventDefault();
        openProjectDialog();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const create = (id?: number) => {
    setArchived(false);
    go(null, id ?? activeProject ?? undefined);
  };

  const toggleAllFold = () => {
    setExpanded(allClosed ? new Set(projects.map((p) => p.id)) : new Set());
    setLimits({});
  };

  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms
      .filter((r) => !r.archived && projectMap.has(r.project))
      .filter((r) => {
        if (!q) return true;
        const proj = projectMap.get(r.project)?.name ?? "";
        const memberText = r.members.map((m) => `${names[m.agent]} ${m.name}`).join(" ");
        return `${titleOf(r)} ${proj} ${memberText}`.toLowerCase().includes(q);
      })
      .slice(0, 30);
  }, [rooms, query, projectMap]);

  const activeResult = Math.min(searchIdx, Math.max(0, searchResults.length - 1));
  useEffect(() => {
    if (search) resultList.current?.children[activeResult]?.scrollIntoView({ block: "nearest" });
  }, [search, activeResult, query]);

  const timeBuckets = useMemo(() => {
    const nowDate = new Date();
    const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
    const map = new Map<TimeBucket, Room[]>(TIME_BUCKETS.map((k) => [k, []]));
    for (const r of visible) {
      if (!r.pinned) map.get(r.running || r.waiting ? "today" : timeBucketOf(r.updated, todayStart))!.push(r);
    }
    return TIME_BUCKETS.map((k) => ({ key: k, label: BUCKET_LABELS[k], items: map.get(k)! })).filter((b) => b.items.length > 0);
  }, [visible]);

  const renderRoomRow = (r: Room) => {
    const proj = projectMap.get(r.project);
    const isCurrent = current === r.id;
    const label = titleOf(r);
    const activate = () => archived ? restore(r) : go(r.id, r.project);
    const { mode, people, status, stages, fullMode } = rowIdentity(r);
    const modeBadge = ROOM_MODES[mode];
    const summary = [label, proj?.name, fullMode, people.map((agent) => names[agent]).join(" / "), status].filter(Boolean);
    const tooltip = [...summary, ...stages].join(" · ");
    return (
      <div key={r.id} {...context("room-" + r.id)} className={"sb-session" + (isCurrent ? " active" : "")}>
        {!r.waiting && !r.running && !archived && (
          <Tooltip content={r.pinned ? "取消置顶" : "置顶会话"}>
            <Button iconOnly size="xs" icon={<IconPin size={13} />} aria-pressed={Boolean(r.pinned)}
              aria-label={r.pinned ? "取消置顶" : "置顶会话"} onClick={() => togglePin(r)}
              className={"sb-slot-pin" + (r.pinned ? " is-pinned" : "")} />
          </Tooltip>
        )}
        <Tooltip content={tooltip} side="top">
          <Button className="co-row-hit" size="sm" block aria-current={isCurrent ? "page" : undefined}
            aria-label={(archived ? "恢复 " : "") + summary.join(" · ")} onClick={activate}>
            <span className="sb-session-slot co-room-agent-slot" aria-hidden>
              {people.length ? <AvatarStack members={people.map((agent) => ({ agent }))} size={14} />
                : icon(modeBadge.glyph, 14)}
              {status && <span className="co-room-activity" data-state={r.waiting ? "waiting" : "running"}>
                {r.waiting ? "!" : ""}
              </span>}
            </span>
            <span className="sb-session-title"><span className="sb-title-inner">{label}</span></span>
          </Button>
        </Tooltip>
        <span className="sb-session-trail">
          <span className="sb-session-time">{archived ? "恢复" : formatRelativeTime(new Date(r.updated).toISOString())}</span>
          <Tooltip content={archived ? "恢复会话" : "归档会话"}>
            <Button size="xs" iconOnly className="sb-session-actions sb-session-archive" disabled={r.running}
              icon={icon(archived ? "undo" : "archive", 14)} aria-label={archived ? "恢复会话" : "归档会话"}
              onClick={() => archived ? restore(r) : archive(r)} />
          </Tooltip>
          {roomMenu(r, proj)}
        </span>
      </div>
    );
  };

  const renderProject = (p: ProjectOut) => {
    const list = lists.get(p.id) ?? [];
    if (filtered && !list.length) return null;
    const open = filtered ? !filteredClosed.includes(p.id) : expanded.has(p.id);
    const branch = p.is_worktree && p.worktree_branch !== p.name ? p.worktree_branch : null;
    const limit = filtered ? list.length : Math.max(limits[p.id] ?? 5, list.findIndex((r) => r.id === current) + 1);
    const running = rooms.some((r) => r.project === p.id && r.running);
    const name = p.name || p.path.split(/[\\/]/).pop() || p.path;
    return (
      <section key={p.id} className={"sb-project-group" + (p.is_worktree ? " sb-worktree-entry" : "")}>
        <div {...(!archived && context("project-" + p.id))} className={"sb-project" + (p.is_worktree ? " is-wt" : "") + (current == null && selected === p.id ? " current" : "")}>
          <Tooltip content={[name, branch, p.path].filter(Boolean).join(" · ")} side="right">
            <Button className="co-row-hit" block aria-expanded={open} onClick={() => toggleProject(p.id)}>
              <span className="sb-project-slot">
                {p.is_worktree ? <IconGitBranch size={15} /> : <ProjectIcon icon={p.icon} color={p.color} size={15} />}
              </span>
              <span className="sb-project-main">
                <span className="sb-project-name"><span className="sb-title-inner">{name}</span></span>
                {branch && <span className="sb-worktree-tag">{branch}</span>}
              </span>
              {list.length > 0 && <span className="sb-project-count">{list.length}</span>}
            </Button>
          </Tooltip>
          {!archived && <span className="sb-project-tools">
            {!p.is_worktree && <Tooltip content="新建工作树">
              <Button className="sb-project-actions" size="xs" iconOnly icon={<IconGitBranch size={13} />}
                aria-label="新建工作树" onClick={() => createTree(p)} />
            </Tooltip>}
            <Tooltip content={"在 " + name + " 新建协作"}>
              <Button className="sb-project-actions" size="xs" iconOnly icon={<IconPlus size={14} />}
                aria-label="新建协作" onClick={() => create(p.id)} />
            </Tooltip>
            <Menu {...menuProps("project-" + p.id)} entries={projectEntries(p, running)} trigger={
              <Button className="sb-project-actions" size="xs" iconOnly icon={<IconMoreHorizontal size={14} />} aria-label={"管理项目 " + name} />
            } />
          </span>}
        </div>
        <Collapse open={open} lazy>{() => (
          <div className="sb-project-children">
            {list.slice(0, limit).map((r) => renderRoomRow(r))}
            {!list.length && <div className="sb-worktree-empty">还没有协作会话，点 + 开始</div>}
            {list.length > limit && <div className="sb-more-wrapper">
              <Button className="sb-more-btn" size="xs" icon={<IconChevronDown size={12} />}
                onClick={() => setLimits((old) => ({ ...old, [p.id]: limit >= 10 ? list.length : limit + 5 }))}>
                {limit >= 10 ? "展开全部" : "显示更多"}（剩余 {list.length - limit} 项）
              </Button>
            </div>}
          </div>
        )}</Collapse>
      </section>
    );
  };

  return (
    <aside className="sidebar sb sb-v2 co-sidebar">
      <div className="sb-head" aria-hidden />
      <nav className="sb-nav">
        <Button className="sb-nav-item" size="lg" block onClick={() => create()}>
          <span className="sb-nav-icon">{icon("compose", 17)}</span>
          <span className="sb-nav-label">新建协作</span><kbd className="sb-kbd">Ctrl+N</kbd>
        </Button>
        <Button className="sb-nav-item" size="lg" block onClick={() => {
          setQuery("");
          setSearchIdx(0);
          setSearch(true);
        }}>
          <span className="sb-nav-icon">{icon("search", 17)}</span>
          <span className="sb-nav-label">搜索协作</span><kbd className="sb-kbd">Ctrl+K</kbd>
        </Button>
      </nav>

      <div className="sb-viewbar">
        {archived ? (
          <div className="co-row co-between co-grow">
            <strong>已归档 · {archivedCount}</strong>
            <Button size="xs" variant="subtle" onClick={() => setArchived(false)}>
              返回列表
            </Button>
          </div>
        ) : (
          <>
            <Segmented
              size="sm"
              aria-label="协作会话视图"
              value={view}
              onChange={(v) => {
                setView(v);
                localStorage.setItem("cc.collaboration.sb.view", v);
              }}
              options={[
                { value: "time", label: "分组", icon: <IconLayers size={13} /> },
                { value: "project", label: "项目", icon: <IconFolder size={13} /> },
              ]}
            />
            <div className="sb-view-actions">
              {(runningCount > 0 || onlyRunning) && (
                <Tooltip content={onlyRunning ? "显示全部会话" : `仅看运行中（${runningCount}）`}>
                  <Button
                    size="xs"
                    variant={onlyRunning ? "subtle" : "ghost"}
                    aria-pressed={onlyRunning}
                    aria-label={"仅看运行中，" + runningCount + " 个会话"}
                    onClick={() => setOnlyRunning(!onlyRunning)}
                  >
                    <span className="co-spin">{icon("loading", 12)}</span>
                    {runningCount}
                  </Button>
                </Tooltip>
              )}
              {action(
                sort === "recent" ? "当前按最近活跃排序，点击改为按名称" : "当前按名称排序，点击改为按最近活跃",
                icon(sort === "recent" ? "sortDescending" : "sortAscending", 15),
                () => {
                  const next: SortMode = sort === "recent" ? "name" : "recent";
                  setSort(next);
                  localStorage.setItem("cc.collaboration.sb.sort", next);
                },
              )}
              {view === "project" && !filtered &&
                action(
                  allClosed ? "全部展开项目" : "全部收起项目",
                  icon(allClosed ? "expandAlt" : "shrink", 14),
                  toggleAllFold,
                )}
              {action("新建项目", icon("folderAdd", 15), () => {
                create();
                useBot.setState({ project: null });
                openProjectDialog();
              })}
            </div>
          </>
        )}
      </div>

      <SidebarList>
        {pinned.length > 0 && <div className="sb-pinned">
          <div className="sb-section-label">置顶</div>
          {pinned.map((r) => renderRoomRow(r))}
        </div>}
        <div key={view + sort + String(archived)} className="sb-view-pane">
          {view === "project" || archived ? <>
            <div className="sb-section-label">{archived ? "已归档" : onlyRunning ? "运行中" : "项目"}</div>
            {orderedProjects.map(renderProject)}
          </> : sort === "name" ? <>
            <div className="sb-section-label">协作会话</div>
            {visible.filter((r) => !r.pinned).map((r) => renderRoomRow(r))}
          </> : timeBuckets.map((b) => (
            <section key={b.key} className="sb-time-group">
              <div className="sb-section-label">{b.label}</div>
              {b.items.map((r) => renderRoomRow(r))}
            </section>
          ))}
          {!visible.length && (filtered || view === "time") && (
            <p className="co-sb-empty">{archived ? "暂无已归档的协作会话" : onlyRunning ? "当前没有运行中的协作会话" : "还没有协作会话"}</p>
          )}
          {!projects.length && <Button block variant="subtle" icon={icon("folderAdd")} onClick={() => openProjectDialog()}>
            添加项目文件夹
          </Button>}
        </div>
      </SidebarList>

      <footer className="co-sb-footer">
        <Button block size="md" icon={icon("archive", 15)} onClick={() => setArchived(!archived)}>
          <span className="co-grow">{archived ? "返回项目" : "已归档"}</span>
          {!archived && archivedCount > 0 && <Badge size="xs">{archivedCount}</Badge>}
        </Button>
        <div className="co-row co-sb-foot-row">
          <Button block size="md" icon={icon("cluster", 15)} onClick={() => onSettings("collaboration")}>
            协作设置
          </Button>
          {action("全部设置", icon("setting", 15), () => onSettings())}
        </div>
      </footer>

      <Dialog open={search} onClose={() => setSearch(false)} title="搜索协作会话" width={520}>
        <Input
          autoFocus
          aria-label="搜索协作会话"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={searchResults.length > 0}
          aria-controls={resultId}
          aria-activedescendant={searchResults.length ? resultId + "-" + activeResult : undefined}
          placeholder="搜索会话名、项目名、软件或模型…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSearchIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || !searchResults.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setSearchIdx(nextResult(activeResult, searchResults.length, e.key === "ArrowDown" ? 1 : -1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const hit = searchResults[activeResult];
              if (hit) {
                go(hit.id, hit.project);
                setSearch(false);
              }
            }
          }}
          clearable
        />
        <div className="co-results" role="listbox" aria-label="协作搜索结果" ref={resultList} id={resultId}>
          {searchResults.map((r, i) => (
            <Button
              key={r.id}
              size="lg"
              block
              tabIndex={-1}
              role="option"
              id={resultId + "-" + i}
              aria-selected={i === activeResult}
              variant={i === activeResult ? "subtle" : "ghost"}
              onClick={() => {
                go(r.id, r.project);
                setSearch(false);
              }}
            >
              <AvatarStack members={r.members} size={18} />
              <span className="co-grow">
                <b className="co-clip">{titleOf(r)}</b>
                <small className="co-clip">
                  {projectMap.get(r.project)?.name} · {r.members.map((m) => names[m.agent]).join(" / ")}
                </small>
              </span>
              <small className="co-time">{relativeTime(r.updated)}</small>
            </Button>
          ))}
        </div>
      </Dialog>

      {dialogs}
    </aside>
  );
}

export function Collaboration({ onSettings }: Props) {
  const id = useBot((s) => s.id);
  const rooms = useBot((s) => s.rooms);
  const issue = useBot((s) => s.issue);
  const room = rooms.find((r) => r.id === id);
  const running = rooms.some((r) => r.running);
  const reload = useBot((s) => s.reload);
  const loadPrefs = useBot((s) => s.loadPrefs);

  useEffect(() => {
    void reload();
    void loadPrefs();
    useBot.getState().scan();
    window.addEventListener("focus", reload);
    const closeWs = openCollabSocket("/ws/collaboration", (ev) => {
      if (ev.event === "rooms.changed") void reload();
    });
    return () => {
      window.removeEventListener("focus", reload);
      closeWs();
    };
  }, [reload, loadPrefs]);

  useEffect(() => {
    // WebSocket 主驱动，长间隔轮询仅作断线兜底。
    const timer = window.setInterval(() => void reload(), running ? 8000 : 30000);
    return () => window.clearInterval(timer);
  }, [reload, running]);

  return (
    <PageTransition id={id ?? "setup"} className="co-workspace">
      {issue && (
        <div role="alert" className="co-problem co-row">
          <span className="co-grow">{issue}</span>
          <Button size="sm" onClick={() => void reload()}>
            重试
          </Button>
        </div>
      )}
      {room ? (
        <Conversation room={room} key={room.id} onSettings={onSettings} />
      ) : (
        <>
          <header className="co-head">
            <b>新建协作</b>
            <small>多软件单聊 · 接力 · 并行对照</small>
            <span className="co-grow" />
            {action("协作设置", icon("setting", 16), () => onSettings("collaboration"))}
          </header>
          <div className="co-start">{id ? <p>正在读取会话…</p> : <Setup onSettings={onSettings} />}</div>
        </>
      )}
    </PageTransition>
  );
}
