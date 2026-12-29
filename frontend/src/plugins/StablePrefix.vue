<script setup lang="ts">
import type {Article} from "../core/article";
import ArticleMarks from "./ArticleMarks.vue";
// 已封闭前缀由数组引用控制更新，流式尾段刷新不重新遍历全部正文。
defineProps<{sealed:Article[]}>();
</script>
<template><ArticleMarks v-for="(plan,i) in sealed" :key="i" :items="plan.blocks"/></template>
