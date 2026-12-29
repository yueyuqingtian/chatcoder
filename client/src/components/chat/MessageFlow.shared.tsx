import { memo, type ReactNode } from "react";
import { type VirtualItem, type Virtualizer } from "@tanstack/react-virtual";
import type { TimelineEntry, ToolNode, TurnItem } from "./timeline";
import { msgText } from "./timeline";
import { SystemDivider } from "../workflow/WorkflowNotice";
import { StreamingText } from "./StreamingText";
import { ErrorCard } from "./ErrorCard";
import { useTextHighlight } from "../../hooks/useTextHighlight";
import { MarkdownContent } from "../MarkdownContent";
import { MsgType } from "@chatcoder/shared";
import { useChatStore } from "../../store/chat";

/** plan-31-152 S5-4：运动期（拖分隔条/窗口缩放）视口 rect 的提交节流间隔（毫秒）。
 *  逐帧提交会让虚拟器每帧 setState → 整棵可见消息树 React 重渲染（含 markdown/工具树），
 *  这是"拖动左右侧面板卡顿"的主因（空态首页无消息所以不卡）。取 ~120ms（约 8 帧一次）：
 *  既让虚拟器的可见范围跟上宽度变化，又把整树重渲染频率压到拖拽可接受的水平；
 *  运动结束由收敛序列（order 20）立即提交最终 rect 保证精确。 */
const MOTION_RECT_THROTTLE_MS = 120;

/** plan-20261024-jumpfix：跳转后 scrollspy 焦点锁定的兜底时长（毫秒）。
 *  覆盖平滑滚动 + 落点校正的收敛窗口即可，到期即交还控制，避免锁滞留。 */
const JUMP_LOCK_TTL_MS = 1600;

/** plan-20261024-jumpfix：跳转收敛后的落点守护时长（毫秒）。
 *  期间目标项被贴底补滞 / 虚拟化测量补偿 / 内容增长推走时立即拉回；
 *  用户任何滚动输入都会提前结束守护。 */
const JUMP_HOLD_MS = 700;

/** plan-20261115-firstframe-geometry：首屏几何对齐的兜底上限。
 *  正常情况下 1~3 帧即可对齐；超过这个窗口说明末项一直没能实测（异常内容/宽度动画中），
 *  宁可先揭示再由贴底内核纠正，也不允许内容被永久隐藏。 */
const FIRST_FRAME_SETTLE_MAX_FRAMES = 12;

const FIRST_FRAME_SETTLE_MAX_MS = 500;

/** plan-20261115-flow-subagent-ready：消息流「首帧就绪」的静默窗口（毫秒）。
 *
 *  为什么还要一个静默窗口：切会话的缓存命中路径只把 sessionLoading 置假就返回
 *  （store/chat.ts 的 `set({ sessionLoading: false })`），但随后的 REST 合并
 *  （refreshAndMergeMessages / loadSessionSubagents 补回切走期间落库的 spawn 条目与
 *  工作流卡）还在路上。首帧测量落定后先留一小段时间不画「未落位子代理卡」，
 *  这些条目就能在兜底槽位揭示前到齐——卡片一次性出现在正确位置，不会先沉底再归位。 */
const FLOW_READY_QUIET_MS = 140;

/** plan-20261115-flow-subagent-ready：就绪判定的最大等待（毫秒）。
 *  内容异常（末项一直测不到尺寸 / 列表持续增长）时宁可先揭示、由既有兜底路径纠正，
 *  也不允许子代理卡被永久隐藏（与 FIRST_FRAME_SETTLE_MAX_MS 同一取舍）。 */
const FLOW_READY_MAX_MS = 800;

/* plan-549-2281（第13项）：定位的丝滑缓动参数。
 *
 * 为什么自己用 rAF 插值，而不是给 scrollToIndex 传 behavior:"smooth"：
 * 浏览器平滑滚动会「接管」scrollTop 的写入权限，校正循环（jumpToIndex 里的 step）
 * 写进去的值会被动画覆盖，落点最终停在估算位置——这正是 plan-20261024-jumpfix
 * 记录的「点倒数第二个却落到倒数第一条用户消息」的根因，当时的结论就是「不用 smooth」。
 * 现在改成自己在动画期间写 scrollTop、动画结束才启动校正：两者不重叠，既拿到过渡动画，
 * 又保住落点精度。 */
