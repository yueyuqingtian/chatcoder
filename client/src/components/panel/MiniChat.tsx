import { usePanelStore } from "../../store/panel";
import { createPortal } from "react-dom";
/** 主对话小窗（plan-20261016-ux 问题 10）：右侧面板全屏时，右下角浮出当前会话的精简对话，可直接发送。
 *
 * 三种状态（记住用户上次的选择）：
 *  - 隐藏：工具栏小胶囊（对话图标 + 运行指示），点击打开，可拖到任意位置；
 *  - 打开：浮窗；点击浮窗外部或按 Esc 收回胶囊——与其它浮层同一交互；标题栏可拖动浮窗；
 *  - 常驻：浮窗一直显示，点击外部不收起，只能手动收起。
 *
 * plan-20261017-goal12 项 1：
 *  - 实时：运行中在末尾给出「正在执行 N 个操作 / 当前状态」，工具调用计数随落库即时更新；
 *  - 贴底：内容高度变化（图片加载、Markdown 重排、流式增长）都会跟随到底部；上滑后出现「新消息」提示；
 *  - 附件：用户消息里的图片显示缩略图（点击放大），文件显示为芯片；输入框支持粘贴 / 选择附件；
 *  - 拖动：标题栏拖动小窗、拖动胶囊，位置以右下角锚点记住，窗口缩放后自动收回可视区。
 *
 * 只展示「对话」本身；工具明细、审批等完整操作仍在主界面（退出全屏即回到原位置）。
 * 发送走与主输入框相同的 sendTurn（运行中自动排队），模式 / 模型 / 思考深度沿用当前会话设置。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { api, resolveFileUrl, type AttachmentInfo } from "../../api/client";
import { useChatStore, useCurrentSession } from "../../store/chat";
import { useUiStore } from "../../store/ui";
import { resolveEnterDelivery, resolveSendButtonState, type MessageDelivery } from "../composer/queueDelivery";
import { useDraftsStore, normalizeDraftMode } from "../../store/drafts";
import { useMergedStreamText } from "../../store/streamMerged";
import { dragMini } from "../../../../frontend/src/core/miniDrag";
import { MiniEntryPort, MiniHeadPort } from "../../plugins/MiniChromePort";
import { openGallery } from "../../store/gallery";
import { MarkdownContent } from "../MarkdownContent";
import { StreamingMarkdown } from "../chat/StreamingMarkdown";
import { rewriteDsmlForStream } from "../chat/dsmlStream";
import { msgText } from "../chat/timeline";
import { toolVerb } from "../chat/toolLabels";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { attachmentsOf } from "../chat/AttachmentCard";
import { StickyBottom } from "../chat/stickyBottom";
import { IconArrowDown, IconFileText, IconMessageSquare, IconMinus, IconOperationCluster, IconPaperclip, IconPin, IconSpinner, IconX } from "../icons";
import { IconSendStop } from "../iconkit/MorphIcons";
import { Button, Tooltip } from "../ui";
import { miniHistory } from "../../../../frontend/src/core/miniHistory";

type MiniState = "hidden" | "open" | "pinned";
const STATE_KEY = "chatcoder.miniChat";
const WIN_ANCHOR_KEY = "chatcoder.miniChat.anchor";
const PILL_ANCHOR_KEY = "chatcoder.miniChat.pillAnchor";
/** 只渲染最近这么多条（小窗是「看一眼、补一句」的场景，完整历史在主界面） */
const MAX_ITEMS = 40;
/** 锚点到视口边缘的最小留白 */
const EDGE = 8;

function loadState(): MiniState {
  try {
    const v = localStorage.getItem(STATE_KEY);
    // 新用户进入工具全屏时先保留完整工作区。已明确选择展开／常驻时照旧。
    return v === "pinned" || v === "open" ? v : "hidden";
  } catch { return "hidden"; }
}

