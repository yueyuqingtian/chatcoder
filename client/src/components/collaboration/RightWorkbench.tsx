/** plan-20261213-collab-overhaul：协作右侧五标签工作台（成员与上下文 / 工具与活动 / 文件 / Git / 记录）。
 *  遵循 AGENTS §2.1：吸顶头纯色不透明、按钮间距清晰、危险操作收进更多菜单、会话级视图按 room.id 重建。 */
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { RoomActivityFilters, RoomNavigation, RoomRecords } from "../../plugins/RoomWorkbench";
import { useRoomPage } from "../../plugins/RoomPager";
import { WorkbenchFiles } from "./WorkbenchFiles";
import { useChatStore } from "../../store/chat";
import { ConfirmDialog } from "../ConfirmDialog";
import { IconChevronDown } from "../icons";
import { MemberUsage } from "./WorkbenchParts";
import { earlierRounds } from "../../../../frontend/src/core/roomFeed";
import { groupActivity, historyTarget, memberUsage, orderedActivity, roundSummary, runningActivities, withCurrentActivity } from "./workbenchData";
import { useMemberActions } from "./useMemberActions";
import { Changes, useWorkspaceChanges } from "./Changes";
import { operationKind, projectFile, type PreviewRequest, type FileChange } from "./operations";
import { Badge, Button, Collapse, Input, Menu, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import {
  formatDuration,
  jobKeyOf,
  liveStageText,
  names,
  relativeTime,
  statusLabel,
  type AccountProvider,
  type Agent,
  type HandoffInfo,
  type Job,
  type Member,
  type Room,
  type Round,
} from "./model";
import { quotaTone } from "./AccountQuotaPanel";
import { ModelSwitcher } from "./ModelSwitcher";
import { ToolRow } from "./Progress";
import { RoleBadge } from "./RoleManagerPanel";
import { botApi, useBot } from "./store";

const legacy = typeof location === "undefined" || new URLSearchParams(location.search).get("legacy") === "1";
const GitPanel = lazy(() => legacy
  ? import("../panel/GitPanel").then((m) => ({ default: m.GitPanel }))
  : import("../../plugins/panels/Git").then((m) => ({ default: m.GitPanel })));

export type WorkbenchTab = "overview" | "activity" | "files" | "git" | "history";

type Props = {
  room: Room;
  rows: Round[];
  last?: Round;
  latestByAgent: Partial<Record<Agent, Job>>;
  more: boolean;
  running: boolean;
  visible: boolean;
  wideFiles: boolean;
  setWideFiles: (wide: boolean) => void;
  tab: WorkbenchTab;
  onTabChange: (tab: WorkbenchTab) => void;
  previewRequest?: PreviewRequest;
  onSelectFile: (path: string | null, options?: Omit<PreviewRequest, "id" | "path">) => void;
  onAttachFile: (path: string) => void;
  onAddMember: () => void;
  onAssign: (agent: Agent) => void;
  onInspect: (agent: Agent) => void;
  onSwitchAccount?: (provider: AccountProvider) => void;
  onEditRoles?: () => void;
  onSolo: (member: Member) => void;
  onLocate: (row: Round, target: string) => void;
  onEarlier: () => void;
  onExport: () => void;
  onSettings: (tab: string) => void;
  onError: (msg: string) => void;
};

const TABS: Array<{ id: WorkbenchTab; label: string; glyph: "team" | "terminal" | "fileText" | "branches" | "history" }> = [
  { id: "overview", label: "成员", glyph: "team" },
  { id: "activity", label: "活动", glyph: "terminal" },
  { id: "files", label: "文件", glyph: "fileText" },
  { id: "git", label: "Git", glyph: "branches" },
  { id: "history", label: "记录", glyph: "history" },
];

export function RightWorkbench({
  room,
  rows,
  last,
  latestByAgent,
  more,
  running,
  visible,
  wideFiles,
  setWideFiles,
  tab,
  onTabChange,
  previewRequest,
  onSelectFile,
  onAttachFile,
  onAddMember,
  onAssign,
  onInspect,
  onSwitchAccount,
  onEditRoles,
  onSolo,
  onLocate,
  onEarlier,
  onExport,
  onSettings,
  onError,
}: Props) {
  const { id, members } = room;
  const accounts = useBot((s) => s.accounts);
  const roles = useBot((s) => s.roles);
  const panelId = useId();
  const { pending, setPending, saving, moveMember, confirmMemberAction, memberIssue, reread } =
    useMemberActions(room, running, onError);
  const memberBusy = saving || Boolean(memberIssue);
  const single = members.length === 1;
  const root = useChatStore((s) => s.projects.find((p) => p.id === room.project)?.path ?? "");
  // plan-20261213-files-unified：由消息、Git、文件树共享房间内同一份选择，跨标签切换不丢当前文件。
  const changeKey = useMemo(() => [last?.id, ...(last?.jobs ?? []).flatMap(job =>
    [job, ...(job.subagents ?? [])].map(task => [task.files?.length ?? 0, task.tools?.filter(t =>
      t.state === "done" && ["command", "write"].includes(operationKind(t))).length ?? 0].join(":"))
  )].join("|"), [last]);
  const [revision, setRevision] = useState(changeKey);
  useEffect(() => {
    if (!running) { setRevision(changeKey); return; }
    const timer = window.setTimeout(() => setRevision(changeKey), 520);
    return () => window.clearTimeout(timer);
  }, [changeKey, running]);
  const workspace = useWorkspaceChanges(room.project, root, rows,
    visible && (tab === "overview" || tab === "files"), running, changeKey);
  function preview(path: string | null, options?: Omit<PreviewRequest, "id" | "path">) {
    if (options?.resource) {
      onSelectFile(path || options.title || "附件", options);
      onTabChange("files");
      return;
    }
    const rel = path ? projectFile(path, root) : "";
    if (path && !rel) { onError("仅支持查看本项目内的文件。"); return; }
    onSelectFile(rel || null, options);
    onTabChange("files");
  }
  function focusDiff(change: FileChange) {
    preview(change.path, { mode: "diff", staged: change.staged });
  }

  // ── 活动筛选状态 ──
  const [agentFilter, setAgentFilter] = useState<Agent | "all">("all");
  const [kindFilter, setKindFilter] = useState<"all" | "running" | "write" | "failed">("all");
  const scroll = useRef<HTMLDivElement>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoff, setHandoff] = useState<HandoffInfo | null>(null);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const [handoffTry, setHandoffTry] = useState(0);

  // ── 记录筛选 ──
  const [histQuery, setHistQuery] = useState("");

  // 工具活动全局列表（按时间倒序，实时进行中的置顶）
  const showActivity = visible && tab === "activity";
  const history = earlierRounds(rows);
  const current = rows.at(-1);
  const pastActivity = useMemo(() => orderedActivity(showActivity ? history : []), [history, showActivity]);
  const { items: activities, byAgent } = useMemo(() =>
    withCurrentActivity(pastActivity, showActivity ? current : undefined), [pastActivity, current, showActivity]);
  // 已移出成员的工具仍属于历史记录；只有在筛选列表确实消失时才重置。
  const filterAgents = useMemo(() => [...new Set([...members.map((m) => m.agent), ...byAgent])], [members, byAgent]);
  const selectedAgent = agentFilter !== "all" && !filterAgents.includes(agentFilter) ? "all" : agentFilter;
  // 仅角标可见时不为整份历史分配条目、再对全部已完成的工具做排序。
  const previousRunning = useMemo(() => visible ? runningActivities(history) : 0, [history, visible]);
  const runningToolsCount = useMemo(() => previousRunning + (
    visible && current ? runningActivities([current]) : 0), [visible, current, previousRunning]);

  const filteredActivities = useMemo(() => {
    if (selectedAgent === "all" && kindFilter === "all") return activities;
    return activities.filter((entry) => {
      if (selectedAgent !== "all" && entry.agent !== selectedAgent) return false;
      if (kindFilter === "running" && entry.tool.state !== "running") return false;
      if (kindFilter === "write" && operationKind(entry.tool) !== "write") return false;
      if (kindFilter === "failed" && entry.tool.state !== "failed") return false;
      return true;
    });
  }, [activities, selectedAgent, kindFilter]);

  // 打开「交接上下文」时按需拉取最新快照
  useEffect(() => {
    if (!visible || !handoffOpen || tab !== "activity") return;
    setHandoffFailed(false);
    setHandoff(null);
    let alive = true;
    void botApi
      .handoff(id)
      .then((res) => {
        if (alive) setHandoff(res);
      })
      .catch(() => {
        if (alive) setHandoffFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [handoffOpen, tab, id, rows.length, last?.running, handoffTry, visible]);

  const pendingLabel = pending?.agent ? names[pending.agent] : "全部成员";

  const showHistory = visible && tab === "history";
  const filteredRounds = useMemo(() => {
    if (!showHistory) return [];
    const q = histQuery.trim().toLowerCase();
    const list = rows.slice().reverse();
    if (!q) return list;
    return list.filter(
      (r) =>
        r.prompt.toLowerCase().includes(q) ||
        r.jobs.some((j) => names[j.agent].toLowerCase().includes(q) || j.text.toLowerCase().includes(q)),
    );
  }, [rows, histQuery, showHistory]);
  const activityPage = useRoomPage("活动", filteredActivities, 60, selectedAgent + ":" + kindFilter, scroll, showActivity);
  const historyPage = useRoomPage("记录", filteredRounds, 24, histQuery, scroll, showHistory);

  return (
    <div className="co-wb" data-tab={tab}>
      <ConfirmDialog open={Boolean(pending)} busy={saving} danger
        title={pending?.kind === "remove" ? "移出 " + pendingLabel + "？" : "重置" + pendingLabel + "的上下文？"}
        message={pending?.kind === "remove"
          ? "移出后，该成员不再参与此会话的新任务。已有对话记录不会因此删除。"
          : "下次任务将从新上下文开始，无法恢复当前关联。已有对话记录会保留。"}
        confirmLabel={pending?.kind === "remove" ? "移出成员" : "重置上下文"}
        onConfirm={() => void confirmMemberAction()} onCancel={() => setPending(null)} />
      {!legacy ? (
        <RoomNavigation tabs={TABS} current={tab} panel={panelId} files={workspace.changes.length}
          running={runningToolsCount} select={(next, reselect) => {
            if (next === "files" && reselect) preview(null);
            onTabChange(next);
          }} />
      ) : (
        <div className="co-wb-tabs" role="tablist" aria-label="协作工作台">
          {TABS.map((item) => {
            const active = tab === item.id;
            return (
              <Button
                key={item.id}
                type="button"
                role="tab"
                id={panelId + "-" + item.id}
                aria-controls={panelId}
                aria-selected={active}
                size="sm"
                variant={active ? "subtle" : "ghost"}
                className={"co-wb-tab" + (active ? " is-active" : "")}
                aria-label={item.label}
                tabIndex={active ? 0 : -1}
                onKeyDown={(e) => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const next = e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1
                    : (TABS.indexOf(item) + (e.key === "ArrowLeft" ? -1 : 1) + TABS.length) % TABS.length;
                  onTabChange(TABS[next].id);
                  e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                }}
                onClick={() => {
                  if (item.id === "files" && tab === "files") preview(null);
                  onTabChange(item.id);
                }}
              >
                {icon(item.glyph, 14)}
                <span>{item.label}</span>
                {item.id === "files" && workspace.changes.length > 0 && (
                  <Badge size="xs">{workspace.changes.length}</Badge>
                )}
                {item.id === "activity" && runningToolsCount > 0 && (
                  <Badge size="xs" tone="info">
                    {runningToolsCount}
                  </Badge>
                )}
              </Button>
            );
          })}
        </div>
      )}

      <div key={tab} id={panelId} role="tabpanel" aria-labelledby={panelId + "-" + tab} className="co-wb-body">
        {tab === "overview" && (
          <div className="co-wb-scroll">
            <div className="co-wb-sec-head co-row co-between">
              <strong>协作成员 <span className="co-wb-count">{members.length}</span></strong>
              <div className="co-row co-wb-head-actions">
                {members.length < 3 && action("添加成员", icon("plus", 15), onAddMember, running || memberBusy)}
                <Menu
                  trigger={<Button size="xs" iconOnly icon={icon("more", 15)} disabled={memberBusy} aria-label="成员与上下文管理" />}
                  entries={[
                    ...(onEditRoles
                      ? [{ label: "角色与分工配置", icon: icon("team", 14), onSelect: onEditRoles }]
                      : []),
                    {
                      label: "协作设置",
                      icon: icon("setting", 14),
                      onSelect: () => onSettings("collaboration"),
                    },
                    {
                      label: "导出协作记录 (Markdown)",
                      icon: icon("download", 14),
                      disabled: rows.length === 0,
                      onSelect: onExport,
                    },
                    {
                      label: "重置全员上下文",
                      icon: icon("undo", 14),
                      danger: true,
                      disabled: running || !Object.keys(room.contexts ?? {}).length,
                      onSelect: () => setPending({ kind: "reset" }),
                    },
                  ]}
                />
              </div>
            </div>

            {memberIssue && <div className="co-handoff-body" role="alert">
              <small>{memberIssue}</small>
              <Button size="sm" variant="subtle" disabled={saving} onClick={() => void reread()}>重新读取成员</Button>
            </div>}
            <div className="co-member-cards">
              {members.map((m, idx) => {
                const { job, context: ctxId } = memberUsage(room.contexts, m.agent, latestByAgent[m.agent]);
                const isRunning = job?.state === "running";
                const memberRoles = roles.filter((r) => room.roles_config?.role_owners?.[r.key] === m.agent);
                const activeAcct =
                  m.agent === "codex" || m.agent === "antigravity"
                    ? accounts.find((a) => a.provider === m.agent && a.is_active)
                    : undefined;
                const qTone = quotaTone(activeAcct?.min_remaining_pct);

                return (
                  <div className="co-mcard" key={m.agent} data-running={isRunning}>
                    <div className="co-row co-between co-mcard-top">
                      <Button size="sm" variant="ghost" className="co-mcard-name" aria-label={"查看 " + names[m.agent] + " 的任务与回复"} onClick={() => onInspect(m.agent)}>
                        <Avatar agent={m.agent} size={24} />
                        <span className="co-mcard-title">
                          <b>{names[m.agent]}</b>
                          <small className="co-clip" data-state={job?.state}>
                            {isRunning ? liveStageText(job?.stage) : ctxId ? (job?.continued ? "已续接" : "已建立上下文") : "未建立上下文"}
                          </small>
                        </span>
                      </Button>
                      <div className="co-row co-mcard-ops">
                        {!single && action("指派给 " + names[m.agent], <b>@</b>, () => onAssign(m.agent))}
                        <Menu
                          trigger={<Button size="xs" iconOnly icon={icon("more", 14)} disabled={memberBusy} aria-label={"操作 " + names[m.agent]} />}
                          entries={[
                            {
                              label: "查看任务与回复",
                              icon: icon("inspect", 14),
                              onSelect: () => onInspect(m.agent),
                            },
                            ...((m.agent === "codex" || m.agent === "antigravity") && onSwitchAccount
                              ? [
                                  {
                                    label: "账号额度与切号续接",
                                    icon: icon("user", 14),
                                    onSelect: () => onSwitchAccount(m.agent as AccountProvider),
                                  },
                                ]
                              : []),
                            ...(idx > 0
                              ? [
                                  {
                                    label: "前移一位",
                                    icon: icon("arrowUp", 14),
                                    disabled: running,
                                    onSelect: () => void moveMember(idx, -1),
                                  },
                                ]
                              : []),
                            ...(idx < members.length - 1
                              ? [
                                  {
                                    label: "后移一位",
                                    icon: icon("arrowDown", 14),
                                    disabled: running,
                                    onSelect: () => void moveMember(idx, 1),
                                  },
                                ]
                              : []),
                            {
                              label: "新建独立单聊",
                              icon: icon("message", 14),
                              onSelect: () => onSolo(m),
                            },
                            {
                              label: "重置此成员上下文",
                              icon: icon("undo", 14),
                              disabled: running || !ctxId,
                              danger: true,
                              onSelect: () => setPending({ kind: "reset", agent: m.agent }),
                            },
                            ...(!single
                              ? [
                                  {
                                    label: "移出此成员",
                                    icon: icon("delete", 14),
                                    danger: true,
                                    disabled: running,
                                    onSelect: () => setPending({ kind: "remove", agent: m.agent }),
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </div>
                    </div>

                    <div className="co-mcard-model">
                      <ModelSwitcher
                        room={room}
                        disabled={running || memberBusy}
                        focusAgent={m.agent}
                        onSettings={onSettings}
                        onError={onError}
                        compactLabel
                      />
                      {job?.compacted && (
                        <Badge size="xs" tone="info">
                          已压缩
                        </Badge>
                      )}
                    </div>

                    {memberRoles.length > 0 && (
                      <div className="co-row" style={{ flexWrap: "wrap", gap: 4 }}>
                        {memberRoles.map((r) => (
                          <RoleBadge key={r.key} name={r.name} color={r.color} />
                        ))}
                      </div>
                    )}

                    {(m.agent === "codex" || m.agent === "antigravity") && onSwitchAccount && (
                      <div className="co-row co-between" style={{ gap: 6 }}>
                        <small className="co-clip" style={{ color: "var(--text-3)" }}>
                          {activeAcct ? activeAcct.label : "查看账号与额度"}
                        </small>
                        <Button
                          size="xs"
                          variant={qTone === "danger" ? "primary" : "ghost"}
                          onClick={() => onSwitchAccount(m.agent as AccountProvider)}
                        >
                          {activeAcct?.min_remaining_pct != null
                            ? `剩余 ${activeAcct.min_remaining_pct}% · 切号`
                            : "账号额度"}
                        </Button>
                      </div>
                    )}

                    <MemberUsage key={ctxId} member={m} job={job} context={ctxId} />
                  </div>
                );
              })}
            </div>

            <Changes {...workspace} onPreview={preview} onDiff={focusDiff} onAll={() => {
              preview(null);
            }} />

            <div className="co-wb-sec-head co-row co-between co-wb-sec-gap">
              <strong>本轮进度</strong>
              {last && (
                <small>
                  {last.jobs.filter((j) => j.state === "done").length} / {last.jobs.length} ·{" "}
                  {roundSummary(last)}
                </small>
              )}
            </div>

            <div className="co-tasks">
              {last?.jobs.length ? (
                last.jobs.map((j, i) => {
                  const jKey = jobKeyOf(j, i);
                  return (
                  <Button key={jKey} block size="lg" variant="ghost" className="co-pipe-row" onClick={() => onLocate(last, jKey)}>
                    <span className="co-number" data-state={j.state}>
                      {j.state === "done" ? icon("check", 13) : j.state === "running" ? <span className="co-spin">{icon("loading", 13)}</span> : i + 1}
                    </span>
                    <span className="co-grow">
                      <span className="co-row co-between">
                        <span className="co-row" style={{ gap: 5, minWidth: 0 }}>
                          <b>{names[j.agent]}</b>
                          {j.role_name && <RoleBadge name={j.role_name} color={j.role_color} />}
                        </span>
                        <small className="co-clip" data-state={j.state}>
                          {j.state === "running" ? liveStageText(j.stage, Boolean(last.pending)) : statusLabel[j.state]}
                        </small>
                      </span>
                      <small className="co-clip">
                        {j.step_title || (j.tools.length ? `${j.tools.length} 次工具调用` : last.mode === "parallel" ? "并行独立作答" : i === 0 ? "接收任务" : "接力处理")}
                        {j.started && (j.ended || j.state === "running") ? ` · ${formatDuration(j.started, j.ended)}` : ""}
                      </small>
                    </span>
                  </Button>
                  );
                })
              ) : (
                <p className="co-wb-empty">发送第一条任务后，这里会实时展示各成员的执行步骤与耗时。</p>
              )}
            </div>
          </div>
        )}

        {tab === "activity" && (
          <div ref={scroll} className="co-wb-scroll">
            <div className="co-wb-sticky">
              {!legacy ? (
                <RoomActivityFilters members={filterAgents} member={selectedAgent} kind={kindFilter}
                  pick={setAgentFilter} choose={setKindFilter} />
              ) : <>
                {filterAgents.length > 1 && <div className="co-filter-row co-filter-agents" role="group" aria-label="按成员筛选">
                  <Button size="xs" aria-pressed={selectedAgent === "all"} onClick={() => setAgentFilter("all")}>
                    全部成员
                  </Button>
                  {filterAgents.map((agent) => (
                    <Tooltip key={agent} content={names[agent]}>
                      <Button size="xs" aria-label={names[agent]} aria-pressed={selectedAgent === agent}
                        onClick={() => setAgentFilter(agent)}>
                        <Avatar agent={agent} size={16} />
                        <span>{names[agent]}</span>
                      </Button>
                    </Tooltip>
                  ))}
                </div>}
                <div className="co-filter-row co-filter-states" role="group" aria-label="按工具状态筛选">
                  {(
                    [
                      ["all", "全部"],
                      ["running", "进行中"],
                      ["write", "写入"],
                      ["failed", "失败"],
                    ] as const
                  ).map(([k, label]) => (
                    <Button key={k} size="xs" aria-pressed={kindFilter === k} onClick={() => setKindFilter(k)}>
                      {label}
                    </Button>
                  ))}
                </div>
              </>}
              {activityPage.pager}
            </div>

            <div className="co-handoff-box">
              <Button block size="sm" variant="ghost" aria-expanded={handoffOpen} onClick={() => setHandoffOpen(!handoffOpen)}>
                {icon("stack", 14)}
                <b className="co-grow">交接快照</b>
                <small>{Object.keys(room.contexts ?? {}).length} 个上下文</small>
                <IconChevronDown size={12} className="co-wb-disclosure" />
              </Button>
              <Collapse open={handoffOpen} lazy>
                <div className="co-handoff-body">
                  {handoffFailed ? <div className="co-row co-between">
                    <small role="alert">无法读取交接快照</small>
                    <Button size="xs" onClick={() => setHandoffTry((n) => n + 1)}>重试</Button>
                  </div> : handoff ? (
                    <>
                      <div className="co-handoff-meta">
                        <span>近期全员轮次：最多 {handoff.handoff_rounds} 轮</span>
                        <span>交接上限：{handoff.handoff_max_chars.toLocaleString("zh-CN")} 字</span>
                        <span>附带改动摘要：{handoff.include_tools ? "开启" : "关闭"}</span>
                      </div>
                      {handoff.shared_rounds.length > 0 ? (
                        handoff.shared_rounds.map((sr) => (
                          <div className="co-handoff-round" key={sr.id}>
                            <b className="co-clip">{sr.prompt}</b>
                            {sr.replies.map((rep) => (
                              <small key={rep.agent} className="co-clip">
                                {names[rep.agent]}：{rep.text}
                              </small>
                            ))}
                          </div>
                        ))
                      ) : (
                        <small>尚无可交接的全员轮次；每轮接力时下游会自动收到上游结果。</small>
                      )}
                    </>
                  ) : (
                    <small>正在读取交接上下文…</small>
                  )}
                </div>
              </Collapse>
            </div>

            <div className="co-row co-between co-wb-sec-head">
              <strong>工具活动 <span className="co-wb-count">{filteredActivities.length}</span></strong>
              {(selectedAgent !== "all" || kindFilter !== "all") && (
                <Button size="xs" onClick={() => { setAgentFilter("all"); setKindFilter("all"); }}>清除筛选</Button>
              )}
            </div>
            <div className="co-act-list">
              {filteredActivities.length === 0 ? (
                <p className="co-wb-empty">{activities.length ? "没有符合筛选条件的活动" : "工具调用将在这里显示"}</p>
              ) : (
                groupActivity(activityPage.items).map((group) => {
                  const first = group[0];
                  return (
                    <div className="co-act-item" key={group[group.length - 1].id}>
                      <div className="co-row co-between co-act-meta">
                        <Tooltip content={"定位回复：" + first.round.prompt}>
                          <Button size="xs" variant="ghost" aria-label={"定位 " + names[first.agent] + " 的当轮回复"} onClick={() => onLocate(first.round, first.target)}>
                            <Avatar agent={first.agent} size={15} />
                            <b>{names[first.agent]}</b>
                            {group.length > 1 && <small>{group.length} 次</small>}
                          </Button>
                        </Tooltip>
                        <small>{relativeTime(first.tool.started || first.round.started)}</small>
                      </div>
                      {group.map((entry) => (
                        <ToolRow key={entry.id} tool={entry.tool} root={root} onOpenFile={preview} />
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {tab === "files" && (
          <WorkbenchFiles key={room.id} roomId={room.id} projectId={room.project} root={root}
            workspace={workspace} visible={visible} revision={revision} wide={wideFiles} setWide={setWideFiles}
            request={previewRequest} path={previewRequest?.path ?? null} onSelect={preview} onReference={onAttachFile}/>
        )}

        {tab === "git" && (
          <div className="co-wb-git">
            <Suspense fallback={<p className="co-wb-empty">正在加载 Git 面板…</p>}>
              <GitPanel key={`co-git-${room.id}-${room.project}`} projectId={room.project} visible={visible && tab === "git"}
                workspaceRunning={running} onOpenFile={preview} onCompareFile={(path, staged) => { setWideFiles(true); preview(path,{mode:"diff", staged}); }} />
            </Suspense>
          </div>
        )}

        {tab === "history" && (
          <div ref={scroll} className="co-wb-scroll">
            {!legacy ? (
              <RoomRecords page={historyPage.items} nav={historyPage.nav} query={histQuery} change={setHistQuery}
                download={rows.length ? onExport : undefined} earlier={more ? onEarlier : undefined} locate={onLocate} />
            ) : <>
              <div className="co-wb-sticky">
                <div className="co-row co-wb-query">
                  <Input
                    size="sm"
                    prefix={icon("search", 14)} aria-label="筛选协作轮次或回复"
                    placeholder="筛选协作轮次或回复…"
                    value={histQuery}
                    onChange={(e) => setHistQuery(e.target.value)}
                    clearable
                  />
                  {action("导出 Markdown 报告", icon("download", 14), onExport, rows.length === 0)}
                </div>
                {historyPage.pager}
              </div>
              <div className="co-tasks">
                {filteredRounds.length === 0 && <p className="co-wb-empty">{histQuery.trim() ? "没有匹配的协作记录" : "暂无协作记录"}</p>}
                {historyPage.items.map((r) => {
                  const toolTotal = r.jobs.reduce((n, j) => n + j.tools.length, 0);
                  const modeLabel = r.mode === "parallel" && r.jobs.length > 1 ? "并行" : r.jobs.length > 1 ? "接力" : "定向";
                  return (
                    <Button
                      key={r.id}
                      block
                      size="lg"
                      variant="ghost"
                      className="co-hist-row"
                      disabled={!r.jobs.length}
                      onClick={() => onLocate(r, historyTarget(r, histQuery))}
                    >
                      <span className="co-grow">
                        <span className="co-row co-between">
                          <b className="co-hist-title">{r.prompt}</b>
                          <small className="co-time">{relativeTime(r.started)}</small>
                        </span>
                        <span className="co-row co-hist-meta">
                          <AvatarStack members={[...new Set(r.jobs.map(j => j.agent))].map(agent => ({ agent }))} size={14} />
                          <Badge size="xs">{modeLabel}</Badge>
                          {toolTotal > 0 && <small>{toolTotal} 工具</small>}
                          <Tooltip content={r.jobs.map((j) => names[j.agent] + "：" + statusLabel[j.state]).join(" · ")}>
                            <small className="co-hist-status">{roundSummary(r)}</small>
                          </Tooltip>
                        </span>
                      </span>
                    </Button>
                  );
                })}
                {more && (
                  <Button size="sm" variant="subtle" onClick={onEarlier}>
                    加载更早记录
                  </Button>
                )}
              </div>
            </>}
          </div>
        )}
      </div>
    </div>
  );
}
