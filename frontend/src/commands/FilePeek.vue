<script setup lang="ts">
import type { Preview } from "./Palette";
const {v}=defineProps<{v:Preview}>();
</script>
<template>
  <div v-if="v.failed" role="alert">{{ v.en?"Text preview unavailable.":"暂时无法以文本预览此文件。" }}</div>
  <div v-else-if="!v.file" role="status">{{ v.en?"Loading…":"读取中…" }}</div>
  <template v-else>
    <div v-if="v.file.truncated" role="status">{{ v.en?"Partial preview":"只预览部分内容" }}</div>
    <pre class="cmd-file-peek" tabindex="0" :aria-label="v.en?'File preview':'文件预览'">{{ v.file.content||(v.en?"Empty file":"空文件") }}</pre>
  </template>
</template>
