<script setup lang="ts">
import {NButton,NTooltip} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
defineProps<{label:string;path:string;disabled?:boolean;pressed?:boolean}>();
defineEmits<{activate:[]}>();
</script>
<template><NTooltip :delay="420" :style="{maxWidth:'min(420px,90vw)',overflowWrap:'anywhere'}"><template #trigger>
  <span @click.stop @dblclick.stop><NButton size="tiny" circle quaternary :disabled="disabled" :aria-label="label" :aria-pressed="pressed" @click="$emit('activate')"><Glyph :size="14" :path="path"/></NButton></span>
</template>{{label}}</NTooltip></template>
