<script setup lang="ts">
import {NTooltip} from "naive-ui";
defineProps<{mode:"send"|"stop"|"queue";label:string;disabled:boolean;busy:boolean}>();
const emit=defineEmits<{activate:[]}>();
</script>
<template>
  <span class="cc-send-slot">
    <NTooltip placement="top" :keep-alive-on-hover="false">
      <template #trigger>
        <button
          type="button"
          class="cc-send"
          :class="'is-' + mode"
          :aria-label="label"
          :disabled="disabled"
          @click="emit('activate')"
        >
          <span v-if="busy" class="cc-btn-spinner" aria-hidden="true"></span>
          <span
            v-else
            class="ic-morph ic-sendstop"
            :data-mode="mode"
            style="width:16px;height:16px"
            aria-hidden="true"
          >
            <svg
              class="ic-ss-send"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M12 18.5V6.5" />
              <path d="M6.5 11.5 12 6l5.5 5.5" />
            </svg>
            <svg class="ic-ss-stop" width="16" height="16" viewBox="0 0 24 24">
              <rect x="5" y="5" width="14" height="14" rx="3.4" fill="currentColor" />
            </svg>
          </span>
        </button>
      </template>
      {{ label }}
    </NTooltip>
  </span>
</template>
