<script setup lang="ts">
import type { Plate } from "./illustration";
import DadaEmpty from "./DadaEmpty.vue";

defineProps<{ kind: Plate; label: string; detail: string; status?: boolean }>();
</script>

<template>
  <DadaEmpty :data-plate="kind" :class="{ 'wa-none': kind === 'schedule' }" :heading="label" :body="detail"
    :mood="kind === 'search' ? 'think' : 'calm'" />
</template>
