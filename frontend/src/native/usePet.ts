/**
 * plan-pet-realtime-1：新版桌宠窗口核心状态与交互控制器。
 *
 * 根因修复摘要：
 *  ① 会话级 WebSocket（/ws/sessions/{primaryId}）常驻连接当前主任务，不再绑在展开面板（selected && show）上；
 *  ② 实时消费 thinking.delta / token.delta / tool.call / tool.result / session.live 并 150ms 合帧刷新到浮窗；
 *  ③ 完整复刻老版悬停与保持期模型：分离 petHover / blocksHover，保持期（面板/菜单/拖拽/调序）恒可交互，
 *     光标离窗自动收起菜单/面板防止透明区域挡点击；
 *  ④ 严格保留精确 cancelTurn(turnId, sessionId) 安全语义，禁止传 null 或查最新轮。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, shallowReactive, watch, type Ref } from "vue";
import type { petApi, PetPref } from "../../../client/src/pet/petApi";
import type { PetState } from "../../../client/src/pet/petAnim";
import { LiveActivityTracker, type LiveItem } from "./petLive";
import {
  PetCardStore,
  cardStopKey,
  cardStopTarget,
  computeAggregate,
  type RecentDone,
  type SnapshotSession,
  type StopNote,
  type TaskCard,
} from "./petCards";
import { petGlobalWs, petSessionWs, type PetServerEvent } from "./petWs";
import { useSprite } from "./petSprite";
import "../../../client/src/pet/pet.css";

const PET_HIT_PAD = 10;
const LIVE_FLUSH_MS = 150;
const CARDS_FLUSH_FOCUSED_MS = 100;
const CARDS_FLUSH_IDLE_MS = 250;
const SNAPSHOT_INTERVAL_MS = 60000;
const SWEEP_IDLE_MS = 30000;
const HEARTBEAT_MS = 1000;
const RECONCILE_MS = 100;
const HOLD_RECONCILE_MS = 350;
const CELEBRATE_MS = 6000;
const WAVING_MS = 5000;
const FAILED_PULSE_MS = 4500;

function insideWindow(p: { x: number; y: number }): boolean {
  return p.x >= -2 && p.y >= -2 && p.x <= window.innerWidth + 2 && p.y <= window.innerHeight + 2;
}

function inRectOf(el: Element | null | undefined, x: number, y: number, pad = 0): boolean {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return false;
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
}

export function usePet(bridge: NonNullable<ReturnType<typeof petApi>>, canvas: Ref<HTMLCanvasElement | null>) {
  const pref = shallowRef<PetPref>();
  const cards = shallowRef<TaskCard[]>([]);
  const recent = shallowRef<RecentDone[]>([]);
  const primaryLive = shallowRef<LiveItem[]>([]);
  const stopNotes = shallowReactive(new Map<string, StopNote>());

  const selected = ref<number | null>(null);
  const show = ref(false);
  const menu = ref(false);
  const petHover = ref(false);
  const blocksHover = ref(false);
  const drag = ref(false);
  const reordering = ref(false);
  const menuAt = ref<{ x: number; y: number }>({ x: 0, y: 0 });
  const status = ref("");
  const petName = ref("桌宠");
  const dir = ref<"left" | "right" | null>(null);
  const pulse = ref<PetState>();
  const celebrate = ref(false);
  const waving = ref(false);
  const stopping = ref<number>();
  const mainFocused = ref(true);
  const isDark = ref(matchMedia("(prefers-color-scheme: dark)").matches);
  const now = ref(Date.now());
  const frozenBlockCount = ref(0);

  let closed = false;
  let port = 0;
  let interactive = false;
  let checking = false;
  let snapshotEpoch = 0;
  let taskEpoch = 0;
  let syncDebounce = 0;
  let pulseTimer = 0;
  let celebrateTimer = 0;
  let waveTimer = 0;
  let liveTimer = 0;
  let cardsTimer = 0;
  let refreshTimer = 0;
  let idleSweepTimer = 0;
  let heartbeatTimer = 0;
  let hoverTimer = 0;
  let nowTimer = 0;
  let titleRetryTimer = 0;
  let titleRetryRound = 0;
  const pendingTitles = new Set<number>();
  let prevActiveCount = 0;
  let lastWatchedSession = 0;
  const dispose: Array<() => void> = [];

  const liveTracker = new LiveActivityTracker();
  const store = new PetCardStore({}, {
    requestSnapshot: () => scheduleSync(),
    requestMissingTitle: (sid) => requestTitle(sid),
  });

  const orderList = computed(() => pref.value?.blockOrder ?? []);
  const activeCards = computed(() => cards.value.filter((c) => c.status !== "failed"));
  const primaryId = computed<number | null>(() => activeCards.value[0]?.sessionId ?? null);
  const aggregate = computed(() => computeAggregate(cards.value));
  const activeAggregate = computed(() => computeAggregate(activeCards.value));
  const scale = computed(() => Math.min(2, Math.max(0.6, pref.value?.scale || 1)));
  const floatCollapsed = computed(() => pref.value?.floatCollapsed === true);
  const maxBlocks = computed(() => Math.max(1, Math.min(5, pref.value?.maxCapsuleRows || 3)));

  const blockCountRaw = computed(() => {
    if (drag.value || show.value) return 0;
    if (pref.value?.showCapsule === false) return 0;
    if (activeCards.value.length === 0) return 0;
    if (floatCollapsed.value) {
      if (blocksHover.value) return Math.min(activeCards.value.length, maxBlocks.value);
      return petHover.value ? 1 : 0;
    }
    return blocksHover.value ? Math.min(activeCards.value.length, maxBlocks.value) : 1;
  });

  watch([blockCountRaw, reordering], ([count, isReordering]) => {
    if (!isReordering) frozenBlockCount.value = count;
  }, { immediate: true });

  const blockCount = computed(() => reordering.value ? frozenBlockCount.value : blockCountRaw.value);
  const showBlocks = computed(() => blockCount.value > 0);
  const maxShown = computed(() => {
    const cap = Math.max(1, Math.floor((466 - 104 * scale.value) / 68));
    return Math.min(blockCount.value, cap);
  });

  const state = computed<PetState>(() =>
    dir.value
      ? (`running-${dir.value}` as PetState)
      : celebrate.value
        ? "jumping"
        : waving.value
          ? "waving"
          : pulse.value
            ?? (activeAggregate.value.status === "waiting"
              ? "waiting"
              : activeAggregate.value.status === "running"
                ? "running"
                : show.value
                  ? "review"
                  : "idle")
  );
  const { failed, load } = useSprite(state, canvas);

  const media = matchMedia("(prefers-color-scheme: dark)");
  const applyTheme = () => {
    isDark.value = media.matches;
    document.documentElement.dataset.theme = media.matches ? "dark" : "light";
  };
  applyTheme();
  media.addEventListener("change", applyTheme);

  function commitCards() {
    if (!store.consumeDirty()) return;
    const nextCards = store.view(orderList.value);
    cards.value = nextCards;
    recent.value = store.recent.slice();

    // 同步 stopNotes（移除已不存在卡片的旧回执）
    const aliveKeys = new Set(nextCards.map(cardStopKey));
    for (const k of [...stopNotes.keys()]) {
      if (!aliveKeys.has(k)) stopNotes.delete(k);
    }

    // 全部运行任务完成庆祝与未聚焦提醒
    const activeCount = nextCards.filter((c) => c.status !== "failed").length;
    if (prevActiveCount > 0 && activeCount === 0 && !nextCards.some((c) => c.status === "failed")) {
      celebrate.value = true;
      clearTimeout(celebrateTimer);
      celebrateTimer = window.setTimeout(() => { celebrate.value = false; }, CELEBRATE_MS);
      if (!mainFocused.value) {
        waving.value = true;
        clearTimeout(waveTimer);
        waveTimer = window.setTimeout(() => { waving.value = false; }, WAVING_MS);
      }
    }
    prevActiveCount = activeCount;
    if (selected.value != null && !nextCards.some((c) => c.sessionId === selected.value)) {
      selected.value = null;
    }
  }

  function transient(value: PetState, ms = FAILED_PULSE_MS) {
    pulse.value = value;
    clearTimeout(pulseTimer);
    pulseTimer = window.setTimeout(() => { pulse.value = undefined; }, ms);
  }

  function scheduleSync(delay = 180) {
    if (closed || syncDebounce) return;
    syncDebounce = window.setTimeout(() => {
      syncDebounce = 0;
      void sync();
    }, delay);
  }

  function requestTitle(sid: number) {
    if (sid > 0) pendingTitles.add(sid);
    if (titleRetryTimer || closed) return;
    const prune = () => {
      for (const id of [...pendingTitles]) {
        if (store.titles.has(id)) pendingTitles.delete(id);
      }
    };
    const run = () => {
      titleRetryTimer = 0;
      prune();
      if (!pendingTitles.size) { titleRetryRound = 0; return; }
      if (titleRetryRound >= 5) { pendingTitles.clear(); titleRetryRound = 0; return; }
      void sync().finally(() => {
        prune();
        if (!pendingTitles.size || closed) { titleRetryRound = 0; return; }
        titleRetryRound++;
        titleRetryTimer = window.setTimeout(run, Math.min(600 * 2 ** titleRetryRound, 8000));
      });
    };
    titleRetryTimer = window.setTimeout(run, 600);
  }

  async function sync() {
    const token = ++snapshotEpoch;
    try {
      const list = await bridge.snapshot();
      if (closed || token !== snapshotEpoch) return;
      if (!Array.isArray(list)) throw Error();
      store.applySnapshot(list as SnapshotSession[]);
      commitCards();
      if (status.value === "暂时无法获取任务" || status.value === "桌宠加载失败") status.value = "";
    } catch {
      if (!closed && token === snapshotEpoch) status.value = "暂时无法获取任务";
    }
  }

  async function loadStepsFor(sessionId: number) {
    const card = store.map.get(sessionId);
    if (!card || card.stepsSource === "todo") return;
    const token = ++taskEpoch;
    try {
      const rows = await bridge.tasks(sessionId);
      if (closed || token !== taskEpoch || !Array.isArray(rows)) return;
      store.applyEngineSteps(sessionId, rows);
      commitCards();
    } catch {
      /* 按需步骤补拉失败不影响浮窗主流程 */
    }
  }

  function handleGlobalEvent(ev: PetServerEvent) {
    if (ev.event === "turn.failed" || ev.event === "session.failed") transient("failed");
    else if (ev.event === "approval.request") transient("waiting", 2500);
    store.handleEvent(ev);
    if (ev.event === "todo.updated" || ev.event === "tool.call" || ev.event === "tool.result") {
      commitCards();
    }
  }

  function handleSessionEvent(ev: PetServerEvent) {
    if (ev.event === "__pet_session_reconnected") {
      scheduleSync(0);
      return;
    }
    if (liveTracker.handle(ev)) {
      // session.live 与 tool.call/result 立即合帧刷新，流式 delta 由 150ms 定时器节流提交
      if (ev.event === "session.live" || ev.event === "tool.call" || ev.event === "tool.result" || ev.event === "turn.started") {
        const next = liveTracker.consume();
        if (next) primaryLive.value = next;
      }
    }
  }

  // 会话级 WebSocket 常驻监听主任务：不再绑在展开面板上
  watch(primaryId, (sid) => {
    if (sid === lastWatchedSession) return;
    lastWatchedSession = sid ?? 0;
    liveTracker.reset();
    primaryLive.value = [];
    if (sid && port) {
      petSessionWs.watch(sid, port);
    } else {
      petSessionWs.disconnect();
    }
  }, { immediate: true });

  watch(orderList, () => {
    store.markDirty();
    commitCards();
  });

  watch(show, (isOpen) => {
    if (isOpen && selected.value == null && cards.value.length > 0) {
      selected.value = activeCards.value[0]?.sessionId ?? cards.value[0].sessionId;
    }
  });

  watch([selected, show], ([sid, isOpen]) => {
    if (isOpen && sid != null) void loadStepsFor(sid);
  });

  function restartCardsTimer() {
    clearInterval(cardsTimer);
    const ms = show.value || blocksHover.value ? CARDS_FLUSH_FOCUSED_MS : CARDS_FLUSH_IDLE_MS;
    cardsTimer = window.setInterval(commitCards, ms);
  }
  watch([show, blocksHover], restartCardsTimer);

  // 仅在有卡片或面板展开时开启秒级时钟
  watch([() => cards.value.length > 0, show], ([active, isOpen]) => {
    clearInterval(nowTimer);
    nowTimer = 0;
    if (active || isOpen) {
      now.value = Date.now();
      nowTimer = window.setInterval(() => { now.value = Date.now(); }, 1000);
    }
  }, { immediate: true });

  function syncInteractive(force?: boolean) {
    const hold = show.value || menu.value || drag.value || reordering.value;
    const ready = !!(force || hold || petHover.value || blocksHover.value);
    if (ready !== interactive) {
      interactive = ready;
      void bridge.setInteractive(ready).catch(() => {});
    }
  }

  function clearHover() {
    petHover.value = false;
    blocksHover.value = false;
    syncInteractive(false);
  }

  function syncAt(x: number, y: number, buttons?: number) {
    if (drag.value && buttons === 0) { end(false); return; }
    if (!insideWindow({ x, y })) {
      clearHover();
      return;
    }
    if (show.value || menu.value || drag.value || reordering.value) {
      syncInteractive(true);
      return;
    }
    const overPet = inRectOf(document.querySelector(".pet-anchor"), x, y, PET_HIT_PAD)
      || inRectOf(document.querySelector(".pet-resize"), x, y, 6)
      || inRectOf(document.querySelector(".pet-handle"), x, y, 6)
      || inRectOf(document.querySelector(".pet-badge"), x, y, 2);
    const blocksEl = document.querySelector(".pet-blocks-wrap") as HTMLElement | null;
    const overBlocks = !!(blocksEl && blocksEl.offsetHeight > 0 && inRectOf(blocksEl, x, y, 4));
    petHover.value = overPet;
    blocksHover.value = overBlocks;
    syncInteractive(overPet || overBlocks);
  }

  watch([show, menu, drag, reordering], ([isOpen, hasMenu, isDrag, isReorder]) => {
    const held = isOpen || hasMenu || isDrag || isReorder;
    if (held) {
      // 无条件重申可交互态（主进程唤醒/重放可能已改写底层穿透）
      interactive = true;
      void bridge.setInteractive(true).catch(() => {});
    } else {
      syncInteractive();
    }
  });

  function focus(id: number) {
    menu.value = false;
    show.value = false;
    void bridge.focusSession(id);
  }

  function togglePanel() {
    menu.value = false;
    show.value = !show.value;
    if (show.value) {
      selected.value ??= activeCards.value[0]?.sessionId ?? cards.value[0]?.sessionId ?? null;
      transient("jumping", 1000);
    }
  }

  function target(card: TaskCard): number | undefined {
    return cardStopTarget(card);
  }

  function stopKey(card: TaskCard): string {
    return cardStopKey(card);
  }

  function noteFor(card: TaskCard): StopNote | undefined {
    return stopNotes.get(stopKey(card));
  }

  function blocked(card: TaskCard): boolean {
    return !!stopping.value || !target(card) || !!noteFor(card)?.accepted;
  }

  async function stop(card: TaskCard) {
    const sid = card.sessionId;
    const tid = target(card);
    // 严格安全语义：只向 IPC 提交卡片渲染时绑定的精确 sessionId 与 runningTurnId
    if (closed || blocked(card) || !tid) return;
    stopping.value = sid;
    status.value = "";
    const stillSame = () => !closed && store.map.has(sid) && cardStopTarget(store.map.get(sid)!) === tid;
    try {
      const res = await bridge.cancelTurn(tid, sid) as { ok?: boolean; sessionId?: number; turnId?: number };
      if (!stillSame()) return;
      const accepted = res?.ok === true && res.sessionId === sid && res.turnId === tid;
      if (accepted) store.releaseSnapshotGuard(sid, tid);
      stopNotes.set(stopKey(card), { accepted, text: accepted ? "等待停止" : "停止未确认，请核对" });
    } catch {
      if (stillSame()) stopNotes.set(stopKey(card), { accepted: false, text: "停止未确认，请核对" });
    } finally {
      if (!closed) {
        await sync();
        stopping.value = undefined;
      }
    }
  }

  function save(patch: Partial<PetPref>) {
    if (pref.value) pref.value = { ...pref.value, ...patch };
    void bridge.setPref(patch)
      .then((saved) => {
        if (!closed && saved) pref.value = saved;
        if (status.value === "未能保存偏好") status.value = "";
      })
      .catch(() => { if (!closed) status.value = "未能保存偏好"; });
  }

  function toggleFloat() {
    const next = !floatCollapsed.value;
    if (next) {
      show.value = false;
      selected.value = null;
      blocksHover.value = false;
    }
    save({ floatCollapsed: next });
  }

  function reorderBlocks(ids: number[]) {
    save({ blockOrder: ids.slice(0, 20) });
  }

  function begin(e: PointerEvent, resize = false) {
    if (e.button !== 0 || !pref.value || drag.value) return;
    e.stopPropagation();
    menu.value = false;
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* 忽略捕获失败 */ }
    drag.value = true;
    blocksHover.value = false;
    const start = resize
      ? bridge.scaleBegin(pref.value.scale)
      : bridge.dragBegin(e.clientX, e.clientY, e.pointerType === "mouse");
    void start.then(({ ok }) => { if (!ok) drag.value = false; }).catch(() => { drag.value = false; });
  }

  function end(cancelled = false) {
    if (drag.value) void bridge.interactionEnd(cancelled).catch(() => { drag.value = false; });
  }

  function openMenu(e: MouseEvent) {
    const vw = window.innerWidth || 384;
    const vh = window.innerHeight || 520;
    menuAt.value = {
      x: Math.max(6, Math.min(e.clientX, vw - 122)),
      y: Math.max(6, Math.min(e.clientY, Math.max(6, vh - 80))),
    };
    menu.value = true;
    syncInteractive(true);
  }

  function hideTemporarily() {
    show.value = false;
    selected.value = null;
    menu.value = false;
    void bridge.hideTemporarily();
  }

  function openSettings() {
    menu.value = false;
    void bridge.openSettings();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    if (menu.value) menu.value = false;
    else if (drag.value) end(true);
    else { show.value = false; selected.value = null; }
  }

  function onOutside(e: PointerEvent) {
    if (menu.value && e.target instanceof Element && !e.target.closest(".pet-menu")) {
      menu.value = false;
    }
  }

  function onMouseMove(e: MouseEvent) {
    if (show.value) {
      const overPanel = inRectOf(document.querySelector(".pet-panel-wrap"), e.clientX, e.clientY, 6);
      const overAnchor = inRectOf(document.querySelector(".pet-anchor"), e.clientX, e.clientY, PET_HIT_PAD)
        || inRectOf(document.querySelector(".pet-handle"), e.clientX, e.clientY, 6);
      if (!overPanel && !overAnchor) {
        show.value = false;
        selected.value = null;
      }
    }
    syncAt(e.clientX, e.clientY, e.buttons);
  }

  function onDocLeave() {
    if (!show.value && !menu.value && !drag.value && !reordering.value) clearHover();
  }

  function onWindowBlur() {
    menu.value = false;
    end(true);
    if (!show.value) clearHover();
  }

  function release() {
    while (dispose.length) {
      try { dispose.pop()?.(); } catch { /* 单个监听器释放失败不影响其余回收 */ }
    }
  }

  onMounted(async () => {
    window.addEventListener("mousemove", onMouseMove, true);
    document.addEventListener("mouseleave", onDocLeave);
    window.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onWindowBlur);

    try {
      const boot = await bridge.getBoot();
      if (closed) return;
      pref.value = boot.pref;
      for (const [k, v] of Object.entries(boot.titles || {})) {
        const id = Number(k);
        if (Number.isSafeInteger(id) && id > 0 && typeof v === "string" && v) store.titles.set(id, v);
      }
      load(boot.pet);
      petName.value = boot.pet?.displayName || "桌宠";

      dispose.push(bridge.onPrefChanged((v) => { pref.value = v; }));
      dispose.push(bridge.onAssets(({ pet }) => { load(pet); petName.value = pet?.displayName || "桌宠"; }));
      dispose.push(bridge.onMainFocus((v) => { mainFocused.value = v; }));
      dispose.push(bridge.onDragStarted((d) => { dir.value = d; show.value = false; }));
      dispose.push(bridge.onDragDir((d) => { dir.value = d; }));
      dispose.push(bridge.onInteractionEnded((e) => {
        drag.value = false;
        dir.value = null;
        if (e.clicked) togglePanel();
      }));
      dispose.push(bridge.onSystemResume(() => {
        drag.value = false;
        dir.value = null;
        reordering.value = false;
        void sync();
      }));
      dispose.push(petGlobalWs.on(handleGlobalEvent));
      dispose.push(petSessionWs.on(handleSessionEvent));

      if (Number.isInteger(boot.backendPort) && boot.backendPort > 0 && boot.backendPort <= 65535) {
        port = boot.backendPort;
        petGlobalWs.connect(port);
        if (primaryId.value) petSessionWs.watch(primaryId.value, port);
      } else if (!closed) {
        status.value = "后端连接尚未就绪，暂不能同步实时任务";
      }

      void sync();
      liveTimer = window.setInterval(() => {
        const next = liveTracker.consume();
        if (next) primaryLive.value = next;
      }, LIVE_FLUSH_MS);
      restartCardsTimer();
      refreshTimer = window.setInterval(() => void sync(), SNAPSHOT_INTERVAL_MS);
      idleSweepTimer = window.setInterval(() => {
        if (store.sweepIdle()) commitCards();
      }, SWEEP_IDLE_MS);
      heartbeatTimer = window.setInterval(() => {
        void bridge.heartbeat?.(interactive).catch(() => {});
      }, HEARTBEAT_MS);
      // 穿透态快速移出或系统唤醒后事件可能中断：定期读取真实光标校准命中态，并在保持期自动收起离窗菜单/面板
      let lastHoldPoll = 0;
      hoverTimer = window.setInterval(async () => {
        if (checking || drag.value || reordering.value || document.hidden) return;
        const hold = show.value || menu.value;
        const ts = Date.now();
        if (hold && ts - lastHoldPoll < HOLD_RECONCILE_MS) return;
        if (hold) lastHoldPoll = ts;
        checking = true;
        try {
          const p = await bridge.cursorClient();
          if (closed || !p) return;
          if (hold && !insideWindow(p)) {
            menu.value = false;
            show.value = false;
            selected.value = null;
            clearHover();
            return;
          }
          syncAt(p.x, p.y);
        } catch {
          /* 关闭窗口后旧回执忽略 */
        } finally {
          checking = false;
        }
      }, RECONCILE_MS);
    } catch {
      release();
      petGlobalWs.close();
      petSessionWs.disconnect();
      if (!closed) status.value = "桌宠加载失败";
    }
  });

  onBeforeUnmount(() => {
    closed = true;
    end(true);
    release();
    for (const id of [
      syncDebounce, pulseTimer, celebrateTimer, waveTimer, liveTimer, cardsTimer,
      refreshTimer, idleSweepTimer, heartbeatTimer, hoverTimer, nowTimer, titleRetryTimer,
    ]) {
      clearTimeout(id);
      clearInterval(id);
    }
    petGlobalWs.close();
    petSessionWs.disconnect();
    media.removeEventListener("change", applyTheme);
    window.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("mouseleave", onDocLeave);
    window.removeEventListener("pointerdown", onOutside, true);
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("blur", onWindowBlur);
  });

  return {
    pref, cards, activeCards, primaryId, primaryLive, recent, aggregate, activeAggregate,
    show, menu, menuAt, petHover, blocksHover, drag, reordering, scale, floatCollapsed,
    showBlocks, maxShown, selected, now, failed, petName, status, isDark, stopping, stopNotes,
    syncAt, begin, end, openMenu, focus, stop, stopKey, target, blocked, noteFor,
    loadStepsFor, toggleFloat, reorderBlocks, hideTemporarily, openSettings,
  };
}
