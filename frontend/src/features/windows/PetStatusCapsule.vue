<script setup lang="ts">
/**
 * plan-pet-realtime-1：桌宠浮窗任务块（复刻老版双行结构 + 实时消息流 + 三层 FLIP 拖拽调序）。
 *
 * 契约保留：.pet-block、.pet-block-title、[data-pet-turn="<turnId>"]、精确停止按钮禁用态。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch, type CSSProperties } from "vue";
import { liveToLine, type LiveItem } from "../../native/petLive";
import { cardStopKey, cardStopTarget, fallbackCardLine, type StopNote, type TaskCard } from "../../native/petCards";
import LiveTicker from "./LiveTicker.vue";
import { PetIcon, type ActivityKind } from "./petIcons";

const REORDER_THRESHOLD = 6;
const REORDER_MS = 200;

interface DragState {
  id: number;
  index: number;
  dy: number;
  slots: number;
  step: number;
}

const props = defineProps<{
  cards: TaskCard[];
  live: LiveItem[];
  primaryId: number | null;
  limit: number;
  stopping?: number;
  stopNoteFor: (card: TaskCard) => StopNote | undefined;
}>();

const emit = defineEmits<{
  focus: [sessionId: number];
  stop: [card: TaskCard];
  reorder: [ids: number[]];
  dragActive: [active: boolean];
}>();

const listRef = ref<HTMLDivElement | null>(null);
const drag = ref<DragState | null>(null);
const localOrder = ref<number[] | null>(null);
const flipDeltas = ref<Map<number, number>>(new Map());
const flipSnap = new Map<number, number>();
let rafId = 0;

const sessionDrag = {
  id: null as number | null,
  startY: 0,
  moved: false,
  index: -1,
  count: 0,
  step: 64,
};

const ordered = computed(() => {
  if (!localOrder.value || localOrder.value.length === 0) return props.cards;
  const rank = new Map(localOrder.value.map((id, i) => [id, i]));
  const pinned = props.cards.filter((c) => rank.has(c.sessionId))
    .sort((a, b) => (rank.get(a.sessionId) ?? 0) - (rank.get(b.sessionId) ?? 0));
  const rest = props.cards.filter((c) => !rank.has(c.sessionId));
  return [...pinned, ...rest];
});

const shown = computed(() => ordered.value.slice(0, Math.max(1, props.limit)));
const shownRows = computed(() => shown.value.map((card) => ({ card, line: lineFor(card) })));
const overflow = computed(() => Math.max(0, ordered.value.length - shown.value.length));

watch(() => props.cards.map((c) => c.sessionId).join(","), () => {
  if (!localOrder.value) return;
  const incoming = props.cards.map((c) => c.sessionId);
  if (localOrder.value.every((id, i) => incoming[i] === id)) localOrder.value = null;
});

function runFlip() {
  if (!flipSnap.size || !listRef.value) return;
  const snap = new Map(flipSnap);
  flipSnap.clear();
  const deltas = new Map<number, number>();
  listRef.value.querySelectorAll<HTMLElement>("[data-sid]").forEach((el) => {
    const sid = Number(el.dataset.sid);
    const before = snap.get(sid);
    if (before == null) return;
    const d = before - el.getBoundingClientRect().top;
    if (Math.abs(d) >= 0.5) deltas.set(sid, d);
  });
  if (!deltas.size) return;
  flipDeltas.value = deltas;
  if (rafId) cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(() => {
    rafId = requestAnimationFrame(() => {
      flipDeltas.value = new Map();
    });
  });
}

function lineFor(card: TaskCard) {
  const note = props.stopNoteFor(card);
  if (note?.text) {
    return { kind: (note.accepted ? "thinking" : "fail") as ActivityKind, verb: note.text, target: "" };
  }
  if (card.status === "waiting" || card.status === "failed") return fallbackCardLine(card);
  if (card.sessionId === props.primaryId && props.live.length > 0) return liveToLine(props.live[0]);
  return fallbackCardLine(card);
}

function blockStyle(sid: number, idx: number): CSSProperties {
  const fd = flipDeltas.value.get(sid);
  if (fd != null) return { transform: `translateY(${fd}px)`, transition: "none" };
  const d = drag.value;
  if (d) {
    if (d.id === sid) {
      return { transform: `translateY(${d.dy}px) scale(1.015)`, transition: "none", zIndex: 3 };
    }
    if (d.slots !== 0) {
      const target = d.index + d.slots;
      const lo = Math.min(d.index, target);
      const hi = Math.max(d.index, target);
      if (idx > lo && idx <= hi) {
        const dir = d.slots > 0 ? 1 : -1;
        return {
          transform: `translateY(${dir * d.step}px)`,
          transition: `transform ${REORDER_MS}ms var(--pet-ease)`,
        };
      }
    }
  }
  return { "--i": idx } as CSSProperties;
}

function endReorder(commit: boolean) {
  const srcId = sessionDrag.id;
  const moved = sessionDrag.moved;
  const index = sessionDrag.index;
  const count = sessionDrag.count;
  const cur = drag.value;
  sessionDrag.id = null;
  if (srcId == null) return;
  emit("dragActive", false);

  if (!moved || !commit || count < 2 || !cur) {
    drag.value = null;
    sessionDrag.moved = false;
    return;
  }
  const slots = Math.max(-index, Math.min(count - 1 - index, cur.slots));
  if (slots === 0) {
    drag.value = null;
    sessionDrag.moved = false;
    return;
  }
  if (listRef.value) {
    flipSnap.clear();
    listRef.value.querySelectorAll<HTMLElement>("[data-sid]").forEach((el) => {
      flipSnap.set(Number(el.dataset.sid), el.getBoundingClientRect().top);
    });
  }
  const ids = ordered.value.map((c) => c.sessionId);
  const next = ids.filter((id) => id !== srcId);
  next.splice(Math.max(0, Math.min(next.length, index + slots)), 0, srcId);
  drag.value = null;
  if (next.join(",") !== ids.join(",")) {
    localOrder.value = next;
    emit("reorder", next);
    void nextTick(runFlip);
  }
  window.setTimeout(() => { sessionDrag.moved = false; }, 0);
}

function onPointerDown(e: PointerEvent, id: number) {
  if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
  const list = listRef.value;
  if (!list) return;
  const els = Array.from(list.querySelectorAll<HTMLElement>("[data-sid]"));
  if (els.length < 2) return;
  const index = els.findIndex((el) => Number(el.dataset.sid) === id);
  if (index < 0) return;
  const rects = els.map((el) => el.getBoundingClientRect());
  const step = rects.length >= 2 ? Math.max(8, Math.abs(rects[0].top - rects[1].top)) : rects[0].height + 8;
  sessionDrag.id = id;
  sessionDrag.startY = e.clientY;
  sessionDrag.moved = false;
  sessionDrag.index = index;
  sessionDrag.count = els.length;
  sessionDrag.step = step;
  try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
}

function onPointerMove(e: PointerEvent) {
  if (sessionDrag.id == null) return;
  if (e.buttons === 0) { endReorder(false); return; }
  const dy = e.clientY - sessionDrag.startY;
  if (!sessionDrag.moved) {
    if (Math.abs(dy) < REORDER_THRESHOLD) return;
    sessionDrag.moved = true;
    emit("dragActive", true);
  }
  const minSlots = -sessionDrag.index;
  const maxSlots = sessionDrag.count - 1 - sessionDrag.index;
  const slots = Math.max(minSlots, Math.min(maxSlots, Math.round(-dy / sessionDrag.step)));
  const clampedDy = Math.max(-maxSlots * sessionDrag.step, Math.min(-minSlots * sessionDrag.step, dy));
  drag.value = { id: sessionDrag.id, index: sessionDrag.index, dy: clampedDy, slots, step: sessionDrag.step };
}

function onCardClick(e: MouseEvent, sid: number) {
  if ((e.target as HTMLElement).closest("button") || sessionDrag.moved) return;
  emit("focus", sid);
}

function canStop(card: TaskCard): boolean {
  return !props.stopping && !!cardStopTarget(card) && !props.stopNoteFor(card)?.accepted;
}

const GoSessionIcon = () => PetIcon.goSession(13);
const StopRunIcon = () => PetIcon.stopRun(10);
const GripIcon = () => PetIcon.grip(13);
const AskIcon = () => PetIcon.ask(14);
const ActivityGlyph = (p: { kind: ActivityKind }) => PetIcon.activity(p.kind, 13);

onBeforeUnmount(() => {
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<template>
  <div ref="listRef" class="pet-blocks">
    <div
      v-for="({ card, line }, idx) in shownRows"
      :key="card.sessionId"
      :data-sid="card.sessionId"
      class="pet-block"
      :class="[`is-${card.status}`, { 'is-reordering': drag?.id === card.sessionId }]"
      :style="blockStyle(card.sessionId, idx)"
      @click="onCardClick($event, card.sessionId)"
      @pointerdown="onPointerDown($event, card.sessionId)"
      @pointermove="onPointerMove"
      @pointerup="endReorder(true)"
      @pointercancel="endReorder(false)"
    >
      <div class="pet-block-row1">
        <span class="pet-block-dot" aria-hidden="true" />
        <span class="pet-block-title">{{ card.title }}</span>
        <span v-if="idx === 0 && overflow > 0" class="pet-block-sub">+{{ overflow }}</span>
        <span v-if="card.subagentCount > 0" class="pet-block-sub">+{{ card.subagentCount }} 子</span>

        <button
          v-if="card.status === 'waiting'"
          type="button"
          class="pet-block-ask"
          aria-label="有待处理的事项，点击回到会话"
          @click.stop="emit('focus', card.sessionId)"
        >
          <AskIcon />
        </button>
        <span v-else class="pet-block-actions">
          <button
            type="button"
            class="pet-block-btn"
            aria-label="回到会话"
            @click.stop="emit('focus', card.sessionId)"
          >
            <GoSessionIcon />
          </button>
          <button
            v-if="card.hasRunning"
            :key="cardStopKey(card)"
            type="button"
            class="pet-block-btn is-stop"
            :data-pet-turn="cardStopTarget(card)"
            :disabled="!canStop(card)"
            aria-label="停止任务"
            @click.stop="emit('stop', card)"
          >
            <StopRunIcon />
          </button>
        </span>
      </div>
      <div class="pet-block-row2">
        <span class="pet-block-grip" aria-hidden="true"><GripIcon /></span>
        <span class="pet-block-act" :class="`is-${line.kind}`">
          <ActivityGlyph :kind="line.kind" />
        </span>
        <span class="pet-block-verb" :class="{ 'is-solo': !line.target }">{{ line.verb }}</span>
        <LiveTicker v-if="line.target" :text="line.target" />
        <span v-else class="live-ticker" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.pet-block-verb.is-solo::after { content: none; }
</style>
