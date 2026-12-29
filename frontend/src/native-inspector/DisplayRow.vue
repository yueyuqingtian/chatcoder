<script setup lang="ts">
defineProps<{label:string;detail:string}>();
</script>
<template>
  <div class="ui-card-row">
    <div class="ui-card-row-main">
      <div class="ui-card-row-title">{{label}}</div>
      <div class="ui-card-row-desc" aria-live="polite">{{detail}}</div>
    </div>
    <slot/>
  </div>
</template>
