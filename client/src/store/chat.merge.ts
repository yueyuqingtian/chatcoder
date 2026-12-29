import type { MessageOut, TaskOut } from "../api/client";
import { equalJson } from "../utils/equalMessage";
import { indexMessageAppend } from "../utils/messageChanges";
import { refreshMessageWindow } from "./messageHistory";
import { chatRuntime } from "./chat.runtime";

/** 有序追加：后端按 id 升序投递，常规追加 O(1)；仅乱序兜底时排序插入。 */
function _appendOrdered(messages: MessageOut[], msg: MessageOut): MessageOut[] {
  const last = messages[messages.length - 1];
  const lastId = last ? Number(last.id) || 0 : 0;
  if ((Number(msg.id) || 0) >= lastId) return indexMessageAppend(messages, [...messages, msg]);
  return [...messages, msg].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
}

/**
 * v14: 判断乐观用户消息与后端真实用户消息是否同一条。
 * 文本一致即可；仅附件（空文本）消息比较附件 file_id 集合，
 * 保证「只发文件」的消息也能被乐观消息替换而非重复追加。
 */
function _sameUserContent(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  const ta = typeof a?.text === "string" ? a.text : "";
  const tb = typeof b?.text === "string" ? b.text : "";
  if (ta || tb) return ta === tb;
  const fa = Array.isArray(a?.attachments)
    ? (a.attachments as { file_id?: unknown }[]).map((x) => String(x.file_id ?? "")).join(",")
    : "";
  const fb = Array.isArray(b?.attachments)
    ? (b.attachments as { file_id?: unknown }[]).map((x) => String(x.file_id ?? "")).join(",")
    : "";
  return fa !== "" && fa === fb;
}

/** 乐观消息临时 id 的取值起点（真实 id 是 messages 表主键，实际远小于此值）。 */
const OPTIMISTIC_ID_BASE = 1_000_000_000_000;

/** plan-549-2281 复盘：乐观消息临时 id 的**唯一**判据。
 *
 *  旧实现把「`id > 1e12`」这个魔法值抄在 6 处（合并、去重、事件替换各写一遍），
 *  任何人改临时 id 的值域都得同步改 6 处。收敛成一个函数后，值域只在这里定义，
 *  `_mergeMessages` / `_mergeRefreshed` / `addMessage` / `handleWs` 全部走同一口径。
 *
 *  为什么仍取「1e12 之后的正数」而不用负数自增：消息数组统一按 id 升序排
 *  （见 `_appendOrdered` 与各处 sort），负数会排到所有真实消息前面——刚发出的消息
 *  出现在会话顶部，之后被真实消息替换时又跳到底部，视觉上是一次明显跳动。 */
function isOptimisticMessageId(id: number): boolean {
  return id > OPTIMISTIC_ID_BASE;
}

/** 乐观消息临时 id 生成器（模块级单调自增）。
 *
 *  plan-549-2281 复盘：旧实现用 `Date.now()` 当临时 id，两个后果：
 *   · **同毫秒碰撞**——`_drainQueue` 续发排队消息、或连续两次发送落在同一毫秒，
 *     两条占位拿到同一个 id，`addMessage` 的去重（`messages.some(m => m.id === msg.id)`）
 *     直接把第二条吞掉，用户消息凭空消失；
 *   · 与真实消息的先后关系不可控（同一毫秒内真实消息也可能被判成同一条）。
 *  改为「每次 +1 的单调序列」后，同毫秒、跨会话切换都不会重复；起点仍高于真实 id，
 *  因此既有的 `isOptimisticMessageId` 判据、按 id 升序追加的既有行为全部不变。 */
let _optimisticSeq = OPTIMISTIC_ID_BASE;

function nextOptimisticMessageId(): number {
  _optimisticSeq += 1;
  return _optimisticSeq;
}

/** 乐观占位与真实消息的配对结果。 */
export interface OptimisticPairing {
  /** 乐观占位临时 id → 唯一对应的真实消息（按占位出现顺序配对） */
  pairs: Map<number, MessageOut>;
  /** 本次没配上真实消息的占位（后端尚未落库，调用方应原样保留） */
  pending: MessageOut[];
}

/**
 * plan-549-2281 复盘：把「乐观占位」与「真实用户消息」**一对一**配对。
 *
 * 旧实现是 `fetched.find(fm => fm.sender_type === "user" && _sameUserContent(...))`——
 * 只比文本、永远取第一条，于是：
 *  · 连发两条「继续」时，两条占位都匹配到同一条真实消息，合并后 map 里只剩一个 key，
 *    另一条占位凭空消失；
 *  · 当会话里更早也有同文本消息时，占位会被那条历史消息「吃掉」，
 *    真正的落库消息再被追加一次，消息流里出现重复。
 *
 * 现在的口径：
 *  1. 只有**本次拉取中新出现**的真实消息（id 不在本地已确认集合里）才是候选——
 *     历史同文本消息已被本地确认过，一律排除；
 *  2. 占位按插入顺序、候选按 id 升序依次消费，一条真实消息最多配对一条占位；
 *  3. 配不上的占位留在 `pending`，由调用方原样保留等待落库。
 *
 * 单条消息到达（`addMessage` / `message.created`）复用同一函数：`fetched` 传 `[msg]`
 * 即退化为「找第一条同内容的占位」，保证两处替换口径一致。
 */
