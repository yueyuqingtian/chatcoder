<script setup lang="ts">
defineProps<{label:string;note?:string;wide?:boolean;appearance?:boolean}>();
</script>
<template>
  <div class="ui-card-row" :class="{'is-wide':wide}">
    <div class="ui-card-row-info">
      <div class="ui-card-row-title">{{label}}</div>
      <div v-if="note||$slots.detail" class="ui-card-row-desc">{{note}}<slot name="detail"/></div>
    </div>
    <div v-if="$slots.default" class="ui-card-row-control"><slot/></div>
  </div>
</template>
