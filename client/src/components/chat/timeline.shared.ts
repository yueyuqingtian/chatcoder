import { normalizeToolName } from "./toolLabels";
import { regularToolArgs } from "./toolArguments";
import type { AttachmentInfo, MessageOut } from "../../api/client";
import type { ToolImage } from "../../store/chat";
import { SenderType } from "@chatcoder/shared";
import { formatBgElapsed } from "../../utils/bgFormat";
import {
    SUBSESSION_QUESTION_TOOL, SUBSESSION_REPORT_TOOL, SUBSESSION_RESULT_TOOL, parseSubagentNotice,
    parseSubsessionNotice, parseSubsessionQuestion,
  } from "../../utils/subsessionQuestion";

export interface ToolLeaf {
  callKey: string;
  tool: string;
  args: Record<string, unknown>;
  agentName: string;
  /** v2.2: 所属线程（子代理消息 thread_id=agent_id，任务卡步骤点击穿透定位用） */
  threadId: number | null;
  /** v19: 所属 turn（写操作行展开拉取 diff 用） */
  turnId: number | null;
  /** null = 结果尚未返回 */
  ok: boolean | null;
  output: string;
  error: string | null;
  durationMs: number | null;
  /** v2.2: 行级变更统计（写盘工具，+N -M 摘要） */
  changeStat: { path: string; additions: number; deletions: number } | null;
  /** plan-20261015-browser-agent：截图类工具结果的预览图（落库在工具结果消息里，刷新后仍在原位） */
  image: ToolImage | null;
  questionAttachments?: (AttachmentInfo & { question_index: number })[];
  /** plan-flow-redesign：良性退出码 1 的中性状态说明（如「无匹配（退出码 1）」） */
  exitNote?: string | null;
  returncode?: number | null;
}

export type ToolNode =
  | { kind: "group"; tool: string; count: number; leaves: ToolLeaf[] }
  | { kind: "leaf"; leaf: ToolLeaf }
  /** v19: 两次思考间连续非写操作 ≥2 合并为一行（运行中动词滚动，完成后摘要可展开） */
  | { kind: "action-cluster"; leaves: ToolLeaf[] }
  /** v19: 紧邻同文件的连续写操作合并为一行（+N -M 累加） */
  | { kind: "write-merged"; leaves: ToolLeaf[] };

/** v19: 写入类工具——独占一行（用户要求"一个写操作就是一行"），仅紧邻同文件可合并 */
export const WRITE_TOOLS = new Set(["fs_write", "editor_apply_diff", "multi_file_edit", "apply_patch"]);

/** v25: 是否按"写操作行"展示——白名单写盘工具，或非白名单工具但结果携带 change_stat
 * （模型用 terminal_exec 等"工具伪装"改文件，服务端检测到变更后在 tool.result 附 change_stat，
 * 前端据此把该行渲染为可展开 diff，而不是普通命令输出）。 */
export function isWriteLeaf(leaf: ToolLeaf): boolean {
  return WRITE_TOOLS.has(leaf.tool) || leaf.changeStat != null;
}

/** 搜索类工具（合并行摘要统计用） */
export const SEARCH_TOOLS = new Set(["fs_grep", "codebase_search", "web_search", "memory_search"]);

/** 终端/命令类工具（合并行摘要统计用） */
export const RUN_TOOLS = new Set(["terminal_exec", "ci_run", "shell_exec"]);

export type TurnItem =
  | { kind: "user"; msg: MessageOut }
  | { kind: "thinking"; msg: MessageOut }
  | { kind: "text"; msg: MessageOut }
  /** firstId：工具簇首条调用消息的 id，用于按创建先后定位节点子代理卡（见 firstIdOf） */
  | { kind: "tools"; nodes: ToolNode[]; firstId?: number }
  /** result：该次 spawn_subagent 的工具结果（可能还没到）——派发被拒绝时据此渲染失败态，
   *  否则卡片会永久停在「执行中」且点击打开一个空面板（plan-20261022-subagent-dispatch-fail）。 */
  | { kind: "subagent"; msg: MessageOut; result?: MessageOut }
  | { kind: "summary"; msg: MessageOut }
  | { kind: "error"; msg: MessageOut }
  /** v2.2 (对齐 zcode 3.11): 系统分割线（模型切换等 divider） */
  | { kind: "divider"; msg: MessageOut }
  /** plan-671: 目标续跑消息（zcode model-only 语义）——渲染为细分隔线而非用户气泡 */
  | { kind: "goal-continuation"; msg: MessageOut }
  /** v39: 子代理完成唤醒消息（系统生成）——同样渲染为细分隔线 */
  | { kind: "subagent-wakeup"; msg: MessageOut }
  /** 工作流唤醒消息（进入终态或需要你决定时的自动续跑）——同样渲染为细分隔线 */
  | { kind: "workflow-wakeup"; msg: MessageOut }
  /** plan-865: 计划预览/确认消息——按数据库时间线位置渲染计划卡 */
  | { kind: "plan"; msg: MessageOut }
  /** 工作流卡：由 plan / start / resume 工作流工具的调用推导出程序编号（turnId 为该工具调用所在轮，
   *  节点子代理卡据此挂靠），卡片状态来自工作流 store */
  | { kind: "workflow"; programId: number; turnId: number | null; firstId?: number }
  /** plan-20261015-browser-agent：截图卡——截图类工具调用之后的截图预览，固定在该次调用的时间线位置，
   *  随所在的「工作过程」一起折叠（汇报之后的截图仍常显）；firstId 为该次调用消息 id */
  | { kind: "shot"; leaf: ToolLeaf; firstId?: number }
  /** plan-interactive-ui：消息流内嵌可交互界面 / 多版式比选卡片（原位常显，不随过程折叠） */
  | { kind: "interactive-ui"; callKey: string; msg: MessageOut; result?: MessageOut; firstId?: number };

