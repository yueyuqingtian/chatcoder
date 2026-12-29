<script setup lang="ts">
import type {Article} from "../core/article";
import StablePrefix from "./StablePrefix.vue";
import ArticleMarks from "./ArticleMarks.vue";
defineProps<{sealed?:Article[];tail?:Article}>();
</script>
<template>
  <StablePrefix v-if="sealed?.length" :sealed="sealed"/>
  <ArticleMarks v-if="tail" :items="tail.blocks"/>
</template>
