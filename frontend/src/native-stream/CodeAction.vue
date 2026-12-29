<script setup lang="ts">
import { NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
const props = defineProps<{ icon:string; label:string; active?:boolean; disabled?:boolean }>();
defineEmits<{ click:[] }>();
const Glyph = () => glyph(props.icon, 15, props.icon==="wrap"
  ? "M3 6h18M3 12h15a3 3 0 1 1 0 6h-4m2-2-2 2 2 2M3 18h7"
  : "M3 6h12M3 12h18m-3-3 3 3-3 3M3 18h12");
</script>
<template>
  <NTooltip>
    <template #trigger>
      <button type="button" class="btn btn-ghost btn-xs btn-icon-only msg-action" :class="{ active }"
        :aria-label="label" :aria-pressed="active" :disabled="disabled" @click="$emit('click')"><Glyph/></button>
    </template>
    {{ label }}
  </NTooltip>
</template>