export function pairOptimisticMessages(
  existing: MessageOut[],
  fetched: MessageOut[],
): OptimisticPairing {
  const pairs = new Map<number, MessageOut>();
  const pending: MessageOut[] = [];
  const placeholders = existing.filter((m) => isOptimisticMessageId(Number(m.id) || 0));
  if (placeholders.length === 0) return { pairs, pending };
  const known = new Set<number>();
  for (const m of existing) {
    const id = Number(m.id) || 0;
    if (id > 0 && !isOptimisticMessageId(id)) known.add(id);
  }
  const candidates = fetched.filter((fm) => {
    const id = Number(fm.id) || 0;
    return fm.sender_type === "user" && id > 0 && !known.has(id);
  });
  const claimed = new Set<number>();
  for (const p of placeholders) {
    const hit = candidates.find((fm) => {
      const id = Number(fm.id) || 0;
      return !claimed.has(id) && _sameUserContent(fm.content, p.content);
    });
    const pid = Number(p.id) || 0;
    if (!hit) {
      pending.push(p);
      continue;
    }
    claimed.add(Number(hit.id) || 0);
    pairs.set(pid, hit);
  }
  return { pairs, pending };
}

/** plan-41-198: 快照刷新的安全合并——DB 结果为准，但保留「请求发起后才在本地出现」的消息。
 *
 *  背景（用户反馈「排队消息自动发送后不显示，重新进会话又出现」）：
 *  turn.completed 先发 refreshMessages（DB 快照），紧接着 _drainQueue 续发排队消息
 *  （乐观插入本地 + WS 落库回填）。快照若在续发落库前取到，响应一到整体覆盖
 *  就把刚插入的消息抹掉——只有切走再回（走只增合并）才重新出现。
 *
 *  baseIds = 请求发起时本地已确认消息的 id 集合，用于区分两种情况：
 *  · 不在 baseIds 且 DB 结果里没有 ⇒ 请求期间新增（乐观消息或刚落库），保留；
 *  · 在 baseIds 但在 DB 结果里没有 ⇒ 仅当后端快照的最大 id 已越过它时才判为删除；
 *    大于快照最大 id 的消息属于写队列尚未落库的尾部（plan-20261023-emptyflow）。
 */
function _mergeRefreshed(existing: MessageOut[], fetched: MessageOut[], baseIds: Set<number>): MessageOut[] {
  /* plan-20261020-retry-cred-perf E14：整表重拉后复用未变更的消息对象。
   *
   * 背景：每轮结束都会整表重拉并整体替换消息对象（listSessionMessages 无分页），
   * 时间线按引用比对因此全部失效——所有轮次重建、可见项全量重渲染，内存瞬时翻倍。
   * 口径：签名一致（id / 发送方 / 类型 / 关联回合 / 创建时间 + 内容指纹）即沿用旧对象；
   * 内容指纹只取几个会被服务端改写的关键字段的长度与标量，不做整串序列化
   * （单条 thinking 最大 247K、会话体量 3800 万字符，整串比较本身就很贵）。
   */
  const existingById = new Map<number, MessageOut>();
  for (const m of existing) {
    const id = Number(m.id) || 0;
    if (id > 0) existingById.set(id, m);
  }
  const reuse = (m: MessageOut): MessageOut => {
    const old = existingById.get(Number(m.id) || 0);
    if (!old) return m;
    if (_messageSignature(old) !== _messageSignature(m) || !equalJson(old.content, m.content)) return m;
    return old;
  };
  const out = new Map<number, MessageOut>();
  let maxFetchedId = 0;
  for (const m of fetched) {
    const id = Number(m.id) || 0;
    if (id > 0 && !isOptimisticMessageId(id)) {
      out.set(id, reuse(m));
      if (id > maxFetchedId) maxFetchedId = id;
    }
  }
  /* plan-20261023-emptyflow：后端快照为空时**一律保留本地消息**。
   *
   * 根因（子会话消息流整片空白）：消息先经 message.created 事件进入前端，落库则由
   * write_behind 异步队列完成；整表重拉若赶上队列积压，DB 会返回比本地更少的消息。
   * 旧逻辑把「baseIds 里有、DB 结果里没有」一律当成已删除，于是刚在跑的整轮消息
   * （用户消息之后才是 AI 消息）被一次性清掉——界面上只剩计时条与「等待响应…」。
   * 空结果更不可能表示"会话被清空"，只可能是查询瞬间尚无数据，直接沿用本地数组
   * （保持引用，避免无意义重渲染）。 */
  if (out.size === 0 && existing.length > 0) return existing;
  // plan-549-2281 复盘：占位与真实消息一对一消费配对（同文本多条不再互相吞掉）
  const { pairs: placeholderHits } = pairOptimisticMessages(existing, fetched);
  for (const m of existing) {
    const id = Number(m.id) || 0;
    if (isOptimisticMessageId(id)) {
      // 乐观占位：DB 已落库则替换为真实消息，否则保留等待落库
      const replaced = placeholderHits.get(id);
      if (replaced && Number(replaced.id) > 0) out.set(Number(replaced.id), reuse(replaced));
      else out.set(id, m);
    } else if (!out.has(id)) {
      /* 删除判定收紧（plan-20261023-emptyflow）：只有「后端快照的最大 id 已经越过它、
       * 却仍查不到」才算真的删了。id 大于快照最大 id 的消息是写队列尚未落库的尾部，
       * 必须保留——否则刷新一次就丢一段，表现为消息流越用越空。
       * 回滚场景由 turn.rolled_back 事件就地裁剪（见 handleWs），不依赖这里。 */
      if (!baseIds.has(id) || id > maxFetchedId) out.set(id, m);
    }
  }
  return [...out.values()].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
}

