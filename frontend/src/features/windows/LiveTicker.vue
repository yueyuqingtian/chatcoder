<script setup lang="ts">
/**
 * plan-pet-realtime-1：桌宠浮窗实时单行滚动视口。
 *
 * 优化：
 *  ① 挂载后立即同步一次几何尺寸（修复 watch immediate 执行时尚未挂载导致的 offset 偏差）；
 *  ② 文本同长度或变短时及时重测并收敛 offset，避免旧偏移留白；
 *  ③ 尊重系统 prefers-reduced-motion（直接展示行尾省略文本，不执行高速位移动画）。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

const SWAP_MS_SLOW = 160;
const SWAP_MS_FAST = 90;
const FAST_RATE = 80;
const IDLE_STOP_MS = 400;
const ROW_H = 18;

const props = withDefaults(defineProps<{ text: string; placeholder?: string }>(), { placeholder: "" });
const viewRef = ref<HTMLSpanElement | null>(null);
const stripRef = ref<HTMLSpanElement | null>(null);
const lineRef = ref<HTMLSpanElement | null>(null);
const cur = ref("");
const prev = ref<string | null>(null);
const reduced = ref(matchMedia("(prefers-reduced-motion: reduce)").matches);

let swap: { start: number; dur: number } | null = null;
let lineCount = 0;
let offset = 0;
let rate = 0;
let lastLen = 0;
let lastTs = 0;
let frameTs = 0;
let raf = 0;
let lastGrowTs = 0;
const metrics = { scrollW: 0, viewW: 0, lineH: ROW_H };
let ro: ResizeObserver | null = null;
const motionMq = matchMedia("(prefers-reduced-motion: reduce)");
const easeOut = (p: number) => 1 - Math.pow(1 - p, 3);

function measure() {
  const view = viewRef.value;
  const line = lineRef.value;
  if (!view || !line) return;
  metrics.viewW = view.clientWidth;
  metrics.scrollW = line.scrollWidth;
  metrics.lineH = line.offsetHeight || ROW_H;
}

function step(now: number) {
  raf = 0;
  const line = lineRef.value;
  const strip = stripRef.value;
  if (reduced.value) {
    if (line) line.style.transform = "";
    if (strip) strip.style.transform = "";
    prev.value = null;
    swap = null;
    offset = 0;
    return;
  }
  const dt = frameTs ? Math.min(0.1, (now - frameTs) / 1000) : 0.016;
  frameTs = now;
  if (line && strip) {
    let swapY = 0;
    if (swap) {
      const p = (now - swap.start) / swap.dur;
      if (p >= 1) {
        swap = null;
        if (prev.value != null) prev.value = null;
      } else {
        swapY = -metrics.lineH * easeOut(Math.max(0, p));
      }
    } else {
      const target = Math.max(0, metrics.scrollW - metrics.viewW);
      const speed = Math.min(2000, Math.max(60, rate * 10));
      if (offset < target) offset = Math.min(target, offset + speed * dt);
      else if (offset > target + 1) offset = Math.max(target, offset - speed * 2 * dt);
      else offset = target;
      if (offset === target && now - lastGrowTs > IDLE_STOP_MS) {
        line.style.transform = `translate3d(${-offset}px,0,0)`;
        strip.style.transform = "translate3d(0,0,0)";
        return;
      }
    }
    line.style.transform = `translate3d(${-offset}px,0,0)`;
    strip.style.transform = `translate3d(0,${swapY}px,0)`;
  }
  raf = requestAnimationFrame(step);
}

function wake() {
  if (reduced.value || raf) return;
  frameTs = 0;
  raf = requestAnimationFrame(step);
}

function syncText(text: string) {
  const now = performance.now();
  lastGrowTs = now;
  if (lastTs) {
    const dt = (now - lastTs) / 1000;
    if (dt > 0.008) {
      const inst = Math.max(0, text.length - lastLen) / dt;
      rate = rate > 0 ? rate * 0.65 + inst * 0.35 : inst;
    }
  }
  lastLen = text.length;
  lastTs = now;
  let count = text ? 1 : 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  const line = text.slice(text.lastIndexOf("\n") + 1);
  if (count < lineCount) {
    lineCount = count;
    cur.value = line;
    prev.value = null;
    swap = null;
    offset = 0;
  } else if (count > lineCount && lineCount > 0 && !reduced.value) {
    lineCount = count;
    if (!swap) {
      prev.value = cur.value;
      swap = { start: now, dur: rate > FAST_RATE ? SWAP_MS_FAST : SWAP_MS_SLOW };
    }
    cur.value = line;
    offset = 0;
  } else {
    if (line.length < cur.value.length) offset = 0;
    lineCount = count;
    cur.value = line;
  }
  void nextTick(() => {
    measure();
    wake();
  });
}

function onMotion() {
  reduced.value = motionMq.matches;
  if (reduced.value) {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    prev.value = null;
    swap = null;
    offset = 0;
  } else {
    measure();
    wake();
  }
}

watch(() => props.text, syncText, { immediate: true });

onMounted(() => {
  motionMq.addEventListener("change", onMotion);
  const view = viewRef.value;
  const line = lineRef.value;
  if (!view || !line) return;
  measure();
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => { measure(); wake(); });
    ro.observe(view);
    ro.observe(line);
  }
  wake();
});

onBeforeUnmount(() => {
  motionMq.removeEventListener("change", onMotion);
  ro?.disconnect();
  ro = null;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
});
</script>

<template>
  <span ref="viewRef" class="live-ticker" :class="{ 'is-reduced': reduced }">
    <span ref="stripRef" class="live-ticker-strip">
      <span v-if="prev != null" class="live-ticker-line is-prev">{{ prev }}</span>
      <span ref="lineRef" class="live-ticker-line">{{ cur || placeholder }}</span>
    </span>
  </span>
</template>

<style scoped>
.live-ticker.is-reduced .live-ticker-line {
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
