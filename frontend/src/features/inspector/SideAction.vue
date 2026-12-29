<script setup lang="ts">
import {NButton,NTooltip} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
defineProps<{label:string;hint:string;path:string;disabled?:boolean;expanded?:boolean;danger?:boolean}>();
defineEmits<{activate:[]}>();
</script>
<template><NTooltip :delay="400" placement="bottom" :disabled="disabled" :keep-alive-on-hover="false" :style="{pointerEvents:'none',maxWidth:'min(30em,85vw)',overflowWrap:'anywhere'}">
  <template #trigger><NButton size="tiny" quaternary :disabled="disabled" :type="danger?'error':'default'" :aria-label="label" :aria-expanded="expanded" @click="$emit('activate')"><Glyph :size="13" :path="path"/></NButton></template>{{hint}}
</NTooltip></template>
