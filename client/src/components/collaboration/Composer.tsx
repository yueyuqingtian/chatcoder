/** plan-20261213-collab-queue-attachments：全功能协作输入框——排队消息、@成员、接力/并行切换、文件引用、/命令、会话内模型切换与上下文环。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client";
import {
  IconArrowRight,
  IconAt,
  IconFileText,
  IconLayers,
  IconPaperclip,
  IconRingProgress,
  IconTerminal,
} from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import { IconSendStop } from "../iconkit/MorphIcons";
import { WorkspaceChip } from "../composer/WorkspaceChip";
import { useChatStore } from "../../store/chat";
import { Button, Collapse, Input, Popover, Textarea, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { CollabQueueTray } from "./CollabQueueTray";
import {
  contextPercent,
  contextTone,
  formatTokens,
  matchSlashCommands,
  modeLabel,
  names,
  recipients,
  SLASH_COMMANDS,
  stripInputToken,
  type Agent,
  type AttachedFileRef,
  type CollabMode,
  type CollabSessionCandidate,
  type Job,
  type QueuedRound,
  type Room,
  type Round,
  type SessionRefItem,
  type SlashAction,
} from "./model";
import { ResourceActions, ResourceChips, useResourceInput } from "./ComposerResources";
import { resourceIssue } from "./inputResources";
import { ModelSwitcher } from "./ModelSwitcher";
import { Approval } from "./Progress";
import { SessionMentionContent } from "./SessionMentionPopover";
import { useBot } from "./store";

type Props = {
  room: Room;
  last?: Round;
  queue: QueuedRound[];
  latestByAgent: Partial<Record<Agent, Job>>;
  ready: boolean;
  submitting: boolean;
  error: string;
  issue: string;
  mode: CollabMode;
  onModeChange: (mode: CollabMode) => void;
  onSend: () => void;
  onStop: () => Promise<void>;
  onFlushQueued: (itemId: string) => void;
  onRemoveQueued: (itemId: string) => void;
  onEditQueued: (item: QueuedRound) => void;
  onSlash: (cmd: SlashAction) => void;
  onAssign: (agent?: Agent, text?: string) => void;
  onSettings: (tab: string) => void;
  onError: (msg: string) => void;
  promptRef: React.RefObject<HTMLTextAreaElement>;
};

export function Composer({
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
        : current.length >= 8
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

  return (
    <div className="co-bottom co-width" {...input.drop}>
      {(error || issue) && (
        <div role="alert" className="co-error-banner">
          {error || issue}
        </div>
      )}

      <Collapse open={Boolean(last?.pending)} lazy>
        {last?.pending && (
          <Approval
            key={last.pending.id}
            pending={last.pending}
            id={id}
            queueCount={last.pending_list?.length ?? 1}
          />
        )}
      </Collapse>

      <CollabQueueTray
        items={queue}
        running={running}
        onFlush={onFlushQueued}
        onRemove={onRemoveQueued}
        onEdit={onEditQueued}
      />

      <div className={"composer-main co-composer" + (input.dragOver ? " is-drag-over" : "")}>
        {input.dragOver && <div className="composer-drop-hint">
          <IconPaperclip size={16} /><span>松开以添加图片/附件，或引用项目内文件夹</span>
        </div>}
        <Popover
          open={pick}
          onClose={() => setPick(false)}
          ignoreRefs={[pickTrigger, promptRef]}
          role="listbox"
          aria-label="选择收件成员"
          className="co-picker co-member-pop"
          placement="top-start"
        >
          <div className="co-pop-title">选择收件成员</div>
          <Button
            block
            size="sm"
            variant="ghost"
            onClick={() => {
              onAssign();
              setPick(false);
            }}
            role="option"
            aria-selected={selected === -1}
            onMouseEnter={() => setSelected(-1)}
            icon={icon("team", 15)}
          >
            {mode === "orchestrated" ? "全员规划编排" : mode === "parallel" ? "全员并行对照" : "全员顺序接力"}
          </Button>
          {mentionItems.map((m, i) => (
            <Button
              block
              size="sm"
              key={m.agent}
              variant={selected === i ? "subtle" : "ghost"}
              role="option"
              aria-selected={selected === i}
              onMouseEnter={() => setSelected(i)}
              onClick={() => mention(m.agent)}
            >
              <Avatar agent={m.agent} size={18} />
              <span className="co-grow">
                <b>{names[m.agent]}</b>
                <small className="co-clip">{m.name}</small>
              </span>
            </Button>
          ))}
          <Button
            block
            size="sm"
            variant="ghost"
            icon={icon("message", 15)}
            onClick={() => {
              setPick(false);
              setSessionIdx(0);
              setSessionMode(atQuery || /(?:^|\s)@[^\s]*$/.test(draft) ? "at" : "button");
            }}
          >
            <span className="co-grow">
              <b>引用其他会话上下文…</b>
              <small className="co-clip">读取常规会话或其他协作会话记录</small>
            </span>
          </Button>
        </Popover>

        <Popover
          open={sessionOpen}
          onClose={() => {
            setSessionMode("none");
            setAtQuery("");
          }}
          ignoreRefs={[sessionTrigger, promptRef]}
          aria-label="引用其他会话上下文"
          className={"co-picker co-session-pop" + (sessionMode === "at" ? " is-at-mode" : "")}
          placement="top-start"
        >
          <SessionMentionContent
            open={sessionOpen}
            mode={sessionMode === "at" ? "at" : "button"}
            externalQuery={atQuery}
            roomId={room.id}
            projectId={room.project}
            selected={sessionRefs}
            activeIdx={sessionIdx}
            listRef={sessionList}
            onActiveIdxChange={setSessionIdx}
            onHitsChange={setSessionHits}
            onPick={toggleSessionRef}
            onFocusInput={() => window.setTimeout(() => promptRef.current?.focus(), 0)}
            onClose={() => {
              setSessionMode("none");
              setAtQuery("");
              promptRef.current?.focus();
            }}
          />
        </Popover>

        <Popover
          open={slashOpen}
          onClose={() => {
            setSlashMode("none");
            setSlashQueryMatches(null);
          }}
          ignoreRefs={[slashTrigger, promptRef]}
          role="listbox"
          aria-label="协作快捷命令"
          className="co-picker co-slash-pop"
          placement="top-start"
        >
          <div className="co-pop-title">协作快捷命令</div>
          <div ref={slashList} className="co-slash-options">
            {slashItems.map((item, i) => (
              <Button
                key={item.cmd}
                block
                size="sm"
                variant={slashIdx === i ? "subtle" : "ghost"}
                role="option"
                aria-selected={slashIdx === i}
                onMouseEnter={() => setSlashIdx(i)}
                onClick={() => runSlash(item.cmd)}
              >
                <b className="co-slash-cmd">{item.label}</b>
                <small className="co-grow">{item.desc}</small>
              </Button>
            ))}
          </div>
        </Popover>

        <Popover
          open={fileOpen}
          onClose={() => setFileOpen(false)}
          ignoreRefs={[fileTrigger]}
          className="co-picker co-file-pop"
          placement="top-start"
        >
          <div className="co-pop-title">引用项目文件</div>
          <Input
            autoFocus
            size="sm"
            aria-label="按文件名或路径搜索项目文件"
            placeholder="输入文件名或路径过滤…"
            value={fileQuery}
            onChange={(e) => setFileQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || fileLoading || !fileHits.length) return;
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (fileIdx + (e.key === "ArrowUp" ? -1 : 1) + fileHits.length) % fileHits.length;
                setFileIdx(next);
                reveal(fileList.current, next);
              } else if (e.key === "Enter" && fileHits[fileIdx]) {
                e.preventDefault();
                addRef(fileHits[fileIdx]);
              }
            }}
            clearable
          />
          <div className="co-file-hits" ref={fileList} role="listbox" aria-label="可引用的文件" aria-busy={fileLoading}>
            {fileLoading && <small className="co-file-empty">搜索中…</small>}
            {!fileLoading && !fileHits.length && <small className="co-file-empty">未找到匹配文件</small>}
            {fileHits.map((f, i) => (
              <Button key={f.path} block size="sm" variant={fileIdx === i ? "subtle" : "ghost"}
                role="option" aria-selected={fileIdx === i} onMouseEnter={() => setFileIdx(i)} onClick={() => addRef(f)}>
                <FileIcon name={f.name} size={15} />
                <span className="co-grow">
                  <b className="co-clip">{f.name}</b>
                  <small className="co-clip">{f.path}</small>
                </span>
              </Button>
            ))}
          </div>
        </Popover>

        <Collapse open={Boolean(quote)} lazy>
          <div className="co-row co-quote">
            <span className="co-clip">
              转交自 {quote && names[quote.source]} · {quote?.text}
            </span>
            {action("取消转交", icon("close", 14), () => setQuote(null))}
          </div>
        </Collapse>

        <ResourceChips input={input} targets={effectiveTargets} issue={inputIssue} />
        <Collapse open={refs.length > 0}>
          <div className="co-refs-strip">
            {refs.map((r) => (
              <span className="co-ref-chip" key={r.path}>
                <FileIcon name={r.name} size={13} />
                <Tooltip content={r.path}>
                  <span className="co-clip">{r.name}</span>
                </Tooltip>
                <Button
                  size="xs"
                  iconOnly
                  icon={icon("close", 11)}
                  aria-label={"移除引用 " + r.name}
                  onClick={() => removeRef(r.path)}
                />
              </span>
            ))}
          </div>
        </Collapse>

        <div className="composer-input-wrap">
        <Textarea
          className="composer-input"
          ref={promptRef}
          rows={1}
          spellCheck={false}
          aria-expanded={pick || slashOpen || sessionOpen}
          aria-haspopup="listbox"
          value={draft}
          aria-label="任务内容"
          onPaste={input.paste}
          placeholder={
            running
              ? quote
                ? "补充交接要求，按 Enter 加入排队…"
                : single
                  ? `执行中，继续输入给 ${recipientsLabel} 加入排队…`
                  : "任务执行中，可继续输入、粘贴图片并按 Enter 加入排队…"
              : quote
                ? "补充交接要求…"
                : single
                  ? `发送给 ${recipientsLabel}，支持粘贴截图、@ 引用会话或 / 快捷命令…`
                  : "描述任务，支持粘贴图片、@ 指定成员或引用会话、/ 快捷命令…"
          }
          onChange={(e) => {
            const text = e.target.value;
            setDraft(text);
            onError("");
            syncInputPopovers(text, e.target.selectionStart, true);
          }}
          onClick={(e) => {
            if (sessionMode === "at" || pick || slashMode === "input") {
              syncInputPopovers(draft, e.currentTarget.selectionStart, false);
            }
          }}
          onKeyUp={(e) => {
            if (
              (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") &&
              (sessionMode === "at" || pick || slashMode === "input")
            ) {
              syncInputPopovers(draft, e.currentTarget.selectionStart, false);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            const select = (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
            if (e.key === "Escape" && (slashOpen || pick || sessionOpen)) {
              e.preventDefault();
              setSlashMode("none");
              setSlashQueryMatches(null);
              setPick(false);
              setSessionMode("none");
              setAtQuery("");
              return;
            }
            if (slashOpen && slashItems.length) {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (slashIdx + (e.key === "ArrowUp" ? -1 : 1) + slashItems.length) % slashItems.length;
                setSlashIdx(next);
                reveal(slashList.current, next);
                return;
              }
              if (select) {
                e.preventDefault();
                runSlash(slashItems[slashIdx]?.cmd ?? slashItems[0].cmd);
                return;
              }
            }
            if (sessionMode === "at" && sessionHits.length) {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (sessionIdx + (e.key === "ArrowUp" ? -1 : 1) + sessionHits.length) % sessionHits.length;
                setSessionIdx(next);
                reveal(sessionList.current, next);
                return;
              }
              if (select) {
                e.preventDefault();
                const item = sessionHits[Math.min(sessionIdx, sessionHits.length - 1)];
                if (item) {
                  toggleSessionRef({
                    kind: item.kind,
                    id: item.id,
                    title: item.title,
                    project_name: item.project_name,
                  });
                }
                return;
              }
            }
            if (pick && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              e.preventDefault();
              // -1 是全员，键盘与鼠标可选范围保持一致。
              const length = mentionItems.length + 1;
              setSelected((selected + 1 + (e.key === "ArrowUp" ? -1 : 1) + length) % length - 1);
            } else if (pick && select) {
              e.preventDefault();
              if (selected >= 0 && mentionItems[selected]) mention(mentionItems[selected].agent);
              else { onAssign(); setPick(false); }
            } else if (select && e.key === "Enter") {
              e.preventDefault();
              if (canSubmit && !e.repeat) onSend();
            }
          }}
        />

        </div>
        <div className="composer-toolbar cc-toolbar co-toolbar">
          <div className="composer-tools-left cc-tools-left co-tb-left">
            <ResourceActions input={input} targets={effectiveTargets} onOpen={() => {
              setFileOpen(false);
              setSessionMode("none");
              setPick(false);
              setSlashMode("none");
            }} />
            <Button
              ref={pickTrigger}
              size="sm"
              className={"cc-chip cc-mode-chip" + (pick ? " is-open" : "") + (targetedSubset ? " is-targeted" : "")}
              variant={pick || targetedSubset ? "subtle" : "ghost"}
              aria-label={"收件成员：" + recipientsLabel}
              aria-expanded={pick}
              disabled={single || Boolean(quote)}
              onClick={() => {
                promptRef.current?.focus({ preventScroll: true });
                setSelected(0);
                setPick(!pick);
                setSlashMode("none");
                setFileOpen(false);
                setSessionMode("none");
              }}
              icon={
                single ? (
                  <Avatar agent={members[0].agent} size={15} />
                ) : targetedSubset ? (
                  <AvatarStack members={effectiveTargets.map((agent) => ({ agent }))} size={15} />
                ) : (
                  <IconAt size={15} />
                )
              }
            >
              <span className="cc-chip-label">{recipientsLabel}</span>
            </Button>

            {canSwitchMode && (
              <Tooltip
                content={
                  mode === "orchestrated"
                    ? "当前：规划编排（规划者按角色拆解步骤并指派执行），点击切换协作模式"
                    : mode === "parallel"
                      ? "当前：并行对照（全员同时独立作答），点击切换协作模式"
                      : "当前：顺序接力（上游交接给下游），点击切换协作模式"
                }
              >
                <Button
                  size="sm"
                  className={"cc-chip co-mode-btn" + (mode !== "relay" ? " is-parallel" : "")}
                  aria-label={"当前协作模式：" + modeLabel[mode] + "，点击切换"}
                  variant={mode !== "relay" ? "subtle" : "ghost"}
                  icon={
                    mode === "orchestrated" ? (
                      icon("cluster", 14)
                    ) : mode === "parallel" ? (
                      <IconLayers size={14} />
                    ) : (
                      <IconArrowRight size={14} />
                    )
                  }
                  onClick={cycleMode}
                >
                  <span className="co-mode-label">
                    {mode === "orchestrated" ? "编排" : mode === "parallel" ? "并行" : "接力"}
                  </span>
                </Button>
              </Tooltip>
            )}

            <Tooltip content={sessionRefs.length ? `引用其他会话上下文（已选 ${sessionRefs.length} 个）` : "引用其他会话上下文（@）"}>
              <Button
                ref={sessionTrigger}
                size="sm"
                iconOnly={sessionRefs.length === 0}
                className={sessionRefs.length > 0 ? "cc-chip co-tb-counted" : undefined}
                variant={sessionOpen || sessionRefs.length > 0 ? "subtle" : "ghost"}
                icon={icon("message", 15)}
                aria-label="引用其他会话上下文"
                onClick={() => {
                  setSessionIdx(0);
                  setSessionMode(sessionOpen ? "none" : "button");
                  setFileOpen(false);
                  setPick(false);
                  setSlashMode("none");
                }}
              >
                {sessionRefs.length > 0 ? <span className="co-tb-count">{sessionRefs.length}</span> : null}
              </Button>
            </Tooltip>

            <Tooltip content={refs.length ? `引用项目文件（已选 ${refs.length} 项）` : "引用项目文件"}>
              <Button
                ref={fileTrigger}
                size="sm"
                iconOnly={refs.length === 0}
                className={refs.length > 0 ? "cc-chip co-tb-counted" : undefined}
                variant={fileOpen || refs.length > 0 ? "subtle" : "ghost"}
                icon={<IconFileText size={15} />}
                aria-label="引用项目文件"
                onClick={() => {
                  setFileOpen(!fileOpen);
                  setSessionMode("none");
                  setPick(false);
                  setSlashMode("none");
                }}
              >
                {refs.length > 0 ? <span className="co-tb-count">{refs.length}</span> : null}
              </Button>
            </Tooltip>

            <Tooltip content="快捷命令（/）">
              <Button
                ref={slashTrigger}
                size="sm"
                iconOnly
                variant={slashOpen ? "subtle" : "ghost"}
                icon={<IconTerminal size={15} />}
                aria-label="快捷命令"
                onClick={() => {
                  promptRef.current?.focus({ preventScroll: true });
                  setSlashMode(slashOpen ? "none" : "button");
                  setSlashQueryMatches(null);
                  setSlashIdx(0);
                  setPick(false);
                  setFileOpen(false);
                  setSessionMode("none");
                }}
              />
            </Tooltip>

            {(invalidTarget || (unknown.length > 0 && !pick && !sessionOpen)) && (
              <small className="co-clip co-error" aria-live="polite">
                {invalidTarget
                  ? "请先取消转交"
                  : draft.endsWith("@")
                    ? "请选择成员"
                    : "未加入 · @" + unknown[0]}
              </small>
            )}
          </div>

          <div className="composer-tools-right cc-tools-right co-tb-right">
            <ModelSwitcher
              room={room}
              disabled={running}
              focusAgent={focusAgent}
              onSettings={onSettings}
              onError={onError}
            />

            <Tooltip content={ringData.tip || "暂无上下文用量数据"}>
              <span className="co-ring-wrap" tabIndex={0} aria-label={"上下文占用：" + (ringData.tip || "未报告")}
                role={ringData.hasPct ? "meter" : "img"} aria-valuenow={ringData.hasPct ? ringData.pct : undefined}
                aria-valuemin={ringData.hasPct ? 0 : undefined} aria-valuemax={ringData.hasPct ? 100 : undefined}>
                <IconRingProgress
                  value={ringData.hasPct ? ringData.pct / 100 : 0}
                  size={22}
                  strokeWidth={2.4}
                  indicatorColor={ringColor}
                  loading={running && !ringData.hasPct}
                />
              </span>
            </Tooltip>

            <Tooltip
              content={
                sendButtonMode === "stop"
                  ? stopping ? "正在停止当前轮次" : "停止当前执行轮次"
                  : sendButtonMode === "queue"
                    ? "加入排队（当前轮结束后自动发送）· Enter"
                    : "发送 · Enter，换行 · Shift+Enter"
              }
            >
              <Button
                size="md"
                className={"cc-send is-" + sendButtonMode}
                variant="primary"
                iconOnly
                loading={submitting}
                aria-label={
                  sendButtonMode === "stop"
                    ? stopping ? "正在停止" : "停止执行"
                    : sendButtonMode === "queue"
                      ? "加入排队"
                      : "发送"
                }
                disabled={sendButtonMode === "stop" ? stopping : !canSubmit}
                icon={<IconSendStop mode={sendButtonMode} size={16} />}
                onClick={() =>
                  sendButtonMode === "stop"
                    ? void requestStop()
                    : onSend()
                }
              />
            </Tooltip>
          </div>
        </div>
      </div>
      <div className="cc-under">
        <WorkspaceChip projects={projects} currentId={room.project} locked branch={project?.worktree_branch ?? null}
          onSelect={() => { /* 会话的工作目录随项目锁定 */ }} />
        <small className="co-clip">
          {draft.length > 32000
            ? `${draft.length.toLocaleString()} / 40,000`
            : stopping
              ? "正在停止当前轮次，已排队消息会保留"
              : running
                ? "执行中：Enter 加入排队 · Shift+Enter 换行"
              : "Enter 发送 · Shift+Enter 换行"}
        </small>
      </div>
    </div>
  );
}
