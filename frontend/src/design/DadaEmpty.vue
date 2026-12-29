<script setup lang="ts">
import DadaMascot, { type DadaMood } from "./DadaMascot.vue";

withDefaults(defineProps<{
  heading: string;
  body?: string;
  mood?: DadaMood;
  size?: "sm" | "md" | "lg";
}>(), { mood: "calm", size: "md" });
</script>

<template>
  <div class="ui-empty" :class="'is-' + size" role="status">
    <DadaMascot variant="sketch" :mood="mood" :size="size === 'sm' ? 36 : size === 'lg' ? 88 : 56" class="ui-empty-dada" />
    <div class="ui-empty-title">{{ heading }}</div>
    <div v-if="body" class="ui-empty-desc">{{ body }}</div>
    <div v-if="$slots.default" class="ui-empty-action"><slot /></div>
  </div>
</template>