const JUMP_ANIM_MIN_PX = 32;

// 距离小于此值直接瞬时到位（一帧的事，动画反而是噪音）
const JUMP_ANIM_MAX_DIST_PX = 2400;

// 超过约两屏不缓动：途中要跨越大量未测量项，长动画只会更晃
const JUMP_ANIM_BASE_MS = 180;

const JUMP_ANIM_MAX_MS = 520;

/** 缓动曲线：ease-out-cubic（快速起步、末端收敛，长距离定位不至于拖沓）。 */
const jumpEase = (t: number): number => 1 - Math.pow(1 - t, 3);

/** plan-20261021-scroll-comp：条目尺寸变化后要不要补偿 scrollTop（上滑经过用户消息处回弹 / 跳变的根治）。
 *
 *  现象：向上滚动时，视口上方某个历史轮次（刚被挂载进 overscan 的那条）的高度在挂载后继续变化——
 *  变更清单卡片异步到达（+195px）、计划卡渲染后被裁切（−44px）、与缓存尺寸的细小差值……
 *  变化发生在视口**上方**，它之后的所有条目被整体推下 / 拉上，而 scrollTop 没跟着动，
 *  画面就是「往回弹一下」。每个轮次都以用户消息开头，视口顶边越过它时 overscan 窗口前移、
 *  最上方多挂载一个历史轮次，所以回弹恰好落在「我发送消息的位置」。
 *
 *  根因：虚拟器 3.17 的默认口径对「重测」（该条目此前已有缓存尺寸，历史轮次再次挂载都属此类）
 *  在向上滚动期间一律不补偿；原生滚动锚定又因虚拟项 top 被重写而失效（top 变化是锚定的抑制条件）。
 *  于是视口上方条目的任何尺寸变化都直接露成位移。
 *
 *  口径（plan-633-2604 修订）：**首测与重测同口径**——只有「整条已在视口上方」（`item.end <= offset`）
 *  才补偿。跨过视口顶边的条目一律不补偿，交给浏览器原生锚定（锚点在同一条目内，不受 top 重写影响）。
 *
 *  为什么要改：原实现的首测分支用 `item.start < offset`（只要项顶在视口之上就补偿），
 *  而向上滚动时每个新挂载项都满足这个条件，于是上滑一次就触发「逐项补写 scrollTop」的洪流：
 *  一帧内多次写入、库内对 scrollOffset 做乐观累加（可能透支真实值），再叠加原生锚定的同一段补偿，
 *  表现为「停止滚动后还上下抖 200ms」。首测与重测同口径后，跨视口项完全交给原生锚定，不再双写。
 */
function compensateItemAboveViewport(
  item: VirtualItem,
  _delta: number,
  instance: Virtualizer<HTMLDivElement, Element>,
): boolean {
  const offset = instance.scrollOffset ?? 0;
  // 估高项（尚无缓存）的 end 由估算值推出，仍用它判断「整条在视口上方」——
  // 这比原来的 start < offset 更保守：宁可少补一次，也不与原生锚定重复补偿。
  return item.end <= offset;
}

/* plan-586-2374 §2.1：这一刻要不要跳过该项的测量。
 *
 * 条件 = 「几何运动期」+「项在视口 ± 1 屏之外」，两个同时成立才跳过。
 *   · 运动期是前提：静止期一律真测，行为与改造前完全一致（门控只在 width 逐帧变化时生效）；
 *   · ± 1 屏安全边距（§2.3）：overscan 项离视口可能很近，其内容随宽度增长会挤到视口边缘。
 * 下面几道保守放行都是为了守住「视口内项永远真测」这条视觉不变量：
 * 解析不出下标、从未真测过（估算位置不可信）、拿不到几何——一律走真实测量。 */
