<script setup lang="ts">
import {styles,type Mark} from "../core/article";
defineProps<{items:Mark[]}>();
</script>
<template>
  <template v-for="(mark,index) in items" :key="index">
    <template v-if="typeof mark==='string'">{{mark}}</template>
    <component v-else-if="Object.hasOwn(styles,mark.tag)" :is="mark.tag" :class="styles[mark.tag]">
      <ArticleMarks v-if="mark.children.length" :items="mark.children"/>
    </component>
  </template>
</template>
