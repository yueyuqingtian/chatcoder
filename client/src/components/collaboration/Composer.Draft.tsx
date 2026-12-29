import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client";
import { mentionMaxSelected } from "../../../../frontend/src/core/roomMentions";
import { useChatStore } from "../../store/chat";
import {
    contextPercent, contextTone, formatTokens, matchSlashCommands, names, recipients, SLASH_COMMANDS,
    stripInputToken, type Agent, type AttachedFileRef, type CollabMode, type CollabSessionCandidate,
    type SessionRefItem, type SlashAction,
  } from "./model";
import { useResourceInput } from "./ComposerResources";
import { resourceIssue } from "./inputResources";
import { useBot } from "./store";
import { type Props } from "./Composer.shared";

function useComposerDraft({
  room,
  last,
  queue,
  latestByAgent,
  ready,
  submitting,
  error,
  issue,
  mode,
  onModeChange,
  onSend,
  onStop,
  onFlushQueued,
  onRemoveQueued,
  onEditQueued,
  onSlash,
  onAssign,
  onSettings,
  onError,
  promptRef,
}: Props) {
  const { id, members } = room;
  const projects = useChatStore((s) => s.projects);
  const project = projects.find((p) => p.id === room.project);
  const draft = useBot((s) => s.drafts[id] ?? "");
  const setDraft = (text: string) => useBot.getState().draft(id, text);
  const quote = useBot((s) => s.quotes[id] ?? null);
  const setQuote = (value: typeof quote) => useBot.setState((s) => ({ quotes: { ...s.quotes, [id]: value } }));
  const refs = useBot((s) => s.refs[id] ?? []);
  const setRefs = (next: AttachedFileRef[]) => useBot.getState().setRefs(id, next);

  const [pick, setPick] = useState(false);
  const [selected, setSelected] = useState(0);
  const [slashMode, setSlashMode] = useState<"none" | "input" | "button">("none");
  const [slashQueryMatches, setSlashQueryMatches] = useState<typeof SLASH_COMMANDS | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const [fileOpen, setFileOpen] = useState(false);
  const [sessionMode, setSessionMode] = useState<"none" | "at" | "button">("none");
  const [atQuery, setAtQuery] = useState("");
  const [sessionHits, setSessionHits] = useState<CollabSessionCandidate[]>([]);
  const [sessionIdx, setSessionIdx] = useState(0);
  const [fileQuery, setFileQuery] = useState("");
  const [fileHits, setFileHits] = useState<Array<{ path: string; name: string }>>([]);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileIdx, setFileIdx] = useState(0);
  const fileList = useRef<HTMLDivElement>(null);
  const slashList = useRef<HTMLDivElement>(null);
  const sessionList = useRef<HTMLDivElement>(null);

  const slashOpen = slashMode !== "none";
  const sessionOpen = sessionMode !== "none";

  // 切换协作会话时自动关闭所有输入浮层，避免残留上个会话的弹窗状态。
  useEffect(() => {
    setPick(false);
    setSlashMode("none");
    setSlashQueryMatches(null);
    setFileOpen(false);
    setSessionMode("none");
    setAtQuery("");
    setSessionIdx(0);
    setSessionHits([]);
  }, [id]);

  // 仅在键盘导航时带动候选列表，鼠标掠过半可见条目时不要抢走滚动。
  const reveal = (list: HTMLDivElement | null, index: number) => {
    list?.children[index]?.scrollIntoView({ block: "nearest" });
  };

  const pickTrigger = useRef<HTMLButtonElement>(null);
  const slashTrigger = useRef<HTMLButtonElement>(null);
  const fileTrigger = useRef<HTMLButtonElement>(null);
  const sessionTrigger = useRef<HTMLButtonElement>(null);

  const single = members.length === 1;
  const { targets, unknown, prompt: body } = recipients(draft, members);
  const running = Boolean(last?.running || room.running);
  const [stopRequested, setStopRequested] = useState(false);
  const stopping = running && (stopRequested || Boolean(last?.running && last.stopping));
  const requestStop = async () => {
    if (stopping) return;
    setStopRequested(true);
    try { await onStop(); }
    catch (e) { onError(String(e)); }
    finally { setStopRequested(false); }
  };
  const invalidTarget = Boolean(quote && targets.some((a) => a !== quote.target));
  const input = useResourceInput(id, project?.path);
  const effectiveTargets = quote ? [quote.target] : targets.length ? targets : members.map((m) => m.agent);
  const inputIssue = resourceIssue(input.draft, effectiveTargets, refs);
  const sessionRefs = input.draft.session_refs ?? [];
  const hasContent =
    Boolean(body) ||
    Boolean(quote) ||
    refs.length > 0 ||
    input.draft.attachments.length > 0 ||
    sessionRefs.length > 0;
  const canSubmit = ready && !submitting && !unknown.length && !invalidTarget && !inputIssue && hasContent;
  // plan-20261213-collab-queue-attachments：运行中有内容时切为「加入排队」，空输入切为「停止本轮」，对齐常规模式三态按钮。
  const sendButtonMode: "send" | "stop" | "queue" = running ? (hasContent ? "queue" : "stop") : "send";
  const canSwitchMode = !single && !quote && effectiveTargets.length > 1;
  const focusAgent: Agent | null = effectiveTargets.length === 1 ? effectiveTargets[0] : null;
  const targetedSubset = !single && (Boolean(quote) || (targets.length > 0 && targets.length < members.length));

  const recipientsLabel = quote
    ? names[quote.target]
    : targets.length
      ? targets.map((a) => names[a]).join(mode === "parallel" ? " / " : " → ")
      : single
        ? names[members[0].agent]
        : "全部成员";

  const mentionItems = useMemo(() => {
    const base = /(?:^|\s)@[^\s]*$/.test(draft) ? members.filter((m) => !targets.includes(m.agent)) : members;
    const q = atQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((m) => names[m.agent].toLowerCase().includes(q) || m.agent.includes(q));
  }, [draft, members, targets, atQuery]);
  const slashItems = useMemo(() => {
    if (slashMode === "input" && slashQueryMatches?.length) return slashQueryMatches;
    return SLASH_COMMANDS;
  }, [slashMode, slashQueryMatches]);

  // 项目文件搜索（打开引用浮层时按关键词防抖检索）
  useEffect(() => {
    if (!fileOpen) return;
    const ctrl = new AbortController();
    setFileLoading(true);
    setFileIdx(0);
    setFileHits([]);
    const timer = window.setTimeout(() => {
      void api
        .projectFileSearch(room.project, fileQuery.trim(), 30, false, { mode: "path", signal: ctrl.signal })
        .then((paths) => {
          if (ctrl.signal.aborted) return;
          const list = paths.map((p) => ({
            path: p,
            name: p.split(/[\\/]/).pop() || p,
          }));
          setFileHits(list);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setFileHits([]);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setFileLoading(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [fileOpen, fileQuery, room.project]);

  // 计算工具栏上下文用量环（取目标成员中占用比例最高的一位）
  const ringData = useMemo(() => {
    let maxPct = 0;
    let hasPct = false;
    const tipLines: string[] = [];
    for (const a of effectiveTargets) {
      const m = members.find((x) => x.agent === a);
      const j = latestByAgent[a];
      if (!m) continue;
      const win = j?.window ?? m.window;
      const pct = contextPercent(j?.input, win);
      if (pct != null) {
        hasPct = true;
        if (pct > maxPct) maxPct = pct;
      }
      const usageText =
        j?.input != null
          ? `${formatTokens(j.input)}${win ? ` / ${formatTokens(win)}` : ""}${pct != null ? ` (${pct}%)` : ""}`
          : room.contexts?.[a]
            ? "已续接上下文"
            : "新上下文";
      tipLines.push(`${names[a]}：${usageText}`);
    }
    return { pct: hasPct ? maxPct : 0, hasPct, tone: contextTone(hasPct ? maxPct : null), tip: tipLines.join("\n") };
  }, [effectiveTargets, members, latestByAgent, room.contexts]);

  function focusCaret(pos: number) {
    window.setTimeout(() => {
      const el = promptRef.current;
      if (!el) return;
      el.focus();
      el.selectionStart = el.selectionEnd = pos;
    }, 0);
  }

  function mention(agent: Agent) {
    const pos = promptRef.current?.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    if (!/(?:^|\s)@[^\s]*$/.test(before)) {
      onAssign(agent);
      setPick(false);
      return;
    }
    const nextBefore = before.replace(/(^|\s)@[^\s]*$/, `$1@${names[agent]} `);
    setDraft(nextBefore + draft.slice(pos));
    setPick(false);
    setAtQuery("");
    focusCaret(nextBefore.length);
  }

  function runSlash(cmd: SlashAction) {
    const pos = promptRef.current?.selectionStart ?? draft.length;
    const fromInput = slashMode === "input" || Boolean(matchSlashCommands(draft, pos)?.length);
    setSlashMode("none");
    setSlashQueryMatches(null);
    if (fromInput) {
      // plan-20261213-collab-v2：仅移除触发 `/` 的命令片段，保留用户在 `/` 前后输入的文字。
      const { text: nextText, caret } = stripInputToken(draft, /(^|\s)\/[^\s]*$/, pos);
      setDraft(nextText);
      onSlash(cmd);
      focusCaret(caret);
      return;
    }
    onSlash(cmd);
    promptRef.current?.focus();
  }

  function addRef(item: AttachedFileRef) {
    if (!refs.some((r) => r.path === item.path)) {
      setRefs([...refs, item]);
    }
    setFileOpen(false);
    setFileQuery("");
    promptRef.current?.focus();
  }

  function removeRef(path: string) {
    setRefs(refs.filter((r) => r.path !== path));
  }

  function toggleSessionRef(item: SessionRefItem) {
    if (sessionRefs.length >= mentionMaxSelected && !sessionRefs.some(s => s.kind === item.kind && s.id === item.id)) {
      onError("已引用 8 个会话，请先移除再添加。");
      return;
    }
    const pos = promptRef.current?.selectionStart ?? draft.length;
    const triggeredByAt = sessionMode === "at" || /(?:^|\s)@[^\s]*$/.test(draft.slice(0, pos));
    let nextCaret: number | null = null;
    if (triggeredByAt) {
      const stripped = stripInputToken(draft, /(^|\s)@[^\s]*$/, pos);
      setDraft(stripped.text);
      nextCaret = stripped.caret;
    }
    input.update((d) => {
      const current = d.session_refs ?? [];
      const exists = current.some((s) => s.kind === item.kind && s.id === item.id);
      const next = exists
        ? current.filter((s) => !(s.kind === item.kind && s.id === item.id))
        : current.length >= mentionMaxSelected
          ? current
          : [...current, item];
      return { ...d, session_refs: next };
    });
    if (sessionMode === "at") {
      setSessionMode("none");
      setAtQuery("");
      focusCaret(nextCaret ?? draft.length);
    }
  }

  /** 根据输入框文本与光标位置同步 @ / `/` 触发浮层：删掉触发符或光标移开即立刻关闭。 */
  function syncInputPopovers(text: string, caret: number | null | undefined, fromChange: boolean) {
    const pos = caret ?? text.length;
    const before = text.slice(0, pos);
    const atMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch && !quote) {
      const q = atMatch[1];
      if (q !== atQuery) setSessionHits([]);
      setAtQuery(q);
      if (fromChange) {
        if (single) {
          setSessionMode("at");
          setSessionIdx(0);
          setPick(false);
        } else if (sessionMode !== "at") {
          setPick(true);
          setSelected(0);
        } else {
          setSessionIdx(0);
        }
      }
    } else {
      setPick(false);
      if (sessionMode === "at") {
        setSessionMode("none");
        setAtQuery("");
      } else if (fromChange) {
        setAtQuery("");
      }
    }

    const matched = matchSlashCommands(text, pos);
    if (matched && matched.length > 0) {
      setSlashQueryMatches(matched);
      if (fromChange) {
        setSlashMode("input");
        setSlashIdx(0);
      }
    } else if (slashMode === "input") {
      setSlashMode("none");
      setSlashQueryMatches(null);
    }
  }

  function cycleMode() {
    const order: CollabMode[] = ["orchestrated", "relay", "parallel"];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    onModeChange(next);
  }

  const ringColor =
    ringData.tone === "danger" ? "var(--error)" : ringData.tone === "warn" ? "var(--warning)" : "var(--info)";
  return {
    room, last, queue, submitting, error, issue, mode, onSend, onFlushQueued, onRemoveQueued, onEditQueued,
    onAssign, onSettings, onError, promptRef, id, members, projects, project, draft, setDraft, quote, setQuote,
    refs, pick, setPick, selected, setSelected, slashMode, setSlashMode, setSlashQueryMatches, slashIdx,
    setSlashIdx, fileOpen, setFileOpen, sessionMode, setSessionMode, atQuery, setAtQuery, sessionHits,
    setSessionHits, sessionIdx, setSessionIdx, fileQuery, setFileQuery, fileHits, fileLoading, fileIdx, setFileIdx,
    fileList, slashList, sessionList, slashOpen, sessionOpen, reveal, pickTrigger, slashTrigger, fileTrigger,
    sessionTrigger, single, unknown, running, stopping, requestStop, invalidTarget, input, effectiveTargets,
    inputIssue, sessionRefs, canSubmit, sendButtonMode, canSwitchMode, focusAgent, targetedSubset, recipientsLabel,
    mentionItems, slashItems, ringData, mention, runSlash, addRef, removeRef, toggleSessionRef, syncInputPopovers,
    cycleMode, ringColor,
  } as const;
}

export { useComposerDraft };
