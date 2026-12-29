import { containsRunningTurn } from "../../../../frontend/src/core/messageLocations";
import { messageIdLookup } from "../../utils/messageChanges";
import { useContext, useMemo, useRef, useState, useCallback } from "react";
import type { TimelineEntry } from "./timeline";
import {
    createVisibleTimelineBuilder, createRoundMerger, lastPersistedText, getTurnById, tailRoundIndex,
  } from "./timeline";
import { SideRollback } from "./SideRollback";
import { TurnGroup } from "./TurnGroup";
import { StreamingTail } from "./StreamingTail";
import { SuggestionCard } from "./SuggestionCard";
import { useChatStore } from "../../store/chat";
import { useMessageHistory } from "../../store/messageHistory";
import { useScoped, useScopedGetter, ConvoScopeContext } from "./convoScope";
import { latestWorkflowEndMs, selectSessionWorkflowBusy, useWorkflowStore } from "../../store/workflow";
import { parseUtc } from "../../utils/time";
import { advanceUserSendSignal, type UserSendSignal } from "../../utils/userSendSignal";
import { FlowErrorCard, StandaloneEntry, SubagentWaitingLine } from "./MessageFlow.shared";
import { MessageFlowCore } from "./MessageFlow.viewport";
import { failedReplyAction } from "./failedReplyAction";
import { useStoppedReply } from "./useStoppedReply";

