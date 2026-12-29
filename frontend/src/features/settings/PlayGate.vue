<script setup lang="ts">
/** S21 嗒嗒乐园轻量入口：进入设置时不分配 WebGL 上下文；保留六个世界及各自的最佳分。 */
import { computed } from "vue";
import { NButton } from "naive-ui";
import type { GameMeta } from "../../../../client/src/components/settings/playground/meta";
import "../../plugins/playgate.css";

const props = defineProps<{
  world: string;
  meta: GameMeta;
  best: number;
}>();

const emit = defineEmits<{
  begin: [high: boolean];
}>();

const drawings: Record<string, string> = {
  graphite: "M16 10h16v16H16zM40 10h16v16H40zM16 34h16v16H16zM40 34h16v16H40zM24 15v6m-3-3h6",
  forest: "M37 25c-11-28-48-4-9 6M37 25c10-28 47-4 9 6M32 25c-16 11-7 26 5 26s21-15 5-26zM27 36q10 6 20 0M31 9l6 6 6-6",
  campfire: "M16 51l31-29M40 20q-2-4 3-9l5-4q3-3 7 1l6 6q4 4 0 7l-6 6q-3 3-7 0zM42 49q-5-6 3-13 2 6 7 3l4-7q11 19-6 19z",
  breeze: "M26 11l22-5 13 17-28 16zM26 11l35 12M48 6L33 39q-2 17-16 11l-7-5M20 43l-6 11",
  tide: "M6 37q17-37 31-5 11-19 22 1M9 45q9 5 18 0t18 0 18 0M21 34l-7 5M50 17l8-6 5 6-11 4z",
  sakura: "M36 45q-17 17-17-5Q0 22 23 23q-1-23 13-10 14-13 13 10Q72 22 53 40q0 22-17 5zM31 30a5 5 0 1 0 10 0 5 5 0 1 0-10 0",
};

const pathData = computed(() => drawings[props.world] ?? drawings.graphite);
const instructions = computed(() => props.meta.hint.split(" · ").filter(Boolean));
</script>

<template>
  <section class="pg-start" :aria-label="meta.name">
    <div class="pg-title">
      <svg
        viewBox="0 0 72 60"
        width="72"
        height="60"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linejoin="round"
        stroke-linecap="round"
      >
        <path :d="pathData" />
      </svg>
      <h3>{{ meta.name }}</h3>
      <p v-if="best > 0" class="pg-last-best">最佳 <b>{{ best }}</b> {{ meta.unit }}</p>
    </div>

    <div class="pg-setup">
      <ol aria-label="玩法">
        <li v-for="(text, i) in instructions" :key="i">{{ text }}</li>
      </ol>
      <div class="pg-enter">
        <NButton type="primary" @click="emit('begin', false)">轻量开始</NButton>
        <NButton @click="emit('begin', true)">高清开始</NButton>
      </div>
      <small>高清模式开启实时阴影与环境反射。</small>
    </div>
  </section>
</template>
