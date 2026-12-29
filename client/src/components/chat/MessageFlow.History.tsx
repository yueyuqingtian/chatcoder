import { useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { isBusy } from "../../perf/bus";
import { mergeHistoryIntoChat } from "../../store/chat";
import { olderMessages } from "../../store/messageHistory";
import { type MessageFlowCoreProps } from "./MessageFlow.shared";
import { useMessageFlowCoreVirtualLayout } from "./MessageFlow.VirtualLayout";

function useMessageFlowCoreHistory(viewProps: MessageFlowCoreProps) {
  const fromVirtualLayout = useMessageFlowCoreVirtualLayout(viewProps);
  const {
    historySessionId, historyThreadId, entries, parentRef, history, prependAnchor, loadingOlder, lastOlderAtRef,
    olderCheckTimerRef, olderCheckRef, innerRef, scrollIdleTimerRef, sticky, visibleRef, captureReadingPosition,
    lastValidTop, cursor, spyLockRef, totalCount, positioned, visibleIndexSetRef, virtualizer,
  } = fromVirtualLayout;

  const setInnerRef = useCallback((node: HTMLDivElement | null) => {
    innerRef.current = node;
    virtualizer.containerRef(node);
    // plan-20261020-pts：内容容器交给贴底内核观察（空态 → 有内容时节点才出现）
    sticky.setContent(node);
  }, [virtualizer, sticky]);

  /* plan-586-2374 §2.1：刷新「视口 ± 1 屏」内的 index 集合（测量门控的白名单）。
   *
   * 为什么限定在低频时机刷新、且不进 measureElement 内部反查：
   *   · getVirtualItems() 本身要取测量缓存 + 计算可见范围，逐次测量里再调一次等于把
   *     门控变成新的开销源，而且测量发生在虚拟器内部、重入语义不清；
   *   · 集合是「提前算好、多帧复用」的语义，它只需要覆盖运动期那 260ms 的判定。
   * 调用点（均由下面的代码标注）：滚动路径的 rAF 合并、条目数/定位收敛变化、
   * 以及运动开始事件（此时布局尚未改写，读到的几何最干净）。
   * 复用同一个 Set 对象：measureElement 持有它的引用，换对象会让门控读到空集合。
   *
   * 白名单必须按**不含 overscan** 的可见范围建立（用 `virtualizer.range`，不是
   * `getVirtualItems()`）：运动期 overscan 会从 3 降到 2，而降低是异步 state 更新、
   * 晚于 drag-start。若按 `getVirtualItems()`（此刻仍是 range ± 6）建表，随后实际渲染的
   * range ± 2 是它的子集、必然全部命中白名单 → 门控 100% 放行、等于没生效
   * （此坑由 plan-586-2374 的静态审查发现）。改用 `range` 后两侧都以「可见范围」为基准，
   * 只有真正离视口一屏以上的项才会被跳过。 */
  const refreshVisibleIndexes = useCallback(() => {
    const el = parentRef.current;
    const set = visibleIndexSetRef.current;
    set.clear();
    if (!el) return;
    const offset = el.scrollTop;
    const height = el.clientHeight;
    if (height <= 0) return;
    const margin = height; // 视口 ± 1 屏安全边距（§2.3）
    /* plan-586-2374：以「不含 overscan 的可见范围」为基准（`virtualizer.range`）。
       运动期 overscan 从 3 降到 2 是异步 state 更新、晚于 drag-start：
       若这里用 getVirtualItems()（此刻含 ±6），随后实际渲染的 ±2 是它的子集，
       必然全部命中白名单 → 门控 100% 放行、等于没生效。
       逐 index 取 measurementsCache 而不是 getVirtualItems()：前者不构造 VirtualItem 对象，
       且 range 的边界已由虚拟器算好，这里只做「按一屏余量外扩」。 */
    const range = virtualizer.range;
    const count = virtualizer.options.count;
    if (!range) {
      // 首帧（range 尚未算出）：退化为按 getVirtualItems 建表，宁可多测不可漏测
      for (const it of virtualizer.getVirtualItems()) {
        if (it.start < offset + height + margin && it.end > offset - margin) set.add(it.index);
      }
      return;
    }
    const last = Math.min(range.endIndex, count - 1);
    for (let i = Math.max(0, range.startIndex); i <= last; i++) {
      const m = virtualizer.measurementsCache[i];
      if (!m) continue;
      if (m.start < offset + height + margin && m.end > offset - margin) set.add(i);
    }
  }, [virtualizer]);

  /** 滚动路径：rAF 合并刷新（同一帧多次 scroll 只算一次）。
   *  运动期不执行——与 scheduleSpy 同口径（P1-4：运动期读 scrollTop/clientHeight 会升级成
   *  强制同步布局，与逐帧折行叠加）。集合在运动开始那一刻已刷过，且 measureElement 里还有
   *  不读 DOM 的几何兜底（shouldSkipMeasurement 只查虚拟器缓存），滞后不会误跳过视口内项。 */
  const visRafRef = useRef(0);
  // 卸载时必须取消尚未执行的帧：否则回调会去读已卸载的容器几何
  useEffect(() => () => { if (visRafRef.current) cancelAnimationFrame(visRafRef.current); }, []);
  const scheduleVisibleRefresh = useCallback(() => {
    if (isBusy()) return;
    if (visRafRef.current) return;
    visRafRef.current = requestAnimationFrame(() => {
      visRafRef.current = 0;
      refreshVisibleIndexes();
    });
  }, [refreshVisibleIndexes]);

  /* RFL-1（plan-329-1647 S4）：原本这里还有一个「冻结消息列内容宽度」的 effect
     （拖拽/窗口运动期间把 innerRef 的宽度钉成当前像素值，松手再解冻）。
     它确实降低了拖拽期的重排量，但代价是**排版不实时**：面板变宽后内容右侧留白、
     变窄则被裁切，直到松手才重新折行（用户反馈的问题）。现已删除：
       · 宽度实时跟随 → 文本逐帧折行（所见即所得）；
       · 拖拽期的重排成本改由「零布局读预算 + 帧闸门（RFL-2 / RFL-5）」控制；
       · 位置稳定交给浏览器原生滚动锚定 + 结束时的收敛序列（RFL-4 / RFL-6）。
     注：右面板内容根仍由 ResizeHandle.freezeRefs 冻结（见 App.tsx）。 */

  /** plan-20261020-pts：贴底内核绑定滚动容器。布局阶段绑定，保证首帧的尺寸观察与滚动事件都不漏。 */
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    sticky.attach(el);
    return () => sticky.detach();
  }, [sticky]);

  /** 问题12: scrollspy——取视口上 1/3 焦点线所在虚拟项，映射为 entry 下标传给 JumpDots */
  const updateActiveEntry = useCallback((el: HTMLDivElement) => {
    // plan-20261024-jumpfix：跳转收敛期间焦点锁定在目标项，不被焦点线重算覆盖
    if (spyLockRef.current != null) return;
    const items = virtualizer.getVirtualItems();
    if (items.length === 0) return;
    const focusY = el.scrollTop + el.clientHeight * 0.33;
    let idx = items[0].index;
    for (const it of items) {
      if (focusY <= it.start) { idx = it.index; break; }
      if (it.start <= focusY && focusY < it.start + it.size) { idx = it.index; break; }
      idx = it.index;
    }
    cursor.move(idx);
  }, [virtualizer]);

  /** S9b（plan-329-1647）：scrollspy 用 rAF 节流。scroll 事件可在一帧内多次触发，
   *  而 updateActiveEntry 每次都要取虚拟项集合与滚动位置做映射（JumpDots 焦点跟随）；
   *  节流到每帧一次，既保跟手又去掉同一帧内的重复计算。 */
  const spyRafRef = useRef(0);
  const scheduleSpy = useCallback(() => {
    // P1-4（拖拽卡顿治理）：运动期不读布局——updateActiveEntry 每次都要取虚拟项集合与
    // scrollTop/clientHeight；拖拽期这些读会升级为强制同步布局，与折行重排叠加。
    // 运动结束后由面板拖拽结束 / 窗口运动结束路径触发一次 scroll，届时自然补算。
    if (isBusy()) return;
    if (spyRafRef.current) return;
    spyRafRef.current = requestAnimationFrame(() => {
      spyRafRef.current = 0;
      const cur = parentRef.current;
      if (cur) updateActiveEntry(cur);
    });
  }, [updateActiveEntry]);


  const loadOlder = useCallback(async () => {
    const el = parentRef.current;
    if (!el || historySessionId == null || loadingOlder.current || !history.hasBefore) return;
    loadingOlder.current = true;
    lastOlderAtRef.current = performance.now();
    /* plan-630-2590：只有「用户已经离开底部」时才解除跟随。
     *
     * 原实现无条件 release()，会把跟随状态永久置 false（除 running 起跳 / 手动回底外无人恢复），
     * 于是 onScroll 里的 `!sticky.isFollowing()` 守卫从此恒真，任何 scroll 事件都能再次自动加载。
     * 跟随中说明用户在看最新内容，加载历史不该改变他的视图意图。 */
    if (!sticky.isFollowing()) sticky.release();
    try {
      const { items: messages, commit, current } = await olderMessages(historySessionId, historyThreadId);
      if (!current()) return;
      // 数据到达时才捕获锚点，等待期间用户继续滚动或新输出落地不应使旧锚点抢位。
      if (!sticky.isFollowing()) {
        const anchor = virtualizer.getVirtualItems().find((item) => item.end > el.scrollTop);
        if (anchor) {
          const top = el.getBoundingClientRect().top;
          const node = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]")).find((element) => element.getBoundingClientRect().bottom > top);
          prependAnchor.current = { key: anchor.key, offset: el.scrollTop - anchor.start,
            messageId: node?.dataset.messageId, messageOffset: node ? node.getBoundingClientRect().top - top : undefined };
        }
      }
      mergeHistoryIntoChat(historySessionId, messages, historyThreadId, new Set(), commit);
    }
    catch { prependAnchor.current = null; }
    finally { loadingOlder.current = false; }
  }, [historySessionId, historyThreadId, history.hasBefore, sticky, virtualizer]);

  /** plan-20261115-topload：接近顶部就自动加载更早的消息——自动加载的唯一入口。
   *
   * 为什么从 onScroll 里抽出来：原来只在 scroll 事件里判一次，以下情况会漏判，
   * 而判丢之后用户已经停在顶部、不再有 scroll 事件可等（必须来回滚几下才碰上第二次机会）：
   *   ① 命中时正处在 400ms 冷却期内（上一次加载刚发生）；
   *   ② 解除「贴底跟随」发生在另一条事件链上（惯性滚动、拖滚动条松手），当时 onScroll 已跑过；
   *   ③ 判定条件成立的那一刻根本没有 scroll 事件（滚动已到头）。
   * 现在：滚动事件、解除跟随、以及冷却到期三条路径都汇到这里；判定条件本身不变
   * （近顶 + 非跟随 + 400ms 冷却），因此不会退回 plan-630-2590 修掉的「自持加载回路」。 */
  /** 判断滚轮向上时是否被内嵌可滚动子容器（代码块 / 工具输出等）消费 */
  const innerCanScrollUp = useCallback((root: HTMLElement, target: EventTarget | null): boolean => {
    let node = target instanceof Element ? target : null;
    while (node && node !== root) {
      if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0.5) {
        const oy = getComputedStyle(node).overflowY;
        if (oy === "auto" || oy === "scroll" || oy === "overlay") return true;
      }
      node = node.parentElement;
    }
    return false;
  }, []);

  const maybeLoadOlder = useCallback(() => {
    const el = parentRef.current;
    if (!el || !positioned || !history.hasBefore || sticky.isFollowing() || spyLockRef.current != null) return;
    // plan-20261123-ux-fixes：改由 messageHistory 精确标记跳页断层（disjointBefore），
    // 修复旧逻辑拿 firstLoadedMsgId < history.before 判断时，被后端分页 page.context 中
    // 跨页 tool_call / 续跑系统消息永久误判成断层、导致往上滚动永不自动加载历史的问题。
    if (history.disjointBefore) return;
    const nearTopPx = historyThreadId == null ? Math.min(320, el.clientHeight * 0.35) : Math.min(200, el.clientHeight * 0.3);
    if (el.scrollTop >= nearTopPx) return;
    const wait = lastOlderAtRef.current + 400 - performance.now();
    if (wait > 0) {
      // 冷却期内命中：到点再判一次（用户可能已经停在这里，不会再产生 scroll 事件）
      window.clearTimeout(olderCheckTimerRef.current);
      olderCheckTimerRef.current = window.setTimeout(() => {
        olderCheckTimerRef.current = 0;
        olderCheckRef.current();
      }, wait + 16);
      return;
    }
    void loadOlder();
  }, [positioned, sticky, loadOlder, history.hasBefore, history.disjointBefore, historyThreadId]);
  olderCheckRef.current = maybeLoadOlder;

  useLayoutEffect(() => {
    const anchor = prependAnchor.current;
    if (!anchor) return;
    // plan-20261103-flow-blank：分页只恢复阅读锚点，不写虚拟容器高度。
    const item = virtualizer.measurementsCache.find((value) => value.key === anchor.key);
    const el = parentRef.current;
    if (item) {
      const target = item.start + anchor.offset;
      // 正常前插由虚拟器提前对齐。保留实际位置校正，避免冗余 scroll 再次触发布局。
      if (!el || Math.abs(el.scrollTop - target) > 0.5) virtualizer.scrollToOffset(target);
    }
    if (el && anchor.messageId && anchor.messageOffset != null) {
      const node = el.querySelector<HTMLElement>(`[data-message-id="${anchor.messageId}"]`);
      /* plan-630-2590：第二次校正按真实 DOM 补差值，但加亚像素阈值。
       *
       * 第一次 scrollToOffset 用的是虚拟器估算几何，第二次用真实 DOM 位置纠偏——
       * 这一步本身是必要的；问题在于它无条件写 scrollTop，而每次写入都会触发 onScroll，
       * 与 `shouldAdjustScrollPositionOnItemSizeChange` 的补偿抢同一段位移，一帧内先跳后拉。
       * 差值在半像素以内时说明第一次已经对齐，跳过写入即可断开这条无谓的写入链。 */
      if (node) {
        const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.messageOffset;
        if (Math.abs(delta) > 0.5) virtualizer.scrollToOffset(el.scrollTop + delta);
      }
    }
    prependAnchor.current = null;
  }, [entries, virtualizer, totalCount]);

  /** 滚动中显示滚动条 + scrollspy。跟随判定不在这里（由贴底内核按用户意图维护）。 */
  const onScroll = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    el.classList.add("is-scrolling");
    window.clearTimeout(scrollIdleTimerRef.current);
    scrollIdleTimerRef.current = window.setTimeout(() => {
      parentRef.current?.classList.remove("is-scrolling");
    }, 700);
    scheduleSpy();
    scheduleVisibleRefresh();
    if (visibleRef.current && !isBusy() && el.clientWidth > 0 && el.clientHeight > 0) {
      lastValidTop.current = el.scrollTop;
      captureReadingPosition.current();
    }
    /* plan-630-2590：接近顶部才自动加载更早的消息。
     *
     * 原实现用绝对阈值 `scrollTop < 400`：子代理面板视口本身不高（容器窄、头部还会周期性变高），
     * 400px 几乎覆盖整个视口，于是任何 scroll 事件都会触发加载；配合 prepend 后 scrollTop 仍可能落在
     * 阈值内，就形成自持回路（没滚轮却上下抖）。收紧为阈值取视口高度的 30% 且不超过 200px、
     * 400ms 冷却、只在用户不在底部时加载；plan-20261115-topload 只把这三条判定收进 maybeLoadOlder，
     * 让它在滚动之外（解除跟随 / 冷却到期）也能被复核。 */
    maybeLoadOlder();
  }, [scheduleSpy, scheduleVisibleRefresh, maybeLoadOlder]);
  return {
    fromVirtualLayout, setInnerRef, refreshVisibleIndexes, updateActiveEntry, scheduleSpy, loadOlder,
    innerCanScrollUp, maybeLoadOlder, onScroll,
  } as const;
}

export { useMessageFlowCoreHistory };
