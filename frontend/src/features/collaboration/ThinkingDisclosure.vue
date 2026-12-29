<script setup lang="ts">
import { computed,ref } from "vue";
import Glyph from "../../design/atoms/Glyph.vue";
import { NButton, NCollapseTransition } from "naive-ui";
const props=defineProps<{label:string;text:string;auto?:boolean}>();
const manual=ref<boolean>();
const open=computed(()=>manual.value??!!props.auto);
</script>

<template>
  <div class="desk-thinking">
    <NButton quaternary size="tiny" :aria-expanded="open" @click="manual = !open">
      <Glyph class="desk-thinking-caret" :class="{ 'is-open': open }" path="m9 6 6 6-6 6" :size="14" />
      <span>{{ label }}</span>
    </NButton>
    <NCollapseTransition :show="open">
      <div class="desk-thinking-body">{{ text }}</div>
    </NCollapseTransition>
  </div>
</template>

<style scoped>
.desk-thinking { min-width:0; line-height:1.5; }
.desk-thinking > .n-button { max-width:100%; height:auto; padding:2px 0; color:var(--text-2); }
.desk-thinking :deep(.n-button__content) { gap:6px; white-space:normal; line-height:1.5; text-align:left; overflow-wrap:anywhere; }
.desk-thinking-caret { display: inline-block; transition: transform var(--dur-fast, 150ms) ease; }
.desk-thinking-caret.is-open { transform: rotate(90deg); }
.desk-thinking-body {
  margin-top: 4px; padding: 8px 10px; border-radius: var(--r-md);
  background: var(--bg-elevated); border: 1px solid var(--border);
  white-space: pre-wrap; overflow-wrap:anywhere; max-height:36vh; overflow:auto; line-height: 1.5; font-size: 12px; color: var(--text-2);
}
</style>
