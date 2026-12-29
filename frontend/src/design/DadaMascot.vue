<script lang="ts">
/** 吉祥物「嗒嗒」v5 纯 Vue 1:1 移植（源：client/src/components/mascot/Dada.tsx，plan-114-450）。
 * 三个版本同一骨架：rich（完整版）/ icon（简化版）/ sketch（柔和单色版），旧值 color/line 兼容映射。
 * 所有出场位置共用本组件，不复制 SVG，也不新增固定角标或全屏装饰层。 */
import type { DadaMood } from "./dadaMood";
export type { DadaMood } from "./dadaMood";
export type DadaVariant = "rich" | "icon" | "sketch" | "color" | "line";
export interface DadaLook {
  x: number;
  y: number;
}

/** 120 网格：身体上窄下宽，宽 92 高 90；呆毛偏左两撮、短而圆，打破对称 */
export const DADA_BODY = "M60 20 C87 20 105 40 106 66 C107 93 88 110 60 110 C32 110 13 93 14 66 C15 40 33 20 60 20 Z";
export const DADA_TUFT = "M52 24 C49 17 51 11 56 11 C59 14 58 20 56 24 Z M60 23 C61 15 66 11 71 13 C71 18 66 22 62 25 Z";
export const DADA_EYE = "#1B1A24";
export const DADA_BLUSH = "#FF8FA8";
/** 身体受光三档：亮面纯白 → 中间调 → 背光面冷灰蓝 */
export const DADA_LIT = "#FFFFFF";
export const DADA_MID = "#F3F5FB";
export const DADA_SHADE = "#D9DFEF";

function normVariant(v: DadaVariant): "rich" | "icon" | "sketch" {
  if (v === "color") return "rich";
  if (v === "line") return "sketch";
  return v;
}
</script>

<script setup lang="ts">
import { computed, useId, type CSSProperties } from "vue";
import "./mascot.css";

const props = withDefaults(defineProps<{
  mood?: DadaMood;
  variant?: DadaVariant;
  size?: number;
  /** 眼睛看向的方向（-1~1），用于徽章/菜单等看向交互 */
  look?: DadaLook;
  blink?: boolean;
  className?: string;
  style?: CSSProperties;
  /** 仅映射为 SVG aria-label 与 role="img"，不输出原生 title 提示 */
  title?: string;
}>(), {
  mood: "calm",
  variant: "sketch",
  size: 32,
  look: () => ({ x: 0, y: 0 }),
  blink: true,
});

// 每实例独立 defs ID，避免多实例同屏引用同一渐变或阴影滤镜
const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
const gradId = `dg${uid}`;
const shadowId = `ds${uid}`;

const resolvedVariant = computed(() => normVariant(props.variant));
const sketch = computed(() => resolvedVariant.value === "sketch");
const rich = computed(() => resolvedVariant.value === "rich");
const fill = computed(() => (sketch.value ? "currentColor" : `url(#${gradId})`));
const ink = computed(() => (sketch.value ? "currentColor" : DADA_EYE));
// 柔和单色版：身体铺一层淡 currentColor，眼睛用实色，深浅主题自动适配
const bodyOpacity = computed(() => (sketch.value ? 0.13 : 1));

const eyes = computed(() => {
  const dx = props.look.x * 4;
  const dy = props.look.y * 3.2;
  const L = 48 + dx;
  const R = 72 + dx;
  const Y = 62 + dy;
  return { L, R, Y };
});

const svgClass = computed(() => [
  "dada",
  `dada-${resolvedVariant.value}`,
  props.blink ? "dada-blink" : "",
  props.className ?? "",
]);
</script>

<template>
  <svg
    viewBox="0 0 120 120"
    :width="size"
    :height="size"
    :class="svgClass"
    :style="style"
    :role="title ? 'img' : undefined"
    :aria-label="title || undefined"
    :aria-hidden="title ? undefined : true"
  >
    <defs v-if="!sketch">
      <radialGradient :id="gradId" cx="40%" cy="32%" r="78%">
        <stop offset="0" :stop-color="DADA_LIT" />
        <stop offset="0.62" :stop-color="DADA_MID" />
        <stop offset="1" :stop-color="DADA_SHADE" />
      </radialGradient>
      <filter v-if="rich" :id="shadowId" x="-20%" y="-20%" width="140%" height="150%">
        <feDropShadow dx="0" dy="5" stdDeviation="5" flood-color="#3A4270" flood-opacity="0.16" />
      </filter>
    </defs>

    <g :filter="rich ? `url(#${shadowId})` : undefined" :opacity="bodyOpacity">
      <g v-if="resolvedVariant !== 'icon'" :fill="sketch ? 'currentColor' : DADA_SHADE">
        <ellipse cx="44" cy="107" rx="11" ry="7" />
        <ellipse cx="76" cy="107" rx="11" ry="7" />
      </g>
      <path :d="DADA_TUFT" :fill="fill" />
      <path :d="DADA_BODY" :fill="fill" />
    </g>

    <g v-if="!sketch" :fill="DADA_BLUSH" opacity="0.38">
      <ellipse cx="35" cy="77" rx="7" ry="4" />
      <ellipse cx="85" cy="77" rx="7" ry="4" />
    </g>

    <!-- 眼睛组必须保留为最后一个直系 <g>，兼容 welcome.css 对 .dada > g:last-of-type 的视差位移 -->
    <g v-if="mood === 'happy'" fill="none" :stroke="ink" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
      <path :d="`M${eyes.L - 7} ${eyes.Y + 3} Q${eyes.L} ${eyes.Y - 7} ${eyes.L + 7} ${eyes.Y + 3}`" />
      <path :d="`M${eyes.R - 7} ${eyes.Y + 3} Q${eyes.R} ${eyes.Y - 7} ${eyes.R + 7} ${eyes.Y + 3}`" />
    </g>
    <g v-else-if="mood === 'oops'" fill="none" :stroke="ink" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
      <path :d="`M${eyes.L - 6} ${eyes.Y - 7} L${eyes.L + 5} ${eyes.Y} L${eyes.L - 6} ${eyes.Y + 7}`" />
      <path :d="`M${eyes.R + 6} ${eyes.Y - 7} L${eyes.R - 5} ${eyes.Y} L${eyes.R + 6} ${eyes.Y + 7}`" />
    </g>
    <g v-else-if="mood === 'think'" class="dada-eyes" :fill="ink">
      <ellipse :cx="eyes.L + 3" :cy="eyes.Y - 3" rx="6.2" ry="9.2" />
      <ellipse :cx="eyes.R + 3" :cy="eyes.Y - 3" rx="6.2" ry="9.2" />
    </g>
    <g v-else-if="mood === 'wow'" class="dada-eyes" :fill="ink">
      <ellipse :cx="eyes.L" :cy="eyes.Y" rx="8.6" ry="12.6" />
      <ellipse :cx="eyes.R" :cy="eyes.Y" rx="8.6" ry="12.6" />
    </g>
    <g v-else class="dada-eyes" :fill="ink">
      <ellipse :cx="eyes.L" :cy="eyes.Y" rx="7" ry="10.4" />
      <ellipse :cx="eyes.R" :cy="eyes.Y" rx="7" ry="10.4" />
    </g>
  </svg>
</template>
