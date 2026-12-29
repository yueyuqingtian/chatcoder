import { createMessageLocations } from "../../../../frontend/src/core/messageLocations";
import { FindPort, FlowControlPort } from "../../plugins/TranscriptPorts";
import { useState, useEffect, useMemo, useRef, useCallback, useContext } from "react";
import { minimalMotion } from "../../../../frontend/src/core/motion";
import { firstNewReply, latestReplyId } from "../../../../frontend/src/core/readingActivity";
import { scopedLiveFeed } from "../../store/liveFeed";
import { ConvoScopeContext } from "./convoScope";
import { JumpDots } from "./JumpDots";
import type { JumpDotItem } from "./jumpDotsModel";
import { useUiStore } from "../../store/ui";
import { mergeHistoryIntoChat } from "../../store/chat";
import { aroundMessages, aroundTurnMessages } from "../../store/messageHistory";
import { api } from "../../api/client";
import { Empty } from "../ui";
import { FlowVisibilityContext } from "./useRunningTicker";
import { FlowViewportVisibility } from "../ui/ViewportBlock";
import { HighlightedItem, TimelineBody, entryAnchorKey, type MessageFlowCoreProps } from "./MessageFlow.shared";
import { useMessageFlowCoreNavigation } from "./MessageFlow.Navigation";

