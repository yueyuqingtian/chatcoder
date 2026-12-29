<script setup lang="ts">
import {NButton} from "naive-ui";
import type {DirectoryEntry,DirectoryView} from "../../core/worktreeDirectory";

defineProps<{view:DirectoryView}>();
const emit=defineEmits<{enter:[row:DirectoryEntry,view:DirectoryView,event:MouseEvent];
  up:[view:DirectoryView,event:MouseEvent]; retry:[view:DirectoryView,event:MouseEvent]}>();
</script>

<template>
  <section class="wt-directory" aria-label="当前工作树目录">
    <header>
      <strong>只读目录</strong>
      <NButton v-if="view.trail.length>1" size="small" :disabled="view.phase==='reading'" @click="emit('up',view,$event)">上一级</NButton>
    </header>
    <p>只显示文件和目录名称，不打开文件。</p>
    <code>{{view.trail.at(-1)}}</code>
    <p v-if="view.phase==='reading'" role="status">正在读取目录…</p>
    <template v-else-if="view.phase==='failed'">
      <p role="alert">目录不可用、超出范围或未能完整核对。未显示列表。</p>
      <NButton size="small" @click="emit('retry',view,$event)">重新读取目录</NButton>
    </template>
    <p v-else-if="!view.entries.length" role="status">此层没有可列出的文件或目录。</p>
    <ul v-else aria-label="此层内容">
      <li v-for="entry in view.entries" :key="entry.path">
        <NButton v-if="entry.kind==='dir'" size="small" secondary :disabled="view.trail.length>=64" :aria-label="'进入目录 '+entry.name"
          @click="emit('enter',entry,view,$event)">{{entry.name}}</NButton>
        <span v-else>{{entry.name}}</span>
      </li>
    </ul>
    <p v-if="view.phase==='ready'&&view.trail.length>=64">已到达本次目录浏览的层数上限。</p>
  </section>
</template>

<style scoped>
.wt-directory {display:grid;gap:7px;min-width:0;overflow-wrap:anywhere}
.wt-directory header {display:flex;gap:8px;align-items:center;justify-content:space-between}
.wt-directory p {margin:0}
.wt-directory ul {display:grid;gap:5px;max-height:18rem;overflow:auto;margin:0;padding:0;list-style:none}
.wt-directory li {min-width:0;padding:3px 4px;border-bottom:1px solid var(--border)}
.wt-directory li :deep(.n-button__content) {white-space:normal;overflow-wrap:anywhere}
</style>
