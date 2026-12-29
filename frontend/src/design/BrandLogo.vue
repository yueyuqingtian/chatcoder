<script lang="ts">
/** 应用 Logo 纯 Vue 1:1 移植（源：client/src/components/AppLogo.tsx，plan-114-450）：
 * 蓝色圆角方块 + 嗒嗒从底边探出大半个头，体积靠受光渐变与柔和投影。
 * ≤20px 档位去掉呆毛与腮红、眼睛放大，保证 16~20px 可辨认。 */
export const LOGO_BLUE = "#5B7BE0";
export const LOGO_BLUE_LIGHT = "#7C9BF0";
</script>

<script setup lang="ts">
import { computed, useId } from "vue";
import {
  DADA_BLUSH,
  DADA_BODY,
  DADA_EYE,
  DADA_LIT,
  DADA_MID,
  DADA_SHADE,
  DADA_TUFT,
} from "./DadaMascot.vue";

const props = withDefaults(defineProps<{
  size?: number;
  className?: string;
  variant?: "solid" | "outline";
  /** 按钮等外层已有可访问名称时设为 true，避免重复播报图标名 */
  decorative?: boolean;
}>(), {
  size: 20,
  variant: "solid",
  decorative: false,
});

// 每实例独立 SVG defs ID，避免多实例同屏冲突
const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
const clipId = `lc${uid}`;
const maskId = `lm${uid}`;
const bgId = `lb${uid}`;
const bodyId = `lg${uid}`;
const shadowId = `ls${uid}`;

const tiny = computed(() => props.size <= 20);
const k = computed(() => (tiny.value ? 0.98 : 0.8));
const cy = computed(() => (tiny.value ? 70 : 76));
const eyeRx = computed(() => (tiny.value ? 7 * 1.35 : 7));
const eyeRy = computed(() => (tiny.value ? 10.4 * 1.35 : 10.4));
const headTransform = computed(() => `translate(50 ${cy.value}) scale(${k.value}) translate(-60 -66)`);
const shadowDy = computed(() => (tiny.value ? 1.5 : 3));
const shadowBlur = computed(() => (tiny.value ? 1.5 : 3.5));
</script>

<template>
  <svg
    v-if="variant === 'outline'"
    :width="size"
    :height="size"
    viewBox="0 0 100 100"
    :class="className"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : 'chatcoder'"
    :aria-hidden="decorative ? true : undefined"
  >
    <defs>
      <clipPath :id="clipId"><rect width="100" height="100" rx="23" /></clipPath>
      <mask :id="maskId">
        <rect width="100" height="100" fill="#fff" />
        <g :transform="headTransform">
          <path v-if="!tiny" :d="DADA_TUFT" fill="#000" />
          <path :d="DADA_BODY" fill="#000" />
          <g fill="#fff">
            <ellipse cx="48" cy="62" :rx="eyeRx" :ry="eyeRy" />
            <ellipse cx="72" cy="62" :rx="eyeRx" :ry="eyeRy" />
          </g>
        </g>
      </mask>
    </defs>
    <rect width="100" height="100" rx="23" fill="currentColor" :mask="`url(#${maskId})`" :clip-path="`url(#${clipId})`" />
  </svg>

  <svg
    v-else
    :width="size"
    :height="size"
    viewBox="0 0 100 100"
    :class="className"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : 'chatcoder'"
    :aria-hidden="decorative ? true : undefined"
  >
    <defs>
      <clipPath :id="clipId"><rect width="100" height="100" rx="23" /></clipPath>
      <radialGradient :id="bgId" cx="50%" cy="38%" r="75%">
        <stop offset="0" :stop-color="LOGO_BLUE_LIGHT" />
        <stop offset="1" :stop-color="LOGO_BLUE" />
      </radialGradient>
      <radialGradient :id="bodyId" cx="40%" cy="32%" r="78%">
        <stop offset="0" :stop-color="DADA_LIT" />
        <stop offset="0.62" :stop-color="DADA_MID" />
        <stop offset="1" :stop-color="DADA_SHADE" />
      </radialGradient>
      <filter :id="shadowId" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" :dy="shadowDy" :stdDeviation="shadowBlur" flood-color="#000" flood-opacity="0.22" />
      </filter>
    </defs>
    <g :clip-path="`url(#${clipId})`">
      <rect width="100" height="100" :fill="`url(#${bgId})`" />
      <g :filter="`url(#${shadowId})`">
        <g :transform="headTransform">
          <path v-if="!tiny" :d="DADA_TUFT" :fill="`url(#${bodyId})`" />
          <path :d="DADA_BODY" :fill="`url(#${bodyId})`" />
          <g v-if="!tiny" :fill="DADA_BLUSH" opacity="0.38">
            <ellipse cx="35" cy="77" rx="7" ry="4" />
            <ellipse cx="85" cy="77" rx="7" ry="4" />
          </g>
          <g :fill="DADA_EYE">
            <ellipse cx="48" cy="62" :rx="eyeRx" :ry="eyeRy" />
            <ellipse cx="72" cy="62" :rx="eyeRx" :ry="eyeRy" />
          </g>
        </g>
      </g>
    </g>
  </svg>
</template>