/** 锚点：距视口右、下边缘的距离（窗口缩放后仍贴住同一角） */
interface Anchor { right: number; bottom: number }
const DEFAULT_ANCHOR: Anchor = { right: 16, bottom: 16 };

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}
function clampAnchor(a: Anchor, w = 1, h = 1): Anchor {
  const right = clamp(a.right, EDGE, window.innerWidth - w - EDGE);
  const bottom = clamp(a.bottom, EDGE, window.innerHeight - h - EDGE);
  return right === a.right && bottom === a.bottom ? a : { right, bottom };
}
function loadAnchor(key: string): Anchor {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "null") as Partial<Anchor> | null;
    if (raw && typeof raw.right === "number" && typeof raw.bottom === "number") return clampAnchor({ right: raw.right, bottom: raw.bottom });
  } catch { /* 读不到时用默认锚点 */ }
  return DEFAULT_ANCHOR;
}
function saveAnchor(key: string, a: Anchor) {
  try { localStorage.setItem(key, JSON.stringify(a)); } catch { /* 存储不可用时只在本次生效 */ }
}

/** 投影与位置持久化在宿主，指针事务不依赖 React，也不订阅消息流。 */
function useAnchorDrag(anchor: Anchor, setAnchor: (a: Anchor) => void, storageKey: string) {
  const ref = useRef<HTMLElement | null>(null) as MutableRefObject<HTMLElement | null>;
  const drag = useRef<ReturnType<typeof dragMini> | null>(null);
  const justDragged = useRef(false);
  useLayoutEffect(() => () => drag.current?.cancel(), []);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement> | PointerEvent) => {
    const el = ref.current;
    if (!el || e.button !== 0 || !e.isPrimary || drag.current || !(e.currentTarget instanceof HTMLElement)) return;
    const hit = (e.target as Element).closest("button, input, textarea, select, a, [data-no-drag]");
    if (hit && hit !== el) return;
    // 标题拖动不能让浏览器先将焦点从草稿框转到 body；否则取消时选区还在却不能接着写。
    if (el !== e.currentTarget && el.contains(document.activeElement)) e.preventDefault();
    justDragged.current = false;
    drag.current = dragMini(el, e.currentTarget, e, (suppressClick, r) => {
      drag.current = null;
      justDragged.current = suppressClick;
      if (!r) return;
      const next = clampAnchor({right:window.innerWidth - r.right, bottom:window.innerHeight - r.bottom}, r.width, r.height);
      setAnchor(next);
      saveAnchor(storageKey, next);
    });
  };
  return {
    ref, justDragged,
    style: { right: anchor.right, bottom: anchor.bottom } as const,
    handlers: {
      onPointerDown,
      onPointerMove: (e: ReactPointerEvent<HTMLElement> | PointerEvent) => drag.current?.move(e),
      onPointerUp: (e: ReactPointerEvent<HTMLElement> | PointerEvent) => drag.current?.up(e),
    },
  };
}

function isImageAtt(a: AttachmentInfo): boolean {
  return a.type === "image" || (a.mime_type ?? "").startsWith("image/");
}

