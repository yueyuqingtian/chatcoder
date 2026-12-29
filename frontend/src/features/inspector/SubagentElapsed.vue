<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { AgentOps, AgentSummary } from "../../panels/Subagent";

// 独立承载秒级计时，防止每秒刷新带动上游消息流与头部面板整体重绘。
const props = defineProps<{
  view: AgentSummary;
  ops: AgentOps;
}>();

const now = ref(Date.now());

watch(
  () => props.view.state === "running" && props.view.visible,
  (active, _, cleanup) => {
    if (!active) return;
    now.value = Date.now();
    cleanup(props.ops.tick((t) => {
      now.value = t;
    }));
  },
  { immediate: true },
);

const label = computed(() => {
  const v = props.view;
  if (v.started == null) return "";
  const secs = Math.max(0, Math.round(((v.ended ?? now.value) - v.started) / 1000));
  const prefix = v.state === "running" ? "已用 " : "用时 ";
  const mins = secs >= 60 ? `${Math.floor(secs / 60)} 分 ` : "";
  return `${prefix}${mins}${secs % 60} 秒`;
});
</script>

<template>
  <span v-if="view.started != null" class="subagent-panel-meta">{{ label }}</span>
</template>