function shouldSkipMeasurement(
  index: number,
  instance: Virtualizer<HTMLDivElement, Element>,
  visible: Set<number>,
): boolean {
  if (index < 0) return false;
  if (visible.has(index)) return false; // 集合命中：明确落在视口 ± 1 屏内
  const key = instance.options.getItemKey(index);
  // 首次挂载项还没有真实高度，估算位置不足以判断远近，必须真测
  if (!instance.itemSizeCache.has(key)) return false;
  const rect = instance.scrollRect;
  const offset = instance.scrollOffset;
  if (!rect || offset == null) return false;
  const item = instance.measurementsCache[index];
  if (!item) return false;
  const margin = rect.height; // 一屏安全边距
  return !(item.start < offset + rect.height + margin && item.end > offset - margin);
}

/* plan-20261020-pts：贴底跟随改由 StickyBottom 内核负责（见 ./stickyBottom.ts）。
   此前这里的程序滚动宽限、跟随抑制有效期、两档距底阈值都是给「滚动事件里按距底距离重算跟随」
   打的补丁——那个判定本身会把测量补偿 / 滚动锚定 / 视口塌缩误判成用户离开底部，已整体移除。 */

/** plan-75-334 阶段1：子代理面板不消费「turn 错误抑制列表」——固定传空数组，
 *  避免每次渲染新建 [] 破坏 TurnGroup 的 memo 命中。 */
const EMPTY_TURN_ERRORS: number[] = [];

const EMPTY_SUBAGENT_MESSAGES: ReturnType<typeof useChatStore.getState>["messages"] = [];

/** plan-308-1542 需求1：任务执行类错误的**唯一**棂位——消息流末尾错误卡。
 *  此前这类错误会同时写入 store.error（右上角 Toast）与消息流，造成重复报错；
 *  现在 sendTurn 失败 / turn.failed / 重试 / 回滚 / 审核失败等只走本卡。 */
const FlowErrorCard = memo(function FlowErrorCard({
  text, onRetry, onClose, resumeDraft,
}: { text: string; onRetry?: () => void; onClose: () => void; resumeDraft?: boolean }) {
  const english = document.documentElement.dataset.lang === "en";
  // plan-387-1825 C1：与 turn 内 ERROR 消息共用同一组件，避免两份 markup 各改各的
  return (
    <ErrorCard
      text={text}
      title={resumeDraft ? (english ? "First message not sent" : "首条消息未发送") : "任务执行出错"}
      retryLabel={resumeDraft ? (english ? "Back to draft" : "返回草稿") : undefined}
      className={resumeDraft ? "print-resume-draft" : undefined}
      variant="trailing"
      onRetry={onRetry}
      onClose={onClose}
    />
  );
});

/** plan-20261112-loading-home-sidebar：后台等待复用流式状态行，避免主轮次交接时动画消失。 */
const SubagentWaitingLine = memo(function SubagentWaitingLine({ count, workStartMs }: { count: number; workStartMs?: number }) {
  return (
    <StreamingText
      active
      thinking=""
      text=""
      waitingLabel={count > 1 ? `等待子代理结束…（${count} 个运行中）` : "等待子代理结束…"}
      workStartMs={workStartMs}
    />
  );
});

/** 工具节点可搜索文本（group 取聚合工具名；其余取各 leaf 工具名） */
function nodeToolText(n: ToolNode): string {
  if (n.kind === "group") return n.tool;
  if (n.kind === "leaf") return n.leaf.tool;
  return n.leaves.map((l) => l.tool).join(" ");
}

/** turn 条目可搜索文本 */
function itemText(it: TurnItem): string {
  if (it.kind === "tools" || it.kind === "workflow" || it.kind === "shot") return "";
  return msgText(it.msg.content);
}

/** 条目在时间线里的稳定身份：前插更早历史会让下标整体后移，
 *  用它把「当前正在看的那一处命中」重新对回同一条消息，而不是重置到第一处。 */
function entryAnchorKey(entry: TimelineEntry | undefined): string {
  if (!entry) return "";
  if (entry.kind !== "turn") return `m:${entry.msg.id}`;
  const head = entry.items[0];
  return `t:${entry.turnId ?? ""}:${head && "msg" in head ? head.msg.id : ""}`;
}

