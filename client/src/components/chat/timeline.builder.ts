import type { MessageOut } from "../../api/client";
import { SenderType } from "@chatcoder/shared";
import { recordDerivation } from "../../perf/metrics";
import { isMessageAppend } from "../../utils/messageChanges";
import { pruneModelDividers, sameRefs, type TimelineEntry, userItemOf } from "./timeline.shared";
import { buildTurnItems } from "./timeline.turns";

/** 从扁平消息构建时间线。
 *  关键修复：turn 排序依据是该 turn 首条消息在输入数组中的原始位置，而非 turn_id 数值。
 *  这保证用户消息（先落库）所在的 turn 始终排在 AI 回复 turn 之前。
 *  v30.1: 被压缩的消息不再过滤隐藏——保留在时间线上（CompactionCard 提供折叠查看），
 *  压缩块 SUMMARY 消息按 id 顺序自然落在被压缩消息之后，时间线排序保持一致。 */
export function buildTimeline(messages: MessageOut[]): TimelineEntry[] {
  // 1. 单遍扫描：turn 消息按 turn_id 聚合（占位 entry 保持首现顺序）；
  //    turn_id 为 null 的消息就地处理——用户消息独立成组；
  //    系统/其他消息并入「前一个」turn，保证模型切换 divider 显示在切换发生的位置，
  //    而不是全部堆到消息流顶部（旧实现把所有 null-turn 消息装进同一个桶导致的 bug）。
  const entries: TimelineEntry[] = [];
  const turnMap = new Map<number, MessageOut[]>();
  const turnEntryById = new Map<number, Extract<TimelineEntry, { kind: "turn" }>>();
  let lastTurnId: number | null = null;

  for (const m of messages) {
    // plan-20261103-fork-ui：兼容隐藏旧版本已持久化的分支分隔信息。
    if (m.sender_type === SenderType.System && m.content?.divider === "fork") continue;
    const tid = m.turn_id ?? null;
    if (tid != null) {
      if (!turnMap.has(tid)) {
        turnMap.set(tid, []);
        const entry = { kind: "turn", turnId: tid, items: [] } as Extract<TimelineEntry, { kind: "turn" }>;
        turnEntryById.set(tid, entry);
        entries.push(entry);
      }
      turnMap.get(tid)!.push(m);
      lastTurnId = tid;
      continue;
    }
    if (m.sender_type === SenderType.User) {
      // 唤醒消息（turn_id 回填前/独立到达）按分隔线渲染，不显示为用户气泡
      entries.push({ kind: "turn", turnId: null, items: [userItemOf(m)] });
      continue;
    }
    if (lastTurnId != null) turnMap.get(lastTurnId)!.push(m);
    else entries.push({ kind: "standalone", msg: m });
  }

  // 2. 逐 turn 构建 items（Map 迭代顺序 = 首现顺序）
  for (const [tid, msgs] of turnMap) {
    turnEntryById.get(tid)!.items = buildTurnItems(msgs);
  }

  return entries;
}

/**
 * 增量版时间线构建器（plan-329-1647 S8b / FlowEngine）。
 *
 * ── 问题 ──
 * 任一条消息落库 ⇒ store 里 messages 换新引用 ⇒ 原实现 buildTimeline 全量重建**所有**
 * entry / item 对象 ⇒ 下游 memo 的 TurnGroup / StandaloneEntry 引用全变 ⇒ 所有可见消息
 * 重渲染（含 markdown / rehype 插件重跑）。会话运行期间每步工具调用都会触发一次。
 *
 * ── 现在 ──
 * 按 turn_id 缓存「上次的消息数组 + 构建结果」。只有当某个 turn 的消息数组**逐项引用**
 * 发生变化（典型：只有最后一个 turn 在追加消息）时才重建它，其余 turn 直接复用上次的
 * entry 对象 ⇒ memo 继续命中，只有真正变化的那一条 turn 重渲染。
 *
 * 用法：一个会话/面板持有一个 builder（`useMemo(() => createTimelineBuilder(), [])`），
 * 每次渲染调用它即可。缓存按 turn_id 键控，已消失的 turn 会被清理，不会无界增长。
 */