/** 消息对象复用用的轻量签名（见 _mergeRefreshed）。只取标量与关键字段长度。 */
function _messageSignature(m: MessageOut): string {
  const c = (m.content || {}) as Record<string, unknown>;
  const parts: string[] = [String(Object.keys(c).length)];
  for (const key of ["text", "result", "status", "error", "tool_name", "name", "is_partial"]) {
    const v = c[key];
    if (typeof v === "string") parts.push(`${key}:${v.length}`);
    else if (typeof v === "number" || typeof v === "boolean") parts.push(`${key}:${v}`);
  }
  return [
    m.id, m.sender_type, m.msg_type, m.turn_id ?? "", m.thread_id ?? "",
    m.created_at ?? "", m.token_usage ?? "", parts.join(","),
  ].join("|");
}

export function mergeRefreshedMessages(existing: MessageOut[], fetched: MessageOut[], baseIds: Set<number>): MessageOut[] {
  return _mergeRefreshed(existing, fetched, baseIds);
}

/** v967: cached 切回时刷新 messages（DB 最新），与快照去重合并——补齐切走期间已落库但未收到广播的消息。 */
async function refreshAndMergeMessages(sessionId: number): Promise<void> {
  const cur = chatRuntime.current().getState();
  if (cur.currentSessionId !== sessionId) return;
  try {
    const result = await refreshMessageWindow(sessionId, cur.messages);
    if (!result.current()) return;
    const now = chatRuntime.current().getState();
    if (now.currentSessionId !== sessionId) return;
    // plan-20261120-message-loss：checkedIds 交由 _mergeRefreshed 统一校验（保留空快照保护与 id > maxFetchedId 尾部保护），
    // 且仅在确认归属当前会话并完成合并后才提交游标，避免切走丢弃消息却提前推进游标造成永久空洞。
    chatRuntime.current().setState((s) => (
      s.currentSessionId !== sessionId
        ? {}
        : { messages: _mergeRefreshed(s.messages, result.items, result.checkedIds), loading: false }
    ));
    if (chatRuntime.current().getState().currentSessionId === sessionId) result.commit();
  } catch {
    return; // 拉取失败不阻塞切换（保留快照）
  }
}

/** plan-20261101-performance：分页只合并本窗口，不把窗口外的消息当成删除。 */
export function mergeHistoryIntoChat(
  sessionId: number,
  messages: MessageOut[],
  threadId?: number,
  checkedIds = new Set<number>(),
  commit?: () => void,
): void {
  let applied = false;
  chatRuntime.current().setState((s) => {
    if (s.currentSessionId !== sessionId) return {};
    applied = true;
    if (!messages.length && !checkedIds.size) return {};
    if (threadId != null) return { subagentMessages: { ...s.subagentMessages,
      [threadId]: _mergeRefreshed(s.subagentMessages[threadId] ?? [], messages, checkedIds) } };
    return { messages: _mergeRefreshed(s.messages, messages, checkedIds) };
  });
  if (applied) commit?.();
}

/** v38 (plan-482): task.proposed 处理中按 request_task_id 取请求任务标题作卡片文案。 */
function _pendingPlanTaskIdToTitle(s: { tasks: TaskOut[] }, requestTaskId: number): string {
  const t = s.tasks.find((x) => x.id === requestTaskId);
  return t?.title || "任务执行计划";
}

export { _appendOrdered, _mergeRefreshed, _pendingPlanTaskIdToTitle, nextOptimisticMessageId, refreshAndMergeMessages };
