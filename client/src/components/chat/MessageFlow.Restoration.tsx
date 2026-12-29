import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { observeTailBatch } from "../../perf/tailBatch";
import { isBusy } from "../../perf/bus";
import { registerReconcileTask, runReconcile, isReconcilePending, RECONCILE_ORDER } from "../../perf/reconcile";
import { updateFlowViewport, recordFlowDiagnostic, registerFlowInspector } from "../../perf/flowViewport";
import { alignMountedTail, captureReadingAnchor, findAnchorIndex, visibleFlowItems, refreshFlowMeasurements, saveFlowPosition } from "../../perf/flowGeometry";
import {
    FIRST_FRAME_SETTLE_MAX_FRAMES, FIRST_FRAME_SETTLE_MAX_MS, FLOW_READY_MAX_MS, FLOW_READY_QUIET_MS,
    type MessageFlowCoreProps,
  } from "./MessageFlow.shared";
import { useMessageFlowCoreHistory } from "./MessageFlow.History";

function useMessageFlowCoreRestoration(viewProps: MessageFlowCoreProps) {
  const fromHistory = useMessageFlowCoreHistory(viewProps);
  const { refreshVisibleIndexes } = fromHistory;
  const {
    visible, entries, sessionKey, onFlowReady, instanceId, parentRef, olderCheckTimerRef, scrollIdleTimerRef,
    sticky, widthAnchorRef, readingAnchorRef, visibleRef, layoutEpoch, requestGeometryCheck,
    captureReadingPosition, measurementDirty, settleOffsetRef, needsRestore, lastValidTop, restoreToken,
    restoreFrame, lastWidthRef, widthEpochRef, appliedWidthEpochRef, jumpCleanupRef, totalCount, positioned,
    setPositioned, settleRectRef, skippedDuringMotionRef, virtualizer,
  } = fromHistory.fromVirtualLayout;

  // 滚动条自动隐藏的延时器不能在组件卸载后继续回写 DOM。
  useEffect(() => () => {
    window.clearTimeout(scrollIdleTimerRef.current);
    window.clearTimeout(olderCheckTimerRef.current);
    parentRef.current?.classList.remove("is-scrolling", "is-scrollbar-hover");
    // plan-20261024-jumpfix：卸载时收尾跳转校正（取消帧、定时器与用户接管监听）
    jumpCleanupRef.current?.();
  }, []);

  /** v45: 滚动条显现的指针热区 = 消息流右侧的滚动条条带（宽 6px + 少量容差）。
   *  旧实现用 CSS :hover 把整个消息面板当作热区，导致"只要鼠标在面板内就显示滚动条"；
   *  这里改为按指针横坐标判定，只有真正移到滚动条上才显示。 */
  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const SCROLLBAR_BAND = 12; // 6px 滚动条 + 6px 容差，便于命中
    // P0-3（拖拽卡顿治理）：getBoundingClientRect 是强制同步布局读，此前每次 pointermove
    // 都执行一次——与拖拽期逐帧写入的宽度叠加，等于每帧多付一次全量重排。
    // 现在：① 运动期（拖拽 / 窗口缩放）直接跳过——此时指针被拖拽占用，热区无意义；
    // ② 静止期用 rAF 合并，一帧至多读一次。
    let raf = 0;
    let lastX = 0;
    let lastY = 0;
    const apply = () => {
      raf = 0;
      const rect = el.getBoundingClientRect();
      if (lastY < rect.top || lastY > rect.bottom) { el.classList.remove("is-scrollbar-hover"); return; }
      const nearRight = lastX >= rect.right - SCROLLBAR_BAND && lastX <= rect.right + 2;
      el.classList.toggle("is-scrollbar-hover", nearRight);
    };
    const onMove = (e: PointerEvent) => {
      if (isBusy()) return;
      lastX = e.clientX;
      lastY = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(apply);
    };
    const onLeave = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      el.classList.remove("is-scrollbar-hover");
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      el.classList.remove("is-scrollbar-hover");
    };
  }, []);

  /* plan-20261020-pts：原「内容高度 RO + 运动期记账、运动结束补滚 + 按距底距离同步跟随态」整段移除。
     跟随中的贴底由 StickyBottom 在视口 / 内容 / 尾项的尺寸观察里当帧完成（运动期同样贴底：
     ResizeObserver 回调发生在布局之后，此时读 scrollHeight 不会额外触发重排）；
     按距底距离同步跟随态正是「贴底被误判成离开底部」的来源，不再保留。 */

  /** plan-20261103-flow-blank：几何失效、重测、锚点还原只有这一条恢复路径。 */
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const ready = () => visibleRef.current && el.isConnected && el.clientWidth > 0 && el.clientHeight > 0;
    let disposed = false;
    let captureFrame = 0;
    const capture = () => {
      if (!ready() || sticky.isFollowing()) return;
      const anchor = captureReadingAnchor(el, virtualizer);
      if (anchor) { readingAnchorRef.current = anchor; widthAnchorRef.current = anchor; }
    };
    captureReadingPosition.current = () => {
      if (!captureFrame) captureFrame = requestAnimationFrame(() => { captureFrame = 0; capture(); });
    };
    const restore = () => {
      if (!ready() || !needsRestore.current) return;
      needsRestore.current = false;
      updateFlowViewport(el, true);
      if (sticky.isFollowing()) { sticky.pin(); return; }
      const anchor = widthAnchorRef.current ?? readingAnchorRef.current;
      if (!anchor) { virtualizer.scrollToOffset(lastValidTop.current); return; }
      const index = findAnchorIndex(virtualizer.options.count, virtualizer.options.getItemKey, anchor);
      const target = index >= 0 ? virtualizer.getOffsetForIndex(index, "start")?.[0] : undefined;
      virtualizer.scrollToOffset(target == null ? anchor.top : Math.max(0, target - anchor.offset));
      const token = ++restoreToken.current;
      cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = requestAnimationFrame(() => {
        restoreFrame.current = 0;
        if (disposed || token !== restoreToken.current || !ready() || sticky.isFollowing()) return;
        const nodes = Array.from(el.querySelectorAll<HTMLElement>(anchor.messageId ? "[data-message-id]" : ".message-flow-virtual-item"));
        const node = nodes.find((value) => anchor.messageId ? value.dataset.messageId === anchor.messageId
          : Number(value.dataset.index) === index);
        if (!node) return;
        const wanted = anchor.messageId && anchor.messageOffset != null ? anchor.messageOffset : anchor.offset;
        const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientTop - wanted;
        if (Math.abs(delta) > 1) virtualizer.scrollToOffset(el.scrollTop + delta);
        requestGeometryCheck.current();
      });
      widthAnchorRef.current = null;
    };
    const remeasure = () => {
      if (!ready()) return;
      if (!measurementDirty.current && appliedWidthEpochRef.current === widthEpochRef.current && !skippedDuringMotionRef.current.size) return;
      measurementDirty.current = false;
      needsRestore.current = true;
      appliedWidthEpochRef.current = widthEpochRef.current;
      skippedDuringMotionRef.current.clear();
      refreshFlowMeasurements(el, virtualizer);
      updateFlowViewport(el, true);
      refreshVisibleIndexes();
    };
    const start = () => {
      if (!ready()) return;
      restoreToken.current += 1;
      needsRestore.current = true;
      capture();
      lastWidthRef.current = el.clientWidth;
    };
    const interrupt = () => { restoreToken.current += 1; widthAnchorRef.current = null; needsRestore.current = false; };
    const onMotion = (event: Event) => {
      if ((event as CustomEvent<{ active?: boolean }>).detail?.active === false) runReconcile();
      else start();
    };
    const onResize = () => {
      if (!ready()) return;
      if (Math.abs(el.clientWidth - lastWidthRef.current) >= 1) {
        if (!widthAnchorRef.current) widthAnchorRef.current = readingAnchorRef.current;
        lastWidthRef.current = el.clientWidth;
        widthEpochRef.current += 1;
        measurementDirty.current = true;
        runReconcile();
      }
    };
    lastWidthRef.current = el.clientWidth;
    const offRect = registerReconcileTask(`mf-virtualizer-rect:${instanceId}`, RECONCILE_ORDER.virtualizerRect,
      "提交有效视口尺寸", () => { if (ready()) { settleRectRef.current?.(); settleOffsetRef.current?.(true); } });
    const offMeasure = registerReconcileTask(`mf-measure:${instanceId}`, RECONCILE_ORDER.widthInvalidate, "更新测量纪元", remeasure);
    const offAnchor = registerReconcileTask(`mf-scroll-anchor:${instanceId}`, RECONCILE_ORDER.scrollAnchor, "恢复阅读位置", restore);
    const offCheck = registerReconcileTask(`mf-coverage:${instanceId}`, 90, "检查可见内容", () => requestGeometryCheck.current());
    const observer = new ResizeObserver(onResize);
    observer.observe(el);
    window.addEventListener("chatcoder:panel-drag-start", start);
    window.addEventListener("chatcoder:pane-change-start", start);
    window.addEventListener("chatcoder:window-motion", onMotion);
    el.addEventListener("wheel", interrupt, { passive: true });
    el.addEventListener("pointerdown", interrupt, { passive: true });
    return () => {
      saveFlowPosition(sessionKey, { anchor: readingAnchorRef.current, top: lastValidTop.current, following: sticky.isFollowing() });
      disposed = true; captureReadingPosition.current = () => {};
      restoreToken.current += 1; cancelAnimationFrame(restoreFrame.current); cancelAnimationFrame(captureFrame);
      offRect(); offMeasure(); offAnchor(); offCheck(); observer.disconnect();
      window.removeEventListener("chatcoder:panel-drag-start", start);
      window.removeEventListener("chatcoder:pane-change-start", start);
      window.removeEventListener("chatcoder:window-motion", onMotion);
      el.removeEventListener("wheel", interrupt); el.removeEventListener("pointerdown", interrupt);
    };
  }, [virtualizer, instanceId, sticky, refreshVisibleIndexes, sessionKey]);

  /** 已做过"会话首次填充贴底"的会话标识（切换会话时重新进入首次填充分支） */
  const initSessionKeyRef = useRef<string | number | null>(null);
  /** plan-282-1444：首次定位的收敛轮询句柄（切会话/卸载时取消） */
  const settleRafRef = useRef(0);

  /** plan-20261103-flow-blank：首屏仅用公开定位和实际相交范围收敛，不伪造内部偏移。 */
  const initialStartedAt = useRef(0);
  useLayoutEffect(() => {
    const root = parentRef.current;
    if (!visible || !root || root.clientWidth <= 0 || root.clientHeight <= 0 || totalCount === 0) return;
    if (initSessionKeyRef.current === sessionKey) return;
    if (!initialStartedAt.current) initialStartedAt.current = performance.now();
    let frames = 0;
    const finish = () => { initSessionKeyRef.current = sessionKey; setPositioned(true); requestGeometryCheck.current(); };
    const settle = () => {
      settleRafRef.current = 0;
      if (!visibleRef.current || !root.isConnected || root.clientHeight <= 0) return;
      if (!sticky.isFollowing()) {
        if ((!needsRestore.current && visibleFlowItems(root).length > 0) || ++frames >= FIRST_FRAME_SETTLE_MAX_FRAMES
          || performance.now() - initialStartedAt.current >= FIRST_FRAME_SETTLE_MAX_MS) finish();
        else settleRafRef.current = requestAnimationFrame(settle);
        return;
      }
      virtualizer.scrollToIndex(totalCount - 1, { align: "end", behavior: "auto" });
      updateFlowViewport(root, true);
      const tail = visibleFlowItems(root).find((node) => Number(node.dataset.index) === totalCount - 1);
      const atBottom = root.scrollHeight - root.clientHeight - root.scrollTop <= 2;
      if ((tail && atBottom) || ++frames >= FIRST_FRAME_SETTLE_MAX_FRAMES
        || performance.now() - initialStartedAt.current >= FIRST_FRAME_SETTLE_MAX_MS) { finish(); return; }
      settleRafRef.current = requestAnimationFrame(settle);
    };
    settleRafRef.current = requestAnimationFrame(settle);
    return () => { cancelAnimationFrame(settleRafRef.current); settleRafRef.current = 0; };
  }, [sessionKey, totalCount, visible, layoutEpoch, virtualizer, sticky]);

  // 只在 Vue 静态正文成批补入后核对一次。窗口头部补行可能早于 positioned
  // 或晚于估高换代，订阅实际挂载而不是猜测 React 状态变动的先后次序。
  useLayoutEffect(() => {
    const root=parentRef.current;
    if(!root)return;
    return observeTailBatch(root,()=>{
      if (!visibleRef.current || isBusy() || !sticky.mayRebase()) return;
      if (alignMountedTail(root, virtualizer)) {
        sticky.pin();
        settleOffsetRef.current?.();
      }
    });
  }, [sessionKey, sticky, virtualizer]);

  /* plan-20261115-flow-subagent-ready：消息流「首帧就绪」信号（flowReady）。
   *
   * 为什么需要：未落位子代理卡的抑制条件原先只看 sessionLoading，而它只表示「请求未返回」——
   * 切会话的缓存命中路径（store/chat.ts: `set({ sessionLoading: false })`）直接把它置假，
   * 此时消息虽已恢复进 store，虚拟化首帧却还没渲染测量完，兜底槽位就先画到轮末
   * （视觉上是消息流最底部），等 spawn 条目 / 工作流卡到齐再跳回原位。
   *
   * 判定（全部复用既有首屏几何路径，不新建第二套监测）：
   *  ① positioned——上面那条首帧效应的结论（尾项已挂载并贴底，或已达其兜底上限）；
   *  ② 可见窗口内每个虚拟项都已有实测尺寸（虚拟器自己的 itemSizeCache 命中；
   *     只剩估高说明这一帧还没测完）；
   *  ③ 再过 FLOW_READY_QUIET_MS 静默窗口，期间 entries 未变化——切会话后的 REST 合并
   *     （refreshAndMergeMessages / loadSessionSubagents 补回的 spawn 条目、工作流卡）
   *     在这个窗口内到齐，兜底槽位才不会先占位再搬家。
   * 超过 FLOW_READY_MAX_MS 一律放行（见常量注释：宁可先揭示，不允许卡片被永久隐藏）。
   * 就绪后本会话保持真值（流式增长不再回退），仅在会话重建与列表清空时清零。 */
  const [flowReady, setFlowReady] = useState(false);
  const flowReadyRef = useRef(false);
  /** 就绪判定的计时基准：随实例固定，不因 entries 变化重置（否则运行中流式会无限推后） */
  const [flowReadyBaseMs] = useState(() => performance.now());

  const visibleItemsMeasured = useCallback(() => {
    const range = virtualizer.range;
    if (!range) return false;
    const last = Math.min(range.endIndex, virtualizer.options.count - 1);
    if (last < 0) return false;
    for (let index = Math.max(0, range.startIndex); index <= last; index++) {
      if (!virtualizer.itemSizeCache.has(virtualizer.options.getItemKey(index))) return false;
    }
    return true;
  }, [virtualizer]);

  useEffect(() => {
    if (flowReadyRef.current || !positioned || totalCount === 0) return;
    let cancelled = false;
    let raf = 0;
    let timer = 0;
    const promote = () => {
      if (cancelled) return;
      flowReadyRef.current = true;
      setFlowReady(true);
    };
    const settle = () => {
      raf = 0;
      if (cancelled) return;
      const measured = visibleItemsMeasured();
      if (!measured && performance.now() - flowReadyBaseMs < FLOW_READY_MAX_MS) {
        raf = requestAnimationFrame(settle);
        return;
      }
      // 测量落定：留一个静默窗口（entries 变化会 cleanup 掉本计时并把窗口推后）
      timer = window.setTimeout(promote, measured ? FLOW_READY_QUIET_MS : 0);
    };
    raf = requestAnimationFrame(settle);
    return () => { cancelled = true; cancelAnimationFrame(raf); window.clearTimeout(timer); };
  }, [positioned, totalCount, entries, layoutEpoch, visibleItemsMeasured, flowReadyBaseMs]);

  /* plan-20261115-flow-subagent-ready：列表清空（切会话后内容未到 / 会话被清空）必须清零，
     并让上面那条首帧效应重新走一遍——否则复用同一实例的下一次内容到达会在「未就绪的首帧」
     就放行兜底槽位，正是这次要修的场景。 */
  useEffect(() => {
    if (totalCount > 0) return;
    flowReadyRef.current = false;
    setFlowReady(false);
    initSessionKeyRef.current = null;
  }, [totalCount]);

  /* plan-20261115-flow-subagent-ready：只在上报值真正变化时通知宿主，避免父层无谓重渲染。 */
  const onFlowReadyRef = useRef(onFlowReady);
  onFlowReadyRef.current = onFlowReady;
  useEffect(() => { onFlowReadyRef.current?.(flowReady); }, [flowReady]);

  const recoveryCycle = useRef({ id: 0, outer: false, inner: false });
  const previousVisible = useRef(false);
  useLayoutEffect(() => {
    recoveryCycle.current = { id: recoveryCycle.current.id + 1, outer: false, inner: false };
    const root = parentRef.current;
    if (!visible) {
      previousVisible.current = false;
      restoreToken.current += 1; cancelAnimationFrame(restoreFrame.current);
      return;
    }
    if (root && root.clientWidth > 0 && root.clientHeight > 0) {
      if (!previousVisible.current) {
        previousVisible.current = true;
        measurementDirty.current = true; needsRestore.current = true;
        widthAnchorRef.current = readingAnchorRef.current;
        runReconcile();
      }
      updateFlowViewport(root, true);
      requestGeometryCheck.current();
    }
  }, [visible, entries, totalCount, layoutEpoch]);

  useEffect(() => {
    let frame = 0;
    let disposed = false;
    const offInspector = registerFlowInspector(instanceId, () => {
      const root = parentRef.current;
      return { session: sessionKey, visible: visibleRef.current, epoch: recoveryCycle.current.id,
        width: root?.clientWidth ?? 0, height: root?.clientHeight ?? 0, top: root?.scrollTop ?? 0,
        modelOffset: virtualizer.scrollOffset, total: virtualizer.getTotalSize(),
        items: virtualizer.getVirtualItems().map((item) => {
          const element = virtualizer.elementsCache.get(item.key);
          const rect = element?.getBoundingClientRect();
          return { index: item.index, start: item.start, size: item.size, domTop: rect?.top ?? null, domHeight: rect?.height ?? null };
        }) };
    });
    const schedule = () => { if (!disposed && !frame) frame = requestAnimationFrame(check); };
    const check = () => {
      frame = 0;
      const root = parentRef.current;
      if (!visibleRef.current || !positioned || !root || !root.isConnected || root.clientWidth <= 0
        || root.clientHeight <= 0 || totalCount === 0 || isBusy() || isReconcilePending()) return;
      settleOffsetRef.current?.();
      updateFlowViewport(root, true);
      const items = visibleFlowItems(root);
      const cycle = recoveryCycle.current;
      const snapshot = (cause: "outer" | "inner", outcome: "repair" | "unresolved") => recordFlowDiagnostic({
        session: sessionKey, epoch: cycle.id, cause, outcome, count: totalCount,
        width: root.clientWidth, height: root.clientHeight, top: root.scrollTop,
        modelOffset: virtualizer.scrollOffset, range: virtualizer.range ? { ...virtualizer.range } : null,
        mountedItems: root.querySelectorAll(".message-flow-virtual-item").length,
        mountedWindows: root.querySelectorAll("[data-flow-window][data-mounted]").length });
      if (!items.length) {
        if (cycle.outer) { snapshot("outer", "unresolved"); return; }
        cycle.outer = true; snapshot("outer", "repair");
        const anchor = readingAnchorRef.current;
        refreshFlowMeasurements(root, virtualizer);
        if (sticky.isFollowing()) virtualizer.scrollToIndex(totalCount - 1, { align: "end" });
        else if (anchor) {
          const index = findAnchorIndex(totalCount, virtualizer.options.getItemKey, anchor);
          const offset = index >= 0 ? virtualizer.getOffsetForIndex(index, "start")?.[0] : undefined;
          virtualizer.scrollToOffset(offset == null ? anchor.top : Math.max(0, offset - anchor.offset));
        } else virtualizer.scrollToOffset(lastValidTop.current);
        schedule();
        return;
      }
      const viewport = root.getBoundingClientRect();
      const missing = Array.from(root.querySelectorAll<HTMLElement>("[data-flow-window]:not([data-mounted])")).some((node) => {
        const rect = node.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
      });
      if (missing) {
        if (cycle.inner) { snapshot("inner", "unresolved"); return; }
        cycle.inner = true; snapshot("inner", "repair");
        updateFlowViewport(root, true); schedule();
      }
    };
    requestGeometryCheck.current = schedule;
    const wake = () => {
      if (document.visibilityState === "hidden" || !visibleRef.current) return;
      recoveryCycle.current = { id: recoveryCycle.current.id + 1, outer: false, inner: false };
      measurementDirty.current = true; needsRestore.current = true;
      widthAnchorRef.current = readingAnchorRef.current; runReconcile();
    };
    window.addEventListener("focus", wake); document.addEventListener("visibilitychange", wake);
    window.addEventListener("chatcoder:workspace-restored", wake);
    schedule();
    return () => {
      disposed = true; requestGeometryCheck.current = () => {};
      offInspector();
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("focus", wake); document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("chatcoder:workspace-restored", wake);
    };
  }, [sessionKey, totalCount, positioned, virtualizer, sticky, instanceId]);
  return { fromHistory, settleRafRef } as const;
}

export { useMessageFlowCoreRestoration };
