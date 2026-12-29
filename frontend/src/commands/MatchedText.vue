<script setup lang="ts">
import { computed } from "vue";
const {label,word}=defineProps<{label:string;word:string}>();
const start=computed(()=>word?label.toLowerCase().indexOf(word.toLowerCase()):-1);
const end=computed(()=>start.value+word.length);
</script>
<template>
  <template v-if="start<0">{{ label }}</template>
  <template v-else>{{ label.slice(0,start) }}<mark>{{ label.slice(start,end) }}</mark>{{ label.slice(end) }}</template>
</template>