export type TimelineEntry =
  /** turnIds：并入续跑轮后的全部轮 id（首个即 turnId）；未并入时缺省，见 createRoundMerger */
  | { kind: "turn"; turnId: number | null; turnIds?: number[]; items: TurnItem[] }
  | { kind: "standalone"; msg: MessageOut };

/** 系统续跑条目：工作流 / 子代理唤醒、目标续跑。它们各自成轮，但没有用户消息，是上一段回复的延续。 */
export const SYSTEM_CONTINUATION_KINDS: ReadonlySet<string> = new Set([
  "workflow-wakeup",
  "subagent-wakeup",
  "goal-continuation",
]);

/** 常显项（不进入「工作过程」折叠）：工作流卡与工作流唤醒分隔线——进度、暂停 / 继续需要始终可见。
 *  截图卡不在此列：它是执行过程的一部分，完成后应与过程一起折叠，否则汇报区会被截图占满。
 *  plan-20261021-subq-row：子会话提问也不在此列——它已是一行普通的工具条目（见 subsessionQuestionItem），
 *  任务完成后随工作过程一起折叠；此前常显的卡片会在汇报上方留下一大块，与其它过程信息的层次不一致。 */
export function isOutsideProcess(item: TurnItem): boolean {
  // plan-20261116-subagent-collapse：派发/续跑也是执行过程，常显会让收起后的卡片残留在汇报顶部。
  // plan-interactive-ui：交付给用户看/选的交互界面必须常显在原位，不收进折叠区。
  return item.kind === "workflow" || item.kind === "workflow-wakeup" || item.kind === "interactive-ui";
}

/** 执行段的切分结果（见 splitFlowSegments）。 */
export type FlowSegment =
  /** 常显项：原位独立渲染（工作流卡、工作流唤醒分隔线） */
  | { kind: "sticky"; index: number }
  /** 过程段：两块常显项之间的连续过程项，整段装入可折叠容器 */
  | { kind: "process"; indices: number[] }
  /** 挂靠段：该项挂靠的节点子代理卡（常显，紧随该项之后；该项的尾部兜底卡与操作行一并渲染在此段） */
  | { kind: "attached"; index: number };

/** 按时间线先后切分 [from, to) 内的 AI 项，跳过 skipIndex（turn 顶部单独渲染的首条用户消息）。
 *
 *  段的先后即时间线先后：常显项各自成段，过程段只夹在它们之间。折叠 / 展开过程段
 *  只改变段内高度，不改变任何项相对于其它段的位置——这是工作流卡不随最终汇报落库而漂移的前提。
 *  挂靠了节点子代理卡的项之后紧跟一个挂靠段，使这些卡片同样原位留在段间。
 *
 *  plan-586-2374：`from` 必须先钳到 `[0, items.length]`。调用方常用「最终汇报下标」当起点，
 *  而该值在没有最终汇报时是 -1（典型场景：刚发送一条新消息、本轮还没有 text 项）；
 *  改造前切段写在渲染分支里、只在有最终汇报时才求值，所以没暴露；改成 useMemo 无条件求值后
 *  就会读到 `items[-1]`，`isOutsideProcess(undefined)` 抛
 *  「Cannot read properties of undefined (reading 'kind')」把整个应用打白屏。
 *  钳位后负起点等价于从 0 开始、越界终点等价于到末尾，调用方传什么都不会崩。 */
