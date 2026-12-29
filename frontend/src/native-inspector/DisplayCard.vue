<script setup lang="ts">
import {ref} from "vue";
import {NButton} from "naive-ui";
import DisplayRow from "./DisplayRow.vue";
const detail=ref("检查当前窗口大小、主题和系统动态效果。");
const read=()=>{
  const root=document.documentElement;
  detail.value=[root.clientWidth+" × "+root.clientHeight,root.dataset.theme==="dark"?"深色":"浅色",
    window.matchMedia("(prefers-reduced-motion: reduce)").matches?"系统已减少动态效果":"标准动态效果"].join(" · ");
};
</script>
<template>
  <DisplayRow label="显示状态" :detail="detail">
    <NButton size="small" @click="read">检查显示</NButton>
  </DisplayRow>
</template>
