<script setup lang="ts">
import { NButton, NTooltip } from "naive-ui";
import PrintGlyph from "../../design/PrintGlyph.vue";
import "../../panels/native.css";

defineProps<{
  open: () => void;
}>();
</script>

<template>
  <NTooltip placement="left" :delay="350">
    <template #trigger>
      <NButton
        size="tiny"
        quaternary
        aria-label="在独立窗口里打开"
        @click="open"
      >
        <PrintGlyph name="" :size="15" fallback="M13 4h7v7M20 4 9 15M9 5H4v15h15v-5" />
      </NButton>
    </template>
    在独立窗口里打开（仍属于当前会话）
  </NTooltip>
</template>