export function splitFlowSegments(
  items: readonly TurnItem[],
  from: number,
  to: number,
  skipIndex: number,
  attached?: ReadonlySet<number>,
): FlowSegment[] {
  const segments: FlowSegment[] = [];
  const start = Math.max(0, from); // 负起点钳到 0：items[-1] 不存在
  const end = Math.min(to, items.length); // 超界终点钳到末尾：不多读一次空槽
  for (let index = start; index < end; index++) {
    if (index === skipIndex) continue;
    if (isOutsideProcess(items[index])) {
      segments.push({ kind: "sticky", index });
    } else {
      const last = segments[segments.length - 1];
      if (last && last.kind === "process") last.indices.push(index);
      else segments.push({ kind: "process", indices: [index] });
    }
    if (attached?.has(index)) segments.push({ kind: "attached", index });
  }
  return segments;
}

/** 可挂靠到消息流的工作流节点子代理卡片（SubagentMetaLite 的必要字段）。 */
export interface WorkflowNodeCard {
  agentId: number;
  turnId?: number | null;
  programId?: number | null;
  /** 派发时刻：线程首条消息的 id（见 placeWorkflowNodeCards） */
  spawnMessageId?: number | null;
}

/** plan-20261112-subagent-placement：派发结果中的身份不受展示名截断或重名影响。 */
export function subagentIdOf(item: Extract<TurnItem, { kind: "subagent" }>): number | null {
  const content = item.msg.content;
  if (normalizeToolName(String(content.tool ?? "")) === "resume_subagent") {
    const id = Number((content.args as Record<string, unknown> | undefined)?.agent_id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  const result = item.result?.content;
  if (result?.ok === false) return null;
  const output = typeof result?.output === "string" ? result.output.trim() : "";
  const match = /^(?:Subagent|Exploration subagent) #(\d+)\b/i.exec(output);
  const id = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** plan-20261112-subagent-placement：渲染与兜底排除必须共用认领结果，否则长标题会重复沉底。 */
export function matchSubagentDispatches<T extends WorkflowNodeCard & { name: string }>(
  items: readonly TurnItem[], cards: readonly T[],
): Map<number, T> {
  const matched = new Map<number, T>();
  const byId = new Map(cards.map((card) => [card.agentId, card]));
  items.forEach((item, index) => {
    if (item.kind !== "subagent") return;
    const result = item.result?.content;
    if (result?.ok === false || /^Error[：:]/i.test(String(result?.output ?? "").trim())) return;
    const id = subagentIdOf(item);
    if (id != null) {
      const card = byId.get(id);
      if (card) matched.set(index, card);
      return;
    }
    const args = item.msg.content.args as Record<string, unknown> | undefined;
    const title = String(args?.task_title ?? "");
    if (!title) return;
    // 服务端展示名限制为 40 个 Unicode 字符；旧数据无结果时只允许唯一候选，禁止包含匹配串卡。
    const shortTitle = Array.from(title).slice(0, 40).join("");
    const candidates = cards.filter((card) => {
      const name = card.name.replace(/^探索[·:：\s]*/, "");
      return card.name === title || name === title || card.name === shortTitle || name === shortTitle;
    });
    const sameTurn = candidates.filter((card) => card.turnId === item.msg.turn_id);
    const pool = sameTurn.length ? sameTurn : candidates;
    if (pool.length === 1) matched.set(index, pool[0]);
  });
  return matched;
}

/** 条目的起始消息 id，即创建先后的依据：消息类条目取其消息 id；工具簇与工作流卡取其首条工具调用的 id。 */
export function firstIdOf(item: TurnItem): number | null {
  if (item.kind === "tools" || item.kind === "workflow" || item.kind === "shot" || item.kind === "interactive-ui") {
    return item.firstId ?? ("msg" in item && item.msg ? Number(item.msg.id) : null);
  }
  return "msg" in item && item.msg ? Number(item.msg.id) : null;
}

/** plan-20261105-queued-message-order：唤醒轮的第一条用户消息可能是中途注入，只有开头的用户消息才能提到顶部。 */
export function leadingUserIndex(items: readonly TurnItem[]): number {
  return items[0]?.kind === "user" ? 0 : -1;
}

type TurnEntry = Extract<TimelineEntry, { kind: "turn" }>;

/** 续跑轮：有 turn_id、没有用户消息、首项是系统续跑（唤醒后模型接着回复的那一轮）。 */
function isContinuationTurn(e: TimelineEntry): e is TurnEntry {
  return e.kind === "turn" && e.turnId != null && e.items.length > 0
    && SYSTEM_CONTINUATION_KINDS.has(e.items[0].kind)
    && !e.items.some((it) => it.kind === "user");
}

/** turn_id 回填前的续跑孤儿条目：没有 turn_id、只含系统续跑项（唤醒消息先于其轮次广播，当时还没有 turn_id）。
 *  它不会成为独立的一轮——回填后会并入前一轮（见 createRoundMerger / adoptWakeupTurn）。 */
export function isOrphanContinuation(e: TimelineEntry): boolean {
  return e.kind === "turn" && e.turnId == null && e.items.length > 0
    && e.items.every((it) => SYSTEM_CONTINUATION_KINDS.has(it.kind));
}

/** 消息流尾部那一轮的下标（没有则 -1）。跳过尾部的续跑孤儿条目：它马上并入前一轮，
 *  真正的尾部一轮是它之前的那一轮——否则唤醒消息到达的瞬间，上一轮不再是尾部，其「整轮未结束」的判定会闪断。 */
export function tailRoundIndex(entries: readonly TimelineEntry[]): number {
  let i = entries.length - 1;
  while (i >= 0 && isOrphanContinuation(entries[i])) i--;
  return i;
}

export function msgText(c: Record<string, unknown>): string {
  const t = c.text;
  return typeof t === "string" ? t : "";
}

/** plan-31-152 S5-5：取时间线中**最后一条已落库的正文文本**（assistant text item）。
 *
 *  用途：会话运行期间后端会把已完整的内容落库，而前端流式缓冲（streamingBuffers）
 *  要到 turn 结束/下一拍才清空——两者并存时同一条消息会在消息流里显示两份
 *  （用户反馈"偶尔重复显示一条消息，过几秒又变回一条"）。
 *  由 StreamingTail 用本函数结果与流式文本比对，完全一致时不再重复渲染流式正文。
 *
 *  扫描顺序：从最后一个 entry 往前；turn 内从最后一个 item 往前找 text。 */
export function lastPersistedText(entries: TimelineEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind !== "turn") return msgText(e.msg.content);
    for (let j = e.items.length - 1; j >= 0; j--) {
      const it = e.items[j];
      if (it.kind === "text") return msgText(it.msg.content);
    }
  }
  return "";
}

/** 从 tool_call / tool_result 消息提取统一 leaf。 */
function buildLeaf(call: MessageOut, result?: MessageOut): ToolLeaf {
  const cc = call.content as Record<string, unknown>;
  const rc = (result?.content ?? {}) as Record<string, unknown>;
  const statRaw = rc.change_stat as { path?: unknown; additions?: unknown; deletions?: unknown } | undefined;
  return {
    callKey: String(cc.call_key ?? call.id),
    // plan-20261017-ux-overhaul：ta3 伪装名（Edit / Bash …）归一为真实名，写操作判定、图标、文案才能一致
    tool: normalizeToolName(String(cc.tool ?? "tool")),
    args: regularToolArgs(cc.args, normalizeToolName(String(cc.tool ?? "tool"))),
    agentName: String(cc.agent_name ?? ""),
    threadId: call.thread_id != null ? Number(call.thread_id) : null,
    turnId: call.turn_id != null ? Number(call.turn_id) : null,
    ok: result ? Boolean(rc.ok) : null,
    output: typeof rc.output === "string" ? rc.output : "",
    error: typeof rc.error === "string" ? rc.error : null,
    durationMs: rc.duration_ms != null ? Number(rc.duration_ms) : null,
    changeStat: statRaw && typeof statRaw.path === "string"
      ? { path: statRaw.path, additions: Number(statRaw.additions ?? 0), deletions: Number(statRaw.deletions ?? 0) }
      : null,
    image: rc.image && typeof (rc.image as { url?: unknown }).url === "string" ? (rc.image as ToolImage) : null,
    questionAttachments: Array.isArray(rc.attachments) ? rc.attachments.filter(
      (item) => item && typeof item.question_index === "number" && typeof item.file_id === "string",
    ) : undefined,
    exitNote: typeof rc.exit_note === "string" ? rc.exit_note : null,
    returncode: typeof rc.returncode === "number" ? rc.returncode : null,
  };
}

/** 截图类工具：调用时即可确定会产出截图（截图卡从调用起就占好位置，结果到达后填图，不发生跳动） */
const SHOT_TOOLS = new Set(["browser_screenshot", "desktop_screenshot"]);

/** 这次调用是否在时间线上产出截图卡：截图工具本身、带「动作后截图」的操作、或结果里实际带了图 */
export function isShotCall(call: MessageOut, result?: MessageOut): boolean {
  const cc = call.content as Record<string, unknown>;
  const tool = normalizeToolName(String(cc.tool ?? ""));
  const rc = (result?.content ?? {}) as Record<string, unknown>;
  if (result && rc.ok === false && !rc.image) return false; // 截图失败：失败原因由过程里的工具行展示
  if (rc.image && typeof (rc.image as { url?: unknown }).url === "string") return true;
  if (SHOT_TOOLS.has(tool)) return true;
  const args = (cc.args && typeof cc.args === "object" ? cc.args : {}) as Record<string, unknown>;
  if (tool.startsWith("desktop_") && args.then_shot === true) return true;
  if (tool === "browser_batch") {
    if (args.then === "screenshot") return true;
    const steps = Array.isArray(args.actions) ? args.actions : [];
    return steps.some((st) => st && typeof st === "object" && String((st as Record<string, unknown>).action ?? "") === "screenshot");
  }
  return false;
}

/** plan-547: 导出供锚定/展示复用——从工具 leaf 提取规范化的目标路径（正斜杠）。 */
export function leafPathOf(leaf: ToolLeaf): string {
  const norm = (v: unknown) => (typeof v === "string" && v ? v.replace(/\\/g, "/") : "");
  const direct = norm(leaf.args?.path) || norm(leaf.args?.file_path) || norm(leaf.args?.filepath);
  if (direct) return direct;
  // multi_file_edit：路径在 edits[].path（ta3 伪装参数也可能写成 filepath）
  const edits = leaf.args?.edits;
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (!e || typeof e !== "object") continue;
      const rec = e as Record<string, unknown>;
      const p = norm(rec.path) || norm(rec.file_path) || norm(rec.filepath);
      if (p) return p;
    }
  }
  // v25: 非白名单写盘工具（terminal_exec 等）路径来自 change_stat
  if (leaf.changeStat?.path) return leaf.changeStat.path.replace(/\\/g, "/");
  return "";
}

