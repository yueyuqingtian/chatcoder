import { useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { msgText } from "./timeline";
import { minimalMotion } from "../../../../frontend/src/core/motion";
import { useUiStore } from "../../store/ui";
import { updateFlowViewport } from "../../perf/flowViewport";
import {
    JUMP_ANIM_BASE_MS, JUMP_ANIM_MAX_DIST_PX, JUMP_ANIM_MAX_MS, JUMP_ANIM_MIN_PX, JUMP_HOLD_MS, JUMP_LOCK_TTL_MS,
    itemText, jumpEase, nodeToolText, type MessageFlowCoreProps,
  } from "./MessageFlow.shared";
import { useMessageFlowCoreRestoration } from "./MessageFlow.Restoration";

function useMessageFlowCoreNavigation(viewProps: MessageFlowCoreProps) {
  const fromRestoration = useMessageFlowCoreRestoration(viewProps);
  const { settleRafRef } = fromRestoration;
  const { refreshVisibleIndexes, updateActiveEntry, scheduleSpy } = fromRestoration.fromHistory;
  const {
    visible, historySessionId, historyThreadId, entries, running, forceBottomKey, sessionKey, search, parentRef, innerRef, sticky,
    requestGeometryCheck, searchOpen, setSearchOpen, searchInputRef, searchKeyword, cursor, spyLockRef,
    jumpTokenRef, jumpRafRef, jumpTtlRef, jumpCleanupRef, totalCount, positioned, setPositioned, virtualizer,
    sampleHeights,
  } = fromRestoration.fromHistory.fromVirtualLayout;

  // 布局提交后位置已由适配器写好，专用窗口在绘制前重新判断，不能依赖下一次滚动。
  // 结构变化由上面的恢复流程立即检查；普通滚动和流更新合帧，避免读写交错。
  useLayoutEffect(() => {
    if (visible) { updateFlowViewport(parentRef.current); requestGeometryCheck.current(); }
  }, [visible, positioned, totalCount, sessionKey]);

  /** plan-20261020-pts：尾项交给贴底内核观察——流式输出与异步卡片都在最后一条里长高，
   *  直接观察它可在同一帧完成贴底（只观察内容容器要晚一帧，新行会先露出半截再跳）。 */
  useLayoutEffect(() => {
    sticky.setTail(innerRef.current?.lastElementChild ?? null);
  });

  // plan-282-1444：切会话/卸载时取消首次定位轮询，避免对已换掉的内容继续补滚
  useEffect(() => () => { cancelAnimationFrame(settleRafRef.current); settleRafRef.current = 0; }, []);

  // 兜底：极端情况下（如首次填充未触发）不允许内容永久隐藏
  useEffect(() => {
    if (positioned) return;
    const t = window.setTimeout(() => setPositioned(true), 400);
    return () => window.clearTimeout(t);
  }, [positioned]);

  // plan-20261105-scroll-wake：后台任务恢复运行不能打断历史阅读，主动发送由 forceBottomKey 开启跟随。
  const prevRunningRef = useRef(running);
  useEffect(() => {
    if (running && !prevRunningRef.current) sticky.pin();
    prevRunningRef.current = running;
  }, [running, sticky]);

  // plan-20261101-performance：发消息只由 forceBottomKey 识别，向前补历史不能触发贴底。

  /* plan-20261020-pts：原「订阅流式缓冲长度 → 补滚」已移除。流式文本长在尾项里，
     由贴底内核对尾项的尺寸观察当帧贴底；在订阅回调里读写滚动位置反而发生在
     React 渲染新文本之前，读到的是旧高度。 */

  // v0.3.1: 内容整表替换（refreshMessages 等 REST 刷新/回滚/压缩）后同样贴底——
  // 依赖 entries 引用而非 length：REST 刷新常使 entries 重建但长度不变。不跟随时不打扰。
  useEffect(() => {
    sticky.pin();
  }, [entries, sticky]);

  // 本轮修复：强制贴底信号（"立即发送"后用户消息固定在时间线内，entries.length 不变，
  // 故由宿主下发信号保证"发送即滚到最新"）。
  const prevForceBottomRef = useRef(forceBottomKey);
  useEffect(() => {
    if (forceBottomKey === prevForceBottomRef.current) return;
    prevForceBottomRef.current = forceBottomKey;
    sticky.stick();
  }, [forceBottomKey, sticky]);

  /** 问题12: 内容/滚动变化后刷新 scrollspy 焦点，保证 JumpDots 自动跟随 */
  useEffect(() => {
    const el = parentRef.current;
    if (el) updateActiveEntry(el);
    sampleHeights();
    // plan-586-2374：条目集合变了，门控白名单随之失效，就地重建一次（低频）。
    refreshVisibleIndexes();
  }, [entries.length, updateActiveEntry, sampleHeights, refreshVisibleIndexes]);

  useEffect(() => {
    if (!positioned) return;
    sampleHeights();
    // plan-586-2374：首屏定位收敛后可见范围已稳定，重建门控白名单。
    refreshVisibleIndexes();
  }, [positioned, sampleHeights, refreshVisibleIndexes]);

  /* 本地命中：按**消息条数**计数，与远端 searchMessages 的口径一致。
   *
   *  旧实现按 turn/entry 计数：一个 turn 里出现 5 次关键词只算 1 处，而高亮是整条虚拟项内的
   *  全部出现都会亮——于是「计数说 1/3、屏幕上却有十几处黄色」，这是计数与高亮不一致的主因。
   *  每条命中同时记下所属条目下标与消息 id：下标用于虚拟列表定位，消息 id 让落点能对齐到
   *  **命中的那条消息**而不是整轮（一轮可能横跨几个视口）。工具行命中没有独立消息标记，
   *  messageId 记 null，退回对齐整条条目。 */
  const localMatches = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    // plan-20261216：带服务端历史的会话只消费远端结果。键入每个字不再同步遍历全部消息。
    if (!kw || historySessionId != null) return [] as Array<{ index: number; messageId: number | null }>;
    const result: Array<{ index: number; messageId: number | null }> = [];
    entries.forEach((entry, index) => {
      if (entry.kind !== "turn") {
        if (msgText(entry.msg.content).toLowerCase().includes(kw)) result.push({ index, messageId: entry.msg.id });
        return;
      }
      let toolHit = false;
      for (const item of entry.items) {
        if (item.kind === "tools") {
          // 同一 turn 的工具行合并算一条（工具名文本没有独立的消息 DOM 可对齐）
          if (!toolHit && item.nodes.some((node) => nodeToolText(node).toLowerCase().includes(kw))) {
            toolHit = true;
            result.push({ index, messageId: null });
          }
          continue;
        }
        if (itemText(item).toLowerCase().includes(kw)) {
          result.push({ index, messageId: "msg" in item ? item.msg.id : null });
        }
      }
    });
    return result;
  }, [entries, historySessionId, searchKeyword]);

  /** 搜索面板开启且有关键字时才对渲染层做命中标记（否则零开销） */
  const isSearching = searchOpen && searchKeyword.trim().length > 0;

  /** plan-156-619 S2：搜索入口按钮是否显示（默认关闭，可在「设置 → 常规」打开）。
   *  只隐藏**入口按钮**：Ctrl+F 仍然可用——关闭一个可视化入口不应连带夺走搜索能力。 */
  const configuredSearchEntry = useUiStore((s) => s.showMessageSearch);
  const searchEntryVisible = configuredSearchEntry || historyThreadId != null;

  /** plan-156-619 S2：Ctrl+F / Cmd+F 唤起搜索条。
   *  此前按钮 title 写着「Ctrl+F」但全项目没有绑定该快捷键（点按钮才能开），
   *  入口一旦按开关隐藏就彻底没有搜索入口，因此这里把快捷键补实。
   *  焦点在输入框里（发消息后焦点一直在输入框）也要生效：Electron 没有挂原生查找，
   *  Ctrl+F 在输入框内没有编辑含义，不能因为焦点在输入框就失效。 */
  useEffect(() => {
    if (!search || !visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key !== "f" && e.key !== "F") return;
      const focused = document.activeElement;
      const focusedFlow = focused?.closest(".message-flow-outer");
      if (focusedFlow && !focusedFlow.contains(parentRef.current)) return;
      const subPanel = focused?.closest(".subagent-panel");
      if (historyThreadId != null ? !focusedFlow && !subPanel : subPanel != null) return;
      e.preventDefault();
      setSearchOpen(true);
      // 搜索条已展开时输入框已挂载：直接交出焦点并全选；未展开时由输入框的 autoFocus 完成
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, search, historyThreadId]);

  /** plan-20261020-pts：主动跳到某条消息（搜索命中 / JumpDots / 任务卡定位）是用户意图，
   *  先解除跟随——否则下一次内容增长会把视图拉回底部，跳转白做。
   *
   *  plan-20261024-jumpfix：落点做像素级校正。scrollToIndex 的目标偏移来自尺寸缓存，
   *  目标之前未测量项按 estimateSize 累计，长会话里估算误差可达数百像素，会把落点向下
   *  推过目标 turn（现象：点倒数第二个刻度，视图落到倒数第一条用户消息处）。
   *  因此平滑滚动停稳后直接量目标项真实 DOM 位置收敛（与宽度还原的 correctAnchor 同思路）；
   *  收敛期间把 scrollspy 焦点锁定到目标项，用户一滚动即交还。 */
  /* messageId（可选）：命中消息 id。给了就按「命中的那条消息」而不是整条虚拟项对位——
   * 一轮里用户消息 + 思考 + 多次工具 + 回答可能占满几个视口，把整条 turn 居中时
   * 命中若在后半段，跳完仍在视口外（用户看到的就是「跳错位置」）。 */
  const jumpToIndex = useCallback((index: number, align: "start" | "center", messageId?: number | null) => {
    if (index < 0) return;
    sticky.release();

    // 上一轮跳转收尾（重入：连点两个刻度 / 搜索连跳）——动画与校正一并在 cleanup 里取消
    jumpCleanupRef.current?.();
    const cleanup = () => {
      spyLockRef.current = null;
      jumpTokenRef.current += 1; // 仍在排队的动画 / 校正帧按 token 失效
      if (jumpRafRef.current) {
        cancelAnimationFrame(jumpRafRef.current);
        jumpRafRef.current = 0;
      }
      window.clearTimeout(jumpTtlRef.current);
      jumpTtlRef.current = 0;
      window.removeEventListener("wheel", cleanup, true);
      window.removeEventListener("pointerdown", cleanup, true);
      window.removeEventListener("touchstart", cleanup, true);
      window.removeEventListener("keydown", cleanup, true);
      if (jumpCleanupRef.current === cleanup) jumpCleanupRef.current = null;
      // 锁定期间 scrollspy 不重算：解锁后刷新一次，避免高亮停在旧值
      scheduleSpy();
    };
    jumpCleanupRef.current = cleanup;
    // 用户接管判定：捕获阶段监听，任何滚轮/按下/触摸/按键都视为接管，立即交还控制
    window.addEventListener("wheel", cleanup, true);
    window.addEventListener("pointerdown", cleanup, true);
    window.addEventListener("touchstart", cleanup, true);
    window.addEventListener("keydown", cleanup, true);
    jumpTtlRef.current = window.setTimeout(cleanup, JUMP_LOCK_TTL_MS);
    spyLockRef.current = index;
    cursor.move(index);

    const token = jumpTokenRef.current;
    /** 落点守护截止时间：收敛后到此时间前持续盯住目标位置（防贴底/测量补偿推走） */
    const holdUntil = performance.now() + JUMP_HOLD_MS;
    let lastTop = -1;
    let stableFrames = 0;
    let fixRounds = 0;
    let mountRetries = 0;
    let elapsed = 0;
    /** 落点校正：等滚动停稳后按目标项真实 DOM 位置收敛（plan-20261024-jumpfix 原逻辑）。
     *  plan-549-2281（第13项）：它只在缓动动画**结束之后**才启动——两者都要写 scrollTop，
     *  同时写会互相覆盖，落点就又回到「估算位置」了。 */
    const correct = () => {
      if (token !== jumpTokenRef.current) return; // 新一轮跳转已接管
      if (spyLockRef.current === null || sticky.isFollowing()) { cleanup(); return; } // 用户接管 / 已恢复跟随
      const el = parentRef.current;
      if (!el) return;
      const node = el.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (!(node instanceof HTMLElement)) {
        // 目标项未挂载（还在虚拟窗外）：按缓存几何拉进视口，下帧再量（同 correctAnchor 的重试）
        if (mountRetries >= 4) { cleanup(); return; }
        mountRetries++;
        virtualizer.scrollToIndex(index, { align, behavior: "auto" });
        lastTop = -1;
        stableFrames = 0;
        elapsed = 0;
        jumpRafRef.current = requestAnimationFrame(correct);
        return;
      }
      elapsed++;
      if (el.scrollTop === lastTop) stableFrames++;
      else { stableFrames = 0; lastTop = el.scrollTop; }
      // 滚动还没停稳（测量补偿正在写 / 动画尾部）时先别校正：等连续两帧不变；
      // 约 750ms 仍未稳则直接校正兜底（写进去被覆盖会在下一轮再收敛）
      if (stableFrames < 2 && elapsed <= 45) {
        jumpRafRef.current = requestAnimationFrame(correct);
        return;
      }
      // 测量节点优先取命中的那条消息；取不到（未渲染 / 在折叠区里）再退回整条虚拟项
      const focus = (messageId != null ? node.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`) : null) ?? node;
      const cur = focus.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientTop;
      const want = align === "start" ? 0 : Math.max(0, (el.clientHeight - focus.offsetHeight) / 2);
      const delta = cur - want;
      if (Math.abs(delta) <= 2) {
        // 已对齐：守护窗口内继续盯（不写，只观察），到期交还控制
        if (performance.now() < holdUntil) {
          lastTop = el.scrollTop;
          jumpRafRef.current = requestAnimationFrame(correct);
          return;
        }
        cleanup();
        return;
      }
      // 守护期内的反复推走也要拉回，但给个上限避免与外部机制无休止互搏
      if (fixRounds >= 12) { cleanup(); return; }
      fixRounds++;
      const before = el.scrollTop;
      virtualizer.scrollToOffset(before + delta);
      // 写不进去 = 被 maxScroll / 顶部钳制：目标已尽可能对齐（钳制语义下完整可见），接受现状
      if (el.scrollTop === before) { cleanup(); return; }
      lastTop = -1;
      stableFrames = 0;
      jumpRafRef.current = requestAnimationFrame(correct);
    };

    /* plan-549-2281（第13项）：先缓动、再校正。
     * 目标偏移取自虚拟器尺寸缓存（getOffsetForIndex），只用来决定「往哪滚、滚多远」——
     * 它本来就不精确，精确落点交给动画结束后的 correct 收敛。
     * 近距离（一次微调）与超远距离（途中跨越大量未测量项，长动画只会更晃）直接瞬时到位，
     * 保持改动前的干脆手感。 */
    const el = parentRef.current;
    const target = virtualizer.getOffsetForIndex(index, align);
    const from = el ? el.scrollTop : 0;
    const to = target ? target[0] : null;
    const dist = to == null ? 0 : Math.abs(to - from);
    if (!el || to == null || minimalMotion() || dist < JUMP_ANIM_MIN_PX || dist > JUMP_ANIM_MAX_DIST_PX) {
      virtualizer.scrollToIndex(index, { align, behavior: "auto" });
      jumpRafRef.current = requestAnimationFrame(correct);
      return;
    }

    // plan-20261103-flow-blank：缓动只提交滚动目标，不覆盖适配器管理的容器高度。
    const duration = Math.min(JUMP_ANIM_MAX_MS, JUMP_ANIM_BASE_MS + dist * 0.12);
    const startedAt = performance.now();
    const animate = (now: number) => {
      if (token !== jumpTokenRef.current) return; // 新一轮跳转 / cleanup 已接管
      if (spyLockRef.current === null || sticky.isFollowing()) { cleanup(); return; }
      const box = parentRef.current;
      if (!box) { cleanup(); return; }
      const p = Math.min(1, (now - startedAt) / duration);
      virtualizer.scrollToOffset(from + (to - from) * jumpEase(p));
      if (p < 1) {
        jumpRafRef.current = requestAnimationFrame(animate);
        return;
      }
      jumpRafRef.current = requestAnimationFrame(correct);
    };
    jumpRafRef.current = requestAnimationFrame(animate);
  }, [sticky, virtualizer, scheduleSpy, totalCount]);
  return { fromRestoration, localMatches, isSearching, searchEntryVisible, jumpToIndex } as const;
}

export { useMessageFlowCoreNavigation };
