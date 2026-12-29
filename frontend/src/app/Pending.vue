<script setup lang="ts">
import { computed, type CSSProperties } from "vue";
import DadaMascot from "../design/DadaMascot.vue";

// 异步视图占位会透传额外属性，保持 inheritAttrs:false 避免污染根元素
defineOptions({ inheritAttrs: false });

// 与旧 ui/DadaLoader.tsx 对齐：固定尺寸槽位防布局抖动，reduced-motion 下由 mascot.css 静止
const props = withDefaults(defineProps<{
  label?: string;
  size?: number;
  inline?: boolean;
}>(), {
  label: "正在打开…",
  size: 40,
  inline: false,
});

const loaderStyle = computed<CSSProperties>(() => ({
  "--dl-size": `${props.size}px`,
} as CSSProperties));
</script>

<template>
  <div
    class="native-stage-note dada-loader"
    :class="{ 'is-inline': inline }"
    role="status"
    aria-live="polite"
    aria-busy="true"
    :style="loaderStyle"
  >
    <span class="dada-loader-figure" aria-hidden="true">
      <span class="dada-loader-shadow" />
      <span class="dada-loader-hop">
        <DadaMascot variant="icon" :size="size" :blink="false" />
      </span>
    </span>
    <span v-if="label" class="dada-loader-label">{{ label }}</span>
  </div>
</template>
