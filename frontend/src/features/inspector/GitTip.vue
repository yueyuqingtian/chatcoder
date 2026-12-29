<script setup lang="ts">
import { NTooltip } from "naive-ui";
defineProps<{ label: string }>();
const passive = { pointerEvents: "none" } as const;
</script>
<template>
  <NTooltip placement="top" :delay="420" :keep-alive-on-hover="false"
    :style="{ ...passive, maxWidth:'min(440px,86vw)', overflowWrap:'anywhere' }"
    :arrow-style="passive" :content-style="passive">
    <template #trigger><slot /></template>{{ label }}
  </NTooltip>
</template>
