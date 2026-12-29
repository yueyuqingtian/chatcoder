<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NDropdown, NModal, type DropdownOption } from "naive-ui";
import type { AgentOps, AgentSummary } from "../../panels/Subagent";
import PrintGlyph from "../../design/PrintGlyph.vue";
import FoldSection from "./FoldSection.vue";
import SubagentElapsed from "./SubagentElapsed.vue";
import WorkflowDetail from "./WorkflowDetail.vue";
import "../../panels/subagent.css";

const props = defineProps<{
  view: AgentSummary;
  ops: AgentOps;
}>();

const facts = ref(false);
const confirm = ref(false);
const stopping = ref(false);
const error = ref(false);

const running = computed(() => props.view.state === "running");
const toneMap = { running: "wait", done: "ok", failed: "fail", stopped: "stop", pending: "idle" } as const;
const tone = computed(() => toneMap[props.view.state]);
const statusIcon = computed(() => {
  if (running.value) return "diagnostics";
  if (props.view.state === "done") return "check";
  if (props.view.state === "stopped") return "scheduled";
  return "about";
});

watch(
  () => props.view.state === "running" && props.view.visible,
  (active) => {
    if (!active) confirm.value = false;
  },
);

function openConfirm() {
  error.value = false;
  confirm.value = true;
}

// plan-r0108-13：依 AGENTS.md §2.1 #5 将危险操作「终止子代理」收进同级「更多」菜单，与「详情」隔离防误点。
const moreOptions = computed<DropdownOption[]>(() => [
  { label: "终止子代理（不影响主会话）", key: "stop", props: { style: { color: "var(--error)" } } },
]);
function onMoreSelect(key: string) {
  if (key === "stop") openConfirm();
}

function onModalUpdate(next: boolean) {
  if (!stopping.value) confirm.value = next;
}

async function stop() {
  if (stopping.value || !confirm.value || props.view.state !== "running") return;
  stopping.value = true;
  error.value = false;
  try {
    await props.ops.stop();
    confirm.value = false;
  } catch {
    error.value = true;
  } finally {
    stopping.value = false;
  }
}
</script>

<template>
  <div class="subagent-panel-top wb-agent-top">
    <div class="subagent-panel-head">
      <div class="subagent-panel-facts">
        <slot name="lead"/>
        <span class="subagent-panel-status" :data-state="tone" role="status">
          <PrintGlyph :name="statusIcon" :size="13" />
          <span class="subagent-panel-status-text">{{ view.status }}</span>
        </span>
        <SubagentElapsed v-if="view.started != null" :view="view" :ops="ops" />
        <span class="subagent-head-spacer" aria-hidden="true" />
        <NButton
          size="tiny"
          quaternary
          :aria-expanded="facts"
          aria-label="详情"
          @click="facts = !facts"
        >
          详情
        </NButton>
        <NDropdown v-if="running" trigger="click" placement="bottom-end" :options="moreOptions" @select="onMoreSelect">
          <NButton size="tiny" quaternary aria-label="更多子代理操作">···</NButton>
        </NDropdown>
        <slot name="end"/>
      </div>
      <FoldSection :show="facts">
        <div class="subagent-panel-details">
          <span>{{ view.messages }} 条消息</span>
          <span>{{ view.files }} 个变更文件</span>
          <span>{{ view.tokens.toLocaleString() }} tokens</span>
          <slot name="more"/>
        </div>
      </FoldSection>
    </div>

    <WorkflowDetail
      v-if="view.node"
      :key="view.node.node_id"
      :node="view.node"
      :visible="view.visible"
      :history="ops.history"
    />

    <NModal
      :show="confirm"
      preset="dialog"
      type="warning"
      title="终止这个子代理？"
      :closable="!stopping"
      :mask-closable="!stopping"
      :close-on-esc="!stopping"
      @update:show="onModalUpdate"
    >
      <div style="overflow-wrap: anywhere">
        <p>{{ view.title }} 会立即停止，已完成的步骤与产出保留。主会话的执行不受影响。</p>
        <p v-if="error" role="alert">终止失败，请稍后重试。</p>
      </div>
      <template #action>
        <NButton size="small" :disabled="stopping" @click="confirm = false">取消</NButton>
        <NButton type="error" size="small" :loading="stopping" @click="stop">终止</NButton>
      </template>
    </NModal>
  </div>
</template>
