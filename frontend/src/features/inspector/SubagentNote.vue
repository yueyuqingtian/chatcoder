<script setup lang="ts">
import { ref } from "vue";
import { NButton, NInput } from "naive-ui";
import type { AgentOps } from "../../panels/Subagent";
import PrintGlyph from "../../design/PrintGlyph.vue";
import "../../panels/subagent.css";

const props = defineProps<{
  send: AgentOps["send"];
}>();

const text = ref("");
const sending = ref(false);
const state = ref<"" | "ok" | "error">("");

async function submit() {
  if (!text.value.trim() || sending.value) return;
  state.value = "";
  sending.value = true;
  try {
    await props.send(text.value.trim());
    state.value = "ok";
    text.value = "";
  } catch {
    state.value = "error";
  } finally {
    sending.value = false;
  }
}

function onInput(v: string) {
  text.value = v;
  state.value = "";
}

function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  e.stopPropagation();
  void submit();
}
</script>

<template>
  <div class="subagent-note wb-agent-note">
    <div class="subagent-note-card">
      <NInput
        type="textarea"
        :autosize="{ minRows: 1, maxRows: 4 }"
        :bordered="false"
        :input-props="{ 'aria-label': '补充说明（下一步生效）' }"
        placeholder="补充说明，下一步生效"
        :value="text"
        :disabled="sending"
        @update:value="onInput"
        @keydown="onKeydown"
      />
      <NButton
        type="primary"
        size="small"
        circle
        :loading="sending"
        :disabled="sending || !text.trim()"
        aria-label="发送补充说明"
        @click="submit"
      >
        <PrintGlyph name="" :size="16" fallback="M12 20V4M5 11l7-7 7 7" />
      </NButton>
    </div>
    <span v-if="state" class="subagent-note-state" :data-tone="state" role="status">
      {{ state === "ok" ? "已加入，下一步生效" : "发送失败，请重试" }}
    </span>
  </div>
</template>
