import {claimDraft,draftOwner,useDraftsStore} from "../../store/drafts";
/** 侧边对话（plan-20261017-side-session P2–P5）：右侧面板里的子会话。
 *
 * - 侧边对话是主会话的子会话：可以新建多个，各自拥有完整的消息流与工具调用；
 * - 消息流与输入框与主对话使用同一组件（MessageFlow / ComposerCore），通过会话作用域切换数据源，
 *   因此插件、技能、模式、模型、思考深度、附件的交互与主输入一致；
 * - 「引用主对话」：按需挑选主对话的若干轮，随下一条提问发送给子会话（只发送一次）；
 * - 「发回主对话」：把子会话的最后一条回答预填到主输入框，由用户确认后再发送。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type MessageOut, type SessionOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { buildContextBlock, useSideChatStore } from "../../store/sideChat";
import { ComposerCore } from "../chat/ComposerCore";
import { MessageFlow } from "../chat/MessageFlow";
import { ConvoScopeProvider } from "../chat/convoScope";
import { msgText } from "../chat/timeline";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button, Empty, IconButton, Tooltip } from "../ui";
import { IconArrowUpRight, IconAt, IconMessageSquare, IconPlus, IconTrash, IconX } from "../icons";

/** 主对话的一轮：用户提问 + 其后的 AI 正文（仅作为引用候选，不含工具调用与思考）。
 *  agentFinal 是该轮最后一段 AI 正文（通常就是结论），引用超出篇幅时优先完整保留它。 */
interface MainTurn { key: string; user: string; agent: string; agentFinal: string }

/** plan-156-620：引用的总篇幅预算（字符）。此前每轮硬截到 4000 字，长结论被拦腰截断；
 *  现在不截单轮，只有所选轮次合计超出预算时才省略各轮的「过程说明」，用户提问与结论始终完整。 */
const QUOTE_BUDGET_CHARS = 60000;

/** 组装引用：先尝试全文；超预算时每轮只保留提问与结论，并明确标注省略了什么。 */
function quoteTurns(chosen: MainTurn[]): Array<{ user: string; assistant: string }> {
  const full = chosen.map((t) => ({ user: t.user, assistant: t.agent }));
  const total = full.reduce((n, t) => n + t.user.length + t.assistant.length, 0);
  if (total <= QUOTE_BUDGET_CHARS) return full;
  return chosen.map((t) => ({
    user: t.user,
    assistant: t.agentFinal === t.agent
      ? t.agent
      : `（本轮过程说明共 ${t.agent.length - t.agentFinal.length} 字，因引用篇幅较大已省略；以下为本轮结论原文）\n${t.agentFinal}`,
  }));
}

function buildTurns(messages: MessageOut[]): MainTurn[] {
  const turns: MainTurn[] = [];
  const agentParts: string[][] = [];
  let cur: MainTurn | null = null;
  for (const m of messages) {
    if (m.thread_id != null) continue;
    if (m.sender_type === "user") {
      const text = msgText(m.content).trim();
      if (!text) continue;
      cur = { key: `m${m.id}`, user: text, agent: "", agentFinal: "" };
      turns.push(cur);
      agentParts.push([]);
      continue;
    }
    if (m.sender_type !== "agent" || m.msg_type !== "text" || !cur) continue;
    if ((m.content ?? {}).thinking) continue;
    const text = msgText(m.content).trim();
    if (text) agentParts[agentParts.length - 1].push(text);
  }
  turns.forEach((t, i) => {
    t.agent = agentParts[i].join("\n\n");
    t.agentFinal = agentParts[i][agentParts[i].length - 1] ?? "";
  });
  return turns;
}

export const oneLine = (s: string, n = 40) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 子会话里最后一条非空的 AI 正文 */
function lastAssistantText(messages: MessageOut[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.sender_type !== "agent" || m.msg_type !== "text" || m.thread_id != null) continue;
    if ((m.content ?? {}).thinking) continue;
    const text = msgText(m.content).trim();
    if (text) return text;
  }
  return "";
}

