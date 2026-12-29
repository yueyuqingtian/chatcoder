<script setup lang="ts">
defineProps<{tone:string;label?:string}>();
</script>
<template><span class="st-icon" :data-status="tone==='interrupted'?'paused':tone" :role="label?'img':undefined" :aria-label="label" :aria-hidden="label?undefined:true" style="width:14px;height:14px">
  <svg :key="tone" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <template v-if="tone==='done'||tone==='failed'"><circle class="st-core" cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path class="st-mark" :d="tone==='done'?'M8 12.3l2.7 2.7 5.4-5.6':'M9 9l6 6M15 9l-6 6'" stroke="var(--st-on,#fff)" stroke-width="2.2" pathLength="1"/></template>
    <template v-else-if="tone==='running'"><circle cx="12" cy="12" r="8" stroke-opacity=".25"/><path class="st-arc" d="M12 4a8 8 0 0 1 8 8"/></template>
    <template v-else><circle class="st-ring" cx="12" cy="12" r="8" :stroke-dasharray="tone==='pending'?'3 3':undefined"/><path v-if="tone==='queued'" d="M12 8v4.2l2.6 1.6"/><path v-if="['cancelled','paused','interrupted'].includes(tone)" d="M10 9.2v5.6M14 9.2v5.6"/></template>
  </svg></span></template>
