<script setup lang="ts">
import { glyph } from "../glyph";
const props = withDefaults(defineProps<{ name?: string; path?: string; size?: number }>(), {name:"", size:16});
// plan-20261217-kernel：沿用已审阅的图标路径，底层 SVG 工厂不持有页面状态。
const SymbolPath = () => glyph(props.name, props.size, props.path);
</script>

<template>
  <SymbolPath />
</template>
