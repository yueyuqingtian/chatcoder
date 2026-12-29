import { calibrate, type Heights } from "../../../../frontend/src/core/heights";
import { readingCursor } from "../../../../frontend/src/core/readingCursor";
import { useEffect, useLayoutEffect, useRef, useState, useCallback, useId } from "react";
import { defaultRangeExtractor, type Range, elementScroll, observeElementOffset, measureElement as defaultMeasureElement, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { isBusy, subscribe } from "../../perf/bus";
import { runReconcile, isReconcilePending } from "../../perf/reconcile";
import { recordComponentRender, recordDerivation } from "../../perf/metrics";
import { useMessageHistory } from "../../store/messageHistory";
import { type SessionOutlineItem } from "../../api/client";
import { StickyBottom } from "./stickyBottom";
import { updateFlowViewport } from "../../perf/flowViewport";
import { resolveFlowItemSize, getFlowPosition, type ReadingAnchor } from "../../perf/flowGeometry";
import { MOTION_RECT_THROTTLE_MS, compensateItemAboveViewport, shouldSkipMeasurement, type MessageFlowCoreProps } from "./MessageFlow.shared";

function useMessageFlowCoreVirtualLayout({
  visible = true,
  historySessionId,
  historyThreadId,
  entries,
  loadedMessageIds,
  running,
  renderEntry,
  streamingNode,
  trailingNode,
  forceBottomKey = 0,
  sessionKey,
  jumpDots = true,
  search = true,
  scrollTarget,
  clearScrollTarget,
  historyNotice,
  className,
  emptyText = "暂无消息",
  onFlowReady,
}: MessageFlowCoreProps) {
  // plan-75-334 阶段0：记录组件渲染（仅采集期间统计，零开销）
  recordComponentRender("messageFlowCore");

  /* plan-20261018-sticky-fix：本实例的唯一标识。
     同页可能同时存在多个 MessageFlowCore（主消息流 + 右面板「侧边对话」+「子代理」，
     且右面板标签常驻挂载）。reconcile 任务表以 id 为键、后注册者覆盖前者，
     固定 id 会让主实例的「还原滚动锚点 / 提交虚拟器视口尺寸」被别处顶掉——
     锚点还原永不执行、虚拟器视口尺寸停在旧值。 */
  const instanceId = useId();

  const parentRef = useRef<HTMLDivElement>(null);
  const [savedPosition] = useState(() => getFlowPosition(sessionKey));
  const history = useMessageHistory(historySessionId ?? null, historyThreadId);
  const prependAnchor = useRef<{ key: string | number | bigint; offset: number; messageId?: string; messageOffset?: number } | null>(null);
  const loadingOlder = useRef(false);
  /** plan-630-2590：分页自动触发的冷却时间戳。
   *
   * 为什么需要：加载更早消息会让 scrollHeight 变大，若还原后 scrollTop 仍落在触发阈值内，
   * 同一个 scroll 事件链就会立刻再次触发加载，形成「加载→变高→再加载」的自持回路，
   * 表现为用户没有滚动、消息流却自己上下抖。每次真正发起请求时打点，冷却期内不再触发。 */
  const lastOlderAtRef = useRef(0);
  /** plan-20261115-topload：冷却期内命中「接近顶部」时挂的补检定时器。
   *  为什么需要：用户常常在冷却期里就停在了顶部，之后不再产生 scroll 事件——
   *  只在 onScroll 里判一次，这次命中就被丢掉了，表现是「停在顶部不加载、来回滚几下才出来」。 */
  const olderCheckTimerRef = useRef(0);
  /** 解除「贴底跟随」的那一刻补一次判定。回调在 StickyBottom 构造时就装上了（早于下方 useCallback），
   *  因此经 ref 转发，保证拿到的是最新闭包。 */
  const olderCheckRef = useRef<() => void>(() => {});
  /** plan-547: 虚拟内容容器（RO 监听测高变化保持贴底） */
  // plan-282-1444：显式含 null 联合类型，保证 ref 可变（需在回调里同时交给虚拟列表）
  const innerRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  /** plan-20261020-pts：贴底跟随内核。每个实例一份（切会话时宿主按会话 key 重建本组件，
   *  新会话天然从「跟随」开始）；跟随状态只由用户意图改变，详见 stickyBottom.ts。 */
  const [sticky] = useState(() => {
    const instance = new StickyBottom({
      onJumpChange: setShowScrollBottom,
      /* plan-20261115-topload：解除跟随的瞬间补一次「接近顶部」判定。
         解除可能发生在与 onScroll 不同的事件链上（惯性滚动、拖滚动条松手），
         那一刻 onScroll 已经跑过，只靠它就会漏掉这次加载。条件不满足时该补检什么也不做。 */
      onFollowChange: (following) => { if (!following) olderCheckRef.current(); },
    });
    if (savedPosition && !savedPosition.following) instance.release();
    return instance;
  });

  /** plan-282-1441（#2）：宽度变化时的"视口锚点"。
   *  拖拽面板分隔条会改变消息列宽度 → 文本重排 → 每条消息高度变化 → 虚拟列表重新测量
   *  → 总高度变化 → 同一个 scrollTop 对应的内容整体位移（"拖宽时消息位置漂移"）。
   *  plan-20261020-pts：只在**不跟随**时记录"首条可见项 + 其相对视口偏移"，重测收敛后
   *  让那条消息停回原来的视口位置；跟随中由 StickyBottom 在每次尺寸变化时当帧贴底。 */
  const widthAnchorRef = useRef<ReadingAnchor | null>(null);
  const readingAnchorRef = useRef<ReadingAnchor | null>(savedPosition?.anchor ?? null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const requestGeometryCheck = useRef<() => void>(() => {});
  const captureReadingPosition = useRef<() => void>(() => {});
  const measurementDirty = useRef(true);
  const settleOffsetRef = useRef<((force?: boolean) => void) | null>(null);
  const needsRestore = useRef(false);
  const lastValidTop = useRef(savedPosition?.top ?? 0);
  const restoreToken = useRef(0);
  const restoreFrame = useRef(0);
  const lastWidthRef = useRef(0);
  /** plan-20261118-width-epoch：消息列宽度每变化一次就 +1。
   *  收敛序列据此判断「屏外项的缓存高度是否已过期」——宽度变了，旧宽度下的实测高度就不再是
   *  这一版布局的真相，必须让它们回到 estimateSize 重新真测（详见 remeasureSkippedItems 内注释）。 */
  const widthEpochRef = useRef(0);
  /** 已应用过期失效的宽度纪元（避免同一纪元重复全量重测） */
  const appliedWidthEpochRef = useRef(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [remoteMatches, setRemoteMatches] = useState<Array<{ id: number; turn_id: number | null }>>([]);
  const [remoteMore, setRemoteMore] = useState(false);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const searchController = useRef<AbortController | null>(null);
  const [pendingMatch, setPendingMatch] = useState<{ id: number; turn_id: number | null; loaded?: boolean; nonce?: number } | null>(null);
  /** 同一命中被重复选中时的序号：命中只有一条时 next 恒为 0，
   *  直接传同一个对象引用会被 React 判为无变化，定位 effect 不重跑（点了没反应）。 */
  const matchNonceRef = useRef(0);
  /** 问题12: scrollspy——当前视口焦点 entry 下标，用于 JumpDots 自动聚焦对应小横条 */
  const [cursor] = useState(readingCursor);

  /** plan-20261024-jumpfix：跳转落点校正 + scrollspy 焦点锁定的收敛状态。
   *  - spyLockRef：锁定的目标 entry 下标（null=未锁定）；
   *  - jumpTokenRef：跳转代号，重入（连点刻度 / 搜索连跳）时旧校正循环立即作废；
   *  - jumpRafRef / jumpTtlRef：校正循环帧句柄与解锁兜底定时器；
   *  - jumpCleanupRef：本轮跳转的收尾函数（取消帧、定时器与用户接管监听）。 */
  const spyLockRef = useRef<number | null>(null);
  const jumpTokenRef = useRef(0);
  const jumpRafRef = useRef(0);
  const jumpTtlRef = useRef(0);
  const jumpCleanupRef = useRef<(() => void) | null>(null);
  // plan-20261121-jumpdots-v2：跨分页轻量用户消息大纲 + 未加载跳页定位状态
  const [outline, setOutline] = useState<SessionOutlineItem[] | null>(null);
  const [outlineRevision, setOutlineRevision] = useState<number | null>(null);
  const [pendingJumpDot, setPendingJumpDot] = useState<{ messageId: number; turnId: number | null; loaded?: boolean } | null>(null);
  const [loadingJumpMsgId, setLoadingJumpMsgId] = useState<number | null>(null);

  const hasStreaming = Boolean(running && streamingNode);
  const hasTrailing = Boolean(trailingNode);
  const totalCount = entries.length + (hasStreaming ? 1 : 0) + (hasTrailing ? 1 : 0);

  // plan-20261103-flow-blank：首次定位只暂时隐藏，范围对齐后揭示内容。
  const [positioned, setPositioned] = useState(false);
  const EST_ITEM_H = 140;
  const [heightEst, setHeightEst] = useState<Heights>({ turn: EST_ITEM_H, standalone: EST_ITEM_H, stream: EST_ITEM_H, trailing: EST_ITEM_H });
  /** 条目 index → 估算桶（槽位顺序与渲染顺序一致：已落库 entries → 流式段 → 尾部卡片）。 */
  const estBucketOf = useCallback((index: number): "turn" | "standalone" | "stream" | "trailing" => {
    if (hasStreaming && index === entries.length) return "stream";
    if (hasTrailing && index === entries.length + (hasStreaming ? 1 : 0)) return "trailing";
    return entries[index]?.kind === "turn" ? "turn" : "standalone";
  }, [entries, hasStreaming, hasTrailing]);

  /** 虚拟器视口尺寸的「运动后提交」函数（S6 / RFL-6）。
   *  由 observeElementRect 在内部赋值：运动期它只记账（missedDuringMotion），
   *  需要有人叫一次才提交。原本靠 window-motion / pointerup / panel-drag-end 三个事件，
   *  现在统一由唯一收敛序列（reconcile）按 order 20 调用一次。 */
  const settleRectRef = useRef<(() => void) | null>(null);

  /** 运动期降低 overscan（拖拽卡顿治理 P2-2）：拖拽 / 窗口运动期间每条离屏项也会随宽度变化
   *  逐帧折行，它们不可见却同样占满帧预算；降到 2 仍能覆盖滚动余量，静止后立即恢复 6。
   *  注意：**不做**「离屏项 content-visibility 跳过」——那会让虚拟器测到估算高度、
   *  总高反复跳变，引发重叠/错位（详见 docs/panel-drag-jank-optimization.md P2-2）。 */
  const [overscan, setOverscan] = useState(3);
  useEffect(() => subscribe((busy) => setOverscan(busy ? 2 : 3)), []);

  /* plan-586-2374 §2.1：运动期只测视口内，视口外沿用缓存尺寸。
   *
   * 为什么必须用 ref：这个集合会随滚动 / 布局变化刷新，若走 useState，每次刷新都会
   * 重渲染整棵可见消息树（含 markdown 与工具树），这正是 `MessageFlow.tsx` 中
   * directDomUpdates 注释记载的卡顿主因；measureElement 也只需要读到最新值。
   * 刷新时机见下方 refreshVisibleIndexes 的调用点说明。 */
  const visibleIndexSetRef = useRef<Set<number>>(new Set());
  /** plan-633-2604：记录本轮运动期**被跳过测量的 index**（原来是 boolean）。
   *  只记 boolean 时，补测只能覆盖「补测那一刻仍挂载」的项；运动期挂载过又卸载的项
   *  永远停留在旧高度，于是消息流中间露出一片占位空白（滚动让它重挂载真测后恢复）。
   *  记成集合后，补测结束仍未被补到的项会被显式失效，下次挂载首帧强制真测。 */
  const skippedDuringMotionRef = useRef<Set<number>>(new Set());

  /** plan-586-2374 §2.1：自定义测量口径（覆盖 VirtualizerOptions.measureElement）。
   *  静止期与改造前**完全一致**（一律 defaultMeasureElement 真测）；只有「运动期 + 视口外」
   *  才返回缓存/估算值，从而既不读 DOM、也不推进 itemSizeCacheVersion → 不触发
   *  getMeasurements 的后缀重算。视口内的项永远真测，这是视觉不变量。 */
  const measureElementCb = useCallback(
    (el: Element, entry: ResizeObserverEntry | undefined, instance: Virtualizer<HTMLDivElement, Element>): number => {
      const index = instance.indexFromElement(el);
      const key = instance.options.getItemKey(index);
      const root = instance.scrollElement;
      const cached = instance.itemSizeCache.get(key);
      // 逐行读 clientWidth/Height 会把上一条直写的 top 立刻同步布局；滚动一帧可反复发生。
      // 已知宽高的 RO 回调自带本次布局数据，挂载时有快照则库本就返回快照。
      // 新行只在当前虚拟器已经观察节点时使用估高。首次真正布局由 RO 在绘制前
      // 提交给 directDomUpdates；无观察器、首屏未取得视口、隐藏恢复时不改变同步兜底。
      if (!entry) {
        if (cached != null) return cached;
        if (visibleRef.current && instance.targetWindow?.ResizeObserver && (instance.scrollRect?.height ?? 0) > 0
          && !measurementDirty.current && !needsRestore.current) return instance.options.estimateSize(index);
      }
      const laidOut = visibleRef.current && el.isConnected && root != null && root.isConnected &&
        ((entry && entry.borderBoxSize?.[0]?.inlineSize > 0 && (instance.scrollRect?.height ?? 0) > 0) ||
          (root.clientWidth > 0 && root.clientHeight > 0));
      if (!laidOut) return resolveFlowItemSize(0, cached, instance.options.estimateSize(index), false);
      if (isBusy() && shouldSkipMeasurement(index, instance, visibleIndexSetRef.current)) {
        skippedDuringMotionRef.current.add(index);
        recordDerivation("virtualMeasureSkipped");
        const key = instance.options.getItemKey(index);
        return instance.itemSizeCache.get(key) ?? instance.options.estimateSize(index);
      }
      // plan-20261103-flow-tail-gap：这里只保护无效测量；有效布局中的空项不能沿用估高。
      const measured = defaultMeasureElement(el, entry, instance);
      if (!Number.isFinite(measured) || measured < 0) {
        recordDerivation("virtualMeasureZero");
        return resolveFlowItemSize(measured, instance.itemSizeCache.get(key), instance.options.estimateSize(index), true);
      }
      recordDerivation("virtualMeasure");
      return measured;
    },
    [],
  );

  // 该引用属于虚拟器的测量缓存键。不能在滚动或流式尾部更新时每帧创建闭包，
  // 否则所有历史项的布局都可能按总长度重建。只有时间线/流槽身份或估高版本变化才换引用。
  // 估高按状态快照提交，不能只改 ref 后等下一次消息落库才使旧前缀重算。
  const getItemKey = useCallback((index: number) => {
      const entry = entries[index];
      if (!entry) {
        /* plan-630-2590：流式槽 / 尾部槽的 key 必须绑定「当前这批内容」，不能是常量。
         *
         * 之前 `"stream"` / `"trailing"` 是固定字符串，于是虚拟器的 itemSizeCache 会跨轮复用：
         * 上一轮流式内容可能高达几百像素，下一轮刚开始只有一行，库却先把旧高度按上去，
         * 该项与下一段内容之间就露出大片空白，直到滚动触发重新挂载与真测才恢复。
         * 用「已落库的最后一条 entry」作后缀：流式过程中它不变（槽位身份稳定），
         * 一旦有新消息落库或换轮，键随之变化 → 天然不复用旧缓存。 */
        const last = entries.length > 0 ? entries[entries.length - 1] : null;
        const tailId = last == null
          ? "empty"
          : last.kind !== "turn"
            ? last.msg.id
            : (last.turnId ?? (last.items[0] && "msg" in last.items[0] ? last.items[0].msg.id : entries.length));
        return index === entries.length && hasStreaming ? `stream:${tailId}` : `trailing:${tailId}`;
      }
      if (entry.kind !== "turn") return `message:${entry.msg.id}`;
      const first = entry.items[0];
      return `turn:${entry.turnId ?? (first && "msg" in first ? first.msg.id : index)}`;
    }, [entries, hasStreaming, heightEst]);
  // plan-20261216：初次贴底只装入尾窗。未定位时挂载首页再立即销毁会把工具树和图文解析两遍。
  // 用户已经离底、还原阅读锚点、搜索跳转或位置收敛后，完全交回虚拟器的标准范围。
  const initialTail = useCallback((range: Range) => {
    if (!sticky.isFollowing() || range.endIndex + range.overscan >= range.count - 1)
      return defaultRangeExtractor(range);
    const length = Math.min(range.count, range.endIndex - range.startIndex + 1 + range.overscan);
    return Array.from({ length }, (_, i) => range.count - length + i);
  }, [sticky]);
  // plan-20261216：整批估高换版时，虚拟器先看到新前缀高度和旧滚动偏移。
  // 不能据此卸载尾轮、挂一屏中段再销毁。只在主动贴底且无用户接管时使用尾窗。
  const committedHeights = useRef(heightEst);
  const rebase = committedHeights.current !== heightEst && sticky.mayRebase();
  // 翻页时不能按「新列表 + 旧 scrollTop」先渲染一屏错误的行，再在 layout effect
  // 切回来。仅这次提交让虚拟器按原 key 预换算窗口；正文增量、搜索与跳转仍走原策略。
  const keepWindow = prependAnchor.current != null && visible && positioned
    && !sticky.isFollowing() && !scrollTarget && !searchOpen;
  const virtualizer = useVirtualizer({
    anchorTo: keepWindow ? "end" : "start",
    rangeExtractor: (!positioned || rebase) && visible && !scrollTarget && !searchOpen
      ? initialTail : defaultRangeExtractor,
    getItemKey,
    count: totalCount,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => heightEst[estBucketOf(index)],
    // plan-20261103-flow-blank：初始偏移与 DOM 一致，通过公开定位及观察回调恢复位置。
    initialOffset: 0,
    overscan,
    /* plan-586-2374 §2.1：测量门控。注意渲染处的 ref 仍用实例方法
       `virtualizer.measureElement`（挂载/卸载登记 + 首次测量），它内部会调用本选项。 */
    measureElement: measureElementCb,
    /* plan-282-1444：位置改由虚拟列表**直接写 DOM**。
     *
     *  根因：每一项都是 `position:absolute`，位置来自虚拟列表的尺寸缓存。新挂载
     *  或长高的一项（典型：流式尾部下方新落库一条正文、工具行展开）要等
     *  ResizeObserver 回调才把真实高度写回缓存；而回调里走的是普通 React 重渲染
     *  （`resizeItem → notify(false) → rerender()`，进调度器 → **落在本次绘制之后**）。
     *  于是这一帧里后续项仍按旧值/`estimateSize`(140) 排版 → 与被撑高的内容**重叠**，
     *  下一帧测量回写才归位（"新行与原行短暂重叠后又正常"）。
     *
     *  开启后：位置在布局阶段（`applyDirectStyles`）同步写入 DOM，修正结果参与
     *  同一帧绘制，不再有"旧位置帧"。要求项元素不得再在 style 里自带主轴向位置，
     *  内层容器也不得再写 height（见下方渲染）。 */
    directDomUpdates: true,
    // 消息数较多时默认 transform 会让每个可视虚拟项进入合成层；切为 top 定位，
    // 避免窗口动画/滚动时维护大量图层。绝对定位项已满足 position 模式契约。
    directDomUpdatesMode: "position",
    // plan-20261103-flow-blank：总高和主轴位置只由适配器写入，应用不覆盖其内部 lastSize。
    scrollToFn: elementScroll,
    observeElementOffset: (instance, callback) => {
      const report = (offset: number, scrolling: boolean) => {
        const element = instance.scrollElement;
        if (visibleRef.current && element && element.clientWidth > 0 && element.clientHeight > 0) callback(offset, scrolling);
      };
      const off = observeElementOffset(instance, report);
      // plan-20261103-flow-blank：恢复时 scrollTop 可能没变，浏览器不会再派 scroll，必须走观察回调提交。
      const settle = (force = false) => {
        const element = instance.scrollElement;
        if (element && (force || instance.scrollOffset == null || Math.abs(instance.scrollOffset - element.scrollTop) > 0.5)) {
          report(element.scrollTop, false);
        }
      };
      settleOffsetRef.current = settle;
      return () => { if (settleOffsetRef.current === settle) settleOffsetRef.current = null; off?.(); };
    },
    onChange: () => {
      sticky.requestPin();
      updateFlowViewport(parentRef.current);
      requestGeometryCheck.current();
    },
    // plan-31-152 S5-4（用户反馈"拖左右侧面板卡顿，空态首页不卡"）：
    //   拖拽期间容器宽度每帧在变，若每帧都 cb 提交 rect → 虚拟器 setState →
    //   **整棵可见消息树 React 重渲染**（含 markdown/工具树），这正是卡顿主因；
    //   空态首页没有消息，所以感觉不卡。
    //   现在按状态分流：
    //     · 运动期（拖分隔条/窗口缩放）→ **低频节流提交**（MOTION_RECT_THROTTLE_MS）：
    //       虚拟器仍能跟上宽度变化（可见范围计算），但不再逐帧触发整树重渲染；
    //     · 静止期 → rAF 合并提交（跟手，无额外开销）。
    //   运动结束后的最终 rect 由收敛序列（order 20）立即提交，保证精确。
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const readFinalRect = () => ({ width: Math.round(el.clientWidth), height: Math.round(el.clientHeight) });
      let lastWidth = 0, lastHeight = 0, hadInvalid = true;
      if (visibleRef.current && el.clientWidth > 0 && el.clientHeight > 0) {
        const rect = readFinalRect(); lastWidth = rect.width; lastHeight = rect.height; hadInvalid = false; cb(rect);
      }
      let raf = 0;
      let throttleTimer = 0;
      const commit = (force = false) => {
        const width = el.clientWidth;
        const height = el.clientHeight;
        if (!visibleRef.current || width <= 0 || height <= 0) { hadInvalid = true; return; }
        if (!force && !hadInvalid && width === lastWidth && height === lastHeight) return;
        const waking = hadInvalid;
        hadInvalid = false; lastWidth = width; lastHeight = height;
        cb({ width: Math.round(width), height: Math.round(height) });
        settleOffsetRef.current?.(waking);
        setLayoutEpoch((epoch) => epoch + 1);
        updateFlowViewport(el);
        requestGeometryCheck.current();
        if (waking) {
          measurementDirty.current = true; needsRestore.current = true;
          widthAnchorRef.current = readingAnchorRef.current;
          if (!isReconcilePending()) runReconcile();
        }
      };
      const scheduleNotify = () => {
        if (isBusy()) {
          // 运动期：节流为一拍一次（上一拍未到则合并进这一拍）
          if (throttleTimer) return;
          throttleTimer = window.setTimeout(() => {
            throttleTimer = 0;
            commit();
          }, MOTION_RECT_THROTTLE_MS);
          return;
        }
        if (raf) return; // 静止期：本帧已排队，合并为一次
        raf = requestAnimationFrame(() => {
          raf = 0;
          commit();
        });
      };
      const ro = new ResizeObserver(scheduleNotify);
      ro.observe(el);
      const settle = () => {
        // 收敛序列（order 20）调用：取消所有 pending，立即提交最终 rect
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
        commit(true);
      };
      settleRectRef.current = settle; // 供收敛序列（order 20）调用
      return () => {
        if (settleRectRef.current === settle) settleRectRef.current = null;
        if (raf) cancelAnimationFrame(raf);
        if (throttleTimer) clearTimeout(throttleTimer);
        ro.disconnect();
      };
    },
  });
  // 实例属性而非构造选项；赋值幂等（模块级函数、引用恒定），与 setOptions 一样在渲染期写入，
  // 保证首个 ref 回调里的同步测量就已按本口径判定。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = compensateItemAboveViewport;
  useLayoutEffect(() => {
    if (committedHeights.current === heightEst) return;
    committedHeights.current = heightEst;
    if (!visible || scrollTarget || searchOpen || !sticky.mayRebase()) return;
    // directDomUpdates 已提交新高度。贴底与标准观察回调在同一布局阶段同步真实 DOM 偏移。
    sticky.pin();
    settleOffsetRef.current?.();
  }, [heightEst, sticky, visible, scrollTarget, searchOpen]);

  /** 内层尺寸容器引用：既要给 RO 测高（innerRef），也要交给虚拟列表写高度。
   *  必须用稳定回调——内联箭头函数每次渲染都会触发 ref 脱挂/重挂，导致
   *  容器尺寸被反复重置。 */
  /** S9a：从虚拟器当前可见项采样高度，更新分桶估算（中位数，抗异常项）。
   *  调用点：条目数变化后、首屏定位收敛后——均为低频时机，不进逐帧路径。
   *  阈值 4px 内不改写，避免估算值抖动引发不必要的重排。 */
  const sampleHeights = useCallback(() => {
    if (!sticky.mayRebase() || isBusy()) return;
    const items = virtualizer.getVirtualItems();
    if (items.length === 0) return;
    const buckets: Record<"turn" | "standalone" | "stream" | "trailing", number[]> = {
      turn: [], standalone: [], stream: [], trailing: [],
    };
    for (const it of items) {
      if (!virtualizer.itemSizeCache.has(it.key)) continue;
      const size = it.size;
      if (!Number.isFinite(size) || size <= 0) continue;
      buckets[estBucketOf(it.index)].push(size);
    }
    const following = sticky.isFollowing();
    setHeightEst(previous => calibrate(previous, buckets, following));
  }, [virtualizer, estBucketOf, sticky]);
  return {
    visible, historySessionId, historyThreadId, entries, loadedMessageIds, running, renderEntry, streamingNode,
    trailingNode, forceBottomKey, sessionKey, jumpDots, search, scrollTarget, clearScrollTarget, historyNotice,
    className, emptyText, onFlowReady, instanceId, parentRef, history, prependAnchor, loadingOlder, lastOlderAtRef,
    olderCheckTimerRef, olderCheckRef, innerRef, scrollIdleTimerRef, showScrollBottom, sticky, widthAnchorRef,
    readingAnchorRef, visibleRef, layoutEpoch, requestGeometryCheck, captureReadingPosition, measurementDirty,
    settleOffsetRef, needsRestore, lastValidTop, restoreToken, restoreFrame, lastWidthRef, widthEpochRef,
    appliedWidthEpochRef, searchOpen, setSearchOpen, searchInputRef, searchKeyword, setSearchKeyword,
    activeMatchIndex, setActiveMatchIndex, remoteMatches, setRemoteMatches, remoteMore, setRemoteMore,
    remoteLoading, setRemoteLoading, searchController, pendingMatch, setPendingMatch, matchNonceRef, cursor,
    spyLockRef, jumpTokenRef, jumpRafRef, jumpTtlRef, jumpCleanupRef, outline, setOutline, outlineRevision,
    setOutlineRevision, pendingJumpDot, setPendingJumpDot, loadingJumpMsgId, setLoadingJumpMsgId, hasStreaming,
    hasTrailing, totalCount, positioned, setPositioned, settleRectRef, visibleIndexSetRef, skippedDuringMotionRef,
    virtualizer, sampleHeights,
  } as const;
}

export { useMessageFlowCoreVirtualLayout };