export function createTimelineBuilder(): (messages: MessageOut[]) => TimelineEntry[] {
  interface TurnCache { msgs: MessageOut[]; entry: Extract<TimelineEntry, { kind: "turn" }>; }
  const turnCache = new Map<number, TurnCache>();
  // 无 turn_id 的消息（用户消息独立成组 / 前置 standalone）：按消息对象身份缓存
  const msgEntryCache = new WeakMap<MessageOut, TimelineEntry>();

  type Slot = { kind: "turn"; tid: number } | { kind: "entry"; entry: TimelineEntry };

  /** plan-75-334 阶段2：上一次调用的输入快照与结果，作为「追加快路径」的前缀基准。
   *  快路径只在「旧前缀逐项引用一致、长度只增、只动尾部 turn」时启用；
   *  任何前缀变化（REST 刷新、回滚、乐观消息替换、乱序插入）都回退到全量安全路径。 */
  let lastMessages: MessageOut[] | null = null;
  // plan-20261216：追加快路径只复制结果指针，不再复制全部槽位后逐项做 Map 查找。
  const positionOf = new Map<number, number>();
  let lastResult: TimelineEntry[] | null = null;
  /** 上次扫描结束时「最后一条带 turn_id 的消息」所属 tid（null-turn 消息的归属判定沿用此值）。 */
  let lastTurnId: number | null = null;

  /** 全量安全路径：与改造前语义完全一致（逐 turn 按引用复用缓存 entry），也是所有异常情况的落点。 */
  function buildFull(messages: MessageOut[]): TimelineEntry[] {
    // ① 单遍扫描：与 buildTimeline 同一套聚合规则，但只记录「顺序槽位」，
    //    不在这里创建 turn entry 对象（推迟到第 ② 步按缓存决定复用还是新建）。
    const slots: Slot[] = [];
    const turnMsgs = new Map<number, MessageOut[]>();
    const turnOrder: number[] = [];
    let scanLastTid: number | null = null;

    for (const m of messages) {
      // plan-20261103-fork-ui：兼容隐藏旧版本已持久化的分支分隔信息。
      if (m.sender_type === SenderType.System && m.content?.divider === "fork") continue;
      const tid = m.turn_id ?? null;
      if (tid != null) {
        let arr = turnMsgs.get(tid);
        if (!arr) {
          arr = [];
          turnMsgs.set(tid, arr);
          turnOrder.push(tid);
          slots.push({ kind: "turn", tid });
        }
        arr.push(m);
        scanLastTid = tid;
        continue;
      }
      if (m.sender_type === SenderType.User) {
        let e = msgEntryCache.get(m);
        if (!e) {
          e = { kind: "turn", turnId: null, items: [userItemOf(m)] };
          msgEntryCache.set(m, e);
        }
        slots.push({ kind: "entry", entry: e });
        continue;
      }
      if (scanLastTid != null) {
        const arr = turnMsgs.get(scanLastTid);
        if (arr) arr.push(m);
        continue;
      }
      let e = msgEntryCache.get(m);
      if (!e) {
        e = { kind: "standalone", msg: m };
        msgEntryCache.set(m, e);
      }
      slots.push({ kind: "entry", entry: e });
    }

    // ② 逐 turn：逐项引用未变则复用上次 entry（memo 命中），否则只重建该 turn
    const resolved = new Map<number, TimelineEntry>();
    for (const tid of turnOrder) {
      const msgs = turnMsgs.get(tid)!;
      const cached = turnCache.get(tid);
      if (cached && sameRefs(cached.msgs, msgs)) {
        cached.msgs = msgs; // 数组对象换了但元素引用一致：更新句柄，保留 entry
        resolved.set(tid, cached.entry);
        continue;
      }
      const entry = { kind: "turn", turnId: tid, items: buildTurnItems(msgs) } as Extract<TimelineEntry, { kind: "turn" }>;
      turnCache.set(tid, { msgs, entry });
      resolved.set(tid, entry);
    }
    // 清理已消失的 turn（例如回滚/切换会话后），避免缓存无界增长
    if (turnCache.size > turnOrder.length) {
      const live = new Set(turnOrder);
      for (const tid of Array.from(turnCache.keys())) if (!live.has(tid)) turnCache.delete(tid);
    }

    positionOf.clear();
    const result = slots.map((s, position) => {
      if (s.kind === "entry") return s.entry;
      positionOf.set(s.tid, position);
      return resolved.get(s.tid)!;
    });
    // 记录本次快照，供下一次调用做「追加快路径」的前缀比对
    lastMessages = messages;
    lastResult = result;
    lastTurnId = scanLastTid;
    return result;
  }

  /** 追加快路径（plan-75-334 阶段2）：只重建「被追加的尾部 turn」与新增 turn，
   *  其余 slot 与 entry 引用原样复用——长会话追加一条消息不再是 O(N) 全量重建。
   *
   *  成立条件（由 buildCached 保证前缀一致后进入）：新增消息要么延续尾部 turn，
   *  要么开启全新 turn；一旦发现「已存在的旧 turn 被追加」立即返回 null 回退安全路径，
   *  因此刷新、回滚、乱序与乐观消息替换永远不会走这条路。 */
  function tryAppendTail(messages: MessageOut[], oldLen: number): TimelineEntry[] | null {
    const slots: Slot[] = [];
    const appendedByTid = new Map<number, MessageOut[]>();
    const append = (tid: number, m: MessageOut) => {
      const list = appendedByTid.get(tid);
      if (list) list.push(m);
      else appendedByTid.set(tid, [m]);
    };
    let fastLastTid = lastTurnId;

    for (let i = oldLen; i < messages.length; i++) {
      const m = messages[i];
      if (m.sender_type === SenderType.System && m.content?.divider === "fork") continue;
      const tid = m.turn_id ?? null;
      if (tid != null) {
        if (tid === fastLastTid) {
          append(tid, m);
        } else if (appendedByTid.has(tid)) {
          // 一批可交错到达 甲→乙→甲。尚未写回 turnCache 的甲已有槽，不能重复挂载。
          append(tid, m);
          fastLastTid = tid;
        } else if (!turnCache.has(tid)) {
          // 全新 turn：时间线继续向后延伸
          append(tid, m);
          slots.push({ kind: "turn", tid });
          fastLastTid = tid;
        } else {
          // 已存在的旧 turn 在尾部被追加：乱序插入或 REST 合并混入 → 回退安全路径
          return null;
        }
        continue;
      }
      if (m.sender_type === SenderType.User) {
        // 与安全路径一致：null-turn 用户消息独立成组，且不改变「当前 turn」归属
        let e = msgEntryCache.get(m);
        if (!e) {
          e = { kind: "turn", turnId: null, items: [userItemOf(m)] };
          msgEntryCache.set(m, e);
        }
        slots.push({ kind: "entry", entry: e });
        continue;
      }
      if (fastLastTid != null) {
        append(fastLastTid, m);
        continue;
      }
      let e = msgEntryCache.get(m);
      if (!e) {
        e = { kind: "standalone", msg: m };
        msgEntryCache.set(m, e);
      }
      slots.push({ kind: "entry", entry: e });
    }

    // 应用阶段（所有判定已通过）：只重建受影响的 turn，其 msg 数组由旧数组拼接新增项而来，
    // 保证下次即使回退到安全路径，sameRefs 仍能逐项命中并继续复用 entry。
    const result = appendedByTid.size || slots.length ? lastResult!.slice() : lastResult!;
    for (const [tid, extra] of appendedByTid) {
      const cached = turnCache.get(tid);
      const msgs = cached ? [...cached.msgs, ...extra] : extra;
      const entry = { kind: "turn", turnId: tid, items: buildTurnItems(msgs) } as Extract<TimelineEntry, { kind: "turn" }>;
      turnCache.set(tid, { msgs, entry });
      if (cached) result[positionOf.get(tid)!] = entry;
    }
    for (const slot of slots) {
      if (slot.kind === "entry") result.push(slot.entry);
      else {
        positionOf.set(slot.tid, result.length);
        result.push(turnCache.get(slot.tid)!.entry);
      }
    }
    lastMessages = messages;
    lastResult = result;
    lastTurnId = fastLastTid;
    return result;
  }

  return function buildCached(messages: MessageOut[]): TimelineEntry[] {
    // plan-75-334 阶段0：记录时间线构建次数（仅采集期间统计，零开销）
    recordDerivation("timelineBuild");

    // 同一数组引用（store 未变）⇒ 直接复用上次结果
    if (lastMessages === messages && lastResult) return lastResult;

    // 追加快路径：有上次快照、长度只增、且旧前缀逐项为同一引用
    if (lastMessages && lastResult && messages.length >= lastMessages.length) {
      const oldLen = lastMessages.length;
      let prefixSame = true;
      const trustedAppend = isMessageAppend(lastMessages, messages);
      for (let i = 0; !trustedAppend && i < oldLen; i++) {
        if (messages[i] !== lastMessages[i]) { prefixSame = false; break; }
      }
      if (prefixSame) {
        const appended = tryAppendTail(messages, oldLen);
        if (appended) return appended;
      }
    }

    // 安全路径：首次调用、REST 刷新、回滚、乱序插入、乐观消息替换、会话切换等
    return buildFull(messages);
  };
}

/** 主会话与只读索引共享同一裁剪语义。只有上轮无裁剪、且 store 保证前缀不变时才跳过旧段。 */
export function createVisibleTimelineBuilder() {
  const build = createTimelineBuilder();
  let clean: MessageOut[] | null = null;
  return (messages: MessageOut[]) => {
    const skip = clean && (clean === messages || isMessageAppend(clean, messages)) ? clean.length : 0;
    const visible = pruneModelDividers(messages, skip);
    clean = visible === messages ? messages : null;
    return build(visible);
  };
}
