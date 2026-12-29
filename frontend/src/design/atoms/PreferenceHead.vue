<script setup lang="ts">
defineProps<{anchor:string;label:string;en:boolean}>();
</script>
<template>
  <div class="ui-section-head">
    <h2 class="ui-section-title" :data-chapter="anchor" tabindex="-1">{{label}}</h2>
    <div v-if="$slots.default" class="ui-section-actions"><slot/></div>
  </div>
</template>
