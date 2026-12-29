import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useChatStore } from "../../store/chat";
import type { JumpDotItem } from "../chat/jumpDotsModel";
import { notify } from "../../store/toast";
import { StickyBottom } from "../chat/stickyBottom";
import { useContentColumnGeometry } from "../chat/useContentColumnGeometry";
import { clearanceForForm } from "../chat/contentColumnGeometry";
import type { ToolCardForm } from "../chat/toolcard/useToolCardFit";
import { motionDisabled } from "../ui/usePresence";
import { matchesRound } from "./jobFlow";
import { useCollabMenus } from "./RoomActions";
import {
    recipients, type AccountProvider, type Agent, type CollabMode, type Job, type ResumeStrategy, type RolesConfig,
    type Round,
  } from "./model";
import type { PreviewRequest } from "./operations";
import { type WorkbenchTab } from "./RightWorkbench";
import { botApi, useBot } from "./store";
import { ApiError } from "../../api/client";
import { assignmentChange, assignmentStamp, readAssignment } from "./roleAssignmentPatch";
import { type Props, useRounds } from "./Conversation.shared";

function useConversationTimeline({ room, onSettings }: Props) {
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

  const { rows, outline, queue, setQueue, queueVersion, last, ready, issue, more, earlier, wsLive, syncLatest, append } = useRounds(room);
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
  const [rolesIssue, setRolesIssue] = useState("");
  const rolesLock = useRef(false);
  const openedAssignment = useRef("");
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

  // 从窄窗恢复宽度时，已有工作台弹窗仍是唯一宿主；关闭后再恢复停靠位。
  const panel = !narrow && expanded && !details;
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
    // 只有用户主动定位委派失败才离开吸底；普通展开、轮次更新和回看不受影响。
    const releaseForDelegate = () => sticky.release();
    el.addEventListener("chatcoder:locate-delegate", releaseForDelegate);
    return () => {
      el.removeEventListener("chatcoder:locate-delegate", releaseForDelegate);
      sticky.detach();
    };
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
    openedAssignment.current = assignmentStamp(room);
    setRolesDraft(readAssignment(room));
    setRolesIssue("");
    setRolesOpen(true);
  }

  async function saveRolesConfig() {
    if (rolesLock.current) return;
    rolesLock.current = true;
    setSavingRoles(true);
    setRolesIssue("");
    let withdrawal = false;
    try {
      const current = useBot.getState().rooms.find(row => row.id === id);
      const change = assignmentChange(openedAssignment.current, current, rolesDraft);
      withdrawal = change.replace_role_owners === true;
      const updated = await botApi.edit(id, change);
      useBot.getState().patchLocalRoom(updated);
      setRolesOpen(false);
      notify.success("已更新角色分工配置");
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setRolesIssue(withdrawal && e instanceof ApiError && e.status === 422
        ? "撤回分工未获确认，请核对角色或更新服务端。原输入已保留。" + message
        : message);
    } finally {
      rolesLock.current = false;
      setSavingRoles(false);
    }
  }
  return {
    room, onSettings, id, members, roomMenu, dialogs, project, draft, setDraft, quote, setQuote, refs, setRefs,
    mode, rows, queue, setQueue, queueVersion, last, ready, issue, more, earlier, wsLive, syncLatest, append, error, setError,
    submitting, setSubmitting, add, setAdd, member, inspect, wbTab, setWbTab, previewSequence, previewRequest,
    setPreviewRequest, expanded, setExpanded, width, setWidth, narrow, details, setDetails, searchOpen,
    setSearchOpen, searchQuery, setSearchQuery, setSearchIndex, searchInput, confirmReset, setConfirmReset,
    resetting, setResetting, showToBottom, switchModal, setSwitchModal, rolesOpen, setRolesOpen, rolesDraft,
    setRolesDraft, savingRoles, rolesIssue, accounts, roles, host, side, flow, prompt, content, main, shifting,
    onCardFormChange, fit, sticky, panel, single, running, targets, unknown, body, invalidTarget, latestByAgent,
    searching, visibleRows, measureList, historyButton, listStart, releaseSignal, setReleaseSignal, setLocation,
    pendingIndex, loadingDot, setLoadingDot, virtualizer, virtualRows, activeIndex, dots, position, hit,
    stepSearch, closeSearch, loadEarlier, locate, openRolesEditor, saveRolesConfig,
  } as const;
}

export { useConversationTimeline };
