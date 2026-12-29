<script setup lang="ts">
import { ref, watch } from "vue";
import { NCollapseTransition } from "naive-ui";
const props = defineProps<{ text: string }>();
const open = ref(false);
watch(() => props.text, () => { open.value = false; });
</script>
<template>
  <div v-if="text.length <= 28">{{ text }}</div>
  <div v-else class="wb-pet-caption">
    <button type="button" class="wb-pet-caption-btn" :aria-expanded="open" @click="open = !open">
      <span class="wb-pet-caption-caret" :class="{ 'is-open': open }" aria-hidden="true">›</span>
      <span class="wb-pet-caption-preview">{{ text }}</span>
    </button>
    <NCollapseTransition :show="open">
      <div class="wb-pet-caption-full">{{ text }}</div>
    </NCollapseTransition>
  </div>
</template>
<style scoped>
.wb-pet-caption { min-width: 0; }
.wb-pet-caption-btn { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.wb-pet-caption-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--r-md); }
.wb-pet-caption-caret { display: inline-block; flex-shrink: 0; transition: transform var(--dur-fast, 150ms) ease; }
.wb-pet-caption-caret.is-open { transform: rotate(90deg); }
.wb-pet-caption-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-pet-caption-full { margin-top: 4px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; color: var(--text-2); }
</style>
