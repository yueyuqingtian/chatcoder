import { messageIdLookup } from "../../utils/messageChanges";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import type { TimelineEntry } from "./timeline";
import { createTimelineBuilder, lastPersistedText, getTurnById } from "./timeline";
import { TurnGroup } from "./TurnGroup";
import { StreamingTail } from "./StreamingTail";
import { useChatStore, mergeHistoryIntoChat } from "../../store/chat";
import { useVisibleChat } from "../../store/visibleChat";
import { refreshMessageWindow, aroundMessages } from "../../store/messageHistory";
import { useScoped } from "./convoScope";
import { Button, Tooltip } from "../ui";
import { parseUtc } from "../../utils/time";
import { FlowVisibilityContext } from "./useRunningTicker";
import { EMPTY_SUBAGENT_MESSAGES, EMPTY_TURN_ERRORS, StandaloneEntry } from "./MessageFlow.shared";
import { MessageFlowCore } from "./MessageFlow.viewport";

/** 子代理数据源（source="subagent"）：store 消息桶 + REST 历史合并去重，流式尾部用线程缓冲。 */
function SubagentMessageFlow({
  threadId,
  actions,
  visible = true,
  className,
}: {
  threadId?: number;
  actions?: "full" | "copy-only" | "none";
  /** plan-75-334 阶段3：宿主可见性（右面板隐藏标签为 false）。 */
  visible?: boolean;
  className?: string;
}) {
  const currentSessionId = useScoped("currentSessionId");
  const storeMessages = useVisibleChat((s) => (threadId != null ? s.subagentMessages[threadId] : undefined) ?? EMPTY_SUBAGENT_MESSAGES, visible);
  const loadedMessageIds = useMemo(() => messageIdLookup(storeMessages), [storeMessages]);
  // S8：子代理流式文本同样下沉到 <StreamingTail>（见其注释），此处不再订阅缓冲。
  const subagentMeta = useVisibleChat((s) => (threadId != null ? s.subagentMeta[threadId] : undefined), visible);
  // plan-75-334 阶段1：turn 行状态改由本层统一查询（与改造前每个 TurnGroup 各自查询语义一致）
  const turns = useScoped("turns");

  // v36 修复：与 SubagentPanel / SubagentCard 口径统一——后端存在 in_progress 状态，
  // 只判 running 会把运行中的面板当成终态（计时条消失、汇报卡片提前生效、运行态标记误判）。
  const isRunning = subagentMeta?.status === "running" || subagentMeta?.status === "in_progress";

  // plan-330-1648 M6: REST 历史回填——事件桶只覆盖“本次连接期间”收到的消息，
  // 重开面板/断线/切会话后会有缺口（用户反馈：面板内容不完整）。这里按 threadId 拉一次历史，
  // 与事件桶按 id 去重后并入（升序），不覆盖已有流式状态。
  //
  // plan-723-3029：首屏装载改成「① 刷新尾锚定窗口 → ② 精确补回派发消息」一条链，
  // 失败重试按钮也复用这条链，不会出现「只补了头、尾窗口还是旧的」这种半截状态。
  /** 装载序号：切面板 / 重新装载 / 卸载时递增，用来丢弃过期回包（等价于原来的 cancelled 标志）。 */
  const loadSeqRef = useRef(0);
  const spawnMessageId = subagentMeta?.spawnMessageId ?? null;
  const [historyNotice, setHistoryNotice] = useState<{ label: string; detail: string } | null>(null);

  const loadThreadHistory = useCallback(async (sid: number, tid: number) => {
    const seq = ++loadSeqRef.current;
    const alive = () => seq === loadSeqRef.current;
    setHistoryNotice(null);
    try {
      const result = await refreshMessageWindow(sid, useChatStore.getState().subagentMessages[tid] ?? [], tid);
      if (!alive() || !result.current()) return;
      mergeHistoryIntoChat(sid, result.items, tid, result.checkedIds, result.commit);
    } catch (error) {
      /* plan-723-3029：原来是静默 `catch {}`——失败时 messageHistory 里该线程的窗口状态还是 EMPTY
       * （hasBefore=false），连「加载更早消息」按钮都不渲染，用户只看到一片空白，
       * 分不清「加载失败」还是「本来就没有记录」。现在把失败态交给宿主的提示位，自带重试入口。 */
      if (alive()) setHistoryNotice({ label: "历史加载失败，点击重试", detail: String(error) });
      return;
    }
    /* plan-723-3029：精确补回「主代理派发给该子代理的任务消息」。
     *
     * 首屏窗口是尾锚定的（server/app/services/message_window.py：按 id desc 取 + 1MB 预算，
     * 默认 limit 100），而派发消息是该线程 id 最小的一条（agent_loop 里 sender_type=user、
     * thread_id=agentId 的那条任务消息），消息一多就被裁出窗口——面板于是从「用时 N 分」开始，
     * 看不到主代理到底让它干什么。
     * 后端已在 listSessionSubagents 下发 spawn_message_id（= 该线程 min(message.id)），
     * 直接按 id 定位一次，比逐页 before 往前翻便宜得多，也不会把整个历史拉进内存。 */
    // 以实际消息桶而非“发起过请求”证明已补到任务。切走再进入时，相同定位由 request()
    // 复用进行中的读取，新视图也要等结果；旧视图不能吞掉它的成功或失败通知。
    const state = useChatStore.getState();
    const spawnId = state.subagentMeta[tid]?.spawnMessageId;
    if (spawnId == null || state.subagentMessages[tid]?.some(m => Number(m.id) === spawnId)) return;
    const current = () => alive() && useChatStore.getState().subagentMeta[tid]?.spawnMessageId === spawnId;
    try {
      const items = await aroundMessages(sid, spawnId, tid, current);
      if (!current()) return;
      if (!items.some(m => Number(m.id) === spawnId)) throw new Error("未返回派发消息");
      mergeHistoryIntoChat(sid, items, tid);
    } catch (error) {
      if (!current()) return;
      setHistoryNotice({ label: "任务消息加载失败，点击重试", detail: String(error) });
    }
  }, []);

  useEffect(() => {
    if (!visible || threadId == null || currentSessionId == null) return;
    void loadThreadHistory(currentSessionId, threadId);
    return () => { loadSeqRef.current += 1; };
  }, [threadId, currentSessionId, visible, loadThreadHistory, spawnMessageId]);

  // 将子代理消息按 timeline 构建（子代理消息通常是平铺的 tool/text/thinking）
  // S8b：同样走增量构建器（与主会话同一套引用复用语义）。
  const buildEntries = useMemo(() => createTimelineBuilder(), []);
  const entries = useMemo(() => buildEntries(storeMessages), [buildEntries, storeMessages]);
  const persistedText = useMemo(() => lastPersistedText(entries), [entries]);

  // plan-156-619 S5d：取消「末条 text = 结构化汇报卡」的判定。
  // 子会话就是普通会话，它的输出与主会话同排版（不再六节橙卡），因此无需定位该消息。

  const renderEntry = useCallback(
    (entry: TimelineEntry, index: number) => {
      if (entry.kind !== "turn") return <StandaloneEntry entry={entry} />;
      // plan-75-334 阶段1：父层统一计算的全局派生值经 props 传入。
      //  · turnStatus 保留改造前语义（子代理消息的 turn_id 也可能命中主会话 turns 行）；
      //  · flowErrorTurnId / hiddenTurnErrors 仅主消息流消费
      //    （suppressTurnError 有 flow === "main" 前提，错误抑制在子代理面板不适用）。
      const turnRowStatus = entry.turnId != null ? getTurnById(turns, entry.turnId)?.status : undefined;
      return (
        <TurnGroup
          entry={entry}
          isRunning={isRunning && index === entries.length - 1}
          actions={actions || "copy-only"}
          flow="subagent"
          agentId={threadId ?? undefined}
          globalRunning={isRunning}
          flowErrorTurnId={null}
          hiddenTurnErrors={EMPTY_TURN_ERRORS}
          turnStatus={turnRowStatus}
        />
      );
    },
    [isRunning, actions, threadId, turns, entries.length]
  );


  return (
    <FlowVisibilityContext.Provider value={visible}><MessageFlowCore
      key={threadId ?? "subagent-default"}
      visible={visible}
      historySessionId={currentSessionId}
      historyThreadId={threadId}
      entries={entries}
      running={isRunning}
      renderEntry={renderEntry}
      loadedMessageIds={loadedMessageIds}
      streamingNode={
        // plan-75-334 阶段3：面板隐藏时不推进流式视觉更新（active=false ⇒ TailBody 返回 null，
        // 流式 Markdown 不重算）；恢复可见时 active 恢复，以当前缓冲一次性对齐。
        <StreamingTail
          source={threadId ?? -1}
          thinkingInTimeline={entries.at(-1)?.kind === "turn"}
          active={isRunning && visible}
          statusLabel={isRunning ? "子代理执行中…" : undefined}
          persistedText={persistedText}
          workStartMs={subagentMeta?.startedAt ? (parseUtc(subagentMeta.startedAt) || undefined) : undefined}
        />
      }
      sessionKey={`${currentSessionId ?? 0}:${threadId ?? 0}`}
      jumpDots={false}
      search={visible}
      /* plan-723-3029：装载失败（含补派发消息失败）的可见化入口——点击重跑整条装载链。
         失败时 hasBefore=false，内核自带的「加载更早消息」不出现，所以必须由这里给出口。 */
      historyNotice={historyNotice != null && currentSessionId != null && threadId != null ? (
        <Tooltip content={historyNotice.detail}>
          <Button size="xs" variant="subtle" onClick={() => void loadThreadHistory(currentSessionId, threadId)}>
            {historyNotice.label}
          </Button>
        </Tooltip>
      ) : undefined}
      className={className}
      emptyText="子代理尚未产生输出"
    /></FlowVisibilityContext.Provider>
  );
}

export { SubagentMessageFlow };