/** v20: message-flow 插件数据契约——宿主（中间面板/右面板）经 PluginSlot props 注入。 */
export interface MessageStreamProps {
  /** 数据源模式：main=主会话全局 store；subagent=子代理线程（按 threadId 取 store 桶） */
  source?: "main" | "subagent";
  /** subagent 模式必填：线程 id（=agentId），用于读取 subagentMessages/Thinking/Streams 与 REST 历史 */
  threadId?: number;
  /** 功能开关（缺省按模式：main 全开；subagent 关闭 JumpDots/搜索/计划卡，操作仅复制） */
  features?: {
    jumpDots?: boolean;
    search?: boolean;
    planCard?: boolean;
    /** plan-156-621：后续任务建议卡。侧边对话复用本组件时关闭——
     *  建议属于主会话那轮收尾，显示在侧边对话里会把用户切离当前会话。 */
    suggestionCard?: boolean;
    /** 消息操作行能力：full=完整（赞踩/重试/回滚）；copy-only=仅复制；none=无操作行 */
    actions?: "full" | "copy-only" | "none";
  };
  /** 滚动目标：当外部点击任务卡时传 { turnId } 或 { threadId }，滚动到对应节点 */
  scrollTarget?: { threadId?: number; turnId?: number } | null;
  clearScrollTarget?: () => void;
  /** 主消息流为空时的提示文案（嵌入场景可自定义，如侧边对话） */
  emptyText?: string;
  /** plan-75-334 阶段3：宿主可见性。false 时子代理尾部不推进流式视觉更新
   *  （恢复可见时以当前缓冲一次性对齐）。主会话不传（默认可见）。 */
  visible?: boolean;
  className?: string;
}

/** 独立非 turn 消息条目（如 system/error 等非结构化消息） */
const StandaloneEntry = memo(function StandaloneEntry({ entry }: { entry: TimelineEntry }) {
  if (entry.kind === "turn") return null;
  // 压缩块摘要（SUMMARY + checkpoint）独立成卡片，其余按普通文本渲染
  if (entry.msg.msg_type === MsgType.Summary && (entry.msg.content as Record<string, unknown>).checkpoint === true) {
    return (
      <div className="turn-group">
        <div className="turn-item turn-item-summary">
          {/* v36 (plan-321-1600 M2): 同 case "summary" —— 补 .turn-agent-text 包裹，
              使其获得与主消息流一致的 markdown 排版。 */}
          <div className="turn-agent-text">
            <MarkdownContent>{msgText(entry.msg.content)}</MarkdownContent>
          </div>
        </div>
      </div>
    );
  }
  // plan-41-229: 系统消息（模型切换 divider 等）落在**首个 turn 之前**时会是 standalone 条目，
  // 旧实现直接落到下方普通正文分支 ⇒ 既无分割线结构也无 .turn-divider-* 类名，
  // 表现为「无样式纯文本」（用户反馈截图）。此处与 TurnGroup 的 divider 分支保持同一套
  // DOM 结构与类名，样式天然一致，不新增 CSS。
  if (entry.msg.msg_type === MsgType.System) {
    return (
      <div className="turn-group">
        <SystemDivider label={msgText(entry.msg.content)} />
      </div>
    );
  }
  return (
    <div className="turn-group">
      <div className="turn-item turn-item-text">
        <div className="turn-agent-text">
          <MarkdownContent>{msgText(entry.msg.content)}</MarkdownContent>
        </div>
      </div>
    </div>
  );
});

/** v20: 消息流共享内核——虚拟化 + 贴底滚动跟随 + 跳底按钮 + 入场动画 + 搜索 + JumpDots。
 * 主会话与子代理面板共用；宿主差异（数据源/功能开关/空态文案）经 props 注入。 */
