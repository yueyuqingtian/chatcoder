<script setup lang="ts">
/** 纯 SVG Token 趋势图（1:1 复刻 client/src/components/settings/usage/UsageTrendChart.tsx）。
 *  - ResizeObserver 按容器实际宽度 1:1 绘制，文字不随宽度拉伸变形；
 *  - 折线使用 Fritsch-Carlson 单调三次插值，点数 ≤31 时显示数据点；
 *  - 柱状图支持堆叠与悬停高亮带；
 *  - 图例悬停高亮/淡化对应序列，光标跟随浮层显示明细、附加说明与合计。 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { fmtTokens } from "../../../../client/src/components/settings/usage/chartUtils";

export interface TrendSeries {
  display_name: string;
  color: string;
  record: Record<string, number>;
}

const props = defineProps<{
  series: TrendSeries[];
  keys: string[];
  kind: "line" | "bar";
  tickLabel: (key: string) => string;
  tipTitle: (key: string) => string;
  tipExtra?: (key: string) => string | null;
}>();

const H = 220;
const PAD = { top: 12, right: 12, bottom: 26 };
const DOT_MAX_POINTS = 31;
const TICK_MIN_GAP = 64;
const LEVELS = [0, 0.25, 0.5, 0.75, 1];

const wrapRef = ref<HTMLElement | null>(null);
const width = ref(720);
const hoverIdx = ref<number | null>(null);
const hoverLegend = ref<string | null>(null);
const tipPos = ref({ x: 0, y: 0 });
let ro: ResizeObserver | undefined;

function measure() {
  const el = wrapRef.value;
  if (!el) return;
  const w = Math.round(el.getBoundingClientRect().width);
  if (w > 0 && w !== width.value) width.value = w;
}

onMounted(() => {
  measure();
  if (wrapRef.value && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(measure);
    ro.observe(wrapRef.value);
  }
});
onBeforeUnmount(() => ro?.disconnect());

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const step = v / 4;
  const mag = 10 ** Math.floor(Math.log10(step));
  const n = step / mag;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return nice * mag * 4;
}

function monotonePath(pts: Array<[number, number]>): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n < 3) return pts.map((p, i) => `${i ? "L" : "M"} ${p[0]},${p[1]}`).join(" ");
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1][0] - pts[i][0];
    m[i] = (pts[i + 1][1] - pts[i][1]) / (dx[i] || 1);
  }
  const t: number[] = new Array(n);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i];
    const b = t[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      t[i] = k * a * m[i];
      t[i + 1] = k * b * m[i];
    }
  }
  let d = `M ${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += ` C ${pts[i][0] + h},${pts[i][1] + t[i] * h} ${pts[i + 1][0] - h},${pts[i + 1][1] - t[i + 1] * h} ${pts[i + 1][0]},${pts[i + 1][1]}`;
  }
  return d;
}

function pickTicks(n: number, innerW: number, kind: "line" | "bar"): number[] {
  if (n <= 0) return [];
  if (n === 1) return [0];
  const max = Math.max(2, Math.floor(innerW / TICK_MIN_GAP));
  if (kind === "bar") {
    const limit = Math.min(max, 8);
    const step = [1, 2, 3, 4, 6, 12].find(s => Math.ceil(n / s) <= limit) ?? Math.ceil(n / limit);
    return Array.from({ length: Math.ceil(n / step) }, (_, i) => i * step);
  }
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  const step = Math.ceil((n - 1) / (max - 1));
  const out: number[] = [];
  for (let i = 0; i < n - 1; i += step) out.push(i);
  if (n - 1 - out[out.length - 1] < step / 2) out.pop();
  out.push(n - 1);
  return out;
}

const n = computed(() => props.keys.length);
const totals = computed(() =>
  props.keys.map(k => props.series.reduce((s, it) => s + (it.record[k] || 0), 0)),
);
const maxY = computed(() => {
  const rawMax = props.kind === "bar"
    ? Math.max(0, ...totals.value)
    : Math.max(0, ...props.series.flatMap(s => props.keys.map(k => s.record[k] || 0)));
  return niceMax(rawMax);
});
const tickText = computed(() => LEVELS.map(lv => fmtTokens(Math.round(lv * maxY.value))));
const padLeft = computed(() => Math.max(36, ...tickText.value.map(t => Math.ceil(t.length * 6.6) + 12)));
const innerW = computed(() => Math.max(40, width.value - padLeft.value - PAD.right));
const innerH = H - PAD.top - PAD.bottom;
const band = computed(() => (n.value > 0 ? innerW.value / n.value : innerW.value));
const ticks = computed(() => pickTicks(n.value, innerW.value, props.kind));

function xLine(i: number) {
  return padLeft.value + (n.value <= 1 ? innerW.value / 2 : (i / (n.value - 1)) * innerW.value);
}
function xBand(i: number) {
  return padLeft.value + band.value * i;
}
function xCenter(i: number) {
  return props.kind === "bar" ? xBand(i) + band.value / 2 : xLine(i);
}
function yPos(v: number) {
  return PAD.top + innerH - (v / maxY.value) * innerH;
}
const barW = computed(() => Math.max(2, Math.min(28, band.value * 0.62)));

const barRects = computed(() =>
  props.keys.map((k, i) => {
    let acc = 0;
    const x = xBand(i) + (band.value - barW.value) / 2;
    const segs: Array<{ name: string; color: string; y: number; h: number }> = [];
    for (const s of props.series) {
      const v = s.record[k] || 0;
      if (v <= 0) continue;
      const y0 = yPos(acc);
      acc += v;
      const y1 = yPos(acc);
      segs.push({ name: s.display_name, color: s.color, y: y1, h: Math.max(1, y0 - y1) });
    }
    return { key: k, x, segs };
  }),
);

const linePaths = computed(() =>
  props.series.map(s => {
    const pts: Array<[number, number]> = props.keys.map((k, i) => [xLine(i), yPos(s.record[k] || 0)]);
    const dots = n.value <= DOT_MAX_POINTS
      ? props.keys.map((k, i) => ({ key: k, x: xLine(i), y: yPos(s.record[k] || 0), v: s.record[k] || 0 })).filter(d => d.v > 0)
      : [];
    return { name: s.display_name, color: s.color, d: n.value > 1 ? monotonePath(pts) : "", dots };
  }),
);

function onMove(e: MouseEvent) {
  if (!n.value) return;
  const svg = e.currentTarget as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const i = props.kind === "bar"
    ? Math.floor((px - padLeft.value) / band.value)
    : Math.round(((px - padLeft.value) / innerW.value) * (n.value - 1));
  hoverIdx.value = Math.max(0, Math.min(n.value - 1, n.value <= 1 ? 0 : i));
  tipPos.value = { x: px, y: e.clientY - rect.top };
}

const hoverKey = computed(() => (hoverIdx.value != null ? props.keys[hoverIdx.value] : null));
const tipRight = computed(() => tipPos.value.x > width.value * 0.6);
const tipExtraText = computed(() => (hoverKey.value != null && props.tipExtra ? props.tipExtra(hoverKey.value) : null));
</script>

<template>
  <div class="usage-trend">
    <div v-if="series.length > 0" class="usage-trend-legend" @mouseleave="hoverLegend = null">
      <span
        v-for="s in series"
        :key="s.display_name"
        class="usage-trend-legend-item"
        :class="{ 'is-dim': hoverLegend && hoverLegend !== s.display_name }"
        @mouseenter="hoverLegend = s.display_name"
      >
        <i class="usage-trend-dot" :style="{ background: s.color }" />
        {{ s.display_name }}
      </span>
    </div>
    <div ref="wrapRef" class="usage-trend-chart">
      <svg
        :width="width"
        :height="H"
        :viewBox="`0 0 ${width} ${H}`"
        class="usage-trend-svg"
        @mousemove="onMove"
        @mouseleave="hoverIdx = null"
      >
        <g v-for="(lv, li) in LEVELS" :key="lv">
          <line
            :x1="padLeft"
            :x2="width - PAD.right"
            :y1="yPos(lv * maxY)"
            :y2="yPos(lv * maxY)"
            class="usage-trend-grid"
            :class="{ 'is-base': lv === 0 }"
          />
          <text :x="padLeft - 8" :y="yPos(lv * maxY) + 4" class="usage-trend-ylabel" text-anchor="end">
            {{ tickText[li] }}
          </text>
        </g>
        <text
          v-for="i in ticks"
          :key="'x' + i"
          :x="xCenter(i)"
          :y="H - 8"
          class="usage-trend-xlabel"
          :text-anchor="kind === 'line' && n > 1 ? (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') : 'middle'"
        >
          {{ tickLabel(keys[i]) }}
        </text>

        <rect
          v-if="kind === 'bar' && hoverIdx != null"
          :x="xBand(hoverIdx)"
          :y="PAD.top"
          :width="band"
          :height="innerH"
          class="usage-trend-band"
        />

        <template v-if="kind === 'bar'">
          <g v-for="col in barRects" :key="col.key">
            <rect
              v-for="seg in col.segs"
              :key="seg.name"
              :x="col.x"
              :y="seg.y"
              :width="barW"
              :height="seg.h"
              :fill="seg.color"
              class="usage-trend-bar"
              :class="{ 'is-dim': hoverLegend != null && hoverLegend !== seg.name }"
            />
          </g>
        </template>
        <template v-else>
          <g
            v-for="ls in linePaths"
            :key="ls.name"
            class="usage-trend-series"
            :class="{ 'is-dim': hoverLegend != null && hoverLegend !== ls.name, 'is-focus': hoverLegend === ls.name }"
          >
            <path v-if="ls.d" :d="ls.d" fill="none" :stroke="ls.color" class="usage-trend-line" />
            <circle
              v-for="dot in ls.dots"
              :key="dot.key"
              :cx="dot.x"
              :cy="dot.y"
              :r="n === 1 ? 4 : 2.5"
              :fill="ls.color"
              class="usage-trend-point"
            />
          </g>
          <g v-if="hoverIdx != null">
            <line :x1="xLine(hoverIdx)" :x2="xLine(hoverIdx)" :y1="PAD.top" :y2="PAD.top + innerH" class="usage-trend-hover-line" />
            <template v-for="s in series" :key="'hd' + s.display_name">
              <circle
                v-if="(s.record[keys[hoverIdx]] || 0) > 0"
                :cx="xLine(hoverIdx)"
                :cy="yPos(s.record[keys[hoverIdx]])"
                r="4"
                :fill="s.color"
                class="usage-trend-hover-dot"
              />
            </template>
          </g>
        </template>
      </svg>

      <div
        v-if="hoverKey != null"
        class="usage-trend-tip"
        :style="{
          left: tipPos.x + 'px',
          top: tipPos.y + 'px',
          transform: tipRight ? 'translate(calc(-100% - 12px), -50%)' : 'translate(12px, -50%)',
        }"
      >
        <div class="usage-tip-date">{{ tipTitle(hoverKey) }}</div>
        <div v-for="s in series" :key="s.display_name" class="usage-tip-row">
          <i class="usage-trend-dot" :style="{ background: s.color }" />
          <span class="usage-tip-name">{{ s.display_name }}</span>
          <span class="usage-tip-val">{{ fmtTokens(s.record[hoverKey] || 0) }}</span>
        </div>
        <div v-if="tipExtraText" class="usage-tip-row">
          <span class="usage-tip-name">{{ tipExtraText }}</span>
        </div>
        <template v-if="series.length > 1">
          <div class="usage-tip-sep" />
          <div class="usage-tip-row usage-tip-total">
            <span class="usage-tip-name">合计</span>
            <span class="usage-tip-val">{{ fmtTokens(totals[hoverIdx ?? 0] || 0) }}</span>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.usage-trend { display: flex; flex-direction: column; gap: var(--sp-3); position: relative; min-width: 0; }
.usage-trend-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--text-2); }
.usage-trend-legend-item { display: inline-flex; align-items: center; gap: 6px; cursor: default; transition: opacity var(--dur-2) var(--ease-standard); }
.usage-trend-legend-item.is-dim { opacity: 0.4; }
.usage-trend-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; display: inline-block; }
.usage-trend-chart { width: 100%; position: relative; min-width: 0; }
.usage-trend-svg { display: block; width: 100%; height: 220px; }
.usage-trend-grid { stroke: var(--border-light, var(--border)); stroke-width: 1; }
.usage-trend-grid.is-base { stroke: var(--border-strong, var(--border)); }
.usage-trend-ylabel, .usage-trend-xlabel { fill: var(--text-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.usage-trend-line { stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; transition: stroke-width var(--dur-2) var(--ease-standard); }
.usage-trend-series, .usage-trend-bar { transition: opacity var(--dur-2) var(--ease-standard); }
.usage-trend-series.is-dim, .usage-trend-bar.is-dim { opacity: 0.3; }
.usage-trend-series.is-focus .usage-trend-line { stroke-width: 3; }
.usage-trend-point { stroke: var(--bg-elevated, var(--bg-panel)); stroke-width: 1; }
.usage-trend-band { fill: var(--bg-hover); opacity: 0.7; }
.usage-trend-hover-line { stroke: var(--border-strong, var(--border)); stroke-dasharray: 3 3; stroke-width: 1; }
.usage-trend-hover-dot { stroke: var(--bg-elevated, var(--bg-panel)); stroke-width: 1.5; }
.usage-trend-tip {
  position: absolute; pointer-events: none; z-index: 12; min-width: 148px;
  padding: 8px 10px; border-radius: var(--r-md);
  background: var(--bg-elevated, var(--bg-panel)); border: 1px solid var(--border);
  box-shadow: var(--shadow-md, 0 8px 24px rgba(0, 0, 0, 0.14));
  font-size: 12px; line-height: 1.45; color: var(--text-1); font-variant-numeric: tabular-nums;
}
.usage-tip-date { font-weight: 600; color: var(--text-1); margin-bottom: 4px; }
.usage-tip-row { display: flex; align-items: center; gap: 6px; color: var(--text-2); }
.usage-tip-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.usage-tip-val { font-weight: 600; color: var(--text-1); margin-left: auto; }
.usage-tip-sep { height: 1px; background: var(--border-light, var(--border)); margin: 4px 0; }
.usage-tip-total { color: var(--text-1); }
</style>