/** 模型切换分隔线的展示裁剪（plan-20261016-ux 问题 8）：
 *  ① 会话里还没有任何对话（新建未发送、发送后又撤销）时一条都不展示——分隔线标记的是「前后对话用了
 *     不同模型」，空会话里只剩一条孤零零的「模型已切换」；
 *  ② 连续多次切换、中间没有新对话时只保留最后一条。
 *  后端已不再为空会话写入分隔消息，这里兜住存量数据。没有需要裁剪的内容时原样返回同一数组（memo 稳定）。 */
export function pruneModelDividers(messages: MessageOut[], start = 0): MessageOut[] {
  const isDivider = (m: MessageOut) =>
    m.sender_type === SenderType.System && (m.content as { divider?: unknown } | null)?.divider === "model_changed";
  // 无主会话正文时，每个分隔线最终都会被下一个或循环末尾淘汰，合为一次扫描。
  let drop: Set<number> | null = null;
  let pending: MessageOut | null = null;
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    // plan-20261103-fork-ui：兼容隐藏旧版本已持久化的分支分隔信息。
    if (m.sender_type === SenderType.System && m.content?.divider === "fork") continue;
    if (isDivider(m)) {
      if (pending) (drop ??= new Set()).add(pending.id);
      pending = m;
    } else if (m.sender_type !== SenderType.System && m.thread_id == null) {
      pending = null;
    }
  }
  // plan-20261017-ux-overhaul：分隔线现在只在发送时写入，其后必有用户消息；
  // 末尾悬空的一条只可能是旧版本「切换即写入」留下的，切了没发，不展示
  if (pending) (drop ??= new Set()).add(pending.id);
  return drop ? messages.filter((m) => !drop!.has(m.id)) : messages;
}

