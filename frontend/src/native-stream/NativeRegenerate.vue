<script setup lang="ts">
import { computed, ref } from "vue";
import { NTooltip } from "naive-ui";
import { replay } from "./records";
import { rowIcons } from "./rowModel";
import type { NativeTranscriptModel, NativeReplayPayload } from "./types";

const props = defineProps<{ model: NativeTranscriptModel; source?: NativeReplayPayload; failure?: boolean }>();
const busy = ref(false);
const label = computed(() => props.failure ? (props.model.en ? "Retry" : "重试")
  : (props.model.en ? "Regenerate response" : "重新生成此回复"));
async function submit() {
  if (busy.value || !props.source) return;
  busy.value = true;
  try { await replay(props.model, props.source, props.failure); }
  finally { busy.value = false; }
}
</script>

<template>
  <template v-if="!model.localSendOnly">
    <template v-if="!source">
      <span v-if="failure" class="ntr-hint">{{ model.en ? "Original request unavailable" : "无法确认原始提问，未发送" }}</span>
    </template>
    <span v-else-if="model.singleUseFiles && source.attachments?.length" class="ntr-hint" data-reselect-files="true">
      {{ model.en ? "Select the files again to resend" : "重新发送需再次选择附件" }}
    </span>
    <NTooltip v-else><template #trigger><button type="button" class="btn btn-xs btn-ghost msg-action" :class="{'btn-icon-only':!failure}" :aria-label="label" :data-tip="failure ? undefined : label"
      :disabled="model.running || model.loading || model.disabled || busy" @click="submit">
      <template v-if="failure">{{ label }}</template>
      <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="rowIcons.retry" /></svg>
    </button></template>{{label}}</NTooltip>
  </template>
</template>
