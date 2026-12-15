import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useChatStore } from "../../store/chat";
import { JumpDots } from "../chat/JumpDots";
import type { JumpDotItem } from "../chat/jumpDotsModel";
import { notify } from "../../store/toast";
import { StickyBottom } from "../chat/stickyBottom";
import { ContentWidthResizer } from "../chat/ContentWidthResizer";
import { useContentColumnGeometry } from "../chat/useContentColumnGeometry";
import { clearanceForForm } from "../chat/contentColumnGeometry";
import type { ToolCardForm } from "../chat/toolcard/useToolCardFit";
import { motionDisabled } from "../ui/usePresence";
import { matchesRound } from "./jobFlow";
import { useCollabMenus } from "./RoomActions";
import { IconArrowDown, IconChevronDown, IconChevronUp, IconPanelRight } from "../icons";
import { ResizeHandle } from "../ResizeHandle";
import { Badge, Button, Collapse, Dialog, Input, MarkdownResourceContext, Menu, Tooltip, type MarkdownResourceHost } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { Composer } from "./Composer";
import {
  buildRoomMarkdownExport,
  effortLabel,
  mergeRounds,
  modeLabel,
  names,
  recipients,
  statusLabel,
  titleOf,
  type AccountProvider,
  type Agent,
  type CollabMode,
  type Job,
  type Member,
  type QueuedRound,
  type ResumeStrategy,
  type RolesConfig,
  type Room,
  type Round,
  type SlashAction,
} from "./model";
import { quotaTone } from "./AccountQuotaPanel";
import { AccountSwitchResumeDialog } from "./AccountSwitchResumeDialog";
import { ModelSwitcher } from "./ModelSwitcher";
import type { PreviewRequest } from "./operations";
import { RoleAssignmentEditor } from "./RoleAssignmentEditor";
import { RoleBadge } from "./RoleManagerPanel";
import { RoomToolCard } from "./RoomToolCard";
import { RoundView } from "./Progress";
import { RightWorkbench, type WorkbenchTab } from "./RightWorkbench";
import { Setup } from "./Setup";
import { botApi, openCollabSocket, useBot } from "./store";
import { EMPTY_RESOURCES, replayRecipients, resourceIssue, resourcesFor } from "./inputResources";

const STARTERS: Array<{ title: string; prompt: string; preferMode: CollabMode }> = [
  {
    title: "代码审查与隐患排查",
    prompt: "请审查当前项目最近改动的核心代码，排查潜在边界条件、并发问题与性能隐患，并给出最小可行修改建议。",
    preferMode: "relay",
  },
  {
    title: "多方案架构并行对比",
    prompt: "请分别评估当前模块的可扩展性与重构方案，给出各自的架构设计、改动范围和取舍依据，供我对比决策。",
    preferMode: "parallel",
  },
  {
    title: "缺陷定位 → 修复 → 验证",
    prompt: "请先定位问题根因并说明复现链路，再实施最小化修复，最后由下一位成员核对改动并补充对应测试用例。",
    preferMode: "relay",
  },
  {
    title: "测试与文档补全",
    prompt: "请扫描核心模块的测试覆盖缺口，补齐关键路径的自动化测试用例，并同步梳理简要使用文档。",
    preferMode: "relay",
  },
];

function useRounds(room: Room) {
  const [rows, setRows] = useState<Round[]>([]);
  const [queue, setQueue] = useState<QueuedRound[]>([]);
  const [more, setMore] = useState(false);
  const [ready, setReady] = useState(false);
  const [issue, setIssue] = useState("");
  const [wsLive, setWsLive] = useState(false);
  const [outline, setOutline] = useState<Pick<Round, "id" | "prompt" | "started" | "resources">[]>([]);
  const firstLoaded = useRef<number | undefined>(undefined);
  firstLoaded.current = rows[0]?.id;
  const loadingOlder = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const syncLatest = useCallback(
    async (afterId?: number) => {
      try {
        const page = await botApi.page(room.id, afterId ? "?after=" + afterId : "");
        setRows((old) => mergeRounds(old, page.rounds));
        if (Array.isArray(page.queue)) setQueue(page.queue);
        setReady(true);
        setIssue("");
        if (!afterId && (firstLoaded.current == null || (page.rounds[0]?.id ?? Infinity) <= firstLoaded.current)) setMore(page.more);
        const active = page.rounds.at(-1)?.running ?? false;
        if (room.running !== active) void useBot.getState().reload();
      } catch (e) {
        setIssue(String(e));
      }
    },
    [room.id, room.running],
  );

  // 初始拉取 + WebSocket 实时订阅（毫秒级接收思考流/工具调用/上下文用量/回复增量/排队更新）
  useEffect(() => {
    void syncLatest();
    const close = openCollabSocket(
      `/ws/collaboration/${room.id}`,
      (ev) => {
        if (ev.event === "round.snapshot" && ev.payload) {
          const snap = ev.payload as Round;
          setRows((old) => mergeRounds(old, [snap]));
          setReady(true);
          setIssue("");
        } else if (ev.event === "room.updated" && ev.payload) {
          useBot.getState().patchLocalRoom(ev.payload as Room);
        } else if (ev.event === "room.queue" && ev.payload) {
          const payload = ev.payload as { items?: QueuedRound[] };
          if (Array.isArray(payload.items)) setQueue(payload.items);
        } else if (ev.event === "room.queue_error" && ev.payload) {
          const payload = ev.payload as { error?: string };
          const msg = payload.error || "排队消息自动发送失败";
          setIssue(msg);
          notify.error(msg);
        }
      },
      (connected) => {
        setWsLive(connected);
        if (connected) void syncLatest();
      },
    );
    return close;
  }, [room.id, syncLatest]);

  const last = rows.at(-1);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void botApi.outline(room.id).then((items) => { if (current) setOutline(items); }).catch(() => {});
    return () => { current = false; };
  }, [room.id, ready, last?.id]);
  const watching = Boolean(last?.running || room.running);

  // WS 断开时的兜底轮询（连接正常时降频到 4s，完全不抢带宽）
  useEffect(() => {
    if (!watching) return;
    const interval = last?.stopping ? 350 : wsLive ? 4000 : document.hidden ? 1800 : 500;
    const timer = window.setInterval(() => {
      void syncLatest(last?.id);
    }, interval);
    return () => window.clearInterval(timer);
  }, [watching, wsLive, last?.id, last?.stopping, syncLatest]);

  const earlier = async (target?: number) => {
    let before = firstLoaded.current;
    if (before == null || loadingOlder.current) return false;
    loadingOlder.current = true;
    try {
      do {
        const page = await botApi.page(room.id, "?limit=50&before=" + before);
        if (!alive.current) return false;
        setMore(page.more);
        setRows((old) => mergeRounds(old, page.rounds));
        const next = page.rounds[0]?.id;
        if (target == null || page.rounds.some((row) => row.id === target)) return true;
        if (!page.more || next == null || next >= before || next < target) return false;
        before = next;
      } while (alive.current);
    } catch (e) {
      if (alive.current) setIssue(String(e));
    } finally {
      loadingOlder.current = false;
    }
    return false;
  };

  return {
    rows,
    outline,
    queue,
    setQueue,
    last,
    ready,
    more,
    earlier,
    issue,
    wsLive,
    syncLatest,
    append: (r: Round) => setRows((old) => mergeRounds(old, [r])),
  };
}