/** 引用级比较：两个数组等长且逐项同一引用。 */
function sameRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 会在消息流里展示工作流卡的工具（只读的 workflow_status 不出卡片） */
const WORKFLOW_CARD_TOOLS = new Set(["plan_workflow", "start_workflow", "resume_workflow"]);

/** 用户消息的条目类型：子代理 / 工作流唤醒、目标续跑等系统生成的消息不渲染为用户气泡。
 *  完整构建与增量构建共用此判定，保证实时到达的消息与刷新后的显示一致。 */
function userItemOf(m: MessageOut): TurnItem {
  const uc = (m.content ?? {}) as Record<string, unknown>;
  if (uc.subagent_wakeup === true) return { kind: "subagent-wakeup", msg: m };
  if (uc.workflow_wakeup === true) return { kind: "workflow-wakeup", msg: m };
  if (uc.goal_continuation === true) return { kind: "goal-continuation", msg: m };
  return { kind: "user", msg: m };
}

/** 工作流工具调用 → 程序编号：plan 从结果文本取（编号由服务端生成），start / resume 从参数取；
 *  同一轮内同一程序只出一张卡。 */
function workflowProgramsOf(calls: MessageOut[], resultsByKey: Map<string, MessageOut>): number[] {
  const ids: number[] = [];
  for (const call of calls) {
    const cc = call.content as Record<string, unknown>;
    const tool = String(cc.tool ?? "");
    if (cc.fork_history === true || !WORKFLOW_CARD_TOOLS.has(tool)) continue;
    let programId = 0;
    if (tool === "plan_workflow") {
      const result = resultsByKey.get(String(cc.call_key ?? call.id));
      const rc = (result?.content ?? {}) as Record<string, unknown>;
      const m = /program_id=(\d+)/.exec(String(rc.output ?? ""));
      programId = m ? Number(m[1]) : 0;
    } else {
      const args = (cc.args && typeof cc.args === "object" ? cc.args : {}) as Record<string, unknown>;
      programId = Number(args.program_id ?? 0);
    }
    if (programId > 0 && !ids.includes(programId)) ids.push(programId);
  }
  return ids;
}

