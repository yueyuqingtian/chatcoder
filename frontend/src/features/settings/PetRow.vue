<script setup lang="ts">
defineProps<{label:string;note?:string}>();
</script>
<template>
  <div class="wb-pet-row">
    <slot name="prefix"/>
    <div class="wb-pet-desc"><strong>{{label}}</strong><p v-if="note">{{note}}</p></div>
    <div class="wb-pet-actions"><slot/></div>
  </div>
</template>
