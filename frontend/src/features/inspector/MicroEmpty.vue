<script setup lang="ts">
import { computed } from "vue";
import NativeEmpty from "./NativeEmpty.vue";

const props = defineProps<{
  ready: boolean;
  external: boolean;
}>();

const heading = computed(() => (props.ready ? "需要在桌面端运行" : "没有绑定微应用"));
const body = computed(() => {
  if (!props.ready) return "从输入框的微应用菜单或「拓展」页注入一个后再打开。";
  return props.external
    ? "外置微应用依赖 Electron 的 webview 承载；也可以在系统浏览器里直接打开它的地址。"
    : "内置微应用依赖 Electron 的 app:// 协议，浏览器里没有这个通道。";
});
</script>

<template>
  <NativeEmpty icon="microapp" :heading="heading" :body="body" />
</template>