function MessageFlowCore(viewProps: MessageFlowCoreProps) {
  const en = useUiStore(s => s.language === "en");
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, retry] = useState(0);
  const fromNavigation = useMessageFlowCoreNavigation(viewProps);
  const { localMatches, isSearching, searchEntryVisible, jumpToIndex } = fromNavigation;
  const { setInnerRef, loadOlder, innerCanScrollUp, maybeLoadOlder, onScroll } = fromNavigation.fromRestoration.fromHistory;
  const {
    visible, historySessionId, historyThreadId, entries, loadedMessageIds, renderEntry, streamingNode,
    trailingNode, jumpDots, search, scrollTarget, clearScrollTarget, historyNotice, className, emptyText,
    parentRef, history, showScrollBottom, sticky, searchOpen, setSearchOpen, searchInputRef, searchKeyword,
    setSearchKeyword, activeMatchIndex, setActiveMatchIndex, remoteMatches, setRemoteMatches, remoteMore,
    setRemoteMore, remoteLoading, setRemoteLoading, searchController, pendingMatch, setPendingMatch, matchNonceRef,
    cursor, outline, setOutline, outlineRevision, setOutlineRevision, pendingJumpDot, setPendingJumpDot,
    loadingJumpMsgId, setLoadingJumpMsgId, hasStreaming, hasTrailing, totalCount, positioned, virtualizer,
  } = fromNavigation.fromRestoration.fromHistory.fromVirtualLayout;

  const locations = useMemo(() => createMessageLocations(entries), [entries]);
  /** 远端命中 → 消息流条目下标；命中消息不在已加载窗口时返回 -1。 */
  const indexOfRemoteMatch = useCallback((match: { id: number; turn_id: number | null } | null) => {
    if (!match) return -1;
    // plan-20261116-review-fixes：一个轮次可能只加载尾部，不能据此跳过命中消息的补拉。
    if (!loadedMessageIds.has(match.id)) return -1;
    return locations.find(match.id, match.turn_id);
  }, [locations, loadedMessageIds]);

  /* 本轮修复：本地分支**只在关键词变化时**回到第一处并跳转。
   * 旧实现依赖命中列表（entries 一变就重建），于是侧边对话「加载更早消息」前插历史、
   * 或流式追加新消息，都会把正在看的那一处打回开头并强制滚动。
   * entries 变化时改为按条目身份（anchor）把索引对回同一条命中，不打扰用户。 */
  const lastSearchKeywordRef = useRef("");
  const matchAnchorRef = useRef("");

  useEffect(() => {
    if (historySessionId != null) return;
    const kw = searchKeyword.trim().toLowerCase();
    if (!kw) { lastSearchKeywordRef.current = ""; matchAnchorRef.current = ""; return; }
    if (localMatches.length === 0) { matchAnchorRef.current = ""; return; }
    if (lastSearchKeywordRef.current !== kw) {
      lastSearchKeywordRef.current = kw;
      setActiveMatchIndex(0);
      matchAnchorRef.current = entryAnchorKey(entries[localMatches[0].index]);
      jumpToIndex(localMatches[0].index, "center", localMatches[0].messageId);
      return;
    }
    const anchor = matchAnchorRef.current;
    const current = localMatches[Math.min(activeMatchIndex, localMatches.length - 1)];
    if (!anchor || entryAnchorKey(entries[current.index]) === anchor) return;
    const restored = localMatches.findIndex((hit) => entryAnchorKey(entries[hit.index]) === anchor);
    if (restored >= 0) setActiveMatchIndex(restored);
    // activeMatchIndex 故意不进依赖：它变化不该重跑本 effect，否则每次跳转都要重新比对锚点
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localMatches, entries, searchKeyword, jumpToIndex, historySessionId]);

  useEffect(() => {
    // 每个查询都拥有独立结果集。防止前一查询正在补拉的条目覆盖当前位置。
    setPendingMatch(null);
    setRemoteMatches(old => old.length ? [] : old);
    setRemoteMore(false); setSearchFailed(false);
    if (historySessionId == null || !searchOpen || !searchKeyword.trim()) {
      setRemoteLoading(false); return;
    }
    const controller = new AbortController();
    searchController.current = controller;
    setRemoteLoading(true);
    const timer = window.setTimeout(() => {
      void api.searchMessages(historySessionId, searchKeyword.trim(), historyThreadId, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        // 服务端按 id 倒序（新→旧）返回，前端一律按**旧→新**入库：
        // 这样「下一处＝向下＝更新」在远端与本地两个分支里的含义才一致
        // （旧实现远端是倒序，输入关键词先跳到最底部最新一处，点「下一处」反而往上跳）。
        const ascending = [...result.items].reverse();
        setRemoteMatches(ascending); setRemoteMore(result.has_more); setActiveMatchIndex(0);
        setPendingMatch(ascending[0] ?? null);
      }).catch(() => { if (!controller.signal.aborted) setSearchFailed(true); })
        .finally(() => { if (!controller.signal.aborted) setRemoteLoading(false); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [historySessionId, historyThreadId, searchKeyword, searchOpen, searchAttempt]);

  useEffect(() => {
    if (!pendingMatch || historySessionId == null) return;
    const index = indexOfRemoteMatch(pendingMatch);
    // 命中已在已加载窗口里就直接定位。旧实现还要求 loaded（只有拉过窗口才置位），
    // 于是每点一次「上一处/下一处」都要先跑一次 around 窗口请求，跳转要等一个网络往返。
    if (index >= 0) { jumpToIndex(index, "center", pendingMatch.id); setPendingMatch(null); return; }
    // 拉过窗口仍找不到（消息已删除 / 不属于本会话）：清掉请求，计数处会显示「当前不在视图」
    if (pendingMatch.loaded) { setPendingMatch(null); return; }
    let cancelled = false;
    void aroundMessages(historySessionId, pendingMatch.id, historyThreadId, () => !cancelled).then((messages) => {
      if (!cancelled) {
        if (messages.length) mergeHistoryIntoChat(historySessionId, messages, historyThreadId);
        setPendingMatch(cur => cur === pendingMatch ? { ...cur, loaded: true } : cur);
      }
    }).catch(() => { if (!cancelled) setPendingMatch(null); });
    return () => { cancelled = true; };
  }, [pendingMatch, entries, historySessionId, historyThreadId, jumpToIndex, indexOfRemoteMatch]);

  const jumpMatch = (dir: 1 | -1) => {
    if (historySessionId != null) {
      if (!remoteMatches.length) return;
      /* 下一处 = dir +1 = 向下 = 更新的命中（remoteMatches 已按旧→新排序）。 */
      const next = ((Math.min(activeMatchIndex, remoteMatches.length - 1)) + dir + remoteMatches.length) % remoteMatches.length;
      setActiveMatchIndex(next);
      // 带自增序号下发：命中只有一条（或连点同一处）时内容相同，
      // 仅靠引用变化无法驱动定位 effect，这个序号保证每次点击都重新定位。
      setPendingMatch({ ...remoteMatches[next], nonce: ++matchNonceRef.current });
      return;
    }
    if (localMatches.length === 0) return;
    const next = ((Math.min(activeMatchIndex, localMatches.length - 1)) + dir + localMatches.length) % localMatches.length;
    setActiveMatchIndex(next);
    const hit = localMatches[next];
    matchAnchorRef.current = entryAnchorKey(entries[hit.index]);
    jumpToIndex(hit.index, "center", hit.messageId);
  };

  useEffect(() => {
    if (!scrollTarget) return;
    /* plan-549-2281（第7项）：定位链路此前是断的——
     *  ① 任务摘要面板写的是 { threadId }（点「定位到执行消息」传子代理 id），
     *     而这里只处理 turnId，threadId 分支从来没实现；
     *  ② 全库也没有任何地方把 scrollTarget 传进 MessageFlow（插件只注册 props={source:"main"}）。
     * 现在：threadId → turn 的解析在主消息流层完成（那里才有 subagentMeta），
     * 内核算通用，只认 turnId；但仍要**解析不到也清理**——否则目标一直挂在 store 里，
     * 下次进会话还会莫名跳一次。 */
    if (scrollTarget.turnId == null) {
      clearScrollTarget?.();
      return;
    }
    const idx = locations.find(null, scrollTarget.turnId);
    if (idx < 0 && historySessionId != null && scrollTarget.turnId != null) {
      let cancelled = false;
      void aroundTurnMessages(historySessionId, scrollTarget.turnId, historyThreadId, () => !cancelled).then((messages) => {
        if (cancelled) return;
        if (messages.length) mergeHistoryIntoChat(historySessionId, messages, historyThreadId);
        else clearScrollTarget?.();
      }).catch(() => { if (!cancelled) clearScrollTarget?.(); });
      return () => { cancelled = true; };
    }
    if (idx >= 0) jumpToIndex(idx, "start");
    clearScrollTarget?.();
  }, [scrollTarget, locations, jumpToIndex, clearScrollTarget, historySessionId, historyThreadId]);

  // plan-20261121-jumpdots-v2：全会话用户消息轻量大纲同步 + 未加载分页按需定位
  const maxLoadedUserMsgId = useMemo(() => {
    let maxId = 0;
    for (const entry of entries) {
      if (entry.kind !== "turn") continue;
      for (const it of entry.items) {
        if (it.kind !== "user") continue;
        const id = Number(it.msg.id) || 0;
        if (id > maxId && id < 1e12) maxId = id;
      }
    }
    return maxId;
  }, [entries]);

  const missingOutlineCount = useMemo(() => {
    if (!outline || history.before == null || !loadedMessageIds) return 0;
    let count = 0;
    for (const item of outline) {
      if (item.message_id >= history.before && !loadedMessageIds.has(item.message_id)) count++;
    }
    return count;
  }, [outline, history.before, loadedMessageIds]);

  const outlineFetchKeyRef = useRef("");
  const maxOutlineMsgId = outline && outline.length > 0 ? outline[outline.length - 1].message_id : 0;
  const needsOutlineFetch = outline == null
    || (history.revision >= 0 && outlineRevision != null && history.revision !== outlineRevision)
    || maxLoadedUserMsgId > maxOutlineMsgId
    || missingOutlineCount > 0;

  useEffect(() => {
    if (!jumpDots || historySessionId == null || !needsOutlineFetch) return;
    // 冷切换时等待第一页游标；避免空壳和已载入页面分别查一次同一份大纲。
    if (historyThreadId == null && history.revision < 0 && !maxLoadedUserMsgId) return;
    const reqKey = `${historySessionId}:${historyThreadId ?? "main"}:${history.revision}:${maxLoadedUserMsgId}:${missingOutlineCount}`;
    if (outlineFetchKeyRef.current === reqKey) return;
    outlineFetchKeyRef.current = reqKey;
    const controller = new AbortController();
    // 首屏始终可读。仅对临时网关错误延后补一次；权限、限流、永久错误沿用已载入的本地刻度。
    let retryTimer: number | undefined;
    let settled = false;
    const fetchOutline = (again: boolean) => {
      void api.sessionOutline(historySessionId, historyThreadId, controller.signal).then((res) => {
        if (controller.signal.aborted) return;
        settled = true;
        setOutline(res.items);
        setOutlineRevision(res.revision);
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const status = Number((error as { status?: number } | null)?.status);
        if (!again && [408, 502, 503, 504].includes(status)) {
          retryTimer = window.setTimeout(() => fetchOutline(true), 650);
        } else settled = true;
      });
    };
    fetchOutline(false);
    return () => {
      controller.abort();
      window.clearTimeout(retryTimer);
      if (!settled && outlineFetchKeyRef.current === reqKey) outlineFetchKeyRef.current = "";
    };
  }, [jumpDots, historySessionId, historyThreadId, needsOutlineFetch, history.revision, maxLoadedUserMsgId, missingOutlineCount]);

  useEffect(() => {
    if (!pendingJumpDot || historySessionId == null) return;
    const idx = locations.user(pendingJumpDot.messageId);
    if (idx >= 0) {
      jumpToIndex(idx, "start", pendingJumpDot.messageId);
      setPendingJumpDot(null);
      setLoadingJumpMsgId(null);
      return;
    }
    if (pendingJumpDot.loaded) {
      setPendingJumpDot(null);
      setLoadingJumpMsgId(null);
      return;
    }
    let cancelled = false;
    const req = pendingJumpDot.turnId != null
      ? aroundTurnMessages(historySessionId, pendingJumpDot.turnId, historyThreadId, () => !cancelled, pendingJumpDot.messageId)
      : aroundMessages(historySessionId, pendingJumpDot.messageId, historyThreadId, () => !cancelled);
    void req.then((messages) => {
      if (cancelled) return;
      if (messages.length) mergeHistoryIntoChat(historySessionId, messages, historyThreadId);
      setPendingJumpDot(cur => cur === pendingJumpDot ? { ...cur, loaded: true } : cur);
    }).catch(() => {
      if (!cancelled) {
        setPendingJumpDot(null);
        setLoadingJumpMsgId(null);
      }
    });
    return () => { cancelled = true; };
  }, [pendingJumpDot, locations, historySessionId, historyThreadId, jumpToIndex]);

  const handleJumpDot = useCallback((item: JumpDotItem) => {
    if (item.entryIndex >= 0) {
      setPendingJumpDot(null);
      setLoadingJumpMsgId(null);
      jumpToIndex(item.entryIndex, "start", item.messageId);
      return;
    }
    if (historySessionId == null) return;
    setLoadingJumpMsgId(item.messageId);
    setPendingJumpDot({ messageId: item.messageId, turnId: item.turnId });
  }, [historySessionId, jumpToIndex]);

  /* 当前高亮项：远端命中可能还没被拉进已加载窗口（返回 -1）。
   * 旧实现 -1 会让「当前项」永远匹配不上——一个高亮都不亮，计数却照旧显示。
   * 本地分支下 activeMatchIndex 越界时回退到最后一处命中，避免同样的「全不高亮」。 */
  const activeHighlightIndex = historySessionId == null
    ? (localMatches[activeMatchIndex]?.index ?? localMatches[localMatches.length - 1]?.index ?? -1)
    : indexOfRemoteMatch(remoteMatches[activeMatchIndex] ?? null);
  /** 计数口径：N 是**已找到的命中条数**（消息条数，不是文本出现次数）。 */
  const matchTotal = historySessionId != null ? remoteMatches.length : localMatches.length;
  function moreMatches() {
    if (remoteLoading || !remoteMore || !remoteMatches.length || historySessionId == null) return;
    const signal = searchController.current?.signal;
    if (!signal || signal.aborted) return;
    setSearchFailed(false);
    setRemoteLoading(true);
    void api.searchMessages(historySessionId, searchKeyword.trim(), historyThreadId, signal, remoteMatches[0].id)
      .then(result => {
        if (signal.aborted) return;
        // 新页按升序前插，游标仍指向原先那条命中；服务端有重叠时不重复计数。
        const known = new Set(remoteMatches.map(row => row.id));
        const older = [...result.items].reverse().filter(row => {
          if (known.has(row.id)) return false;
          known.add(row.id); return true;
        });
        setRemoteMatches(values => [...older, ...values]);
        setActiveMatchIndex(index => index + older.length);
        setRemoteMore(result.has_more && older.length > 0);
      })
      .catch(() => { if (!signal.aborted) setSearchFailed(true); })
      .finally(() => { if (!signal.aborted) setRemoteLoading(false); });
  }

  /** 当前序号：命中集合缩短（换关键词、前插结果没跟上）时钳进范围内，
   *  否则会显示「5/3」这种自相矛盾的数字。 */
  const matchOrdinal = matchTotal === 0 ? 0 : Math.min(activeMatchIndex, matchTotal - 1) + 1;
  /** 当前命中没落在已加载的消息里：序号失去意义，改显示总数并说明原因。 */
  const matchUnlocated = isSearching && matchTotal > 0 && activeHighlightIndex < 0;
  const matchCountTip = en
    ? (matchUnlocated ? `${matchTotal} matching messages. This message is not loaded.`
      : `Match ${matchOrdinal} of ${matchTotal}.`) + (remoteMore ? " Choose More results to load earlier matches." : "")
    : matchUnlocated
    ? `共 ${matchTotal} 条命中消息${remoteMore ? "，还有更早的未加载（可点「更多结果」）" : ""}；当前这条不在已加载的消息里`
    : `第 ${matchOrdinal} 条，共 ${matchTotal} 条命中消息${remoteMore ? "；还有更早的未加载（可点「更多结果」）" : ""}`;
  const startSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);
  const side = useContext(ConvoScopeContext);
  const watchReply = useCallback((mark: () => void) =>
    firstNewReply(scopedLiveFeed(side, historyThreadId), mark), [side, historyThreadId]);
  const scrollLatest = useCallback(() => {
    // 仅用户主动跳转时，才将即将卸载的按钮焦点交还本栏。
    parentRef.current?.focus({ preventScroll: true });
    sticky.stick(!minimalMotion());
  }, [sticky, parentRef]);
  const historyCommand = historySessionId != null && history.hasBefore ? {
    loading: !!history.loading, load: loadOlder,
    label: history.error ? (en ? "Retry loading history" : "重试加载历史")
      : (en ? "Load earlier messages" : "加载更早消息"),
  } : undefined;
  const finding = search && searchOpen;
  return (
    <FlowVisibilityContext.Provider value={visible}><FlowViewportVisibility.Provider value={visible}><div className={`message-flow-outer ${className || ""}`}>
      {/* plan-20261216：搜索和加载历史共享工具区域，搜索并不覆盖或禁用原历史命令。 */}
      {!finding && historyCommand && <div className="flow-history-control">
        <FlowControlPort kind="history" run={historyCommand.load} label={historyCommand.label} loading={historyCommand.loading} />
      </div>}
      {!finding && historyNotice != null && (
        <div className="flow-history-control" style={historyCommand ? { top: 40 } : undefined}>
          {historyNotice}
        </div>
      )}
      {/* plan-156-619 S2：入口按钮受「设置 → 常规 → 消息搜索按钮」控制；
          搜索条一旦打开则始终显示（否则 Ctrl+F 唤起后看不到输入框）。 */}
      {search && (searchOpen || searchEntryVisible) && (
        <div className="flow-search-toggle">
          {!searchOpen ? (
            <FlowControlPort kind="searchTrigger" run={startSearch} label={en ? "Search messages" : "搜索消息"} />
          ) : (
            <FindPort state={{
              en, history: historyCommand,
              text: searchKeyword, count: matchTotal, ordinal: matchOrdinal, outside: matchUnlocated,
              busy: remoteLoading, failed: searchFailed, tip: matchCountTip,
              more: remoteMore && historySessionId != null,
              change: setSearchKeyword, jump: jumpMatch,
              bind: input => { (searchInputRef as { current: HTMLInputElement | null }).current = input; },
              close: () => {
                setSearchOpen(false); setSearchKeyword("");
                parentRef.current?.focus({ preventScroll: true });
              },
              retry: () => remoteMore && remoteMatches.length ? moreMatches() : retry(value => value + 1),
              load: moreMatches,
            }} />
          )}
          {finding && historyNotice != null && <div className="tf-history-notice">{historyNotice}</div>}
        </div>
      )}

      {jumpDots && (
        <JumpDots
          entries={entries}
          outline={outline}
          cursor={cursor}
          loadingMessageId={loadingJumpMsgId}
          onJump={handleJumpDot}
        />
      )}

      {/* plan-282-1434（B6）：首次填充贴底完成前隐藏内容，避免看到"从顶部滚下来"的过程 */}
      <div
        ref={parentRef}
        tabIndex={0}
        aria-label={historyThreadId != null ? (en ? "Subagent messages" : "子代理消息流") : (en ? "Messages" : "消息流")}
        className={"message-flow" + (positioned || totalCount === 0 ? "" : " is-positioning")}
        onScroll={onScroll}
        onWheel={(e) => {
          cursor.release.current?.();
          // plan-20261123-ux-fixes：已在顶部（scrollTop=0）或当前已加载消息不足一屏时，
          // 向上滚轮不会产生 scroll 事件，需在 wheel 上主动触发历史加载。
          const el = parentRef.current;
          if (!el || e.deltaY >= 0 || !history.hasBefore) return;
          if (innerCanScrollUp(el, e.target)) return;
          const nearTopPx = historyThreadId == null ? Math.min(320, el.clientHeight * 0.35) : Math.min(200, el.clientHeight * 0.3);
          if (el.scrollTop > nearTopPx) return;
          if (sticky.isFollowing() && el.scrollHeight <= el.clientHeight + 2) sticky.release();
          maybeLoadOlder();
        }}
        onPointerDown={() => cursor.release.current?.()}
      >
        {totalCount === 0 ? (
          /* plan-621-2572：会话消息为空时补充温和的操作引导副标题 */
          <Empty
            size="lg"
            title={emptyText}
            desc={search ? (en ? "Enter a task below. Type @ to reference a project file or / to invoke a skill."
              : "在下方输入任务目标，或输入 @ 引用项目文件、/ 调用技能") : undefined}
          />
        ) : (
          // plan-282-1444：高度改由 `virtualizer.containerRef` 直接写（directDomUpdates），
          // 故 style 里**不得**再声明 height——否则两处写同一属性会互相抖动。
          <div
            ref={setInnerRef}
            className="message-flow-virtual-inner"
            style={{ position: "relative", width: "100%" }}
          >
            {virtualizer.getVirtualItems().map((item) => {
              // 槽位顺序：已落库 entries -> 流式段 -> 尾部卡片
              // （注入的用户消息已回归时间线，不再占用独立槽位——见 MessageFlowCoreProps.forceBottomKey）
              const streamStart = entries.length;
              const trailingStart = streamStart + (hasStreaming ? 1 : 0);
              const isStreamSlot = hasStreaming && item.index === streamStart;
              const isTrailingSlot = hasTrailing && item.index === trailingStart;
              const entry = entries[item.index];
              const active = isSearching && item.index === activeHighlightIndex;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="message-flow-virtual-item"
                  // plan-20261103-flow-blank：top 只由适配器写，React 再写会使 lastPositions 缓存与 DOM 分离。
                  style={{
                    position: "absolute",
                    left: 0,
                    width: "100%",
                  }}
                >
                  {/* plan-282-1421（第11项）：搜索命中高亮（包裹层做文本节点标记，
                      不侵入 Markdown 结构；当前命中项用更强的 is-active 配色）。 */}
                  {entry && !isStreamSlot && !isTrailingSlot
                    ? <TimelineBody entry={entry} index={item.index} render={renderEntry}
                        keyword={searchKeyword} active={active} />
                    : <HighlightedItem keyword={searchKeyword} active={active}>
                        {isStreamSlot ? streamingNode : isTrailingSlot ? trailingNode : null}
                      </HighlightedItem>}
                </div>
              );
            })}
          </div>
        )}
        {/* plan-156-619 S7：输入框上方的悬浮胶囊已下线（改由右上角综合工具卡承载），
            这里原先的 `.message-flow-capsule-space` 占位块一并移除——
            没有胶囊就不需要为它预留高度过渡的安全区。 */}
      </div>

      {showScrollBottom && (
        <FlowControlPort kind="latest" label={en ? "Jump to latest" : "回到底部"} run={scrollLatest}
          updatedLabel={en ? "New reply · Jump to latest" : "有新回复，回到底部"}
          replyId={latestReplyId(entries[entries.length - 1])} watchReply={watchReply} />
      )}
    </div></FlowViewportVisibility.Provider></FlowVisibilityContext.Provider>
  );
}

export { MessageFlowCore };