/** 主会话数据源（source="main"）：全局 store 驱动，完整功能。 */
function MainMessageFlow({
  visible = true,
  actions,
  scrollTarget,
  clearScrollTarget,
  className,
  emptyText,
  suggestionCard,
  jumpDots = true,
}: {
  visible?: boolean;
  actions?: "full" | "copy-only" | "none";
  scrollTarget?: { threadId?: number; turnId?: number } | null;
  clearScrollTarget?: () => void;
  className?: string;
  emptyText?: string;
  /** plan-156-621：false 时不渲染主会话的后续任务建议卡（侧边对话场景） */
  suggestionCard?: boolean;
  jumpDots?: boolean;
}) {
  const getScoped = useScopedGetter();
  const messages = useScoped("messages");
  const loadedMessageIds = useMemo(() => messageIdLookup(messages), [messages]);
  const turns = useScoped("turns");
  const isRunning = useScoped("isRunning");
  const runningTurnId = useScoped("runningTurnId");
  // v39: 后台子代理运行数——主会话等待子代理时显示「等待子代理结束…」
  const pendingSubagents = useScoped("pendingSubagents");
  const currentSessionId = useScoped("currentSessionId");
  const historyWindow = useMessageHistory(currentSessionId);
  const sideScope = useContext(ConvoScopeContext);
  /* plan-20261020-suggestion-gate：会话首次加载期间消息还没渲染出来。
   * 建议卡属于「已收口的一轮」，先于消息出现会让人以为任务只剩这一步，因此等消息落地后再展示。
   * 侧边对话（ConvoScopeProvider）不消费主仓库的加载态——它本身也关闭了建议卡。 */
  const sessionLoading = useChatStore((s) => s.sessionLoading);
  const messagesPending = useContext(ConvoScopeContext) == null && sessionLoading;
  /* plan-20261115-flow-subagent-ready：消息流首帧是否已渲染并测量落定（由 MessageFlowCore 上报）。
   * 为什么不能只看 sessionLoading：缓存命中路径（store/chat.ts 里 `set({ sessionLoading: false })`）
   * 在切会话时立刻把它置假，而虚拟化首帧还没测量落定，兜底槽位会抢先把未落位子代理卡画在轮末，
   * 等 spawn 条目到齐再跳回原位。就绪信号与加载态**并列**抑制兜底槽位，两条路径都覆盖。
   * 本组件按会话 key 重建，切会话天然从 false 开始。 */
  const [flowReady, setFlowReady] = useState(false);
  const suppressUnplaced = messagesPending || !flowReady || historyWindow.hasBefore;
  // 主代理未在跑、但后台工作流在执行（含工作流结束后等待唤醒主代理的空档）：消息流下方显示「等待响应…」（工作流才是此刻的执行者）
  const workflowBusy = useWorkflowStore((s) => selectSessionWorkflowBusy(s, currentSessionId));
  // 本会话已启动的工作流里最晚的结束时刻（完成 / 取消 / 暂停）：整轮「已工作」用时的终点下限，见 TurnGroup
  const backgroundEndedAt = useWorkflowStore((s) => (currentSessionId == null ? 0 : latestWorkflowEndMs(s.bySession[currentSessionId])));
  const subagentMeta = useScoped("subagentMeta");
  // S8（FlowEngine）：**不再**订阅 streamingBuffers / thinkingBuffers。
  // 缓冲每帧换新引用，此前会让整棵消息流每帧重渲染（运行期“更卡”的头号来源）。
  // 现在订阅下沉到 <StreamingTail>（只重渲染那一个组件），主树与 delta 解耦。
  // plan-95: 计划卡归属 turn——卡片内嵌到该 turn 行尾随时间线滚动，
  // 不再固定在消息流最底部（与后续新消息脱节）
  const planTurnId = useScoped("pendingPlan")?.turnId ?? null;
  // v30: 压缩中状态（compact.started 载荷）——v42: 不再在消息流尾部渲染「正在压缩上下文」
  // 统计卡片（用户反馈与状态行重复、样式突兀），改为把流式状态行文案从「处理中…」切换为「压缩中…」。
  const isCompacting = useScoped("isCompacting");

  const subagentsByTurn = useMemo(() => {
    // plan-330-1648 M7: 透传 error——卡片/面板据此展示失败原因（不再只有一个红叉）
    // plan-20261013-wf-order: 透传 turnId / programId / spawnMessageId——工作流节点卡据此定位到其创建位置
    const map = new Map<
      number,
      Array<{
        agentId: number;
        name: string;
        status: string;
        error?: string | null;
        turnId: number;
        programId: number | null;
        spawnMessageId: number | null;
        startedAt: string | null;
        endedAt: string | null;
        workflowKind: string | null;
        subagentMode: string | null;
        subagentRole: string | null;
        subagentProfileName: string | null;
      }>
    >();
    for (const [aid, m] of Object.entries(subagentMeta)) {
      if (m.turnId == null) continue;
      const list = map.get(m.turnId) ?? [];
      list.push({
        agentId: Number(aid),
        name: m.name,
        status: m.status,
        error: m.error ?? null,
        turnId: m.turnId,
        programId: m.programId ?? m.workflow?.program_id ?? null,
        spawnMessageId: m.spawnMessageId ?? null,
        startedAt: m.startedAt ?? null,
        endedAt: m.endedAt ?? null,
        workflowKind: m.workflow?.kind ?? null,
        subagentMode: m.subagentMode ?? null,
        subagentRole: m.subagentRole ?? null,
        subagentProfileName: m.subagentProfileName ?? null,
      });
      map.set(m.turnId, list);
    }
    return map;
  }, [subagentMeta]);

  /** 一轮（含并入的续跑轮）内的子代理。续跑轮派发的子代理归属续跑轮的 turn，合并轮须并集各轮，
   *  否则这些子代理卡不会出现在任何位置（plan-20261013-wf-order）。单轮保持原数组引用，不影响 memo。
   *
   *  plan-586-2374：合并轮的并集结果按「轮 id 组合」缓存。原先每次调用都 `flatMap` 出新数组，
   *  而它作为 `subagents` prop 传给 TurnGroup → `unplacedSubagents` / `placeWorkflowNodeCards`
   *  / 三次切段的依赖全被推翻、每渲染重算，正好抵消本轮把 placeWorkflowNodeCards 变为
   *  O(cards × items) 缓存的收益（合并轮在续跑会话里很常见）。 */
  // plan-20261216：子代理状态改变的当次渲染就应取新快照；不能等 effect 清空旧桶后再等无关更新。
  const subagentsOfRound = useMemo(() => {
    type Turn = Extract<TimelineEntry, { kind: "turn" }>;
    const cache = new WeakMap<Turn, NonNullable<ReturnType<typeof subagentsByTurn.get>>>();
    return (entry: Turn) => {
      const ids = entry.turnIds ?? (entry.turnId != null ? [entry.turnId] : []);
      if (!ids.length) return undefined;
      if (ids.length === 1) return subagentsByTurn.get(ids[0]);
      let merged = cache.get(entry);
      if (!merged) {
        merged = ids.flatMap((id) => subagentsByTurn.get(id) ?? []);
        cache.set(entry, merged);
      }
      return merged.length ? merged : undefined;
    };
  }, [subagentsByTurn]);

  // plan-41-227: 时间线直接用落库消息本体（按 id 序），位置只由 id 决定。
  //
  // 历史实现（v41/v42）在注入消息（"立即发送"）落库时快照"当时正在流式的 agent"，
  // 等该段落库后把它前移到注入消息上方，充当"注入前 / 注入后"的时间分割点。
  // 实测该前移会让位置来回跳：段落库瞬间从流式槽位（注入消息下方）跳到注入消息上方，
  // turn 结束后标记清空又落回 id 序（用户反馈"位置不按时间线，任务完成后才回到该在的位置"）。
  // 现在注入消息落库即按 id 序固定——后端广播已带 turn_id，直接归入所属 turn，不再二次搬移。

  // v30: 被压缩的消息保留在时间线上（不隐藏）；压缩块卡由 SUMMARY 消息渲染。
  // S8b：改用增量构建器——单条消息落库只重建它所在的那个 turn，其余 turn 的 entry
  // 对象逐项复用（引用不变）⇒ 下游 memo 的 TurnGroup 继续命中，不再全量重渲染。
  const buildEntries = useMemo(() => createVisibleTimelineBuilder(), []);
  // 续跑轮（工作流 / 子代理唤醒后的回复）并入前一轮：一轮只有一个计时条、一排操作按钮（plan-282-1530 阶段 D）
  const mergeRounds = useMemo(() => createRoundMerger(), []);
  // plan-20261016-ux（问题 8）：空会话 / 连续切换时的「模型已切换」分隔线不展示（见 pruneModelDividers）
  const entries = useMemo(() => mergeRounds(buildEntries(messages)), [mergeRounds, buildEntries, messages]);

  /** 强制贴底信号：用户消息条数。
   *
   *  为什么需要：注入消息落在**已存在的** turn entry 内部，entries.length 与末尾 entry
   *  形态都不变 ⇒ MessageFlowCore 里"末尾新增以用户消息开头的新 turn → 滚底"的判定不会
   *  触发，点了「立即发送」或发新消息后视图不会跟到底。
   *  这里用"用户消息条数"作信号：每新增一条用户消息（含注入与乐观占位）即 +1，
   *  核心层据此无条件贴底——语义精确且不会因流式内容变化而误触发。 */
  const sendSignal = useRef<UserSendSignal>({ sessionId: null, confirmed: 0, optimistic: 0, sequence: 0 });
  const userMsgSeq = useMemo(() => {
    sendSignal.current = advanceUserSendSignal(sendSignal.current, currentSessionId, messages);
    return sendSignal.current.sequence;
  }, [messages, currentSessionId]);

  const plansByTurn = useScoped("plansByTurn");

  // plan-75-334 阶段1：在父层一次性计算全局派生值，避免每个 TurnGroup 重复 selector
  // 2. 流错误相关状态（每个 TurnGroup 都需要判断是否需要隐藏错误消息）
  const flowErrorTurnId = useScoped("flowError")?.turnId ?? null;
  const hiddenTurnErrors = useScoped("hiddenTurnErrors");

  // plan-20261014-actions-wait：后台（工作流 / 子代理）仍在跑时，消息流尾部那一轮不算结束——
  // 主代理即使已收工（turn 行状态为 completed），后台跑完后服务端还会唤醒续跑并并入该轮。
  // 口径与输入框 busy、底部「等待响应… / 等待子代理结束…」一致；只作用于尾部一轮，
  // 之后若又有了新一轮，更早的轮次即视为已结束。
  // 尾部一轮跳过 turn_id 回填前的唤醒孤儿条目（它马上并入前一轮），避免唤醒消息到达的瞬间上一轮不再是尾部。
  const backgroundBusy = workflowBusy || pendingSubagents > 0;
  const tailIndex = useMemo(() => tailRoundIndex(entries), [entries]);
  const thinkingInTimeline = useMemo(() => containsRunningTurn(entries, runningTurnId), [entries, runningTurnId]);
  const persistedText = useMemo(() => lastPersistedText(entries), [entries]);
  const activeRoundStartMs = useMemo(() => {
    const tail = tailIndex >= 0 ? entries[tailIndex] : undefined;
    const ids = tail && tail.kind === "turn"
      ? (tail.turnIds ?? (tail.turnId != null ? [tail.turnId] : []))
      : (runningTurnId != null ? [runningTurnId] : []);
    let best = 0;
    for (const id of ids) {
      const raw = getTurnById(turns, id)?.started_at;
      const ms = raw ? parseUtc(raw) : 0;
      if (ms > 0 && (best === 0 || ms < best)) best = ms;
    }
    if (best === 0 && runningTurnId != null) {
      const raw = getTurnById(turns, runningTurnId)?.started_at;
      const ms = raw ? parseUtc(raw) : 0;
      if (ms > 0) best = ms;
    }
    return best > 0 ? best : undefined;
  }, [entries, tailIndex, turns, runningTurnId]);

  const renderEntry = useCallback(
    (entry: TimelineEntry, index: number) => {
      if (entry.kind !== "turn") return <StandaloneEntry entry={entry} />;
      // v12: 已回滚 turn 显示专用横幅（回滚后消息被软删，以此占位区分「回滚了」与「没执行」）
      // plan-334-1661 S3: 改用 O(1) 索引（原先每次渲染每个可见条目都做一次 O(turns) 的 find）
      // plan-75-334 阶段1：一次查询同时供「回滚横幅」与「turn 行状态 props」使用
      const turnRow = getTurnById(turns, entry.turnId);
      const rolledBack = turnRow?.status === "rolled_back";
      // 并入续跑轮时整轮的运行态与行状态取最后一个 turn：整轮结束才算结束
      const tailTurnId = entry.turnIds?.[entry.turnIds.length - 1] ?? entry.turnId;
      const turnRowStatus = getTurnById(turns, tailTurnId)?.status;
      // plan-723-3029 R2：补 runningTurnId != null 守卫——entry.turnIds 缺省且两者同为 null 时
      // `null === null` 会判成运行中（进会话首帧的缓存恢复、无 turn 的独立条目都会踩到）。
      const roundRunning = entry.turnIds
        ? runningTurnId != null && entry.turnIds.includes(runningTurnId)
        : runningTurnId != null && runningTurnId === entry.turnId;
      // 计划卡内嵌到其归属 turn 内部规划说明之后、执行操作之前（彻底根治时序倒挂沉底 Bug）
      const hasTurnPlan = entry.turnId != null && (plansByTurn[entry.turnId] != null || entry.turnId === planTurnId);
      return (
        <TurnGroup
          entry={entry}
          isRunning={roundRunning}
          rolledBack={rolledBack}
          subagents={subagentsOfRound(entry)}
          actions={actions}
          hasPlan={hasTurnPlan}
          globalRunning={isRunning}
          flowErrorTurnId={flowErrorTurnId}
          hiddenTurnErrors={hiddenTurnErrors}
          turnStatus={turnRowStatus}
          awaitingBackground={backgroundBusy && index === tailIndex}
          backgroundEndedAt={index === tailIndex ? backgroundEndedAt : 0}
          // 会话首屏历史还没落地 / 消息流首帧还没测量落定时先不画「未落位子代理卡」：
          // 那时 WS 补发的尾部消息已进 store，但派发子代理的 spawn_subagent 条目还没到，
          // 卡片会先沉到轮末再跳回原位（见 suppressUnplacedSubagents）。
          // plan-20261115-flow-subagent-ready：抑制条件补上 flowReady——缓存命中路径
          // sessionLoading 已为假，但虚拟化首帧同样还没测量落定。
          suppressUnplacedSubagents={suppressUnplaced}
          flowReady={flowReady}
        />
      );
    },
    [turns, runningTurnId, subagentsOfRound, planTurnId, plansByTurn, actions, isRunning, flowErrorTurnId, hiddenTurnErrors, backgroundBusy, tailIndex, backgroundEndedAt, suppressUnplaced, flowReady]
  );

  // S8：流式文本/信号不再在此计算（已下沉到 <StreamingTail> 的精确 selector）。
  const turnStatus = useScoped("turnStatus");
  const workflowOnly = !isRunning && workflowBusy;
  const stopped = useStoppedReply(sideScope == null && visible && !messagesPending ? currentSessionId : null,
    isRunning, turns, messages);
  // plan-308-1542 需求1：任务执行类错误卡（只进消息流，不弹右上角 Toast）
  const flowError = useScoped("flowError");
  const failure = flowError && failedReplyAction(flowError,currentSessionId,messages,turns,
    isRunning || backgroundBusy || messagesPending,getScoped);
  const hasSuggestion = useChatStore((state) => state.pendingSuggestion != null);
  const clearFlowError = useScoped("clearFlowError");
  const dismissTurnError = useScoped("dismissTurnError");
  /* plan-549-2281（第7项）：主消息流**自己**订阅滚动目标。
   * 此前靠外层把 scrollTarget 一路传下来，但唯一渲染点（plugins/builtin.ts 注册的
   * props={source:"main"}）从来没传过——任务摘要面板点「定位到执行消息」写进 store 后
   * 没有任何消费者，表现为「点了没反应」，目标还一直挂着不清。
   * 允许外部 props 覆盖（侧边对话等复用场景可以自行控制），缺省读 store。 */
  const storeScrollTarget = useChatStore((s) => sideScope==null?s.scrollTarget:null);
  const storeClearScrollTarget = useChatStore((s) => s.clearScrollTarget);
  const effectiveScrollTarget = scrollTarget !== undefined ? scrollTarget : storeScrollTarget;
  const effectiveClearScrollTarget = clearScrollTarget ?? (sideScope==null?storeClearScrollTarget:undefined);
  /* plan-549-2281（第7项）：子代理 → 所属 turn 的解析放在这一层——
   * subagentMeta 只有主消息流作用域里才有，内核是主/子代理共用的通用组件。
   * 解析不到 turnId 时传 null 给内核，由内核负责清理（目标不能一直挂在 store 里）。 */
  const resolvedScrollTarget = useMemo(() => {
    if (!effectiveScrollTarget) return null;
    if (effectiveScrollTarget.turnId != null) return effectiveScrollTarget;
    const tid = effectiveScrollTarget.threadId;
    if (tid == null) return null;
    const agentTurnId = subagentMeta[tid]?.turnId;
    return agentTurnId != null ? { turnId: agentTurnId } : null;
  }, [effectiveScrollTarget, subagentMeta]);

  const core = (
    <MessageFlowCore
      key={currentSessionId}
      visible={visible}
      historySessionId={sideScope == null ? currentSessionId : undefined}
      entries={entries}
      // 主代理未跑但工作流在跑时同样开启流式槽位（否则尾部「等待响应…」不渲染）
      running={isRunning || workflowBusy}
      renderEntry={renderEntry}
      loadedMessageIds={loadedMessageIds}
      streamingNode={
        // v42: 压缩期间状态行改显「压缩中…」（优先于「处理中…／等待响应…」；
        // 若同时存在 turn 级瞬态提示（如重试），瞬态提示仍优先）。
        <StreamingTail
          active={visible && (isRunning || workflowOnly)}
          statusLabel={turnStatus ?? (isCompacting ? "压缩中…" : undefined)}
          persistedText={workflowOnly ? "" : persistedText}
          workStartMs={activeRoundStartMs}
          thinkingInTimeline={thinkingInTimeline}
        />
      }
      trailingNode={
        // plan-156-619 S10：后续任务建议卡优先级最高——它是本轮收尾后的「下一步」，
        // 与错误卡同为收尾信息，但建议是正向出口，放在更靠前的位置更容易被看到。
        // 运行中 / 等待子代理时不展示：建议只属于「已收口」的一轮。
        // plan-156-621：侧边对话等复用场景可通过 suggestionCard=false 关闭。
        // plan-20261020-suggestion-gate：消息尚未落地（会话首次加载中）时不展示建议卡。
        !isRunning && pendingSubagents === 0 && !flowError && !messagesPending && suggestionCard !== false && hasSuggestion ? <SuggestionCard />
          // v39: 后台子代理运行期间主会话保持“运行中”——主 turn 未跑但有子代理在跑时，
          // 用与流式状态行同款样式显示「等待子代理结束…」（完成后服务端自动唤醒新一轮）。
          : !isRunning && pendingSubagents > 0 ? <SubagentWaitingLine count={pendingSubagents} workStartMs={activeRoundStartMs} />
          // plan-308-1542 需求1：任务执行类错误统一在消息流末尾报（不弹右上角）
          : flowError && failure ? (
            <FlowErrorCard
              text={failure.text}
              resumeDraft={flowError.recovery === "home-draft"}
              onRetry={failure.retry}
              // plan-41-228：关闭 = 清除末尾卡 + 隐藏该 turn 内同源 ERROR 消息（否则同一条错误换个样式又冒出来）
              onClose={() => { dismissTurnError(flowError.turnId); clearFlowError(); }}
            />
          )
          : stopped
      }
      forceBottomKey={userMsgSeq}
      sessionKey={currentSessionId ?? 0}
      onFlowReady={setFlowReady}
      jumpDots={jumpDots}
      search
      scrollTarget={resolvedScrollTarget}
      clearScrollTarget={effectiveClearScrollTarget}
      className={className}
      emptyText={emptyText ?? "选择或创建会话，开始你的任务"}
    />
  );
  return sideScope==null?core:<SideRollback key={sideScope} sessionId={sideScope} visible={visible}>{core}</SideRollback>;
}

export { MainMessageFlow };