export function MiniChat({native=false}:{native?:boolean}) {
  const [state, setState] = useState<MiniState>(loadState);
  const setMini = (next: MiniState) => {
    setState(next);
    try { localStorage.setItem(STATE_KEY, next); } catch { /* 存储不可用时只在本次生效 */ }
  };
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const session = useCurrentSession();
  const open = state !== "hidden";
  const messages = useChatStore((s) => open ? s.messages : null);
  const isRunning = useChatStore((s) => s.isRunning || s.runningTurnId != null);
  const turnStatus = useChatStore((s) => open ? s.turnStatus : null);
  /** 运行中的工具数（实时）：工具结果落库前也能看到「正在执行」 */
  const liveTools = useChatStore((s) => open ? Object.keys(s.runningToolResults).length : 0);
  const queued = useChatStore((s) => open ? s.queuedInputs.length : 0);
  const streamText = useMergedStreamText(open && isRunning);
  const items = useMemo(() => messages ? miniHistory(messages,MAX_ITEMS,msgText,attachmentsOf) : [], [messages]);
  const shownStream = useMemo(() => (isRunning ? rewriteDsmlForStream(streamText) : ""), [isRunning, streamText]);

  const [input, setInput] = useState("");
  const [atts, setAtts] = useState<AttachmentInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const [winAnchor, setWinAnchor] = useState<Anchor>(() => loadAnchor(WIN_ANCHOR_KEY));
  const [pillAnchor, setPillAnchor] = useState<Anchor>(() => loadAnchor(PILL_ANCHOR_KEY));
  const winDrag = useAnchorDrag(winAnchor, setWinAnchor, WIN_ANCHOR_KEY);
  const [docked, setDocked] = useState(() => pillAnchor === DEFAULT_ANCHOR);
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const moveFocus = useRef<"entry" | "box" | null>(null);
  const pillDrag = useAnchorDrag(pillAnchor, (a) => {
    setDocked(false);
    setPillAnchor(a);
  }, PILL_ANCHOR_KEY);

  // 右栏由插件懒加载。仅等待首次挂载，不观察消息流，也不改变既有拖动锚点。
  useLayoutEffect(() => {
    if (!docked || currentSessionId == null) return;
    const panel = document.querySelector(".app-pane-right");
    if (!panel) return;
    const attach = () => {
      const target = panel.querySelector<HTMLElement>(".rp-chat-dock");
      if (target) setDock(target);
      return !!target;
    };
    if (attach()) return;
    const observer = new MutationObserver(() => { if (attach()) observer.disconnect(); });
    observer.observe(panel, {childList:true, subtree:true});
    return () => observer.disconnect();
  }, [currentSessionId, docked]);

  const rootRef = useRef<HTMLDivElement | null>(null) as MutableRefObject<HTMLDivElement | null>;
  const bodyRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** plan-20261020-pts：与主消息流共用贴底内核——此前在滚动事件里按 24px 阈值重算跟随，
   *  图片加载、Markdown 重排引起的位置钳制同样会被误判成「用户离开底部」。 */
  const [following, setFollowing] = useState(true);
  const [sticky] = useState(() => new StickyBottom({
    onFollowChange: (f) => {
      setFollowing(f);
      if (f) setUnseen(false);
    },
  }));
  useLayoutEffect(() => {
    if (!open && moveFocus.current === "entry") pillDrag.ref.current?.focus({preventScroll:true});
    if (open && moveFocus.current === "box") taRef.current?.focus({preventScroll:true});
    moveFocus.current = null;
  }, [open, pillDrag.ref]);

  // 首次挂载与实际尺寸改变时按当前外框避让。不能把 380×540 的对话当成 120×120。
  useLayoutEffect(() => {
    const el = open ? rootRef.current : !docked ? pillDrag.ref.current : null;
    if (!el) return;
    const onResize = () => {
      const w = el.offsetWidth, h = el.offsetHeight;
      if (w && h) (open ? setWinAnchor : setPillAnchor)((a) => clampAnchor(a, w, h));
    };
    onResize();
    const observer = new ResizeObserver(onResize);
    observer.observe(el);
    window.addEventListener("resize", onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [open, docked, pillDrag.ref]);

  // 打开（非常驻）时：点击浮窗外部或 Esc 收回胶囊
  useEffect(() => {
    if (state !== "open") return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && rootRef.current?.contains(t)) return;
      // 浮层（下拉 / 弹窗）不算外部：小窗里的表格「展开」等弹窗挂在 body 下
      if ((t as HTMLElement | null)?.closest?.("[data-radix-popper-content-wrapper], [role='dialog']")) return;
      setMini("hidden");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (rootRef.current?.contains(document.activeElement)) moveFocus.current = "entry";
      setMini("hidden");
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [state]);

  // 小窗打开时绑定贴底内核并直接落到底部；内容高度变化（图片加载、Markdown 重排、表格展开）由内核的尺寸观察跟随
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!open || !el) return;
    sticky.attach(el);
    sticky.setContent(flowRef.current);
    sticky.stick();
    return () => sticky.detach();
  }, [open, sticky]);

  // 新消息 / 流式增长：跟随时贴底；不跟随时记下「有新消息」
  useLayoutEffect(() => {
    if (sticky.isFollowing()) {
      sticky.pin();
      setUnseen(false);
    } else if (items.length > 0 || shownStream) {
      setUnseen(true);
    }
  }, [items, shownStream, open, sticky]);

  const jumpToLatest = () => {
    setUnseen(false);
    sticky.stick(true);
  };

  // 输入框随内容增高（最多约 5 行）
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  }, [input, open]);

  const queueMessageMode = useUiStore((s) => s.queueMessageMode);
  if (currentSessionId == null) return null;

  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    const got: AttachmentInfo[] = [];
    for (const f of files) {
      try { got.push(await api.uploadFile(f)); } catch { /* 单个文件失败不阻断其余附件 */ }
    }
    if (got.length > 0) setAtts((prev) => [...prev, ...got]);
    setUploading(false);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "file") {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const openImage = (list: AttachmentInfo[], idx: number) => {
    const imgs = list.filter(isImageAtt);
    openGallery(imgs.map((a) => ({ url: resolveFileUrl(a.url), name: a.filename, size: a.size })), Math.max(0, imgs.indexOf(list[idx])));
  };

  const send = (deliveryOverride?: MessageDelivery) => {
    const text = input.trim();
    if (!text && atts.length === 0) return;
    const st = useChatStore.getState();
    if (st.currentSessionId !== currentSessionId) return;
    const mode = normalizeDraftMode(session?.permission_mode);
    // 深度按会话隔离：会话记录（服务端持久化）优先，其次本会话草稿，最后才回落全局最近值
    const effort = session?.reasoning_effort
      ?? useDraftsStore.getState().getDraft(`s${currentSessionId}`)?.reasoningEffort
      ?? st.lastReasoningEffort ?? undefined;
    sticky.stick();
    // 与主输入框同口径：agent 透传 null（引擎默认全量工具），其余模式名原样透传；运行中按队列消息设置决定入队或立即注入
    const delivery: MessageDelivery = deliveryOverride ?? queueMessageMode;
    void st.sendTurn(text, atts as unknown as Record<string, unknown>[], effort, mode === "agent" ? null : mode, session?.model_id ?? st.lastModelId ?? null, [], delivery);
    setInput("");
    setAtts([]);
  };
  const stop = () => {
    const st = useChatStore.getState();
    if (st.currentSessionId !== currentSessionId) return;
    if (st.isRunning) void st.cancelTurn();
    void st.stopSessionExecution();
  };
  const canSend = input.trim().length > 0 || atts.length > 0;
  const sendMode = resolveSendButtonState({
    isHome: false,
    busy: isRunning,
    isTurnRunning: isRunning,
    hasContent: canSend,
    uploading,
    queueMode: queueMessageMode,
  });

  /** 运行态文案：优先用后端给出的状态，其次按实时工具数，最后才是泛化的等待 */
  const liveLine = turnStatus
    || (liveTools > 0 ? `正在执行 ${liveTools} 个操作` : shownStream ? "处理中…" : "等待响应…");

  if (!open) {
    const inBar = docked && dock?.isConnected;
    const show = (detail: number) => {
      if (pillDrag.justDragged.current && detail !== 0) return;
      if (detail === 0) moveFocus.current = "box";
      setMini("open");
    };
    if (native) {
      const button = <MiniEntryPort running={isRunning} grip={pillDrag.handlers}
        anchor={inBar ? undefined : pillDrag.style}
        element={(el) => { pillDrag.ref.current = el; }} open={show}/>;
      return inBar && dock ? createPortal(button, dock) : button;
    }
    const entry = (
      <button
        ref={pillDrag.ref as RefObject<HTMLButtonElement>}
        type="button"
        className="mini-chat-pill"
        style={inBar ? undefined : pillDrag.style}
        onPointerDown={pillDrag.handlers.onPointerDown}
        onPointerMove={pillDrag.handlers.onPointerMove}
        onPointerUp={pillDrag.handlers.onPointerUp}
        onClick={(e) => show(e.detail)}
        aria-haspopup="dialog"
        aria-label="打开对话小窗（可拖动）"
      >
        <IconMessageSquare size={16} />
        <span>对话</span>
        {isRunning && <IconSpinner size={12} />}
      </button>
    );
    const trigger = <Tooltip content="打开主对话，可拖出工具栏" side="bottom">{entry}</Tooltip>;
    return inBar && dock ? createPortal(trigger, dock) : entry;
  }

  return (
    <div
      ref={(el) => { rootRef.current = el; winDrag.ref.current = el; }}
      className={"mini-chat" + (state === "pinned" ? " is-pinned" : "")}
      style={winDrag.style}
      role="dialog"
      aria-label="主对话小窗"
    >
      {native ? <MiniHeadPort title={session?.title || ""} running={isRunning}
        grip={winDrag.handlers} queued={queued} pinned={state==="pinned"}
        toggle={() => setMini(state==="pinned"?"open":"pinned")}
        hide={() => { moveFocus.current = "entry"; setMini("hidden"); }}
      /> : (
      <div
        className="mini-chat-head"
        onPointerDown={winDrag.handlers.onPointerDown}
        onPointerMove={winDrag.handlers.onPointerMove}
        onPointerUp={winDrag.handlers.onPointerUp}
      >
        <IconMessageSquare size={16} />
        <span className="mini-chat-title">{session?.title || "当前对话"}</span>
        <span className="mini-chat-state" data-running={isRunning ? "1" : "0"}>
          {isRunning ? "执行中" : queued > 0 ? `${queued} 条待发送` : ""}
        </span>
        <Tooltip content={state === "pinned" ? "取消常驻（点击外部会收起）" : "常驻显示"} side="bottom">
          <button
            type="button"
            className={"ui-icon-btn mini-chat-btn" + (state === "pinned" ? " is-on" : "")}
            aria-label="常驻显示"
            aria-pressed={state === "pinned"}
            onClick={() => setMini(state === "pinned" ? "open" : "pinned")}
          >
            <IconPin size={15} />
          </button>
        </Tooltip>
        <Tooltip content="收起" side="bottom">
          <button type="button" className="ui-icon-btn mini-chat-btn" aria-label="收起对话小窗" onClick={() => {
            moveFocus.current = "entry";
            setMini("hidden");
          }}>
            <IconMinus size={15} />
          </button>
        </Tooltip>
      </div>
      )}
      <div className="mini-chat-body" ref={bodyRef}>
        <div className="mini-chat-flow" ref={flowRef}>
          {items.length === 0 && !shownStream && (
            <div className="mini-chat-empty">还没有对话，在下方输入开始</div>
          )}
          {items.map((it) => {
            if (it.kind === "user") {
              return (
                <div key={it.key} className="mini-chat-user-wrap">
                  {it.atts.length > 0 && (
                    <div className="mini-chat-atts">
                      {it.atts.map((a, i) => isImageAtt(a) ? (
                        <button key={`${a.url}-${i}`} type="button" className="mini-chat-thumb" aria-label={`查看图片 ${a.filename}`} onClick={() => openImage(it.atts, i)}>
                          <img src={resolveFileUrl(a.url)} alt={a.filename} loading="lazy" decoding="async" />
                        </button>
                      ) : (
                        <Tooltip key={`${a.url}-${i}`} content={a.filename} side="top">
                          <Button variant="ghost" size="xs" onClick={() => usePanelStore.getState().openResource({source:"attachment",session_id:it.sessionId,message_id:it.messageId,file_id:a.file_id},useChatStore.getState().currentSessionId)}>
                            <IconFileText size={13} />
                            <span>{a.filename}</span>
                          </Button>
                        </Tooltip>
                      ))}
                    </div>
                  )}
                  {it.text && <div className="mini-chat-user">{it.text}</div>}
                </div>
              );
            }
            if (it.kind === "tools") {
              return (
                // plan-20261017-ux-overhaul：与主消息流同一套工具图标与可读动作名，不再只给一个笼统计数
                <div key={it.key} className="mini-chat-tools">
                  <span className="mini-chat-tools-ic">
                    {it.last ? <ToolGlyph tool={it.last} size={14} /> : <IconOperationCluster size={14} />}
                  </span>
                  <span>
                    {it.last ? toolVerb(it.last) : "执行了操作"}
                    {it.count > 1 && <em className="mini-chat-tools-more">等 {it.count} 个操作</em>}
                  </span>
                </div>
              );
            }
            if (it.kind === "error") return <div key={it.key} className="mini-chat-error">{it.text}</div>;
          if (it.kind === "image") {
            return (
              <div key={it.key} className="mini-chat-shot">
                <button type="button" className="mini-chat-thumb is-shot" aria-label={`查看${it.title}`}
                  onClick={() => openGallery([{ url: resolveFileUrl(it.url), name: it.title }], 0)}>
                  <img src={resolveFileUrl(it.url)} alt={it.title} loading="lazy" decoding="async" />
                </button>
              </div>
            );
          }
            // 复用消息流的 Markdown 作用域（行内代码 / 代码块 / 表格同款样式），行距在 .mini-chat 里收紧
            return <div key={it.key} className="mini-chat-ai turn-agent-text"><MarkdownContent>{it.text}</MarkdownContent></div>;
          })}
          {shownStream && (
            <div className="mini-chat-ai turn-agent-text is-streaming"><StreamingMarkdown>{shownStream}</StreamingMarkdown></div>
          )}
          {isRunning && (
            <div className="mini-chat-tools is-running" role="status">
              <IconSpinner size={12} />
              <span>{liveLine}</span>
            </div>
          )}
        </div>
      </div>
      {unseen && !following && (
        <button type="button" className="mini-chat-jump" onClick={jumpToLatest}>
          <IconArrowDown size={13} />
          <span>有新消息</span>
        </button>
      )}
      {atts.length > 0 && (
        <div className="mini-chat-pending" aria-label="待发送附件">
          {atts.map((a, i) => (
            <span key={`${a.url}-${i}`} className={"mini-chat-pending-item" + (isImageAtt(a) ? " is-image" : "")}>
              {isImageAtt(a)
                ? <img src={resolveFileUrl(a.url)} alt={a.filename} />
                : <IconFileText size={13} />}
              <span className="mini-chat-pending-name">{a.filename}</span>
              <button type="button" className="mini-chat-pending-x" aria-label={`移除 ${a.filename}`}
                onClick={() => setAtts((prev) => prev.filter((_, j) => j !== i))}>
                <IconX size={10} />
              </button>
            </span>
          ))}
        </div>
      )}
      <form
        className="mini-chat-composer"
        onSubmit={(e) => { e.preventDefault(); if (canSend) send(); else if (isRunning) stop(); }}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void addFiles(files);
          }}
        />
        <Tooltip content="添加附件（也可直接粘贴）" side="top">
          <button type="button" className="mini-chat-attach" aria-label="添加附件" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? <IconSpinner size={13} /> : <IconPaperclip size={15} />}
          </button>
        </Tooltip>
        <textarea
          ref={taRef}
          className="mini-chat-input"
          rows={1}
          value={input}
          placeholder={
            isRunning
              ? (queueMessageMode === "immediate"
                  ? "任务运行中，Enter 直接发送 · Alt+Enter 排队"
                  : "任务运行中，Enter 排队 · Alt+Enter 直接发送")
              : "继续对话，Enter 发送"
          }
          aria-label="对话小窗输入框"
          onChange={(e) => setInput(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            // 与主输入框一致：Enter/Alt+Enter 遵循队列消息设置、Shift+Enter 换行，输入法组字中不发送
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            const delivery = resolveEnterDelivery({
              key: e.key,
              altKey: e.altKey,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              queueMode: queueMessageMode,
              isTurnRunning: isRunning,
            });
            if (delivery != null) {
              e.preventDefault();
              if (canSend) send(delivery);
            }
          }}
        />
        <Tooltip
          content={
            sendMode === "stop"
              ? "停止"
              : isRunning
              ? (queueMessageMode === "immediate" ? "直接发送（Enter）· 排队（Alt+Enter）" : "排队（Enter）· 直接发送（Alt+Enter）")
              : "发送（Enter）"
          }
          side="top"
        >
          <button
            type="submit"
            className={"cc-send" + (sendMode === "queue" ? " is-queue" : "")}
            disabled={!canSend && !isRunning}
            aria-label={sendMode === "stop" ? "停止" : "发送"}
          >
            <IconSendStop mode={sendMode} size={16} />
          </button>
        </Tooltip>
      </form>
    </div>
  );
}