/** 建议工具：调用只为生成「下一步建议」卡，消息流不展示其调用行与随后的思考（只展示建议卡本身）。
 *  同时兼容真实名与 ta3 伪装名。 */
const SUGGESTION_TOOLS = new Set(["suggest_next_task", "SuggestNextTask"]);

const INTERACTIVE_UI_TOOLS = new Set(["present_ui", "PresentUi"]);

function isInteractiveUiTool(rawName: string): boolean {
  const norm = normalizeToolName(rawName);
  return INTERACTIVE_UI_TOOLS.has(norm) || norm.endsWith("__present_ui");
}

/** plan-474-2105：系统消息的 mailbox.kind（子会话治理的事件类型都挂在这里）。 */
function mailboxKindOf(c: Record<string, unknown>): string {
  const mb = c.mailbox;
  if (!mb || typeof mb !== "object") return "";
  const kind = (mb as Record<string, unknown>).kind;
  return typeof kind === "string" ? kind : "";
}

/** plan-474-2105：子会话提问——mailbox.kind 优先，旧消息兜底非空 question_id。 */
function isSubsessionQuestion(c: Record<string, unknown>): boolean {
  if (mailboxKindOf(c) === "subsession_question") return true;
  return typeof c.question_id === "string" && c.question_id.length > 0;
}

/** plan-549-2281：子代理提问 / 进度上报 / 完成通知（子会话下线后的唯一「向上抛」通道）。
 *  优先于普通正文分支判定——它带 mailbox 标记但 msg_type 是 text，落到正文会显示成裸文本。
 *  plan-549-2281 复盘修复：子代理分支必须排在 isSubsessionNotice **之前**——后端给这三类
 *  落库消息带「按用户输入回放」标记（content.subsession_report=true，供历史回放按正确角色
 *  重建），而 isSubsessionNotice 也认这个标记，后判就会把子代理消息错渲染成子会话汇报。 */
function isSubagentQuestion(c: Record<string, unknown>): boolean {
  return mailboxKindOf(c) === "subagent_question";
}

function isSubagentReport(c: Record<string, unknown>): boolean {
  return mailboxKindOf(c) === "subagent_report";
}

function isSubagentCompletion(c: Record<string, unknown>): boolean {
  return mailboxKindOf(c) === "subagent_completion";
}

/** plan-549-2281：子代理提问 / 汇报 → 与子会话同一行版式的单叶子工具条目。
 *
 *  子会话下线后所有「向上抛」的消息都来自子代理，因此复用 SubsessionQuestionRow 的版式，
 *  但来源换成「子代理 #N「任务标题」」，动作换成「打开执行过程」（右面板）。
 *  与子会话那一版的区别：没有 question_id 语义（答复走 send_to_subagent agent_id），
 *  来源 id 就是 agent_id。 */
function subagentNoticeItem(
  m: MessageOut, c: Record<string, unknown>, tool: string,
): TurnItem {
  const parsed = parseSubagentNotice(msgText(c));
  const leaf: ToolLeaf = {
    callKey: `subag-${m.id}`,
    tool,
    args: {
      agent_id: parsed.agentId,
      title: parsed.title,
      subagent_kind: parsed.kind,
      // plan-560-2311 E2：状态词透传给渲染层，行内动词才能显示「子代理失败 / 子代理已取消」
      status: parsed.status,
    },
    agentName: "",
    threadId: parsed.agentId,
    turnId: m.turn_id != null ? Number(m.turn_id) : null,
    // plan-560-2311 E2：失败按失败态着色；「已取消」不算失败——它是用户主动中止，
    // 标红会让用户以为自己操作出错，因此保持中性的完成态。
    ok: parsed.status !== "失败",
    output: parsed.body,
    error: null,
    durationMs: null,
    changeStat: null,
    image: null,
  };
  return { kind: "tools", nodes: [{ kind: "leaf", leaf }], firstId: Number(m.id) };
}

