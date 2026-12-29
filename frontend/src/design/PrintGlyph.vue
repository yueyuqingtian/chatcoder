<script setup lang="ts">
import { computed } from "vue";
import { glyphPaths } from "./glyph";

// 复用 letterpress 图标路径，供新迁移 Vue SFC 直接以模板声明渲染，避免再调 h()。
const props = withDefaults(defineProps<{
  name: string;
  size?: number;
  fallback?: string;
}>(), {
  size: 18,
  fallback: "",
});

const pair = computed(() => glyphPaths[props.name] ?? [props.fallback]);
</script>

<template>
  <svg
    class="print-glyph"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-linecap="round"
    stroke-linejoin="round"
    stroke-width="1.7"
    aria-hidden="true"
    focusable="false"
  >
    <path :d="pair[0]" />
    <path v-if="pair[1]" class="print-detail" :d="pair[1]" />
  </svg>
</template>