function ownsSide(parentId: number, row: SessionOut) {
  return Number.isSafeInteger(row?.id) && row.id > 0 && row.id !== parentId &&
    row.side_parent_id === parentId && (row.side_kind == null || row.side_kind === "side");
}

export function useSidePanelState(visible:boolean) {
  const parentId = useChatStore((s) => s.currentSessionId);
  const [refPicking, setRefPicking] = useState(false);
  // 侧聊可见不等于用户正在引用正文。平时不持有主记录，也不为每次消息变动全量构建候选。
  const mainMessages = useChatStore((s) => visible && refPicking ? s.messages : null);
  const mainTurns = useMemo(() => mainMessages ? buildTurns(mainMessages) : [], [mainMessages]);

  const [children, setChildren] = useState<SessionOut[]>([]);
  const [activeId, selectId] = useState<number | null>(null);
  const selectChild=(child?:SessionOut,fresh=false)=>{
    if(child&&claimDraft(child.id,child.created_at,fresh))useSideChatStore.getState().forgetSide(child.id);
    selectId(child?.id??null);
  };
  const setActiveId=(id:number|null)=>selectChild(children.find(row=>row.id===id));
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 引用面板是浮层：脱离文档流，展开/收起不会改变消息流高度（否则空态插图会上下跳） */
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const quoteBtnRef = useRef<HTMLSpanElement | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** 待删除的侧边会话（删除前确认） */
  const [removeTarget, setRemoveTarget] = useState<SessionOut | null>(null);
  const [removing, setRemoving] = useState(false);
  const [readVersion, bumpRead] = useState(0);
  const writing = useRef(false);
  const generation = useRef(0);
  useLayoutEffect(() => {
    ++generation.current;
    writing.current = false;
    return () => { ++generation.current; };
  }, [parentId]);
  const reload = () => {
    if (!writing.current && !loading) bumpRead(v => v + 1);
  };

  // 切换主会话或手动核对时只重读列表，不重放上次写入。
  useEffect(() => {
    const prior = children.find(c => c.id === activeId);
    selectId(null);
    setChildren([]);
    setError(null);
    if (parentId == null) return;
    let cancelled = false;
    setLoading(true);
    api.listSideSessions(parentId)
      .then((list) => {
        if (cancelled) return;
        if (!Array.isArray(list) || !list.every(child => ownsSide(parentId, child)) ||
            new Set(list.map(c => c.id)).size !== list.length) throw new Error("侧边会话归属待核对。");
        setChildren(list);
        selectChild(list.find(c => c.id === prior?.id && c.created_at === prior.created_at) ?? list.at(-1));
      })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [parentId, readVersion]);

  // 打开当前子会话的连接；切换或离开时关闭，避免后台连接堆积
  useEffect(() => {
    // plan-156-621：切换侧边标签时清空引用勾选并收起选择器——此前勾选残留，
    // 「已选 N 轮」会带到新标签，确认后把上一标签选的轮次写进另一个会话。
    setPicked(new Set());
    setRefPicking(false);
    if (activeId == null) return;
    void useSideChatStore.getState().openSide(activeId);
    return () => { useSideChatStore.getState().closeSide(activeId); };
  }, [activeId]);

  // 引用面板是浮层（展开不改变消息流高度）：按项目规则补上「点外关闭 + Esc 关闭」
  useEffect(() => {
    if (!refPicking) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (pickerRef.current?.contains(t)) return;
      // 触发按钮自己处理开合，不在这里抢先关闭
      if (quoteBtnRef.current?.contains(t)) return;
      setRefPicking(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setRefPicking(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [refPicking]);

  // 顶部动作和引用提示不订阅 token 缓冲。正文流由 MessageFlow 独立处理。
  const messages = useSideChatStore(s => visible && activeId != null ? s.convos[activeId]?.messages : undefined);
  const contextDraft = useSideChatStore(s => visible && activeId != null ? s.convos[activeId]?.contextDraft ?? "" : "");
  const running = useSideChatStore(s => visible ? children.map(c => s.convos[c.id]?.isRunning ? "1" : "0").join("") : "");
  const replyText = useMemo(() => lastAssistantText(messages ?? []), [messages]);
  /** 上下文块每轮以「【第 N 轮】」开头：直接数出来，切换标签后仍能准确显示 */
  const refCount = useMemo(() => (contextDraft.match(/【第 \d+ 轮】/g) ?? []).length, [contextDraft]);

  const createSide = async () => {
    if (parentId == null || writing.current || creating || removing || loading || error) return;
    const owner = generation.current;
    writing.current = true;
    setCreating(true);
    setError(null);
    try {
      const child = await api.createSideSession(parentId);
      if (owner !== generation.current) return;
      if (!ownsSide(parentId, child) || children.some(row => row.id === child.id)) throw new Error("未收到对应的侧聊回执。");
      setChildren((list) => [...list, child]);
      selectChild(child,true);
    } catch {
      if (owner === generation.current) setError("创建结果未确认，请先核对列表。");
    } finally {
      if (owner === generation.current) { writing.current = false; setCreating(false); }
    }
  };

  /** 删除侧边会话：先停止运行中的 turn，再永久删除；删除当前会话后自动切到相邻一个。 */
  const removeSide = async (target: SessionOut) => {
    if (writing.current || removing || creating || loading || target !== removeTarget ||
        parentId == null || !ownsSide(parentId, target) || !children.includes(target)) return;
    const owner = generation.current;
    writing.current = true;
    const owns=draftOwner(String(target.id));
    setRemoving(true);
    setError(null);
    try {
      if (useSideChatStore.getState().convos[target.id]?.isRunning) {
        await useSideChatStore.getState().stopSide(target.id).catch(() => {});
      }
      if (!owns() || generation.current !== owner) return;
      const deleted = await api.deleteSession(target.id, true);
      if (deleted?.ok !== true) throw new Error("删除结果未确认。");
      if (!owns()) return;
      useDraftsStore.getState().clearDraft(String(target.id));
      useSideChatStore.getState().forgetSide(target.id);
      if (generation.current !== owner) return;
      const idx = children.findIndex((c) => c.id === target.id);
      const next = children.filter((c) => c.id !== target.id);
      setChildren(next);
      if (activeId === target.id) {
        // 优先保留原位置的下一个，没有则回退到上一个
        selectChild(next[Math.min(idx, next.length - 1)]);
      }
    } catch {
      if (owner === generation.current) setError("删除结果未确认，请先核对列表。");
    } finally {
      if (owner === generation.current) {
        writing.current = false;
        setRemoving(false);
        setRemoveTarget(null);
      }
    }
  };

  const togglePick = (key: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  /** 把所选的主对话轮次写入子会话的上下文草稿（随下一条提问发送一次） */
  const applyContext = () => {
    if (activeId == null) return;
    const chosen = mainTurns.filter((t) => picked.has(t.key));
    const block = buildContextBlock(quoteTurns(chosen));
    useSideChatStore.getState().setSideContext(activeId, block);
    setRefPicking(false);
  };

  const allPicked = mainTurns.length > 0 && picked.size === mainTurns.length;
  const toggleAll = () =>
    setPicked(allPicked ? new Set<string>() : new Set(mainTurns.map((t) => t.key)));
  /** 上下文草稿的体量：让用户在发送前知道这次会多带多少内容 */
  const draftChars = contextDraft.length;
  const draftSize = draftChars >= 1000 ? `${(draftChars / 1000).toFixed(1)}k` : String(draftChars);

  const sendBack = () => {
    if (!visible || !replyText || parentId == null || parentId !== useChatStore.getState().currentSessionId) return;
    if (!children.some(child => child.id === activeId && ownsSide(parentId, child))) return;
    useChatStore.setState({ composerBackfill: {
      key: String(parentId), text: replyText, attachments: [], quoteSource: "right-panel",
    } });
  };

  return {
    parentId, children, activeId, setActiveId, loading, creating, error, refPicking, setRefPicking,
    pickerRef, quoteBtnRef, picked, setPicked, removeTarget, setRemoveTarget, removing, running, refCount,
    replyText, createSide, sendBack, mainTurns, togglePick, toggleAll, allPicked, applyContext,
    contextDraft, draftSize, removeSide, reload,
  };
}

export function SidePanel({ visible = true }: { visible?: boolean }) {
  const {
    parentId, children, activeId, setActiveId, loading, creating, error, refPicking, setRefPicking,
    pickerRef, quoteBtnRef, picked, setPicked, removeTarget, setRemoveTarget, removing, running, refCount, reload,
    replyText, createSide, sendBack, mainTurns, togglePick, toggleAll, allPicked, applyContext,
    contextDraft, draftSize, removeSide,
  } = useSidePanelState(visible);
  if (parentId == null) {
    return (
      <div className="sd-panel">
        <Empty size="sm" mood="calm" title="先选择一个会话" desc="侧边对话属于某个主会话，选中会话后即可开启。" />
      </div>
    );
  }

  return (
    <div className="sd-panel">
      <div className="sd-head">
        <div className="sd-tabs" role="tablist" aria-label="侧边会话">
          {children.length === 0 && (
            <span className="sd-head-title"><IconMessageSquare size={13} />侧边对话</span>
          )}
          {children.map((c, i) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={c.id === activeId}
              tabIndex={c.id === activeId || (activeId == null && i === 0) ? 0 : -1}
              onKeyDown={(e) => {
                const count = children.length;
                const next = e.key === "ArrowRight" ? (i + 1) % count
                  : e.key === "ArrowLeft" ? (i + count - 1) % count
                  : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : -1;
                if (next < 0) return;
                e.preventDefault();
                setActiveId(children[next].id);
                e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
              }}
              className={`sd-tab${c.id === activeId ? " is-active" : ""}`}
              onClick={() => setActiveId(c.id)}
            >
              {running[i] === "1" && <span className="sd-tab-dot is-live" aria-hidden />}
              <span>侧边 {i + 1}</span>
            </button>
          ))}
        </div>
        <div className="sd-head-ops">
          {activeId != null && (
            <>
              <Tooltip content={refCount > 0 ? `已引用主对话 ${refCount} 轮，点击调整` : "引用主对话上下文"} side="bottom">
                <span className="sd-quote-wrap" ref={quoteBtnRef}>
                  <IconButton
                    icon={<IconAt size={14} />}
                    aria-label="引用主对话上下文"
                    aria-expanded={refPicking}
                    active={refPicking || refCount > 0}
                    size="xs"
                    onClick={() => setRefPicking((v) => !v)}
                  />
                  {refCount > 0 && !refPicking && (
                    <span className="sd-quote-badge" aria-hidden>{refCount}</span>
                  )}
                </span>
              </Tooltip>
              <Tooltip content="把最后一条回答预填到主输入框" side="bottom">
                <span>
                  <IconButton icon={<IconArrowUpRight size={13} />} aria-label="发回到主对话" size="xs"
                    disabled={!replyText} onClick={sendBack} />
                </span>
              </Tooltip>
              <Tooltip content="删除这个侧边会话" side="bottom">
                <IconButton icon={<IconTrash size={13} />} aria-label="删除侧边会话" tone="danger" size="xs"
                  disabled={removing || creating || !!error}
                  onClick={() => setRemoveTarget(children.find((c) => c.id === activeId) ?? null)} />
              </Tooltip>
            </>
          )}
          <Tooltip content="新建侧边会话" side="bottom">
            <IconButton
              icon={<IconPlus size={14} />}
              aria-label="新建侧边会话"
              size="xs"
              disabled={creating || loading || removing || !!error}
              onClick={() => void createSide()}
            />
          </Tooltip>
        </div>
      </div>

      {error && <div className="sd-notice" role="alert">{error} <Button size="xs" onClick={reload}>重新读取列表</Button></div>}

      {activeId == null ? (
        <div className="sd-empty">
          <Empty
            size="sm"
            mood="calm"
            title={loading ? "正在读取侧边会话…" : "还没有侧边会话"}
            desc="侧边会话与主对话共享同一套输入与消息展示。可以引用主对话的若干轮作为上下文，用来开启子任务。"
          />
          {!loading && !error && (
            <Button variant="secondary" size="sm" loading={creating} onClick={() => void createSide()}>
              新建侧边会话
            </Button>
          )}
        </div>
      ) : (
        <ConvoScopeProvider sessionId={activeId}>
          <div className="sd-convo">
            {refPicking && (
              <div className="sd-picker" ref={pickerRef}>
                <div className="sd-picker-head">
                  <div className="sd-picker-title">
                    引用主对话上下文
                    <span className="sd-picker-sub">随下一条提问发送一次，之后自动移除。</span>
                  </div>
                  <Tooltip content="收起" side="bottom">
                    <IconButton icon={<IconX size={12} />} aria-label="收起引用选择器"
                      onClick={() => setRefPicking(false)} />
                  </Tooltip>
                </div>
                {mainTurns.length === 0 ? (
                  <div className="sd-picker-empty">主对话还没有可引用的轮次。</div>
                ) : (
                  <>
                    <div className="sd-picker-list">
                      {mainTurns.map((t, i) => (
                        <label key={t.key} className={`sd-pick${picked.has(t.key) ? " is-checked" : ""}`}>
                          <input type="checkbox" checked={picked.has(t.key)} onChange={() => togglePick(t.key)} />
                          <span className="sd-pick-index">{i + 1}</span>
                          <span className="sd-pick-main">
                            <span className="sd-pick-q">{oneLine(t.user, 60)}</span>
                            <span className="sd-pick-a">{t.agent ? oneLine(t.agent, 80) : "（这一轮没有文字回答）"}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                    <div className="sd-picker-foot">
                      <div className="sd-picker-left">
                        <button type="button" className="sd-link" onClick={toggleAll}>
                          {allPicked ? "取消全选" : "全选"}
                        </button>
                        <span className="sd-picker-count">已选 {picked.size} 轮</span>
                      </div>
                      <div className="sd-picker-btns">
                        <Button variant="ghost" size="xs"
                          onClick={() => { setRefPicking(false); setPicked(new Set<string>()); }}>
                          取消
                        </Button>
                        <Button variant="primary" size="xs" disabled={picked.size === 0} onClick={applyContext}>
                          引用到提问
                        </Button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="sd-body">
              {/* key 按会话切换：消息流内部的构建器 / 滚动位置 / 展开态不得跨会话复用，
                  否则切换侧边标签时会短暂看到上一个会话的内容。 */}
              <MessageFlow
                visible={visible}
                key={activeId}
                features={{ jumpDots: false, search: false, planCard: false, suggestionCard: false }}
                emptyText="这是新的侧边会话，直接在下方提问"
              />
            </div>

            {/* 上下文注入条紧贴输入卡：说明「只是一次性上下文」，可一键移除 */}
            {contextDraft && (
              <div className="sd-context">
                <IconMessageSquare size={12} />
                <span className="sd-context-text">
                  已引用主对话 {refCount} 轮上下文
                  <span className="sd-context-sub"> · 约 {draftSize} 字 · 随下一条提问发送一次</span>
                </span>
                <button type="button" className="sd-context-x" aria-label="取消引用"
                  onClick={() => useSideChatStore.getState().setSideContext(activeId, "")}>
                  <IconX size={12} />
                </button>
              </div>
            )}

            <div className="sd-composer">
              <ComposerCore variant="chat" followFocusRequest={false} />
            </div>
          </div>
        </ConvoScopeProvider>
      )}

      <ConfirmDialog
        open={removeTarget != null}
        title="删除侧边会话"
        message={removeTarget
          ? `将永久删除这个侧边会话及其全部消息与运行记录，无法恢复。若它正在运行，会先停止当前回复。`
          : ""}
        confirmLabel="删除"
        danger
        busy={removing}
        busyLabel="正在删除…"
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => { if (removeTarget) void removeSide(removeTarget); }}
      />
    </div>
  );
}
