<script setup lang="ts">
import {glyph,iconGlyph} from "../../design/glyph";
import type {GlyphKey} from "../../../../client/src/components/iconkit/glyphs";
const props=withDefaults(defineProps<{name?:string;kit?:GlyphKey;size?:number;fallback?:string;cssName?:string}>(),{name:"",size:16,fallback:""});
// 复用原子图标的既有路径与字重，不在摘要内复制或近似绘制。
const symbol=()=>props.kit?iconGlyph(props.kit,props.size,props.cssName??props.kit):glyph(props.name,props.size,props.fallback);
</script>
<template><component :is="symbol" /></template>