/** plan-20261021-subq-row：把子会话提问换成一条单叶子的工具条目（伪工具名 subsession_question）。
 *
 *  此前是一张常显卡片：任务进行中夹在工具行之间显得突兀，完成后又整张留在汇报上方（工作过程折叠不收它）。
 *  现在它与后台命令通知同一做法——普通工具条目、按时间线位置固定、随工作过程折叠；
 *  展示由 SubsessionQuestionRow 负责（行内是来源标题，展开看提问全文，可跳到来源子会话）。
 *  来源会话优先取 mailbox.source_session_id，兜底 content.subsession_id（旧数据）。 */
function subsessionQuestionItem(m: MessageOut, c: Record<string, unknown>): TurnItem {
  const mb = (c.mailbox && typeof c.mailbox === "object" ? c.mailbox : {}) as Record<string, unknown>;
  const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const sourceId = asNum(mb.source_session_id) ?? asNum(c.subsession_id);
  const { title, body } = parseSubsessionQuestion(msgText(c));
  const leaf: ToolLeaf = {
    callKey: `subq-${m.id}`,
    tool: SUBSESSION_QUESTION_TOOL,
    args: {
      source_session_id: sourceId,
      title,
      question_id: typeof c.question_id === "string" ? c.question_id : "",
    },
    agentName: "",
    threadId: null,
    turnId: m.turn_id != null ? Number(m.turn_id) : null,
    // 提问是一条已发生的通知，没有「执行中 / 失败」之分
    ok: true,
    output: body,
    error: null,
    durationMs: null,
    changeStat: null,
    image: null,
  };
  return { kind: "tools", nodes: [{ kind: "leaf", leaf }], firstId: Number(m.id) };
}

/** plan-20261022-release-ci：子会话的进度汇报与一轮结论（系统消息，带 subsession_report 标记）。
 *  提问已由 isSubsessionQuestion 先行拦下；更早的消息没有 mailbox 标记时按文本里的「结束：」区分。 */
function isSubsessionNotice(c: Record<string, unknown>): boolean {
  const kind = mailboxKindOf(c);
  return kind === "subsession_report" || kind === "subsession_result" || c.subsession_report === true;
}

/** 子会话汇报 / 结论 → 与提问同版式的单叶子工具条目（结论原文放进展开区，不再在主会话里平铺） */
function subsessionNoticeItem(m: MessageOut, c: Record<string, unknown>): TurnItem {
  const mb = (c.mailbox && typeof c.mailbox === "object" ? c.mailbox : {}) as Record<string, unknown>;
  const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const sourceId = asNum(mb.source_session_id) ?? asNum(c.subsession_id);
  const parsed = parseSubsessionNotice(msgText(c));
  const isResult = mailboxKindOf(c) === "subsession_result" || parsed.kind === "result";
  const leaf: ToolLeaf = {
    callKey: `subn-${m.id}`,
    tool: isResult ? SUBSESSION_RESULT_TOOL : SUBSESSION_REPORT_TOOL,
    args: { source_session_id: sourceId, title: parsed.title, status: parsed.status },
    agentName: "",
    threadId: null,
    turnId: m.turn_id != null ? Number(m.turn_id) : null,
    // 失败 / 中断的结论按失败态着色（图标转为错误色），其余都是已发生的通知
    ok: !(isResult && /失败|中断/.test(parsed.status)),
    output: parsed.body,
    error: null,
    durationMs: null,
    changeStat: null,
    image: null,
  };
  return { kind: "tools", nodes: [{ kind: "leaf", leaf }], firstId: Number(m.id) };
}

/** plan-20261020-bgtask：后台命令的完成 / 停止通知（系统消息）。 */
const BG_NOTICE_KINDS: ReadonlySet<string> = new Set(["bg_command_done", "bg_command_stopped"]);

/** 把后台命令通知换成与普通工具完全一致的行（图标 + 动词 + 命令，可展开看结果）。
 *
 *  此前是一张风格独立的「后台命令完成」卡片：模型用 terminal_bg_status 查看过的结果，
 *  下面又重复出现一遍。现在后端不再重复回报已被模型读到的结果，剩下的通知（模型没盯着时跑完 / 用户手动停止）
 *  用普通工具行展示，工具名用 `bg_command_done / bg_command_stopped` 两个伪工具名区分动词。
 *  结构化条目来自落库消息的 `bg_items`；旧消息没有它时整段文本放进展开区。 */
