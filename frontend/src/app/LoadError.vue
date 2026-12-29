<script setup lang="ts">
import { NButton } from "naive-ui";
defineOptions({inheritAttrs:false});
const retry=()=>location.reload();
</script>
<template>
  <div class="native-stage-note" role="alert">
    <p>组件加载失败。请先保存其他页面中的内容，再重新加载工作台。</p>
    <NButton @click="retry">重新加载</NButton>
  </div>
</template>
