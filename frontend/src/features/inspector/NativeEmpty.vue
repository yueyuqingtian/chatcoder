<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
import type { DadaMood } from "../../design/DadaMascot.vue";
import "../../panels/native.css";

defineProps<{icon?:string; heading:string; body?:string; mood?:DadaMood; size?:"sm"|"md"|"lg"}>();
</script>

<template>
  <DadaEmpty class="wb-native-empty" :heading="heading" :body="body" :mood="mood" :size="size">
    <template v-if="$slots.action" #default><slot name="action"/></template>
  </DadaEmpty>
</template>