function bgNoticeItem(m: MessageOut, c: Record<string, unknown>): TurnItem {
  const tool = mailboxKindOf(c);
  const stopped = tool === "bg_command_stopped";
  const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const rows = (Array.isArray(c.bg_items) ? c.bg_items : [])
    .filter((r): r is Record<string, unknown> => r != null && typeof r === "object");
  const base = {
    tool,
    agentName: "",
    threadId: null,
    turnId: m.turn_id != null ? Number(m.turn_id) : null,
    error: null,
    changeStat: null,
    image: null,
  };
  const leaves: ToolLeaf[] = rows.length > 0
    ? rows.map((r, i) => {
      const rc = asNum(r.returncode);
      const elapsed = asNum(r.elapsed);
      const tail = typeof r.tail === "string" ? r.tail.trim() : "";
      const head = stopped
        ? `用户手动停止${elapsed != null ? ` · 已运行 ${formatBgElapsed(elapsed)}` : ""}`
        : `${rc === 0 ? "退出码 0（成功）" : `退出码 ${rc ?? "未知"}`}${elapsed != null ? ` · 耗时 ${formatBgElapsed(elapsed)}` : ""}`;
      return {
        ...base,
        callKey: `bgnote-${m.id}-${i}`,
        args: { command: typeof r.command === "string" ? r.command : "", shell_id: typeof r.shell_id === "string" ? r.shell_id : "" },
        // 被用户停止不算失败（红叉只给非 0 退出）
        ok: stopped ? true : rc == null || rc === 0,
        output: tail ? `${head}\n\n${tail}` : head,
        durationMs: elapsed != null ? Math.round(elapsed * 1000) : null,
      };
    })
    : [{
      ...base,
      callKey: `bgnote-${m.id}-0`,
      args: {},
      ok: true,
      output: msgText(c),
      durationMs: null,
    }];
  return { kind: "tools", nodes: leaves.map((leaf) => ({ kind: "leaf" as const, leaf })), firstId: Number(m.id) };
}

/** plan-flow-redesign：属于“执行过程”可按时间序归并进 ProcessGroup 的条目类型。 */
export type ProcessItem = TurnItem | { kind: "thinking"; expandKey: string } | { kind: "boundary" };

export function isInlineProcessItem(item: ProcessItem): boolean {
  return item.kind === "thinking" || item.kind === "tools" || item.kind === "shot";
}

/** plan-flow-redesign：把工具节点里的 action-cluster 展平为按时间序排列的单行 leaf，
 *  保留 write-merged（同文件连续编辑合并），消除过程组内“聚合行套明细行”的二次嵌套。 */
export function flattenClusterNodes(nodes: readonly ToolNode[]): ToolNode[] {
  const out: ToolNode[] = [];
  for (const n of nodes) {
    if (n.kind === "action-cluster" || n.kind === "group") {
      for (const leaf of n.leaves) out.push({ kind: "leaf", leaf });
    } else {
      out.push(n);
    }
  }
  return out;
}

/** plan-flow-redesign：统计一组过程项内的总步数（思考 + 工具调用叶 + 截图）。 */
export function countProcessSteps(items: readonly ProcessItem[], indices: readonly number[]): number {
  let steps = 0;
  for (const idx of indices) {
    const it = items[idx];
    if (!it) continue;
    if (it.kind === "tools") {
      for (const n of it.nodes) {
        steps += n.kind === "leaf" ? 1 : n.leaves.length;
      }
    } else {
      steps += 1;
    }
  }
  return steps;
}

export type ProcessChunk =
  | { kind: "group"; indices: number[] }
  | { kind: "item"; index: number };

/** plan-20261114-message-flow：子代理派发是独立时序锚点，不能被相邻过程组吞掉。
 *  把过程段内连续的思考/工具合并为同一时序 ProcessGroup，
 *  中间出现正文、计划卡、注入用户消息或分割线时自然断开，确保两段对话之间的过程各自收拢。
 *  仅含 1 个步骤（单条思考 / 单条工具 / 单个子代理）时直接平铺渲染，避免“1 行包 1 行”的多余套壳。 */
export function chunkProcessIndices(items: readonly ProcessItem[], indices: readonly number[]): ProcessChunk[] {
  const chunks: ProcessChunk[] = [];
  let buf: number[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    if (countProcessSteps(items, buf) >= 2) {
      chunks.push({ kind: "group", indices: buf });
    } else {
      for (const idx of buf) chunks.push({ kind: "item", index: idx });
    }
    buf = [];
  };
  for (const idx of indices) {
    const it = items[idx];
    if (it && isInlineProcessItem(it)) {
      buf.push(idx);
    } else {
      flush();
      chunks.push({ kind: "item", index: idx });
    }
  }
  flush();
  return chunks;
}

export {
    BG_NOTICE_KINDS, SUGGESTION_TOOLS, bgNoticeItem, buildLeaf, isContinuationTurn, isInteractiveUiTool,
    isSubagentCompletion, isSubagentQuestion, isSubagentReport, isSubsessionNotice, isSubsessionQuestion,
    mailboxKindOf, sameRefs, subagentNoticeItem, subsessionNoticeItem, subsessionQuestionItem, userItemOf,
    workflowProgramsOf,
  };
export type { TurnEntry };