type Props = { room: Room; onSettings: (tab: string) => void };

// 输入每个字都要更新草稿，但无须重绘全部历史 Markdown。动作仍读取最近一次提交的草稿和运行状态。
function useRowAction<T extends unknown[]>(fn: (...args: T) => void) {
  const ref = useRef(fn);
  useLayoutEffect(() => { ref.current = fn; }, [fn]);
  return useCallback((...args: T) => ref.current(...args), []);
}

export function Conversation({ room, onSettings }: Props) {
  const { id, members } = room;
  const { roomMenu, dialogs } = useCollabMenus();
  const project = useChatStore((s) => s.projects.find((p) => p.id === room.project));
  const draft = useBot((s) => s.drafts[id] ?? "");
  const setDraft = (text: string) => useBot.getState().draft(id, text);
  const quote = useBot((s) => s.quotes[id] ?? null);
  const setQuote = (value: typeof quote) => useBot.setState((s) => ({ quotes: { ...s.quotes, [id]: value } }));
  const refs = useBot((s) => s.refs[id] ?? []);
  const setRefs = (next: typeof refs) => useBot.getState().setRefs(id, next);
  const savedMode = useBot((s) => s.modeDrafts[id]);
  const mode: CollabMode = savedMode ?? room.default_mode ?? "relay";

  const { rows, outline, queue, setQueue, last, ready, issue, more, earlier, wsLive, syncLatest, append } = useRounds(room);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [add, setAdd] = useState(false);
  const [member, inspect] = useState<Agent | null>(null);
  const [wbTab, setWbTab] = useState<WorkbenchTab>("overview");
  const previewSequence = useRef(0);
  const [previewRequest, setPreviewRequest] = useState<PreviewRequest>();
  const [expanded, setExpanded] = useState(localStorage.getItem("cc.collaboration.panel") !== "false");
  const [width, setWidth] = useState(Number(localStorage.getItem("cc.collaboration.width")) || 348);
  const [narrow, setNarrow] = useState(false);
  const [details, setDetails] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showToBottom, setShowToBottom] = useState(false);
  const [switchModal, setSwitchModal] = useState<{
    agent: AccountProvider;
    roundId?: number;
    strategy?: ResumeStrategy;
  } | null>(null);
  const [rolesOpen, setRolesOpen] = useState(false);
  const [rolesDraft, setRolesDraft] = useState<RolesConfig>({});
  const [savingRoles, setSavingRoles] = useState(false);
  const accounts = useBot((s) => s.accounts);
  const roles = useBot((s) => s.roles);

  useEffect(() => {
    void useBot.getState().loadAccounts(false);
    if (!useBot.getState().roles.length) void useBot.getState().loadRoles();
  }, [id]);

  const host = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const [cardForm, setCardForm] = useState<ToolCardForm>("hidden");
  const [shifting, setShifting] = useState(false);
  const shiftTimer = useRef<number | undefined>(undefined);
  const onCardFormChange = useCallback((form: ToolCardForm, animate = false) => {
    setCardForm(form);
    if (!animate) return;
    setShifting(true);
    window.clearTimeout(shiftTimer.current);
    shiftTimer.current = window.setTimeout(() => setShifting(false), 420);
  }, []);
  useEffect(() => () => window.clearTimeout(shiftTimer.current), []);
  const fit = useContentColumnGeometry(main, last?.jobs.length ? clearanceForForm(cardForm) : 0);
  const [sticky] = useState(() => new StickyBottom({ onJumpChange: setShowToBottom }));

  const panel = !narrow && expanded;
  const single = members.length === 1;
  const running = Boolean(last?.running || room.running);
  const { targets, unknown, prompt: body } = recipients(draft, members);
  const invalidTarget = Boolean(quote && targets.some((a) => a !== quote.target));

  // 每位成员最近一次执行快照（实时更新上下文用量与状态）
  const latestByAgent = useMemo(() => {
    const map: Partial<Record<Agent, Job>> = {};
    for (let i = rows.length - 1; i >= 0; i--) {
      for (const j of rows[i].jobs) {
        // 已清空的上下文不能从历史快照恢复用量，历史回复仍显示当时的统计。
        if (map[j.agent]) continue;
        if (j.state === "running" || !room.contexts ||
          (room.contexts[j.agent] && (!j.context_id || j.context_id === room.contexts[j.agent]))) map[j.agent] = j;
      }
    }
    return map;
  }, [rows, room.contexts]);

  const searching = searchOpen && Boolean(searchQuery.trim());
  const visibleRows = useMemo(() => searching ? rows.filter((r) => matchesRound(r, searchQuery)) : rows,
    [rows, searching, searchQuery]);
  const measureList = useRef<HTMLDivElement>(null);
  const historyButton = useRef<HTMLDivElement>(null);
  const [listStart, setListStart] = useState(0);
  const [releaseSignal, setReleaseSignal] = useState(0);
  const [location, setLocation] = useState<{ id: number; target: string } | null>(null);
  const pendingIndex = useRef(-1);
  const [loadingDot, setLoadingDot] = useState<number | null>(null);
  const prependAnchor = useRef<{ id: number; delta: number; first: number } | null>(null);
  const rowKey = useCallback((index: number) => visibleRows[index].id, [visibleRows]);
  const virtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => flow.current,
    getItemKey: rowKey,
    estimateSize: () => 320,
    scrollMargin: listStart,
    scrollPaddingStart: 22,
    overscan: 5,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const offset = virtualizer.scrollOffset ?? 0;
  const activeIndex = virtualizer.getVirtualItemForOffset(offset + (virtualizer.scrollRect?.height ?? 0) / 3)?.index;
  const dots = useMemo<JumpDotItem[]>(() => {
    const indexes = new Map(visibleRows.map((row, index) => [row.id, index]));
    const all = new Map(outline.map((row) => [row.id, row]));
    for (const row of visibleRows) all.set(row.id, row);
    return [...all.values()].sort((a, b) => a.id - b.id).map((row) => ({
      key: "room-round-" + row.id,
      messageId: row.id,
      turnId: row.id,
      entryIndex: indexes.get(row.id) ?? -1,
      loaded: indexes.has(row.id),
      createdAt: row.started > 0 ? new Date(row.started).toISOString() : null,
      text: row.prompt,
      attachments: row.resources?.attachments ?? [],
      refs: [
        ...(row.resources?.project_refs ?? []).map(({ path, name }) => ({ kind: "file" as const, label: name, value: path })),
        ...(row.resources?.session_refs ?? []).map(({ id, title, project_name }) => ({
          kind: "session" as const, label: title, value: String(id), project_label: project_name,
        })),
      ],
    }));
  }, [outline, visibleRows]);
  useLayoutEffect(() => {
    const el = flow.current;
    const list = measureList.current;
    if (!el || !list) return;
    const measure = () => setListStart(Math.round(list.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (historyButton.current) observer.observe(historyButton.current);
    return () => observer.disconnect();
  }, [more, searchOpen]);

  const position = Math.min(searchIndex, visibleRows.length - 1);
  const hit = searching ? visibleRows[position]?.id : undefined;
  const stepSearch = (by: number) => {
    if (visibleRows.length) setSearchIndex((position + by + visibleRows.length) % visibleRows.length);
  };
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchIndex(0);
    prompt.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const el = host.current!;
    const observer = new ResizeObserver(() => setNarrow(el.clientWidth < 780));
    observer.observe(el);
    setNarrow(el.clientWidth < 780);
    return () => observer.disconnect();
  }, []);

  async function loadEarlier() {
    const top = flow.current?.scrollTop ?? 0;
    const item = virtualizer.getVirtualItemForOffset(top);
    if (item && visibleRows[0]) {
      sticky.release();
      prependAnchor.current = { id: visibleRows[item.index].id, delta: top - item.start, first: visibleRows[0].id };
    }
    if (!await earlier()) prependAnchor.current = null;
  }

  useLayoutEffect(() => {
    const anchor = prependAnchor.current;
    if (!anchor || visibleRows[0]?.id === anchor.first) return;
    prependAnchor.current = null;
    const index = visibleRows.findIndex((row) => row.id === anchor.id);
    const item = virtualizer.measurementsCache[index];
    if (item) virtualizer.scrollToOffset(Math.max(0, item.start + anchor.delta));
  }, [visibleRows, virtualizer]);

  const hasRounds = rows.length > 0;
  useLayoutEffect(() => {
    const el = flow.current;
    if (!el) return;
    // 空白会话是从上往下看的引导页，不跟随底部；首次发送或载入历史后再吸附。
    if (!hasRounds) {
      el.scrollTop = 0;
      setShowToBottom(false);
      return;
    }
    sticky.attach(el);
    sticky.setContent(content.current);
    sticky.stick();
    return () => sticky.detach();
  }, [sticky, hasRounds]);

  useLayoutEffect(() => {
    sticky.setTail(content.current?.lastElementChild ?? null);
    if (!searching) sticky.pin();
  }, [sticky, visibleRows, ready, searching]);

  useLayoutEffect(() => {
    if (hit == null) return;
    sticky.release();
    virtualizer.scrollToIndex(position, { align: "start" });
  }, [sticky, hit, position, searchQuery, virtualizer]);

  useLayoutEffect(() => {
    if (!location || searching) return;
    const index = visibleRows.findIndex((row) => row.id === location.id);
    if (index < 0) {
      setLocation(null);
      return;
    }
    const section = content.current?.querySelector<HTMLElement>(`[data-round-id="${location.id}"]`);
    if (!section) {
      if (pendingIndex.current !== index) {
        pendingIndex.current = index;
        virtualizer.scrollToIndex(index, { align: "start" });
      }
      return;
    }
    const target = location.target
      ? document.getElementById("co-" + location.id + "-" + location.target) ??
        Array.from(section.querySelectorAll<HTMLElement>("[data-agent]")).find((el) => el.dataset.agent === location.target) ?? section
      : section;
    target.scrollIntoView({ block: "start", behavior: motionDisabled() || pendingIndex.current >= 0 ? "instant" : "smooth" });
    if (location.target) {
      target.classList.remove("is-located");
      void target.offsetWidth;
      target.classList.add("is-located");
      window.setTimeout(() => target.classList.remove("is-located"), 1100);
    }
    setLocation(null);
  }, [location, searching, visibleRows, virtualRows, virtualizer]);

  useEffect(() => {
    if (ready) prompt.current?.focus();
  }, [ready]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen(true);
        searchInput.current?.select();
      } else if (e.key === "Escape" && searchOpen) {
        closeSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen, closeSearch]);

  function locate(row: Round, targetKey: string) {
    setDetails(false);
    inspect(null);
    closeSearch();
    sticky.release();
    pendingIndex.current = -1;
    setLocation({ id: row.id, target: targetKey });
  }

  function openRolesEditor() {
    setRolesDraft(room.roles_config ?? { auto_review: true, max_rework_rounds: 1, role_owners: {} });
    setRolesOpen(true);
  }

  async function saveRolesConfig() {
    setSavingRoles(true);
    setError("");
    try {
      const updated = await botApi.edit(id, { roles_config: rolesDraft });
      useBot.getState().patchLocalRoom(updated);
      setRolesOpen(false);
      notify.success("已更新角色分工配置");
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingRoles(false);
    }
  }

  function assign(agent?: Agent, text?: string, restored?: Round["resources"], original?: Agent[]) {
    let route = agent && !single ? "@" + names[agent] + " " : "";
    if (text !== undefined) {
      const addressed = replayRecipients(agent ? [agent] : original ?? [], members.map((m) => m.agent));
      if (!addressed) return setError("原接收成员已离开，无法重新填入该任务。请先添加原成员。");
      const current = useBot.getState().resources[id] ?? EMPTY_RESOURCES;
      if (current.pending || current.failures.length) return setError("请先完成附件上传或移除失败项");
      route = addressed.map((a) => "@" + names[a] + " ").join("");
      const previous = resourcesFor(restored, agent);
      setRefs(previous?.project_refs ?? []);
      useBot.getState().updateResources(id, (current) => ({
        ...current,
        attachments: previous?.attachments ?? [],
        extensions: previous?.extensions ?? [],
        session_refs: previous?.session_refs ?? [],
      }));
    }
    const input = text ?? body.replace(/@$/, "").trimStart();
    setDraft(route + input);
    setQuote(null);
    setDetails(false);
    inspect(null);
    setError("");
    window.setTimeout(() => prompt.current?.focus(), 50);
  }

  function forward(job: Job, target: Agent) {
    assign(target);
    setQuote({ source: job.agent, target, text: job.text });
  }

  function openFilePreview(path: string, context?: Omit<PreviewRequest, "id" | "path">) {
    setPreviewRequest({ mode: "content", ...context, path, id: ++previewSequence.current });
    setWbTab("files");
    if (narrow) setDetails(true);
    else if (!expanded) {
      setExpanded(true);
      localStorage.setItem("cc.collaboration.panel", "true");
    }
  }

  function attachFile(path: string) {
    const name = path.split(/[\\/]/).pop() || path;
    if (!refs.some((r) => r.path === path)) {
      setRefs([...refs, { path, name }]);
    }
    notify.info(`已引用 ${name}`);
    prompt.current?.focus();
  }

  async function handleModeChange(nextMode: CollabMode) {
    useBot.getState().setRoomMode(id, nextMode);
    if (!running && room.default_mode !== nextMode) {
      try {
        const updated = await botApi.edit(id, { default_mode: nextMode });
        useBot.getState().patchLocalRoom(updated);
      } catch {
        /* 仅保留本地选择 */
      }
    }
  }

  async function sendDirect(messageText: string, targetAgents: Agent[], sendMode: CollabMode, resources?: Round["resources"]) {
    if (running || submitting) return;
    if (messageText.length > 40000) {
      setError("消息超过 4 万字，请精简后发送");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const row = await botApi.send(id, messageText, targetAgents, sendMode, resources);
      sticky.stick();
      append(row);
      void useBot.getState().reload();
      return true;
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function queueDirect(messageText: string, targetAgents: Agent[], sendMode: CollabMode, resources?: Round["resources"]) {
    if (submitting) return;
    if (messageText.length > 40000) {
      setError("消息超过 4 万字，请精简后发送");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const res = await botApi.queue(id, messageText, targetAgents, sendMode, resources);
      setQueue(res.queue);
      if (!res.queued && res.round) {
        sticky.stick();
        append(res.round);
      }
      void useBot.getState().reload();
      return true;
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function send() {
    if (!ready || submitting || unknown.length || invalidTarget) return;
    const resources = useBot.getState().resources[id] ?? EMPTY_RESOURCES;
    const to = quote ? [quote.target] : targets.length ? targets : members.map((m) => m.agent);
    const issue = resourceIssue(resources, to, refs);
    if (issue) return setError(issue);
    const baseText =
      body.trim() ||
      (refs.length || resources.attachments.length || resources.session_refs?.length
        ? "请结合所引用的文件与会话上下文处理任务。"
        : "");
    if (!baseText && !quote) return;
    const message = quote
      ? (baseText || "请核对并继续处理。") + "\n\n转交自 " + names[quote.source] + " 的回复\n" + quote.text
      : baseText;
    const ok = running
      ? await queueDirect(message, to, mode, { ...resources, project_refs: refs })
      : await sendDirect(message, to, mode, { ...resources, project_refs: refs });
    if (!ok) return;
    // 提交期间追加的附件、扩展、会话引用和草稿必须留给下一轮，失败则完整保留。
    useBot.getState().updateResources(id, (current) => ({
      ...current,
      attachments: current.attachments.filter((f) => !resources.attachments.includes(f)),
      extensions: current.extensions.filter((ext) => !resources.extensions.includes(ext)),
      session_refs: (current.session_refs ?? []).filter(
        (s) => !(resources.session_refs ?? []).some((x) => x.kind === s.kind && x.id === s.id),
      ),
      failures: current.failures.filter((error) => !resources.failures.includes(error)),
    }));
    if (useBot.getState().drafts[id] === draft) setDraft("");
    if (useBot.getState().quotes[id] === quote) setQuote(null);
    if (refs.length) setRefs((useBot.getState().refs[id] ?? []).filter((f) => !refs.includes(f)));
  }

  async function flushQueued(itemId: string) {
    setError("");
    try {
      const res = await botApi.flushQueued(id, itemId);
      setQueue(res.queue);
      if (res.round) {
        sticky.stick();
        append(res.round);
      }
      void useBot.getState().reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function removeQueued(itemId: string) {
    setError("");
    try {
      const res = await botApi.removeQueued(id, itemId);
      setQueue(res.queue);
      void useBot.getState().reload();
    } catch (e) {
      setError(String(e));
    }
  }

  async function editQueued(item: QueuedRound) {
    const current = useBot.getState().resources[id] ?? EMPTY_RESOURCES;
    if (current.pending || current.failures.length) {
      setError("请先完成附件上传或移除失败项");
      return;
    }
    const available = members.map((m) => m.agent);
    const addressed = replayRecipients(item.targets, available);
    if (!addressed) {
      setError("原接收成员已离开，无法直接编辑回填，请先移除或重新添加成员");
      return;
    }
    setError("");
    try {
      const res = await botApi.removeQueued(id, item.id);
      setQueue(res.queue);
      const isAllDefault =
        addressed.length === available.length && addressed.every((a, idx) => available[idx] === a);
      const route = !single && !isAllDefault ? addressed.map((a) => "@" + names[a] + " ").join("") : "";
      useBot.getState().setRoomMode(id, item.mode);
      setRefs(item.resources?.project_refs ?? []);
      useBot.getState().updateResources(id, (cur) => ({
        ...cur,
        attachments: item.resources?.attachments ?? [],
        extensions: item.resources?.extensions ?? [],
        session_refs: item.resources?.session_refs ?? [],
      }));
      setDraft(route + item.prompt);
      setQuote(null);
      window.setTimeout(() => prompt.current?.focus(), 50);
    } catch (e) {
      setError(String(e));
    }
  }

  function retryAgent(agent: Agent, promptText: string, resources?: Round["resources"]) {
    void sendDirect(promptText, [agent], "relay", resourcesFor(resources, agent));
  }

  const assignRow = useRowAction(assign);
  const retryRow = useRowAction(retryAgent);
  const forwardRow = useRowAction(forward);
  const locateRow = useRowAction(locate);
  const openRowFile = useRowAction(openFilePreview);
  const markdownHost = useMemo<MarkdownResourceHost>(() => ({
    mode: "collaboration",
    projectId: room.project,
    sessionId: null,
    roomId: room.id,
    roundId: null,
    root: project?.path ?? "",
    openFile: (filePath, line) => openRowFile(filePath, { mode: "content", line }),
    openResource: (resource, options) => openRowFile(
      options?.title || ("path" in resource ? resource.path : "filename" in resource ? resource.filename : "附件"),
      { mode: "content", resource, title: options?.title, line: options?.line },
    ),
  }), [room.project, room.id, project?.path, openRowFile]);

  function exportMarkdown() {
    const md = buildRoomMarkdownExport(room, project?.name ?? "", rows);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${titleOf(room).replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    URL.revokeObjectURL(url);
    notify.success("已导出 Markdown 协作记录");
  }

  async function resetContexts() {
    if (running || resetting) return;
    setResetting(true);
    try {
      const updated = await botApi.edit(id, { reset_contexts: ["*"] });
      useBot.getState().patchLocalRoom(updated);
      setConfirmReset(false);
      notify.success("已重置全员上下文");
    } catch (e) {
      setError(String(e));
      setConfirmReset(false);
    } finally {
      setResetting(false);
    }
  }

  function handleSlash(cmd: SlashAction) {
    const suffix = /^\/[a-z]*$/i.test(draft) ? "" : draft;
    if (cmd === "orchestrated") {
      void handleModeChange("orchestrated");
      notify.info("已切换为规划编排模式");
    } else if (cmd === "relay") {
      void handleModeChange("relay");
      notify.info("已切换为顺序接力模式");
    } else if (cmd === "parallel") {
      void handleModeChange("parallel");
      notify.info("已切换为并行对照模式");
    } else if (cmd === "compare") {
      void handleModeChange("parallel");
      setDraft("请分别从架构设计、实现复杂度与风险角度给出方案对比：" + suffix);
    } else if (cmd === "review") {
      void handleModeChange("relay");
      setDraft("请先完成代码改动与自测，再由下一位成员逐项审查边界条件与回归风险：" + suffix);
    } else if (cmd === "export") {
      exportMarkdown();
    } else if (cmd === "reset") {
      if (running) {
        setError("本轮执行中，请结束后再重置上下文");
        return;
      }
      setConfirmReset(true);
    } else if (cmd === "model") {
      setWbTab("overview");
      if (narrow) setDetails(true);
      else if (!expanded) {
        setExpanded(true);
        localStorage.setItem("cc.collaboration.panel", "true");
      }
    }
  }

  async function solo(m: Member) {
    setError("");
    try {
      const next = await botApi.create(room.project, [{ agent: m.agent, model: m.model, effort: m.effort }]);
      await useBot.getState().reload();
      useBot.getState().go(next.id, next.project);
    } catch (e) {
      setError(String(e));
    }
  }

  const workbenchNode = (
    <RightWorkbench
      key={room.id}
      room={room}
      rows={rows}
      last={last}
      latestByAgent={latestByAgent}
      more={more}
      running={running}
      visible={panel || details}
      tab={wbTab}
      onTabChange={setWbTab}
      previewRequest={previewRequest}
      onSelectFile={(path, context) => setPreviewRequest(path
        ? { mode: "content", ...context, path, id: ++previewSequence.current }
        : undefined)}
      onAttachFile={attachFile}
      onAddMember={() => {
        setDetails(false);
        setAdd(true);
      }}
      onAssign={(a) => assign(a)}
      onInspect={(a) => {
        setDetails(false);
        inspect(a);
      }}
      onSwitchAccount={(provider) => setSwitchModal({ agent: provider, roundId: last?.id })}
      onEditRoles={openRolesEditor}
      onSolo={(m) => void solo(m)}
      onLocate={locate}
      onEarlier={() => void earlier()}
      onExport={exportMarkdown}
      onSettings={onSettings}
      onError={setError}
    />
  );

  return (
    <>
      <header className="co-head">
        <div className="co-head-title">
          <Tooltip content={titleOf(room)}>
            <b className="co-clip">{titleOf(room)}</b>
          </Tooltip>
          {project && <span className="co-head-project co-clip">{project.name}</span>}
          {!single && (
            <Badge size="xs" tone={mode === "orchestrated" ? "accent" : mode === "parallel" ? "info" : "neutral"} className="co-head-mode">
              {mode === "orchestrated" ? "规划编排" : mode === "parallel" ? "并行" : "接力"}
            </Badge>
          )}
          {roomMenu(room, project, [
            { label: "角色与分工配置", icon: icon("team", 14), onSelect: openRolesEditor },
            { label: "搜索消息 (Ctrl+F)", icon: icon("search", 14), onSelect: () => setSearchOpen(true) },
            { label: "导出协作记录", icon: icon("download", 14), disabled: !rows.length, onSelect: exportMarkdown },
            { label: "协作设置", icon: icon("setting", 14), onSelect: () => onSettings("collaboration"), divider: true },
          ])}
        </div>
        <span className="co-grow" />
        <div className="co-row co-head-actions">
          {!wsLive && <Tooltip content="实时通道正在重连，已切换到轮询">
            <span className="co-spin" role="status" aria-label="实时通道正在重连">{icon("loading", 13)}</span>
          </Tooltip>}
          {members
            .filter((m): m is Member & { agent: AccountProvider } => m.agent === "codex" || m.agent === "antigravity")
            .map((m) => {
              const activeAcct = accounts.find((a) => a.provider === m.agent && a.is_active);
              const pct = activeAcct?.min_remaining_pct;
              const tone = quotaTone(pct);
              const tip = activeAcct
                ? `${names[m.agent]} 当前账号：${activeAcct.label}${pct != null ? ` · 最低剩余额度 ${pct}%` : ""}，点击查看多账号额度或一键切号续接`
                : `查看 ${names[m.agent]} 账号额度或登录多账号`;
              return (
                <Tooltip key={"q-" + m.agent} content={tip}>
                  <Button
                    size="xs"
                    variant={tone === "danger" ? "subtle" : "ghost"}
                    className="co-quota-pill"
                    data-tone={tone}
                    aria-label={tip}
                    onClick={() => setSwitchModal({ agent: m.agent, roundId: last?.id })}
                  >
                    <Avatar agent={m.agent} size={14} />
                    <span>{pct != null ? `${pct}%` : "额度"}</span>
                  </Button>
                </Tooltip>
              );
            })}
          <Menu trigger={
            <Button size="sm" className="co-head-members" aria-label={"展开协作成员：" + members.map((m) => names[m.agent]).join("、")}>
              <AvatarStack members={members} size={19} />
              <IconChevronDown size={12} />
            </Button>
          } entries={[
            { label: single ? "单独会话" : modeLabel[mode], groupLabel: true },
            ...members.map((m) => ({
              icon: <Avatar agent={m.agent} size={21} />,
              label: <span className="co-head-member-info">
                <b>{names[m.agent]}{latestByAgent[m.agent]?.state === "running" ? " · 执行中" : ""}</b>
                <small className="co-clip">{m.name} · {effortLabel(m.effort)}</small>
              </span>,
              onSelect: () => inspect(m.agent),
            })),
            { label: "配置角色与分工", icon: icon("team", 14), onSelect: openRolesEditor, divider: true },
            ...(members.length < 3 ? [{ label: "添加成员", icon: icon("plus", 14), disabled: running, onSelect: () => setAdd(true) }] : []),
          ]} />
          {action("搜索消息 (Ctrl+F)", icon("search", 16), () => searchOpen ? closeSearch() : setSearchOpen(true))}
          {action(panel ? "收起右侧工作台" : "展开右侧工作台", <IconPanelRight open={panel} size={17} />, () => {
            if (narrow) setDetails(true);
            else {
              setExpanded(!expanded);
              localStorage.setItem("cc.collaboration.panel", String(!expanded));
            }
          })}
        </div>
      </header>

      <div ref={host} className="co-body">
        <div ref={main} className={"co-main" + (shifting ? " is-tcard-shifting" : "")}>
          <Collapse open={searchOpen} lazy>
            <div className="co-search-bar">
              <div className="co-width co-row">
                <Input
                  autoFocus
                  size="sm"
                  ref={searchInput}
                  aria-label="搜索已加载的协作记录"
                  placeholder="搜索任务、回复、思考、工具或文件…"
                  value={searchQuery}
                  onChange={(e) => { setSearchIndex(0); setSearchQuery(e.target.value); }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    e.preventDefault();
                    if (searching) stepSearch(e.shiftKey ? -1 : 1);
                  }}
                  clearable
                />
                {searching && (
                  <>
                    <small role="status" className="co-time">{visibleRows.length ? (position + 1) + " / " + visibleRows.length + " 轮" : "无匹配"}</small>
                    {action("上一轮 (Shift+Enter)", <IconChevronUp size={14} />, () => stepSearch(-1), visibleRows.length < 2)}
                    {action("下一轮 (Enter)", <IconChevronDown size={14} />, () => stepSearch(1), visibleRows.length < 2)}
                  </>
                )}
                {action("关闭搜索", icon("close", 14), closeSearch)}
              </div>
            </div>
          </Collapse>

          <div className="co-flow-wrap">
            <MarkdownResourceContext.Provider value={markdownHost}>
            <div className="co-flow" ref={flow} onWheel={() => setReleaseSignal((n) => n + 1)}
              onPointerDown={() => setReleaseSignal((n) => n + 1)}>
              <div className="co-width" ref={content}>
                {more && !searchOpen && (
                  <div className="co-more-wrap" ref={historyButton}>
                    <Button size="sm" variant="subtle" onClick={() => void loadEarlier()} icon={icon("history", 14)}>
                      加载更早轮次
                    </Button>
                  </div>
                )}
                <div ref={measureList} className="co-virtual-list"
                  style={{ height: virtualizer.getTotalSize() }}>
                {virtualRows.map((item) => {
                  const row = visibleRows[item.index];
                  return <div key={item.key} ref={virtualizer.measureElement} data-index={item.index}
                    className="co-virtual-round" data-last={item.index === visibleRows.length - 1}
                    style={{ transform: `translateY(${item.start - listStart}px)` }}>
                  <RoundView
                    row={row}
                    root={project?.path ?? ""}
                    members={members}
                    assign={assignRow}
                    retryAgent={retryRow}
                    forward={forwardRow}
                    inspect={inspect}
                    onLocate={locateRow}
                    onSwitchResume={(agentProvider, rId, strategy) =>
                      setSwitchModal({ agent: agentProvider, roundId: rId, strategy })
                    }
                    onOpenFile={openRowFile}
                    runningRoom={running}
                    highlight={hit === row.id ? searchQuery : ""}
                  />
                  </div>;
                })}
                </div>
                {searchOpen && searchQuery.trim() && visibleRows.length === 0 && (
                  <p className="co-wb-empty">没有找到包含「{searchQuery}」的协作记录。</p>
                )}
              </div>

              {ready && !rows.length && (
                <div className="co-empty co-width">
                  <h2>{single && mode !== "orchestrated" ? `与 ${names[members[0].agent]} 开始单聊` : modeLabel[mode]}</h2>
                  <p>
                    {single && mode !== "orchestrated"
                      ? "独立上下文会话，下方工具栏可随时切换模型、查看额度或 @ 引用其他会话。"
                      : mode === "orchestrated"
                        ? "由规划负责人依据角色分工拆解步骤并指派执行，点击下方「配置角色分工」可随时调整。"
                        : mode === "parallel"
                          ? "所有成员独立处理同一任务，方便比较方案和检查遗漏。"
                          : "成员依次处理任务，上一位的结果和文件改动会交给下一位。"}
                  </p>

                  <div className="co-empty-team mo-stagger">
                    {members.map((m, idx) => {
                      const assignedRoles = roles.filter((r) => room.roles_config?.role_owners?.[r.key] === m.agent);
                      return (
                      <div className="co-empty-step" key={m.agent}>
                        {idx > 0 && (
                          <span className="co-empty-arrow">
                            {icon(mode === "parallel" ? "plus" : "arrowRight", 14)}
                          </span>
                        )}
                        <div className="co-empty-card">
                          <div className="co-row">
                            <Avatar agent={m.agent} size={28} />
                            <div className="co-empty-card-meta">
                              <b>{names[m.agent]}</b>
                              <small>
                                {assignedRoles.length > 0
                                  ? assignedRoles.map((r) => r.name).join(" · ")
                                  : !single && mode === "relay"
                                    ? idx === 0
                                      ? "首发执行"
                                      : idx === members.length - 1
                                        ? "最终复核"
                                        : "中间接力"
                                    : "独立上下文"}
                              </small>
                            </div>
                          </div>
                          {assignedRoles.length > 0 && (
                            <div className="co-row" style={{ flexWrap: "wrap", gap: 4 }}>
                              {assignedRoles.map((r) => (
                                <RoleBadge key={r.key} name={r.name} color={r.color} />
                              ))}
                            </div>
                          )}
                          <ModelSwitcher
                            room={room}
                            disabled={running}
                            focusAgent={m.agent}
                            onSettings={onSettings}
                            onError={setError}
                            compactLabel
                          />
                        </div>
                      </div>
                      );
                    })}
                  </div>

                  <div className="co-starters mo-stagger">
                    {STARTERS.map((st) => (
                      <Button
                        key={st.title}
                        size="md"
                        variant="outline"
                        className="co-starter-btn"
                        onClick={() => {
                          if (!single) void handleModeChange(st.preferMode);
                          setDraft(draft.trim() ? draft.trimEnd() + "\n\n" + st.prompt : st.prompt);
                          prompt.current?.focus();
                        }}
                      >
                        <b>{st.title}</b>
                        <small>{st.prompt}</small>
                      </Button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            </MarkdownResourceContext.Provider>
            {!searching && <JumpDots items={dots} activeIndex={activeIndex} scrollReleaseSignal={releaseSignal}
              loadingMessageId={loadingDot} onJump={(item) => {
                if (loadingDot !== null) return;
                sticky.release();
                pendingIndex.current = -1;
                if (item.loaded) {
                  setLocation({ id: item.messageId, target: "" });
                  return;
                }
                setLoadingDot(item.messageId);
                void earlier(item.messageId).then((found) => {
                  if (found) setLocation({ id: item.messageId, target: "" });
                  setLoadingDot(null);
                });
              }} />}

            {/* plan-20261213-collab-flow-overhaul：先挂载内容列，工具卡首次测量时才能读到同级列宽。 */}
            {!!last?.jobs.length && <RoomToolCard roomId={room.id} row={last} root={project?.path ?? ""}
              fit={fit} onFormChange={onCardFormChange} onLocate={locate} onOpenFile={openRowFile}
              onInspect={(section) => {
                setWbTab(section);
                if (narrow) setDetails(true);
                else {
                  setExpanded(true);
                  localStorage.setItem("cc.collaboration.panel", "true");
                }
              }} />}
            {showToBottom && (
              <Tooltip content="回到底部">
                <Button type="button" className="flow-scroll-bottom-btn" size="sm" iconOnly pill
                  icon={<IconArrowDown size={14} />} aria-label="回到底部" onClick={() => sticky.stick(!motionDisabled())} />
              </Tooltip>
            )}
          </div>

          <Composer
            room={room}
            last={last}
            queue={queue}
            latestByAgent={latestByAgent}
            ready={ready}
            submitting={submitting}
            error={error}
            issue={issue}
            mode={mode}
            onModeChange={(m) => void handleModeChange(m)}
            onSend={() => void send()}
            onStop={async () => {
              await botApi.stop(id, last?.running ? last.id : undefined);
              await syncLatest(last?.id);
            }}
            onFlushQueued={(itemId) => void flushQueued(itemId)}
            onRemoveQueued={(itemId) => void removeQueued(itemId)}
            onEditQueued={(item) => void editQueued(item)}
            onSlash={handleSlash}
            onAssign={assign}
            onSettings={onSettings}
            onError={setError}
            promptRef={prompt}
          />
          <ContentWidthResizer hostRef={main} columnSelector=".co-flow > .co-width" />
        </div>

        <ResizeHandle
          side="right"
          baseWidth={width}
          minWidth={292}
          maxWidth={640}
          reservePx={420}
          panelEl={side}
          disabled={!panel}
          onCommit={(v) => {
            setWidth(v);
            localStorage.setItem("cc.collaboration.width", String(v));
          }}
        />
        <div
          ref={side}
          className="co-side"
          data-collapsed={!panel}
          aria-hidden={!panel}
          style={{ width: panel ? width : 0, flexBasis: panel ? width : 0 }}
        >
          {panel && workbenchNode}
        </div>
      </div>

      {dialogs}
      <Dialog
        open={confirmReset}
        title="重置所有成员的上下文？"
        width={400}
        onClose={() => { if (!resetting) setConfirmReset(false); }}
        footer={<>
          <Button disabled={resetting} onClick={() => setConfirmReset(false)}>取消</Button>
          <Button variant="danger" disabled={running || resetting} loading={resetting} onClick={() => void resetContexts()}>
            重置上下文
          </Button>
        </>}
      >
        历史消息会保留，下次发送任务时所有成员将重新建立上下文。此操作无法撤销。
      </Dialog>
      <Dialog open={details} title="协作工作台" width={460} onClose={() => setDetails(false)}>
        <div className="co-dialog-wb">{workbenchNode}</div>
      </Dialog>

      <Dialog open={add} title="添加成员" width={680} onClose={() => setAdd(false)}>
        <Setup onSettings={onSettings} room={room} onClose={() => setAdd(false)} />
      </Dialog>

      <Dialog
        open={rolesOpen}
        onClose={() => setRolesOpen(false)}
        title="配置角色与分工"
        subtitle="指定规划负责人及各角色由谁承担，规划编排与接力模式均会注入对应角色职责"
        width={620}
        footer={
          <>
            <Button onClick={() => setRolesOpen(false)}>取消</Button>
            <Button variant="primary" loading={savingRoles} disabled={savingRoles} onClick={() => void saveRolesConfig()}>
              保存分工
            </Button>
          </>
        }
      >
        <RoleAssignmentEditor
          compact
          agents={members.map((m) => m.agent)}
          value={rolesDraft}
          onChange={setRolesDraft}
        />
      </Dialog>

      {switchModal && (
        <AccountSwitchResumeDialog
          open
          room={room}
          agent={switchModal.agent}
          roundId={switchModal.roundId}
          running={running}
          defaultStrategy={switchModal.strategy}
          onClose={() => setSwitchModal(null)}
          onResumed={(round) => {
            sticky.stick();
            append(round);
            void useBot.getState().reload();
          }}
        />
      )}

      <Dialog
        open={!!member}
        onClose={() => inspect(null)}
        title={member && names[member]}
        subtitle="成员模型配置、实时上下文与历史回复"
        width={560}
        footer={
          <>
            <Button
              onClick={() => {
                const m = members.find((x) => x.agent === member);
                if (m) {
                  inspect(null);
                  void solo(m);
                }
              }}
            >
              新建独立单聊
            </Button>
            <Button variant="primary" onClick={() => member && assign(member)}>
              指派任务
            </Button>
          </>
        }
      >
        <div className="co-inspect">
          {member && (
            <div className="co-row co-between co-inspect-head">
              <ModelSwitcher
                room={room}
                disabled={running}
                focusAgent={member}
                onSettings={onSettings}
                onError={setError}
              />
              {room.contexts?.[member] && (
                <Badge size="xs" tone="info">
                  上下文 #{room.contexts[member]?.slice(0, 10)}
                </Badge>
              )}
            </div>
          )}
          {rows
            .slice()
            .reverse()
            .map((r) =>
              r.jobs
                .filter((j) => j.agent === member)
                .map((j) => (
                  <Button key={r.id} block variant="ghost" onClick={() => locate(r, j.agent)}>
                    <span className="co-row co-between" style={{ width: "100%" }}>
                      <b className="co-clip">{r.prompt}</b>
                      <small data-state={j.state}>{statusLabel[j.state]}</small>
                    </span>
                    <span className="co-inspect-snippet">{j.text || j.error || statusLabel[j.state]}</span>
                  </Button>
                )),
            )}
          {more && (
            <Button size="sm" variant="subtle" onClick={() => void earlier()}>
              加载更早消息
            </Button>
          )}
        </div>
      </Dialog>
    </>
  );
}