interface MessageFlowCoreProps {
  visible?: boolean;
  historySessionId?: number | null;
  historyThreadId?: number;
  entries: TimelineEntry[];
  loadedMessageIds: Pick<ReadonlySet<number>, "has">;
  /** 是否运行中（决定流式占位与贴底策略） */
  running: boolean;
  /** 渲染单条 entry（外层闭包提供 TurnGroup/StandaloneEntry 与各模式差异） */
  renderEntry: (entry: TimelineEntry, index: number) => ReactNode;
  /** 运行中尾部（StreamingText），占虚拟列表最后一项 */
  streamingNode: ReactNode | null;
  /** 额外尾部（如压缩中卡片），占最后一项 */
  trailingNode?: ReactNode | null;
  /** 强制贴底信号（单调递增）。
   *
   *  本轮修复（用户反馈"运行中发送的消息没有固定位置，会被刷到下方"）：
   *  「立即发送」的注入消息**不再从时间线抽离**（旧实现把它渲染到流式段下方的独立槽位，
   *  于是它的位置随流式内容增长不断下移，turn 结束后又回归时间线 ⇒ 位置反复跳）。
   *  现在它按 id 序固定留在时间线内；但它落进的是**已存在的** turn entry，
   *  entries.length 不变 ⇒ 既有的"末尾新增以用户消息开头的新 turn → 滚底"判定不会触发。
   *  故由宿主显式下发该信号，保证"点了发送就滚到最新"的意图仍然成立。 */
  forceBottomKey?: number;
  /** 会话标识：变化时强制跳底（主界面传 currentSessionId，子代理传 threadId） */
  sessionKey: string | number;
  /** 贴底跟随的流式信号 prop 已移除（S8）：MessageFlowCore 内部直接订阅 store 缓冲，
   *  避免“缓冲每帧换引用 → 整棵消息树每帧重渲染”。 */
  /** 功能开关（默认按模式由外层传入） */
  jumpDots?: boolean;
  search?: boolean;
  /** 滚动目标（主界面任务卡点击穿透 / turn 导航） */
  scrollTarget?: { threadId?: number; turnId?: number } | null;
  clearScrollTarget?: () => void;
  /** plan-723-3029：宿主自带的「历史装载失败」提示（自带重试入口）。
   *
   *  为什么内核要开这个口子：失败时 messageHistory 的窗口状态是 EMPTY（hasBefore=false），
   *  上方「加载更早消息」按钮根本不渲染，而内核又不持有装载逻辑（由宿主各自发起），
   *  于是只能由宿主把「失败 + 重试」作为一个节点交给内核，摆在同一个位置。
   *  主消息流不传这个 prop，行为不变。 */
  historyNotice?: ReactNode;
  className?: string;
  emptyText?: string;
  /** plan-20261115-flow-subagent-ready：消息流首帧就绪信号上报（true = 已渲染并测量落定）。
   *  宿主据此决定「未落位子代理卡」能不能画——见 MainMessageFlow 的 suppressUnplacedSubagents。 */
  onFlowReady?: (ready: boolean) => void;
}

/** plan-282-1421（第11项）：单个虚拟项的高亮包装。
 *  虚拟列表项随滚动挂载/卸载，用组件封装可让 hook 生命周期与项一致，
 *  避免在父级维护"下标 → ref"映射带来的清理负担。 */
const HighlightedItem = memo(function HighlightedItem({ keyword, active, children }: {
  keyword: string;
  active: boolean;
  children: ReactNode;
}) {
  const ref = useTextHighlight<HTMLDivElement>(keyword, active);
  return <div className="mf-list" ref={ref}>{children}</div>;
});

const TimelineBody = memo(function TimelineBody({ entry, index, render, active, keyword }: {
  entry: TimelineEntry; index: number; render: (entry: TimelineEntry, index: number) => ReactNode;
  active: boolean; keyword: string;
}) {
  return <HighlightedItem keyword={keyword} active={active}>{render(entry, index)}</HighlightedItem>;
});

export {
    EMPTY_SUBAGENT_MESSAGES, EMPTY_TURN_ERRORS, FIRST_FRAME_SETTLE_MAX_FRAMES, FIRST_FRAME_SETTLE_MAX_MS,
    FLOW_READY_MAX_MS, FLOW_READY_QUIET_MS, FlowErrorCard, HighlightedItem, JUMP_ANIM_BASE_MS,
    JUMP_ANIM_MAX_DIST_PX, JUMP_ANIM_MAX_MS, JUMP_ANIM_MIN_PX, JUMP_HOLD_MS, JUMP_LOCK_TTL_MS,
    MOTION_RECT_THROTTLE_MS, StandaloneEntry, SubagentWaitingLine, TimelineBody, compensateItemAboveViewport,
    entryAnchorKey, itemText, jumpEase, nodeToolText, shouldSkipMeasurement,
  };
export type { MessageFlowCoreProps };
