<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NCollapseTransition } from "naive-ui";
import type { NativeTranscriptModel } from "./types";

const MAX_VISIBLE_STEPS = 2;
const props = defineProps<{ model: NativeTranscriptModel }>();
const en = computed(() => !!props.model.en);
const item = computed(() => props.model.suggestion ?? null);
const expanded = ref(false);

watch(() => item.value?.id, () => {
  expanded.value = false;
});

const steps = computed(() => Array.isArray(item.value?.steps) ? item.value.steps : []);
const headSteps = computed(() => steps.value.slice(0, MAX_VISIBLE_STEPS));
const restSteps = computed(() => steps.value.slice(MAX_VISIBLE_STEPS));
const busy = computed(() => !!props.model.suggestionBusy);
const locked = computed(() => !props.model.sessionId || !!props.model.running || !!props.model.disabled || !!props.model.localSendOnly);
</script>

<template>
  <section v-if="item" class="nsg-card" role="region" :aria-label="en ? 'Next step suggestion' : '后续任务建议'"
    :data-suggestion-id="item.id">
    <div class="nsg-body">
      <div class="nsg-title">
        <span class="nsg-kicker">{{ en ? "Next" : "下一步" }}</span>
        <span dir="auto">{{ item.title }}</span>
      </div>
      <div v-if="item.summary" class="nsg-summary" dir="auto">{{ item.summary }}</div>
      <div v-if="steps.length" class="nsg-steps-wrap">
        <ul class="nsg-steps">
          <li v-for="(step, i) in headSteps" :key="i">
            <span class="nsg-step-idx">{{ i + 1 }}</span>
            <span class="nsg-step-text" dir="auto">{{ step }}</span>
          </li>
        </ul>
        <NCollapseTransition v-if="restSteps.length" :show="expanded">
          <ul class="nsg-steps nsg-steps-rest">
            <li v-for="(step, i) in restSteps" :key="i + MAX_VISIBLE_STEPS">
              <span class="nsg-step-idx">{{ i + 1 + MAX_VISIBLE_STEPS }}</span>
              <span class="nsg-step-text" dir="auto">{{ step }}</span>
            </li>
          </ul>
        </NCollapseTransition>
        <NButton v-if="restSteps.length" size="tiny" quaternary class="nsg-more" :aria-expanded="expanded"
          @click="expanded = !expanded">
          {{ expanded ? (en ? "Hide steps" : "收起步骤") : (en ? `${restSteps.length} more steps` : `还有 ${restSteps.length} 步`) }}
        </NButton>
      </div>
      <div v-if="model.suggestionError" class="nsg-error" role="alert">{{ model.suggestionError }}</div>
    </div>
    <div class="nsg-actions">
      <NButton size="small" type="primary" :loading="busy" :disabled="locked || busy"
        @click="model.onAction('accept-suggestion', { sessionId: model.sessionId, suggestionId: item.id })">
        {{ en ? "Start task" : "开始执行" }}
      </NButton>
      <NButton size="small" quaternary :disabled="busy"
        @click="model.onAction('dismiss-suggestion', { sessionId: model.sessionId, suggestionId: item.id })">
        {{ en ? "Dismiss" : "取消" }}
      </NButton>
      <span v-if="busy" class="nsg-busy" role="status">{{ en ? "Starting…" : "正在开始执行…" }}</span>
    </div>
  </section>
</template>

<style scoped>
.nsg-card {
  box-sizing: border-box;
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: var(--r-lg, 12px);
  border: 1px solid var(--border, ButtonBorder);
  background: var(--bg-elevated, var(--surface-inset, Canvas));
  display: grid;
  gap: 10px;
  line-height: 1.5;
  contain: layout style paint;
}
.nsg-body { display: grid; gap: 6px; min-width: 0; }
.nsg-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; font-weight: 580; color: var(--text-1, inherit); }
.nsg-kicker {
  font-size: var(--fs-sm, 12px);
  font-weight: 560;
  color: var(--action-ink, currentColor);
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--surface-inset, color-mix(in srgb, currentColor 7%, transparent));
}
.nsg-summary { color: var(--text-2, inherit); font-size: var(--fs-sm, 13px); overflow-wrap: anywhere; }
.nsg-steps-wrap { display: grid; gap: 4px; }
.nsg-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.nsg-steps li { display: flex; align-items: flex-start; gap: 8px; font-size: var(--fs-sm, 13px); }
.nsg-step-idx {
  flex: none;
  min-width: 18px;
  color: var(--text-2, inherit);
  font-variant-numeric: tabular-nums;
}
.nsg-step-text { min-width: 0; overflow-wrap: anywhere; }
.nsg-more { justify-self: start; }
.nsg-error { color: var(--danger, currentColor); font-size: var(--fs-sm, 13px); line-height: 1.45; }
.nsg-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.nsg-busy { color: var(--text-2, inherit); font-size: var(--fs-sm, 13px); }
</style>
